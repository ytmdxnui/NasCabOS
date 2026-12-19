'use strict';

const knexUtil = require('../../../../db/knexUtil');
const dbUtil = require('../../../../db/dbUtil');
const tableExternalSource = require('../../../../db/table/tableExternalSource');
const tableExternalMedia = require('../../../../db/table/tableExternalMedia');
const externalMediaService = require('./externalMediaService');
const externalPageScraper = require('./externalPageScraper');
const Logger = require('../../../../utils/logger');

const VALID_ZONES = new Set(['image', 'video', 'short', 'magnet']);

let _schemaReady = null;
function ensureSchema() {
  if (!_schemaReady) {
    _schemaReady = (async () => {
      await tableExternalSource.createTable();
      await tableExternalMedia.createTable();
      // 一次性分区修复：图片源下被误判成 video 的条目拉回 image（历史 bug 存量修复）
      try {
        await _knex()(tableExternalMedia.tableName)
          .whereIn('source_id', function () {
            this.select('id').from(tableExternalSource.tableName).where({ zone: 'image' });
          })
          .whereNot('zone', 'image')
          .update({ zone: 'image' });
      } catch (_) {}
      // 一次性分区修复：磁力区里混入的非磁力条目（解析失败时抓到的广告页/图片）
      // 归位到图片区，杜绝「图片跑磁力区」的存量坏数据。
      try {
        await _knex()(tableExternalMedia.tableName)
          .where({ zone: 'magnet' })
          .whereNot('media_type', 'magnet')
          .update({ zone: 'image' });
      } catch (_) {}
    })().catch(err => {
      _schemaReady = null;
      throw err;
    });
  }
  return _schemaReady;
}

function _knex() {
  return knexUtil.getInstance(dbUtil.DB_PATHS.VIDEO_DB);
}

function _getUid(user) {
  const uid = user && user.id ? Number(user.id) : 0;
  return uid > 0 ? uid : 0;
}

function _toInt(v) {
  const n = Number(v || 0) || 0;
  return Number.isFinite(n) ? Math.trunc(n) : 0;
}

function _str(v) {
  if (v === undefined || v === null) return '';
  return String(v).trim();
}

function _zone(v) {
  const z = _str(v).toLowerCase();
  return VALID_ZONES.has(z) ? z : 'video';
}

function _normalizeUrl(raw) {
  let u = _str(raw);
  if (!u) return '';
  try {
    const parsed = new URL(u);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    u = parsed.toString();
  } catch (_) {
    return '';
  }
  return u.length <= 4000 ? u : '';
}

function _parseUrls(raw) {
  if (Array.isArray(raw)) return raw.map(_normalizeUrl).filter(Boolean);
  const s = _str(raw);
  if (!s) return [];
  try {
    const arr = JSON.parse(s);
    if (Array.isArray(arr)) return arr.map(_normalizeUrl).filter(Boolean);
  } catch (_) {}
  return s.split(/[\r\n,]+/).map(_normalizeUrl).filter(Boolean);
}

function _rowToSource(r) {
  return {
    id: _toInt(r.id),
    uid: _toInt(r.uid),
    parent_id: _toInt(r.parent_id),
    zone: _str(r.zone) || 'video',
    name: _str(r.name),
    urls: _parseUrls(r.urls),
    enabled: _toInt(r.enabled) !== 0,
    sort_order: _toInt(r.sort_order),
    sync_status: _toInt(r.sync_status),
    sync_error: _str(r.sync_error),
    last_sync_at: r.last_sync_at || null,
    // 随机翻页参数：page_max=最大页数（0=未探测）；page_certain=1 表示站点明确给出总页数
    page_max: _toInt(r.page_max),
    page_certain: _toInt(r.page_certain) === 1 ? 1 : 0,
    // 顺序翻页进度：下一个要抓取的页码（0=未开始）
    page_next: _toInt(r.page_next),
  };
}

// 保存/同步请求会做耗时的站点解析：服务端串行处理，配合幂等去重避免并发重复创建与解析打架
let _saveChain = Promise.resolve();

