const path = require('path');
const knexUtil = require('../../../../db/knexUtil');
const dbUtil = require('../../../../db/dbUtil');
const tableExternalMedia = require('../../../../db/table/tableExternalMedia');
const tableExternalSource = require('../../../../db/table/tableExternalSource');
const tableExternalLink = require('../../../../db/table/tableExternalLink');
const Logger = require('../../../../utils/logger');
const VideoFfprobeUtil = require('../../../../utils/videoFfprobeUtil');
const config = require('../../../../config/config');
const externalPageScraper = require('./externalPageScraper');
const magnetScraper = require('./magnetScraper');

const MAX_URLS_PER_BATCH = 200;
const MAX_URL_LENGTH = 4000;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;
// 图集异步解析：任务超过该时间没有进度写入视为失联（可重启）
const IMAGE_PARSE_STALE_MS = 120000;
const _imageParseJobs = new Map(); // `${uid}:${itemId}` -> { cancelled, finished, promise }

let _schemaReady = null;
function ensureSchema() {
  if (!_schemaReady) {
    _schemaReady = (async () => {
      await tableExternalMedia.createTable();
      await tableExternalLink.createTable();
      await tableExternalMedia.createIndexes();
      await _backfillLinkArchive();
    })().catch(err => {
      _schemaReady = null;
      throw err;
    });
  }
  return _schemaReady;
}

/**
 * 历史数据回填：早期「添加网址」直接 import 入库，没有链接存档记录（source_id=0 且 link_id=0）。
 * 启动时把这些旧条目补建 external_link 存档并回挂 link_id，使它们能在「添加网址」的链接存档里
 * 正常展示、修改、移除；已回挂的条目不会重复处理。
 */
