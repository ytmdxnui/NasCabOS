const path = require('path');
const knexUtil = require('../../../../db/knexUtil');
const dbUtil = require('../../../../db/dbUtil');
const tableExternalMedia = require('../../../../db/table/tableExternalMedia');
const tableExternalSource = require('../../../../db/table/tableExternalSource');
const tableExternalLink = require('../../../../db/table/tableExternalLink');
const Logger = require('../../../../utils/logger');
const VideoFfprobeUtil = require('../../../../utils/videoFfprobeUtil');
const externalPageScraper = require('./externalPageScraper');

const MAX_URLS_PER_BATCH = 200;
const MAX_URL_LENGTH = 4000;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;

let _schemaReady = null;
function ensureSchema() {
  if (!_schemaReady) {
    _schemaReady = (async () => {
      await tableExternalMedia.createTable();
      await tableExternalLink.createTable();
      await tableExternalMedia.createIndexes();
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

function _toString(v) {
  if (v === undefined || v === null) return '';
  return String(v).trim();
}

/** 标题是否是路径/URL/图片文件名之类的垃圾标题（部分站点 listing 的 img alt 是服务器路径） */
function _looksLikeJunkTitle(t) {
  const s = _toString(t);
  if (!s) return true;
  if (/^(\/|\.\/|https?:\/\/|www\.)/i.test(s)) return true;
  if (!/\s/.test(s) && /\.(jpe?g|png|gif|webp|avif|bmp|heic)(\?|#|$)/i.test(s)) return true;
  return false;
}

/** 仅允许 http/https 直链；拒绝 file://、内网探测等危险协议。 */
function _normalizeUrl(raw) {
  let u = _toString(raw);
  if (!u) return '';
  try {
    const parsed = new URL(u);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    u = parsed.toString();
  } catch (_) {
    return '';
  }
  return u.length <= MAX_URL_LENGTH ? u : '';
}

function _guessTypeFromUrl(u) {
  let pathname = '';
  try {
    pathname = new URL(u).pathname.toLowerCase();
  } catch (_) {
    pathname = u.toLowerCase();
  }
  if (pathname.endsWith('.m3u8')) return 'hls';
  if (/\.(png|jpe?g|gif|webp|bmp|avif|heic)$/.test(pathname)) return 'image';
  if (/\.(mp4|mov|m4v|mkv|avi|flv|wmv|webm|3gp|ts)$/.test(pathname)) return 'video';
  return 'unknown';
}

function _nameFromUrl(u) {
  try {
    const parsed = new URL(u);
    let base = decodeURIComponent(path.basename(parsed.pathname));
    if (!base) base = parsed.hostname;
    return base.length > 200 ? base.slice(0, 200) : base;
  } catch (_) {
    return u.length > 200 ? u.slice(0, 200) : u;
  }
}

/**
 * 尽力探测外链元数据：
 * - 图片直链：media_type=image，cover=self
 * - 网页链接：抓取 HTML 解析标题 / 封面 / 页面内图片，media_type=page，images 存入 images_json
 * - 视频/HLS：用 ffprobe 读时长/宽高/格式
 * 失败不阻断入库，仅标记 probe_status=2。
 */
async function _probeMedia(url, timeoutMs = 12000) {
  const guessed = _guessTypeFromUrl(url);
  let mediaType = guessed;
  let duration = 0;
  let width = 0;
  let height = 0;
  let status = 1;
  let error = '';
  let coverUrl = '';
  let title = '';
  let images = [];
  let playUrl = '';

  if (guessed === 'image') {
    return { mediaType: 'image', duration, width, height, status, error, coverUrl: url, title: '', images: [url], playUrl: '' };
  }

  // 网页链接（无已知媒体后缀）：抓取并解析标题 / 封面 / 页面图片
  if (guessed === 'unknown') {
    try {
      const page = await Promise.race([
        externalPageScraper.fetchPage(url, { timeoutMs }),
        new Promise((_, reject) => setTimeout(() => reject(new Error('probe_timeout')), timeoutMs + 4000)),
      ]);
      if (page && page.kind === 'image') {
        return { mediaType: 'image', duration, width, height, status: 1, error: '', coverUrl: page.cover || url, title: '', images: page.images || [url], playUrl: '' };
      }
      if (page && page.kind === 'page' && Array.isArray(page.images) && page.images.length) {
        return {
          mediaType: 'page',
          duration: 0,
          width: 0,
          height: 0,
          status: 1,
          error: '',
          coverUrl: page.cover || page.images[0],
          title: page.title || '',
          images: page.images,
          playUrl: '',
        };
      }
      error = (page && page.error) || 'no_images_in_page';
    } catch (e) {
      error = (e && e.message ? e.message : 'probe_failed').slice(0, 300);
    }
  }

  if (mediaType === 'video' || mediaType === 'unknown' || mediaType === 'hls') {
    const isDirectMedia = mediaType !== 'unknown';
    try {
      if (!isDirectMedia && error) {
        // 未知后缀且网页解析已失败：不再对 HTML 地址跑 ffprobe，避免白等
        status = 2;
        return { mediaType, duration, width, height, status, error, coverUrl, title, images, playUrl: '' };
      }
      const probed = await Promise.race([
        VideoFfprobeUtil.probeVideo(url),
        new Promise((_, reject) => setTimeout(() => reject(new Error('probe_timeout')), timeoutMs)),
      ]);
      const hasVideo = Array.isArray(probed.streams)
        ? probed.streams.some(s => s && s.codec_type === 'video')
        : false;
      if (hasVideo) {
        duration = probed.duration || 0;
        width = probed.width || 0;
        height = probed.height || 0;
        if (mediaType === 'unknown' || mediaType === 'hls') mediaType = 'video';
        if (String(probed.format || '').toLowerCase().includes('hls') || _guessTypeFromUrl(url) === 'hls') {
          mediaType = 'hls';
        }
        status = 1;
        error = '';
      } else if (!error) {
        status = 2;
        error = 'no_video_stream';
      }
    } catch (e) {
      if (!error || error === 'no_images_in_page') {
        error = (e && e.message ? e.message : 'probe_failed').slice(0, 300);
      }
      status = 2;
      mediaType = _guessTypeFromUrl(url);
    }
  }

  return { mediaType, duration, width, height, status, error, coverUrl, title, images, playUrl };
}

function _parseImagesJson(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw.filter(u => typeof u === 'string' && u);
  try {
    const arr = JSON.parse(String(raw));
    if (!Array.isArray(arr)) return [];
    return arr.filter(u => typeof u === 'string' && /^https?:\/\//i.test(u));
  } catch (_) {
    return [];
  }
}

class ExternalMediaService {
  constructor(connection = null) {
    this.connection = connection;
  }

  _knex() {
    return this.connection ? this.connection.knex : _knex();
  }

  /**
   * 批量导入外链。去重按 (uid, url)。返回新增/跳过数量与条目。
   */
  async importUrls(user, input) {
    await ensureSchema();
    const uid = _getUid(user);
    if (!uid) {
      const err = new Error('common.UNAUTHORIZED');
      err.statusCode = 401;
      throw err;
    }

    const rawList = Array.isArray(input && (input.urls || input.items))
      ? (input.urls || input.items)
      : Array.isArray(input)
      ? input
      : [];

    const prepared = [];
    const seen = new Set();
    for (const raw of rawList) {
      const urlObj = typeof raw === 'object' && raw !== null ? raw : { url: raw };
      const url = _normalizeUrl(urlObj.url ?? urlObj.link ?? urlObj.href);
      if (!url || seen.has(url)) continue;
      seen.add(url);
      if (prepared.length >= MAX_URLS_PER_BATCH) break;
      const guessedType = _guessTypeFromUrl(url);
      const zoneRaw = _toString(urlObj.zone).toLowerCase();
      // zone_auto=true 表示分区沿用源设置但允许按解析结果自动识别（网页类链接：短视频站 → short 等）
      const zoneExplicit =
        ['image', 'video', 'short'].includes(zoneRaw) && urlObj.zone_auto !== true;
      prepared.push({
        url,
        name: _toString(urlObj.name) || _nameFromUrl(url),
        coverUrl: _normalizeUrl(urlObj.cover_url) || '',
        zone: zoneExplicit ? zoneRaw : (guessedType === 'image' ? 'image' : (['video', 'short'].includes(zoneRaw) ? zoneRaw : 'video')),
        zoneExplicit,
        sourceId: _toInt(urlObj.source_id),
        linkId: _toInt(urlObj.link_id),
        title: _toString(urlObj.title),
        // 记录该条目由哪条配置链接展开而来；编辑/移除链接时只清理对应条目
        originUrl: _normalizeUrl(urlObj.origin_url) || url,
      });
    }
    if (prepared.length === 0) return { added: 0, skipped: 0, items: [] };

    // 自动识别网页/站点：
    //  - 列表页（多图集条目，自动翻页）→ 展开成多条「图集条目」，仅存封面+标题，点开再解析详情图片
    //  - 单图集页 → 存页面内全部图片 + 标题 + 封面
    //  - 直链图片 → 直接入库；其余（视频/HLS 等）交给 _probeMedia
    const expanded = [];
    for (const p of prepared) {
      let handled = false;
      const guessed = _guessTypeFromUrl(p.url);
      if (guessed === 'image') {
        expanded.push({
          ...p,
          prescanned: { mediaType: 'image', images: [p.url], coverUrl: p.coverUrl || p.url, title: '' },
        });
        handled = true;
      } else if (guessed === 'unknown') {
        try {
          const site = await externalPageScraper.fetchSite(p.url);
          if (site && site.kind === 'image') {
            expanded.push({
              ...p,
              prescanned: { mediaType: 'image', images: [p.url], coverUrl: p.coverUrl || p.url, title: '' },
            });
            handled = true;
          } else if (site && site.kind === 'media' && site.playUrl) {
            expanded.push({
              ...p,
              coverUrl: p.coverUrl || site.cover || '',
              title: p.title || site.title || '',
              prescanned: {
                mediaType: site.mediaType || 'video',
                playUrl: site.playUrl,
                images: Array.isArray(site.images) ? site.images : [],
                coverUrl: p.coverUrl || site.cover || '',
                title: site.title || '',
              },
            });
            handled = true;
          } else if (site && site.kind === 'page' && Array.isArray(site.images) && site.images.length) {
            expanded.push({
              ...p,
              prescanned: {
                mediaType: 'page',
                images: site.images,
                coverUrl: p.coverUrl || site.cover || site.images[0],
                title: site.title || '',
              },
            });
            handled = true;
          } else if (site && site.kind === 'shua' && Array.isArray(site.entries) && site.entries.length) {
            for (const e of site.entries) {
              expanded.push({
                url: e.url,
                name: e.title || _nameFromUrl(e.url),
                coverUrl: e.cover || '',
                zone: p.zoneExplicit ? p.zone : 'short',
                zoneExplicit: p.zoneExplicit,
                sourceId: p.sourceId,
                linkId: p.linkId,
                title: e.title || '',
                originUrl: p.originUrl || p.url,
                lockZone: true,
                prescanned: {
                  mediaType: e.mediaType || 'hls',
                  playUrl: e.url,
                  images: [],
                  coverUrl: e.cover || '',
                  title: e.title || '',
                },
              });
            }
            handled = true;
          } else if (site && site.kind === 'listing' && Array.isArray(site.entries) && site.entries.length) {
            for (const e of site.entries) {
              expanded.push({
                url: e.url,
                name: e.title || _nameFromUrl(e.url),
                coverUrl: e.cover || '',
                // 列表条目分区：用户显式选的源分区优先；
                // 源建在图片区时条目永远跟随源分区——图片站详情页嵌了播放器（广告/预告）
                // 会被嗅探误判成 video 列表，整页条目跟着搬到视频区（历史 bug），这里兜死；
                // 其余按探测结果（video/image），探测不出来沿用源分区
                zone: p.zoneExplicit
                  ? p.zone
                  : (p.zone === 'image'
                    ? 'image'
                    : (site.listingType === 'video'
                      ? 'video'
                      : (site.listingType === 'image' ? 'image' : p.zone))),
                zoneExplicit: p.zoneExplicit,
                sourceId: p.sourceId,
                linkId: p.linkId,
                title: e.title || '',
                originUrl: p.originUrl || p.url,
                lockZone: true,
                prescanned: {
                  mediaType: 'page',
                  images: [],
                  coverUrl: e.cover || '',
                  title: e.title || '',
                },
              });
            }
            handled = true;
          }
        } catch (e) {
          Logger.warn('[externalMedia.import] site parse failed:', e && e.message);
        }
      }
      if (!handled) expanded.push(p);
    }

    // 展开后按 url 去重，并限制单次总量
    const uniq = [];
    const seenUrls = new Set();
    for (const p of expanded) {
      if (!p.url || seenUrls.has(p.url)) continue;
      seenUrls.add(p.url);
      if (uniq.length >= 3000) break;
      uniq.push(p);
    }

    const knex = this._knex();
    const existingRows = await knex(this.TABLE)
      .select('id', 'url')
      .where({ uid })
      .whereIn('url', uniq.map(p => p.url))
      .catch(() => []);
    const existingMap = new Map((existingRows || []).map(r => [r.url, _toInt(r.id)]));
    const existing = new Set(existingMap.keys());
    const toInsert = uniq.filter(p => !existing.has(p.url));
    // 已存在但这次是带 source_id 的来源同步（例如后加的分类标签与原源条目重合）：
    // 把条目重新归属到该源/分类下，保证「源聚合全部分类、分类只看自己」都能查到
    for (const p of uniq) {
      if (!existing.has(p.url) || !p.sourceId) continue;
      const rowId = existingMap.get(p.url);
      if (!rowId) continue;
      await knex(this.TABLE).where({ uid, id: rowId }).update({
        source_id: p.sourceId,
        link_id: p.linkId || 0,
        zone: p.zone,
        origin_url: p.originUrl || p.url,
        title: p.title || null,
        mtime: new Date(),
      }).catch(() => {});
    }

    const items = [];
    for (const p of toInsert) {
      const probe = p.prescanned
        ? {
            mediaType: p.prescanned.mediaType,
            duration: 0,
            width: 0,
            height: 0,
            status: 1,
            error: '',
            coverUrl: p.prescanned.coverUrl || '',
            title: p.prescanned.title || '',
            images: p.prescanned.images || [],
            playUrl: p.prescanned.playUrl || '',
          }
        : await _probeMedia(p.url);
      const now = new Date();
      const isImageLike = probe.mediaType === 'image';
      // 列表/刷视频展开出的条目已在展开阶段确定了分区（图片库/视频/短视频），不再按 media_type 覆盖
      const zone = !p.zoneExplicit && !p.lockZone && isImageLike ? 'image' : p.zone;
      const title = p.title || probe.title || p.name || null;
      const coverUrl = p.coverUrl || probe.coverUrl || '';
      const images = Array.isArray(probe.images) ? probe.images : [];
      const row = {
        uid,
        url: p.url,
        name: p.name,
        media_type: probe.mediaType,
        duration: probe.duration,
        width: probe.width,
        height: probe.height,
        cover_url: coverUrl || null,
        play_count: 0,
        is_favorite: 0,
        is_disliked: 0,
        probe_status: probe.status,
        probe_error: probe.error || null,
        zone,
        source_id: p.sourceId,
        link_id: p.linkId || 0,
        origin_url: p.originUrl || p.url,
        title,
        images_json: images.length ? JSON.stringify(images) : null,
        image_count: images.length,
        play_url: probe.playUrl || null,
        ctime: now,
        mtime: now,
      };
      try {
        const inserted = await knex(this.TABLE).insert(row, 'id');
        const first = Array.isArray(inserted) ? inserted[0] : inserted;
        const id = _toInt(first && typeof first === 'object' ? first.id : first);
        const saved = id > 0 ? { ...row, id } : await knex(this.TABLE).where({ uid, url: p.url }).first();
        if (saved) items.push(this._rowToItem(saved));
      } catch (e) {
        Logger.warn('[externalMedia.import] insert failed:', e && e.message);
      }
    }
    return { added: items.length, skipped: existing.size, items };
  }

  // ---------- 链接存档（「添加网址」的每一条链接都可查看、编辑、移除） ----------

  async listLinks(user) {
    await ensureSchema();
    const uid = _getUid(user);
    if (!uid) return [];
    const knex = this._knex();
    const rows = await knex(tableExternalLink.tableName)
      .where({ uid })
      .orderBy('id', 'desc')
      .limit(500)
      .catch(() => []);
    return (rows || []).map(r => ({
      id: _toInt(r.id),
      zone: _toString(r.zone),
      name: _toString(r.name),
      url: _toString(r.url),
      ctime: r.ctime || null,
    }));
  }

  /** 新增/编辑一条链接存档，并立刻解析入库（编辑会先清理旧链接解析出的内容再重解析） */
  async saveLink(user, input = {}) {
    await ensureSchema();
    const uid = _getUid(user);
    if (!uid) {
      const err = new Error('common.UNAUTHORIZED');
      err.statusCode = 401;
      throw err;
    }
    const knex = this._knex();
    const body = input || {};
    const id = _toInt(body.id);
    const url = _normalizeUrl(body.url || body.link);
    if (!url) {
      const err = new Error('common.PARAM_ERROR');
      err.statusCode = 400;
      throw err;
    }
    const zoneRaw = _toString(body.zone).toLowerCase();
    const zone = ['image', 'video', 'short'].includes(zoneRaw) ? zoneRaw : '';
    const name = _toString(body.name) || _nameFromUrl(url);
    const now = new Date();
    let linkId = id;
    if (id > 0) {
      // 编辑：先清掉旧链接展开解析出的媒体项，再更新记录并按新链接重新解析
      await knex(this.TABLE).where({ uid, link_id: id }).del().catch(() => {});
      await knex(tableExternalLink.tableName)
        .where({ uid, id })
        .update({ zone, name, url, mtime: now })
        .catch(() => {});
    } else {
      const inserted = await knex(tableExternalLink.tableName).insert(
        { uid, zone, name, url, ctime: now, mtime: now },
        'id'
      );
      const first = Array.isArray(inserted) ? inserted[0] : inserted;
      linkId = _toInt(first && typeof first === 'object' ? first.id : first);
    }

    let added = 0;
    let skipped = 0;
    let items = [];
    if (linkId > 0) {
      try {
        const res = await this.importUrls(
          { id: uid, username: '' },
          { urls: [{ url, zone: zone || undefined, name, link_id: linkId }] }
        );
        added = _toInt(res && res.added);
        skipped = _toInt(res && res.skipped);
        items = (res && res.items) || [];
      } catch (e) {
        Logger.warn('[externalMedia.saveLink] import failed:', e && e.message);
      }
    }
    const row = linkId > 0
      ? await knex(tableExternalLink.tableName).where({ uid, id: linkId }).first().catch(() => null)
      : null;
    return {
      link: row
        ? { id: _toInt(row.id), zone: _toString(row.zone), name: _toString(row.name), url: _toString(row.url) }
        : null,
      added,
      skipped,
      items,
    };
  }

  /** 移除链接存档：连带清理该链接解析入库的全部媒体项 */
  async removeLink(user, id) {
    await ensureSchema();
    const uid = _getUid(user);
    if (!uid) return false;
    const linkId = _toInt(id);
    if (!linkId) return false;
    const knex = this._knex();
    await knex(this.TABLE).where({ uid, link_id: linkId }).del().catch(() => {});
    await knex(tableExternalLink.tableName).where({ uid, id: linkId }).del().catch(() => {});
    return true;
  }

  get TABLE() {
    return tableExternalMedia.tableName;
  }

  /**
   * 随机刷：优先播放次数少者，排除不喜爱，按方向过滤横竖屏，按 id 排除已推。
   */
  async getFeed(user, input = {}) {
    await ensureSchema();
    const uid = _getUid(user);
    if (!uid) {
      const err = new Error('common.UNAUTHORIZED');
      err.statusCode = 401;
      throw err;
    }
    const knex = this._knex();
    const body = input || {};
    const limit = Math.min(MAX_LIMIT, Math.max(1, _toInt(body.limit) || DEFAULT_LIMIT));
    const mediaType = _toString(body.media_type).toLowerCase();
    const favoriteOnly = body.favorite_only === true;
    const orientation = _toString(body.orientation).toLowerCase();
    const zone = _toString(body.zone).toLowerCase();
    const sourceId = _toInt(body.source_id);
    const excludeIds = Array.isArray(body.exclude_ids)
      ? body.exclude_ids.map(_toInt).filter(n => n > 0)
      : [];

    let query = knex(this.TABLE).where({ uid }).where('is_disliked', 0);
    if (zone && ['image', 'video', 'short'].includes(zone)) query = query.where({ zone });
    if (sourceId > 0) {
      // 源与分类标签各自独立：选中源只看该源地址解析出的内容，选中标签只看该标签地址的内容
      query = query.where({ source_id: sourceId });
    }
    if (mediaType === 'video' || mediaType === 'hls') {
      query = query.whereIn('media_type', ['video', 'hls']);
    } else if (mediaType) {
      query = query.where({ media_type: mediaType });
    } else {
      query = query.whereIn('media_type', ['video', 'hls']);
    }
    if (favoriteOnly) query = query.where({ is_favorite: 1 });
    if (excludeIds.length) query = query.whereNotIn('id', excludeIds);
    // 横竖屏推送：优先匹配分辨率；外链条目常探测不到宽高（如刷视频站点的 HLS），
    // 宽高未知的条目在两种方向下都保留，避免方向切换后直接无内容可刷
    if (orientation === 'landscape' || orientation === 'portrait') {
      const cond = orientation === 'landscape' ? 'width > height' : 'width < height';
      query = query.where(function () {
        this.where('width', '<=', 0).orWhere('height', '<=', 0).orWhereRaw(cond);
      });
    }

    // 随机优先低播放次数：先取候选池，再在内存里按 play_count 分层随机。
    const candidates = await query
      .orderBy('play_count', 'asc')
      .limit(Math.max(limit * 4, 100))
      .catch(() => []);

    const items = this._randomPick(candidates || [], limit).map(row => this._rowToItem(row));
    const total = await knex(this.TABLE).where({ uid }).where('is_disliked', 0).count({ c: '*' }).first().catch(() => ({ c: 0 }));
    return {
      items,
      has_more: items.length > 0,
      total: _toInt(total && total.c),
    };
  }

  _randomPick(rows, limit) {
    const buckets = new Map();
    for (const r of rows) {
      const key = _toInt(r.play_count);
      if (!buckets.has(key)) buckets.set(key, []);
      buckets.get(key).push(r);
    }
    const keys = Array.from(buckets.keys()).sort((a, b) => a - b);
    const out = [];
    for (const k of keys) {
      const bucket = buckets.get(k);
      for (let i = bucket.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [bucket[i], bucket[j]] = [bucket[j], bucket[i]];
      }
      for (const r of bucket) {
        if (out.length >= limit) return out;
        out.push(r);
      }
    }
    return out;
  }

  async list(user, input = {}) {
    await ensureSchema();
    const uid = _getUid(user);
    if (!uid) {
      const err = new Error('common.UNAUTHORIZED');
      err.statusCode = 401;
      throw err;
    }
    const knex = this._knex();
    const body = input || {};
    const mediaType = _toString(body.media_type).toLowerCase();
    const keyword = _toString(body.keyword);
    let query = knex(this.TABLE).where({ uid });
    if (mediaType) query = query.where({ media_type: mediaType });
    if (keyword) {
      query = query.where(function () {
        this.where('name', 'like', `%${keyword}%`).orWhere('url', 'like', `%${keyword}%`);
      });
    }
    const rows = await query.orderBy('id', 'desc').limit(500).catch(() => []);
    return { items: (rows || []).map(r => this._rowToItem(r)) };
  }

  async findById(user, id) {
    await ensureSchema();
    const uid = _getUid(user);
    const knex = this._knex();
    return knex(this.TABLE).where({ uid, id: _toInt(id) }).first().catch(() => null);
  }

  async mark(user, id, field, value) {
    await ensureSchema();
    const uid = _getUid(user);
    const knex = this._knex();
    const rowId = _toInt(id);
    if (!uid || !rowId) return false;
    if (field !== 'is_favorite' && field !== 'is_disliked') return false;
    const update = { [field]: value ? 1 : 0, mtime: new Date() };
    if (field === 'is_favorite' && value) update.is_disliked = 0;
    if (field === 'is_disliked' && value) update.is_favorite = 0;
    await knex(this.TABLE).where({ uid, id: rowId }).update(update).catch(() => {});
    return true;
  }

  async reportPlayed(user, id) {
    await ensureSchema();
    const uid = _getUid(user);
    const knex = this._knex();
    const rowId = _toInt(id);
    if (!uid || !rowId) return false;
    await knex(this.TABLE)
      .where({ uid, id: rowId })
      .increment('play_count', 1)
      .catch(() => {});
    return true;
  }

  async remove(user, id) {
    await ensureSchema();
    const uid = _getUid(user);
    const knex = this._knex();
    const rowId = _toInt(id);
    if (!uid || !rowId) return false;
    await knex(this.TABLE).where({ uid, id: rowId }).del().catch(() => {});
    return true;
  }

  async reprobe(user, id) {
    await ensureSchema();
    const row = await this.findById(user, id);
    if (!row) return null;
    let probe = null;
    try {
      const site = await externalPageScraper.fetchSite(row.url);
      if (site && site.kind === 'image') {
        probe = {
          mediaType: 'image', duration: 0, width: 0, height: 0, status: 1, error: '',
          coverUrl: row.cover_url || row.url, title: '', images: [row.url],
        };
      } else if (site && site.kind === 'media' && site.playUrl) {
        probe = {
          mediaType: site.mediaType || 'video', duration: 0, width: 0, height: 0, status: 1, error: '',
          coverUrl: site.cover || '', title: site.title || '', images: site.images || [], playUrl: site.playUrl,
        };
      } else if (site && site.kind === 'page' && Array.isArray(site.images) && site.images.length) {
        probe = {
          mediaType: 'page', duration: 0, width: 0, height: 0, status: 1, error: '',
          coverUrl: site.cover || site.images[0], title: site.title || '', images: site.images,
        };
      }
    } catch (_) {}
    if (!probe) probe = await _probeMedia(row.url);
    const knex = this._knex();
    const images = Array.isArray(probe.images) ? probe.images : [];
    const update = {
      media_type: probe.mediaType,
      duration: probe.duration,
      width: probe.width,
      height: probe.height,
      probe_status: probe.status,
      probe_error: probe.error || null,
      mtime: new Date(),
    };
    if (images.length) {
      update.images_json = JSON.stringify(images);
      update.image_count = images.length;
    }
    if (probe.playUrl) update.play_url = probe.playUrl;
    if (!_toString(row.cover_url) && probe.coverUrl) update.cover_url = probe.coverUrl;
    if ((!_toString(row.title) || _toString(row.title) === _toString(row.name)) && probe.title) {
      update.title = probe.title;
    }
    await knex(this.TABLE).where({ uid: row.uid, id: row.id }).update(update).catch(() => {});
    return this._rowToItem({
      ...row,
      media_type: update.media_type,
      images_json: update.images_json || row.images_json,
      image_count: update.image_count != null ? update.image_count : row.image_count,
      cover_url: update.cover_url || row.cover_url,
      title: update.title || row.title,
      play_url: update.play_url || row.play_url,
    });
  }

  /**
   * 统一解析一条外链（点开时调用）：
   *  - 网页含视频直链 → 回写 play_url / media_type=video|hls，返回 kind=video（App 内直接播放）
   *  - 网页图集 → 返回 kind=images 与图片列表
   *  - 直链图片 → kind=images 单张
   */
  async resolve(user, id) {
    await ensureSchema();
    const uid = _getUid(user);
    if (!uid) {
      const err = new Error('common.UNAUTHORIZED');
      err.statusCode = 401;
      throw err;
    }
    const row = await this.findById(user, id);
    if (!row) return null;
    const rowUrl = _toString(row.url);
    const rowTitle = _toString(row.title) || _toString(row.name);
    const rowCover = _toString(row.cover_url);
    const rowType = _toString(row.media_type);

    if ((rowType === 'video' || rowType === 'hls') && _toString(row.play_url)) {
      return {
        kind: 'video', id: _toInt(row.id), url: rowUrl, play_url: _toString(row.play_url),
        media_type: rowType, title: rowTitle, cover_url: rowCover, images: [], count: 0,
      };
    }
    if (rowType === 'image') {
      return {
        kind: 'images', id: _toInt(row.id), url: rowUrl, play_url: '',
        media_type: 'image', title: rowTitle, cover_url: rowCover || rowUrl, images: [rowUrl], count: 1,
      };
    }

    let site = null;
    try {
      site = await externalPageScraper.fetchSite(rowUrl);
    } catch (e) {
      Logger.warn('[externalMedia.resolve] parse failed:', e && e.message);
    }
    if (site && site.kind === 'media' && site.playUrl) {
      const title = rowTitle || site.title || '';
      const cover = rowCover || site.cover || '';
      const images = Array.isArray(site.images) ? site.images : [];
      const update = {
        play_url: site.playUrl,
        media_type: site.mediaType || 'video',
        cover_url: cover || null,
        title: title || row.title,
        probe_status: 1,
        probe_error: null,
        mtime: new Date(),
      };
      if (images.length) {
        update.images_json = JSON.stringify(images);
        update.image_count = images.length;
      }
      try {
        await this._knex()(this.TABLE).where({ uid, id: row.id }).update(update);
      } catch (_) {}
      return {
        kind: 'video', id: _toInt(row.id), url: rowUrl, play_url: site.playUrl,
        media_type: update.media_type, title, cover_url: cover, images, count: images.length,
      };
    }
    if (site && site.kind === 'image') {
      return {
        kind: 'images', id: _toInt(row.id), url: rowUrl, play_url: '',
        media_type: 'image', title: rowTitle, cover_url: rowCover || rowUrl, images: [rowUrl], count: 1,
      };
    }
    const data = await this.getImages(user, id, {});
    if (!data) return null;
    return {
      kind: 'images', id: data.id, url: data.url, play_url: '',
      media_type: data.media_type, title: data.title, cover_url: data.cover_url,
      images: data.images || [], count: data.count || (data.images ? data.images.length : 0),
    };
  }

  /**
   * 取某条外链里解析出的图片列表（网页图集）。
   * 已缓存（images_json）直接返回；否则实时抓取解析并回写缓存。refresh=true 强制重新解析。
   */
  async getImages(user, id, options = {}) {
    await ensureSchema();
    const uid = _getUid(user);
    if (!uid) {
      const err = new Error('common.UNAUTHORIZED');
      err.statusCode = 401;
      throw err;
    }
    const row = await this.findById(user, id);
    if (!row) return null;
    const refresh = options && options.refresh === true;
    let images = refresh ? [] : _parseImagesJson(row.images_json);
    let title = _toString(row.title) || _toString(row.name);
    let coverUrl = _toString(row.cover_url);
    let mediaType = _toString(row.media_type);

    if (images.length === 0) {
      if (mediaType === 'image') {
        images = [_toString(row.url)];
        coverUrl = coverUrl || _toString(row.url);
      } else {
        try {
          const album = await externalPageScraper.fetchAlbum(row.url);
          if (album && Array.isArray(album.images) && album.images.length) {
            images = album.images;
            if (!coverUrl) coverUrl = album.cover || album.images[0];
            if (
              album.title &&
              (!title || title === _toString(row.name) || _looksLikeJunkTitle(title))
            ) {
              title = album.title;
            }
            mediaType = 'page';
          }
          if (images.length > 0) {
            const knex = this._knex();
            await knex(this.TABLE).where({ uid, id: row.id }).update({
              images_json: JSON.stringify(images),
              image_count: images.length,
              cover_url: coverUrl || null,
              title: title || row.title,
              media_type: mediaType,
              probe_status: 1,
              mtime: new Date(),
            }).catch(() => {});
          }
        } catch (e) {
          Logger.warn('[externalMedia.getImages] scrape failed:', e && e.message);
        }
      }
    }
    return {
      id: _toInt(row.id),
      url: _toString(row.url),
      title: title || _toString(row.name),
      cover_url: coverUrl,
      media_type: mediaType || 'unknown',
      images,
      count: images.length,
    };
  }

  _rowToItem(row) {
    return {
      id: _toInt(row.id),
      url: _toString(row.url),
      name: _toString(row.name),
      media_type: _toString(row.media_type) || 'unknown',
      duration: _toInt(row.duration),
      width: _toInt(row.width),
      height: _toInt(row.height),
      cover_url: _toString(row.cover_url),
      is_favorite: _toInt(row.is_favorite) === 1,
      is_disliked: _toInt(row.is_disliked) === 1,
      play_count: _toInt(row.play_count),
      probe_status: _toInt(row.probe_status),
      zone: _toString(row.zone) || 'video',
      source_id: _toInt(row.source_id),
      title: _toString(row.title),
      download_status: _toInt(row.download_status),
      local_path: _toString(row.local_path),
      image_count: _toInt(row.image_count),
      play_url: _toString(row.play_url),
    };
  }

  /**
   * 阶段2：分页列表（无限滚动用）。按 zone / source_id / favorite / media_type 过滤，
   * offset+limit 分页，返回 has_more。图片视频集中显示时按 id 倒序。
   */
  async listPaged(user, input = {}) {
    await ensureSchema();
    const uid = _getUid(user);
    if (!uid) {
      const err = new Error('common.UNAUTHORIZED');
      err.statusCode = 401;
      throw err;
    }
    const knex = this._knex();
    const body = input || {};
    const limit = Math.min(MAX_LIMIT, Math.max(1, _toInt(body.limit) || DEFAULT_LIMIT));
    const offset = Math.max(0, _toInt(body.offset));
    const zone = _toString(body.zone).toLowerCase();
    const sourceId = _toInt(body.source_id);
    const mediaType = _toString(body.media_type).toLowerCase();
    const keyword = _toString(body.keyword);
    const favoriteOnly = body.favorite_only === true;
    const downloadedOnly = body.downloaded_only === true;

    let base = knex(this.TABLE).where({ uid });
    if (zone && ['image', 'video', 'short'].includes(zone)) base = base.where({ zone });
    if (sourceId > 0) {
      // 源与分类标签各自独立：选中源只看该源地址解析出的内容，选中标签只看该标签地址的内容
      base = base.where({ source_id: sourceId });
    }
    if (mediaType === 'video' || mediaType === 'hls') base = base.whereIn('media_type', ['video', 'hls']);
    else if (mediaType) base = base.where({ media_type: mediaType });
    if (favoriteOnly) base = base.where({ is_favorite: 1 });
    if (downloadedOnly) base = base.where({ download_status: 2 });
    if (keyword) {
      base = base.where(function () {
        this.where('name', 'like', `%${keyword}%`).orWhere('title', 'like', `%${keyword}%`).orWhere('url', 'like', `%${keyword}%`);
      });
    }

    const rows = await base.clone().orderBy('id', 'desc').limit(limit + 1).offset(offset).catch(() => []);
    const hasMore = rows.length > limit;
    const items = rows.slice(0, limit).map(r => this._rowToItem(r));
    const countRow = await base.clone().clear('select').count({ c: '*' }).first().catch(() => ({ c: 0 }));
    return { items, has_more: hasMore, total: _toInt(countRow && countRow.c), offset, limit };
  }

  /** 阶段2：批量取"喜爱"项（下载喜爱用），上限 2000 条 */
  async listFavorites(user) {
    await ensureSchema();
    const uid = _getUid(user);
    if (!uid) return [];
    const knex = this._knex();
    const rows = await knex(this.TABLE).where({ uid, is_favorite: 1 }).orderBy('source_id', 'asc').orderBy('id', 'asc').limit(2000).catch(() => []);
    return (rows || []).map(r => this._rowToItem(r));
  }
}

function _toInt(v) {
  const n = Number(v || 0) || 0;
  return Number.isFinite(n) ? Math.trunc(n) : 0;
}

module.exports = new ExternalMediaService();