class ExternalSourceService {
  async list(user, input = {}) {
    await ensureSchema();
    const uid = _getUid(user);
    const knex = _knex();
    const zone = _zone((input || {}).zone);
    let q = knex(tableExternalSource.tableName).where({ uid });
    if (_str((input || {}).zone)) q = q.where({ zone });
    if ((input || {}).parent_id !== undefined && (input || {}).parent_id !== null) {
      q = q.where({ parent_id: _toInt((input || {}).parent_id) });
    }
    const rows = await q.orderBy('sort_order', 'asc').orderBy('id', 'desc').limit(500).catch(() => []);
    return { items: (rows || []).map(_rowToSource) };
  }

  save(user, input = {}) {
    const run = _saveChain.catch(() => {}).then(() => this._saveImpl(user, input));
    _saveChain = run.catch(() => {});
    return run;
  }

  async _saveImpl(user, input = {}) {
    await ensureSchema();
    const uid = _getUid(user);
    if (!uid) {
      const err = new Error('common.UNAUTHORIZED');
      err.statusCode = 401;
      throw err;
    }
    const knex = _knex();
    const body = input || {};
    const id = _toInt(body.id);
    let parentId = Math.max(0, _toInt(body.parent_id));
    let zone = _zone(body.zone);
    const name = _str(body.name) || '未命名源';
    const urls = _parseUrls(body.urls);
    // 分类标签必须挂在本用户的顶层源下，且分区随所属源
    let parent = null;
    if (parentId > 0) {
      parent = await knex(tableExternalSource.tableName)
        .where({ uid, id: parentId })
        .first()
        .catch(() => null);
      if (!parent || _toInt(parent.parent_id) > 0) {
        parentId = 0;
      } else {
        zone = _zone(parent.zone);
      }
    }
    // 编辑已有源时保持其归属不变（分类标签不通过该入口改成顶层源）
    if (id > 0 && parentId === 0) {
      const cur = await knex(tableExternalSource.tableName).where({ uid, id }).first().catch(() => null);
      if (cur) parentId = _toInt(cur.parent_id);
    }
    const now = new Date();
    const data = {
      uid,
      parent_id: parentId,
      zone,
      name,
      urls: JSON.stringify(urls),
      enabled: body.enabled === false || body.enabled === 0 ? 0 : 1,
      sort_order: _toInt(body.sort_order),
      mtime: now,
    };

    let sourceId = id;
    if (id > 0) {
      await knex(tableExternalSource.tableName).where({ uid, id }).update(data).catch(() => {});
    } else {
      // 幂等去重：同一用户下「同层级 + 同分区 + 同名 + 同链接集合」的源已存在时直接复用，
      // 避免客户端超时重试/重复提交把同一个源创建两条
      const dup = await knex(tableExternalSource.tableName)
        .where({ uid, parent_id: parentId, zone, name, urls: data.urls })
        .first()
        .catch(() => null);
      if (dup) {
        sourceId = _toInt(dup.id);
      } else {
        const inserted = await knex(tableExternalSource.tableName).insert({ ...data, ctime: now }, 'id');
        // knex + sqlite 可能返回标量 id，也可能返回 [{id}]
        const first = Array.isArray(inserted) ? inserted[0] : inserted;
        sourceId = _toInt(first && typeof first === 'object' ? first.id : first);
      }
    }

    // 源保存后立即返回，解析在后台异步执行：
    // 客户端轮询即可看到「解析一条显示一条」，不用一直等整个站点解析完。
    if (urls.length && sourceId > 0) {
      await knex(tableExternalSource.tableName)
        .where({ uid, id: sourceId })
        .update({ sync_status: 3, sync_error: null, mtime: now })
        .catch(() => {});
      setImmediate(() => {
        this.sync(user, sourceId).catch((e) => {
          Logger.warn('[externalSource.save] background sync failed:', e && e.message);
        });
      });
      const row = await knex(tableExternalSource.tableName).where({ uid, id: sourceId }).first().catch(() => null);
      let total = 0;
      try {
        const countRow = await knex(tableExternalMedia.tableName)
          .where({ uid, source_id: sourceId })
          .count({ c: '*' })
          .first();
        total = _toInt(countRow && countRow.c);
      } catch (_) {}
      return {
        source: row ? _rowToSource(row) : null,
        added: 0,
        skipped: 0,
        total,
        sync_error: '',
        syncing: true,
        urlCount: urls.length,
      };
    }

    // 没有 URL 的源：直接标记为已同步（空源）
    await knex(tableExternalSource.tableName)
      .where({ uid, id: sourceId })
      .update({ sync_status: 0, sync_error: null })
      .catch(() => {});
    const row = await knex(tableExternalSource.tableName).where({ uid, id: sourceId }).first().catch(() => null);
    return {
      source: row ? _rowToSource(row) : null,
      added: 0,
      skipped: 0,
      total: 0,
      sync_error: '',
      syncing: false,
      urlCount: 0,
    };
  }