async function _backfillLinkArchive() {
  try {
    const knex = _knex();
    const mediaTable = tableExternalMedia.tableName;
    const linkTable = tableExternalLink.tableName;
    const rows = await knex(mediaTable)
      .where({ source_id: 0, link_id: 0 })
      .whereNotNull('url')
      .whereNot('url', '')
      .select('id', 'uid', 'zone', 'name', 'url', 'ctime')
      .orderBy('id', 'asc')
      .limit(5000);
    if (!rows || !rows.length) return;
    const groups = new Map();
    for (const r of rows) {
      const uid = Number(r.uid || 0) || 0;
      const url = String(r.url || '').trim();
      if (!uid || !url) continue;
      const key = `${uid}\u0000${url}`;
      let g = groups.get(key);
      if (!g) {
        const z = String(r.zone || '').toLowerCase();
        g = {
          uid,
          url,
          zone: ['image', 'video', 'short'].includes(z) ? z : '',
          name: String(r.name || ''),
          ctime: r.ctime || new Date(),
          ids: [],
        };
        groups.set(key, g);
      }
      g.ids.push(r.id);
    }
    for (const g of groups.values()) {
      let linkRow = await knex(linkTable).where({ uid: g.uid, url: g.url }).first().catch(() => null);
      let linkId = linkRow ? Number(linkRow.id) || 0 : 0;
      if (!linkId) {
        const now = new Date();
        const inserted = await knex(linkTable).insert(
          { uid: g.uid, zone: g.zone, name: g.name, url: g.url, ctime: g.ctime || now, mtime: now },
          'id'
        );
        const first = Array.isArray(inserted) ? inserted[0] : inserted;
        linkId = Number(first && typeof first === 'object' ? first.id : first) || 0;
      }
      if (linkId) {
        for (let i = 0; i < g.ids.length; i += 200) {
          await knex(mediaTable)
            .whereIn('id', g.ids.slice(i, i + 200))
            .where({ link_id: 0, source_id: 0 })
            .update({ link_id: linkId })
            .catch(() => {});
        }
      }
    }
    Logger.info(`[externalMedia] 链接存档回填完成: ${groups.size} 条链接 / ${rows.length} 个旧条目`);
  } catch (e) {
    Logger.warn('[externalMedia] 链接存档回填失败:', e && e.message);
  }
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

/** 磁力解析出的体积文本（如 "1.4 GB" / "860MB"）换算成字节；解析不到返回 0。 */
function _sizeTextToBytes(raw) {
  const s = _toString(raw).replace(/,/g, '');
  const m = /^([0-9]+(?:\.[0-9]+)?)\s*(B|KB|MB|GB|TB)?$/i.exec(s);
  if (!m) return 0;
  const num = Number(m[1]);
  if (!Number.isFinite(num) || num <= 0) return 0;
  const unit = (m[2] || 'B').toUpperCase();
  const pow = { B: 0, KB: 1, MB: 2, GB: 3, TB: 4 }[unit] ?? 0;
  return Math.round(num * Math.pow(1024, pow));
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

/** 种子元数据直链规范化：aria2 支持 http/https/ftp 直连，ftp 不能被普通 URL 清洗丢掉。 */
function _normalizeTorrentUrl(raw) {
  let u = _toString(raw);
  if (!u) return '';
  try {
    const parsed = new URL(u);
    if (!['http:', 'https:', 'ftp:'].includes(parsed.protocol)) return '';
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

/**
 * 通过本机流代理用 ffprobe 探测 hls/远程视频的真实宽高。
 * 外链短视频站（刷视频站）的 HLS 多为 AES-128 加密或带鉴权，直接对上游地址 ffprobe 常失败，
 * 但经 stream_proxy（会重写 KEY/分片到同源、处理代理路由）后能正常读到 resolution。
 * 失败/超时返回 {width:0,height:0}，调用方按「未知」处理，不影响主流程。
 */
async function _probeDimsViaProxy(playUrl, opts = {}) {
  const url = _toString(playUrl);
  if (!/^https?:\/\//i.test(url)) return { width: 0, height: 0 };
  const port = Number(
    process.env.WORKER_PORT ||
    process.env.PORT ||
    (config.app && config.app.port) ||
    config.port ||
    6789
  ) || 6789;
  // 仅借代理重写播放列表/分片以便 ffprobe 探测，不启用缓存：
  // 导入/同步/回填分辨率时不能触发视频整条下载或写入缓存（看才缓存，视频区不预加载）。
  const proxyUrl =
    `http://127.0.0.1:${port}/api/video/external_media/stream_proxy` +
    `?url=${encodeURIComponent(url)}`;
  try {
    const probed = await Promise.race([
      VideoFfprobeUtil.probeVideo(proxyUrl),
      new Promise((_, reject) => setTimeout(() => reject(new Error('probe_timeout')), opts.timeoutMs || 15000)),
    ]);
    const w = _toInt(probed && probed.width);
    const h = _toInt(probed && probed.height);
    if (w > 0 && h > 0) return { width: w, height: h };
  } catch (_) {}
  return { width: 0, height: 0 };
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
  /**
   * 把一批磁力搜索结果直接写入外链表（zone='magnet'），供磁力分区网格像视频/图片一样
   * 按源/标签展示与无限滚动。去重按 (uid,url=magnet)。返回 {added, skipped, items}。
   */
  async importMagnetEntries(user, entries, opts = {}) {
    await ensureSchema();
    const uid = _getUid(user);
    if (!uid) {
      const err = new Error('common.UNAUTHORIZED');
      err.statusCode = 401;
      throw err;
    }
    const list = Array.isArray(entries) ? entries : [];
    const sourceId = _toInt(opts.source_id);
    const title0 = _toString(opts.title);
    const originUrl = _normalizeUrl(opts.origin_url) || '';
    const knex = this._knex();
    const cleaned = [];
    const seen = new Set();
    for (const e of list) {
      if (!e) continue;
      const magnet = _toString(e.magnet);
      if (!magnet || !/^magnet:/i.test(magnet)) continue;
      if (seen.has(magnet)) continue;
      seen.add(magnet);
      cleaned.push(e);
      if (cleaned.length >= 500) break;
    }
    if (!cleaned.length) return { added: 0, skipped: 0, items: [] };
    const existingRows = await knex(this.TABLE)
      .select('id', 'url')
      .where({ uid })
      .whereIn('url', cleaned.map(e => _toString(e.magnet)))
      .catch(() => []);
    const existingMap = new Map((existingRows || []).map(r => [r.url, _toInt(r.id)]));
    const existing = new Set(existingMap.keys());
    // 已存在但属于某源/标签：补挂归属，让它在对应源下也能看到
    for (const e of cleaned) {
      const magnet = _toString(e.magnet);
      const hit = existingMap.get(magnet);
      if (!hit || !sourceId) continue;
      const detailUrl = _normalizeUrl(e.detailUrl);
      const fileSize = _sizeTextToBytes(e.size);
      const torrentUrl = _normalizeTorrentUrl(e.torrentUrl);
      await knex(this.TABLE).where({ uid, id: hit }).update({
        zone: 'magnet', source_id: sourceId, origin_url: originUrl || magnet, mtime: new Date(),
        ...(detailUrl ? { detail_url: detailUrl } : {}),
        ...(fileSize > 0 ? { file_size: fileSize } : {}),
        ...(torrentUrl ? { torrent_url: torrentUrl } : {}),
      }).catch(() => {});
    }
    const toInsert = cleaned.filter(e => !existing.has(_toString(e.magnet)));
    const items = [];
    const now = new Date();
    let chain = Promise.resolve();
    for (const e of toInsert) {
      const magnet = _toString(e.magnet);
      const infohash = _toString(e.infohash) || magnetScraper.infohashFromMagnet(magnet);
      const title = _toString(e.title) || infohash || magnet.slice(0, 60);
      const row = {
        uid,
        url: magnet,
        name: title,
        media_type: 'magnet',
        duration: 0,
        width: 0,
        height: 0,
        cover_url: _normalizeUrl(e.cover) || null,
        play_count: 0,
        is_favorite: 0,
        is_disliked: 0,
        probe_status: 1,
        probe_error: null,
        zone: 'magnet',
        source_id: sourceId,
        link_id: 0,
        origin_url: originUrl || magnet,
        detail_url: _normalizeUrl(e.detailUrl) || null,
        title,
        images_json: null,
        image_count: 0,
        play_url: null,
        magnet_url: magnet,
        infohash: infohash || null,
        file_size: _sizeTextToBytes(e.size),
        torrent_url: _normalizeTorrentUrl(e.torrentUrl),
        ctime: now,
        mtime: now,
      };
      const job = chain.then(async () => {
        try {
          const inserted = await knex(this.TABLE).insert(row, 'id');
          const first = Array.isArray(inserted) ? inserted[0] : inserted;
          const id = _toInt(first && typeof first === 'object' ? first.id : first);
          const saved = id > 0 ? { ...row, id } : await knex(this.TABLE).where({ uid, url: magnet }).first();
          if (saved) items.push(this._rowToItem(saved));
        } catch (err) {
          Logger.warn('[externalMedia.importMagnet] insert failed:', err && err.message);
        }
      }).catch(() => {});
      chain = job;
      await job;
    }
    void title0;
    return { added: items.length, skipped: existing.size, items };
  }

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
        ['image', 'video', 'short', 'magnet'].includes(zoneRaw) && urlObj.zone_auto !== true;
      prepared.push({
        url,
        name: _toString(urlObj.name) || _nameFromUrl(url),
        coverUrl: _normalizeUrl(urlObj.cover_url) || '',
        zone: zoneExplicit ? zoneRaw : (guessedType === 'image' ? 'image' : (['video', 'short', 'magnet'].includes(zoneRaw) ? zoneRaw : 'video')),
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
    // 站点规则把该 URL 识别成列表/连续播放后，URL 自身不应再作为图集条目存在：
    // 早期规则未生效时同一 URL 会被存成包含导航图标的 page 条目，重新导入/刷新源时用此集合清理
    const supersededUrls = new Set();
    for (const p of prepared) {
      let handled = false;
      // 磁力源/磁力链接：解析页面里的 magnet 条目，或本身就是一条 magnet 链接
      if (p.zone === 'magnet' || /^magnet:/i.test(p.url)) {
        try {
          let entries = [];
          if (/^magnet:/i.test(p.url)) {
            const ih = magnetScraper.infohashFromMagnet(p.url);
            entries = [{ title: p.title || p.name || '', magnet: p.url, infohash: ih, size: '', cover: p.coverUrl || '' }];
          } else {
            const listing = await magnetScraper.fetchMagnetListing(p.url);
            entries = Array.isArray(listing && listing.entries) ? listing.entries : [];
            // 列表条目常常只给详情页链接（magnet 在详情页里）：逐条补全为真正的 magnet
            if (entries.some(e => e && !e.magnet && e.detailUrl)) {
              entries = await magnetScraper.resolveEntries(entries, { limit: 60, concurrency: 16 });
            }
          }
          for (const e of entries) {
            if (!e || !e.magnet) continue;
            expanded.push({
              url: e.magnet,
              name: e.title || (e.infohash || ''),
              coverUrl: e.cover || p.coverUrl || '',
              zone: 'magnet',
              zoneExplicit: true,
              sourceId: p.sourceId,
              linkId: p.linkId,
              title: e.title || '',
              originUrl: p.originUrl || p.url,
              detailUrl: e.detailUrl || '',
              lockZone: true,
              prescanned: {
                mediaType: 'magnet',
                images: [],
                coverUrl: e.cover || p.coverUrl || '',
                title: e.title || '',
                playUrl: '',
                magnetUrl: e.magnet || '',
                infohash: e.infohash || magnetScraper.infohashFromMagnet(e.magnet || ''),
                fileSize: _sizeTextToBytes(e.size),
                // 列表行（u9a9 等）自带的 .torrent 直链：aria2 直连下载元数据后注入 libtorrent，
                // 不必再走慢速 DHT 磁力解析
                torrentUrl: e.torrentUrl || '',
              },
            });
          }
          // 磁力意图的条目即使一条都没解析出来，也绝不回退到通用站点解析：
          // 否则会把首页几张广告图当成 page/image 条目写进 zone='magnet'（历史 bug）。
          handled = true;
        } catch (err) {
          Logger.warn('[externalMedia.import] magnet parse failed:', err && err.message);
          // 同上：磁力源解析失败也视为已处理，不落到通用站点解析去抓广告图
          handled = true;
        }
      }
      const guessed = _guessTypeFromUrl(p.url);
      if (handled) {
        // 已按磁力展开
      } else if (guessed === 'image') {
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
                  // 刷视频站的横/竖屏分块 feed 已给出方向与名义分辨率：
                  // 直接带入，供 getFeed 的横竖屏过滤精确命中（不足时再由 backfillDimensions 用 ffprobe 校正）
                  width: _toInt(e.width),
                  height: _toInt(e.height),
                },
              });
            }
            supersededUrls.add(p.url);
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
            supersededUrls.add(p.url);
            handled = true;
          } else {
            // 诊断用：记录站点解析未产出条目的原因（kind/error），便于排查安装版解析失败
            Logger.warn(
              '[externalMedia.import] site parse empty:',
              JSON.stringify({ url: p.url, kind: (site && site.kind) || '', error: (site && site.error) || '' })
            );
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
    let existingRows = await knex(this.TABLE)
      .select('id', 'url', 'media_type')
      .where({ uid })
      .whereIn('url', uniq.map(p => p.url))
      .catch(() => []);
    // 自愈历史坏记录：同一 URL 曾被旧解析存成图集（page/image），现在规则已能展开成列表/连续播放，
    // 删除旧的图集条目，让本次展开出的视频条目正常入库（否则旧 URL 已存在会一直被跳过）
    if (supersededUrls.size) {
      const stale = (existingRows || []).filter(
        (r) => supersededUrls.has(r.url) && ['page', 'image'].includes(_toString(r.media_type))
      );
      for (const r of stale) {
        await knex(this.TABLE).where({ uid, id: _toInt(r.id) }).del().catch(() => {});
      }
      if (stale.length) {
        const staleIds = new Set(stale.map((r) => _toInt(r.id)));
        existingRows = existingRows.filter((r) => !staleIds.has(_toInt(r.id)));
      }
    }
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
        ...(p.detailUrl ? { detail_url: _toString(p.detailUrl) } : {}),
        ...(p.prescanned && _toInt(p.prescanned.fileSize) > 0
          ? { file_size: _toInt(p.prescanned.fileSize) }
          : {}),
        // 老数据（本次修复前导入的刷视频条目）宽高为 0：若源现在能给出方向分辨率则补上。
        // 仅在该维度仍为 0 时更新，绝不覆盖 backfillDimensions 已用 ffprobe 探测出的真实值。
        ...(p.prescanned && _toInt(p.prescanned.width) > 0 && _toInt(p.prescanned.height) > 0
          ? {
              width: knex.raw('CASE WHEN width > 0 THEN width ELSE ? END', [_toInt(p.prescanned.width)]),
              height: knex.raw('CASE WHEN height > 0 THEN height ELSE ? END', [_toInt(p.prescanned.height)]),
            }
          : {}),
      }).catch(() => {});
    }

    const items = new Array(toInsert.length).fill(null);
    // 并发探测（每个链接的抓取/ffprobe 互不依赖），每完成一条就立即入库，
    // 让前端轮询/刷新时能边解析边看到已完成的条目，而不是全部解析完才出现。
    let insertChain = Promise.resolve();
    const insertRow = async (idx, p, probe) => {
      const now = new Date();
      const isImageLike = probe.mediaType === 'image' || probe.mediaType === 'page';
      // 列表/刷视频展开出的条目已在展开阶段确定了分区（图片库/视频/短视频），不再按 media_type 覆盖
      let zone = !p.zoneExplicit && !p.lockZone && isImageLike ? 'image' : p.zone;
      // 磁力区只收 media_type='magnet' 的条目。若某条被通用探测成图片/网页，
      // 决不能让它落进磁力区造成「图片跑磁力区」——归位到图片区。
      if (zone === 'magnet' && probe.mediaType !== 'magnet') {
        zone = isImageLike ? 'image' : 'video';
      }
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
        detail_url: _toString(p.detailUrl) || null,
        title,
        images_json: images.length ? JSON.stringify(images) : null,
        image_count: images.length,
        play_url: probe.playUrl || null,
        magnet_url: probe.magnetUrl || null,
        infohash: probe.infohash || null,
        file_size: _toInt(probe.fileSize),
        torrent_url: _normalizeTorrentUrl(probe.torrentUrl || p.torrentUrl),
        ctime: now,
        mtime: now,
      };
      try {
        const inserted = await knex(this.TABLE).insert(row, 'id');
        const first = Array.isArray(inserted) ? inserted[0] : inserted;
        const id = _toInt(first && typeof first === 'object' ? first.id : first);
        const saved = id > 0 ? { ...row, id } : await knex(this.TABLE).where({ uid, url: p.url }).first();
        if (saved) items[idx] = this._rowToItem(saved);
      } catch (e) {
        Logger.warn('[externalMedia.import] insert failed:', e && e.message);
      }
    };
    const runProbe = async (idx) => {
      const p = toInsert[idx];
      const probe = p.prescanned
        ? {
            mediaType: p.prescanned.mediaType,
            duration: 0,
            // 预解析条目若已带方向分辨率（如刷视频站横/竖屏 feed），直接采用；否则留 0 待 backfillDimensions 探测
            width: _toInt(p.prescanned.width),
            height: _toInt(p.prescanned.height),
            status: 1,
            error: '',
            coverUrl: p.prescanned.coverUrl || '',
            title: p.prescanned.title || '',
            images: p.prescanned.images || [],
            playUrl: p.prescanned.playUrl || '',
            magnetUrl: p.prescanned.magnetUrl || '',
            infohash: p.prescanned.infohash || '',
            torrentUrl: p.prescanned.torrentUrl || '',
          }
        : await _probeMedia(p.url);
      // SQLite 写入串行化，避免并发写冲突；探测本身已经是并发的
      const job = insertChain.then(() => insertRow(idx, p, probe)).catch(() => {});
      insertChain = job;
      await job;
    };
    const PROBE_CONCURRENCY = Math.min(4, Math.max(1, toInsert.length));
    let cursor = 0;
    const workers = [];
    for (let w = 0; w < PROBE_CONCURRENCY; w++) {
      workers.push((async () => {
        while (true) {
          const idx = cursor++;
          if (idx >= toInsert.length) return;
          await runProbe(idx);
        }
      })());
    }
    await Promise.all(workers);
    const importedItems = items.filter(Boolean);
    return { added: importedItems.length, skipped: existing.size, items: importedItems };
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
    if (zone && ['image', 'video', 'short', 'magnet'].includes(zone)) query = query.where({ zone });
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

    // 候选池：按 play_count 升序（优先少播放），同档内用 RANDOM() 随机打散后截断。
    // 关键修复：此前只有 orderBy('play_count','asc')，所有条目 play_count=0 时 SQLite
    // 按 id 升序稳定返回，limit(N) 永远只取到最早导入的那一批（老源霸屏、新导入源一条都进不来）。
    // 加 RANDOM() 后从全部最低播放档里均匀随机取样，多源自然均衡、新源也能刷到。
    const poolSize = Math.max(limit * 8, 200);
    const applyBaseOrder = (q) =>
      q.orderBy('play_count', 'asc').orderByRaw('RANDOM()').limit(poolSize);

    // 横竖屏推送：优先只推与当前方向匹配的条目；短视频站点绝大多数是竖屏内容，
    // 某一方向可能完全没有内容（如横屏下的竖屏源），此时用其它条目补足，避免空场。
    let rows;
    if (orientation === 'landscape' || orientation === 'portrait') {
      const matchCond = orientation === 'landscape' ? 'width > height' : 'width < height';
      const matched = await query
        .clone()
        .where('width', '>', 0)
        .where('height', '>', 0)
        .whereRaw(matchCond)
        .orderBy('play_count', 'asc')
        .orderByRaw('RANDOM()')
        .limit(poolSize)
        .catch(() => []);
      const matchedRows = Array.isArray(matched) ? matched : [];
      if (matchedRows.length >= limit) {
        // 匹配当前方向的条目充足：只在这些里随机
        rows = this._randomPick(matchedRows, limit);
      } else {
        // 匹配项不足：先用匹配项，再用其余条目随机补足（保持方向优先，同时不空场）
        const picked = matchedRows.slice();
        const need = limit - picked.length;
        if (need > 0) {
          const pickedIds = new Set(picked.map(r => _toInt(r.id)));
          const rest = await applyBaseOrder(query.clone()).catch(() => []);
          const extra = this._randomPick(
            (rest || []).filter(r => !pickedIds.has(_toInt(r.id))),
            need
          );
          rows = picked.concat(extra);
        } else {
          rows = picked;
        }
      }
    } else {
      rows = this._randomPick(await applyBaseOrder(query.clone()).catch(() => []), limit);
    }

    const items = (rows || []).map(row => this._rowToItem(row));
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

  /**
   * 磁力直链解析：拿到条目的 .torrent 直链（供 aria2 直取元数据后注入 libtorrent）。
   * 优先用库里已保存的 torrent_url（u9a9 等列表行解析时已写入）；没有则现场解析：
   *   1) magnet 自带 xs= 元数据直链；
   *   2) 抓详情页提取 .torrent 下载链接（详情页缺失时先按 infohash 从列表页反查详情页）。
   * 解析成功回写库（torrent_url / detail_url / infohash），下次直接命中缓存。
   * 返回 { torrentUrl, infohash, detailUrl, cached }。
   */
  async resolveMagnetDirect(user, input = {}) {
    await ensureSchema();
    const uid = _getUid(user);
    const id = _toInt(input.id);
    const knex = this._knex();
    const row = (uid > 0 && id > 0)
      ? await knex(this.TABLE).where({ uid, id }).first().catch(() => null)
      : null;
    const cachedUrl = _normalizeTorrentUrl(row && row.torrent_url);
    const magnet = _toString(input.magnet) || _toString(row && (row.magnet_url || row.url));
    const infohash = _toString(input.infohash) || _toString(row && row.infohash) ||
      magnetScraper.infohashFromMagnet(magnet);
    let detailUrl = _normalizeUrl(input.url) || _normalizeUrl(row && row.detail_url) ||
      _normalizeUrl(row && row.origin_url);
    if (cachedUrl) {
      return { torrentUrl: cachedUrl, infohash, detailUrl: detailUrl || '', cached: true };
    }
    let torrentUrl = '';
    // 1) magnet 自带 xs= 元数据直链
    const ml = magnetScraper.metadataLinkFromMagnet(magnet);
    if (ml && ml.kind === 'metadata') torrentUrl = _normalizeTorrentUrl(ml.url);
    // 2) 现场解析详情页 .torrent 直链
    if (!torrentUrl && detailUrl) {
      // 拿到的是列表页（origin_url / 搜索页）时先按 infohash 反查真正详情页
      if (infohash && !detailUrl.toLowerCase().includes(infohash.toLowerCase())) {
        try {
          const found = await magnetScraper.findDetailUrlByHash(detailUrl, infohash);
          if (found) detailUrl = found;
        } catch (_) {}
      }
      try {
        const d = await magnetScraper.fetchMagnetDetail(detailUrl);
        const mags = Array.isArray(d && d.magnets) ? d.magnets : [];
        const hit = mags.find(m => m && _normalizeTorrentUrl(m.torrentUrl));
        torrentUrl = _normalizeTorrentUrl((hit && hit.torrentUrl) || (d && d.torrentUrl) || '');
      } catch (_) {}
    }
    if (torrentUrl && row && id > 0) {
      const update = { torrent_url: torrentUrl, mtime: new Date() };
      if (detailUrl && !_toString(row.detail_url)) update.detail_url = detailUrl;
      if (infohash && !_toString(row.infohash)) update.infohash = infohash;
      await knex(this.TABLE).where({ uid, id }).update(update).catch(() => {});
    }
    return { torrentUrl, infohash, detailUrl: detailUrl || '', cached: false };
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
   * 批量回填视频宽高：把视频/短视频分区里 width/height 仍为 0 的 hls 条目，
   * 经本机流代理用 ffprobe 探测真实分辨率并写回。横竖屏推送依赖 width/height 判定方向，
   * 而刷视频站导入的 HLS 条目（prescanned，probe_status=1）此前从不补探测，宽高永远是 0，
   * 导致「横屏只推横屏、竖屏只推竖屏」形同虚设。此方法在导入完成/下载完成后调用即可补上。
   *
   * opts: { zone, sourceId, limit, concurrency, timeoutMs }
   * 返回 { scanned, updated, failed }
   */
  async backfillDimensions(user, opts = {}) {
    await ensureSchema();
    const uid = _getUid(user);
    if (!uid) return { scanned: 0, updated: 0, failed: 0 };
    const knex = this._knex();
    const zone = _toString(opts.zone).toLowerCase();
    const sourceId = _toInt(opts.sourceId || opts.source_id);
    const limit = Math.min(500, Math.max(1, _toInt(opts.limit) || 60));
    const concurrency = Math.min(6, Math.max(1, _toInt(opts.concurrency) || 3));
    const timeoutMs = _toInt(opts.timeoutMs) || 15000;

    let query = knex(this.TABLE)
      .where({ uid })
      .whereIn('media_type', ['hls', 'video'])
      .where(function () {
        this.where('width', '<=', 0).orWhere('height', '<=', 0);
      });
    if (zone && ['video', 'short'].includes(zone)) query = query.where({ zone });
    else query = query.whereIn('zone', ['video', 'short']);
    if (sourceId > 0) query = query.where({ source_id: sourceId });

    const rows = await query.orderBy('id', 'desc').limit(limit).catch(() => []);
    const list = Array.isArray(rows) ? rows : [];
    let updated = 0;
    let failed = 0;
    let cursor = 0;
    const runOne = async (row) => {
      const target = _toString(row.play_url) || _toString(row.url);
      const dims = await _probeDimsViaProxy(target, { zone: row.zone, timeoutMs });
      if (dims.width > 0 && dims.height > 0) {
        await knex(this.TABLE)
          .where({ uid, id: _toInt(row.id) })
          .update({ width: dims.width, height: dims.height, mtime: new Date() })
          .catch(() => {});
        updated++;
      } else {
        failed++;
      }
    };
    const workers = [];
    for (let w = 0; w < Math.min(concurrency, list.length); w++) {
      workers.push((async () => {
        while (true) {
          const idx = cursor++;
          if (idx >= list.length) return;
          await runOne(list[idx]).catch(() => { failed++; });
        }
      })());
    }
    if (workers.length) await Promise.all(workers);
    return { scanned: list.length, updated, failed };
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
   * 已缓存（images_json）直接返回；否则启动解析任务并等待完成。refresh=true 强制重新解析。
   * 解析过程按页增量写库（见 _startImagesParse），供 getImagesStream 轮询实现「边解析边展示」。
   */
  async getImages(user, id, options = {}) {
    await ensureSchema();
    const uid = _getUid(user);
    if (!uid) {
      const err = new Error('common.UNAUTHORIZED');
      err.statusCode = 401;
      throw err;
    }
    let row = await this.findById(user, id);
    if (!row) return null;
    const refresh = !!(options && options.refresh === true);

    if (_toString(row.media_type) === 'image') {
      const url = _toString(row.url);
      return {
        id: _toInt(row.id),
        url,
        title: _toString(row.title) || _toString(row.name),
        cover_url: _toString(row.cover_url) || url,
        media_type: 'image',
        images: [url],
        count: 1,
      };
    }

    let images = refresh ? [] : _parseImagesJson(row.images_json);
    const status = _toInt(row.image_parse_status);
    if (images.length === 0 || refresh || status === 1) {
      const key = `${uid}:${_toInt(row.id)}`;
      let job = _imageParseJobs.get(key);
      if (refresh) {
        job = await this._startImagesParse(uid, row, { refresh: true });
      } else if (status === 1 && !(Date.now() - _toInt(row.image_parse_ts) > IMAGE_PARSE_STALE_MS)) {
        if (!job || job.finished || job.cancelled) {
          // 其他 worker 正在解析：轮询数据库等待完成
          job = null;
          const deadline = Date.now() + IMAGE_PARSE_STALE_MS + 60000;
          while (Date.now() < deadline) {
            await new Promise(r => setTimeout(r, 300));
            const latest = await this.findById(user, id);
            if (!latest) break;
            const st = _toInt(latest.image_parse_status);
            if (st !== 1 || Date.now() - _toInt(latest.image_parse_ts) > IMAGE_PARSE_STALE_MS) break;
          }
        }
      } else {
        job = await this._startImagesParse(uid, row, { refresh: false });
      }
      if (job && job.promise) {
        try { await job.promise; } catch (_) {}
      }
      row = (await this.findById(user, id)) || row;
      images = _parseImagesJson(row.images_json);
    }
    return {
      id: _toInt(row.id),
      url: _toString(row.url),
      title: _toString(row.title) || _toString(row.name),
      cover_url: _toString(row.cover_url),
      media_type: _toString(row.media_type) || 'unknown',
      images,
      count: images.length,
    };
  }

  /**
   * 渐进式获取图集图片（前端轮询用）：立即返回当前已解析出的图片 + 是否仍在解析。
   * 首次调用（不带 poll）会在无缓存/失败后启动/重试后台解析任务；
   * 之后每次轮询带 poll=true 只读取分页写入数据库的进度，避免失败后无限重试。
   */
  async getImagesStream(user, id, options = {}) {
    await ensureSchema();
    const uid = _getUid(user);
    if (!uid) {
      const err = new Error('common.UNAUTHORIZED');
      err.statusCode = 401;
      throw err;
    }
    let row = await this.findById(user, id);
    if (!row) return null;
    if (_toString(row.media_type) === 'image') {
      const url = _toString(row.url);
      return {
        id: _toInt(row.id),
        url,
        title: _toString(row.title) || _toString(row.name),
        cover_url: _toString(row.cover_url) || url,
        media_type: 'image',
        images: [url],
        count: 1,
        parsing: false,
        complete: true,
        error: '',
      };
    }
    const refresh = !!(options && options.refresh === true);
    const poll = !!(options && options.poll === true);
    const rowId = _toInt(row.id);
    const key = `${uid}:${rowId}`;
    const cachedImages = refresh ? [] : _parseImagesJson(row.images_json);
    const status = _toInt(row.image_parse_status);
    const stale = status === 1 && (Date.now() - _toInt(row.image_parse_ts) > IMAGE_PARSE_STALE_MS);
    const job = _imageParseJobs.get(key);
    const jobRunningHere = !!(job && !job.finished && !job.cancelled);

    if (refresh) {
      await this._startImagesParse(uid, row, { refresh: true });
    } else if (status === 1) {
      if (stale && !jobRunningHere) {
        // 上次解析所在进程已退出/卡死：重启
        await this._startImagesParse(uid, row, { refresh: false });
      }
      // 否则：本进程任务进行中或其它 worker 正在解析，直接读库拿当前进度
    } else if (cachedImages.length === 0 && !poll) {
      // 首次打开且无缓存（含上次失败 status=3）：启动/重试一次；轮询阶段失败不再无限重试
      await this._startImagesParse(uid, row, { refresh: false });
    }
    row = (await this.findById(user, id)) || row;
    const images = _parseImagesJson(row.images_json);
    const st = _toInt(row.image_parse_status);
    const parsing = st === 1;
    return {
      id: rowId,
      url: _toString(row.url),
      title: _toString(row.title) || _toString(row.name),
      cover_url: _toString(row.cover_url),
      media_type: _toString(row.media_type) || 'unknown',
      images,
      count: images.length,
      parsing,
      complete: !parsing && (st === 2 || images.length > 0),
      error: _toString(row.image_parse_error),
    };
  }

  /** 启动图集解析任务（不阻塞调用方）；按页把进度写入 images_json，结束后写最终状态。 */
  async _startImagesParse(uid, row, options = {}) {
    const refresh = !!(options && options.refresh === true);
    const id = _toInt(row.id);
    const key = `${uid}:${id}`;
    const prev = _imageParseJobs.get(key);
    if (prev && !prev.finished && !prev.cancelled) {
      if (!refresh) return prev;
      prev.cancelled = true;
    }
    const job = { cancelled: false, finished: false, promise: null };
    _imageParseJobs.set(key, job);
    const initUpdate = {
      image_parse_status: 1,
      image_parse_error: null,
      image_parse_ts: Date.now(),
      mtime: new Date(),
    };
    if (refresh) {
      initUpdate.images_json = JSON.stringify([]);
      initUpdate.image_count = 0;
    }
    try {
      await this._knex()(this.TABLE).where({ uid, id }).update(initUpdate);
    } catch (_) {}
    if (job.cancelled) {
      job.finished = true;
      return job;
    }
    const rowUrl = _toString(row.url);
    const rowName = _toString(row.name);
    const baseTitle = _toString(row.title);
    const baseCover = _toString(row.cover_url);
    const baseType = _toString(row.media_type);
    const latest = {
      images: refresh ? [] : _parseImagesJson(row.images_json),
      title: baseTitle,
      cover: baseCover,
      mediaType: baseType,
    };
    let writeChain = Promise.resolve();
    const enqueuePersist = (isFinal, error) => {
      const snap = {
        images: latest.images.slice(),
        title: latest.title,
        cover: latest.cover,
        mediaType: latest.mediaType,
      };
      writeChain = writeChain
        .then(() => {
          if (job.cancelled) return;
          return this._persistImageParse(uid, id, snap, isFinal, error || '');
        })
        .catch(() => {});
      return writeChain;
    };

    job.promise = (async () => {
      try {
        let album = null;
        try {
          album = await externalPageScraper.fetchAlbum(rowUrl, {
            onPage: (pg) => {
              if (job.cancelled || !pg) return;
              if (Array.isArray(pg.images) && pg.images.length) latest.images = pg.images.slice();
              if (pg.title && (!latest.title || latest.title === rowName || _looksLikeJunkTitle(latest.title))) {
                latest.title = pg.title;
              }
              if (!latest.cover && pg.cover) latest.cover = pg.cover;
              if (latest.images.length && latest.mediaType !== 'image') latest.mediaType = 'page';
              enqueuePersist(false, '');
            },
          });
        } catch (e) {
          Logger.warn('[externalMedia.getImages] scrape failed:', e && e.message);
          await enqueuePersist(true, (e && e.message) || 'parse_failed');
          return;
        }
        await writeChain;
        if (job.cancelled) return;
        if (album && Array.isArray(album.images) && album.images.length) {
          latest.images = album.images.slice();
          if (album.title && (!latest.title || latest.title === rowName || _looksLikeJunkTitle(latest.title))) {
            latest.title = album.title;
          }
          if (!latest.cover) latest.cover = album.cover || album.images[0];
          if (latest.mediaType !== 'image') latest.mediaType = 'page';
        }
        await enqueuePersist(true, latest.images.length ? '' : 'no_images');
      } catch (e) {
        Logger.warn('[externalMedia.getImages] parse job failed:', e && e.message);
        await enqueuePersist(true, (e && e.message) || 'parse_failed');
      } finally {
        job.finished = true;
        if (_imageParseJobs.get(key) === job) _imageParseJobs.delete(key);
      }
    })();
    return job;
  }

  async _persistImageParse(uid, id, snapshot, isFinal, error) {
    const images = Array.isArray(snapshot.images) ? snapshot.images : [];
    const update = {
      images_json: JSON.stringify(images),
      image_count: images.length,
      image_parse_status: isFinal ? (images.length ? 2 : 3) : 1,
      image_parse_error: isFinal ? (error || (images.length ? null : 'no_images')) : null,
      image_parse_ts: Date.now(),
      mtime: new Date(),
    };
    if (snapshot.title) update.title = snapshot.title;
    if (snapshot.cover) update.cover_url = snapshot.cover;
    if (snapshot.mediaType) update.media_type = snapshot.mediaType;
    if (images.length) update.probe_status = 1;
    try {
      await this._knex()(this.TABLE).where({ uid, id }).update(update);
    } catch (_) {}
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
      magnet_url: _toString(row.magnet_url),
      infohash: _toString(row.infohash),
      detail_url: _toString(row.detail_url),
      origin_url: _toString(row.origin_url),
      // 磁力总大小：解析到多少返回多少，未解析到为 0（前端置空不显示）
      file_size: _toInt(row.file_size),
      // 详情页 .torrent 直链：aria2 直连下载元数据，跳过 DHT 慢解析
      torrent_url: _toString(row.torrent_url),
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
    if (zone && ['image', 'video', 'short', 'magnet'].includes(zone)) base = base.where({ zone });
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
