'use strict';

const knexUtil = require('../../../../db/knexUtil');
const dbUtil = require('../../../../db/dbUtil');
const tableExternalSource = require('../../../../db/table/tableExternalSource');
const tableExternalMedia = require('../../../../db/table/tableExternalMedia');
const externalMediaService = require('./externalMediaService');
const externalPageScraper = require('./externalPageScraper');
const Logger = require('../../../../utils/logger');

const VALID_ZONES = new Set(['image', 'video', 'short']);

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

    // 同步入库：把该源的 URL 写进 external_media，绑定 source_id / zone / title
    let info = { added: 0, skipped: 0, total: 0, error: '' };
    try {
      info = await this._syncItems(uid, sourceId, zone, name, urls);
    } catch (e) {
      info = { added: 0, skipped: 0, total: 0, error: String((e && e.message) || e).slice(0, 300) };
      Logger.warn('[externalSource.save] sync failed:', info.error);
    }
    const syncStatus = !urls.length ? 0 : !info.error && (info.added > 0 || info.skipped > 0 || info.total > 0) ? 1 : 2;
    const syncError = syncStatus === 2 ? (info.error || 'no_items_imported') : null;
    await knex(tableExternalSource.tableName)
      .where({ uid, id: sourceId })
      .update({ sync_status: syncStatus, sync_error: syncError, last_sync_at: new Date() })
      .catch(() => {});
    const row = await knex(tableExternalSource.tableName).where({ uid, id: sourceId }).first().catch(() => null);
    return {
      source: row ? _rowToSource(row) : null,
      added: info.added,
      skipped: info.skipped,
      total: info.total,
      sync_error: syncError || '',
      urlCount: urls.length,
    };
  }

  /** 重新同步某个源/分类标签（用于失败重试、每日内容更新与手动刷新） */
  async sync(user, id) {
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
    let info = { added: 0, skipped: 0, total: 0, error: '' };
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
    // 最多尝试 5 页：空页（越界）缩小范围重新随机；内容全已导入（added=0）也换一页再试，
    // 尽量每次调用都能找到新内容而不是反复落在已导入的旧页上
    for (let attempt = 0; attempt < 5 && !added; attempt++) {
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
      const entries = html ? externalPageScraper.parseListing(html, listUrl) : [];
      if (!entries.length) {
        // 越界页：缩小范围重新随机（确定性判断错的也降级为浮动估计）
        if (n > 1) {
          maxPage = Math.max(1, n - 1);
          certain = false;
        }
        continue;
      }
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
      // 在当前边界上仍拉到内容 → 站点在增长，范围外扩 1~2 页（仅浮动估计模式）
      if (!certain && usedPage >= maxPage) {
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
    // 最多尝试 5 页：越界/空页跳到下一页，直到成功导入一页为止
    for (let attempt = 0; attempt < 5; attempt++) {
      if (template && n > maxPage) n = 1; // 到底回到第 1 页循环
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
      const entries = html ? externalPageScraper.parseListing(html, listUrl) : [];
      if (!entries.length) {
        if (n > 1) {
          // 越界空页：缩小范围，继续往后找
          maxPage = Math.max(1, n - 1);
          certain = false;
          n++;
          continue;
        }
        break; // 第 1 页就没内容：站点异常，本次结束
      }
      const pageUrl = n === 1 ? listUrl : externalPageScraper.pageUrlFromTemplate(template, n);
      try {
        const res = await externalMediaService.importUrls(
          { id: uid, username: '' },
          { urls: [{ url: pageUrl, name, title: '', zone, source_id: rowId, origin_url: listUrl, zone_auto: true }] },
        );
        added = _toInt(res && res.added);
        skipped = _toInt(res && res.skipped);
        break;
      } catch (e) {
        error = String((e && e.message) || e).slice(0, 300);
        Logger.warn('[externalSource.syncNext] import failed:', error);
        break;
      }
    }

    // 进度推进：成功抓到 n 页 → 下次从 n+1 开始；没模板或已到底 → 回到第 1 页
    const nextPage = template && n < maxPage ? n + 1 : 1;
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
        .select('id', 'url')
        .where({ uid })
        .whereIn('url', urls)
        .catch(() => []);
      const map = new Map((existing || []).map(r => [r.url, _toInt(r.id)]));

      const toImport = [];
      for (const url of urls) {
        const hit = map.get(url);
        if (hit) {
          await knex(tableExternalMedia.tableName).where({ uid, id: hit }).update({
            source_id: sourceId, zone, title, mtime: now,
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
      for (const r of stale || []) {
        await externalMediaService.reprobe({ id: uid }, r.id).catch(() => {});
      }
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