  /** 确保「磁力站」存在一条 zone=magnet 的顶层源。
   *  磁力内容通常来自磁力站搜索/翻页导入，历史上不入 external_source，导致分区里没有源可选、
   *  顺序/随机同步也没有目标源。这里按已保存的磁力站地址补齐源行（幂等、不触发整站解析），
   *  并把历史无源磁力条目（source_id=0）归到这条源下，随后顺序/随机同步与源过滤即可复用统一链路。 */
  async ensureMagnetSource(user, url) {
    await ensureSchema();
    const uid = _getUid(user);
    if (!uid) return null;
    const knex = _knex();
    let listUrl = _str(url);
    if (!listUrl) {
      // 没有保存的磁力站地址：从历史磁力条目的 origin_url 推回站点地址
      const sample = await knex(tableExternalMedia.tableName)
        .where({ uid, zone: 'magnet' })
        .where('origin_url', 'like', 'http%')
        .orderBy('id', 'desc')
        .first()
        .catch(() => null);
      listUrl = _str(sample && sample.origin_url);
    }
    if (!listUrl) return null;
    const rows = await knex(tableExternalSource.tableName)
      .where({ uid, zone: 'magnet', parent_id: 0 })
      .orderBy('id', 'asc')
      .catch(() => []);
    const hit = rows.find(r => _parseUrls(r.urls).includes(listUrl)) || rows[0];
    if (hit) return hit;
    let host = '磁力站';
    try { host = new URL(listUrl).host || host; } catch (_) {}
    const now = new Date();
    const inserted = await knex(tableExternalSource.tableName)
      .insert({
        uid,
        parent_id: 0,
        zone: 'magnet',
        name: host,
        urls: JSON.stringify([listUrl]),
        enabled: 1,
        sort_order: 0,
        mtime: now,
        ctime: now,
      }, 'id')
      .catch(() => null);
    const first = Array.isArray(inserted) ? inserted[0] : inserted;
    const sid = _toInt(first && typeof first === 'object' ? first.id : first);
    if (sid <= 0) return null;
    // 历史磁力条目归属到这条磁力源，按源过滤时也能看到
    await knex(tableExternalMedia.tableName)
      .where({ uid, zone: 'magnet' })
      .where(function () {
        this.whereNull('source_id').orWhere('source_id', 0);
      })
      .update({ source_id: sid })
      .catch(() => {});
    return await knex(tableExternalSource.tableName).where({ uid, id: sid }).first().catch(() => null);
  }

  /** 重新同步某个源/分类标签（用于失败重试、每日内容更新与手动刷新） */
  async sync(user, id) {
    await ensureSchema();
    const uid = _getUid(user);
    const rowId = _toInt(id);
    if (!uid || !rowId) return null;
    // 同一源同一时间只跑一个同步任务：保存后的后台解析与手动刷新共用，
    // 避免并发重复抓取与重复写库。
    if (!this._syncJobs) this._syncJobs = new Map();
    const jobKey = `${uid}:${rowId}`;
    if (this._syncJobs.has(jobKey)) return this._syncJobs.get(jobKey);
    const job = this._doSync(user, rowId).finally(() => {
      this._syncJobs.delete(jobKey);
    });
    this._syncJobs.set(jobKey, job);
    return job;
  }

  async _doSync(user, rowId) {
    const uid = _getUid(user);
    const knex = _knex();
    const row = await knex(tableExternalSource.tableName).where({ uid, id: rowId }).first().catch(() => null);
    if (!row) return null;
    const zone = _zone(row.zone);
    const name = _str(row.name);
    const urls = _parseUrls(row.urls);
    let info = { added: 0, skipped: 0, total: 0, error: '' };
    if (urls.length) {
      // 同步状态 3 = 解析中：客户端可据此展示进度并边解析边刷新内容
      await knex(tableExternalSource.tableName)
        .where({ uid, id: rowId })
        .update({ sync_status: 3, sync_error: null })
        .catch(() => {});
    }
    try {
      info = await this._syncItems(uid, rowId, zone, name, urls);
    } catch (e) {
      info = { added: 0, skipped: 0, total: 0, error: String((e && e.message) || e).slice(0, 300) };
      Logger.warn('[externalSource.sync] failed:', info.error);
    }
    const syncStatus = !urls.length ? 0 : !info.error && (info.added > 0 || info.skipped > 0 || info.total > 0) ? 1 : 2;
    const syncError = syncStatus === 2 ? (info.error || 'no_items_imported') : null;
    await knex(tableExternalSource.tableName)
      .where({ uid, id: rowId })
      .update({ sync_status: syncStatus, sync_error: syncError, last_sync_at: new Date() })
      .catch(() => {});
    const updated = await knex(tableExternalSource.tableName).where({ uid, id: rowId }).first().catch(() => null);
    return {
      source: updated ? _rowToSource(updated) : null,
      added: info.added,
      skipped: info.skipped,
      total: info.total,
      sync_error: syncError || '',
    };
  }

  /** 随机页同步：在源的页面范围内随机选一页抓取入库。
   * 范围参数（每个源/标签各自维护）：
   *  - page_max：最大页数。站点分页条能明确给出总页数 → page_certain=1（确定性，范围内随机）；
   *    给不出 → 用估计值（默认 50），随机命中有效页后按 +1~2 外扩浮动；
   *  - 随机页越界（0 条内容）→ 范围缩小到 n-1 后重新随机，避免反复落在超界页上。 */
  async syncRandom(user, id) {
    await ensureSchema();
    const uid = _getUid(user);
    const rowId = _toInt(id);
    if (!uid || !rowId) return null;
    const knex = _knex();
    const row = await knex(tableExternalSource.tableName).where({ uid, id: rowId }).first().catch(() => null);
    if (!row) return null;
    const zone = _zone(row.zone);
    const name = _str(row.name);
    const urls = _parseUrls(row.urls);
    const listUrl = urls[0] || '';
    if (!listUrl) {
      return { added: 0, skipped: 0, page: 0, page_max: 0, page_certain: 0, error: 'no_url' };
    }

    // 抓首页：探测分页模板与总页数（确定性判定）
    // 优先用缓存的 page_template（上次探测结果），省去每次同步都抓一遍首页的耗时
    let template = _str(row.page_template);
    const templateCached = !!template;
    let maxPage = _toInt(row.page_max);
    let certain = _toInt(row.page_certain) === 1;
    let page1Html = '';
    let reprobed = false;
    const probePage1 = async () => {
      try {
        const p1 = await externalPageScraper.fetchPage(listUrl, {});
        if (p1 && p1.html) {
          page1Html = p1.html;
          const det = externalPageScraper.detectPagination(page1Html, p1.finalUrl || listUrl);
          if (det.template) template = det.template;
          if (det.certain) {
            certain = true;
            maxPage = det.total;
          }
        }
      } catch (_) {}
    };
    if (!template) await probePage1();
    if (!certain && maxPage <= 0) maxPage = 50; // 无法确定总页数时的默认随机上限
    if (!certain && maxPage > 500) maxPage = 500; // 估计值防失控

    const randInt = (min, max) => min + Math.floor(Math.random() * (max - min + 1));
    let added = 0;
    let skipped = 0;
    let usedPage = 0;
    let error = '';
    // 最多尝试 8 页：空页/已导入页都换一页再试，不缩小范围（单次失败不代表到底）；
    // 站点页数常被分页条低估，命中范围末页时继续往后扩展，实现「一直拉取」。
    let emptyStreak = 0;
    for (let attempt = 0; attempt < 8 && !added; attempt++) {
      const n = randInt(1, maxPage);
      let html = '';
      if (n === 1) {
        if (!page1Html) await probePage1();
        html = page1Html;
      } else if (template) {
        try {
          const p = await externalPageScraper.fetchPage(externalPageScraper.pageUrlFromTemplate(template, n), {});
          html = p && p.html ? p.html : '';
        } catch (_) {}
        // 缓存模板可能已失效（站点改版）：重新探测一次再重试当前页
        if (!html && templateCached && !reprobed) {
          reprobed = true;
          template = '';
          await probePage1();
          if (template) {
            try {
              const p2 = await externalPageScraper.fetchPage(externalPageScraper.pageUrlFromTemplate(template, n), {});
              html = p2 && p2.html ? p2.html : '';
            } catch (_) {}
          }
        }
      }
      // 磁力区不用通用 parseListing 预检（磁力列表是 <tr> + magnet 锚点，通用解析只出广告像素）
      if (zone !== 'magnet') {
        const entries = html ? externalPageScraper.parseListing(html, listUrl) : [];
        if (!entries.length) {
          // 空页只跳过本次，不缩小范围：站点抖动/反爬会导致偶发空页
          emptyStreak++;
          if (emptyStreak >= 3 && !certain && maxPage < 500) {
            maxPage = Math.min(500, maxPage + randInt(1, 2));
            emptyStreak = 0;
          }
          continue;
        }
      } else if (!html) {
        // 磁力页抓取失败：跳过本次重试其他页
        emptyStreak++;
        if (emptyStreak >= 3 && !certain && maxPage < 500) {
          maxPage = Math.min(500, maxPage + randInt(1, 2));
          emptyStreak = 0;
        }
        continue;
      }
      emptyStreak = 0;
      // 把「随机页 URL」整页交给统一导入器展开（与源同步同路径：列表页只存标题+封面，
      // 详情点开再解析，避免逐条探测详情页拖慢刷新）；n=1 用源地址本身
      const pageUrl =
        n === 1 ? listUrl : externalPageScraper.pageUrlFromTemplate(template, n);
      usedPage = n;
      try {
        const res = await externalMediaService.importUrls(
          { id: uid, username: '' },
          { urls: [{ url: pageUrl, name, title: '', zone, source_id: rowId, origin_url: listUrl, zone_auto: true }] },
        );
        added = _toInt(res && res.added);
        skipped = _toInt(res && res.skipped);
      } catch (e) {
        error = String((e && e.message) || e).slice(0, 300);
        Logger.warn('[externalSource.syncRandom] import failed:', error);
      }
      // 拉到内容且页码已到/超过边界 → 站点页数比探测值多，范围持续外扩
      if (usedPage >= maxPage) {
        if (certain) certain = false; // 探测的总页数被证伪，转为浮动估计
        maxPage = Math.min(2000, Math.max(maxPage, usedPage) + randInt(1, 2));
      }
      // 全部命中已导入页（added=0）也外扩一点，避免随机总落在旧页
      if (!added && template && maxPage < 2000) {
        maxPage = Math.min(2000, maxPage + randInt(1, 2));
      }
    }

    const syncStatus = error ? 2 : (added > 0 || skipped > 0 ? 1 : 2);
    const syncError = syncStatus === 2 ? (error || 'no_items_imported') : null;
    await knex(tableExternalSource.tableName)
      .where({ uid, id: rowId })
      .update({
        page_max: maxPage,
        page_certain: certain ? 1 : 0,
        page_template: template ? String(template).slice(0, 500) : '',
        sync_status: syncStatus,
        sync_error: syncError,
        last_sync_at: new Date(),
      })
      .catch(() => {});
    const updated = await knex(tableExternalSource.tableName).where({ uid, id: rowId }).first().catch(() => null);
    return {
      source: updated ? _rowToSource(updated) : null,
      added,
      skipped,
      page: usedPage,
      page_max: maxPage,
      page_certain: certain ? 1 : 0,
      error: syncError || '',
    };
  }

  /** 顺序翻页同步：按分页模板抓取下一页入库。记住上次抓到的页码（page_next），
   * 每次调用抓下一页；到底（超过最大页数/空页）后回到第 1 页循环，站点更新后又能源源拉到新内容。 */
  async syncNext(user, id) {
    await ensureSchema();
    const uid = _getUid(user);
    const rowId = _toInt(id);
    if (!uid || !rowId) return null;
    const knex = _knex();
    const row = await knex(tableExternalSource.tableName).where({ uid, id: rowId }).first().catch(() => null);
    if (!row) return null;
    const zone = _zone(row.zone);
    const name = _str(row.name);
    const urls = _parseUrls(row.urls);
    const listUrl = urls[0] || '';
    if (!listUrl) {
      return { added: 0, skipped: 0, page: 0, page_max: 0, error: 'no_url' };
    }

    // 抓首页：探测分页模板与总页数（与 syncRandom 同逻辑，优先用缓存的 page_template）
    let template = _str(row.page_template);
    const templateCached = !!template;
    let maxPage = _toInt(row.page_max);
    let certain = _toInt(row.page_certain) === 1;
    let page1Html = '';
    let reprobed = false;
    const probePage1 = async () => {
      try {
        const p1 = await externalPageScraper.fetchPage(listUrl, {});
        if (p1 && p1.html) {
          page1Html = p1.html;
          const det = externalPageScraper.detectPagination(page1Html, p1.finalUrl || listUrl);
          if (det.template) template = det.template;
          if (det.certain) {
            certain = true;
            maxPage = det.total;
          }
        }
      } catch (_) {}
    };
    if (!template) await probePage1();
    if (!certain && maxPage <= 0) maxPage = 50;
    if (!certain && maxPage > 500) maxPage = 500;

    let n = _toInt(row.page_next);
    if (n <= 0) n = 1; // 首次从第 1 页开始（源保存时已导入第 1 页，重复导入会被跳过）
    let added = 0;
    let skipped = 0;
    let error = '';
    // 连续空页达到 3 次才认为到底（单次抓取失败不再永久缩小范围）；
    // 站点分页条常只列出前几页，超出探测页数时继续往后探并扩展 maxPage。
    let emptyStreak = 0;
    let gotNew = false;
    for (let attempt = 0; attempt < 8; attempt++) {
      if (template && n > maxPage && emptyStreak < 3) {
        maxPage = n; // 探测到更多页：扩展范围，"certain" 降级为估计
        certain = false;
      }
      let html = '';
      if (n === 1) {
        if (!page1Html) await probePage1();
        html = page1Html;
      } else if (template) {
        try {
          const p = await externalPageScraper.fetchPage(externalPageScraper.pageUrlFromTemplate(template, n), {});
          html = p && p.html ? p.html : '';
        } catch (_) {}
        // 缓存模板可能已失效（站点改版）：重新探测一次再重试当前页
        if (!html && templateCached && !reprobed) {
          reprobed = true;
          template = '';
          await probePage1();
          if (template && n > 1) {
            try {
              const p2 = await externalPageScraper.fetchPage(externalPageScraper.pageUrlFromTemplate(template, n), {});
              html = p2 && p2.html ? p2.html : '';
            } catch (_) {}
          }
        }
      } else {
        break; // 站点没有可识别的分页模板：无法顺序翻页
      }
      // 磁力区不能用通用 parseListing 做「有无内容」预检：磁力列表是 <tr> 表格里的
      // magnet 锚点，parseListing 只会返回广告像素，导致下拉翻页被误判为空页而中止。
      // 交给 importUrls 的磁力分支（fetchMagnetListing）直接解析这一页。
      const isMagnetZone = zone === 'magnet';
      if (!isMagnetZone) {
        const entries = html ? externalPageScraper.parseListing(html, listUrl) : [];
        if (!entries.length) {
          emptyStreak++;
          if (emptyStreak >= 3) {
            if (template) { n = 1; emptyStreak = 0; continue; } // 连续空页：回到第 1 页循环
            break;
          }
          n++;
          continue;
        }
      } else if (!html) {
        // 磁力页抓取失败：跳到下一页，多次失败才判定到底（不永久缩小范围）
        emptyStreak++;
        if (emptyStreak >= 3) {
          if (template) { n = 1; emptyStreak = 0; continue; }
          break;
        }
        n++;
        continue;
      }
      emptyStreak = 0;
      const pageUrl = n === 1 ? listUrl : externalPageScraper.pageUrlFromTemplate(template, n);
      try {
        const res = await externalMediaService.importUrls(
          { id: uid, username: '' },
          { urls: [{ url: pageUrl, name, title: '', zone, source_id: rowId, origin_url: listUrl, zone_auto: true }] },
        );
        added = _toInt(res && res.added);
        skipped = _toInt(res && res.skipped);
        gotNew = added > 0;
        break;
      } catch (e) {
        error = String((e && e.message) || e).slice(0, 300);
        Logger.warn('[externalSource.syncNext] import failed:', error);
        break;
      }
    }

    // 进度推进：抓到新内容 → 下次从 n+1 继续；全是旧内容也前进（避免卡在同一页反复空转）
    const nextPage = template ? n + 1 : 1;
    void gotNew;
    const syncStatus = error ? 2 : (added > 0 || skipped > 0 ? 1 : 2);
    const syncError = syncStatus === 2 ? (error || 'no_items_imported') : null;
    await knex(tableExternalSource.tableName)
      .where({ uid, id: rowId })
      .update({
        page_next: nextPage,
        page_max: maxPage,
        page_certain: certain ? 1 : 0,
        page_template: template ? String(template).slice(0, 500) : '',
        sync_status: syncStatus,
        sync_error: syncError,
        last_sync_at: new Date(),
      })
      .catch(() => {});
    const updated = await knex(tableExternalSource.tableName).where({ uid, id: rowId }).first().catch(() => null);
    return {
      source: updated ? _rowToSource(updated) : null,
      added,
      skipped,
      page: n,
      page_next: nextPage,
      page_max: maxPage,
      error: syncError || '',
    };
  }

  /** 把源的 URL 同步到媒体表（新增缺失项走统一导入探测；已存在则更新归属） */
  async _syncItems(uid, sourceId, zone, title, urls) {
    const knex = _knex();
    const now = new Date();
    let added = 0;
    let skipped = 0;
    let error = '';
    if (urls.length) {
      const existing = await knex(tableExternalMedia.tableName)
        .select('id', 'url', 'media_type')
        .where({ uid })
        .whereIn('url', urls)
        .catch(() => []);
      const map = new Map((existing || []).map(r => [r.url, r]));

      const toImport = [];
      for (const url of urls) {
        const hitRow = map.get(url);
        const hitMediaType = hitRow ? _str(hitRow.media_type) : '';
        // 视频区/短视频区里，源 URL 曾被旧解析存成图集（page/image）属于过期记录：
        // 重新走一遍导入解析（站点规则展开后会自动替换成条目列表），不能只更新归属而跳过解析
        const staleGalleryInVideo = hitRow && (zone === 'video' || zone === 'short')
          && (hitMediaType === 'page' || hitMediaType === 'image' || hitMediaType === 'unknown');
        if (hitRow && !staleGalleryInVideo) {
          // 磁力源只接管真正的 magnet 条目；历史遗留的 page/image 广告条目不得被
          // 强行改写成 zone='magnet'（否则「图片跑磁力区」），保持其原分区。
          const hitZone = (zone === 'magnet' && _str(hitRow.media_type) !== 'magnet')
            ? _str(hitRow.zone) || 'image'
            : zone;
          await knex(tableExternalMedia.tableName).where({ uid, id: _toInt(hitRow.id) }).update({
            source_id: sourceId, zone: hitZone, title, mtime: now,
          }).catch(() => {});
        } else {
          toImport.push({ url, name: title, title, zone, source_id: sourceId, origin_url: url, zone_auto: true });
        }
      }

      if (toImport.length) {
        try {
          const res = await externalMediaService.importUrls({ id: uid, username: '' }, { urls: toImport });
          added = _toInt(res && res.added);
          skipped = _toInt(res && res.skipped);
        } catch (e) {
          error = String((e && e.message) || e).slice(0, 300);
          Logger.warn('[externalSource._syncItems] import failed:', error);
        }
      }

      // 视频/短视频源：把该源下宽高仍未知的条目经代理 ffprobe 补探测一次，
      // 让横竖屏推送有真实分辨率可用（刷视频站的 HLS 条目导入时是 prescanned，
      // 宽高写死 0，方向过滤一直空转）。异步执行，不阻塞同步返回。
      if (zone === 'short' || zone === 'video') {
        setImmediate(() => {
          externalMediaService
            .backfillDimensions({ id: uid, username: '' }, { sourceId, zone, limit: 120, concurrency: 3 })
            .catch((e) => Logger.warn('[externalSource._syncItems] backfillDims failed:', e && e.message));
        });
      }

      // 该源 URL 列表中已移除的旧链接：只清理由它展开出来的条目（origin_url 匹配），
      // 绝不能按 url 反查 source_id 整批删除，否则重新保存/编辑源会把展开后的条目全部清空
      await knex(tableExternalMedia.tableName)
        .where({ uid, source_id: sourceId })
        .whereNotNull('origin_url')
        .whereNot('origin_url', '')
        .whereNotIn('origin_url', urls)
        .del()
        .catch(() => {});

      // 分区兜底修复：图片源的条目永远属于图片区。此前站点嗅探把嵌了播放器的
      // 图片详情页误判成视频列表，导致图片内容被整批写到 video 分区（用户看到
      // "图片跑到视频区"）。同步时把该源下所有条目拉回源分区，顺带修复存量坏数据。
      if (zone === 'image') {
        await knex(tableExternalMedia.tableName)
          .where({ uid, source_id: sourceId })
          .whereNot('zone', 'image')
          .update({ zone: 'image', mtime: now })
          .catch(() => {});
      }
    }

    // 旧数据（此前未经探测直接入库）顺手补解析，最多 10 条避免保存过慢
    try {
      const stale = await knex(tableExternalMedia.tableName)
        .select('id')
        .where({ uid, source_id: sourceId, probe_status: 0 })
        .whereIn('media_type', ['unknown', 'page'])
        .limit(10)
        .catch(() => []);
      const staleIds = (stale || []).map(r => r && r.id).filter(Boolean);
      let staleCursor = 0;
      const reprobeWorkers = [];
      const REPROBE_CONCURRENCY = Math.min(3, staleIds.length);
      for (let w = 0; w < REPROBE_CONCURRENCY; w++) {
        reprobeWorkers.push((async () => {
          while (true) {
            const idx = staleCursor++;
            if (idx >= staleIds.length) return;
            await externalMediaService.reprobe({ id: uid }, staleIds[idx]).catch(() => {});
          }
        })());
      }
      if (reprobeWorkers.length) await Promise.all(reprobeWorkers);
    } catch (_) {}

    const countRow = await knex(tableExternalMedia.tableName)
      .where({ uid, source_id: sourceId })
      .count({ c: '*' })
      .first()
      .catch(() => ({ c: 0 }));
    const total = _toInt(countRow && countRow.c);

    // 分区自动纠正：源里解析出的是短视频/图片库，却建在了其他分区时，自动归到内容实际分区，
    // 避免内容明明解析成功却因为分区不匹配在主界面看不到
    try {
      const zoneRows = await knex(tableExternalMedia.tableName)
        .select('zone')
        .where({ uid, source_id: sourceId })
        .count({ c: '*' })
        .groupBy('zone')
        .orderBy('c', 'desc')
        .catch(() => []);
      const topZone = zoneRows && zoneRows[0] && ['image', 'video', 'short'].includes(zoneRows[0].zone)
        ? zoneRows[0].zone
        : '';
      if (topZone) {
        const srcRow = await knex(tableExternalSource.tableName).where({ uid, id: sourceId }).first().catch(() => null);
        // 只做唯一的历史遗留纠正：短视频站曾被建在「视频」分区 → 纠正到 short。
        // 不允许反向/其他方向的整源搬区（例如把图片源连子标签一起搬到视频区），否则
        // 一次误判导入就会让源在分区下拉里"消失"、内容整体串区。
        if (srcRow && _toInt(srcRow.parent_id) === 0 && srcRow.zone === 'video' && topZone === 'short') {
          await knex(tableExternalSource.tableName).where({ uid, id: sourceId }).update({ zone: topZone, mtime: new Date() }).catch(() => {});
          await knex(tableExternalSource.tableName).where({ uid, parent_id: sourceId }).update({ zone: topZone, mtime: new Date() }).catch(() => {});
          Logger.info(`[externalSource] source ${sourceId} zone auto-corrected: ${srcRow.zone} -> ${topZone}`);
        }
      }
    } catch (_) {}
    if (!urls.length) return { added, skipped, total, error: '' };
    if (!error && added === 0 && skipped === 0 && total === 0) {
      error = 'no_items_imported';
    }
    return { added, skipped, total, error };
  }

  async remove(user, id) {
    await ensureSchema();
    const uid = _getUid(user);
    const rowId = _toInt(id);
    if (!uid || !rowId) return false;
    const knex = _knex();
    // 删除源时一并删除其下的分类标签，并解除所有相关媒体项归属
    const children = await knex(tableExternalSource.tableName)
      .select('id')
      .where({ uid, parent_id: rowId })
      .catch(() => []);
    const childIds = (children || []).map(r => _toInt(r.id)).filter(Boolean);
    const allIds = [rowId, ...childIds];
    await knex(tableExternalSource.tableName).where({ uid }).whereIn('id', allIds).del().catch(() => {});
    // 解析入库的内容随源/分类标签一并删除（不再残留在主界面继续展示/解析）
    await knex(tableExternalMedia.tableName).where({ uid }).whereIn('source_id', allIds).del().catch(() => {});
    return true;
  }
}

module.exports = new ExternalSourceService();
