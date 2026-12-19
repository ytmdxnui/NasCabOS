const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('../../../../config/config');
const ResponseUtil = require('../../../apiUtils/responseUtil');
const externalMediaService = require('./externalMediaService');
const externalSourceService = require('./externalSourceService');
const externalMediaDownloadService = require('./externalMediaDownloadService');
const externalStreamProxy = require('./externalStreamProxy');
const externalNetUtil = require('./externalNetUtil');
const externalPageRenderer = require('./externalPageRenderer');
const magnetScraper = require('./magnetScraper');
const mediaCache = require('./externalMediaCache');
const imageMime = require('./imageMime');
const Logger = require('../../../../utils/logger');

// Express 以函数引用调用路由处理器，this 会丢失；用模块级函数取 user，不依赖 this。
function getUser(req) {
  const user = req && req.user;
  return user && user.id ? user : null;
}

function _toString(v) {
  if (v === undefined || v === null) return '';
  return String(v).trim();
}

function _toInt(v) {
  const n = Number(v || 0) || 0;
  return Number.isFinite(n) ? Math.trunc(n) : 0;
}

// 常驻图片资源会话：复用同一个浏览器会话（保留站点工作量验证/Cloudflare 校验后的 Cookie），
// 后续图片请求走 net.fetch 很快；避免每次图片都重新拉起渲染进程/重新过校验。
let _imageSession = null;
function getImageSession() {
  if (!_imageSession) {
    try {
      _imageSession = externalPageRenderer.createRenderSession();
    } catch (_) {
      _imageSession = null;
    }
  }
  return _imageSession;
}

/** Node 侧拉图片资源（直连/代理双路由回退 + 重定向），返回 {ok, contentType, buffer} */
function fetchImageNode(urlStr, headers, depth) {
  return new Promise((resolve) => {
    let target;
    try {
      target = new URL(urlStr);
    } catch (_) {
      return resolve({ ok: false, status: 400 });
    }
    if (target.protocol !== 'http:' && target.protocol !== 'https:') return resolve({ ok: false, status: 400 });
    const first = externalNetUtil.preferredRoute(target);
    const routes = [first];
    const alt = externalNetUtil.alternateRoute(target, first);
    if (alt && alt !== first) routes.push(alt);
    let idx = 0;
    let done = false;
    const next = () => {
      if (done) return;
      if (idx >= routes.length) return resolve({ ok: false, status: 502 });
      const route = routes[idx++];
      const proto = target.protocol === 'http:' ? http : https;
      let preq;
      let headerTimer = null;
      try {
        preq = proto.request(
          target,
          Object.assign({ method: 'GET', headers }, externalNetUtil.requestOptionsForRoute(target, route)),
          (pres) => {
            if (headerTimer) clearTimeout(headerTimer);
            const code = Number(pres.statusCode || 0);
            if (code >= 300 && code < 400 && pres.headers && pres.headers.location) {
              pres.resume();
              if (done) return;
              done = true;
              if ((depth || 0) >= 3) return resolve({ ok: false, status: 502 });
              let nextUrl;
              try { nextUrl = new URL(pres.headers.location, target).toString(); } catch (_) { return resolve({ ok: false, status: 502 }); }
              return fetchImageNode(nextUrl, headers, (depth || 0) + 1).then(resolve);
            }
            if (code < 200 || code >= 300) {
              pres.resume();
              return next();
            }
            const ct = String(pres.headers['content-type'] || '').toLowerCase();
            if (!imageMime.isImageContentType(ct)) {
              pres.resume();
              return next();
            }
            const chunks = [];
            let size = 0;
            let over = false;
            pres.on('data', (c) => {
              size += c.length;
              if (size > 25 * 1024 * 1024) {
                over = true;
                try { pres.destroy(); } catch (_) {}
                return;
              }
              chunks.push(c);
            });
            pres.on('end', () => {
              if (done) return;
              done = true;
              if (over || !chunks.length) return resolve({ ok: false, status: 502 });
              externalNetUtil.rememberRoute(target, route);
              resolve({ ok: true, status: 200, contentType: ct || 'image/jpeg', buffer: Buffer.concat(chunks) });
            });
            pres.on('error', () => {
              if (done) return;
              done = true;
              resolve({ ok: false, status: 502 });
            });
          }
        );
      } catch (_) {
        return next();
      }
      // 响应头单独限时，直连被挂住时尽快切备用路由（避免每张图干等 15s×候选数）
      headerTimer = setTimeout(() => {
        try { preq.destroy(new Error('header_timeout')); } catch (_) {}
      }, 5000);
      preq.setTimeout(15000, () => {
        try { preq.destroy(new Error('timeout')); } catch (_) {}
      });
      preq.on('error', () => {
        if (headerTimer) clearTimeout(headerTimer);
        next();
      });
      preq.end();
    };
    next();
  });
}

/** 浏览器会话侧拉图片资源（Chromium 网络栈 + 共享 Cookie，能过 TLS 指纹/工作量验证） */
async function fetchImageViaBrowser(session, urlStr, referer) {
  if (!session || typeof session.fetchResource !== 'function') return null;
  try {
    // 硬超时：测试端/无渲染子进程环境下 fetchResource 会挂 15~75s 不返回，
    // 并发图片请求会占满浏览器到本站的 6 个 HTTP 连接槽，导致 proxy/test 等其他接口排队超时。
    // 这里限时快速失败，让 imageProxy 尽早回 502 释放连接。
    const out = await Promise.race([
      session.fetchResource(urlStr, { referer: referer || '' }),
      new Promise((r) => setTimeout(() => r(null), 6000)),
    ]);
    if (out && out.ok && out.bodyBase64) {
      return {
        ok: true,
        status: 200,
        contentType: out.contentType || 'image/jpeg',
        buffer: Buffer.from(out.bodyBase64, 'base64'),
      };
    }
  } catch (_) {}
  return null;
}

// ---------- 图片代理磁盘缓存 + 客户端不支持的格式转 JPEG ----------
// photo 类站点的图片几乎全是 AVIF（.avif）；Flutter 引擎（尤其 Android）解码不了 AVIF，
// 表现为条目能解析、但网格封面和图集大图都显示不出来。这里统一在服务端转成 JPEG 再下发，
// 并按原图 URL 缓存结果，避免每次打开图集都重复拉取 + 转码。

let _sharpMod = null;
function getSharpMod() {
  if (_sharpMod === null) {
    try {
      _sharpMod = require('../../../../utils/sharpConfigured');
    } catch (e) {
      Logger.warn('[externalMedia.imageProxy] sharp unavailable', e && e.message);
      _sharpMod = false;
    }
  }
  return _sharpMod || null;
}

// 图片缓存改为统一缓存目录（externalMediaCache，图片区 image/），路径可在设置里改，
// 便于整体清理；不再固定写死到 externalImage 目录。
function imageCacheDir() {
  try { return mediaCache.imagesDir(); } catch (_) { return ''; }
}

function imageCacheKey(raw) {
  return mediaCache.imageCacheKey(raw);
}

function readImageCache(key) {
  return mediaCache.readImage(key);
}

// 同一张图片的并发请求合并：网格重绘/重试时只向上游拉一次
const _imageInflight = new Map();

function writeImageCache(key, buffer, contentType) {
  // 不做自动淘汰（用户要求缓存不自动删除）：仅缓存封面与已打开图集解析出的图片，
  // 需要清理时由用户在设置里手动清空对应分区。
  return mediaCache.writeImage(key, buffer, contentType);
}

/** 判断图片格式客户端能否解码（AVIF/HEIC 等统一视作需要转码） */
function needsImageTranscode(contentType, url) {
  const ct = String(contentType || '').toLowerCase();
  if (/^image\/(avif|heic|heif)/.test(ct)) return true;
  try {
    const p = new URL(url).pathname.toLowerCase();
    if (/\.(avif|heic|heif)$/.test(p)) return true;
  } catch (_) {}
  return false;
}

async function transcodeImageToJpeg(buffer, contentType, url) {
  if (!needsImageTranscode(contentType, url)) return { buffer, contentType };
  const sharp = getSharpMod();
  if (!sharp) return { buffer, contentType };
  try {
    const out = await sharp(buffer, { failOn: 'none', animated: false, limitInputPixels: 64e6 })
      .rotate()
      .jpeg({ quality: 82, mozjpeg: true })
      .toBuffer();
    if (!out || !out.length) return { buffer, contentType };
    return { buffer: out, contentType: 'image/jpeg' };
  } catch (e) {
    Logger.warn('[externalMedia.imageProxy] transcode failed', url, e && e.message);
    return { buffer, contentType };
  }
}

class ExternalMediaController {
  async importUrls(req, res) {
    try {
      const user = req.user;
      if (!getUser(req)) return ResponseUtil.unauthorized(req, res);
      const data = await externalMediaService.importUrls(user, req.body || {});
      return ResponseUtil.success(req, res, data, 'common.SUCCESS', 200);
    } catch (e) {
      console.log('[externalMedia.import]', e);
      const msgKey = e && e.message ? e.message : 'common.ERROR';
      const statusCode = e && e.statusCode ? Number(e.statusCode) : 500;
      return ResponseUtil.error(req, res, msgKey === 'common.UNAUTHORIZED' ? msgKey : 'common.ERROR', statusCode);
    }
  }

  async getFeed(req, res) {
    try {
      const user = req.user;
      if (!getUser(req)) return ResponseUtil.unauthorized(req, res);
      const data = await externalMediaService.getFeed(user, req.body || {});
      return ResponseUtil.success(req, res, data, 'common.SUCCESS', 200);
    } catch (e) {
      console.log('[externalMedia.getFeed]', e);
      const statusCode = e && e.statusCode ? Number(e.statusCode) : 500;
      return ResponseUtil.error(req, res, 'common.ERROR', statusCode);
    }
  }

  async list(req, res) {
    try {
      const user = req.user;
      if (!getUser(req)) return ResponseUtil.unauthorized(req, res);
      const data = await externalMediaService.list(user, req.body || {});
      return ResponseUtil.success(req, res, data, 'common.SUCCESS', 200);
    } catch (e) {
      console.log('[externalMedia.list]', e);
      const statusCode = e && e.statusCode ? Number(e.statusCode) : 500;
      return ResponseUtil.error(req, res, 'common.ERROR', statusCode);
    }
  }

  async mark(req, res) {
    try {
      const user = req.user;
      if (!getUser(req)) return ResponseUtil.unauthorized(req, res);
      const body = req.body || {};
      const id = body.id ?? body.index_id;
      const field = body.field === 'is_disliked' ? 'is_disliked' : 'is_favorite';
      const value = body.value === true || body.value === 1;
      const ok = await externalMediaService.mark(user, id, field, value);
      return ResponseUtil.success(req, res, { success: ok }, 'common.SUCCESS', 200);
    } catch (e) {
      console.log('[externalMedia.mark]', e);
      return ResponseUtil.error(req, res, 'common.ERROR', 500);
    }
  }

  async reportPlayed(req, res) {
    try {
      const user = req.user;
      if (!getUser(req)) return ResponseUtil.unauthorized(req, res);
      const body = req.body || {};
      const ok = await externalMediaService.reportPlayed(user, body.id ?? body.index_id);
      return ResponseUtil.success(req, res, { success: ok }, 'common.SUCCESS', 200);
    } catch (e) {
      console.log('[externalMedia.reportPlayed]', e);
      return ResponseUtil.error(req, res, 'common.ERROR', 500);
    }
  }

  async remove(req, res) {
    try {
      const user = req.user;
      if (!getUser(req)) return ResponseUtil.unauthorized(req, res);
      const body = req.body || {};
      const ok = await externalMediaService.remove(user, body.id);
      return ResponseUtil.success(req, res, { success: ok }, 'common.SUCCESS', 200);
    } catch (e) {
      console.log('[externalMedia.remove]', e);
      return ResponseUtil.error(req, res, 'common.ERROR', 500);
    }
  }

  async reprobe(req, res) {
    try {
      const user = req.user;
      if (!getUser(req)) return ResponseUtil.unauthorized(req, res);
      const body = req.body || {};
      const item = await externalMediaService.reprobe(user, body.id);
      if (!item) return ResponseUtil.error(req, res, 'common.PARAM_ERROR', 400);
      return ResponseUtil.success(req, res, { item }, 'common.SUCCESS', 200);
    } catch (e) {
      console.log('[externalMedia.reprobe]', e);
      return ResponseUtil.error(req, res, 'common.ERROR', 500);
    }
  }

  /** 批量回填视频宽高（横竖屏推送依赖）：探测 width/height 为 0 的 hls 条目并写回 */
  async backfillDims(req, res) {
    try {
      const user = req.user;
      if (!getUser(req)) return ResponseUtil.unauthorized(req, res);
      const body = req.body || {};
      const result = await externalMediaService.backfillDimensions(user, {
        zone: body.zone,
        sourceId: body.source_id,
        limit: body.limit,
        concurrency: body.concurrency,
        timeoutMs: body.timeout_ms,
      });
      return ResponseUtil.success(req, res, result, 'common.SUCCESS', 200);
    } catch (e) {
      console.log('[externalMedia.backfillDims]', e);
      return ResponseUtil.error(req, res, 'common.ERROR', 500);
    }
  }

  /**
   * 外链图片代理：GET /api/video/external_media/image_proxy?url=...&ref=...
   * Flutter Web(CanvasKit) 加载外站图片会被 CORS 拦住，统一由服务端带 Referer 拉取后转发。
   * 仅允许 http/https 且响应为 image/*；限制重定向与超时。
   * 出图策略：Node 直连/代理 → 浏览器常驻会话 net.fetch
   * （Image CDN 拦 Node TLS 指纹或需要工作量验证 Cookie 时，由隐藏窗口过校验后出图），
   * 图床与来源页不同源时还会尝试来源页同源镜像路径。
   */
  async imageProxy(req, res) {
    const raw = String((req.query && req.query.url) || '').trim();
    if (!/^https?:\/\//i.test(raw)) {
      res.statusCode = 400;
      return res.end();
    }
    try { await mediaCache.ensureLoaded(); } catch (_) {}
    const ref = String((req.query && req.query.ref) || '').trim();
    let refHeader = ref;
    if (!refHeader || !/^https?:\/\//i.test(refHeader)) {
      try { refHeader = new URL(raw).origin + '/'; } catch (_) { refHeader = ''; }
    }
    const headers = {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
      Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    };
    try {
      const t0 = new URL(raw);
      if (t0.username || t0.password) {
        const u = decodeURIComponent(t0.username || '');
        const pw = decodeURIComponent(t0.password || '');
        t0.username = '';
        t0.password = '';
        headers.Authorization = 'Basic ' + Buffer.from(u + ':' + pw, 'utf8').toString('base64');
      }
    } catch (_) {}
    if (refHeader) headers.Referer = refHeader;

    // 候选地址：原图地址；若图床与来源页不同源（防盗链 / Cloudflare 拦图床），
    // 再尝试来源页站点的同路径镜像（很多聚合站把图床镜像在同源 /images/... 下）
    const candidates = [raw];
    try {
      const t = new URL(raw);
      if (refHeader) {
        const r = new URL(refHeader);
        if (r.origin !== t.origin && t.pathname && t.pathname !== '/') {
          candidates.push(r.origin + t.pathname + t.search);
        }
      }
    } catch (_) {}
    if (candidates.length > 1) candidates.reverse();

    // 磁盘缓存命中：直接返回（已转码为 JPEG）。
    // 旧版本曾把加密图床的乱码原样写入缓存，这里校验缓存确实能识别为图片，否则当作未命中重新拉取解密。
    const cacheKey = imageCacheKey(raw);
    const cached = readImageCache(cacheKey);
    if (cached && imageMime.sniffImageMime(cached.buffer)) {
      res.statusCode = 200;
      res.setHeader('Content-Type', cached.contentType);
      res.setHeader('Cache-Control', 'public, max-age=86400');
      res.setHeader('Content-Length', String(cached.buffer.length));
      return res.end(cached.buffer);
    }

    let job = _imageInflight.get(cacheKey);
    if (!job) {
      job = (async () => {
        try {
          let out = null;
          // 先 Node 直连/代理（对未设防的站点最快）
          for (const cand of candidates) {
            out = await fetchImageNode(cand, headers, 0);
            if (out && out.ok) break;
          }
          // Node 拉不到（TLS 指纹被拦 / 492 工作量验证 / CF 盾）：交给常驻浏览器会话
          if (!out || !out.ok) {
            const session = getImageSession();
            for (const cand of candidates) {
              out = await fetchImageViaBrowser(session, cand, refHeader);
              if (out && out.ok) break;
            }
          }
          if (!out || !out.ok) return null;
          // 部分站点图床返回的是 AES 加密二进制（91porna 封面等），先尝试解密还原成明文图片
          const plainBuffer = imageMime.normalizeImageBuffer(out.buffer);
          // 图床常把图片标成 binary/octet-stream 等类型，先用魔数校正真实类型，
          // 保证返回给浏览器的是 image/*，浏览器才会内联显示而非弹「另存为」。
          const realType = imageMime.normalizeImageContentType(plainBuffer, out.contentType);
          const normalizedOut = Object.assign({}, out, { buffer: plainBuffer, contentType: realType });
          // AVIF/HEIC 等客户端解码不了的格式转 JPEG 后再发，并写入缓存
          const converted = await transcodeImageToJpeg(normalizedOut.buffer, normalizedOut.contentType, raw);
          if (converted.contentType && /^image\//i.test(converted.contentType)) {
            writeImageCache(cacheKey, converted.buffer, converted.contentType);
          }
          return converted;
        } catch (_) {
          return null;
        }
      })().finally(() => {
        if (_imageInflight.get(cacheKey) === job) _imageInflight.delete(cacheKey);
      });
      _imageInflight.set(cacheKey, job);
    }
    const converted = await job;
    if (!converted || !converted.buffer) {
      if (!res.headersSent) res.statusCode = 502;
      try { res.end(); } catch (_) {}
      return;
    }
    res.statusCode = 200;
    res.setHeader('Content-Type', converted.contentType || 'image/jpeg');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.setHeader('Content-Length', String(converted.buffer.length));
    res.end(converted.buffer);
  }


  /** 外链流代理：GET /api/video/external_media/stream_proxy?url=...（m3u8 重写 + 分片/Range 透传 + Basic Auth 改写） */
  async streamProxy(req, res) {
    try {
      return externalStreamProxy.handleStreamProxy(req, res);
    } catch (e) {
      Logger.warn('[externalMedia.streamProxy]', e && e.message);
      try {
        if (!res.headersSent) res.statusCode = 502;
        res.end();
      } catch (_) {}
    }
  }

  /**
   * 短视频按位置窗口预取：POST /api/video/external_media/preload_short
   * body: { items: [{ url, ref }] }，单次最多 10 条，仅缓存 short 分区。
   * 普通视频区不预取；图片只由 image_proxy 在加载封面/打开图集时缓存。
   */
  async preloadShort(req, res) {
    try {
      const user = getUser(req);
      if (!user) return ResponseUtil.unauthorized(req, res);
      const body = req.body || {};
      const items = Array.isArray(body.items) ? body.items : [];
      const result = externalStreamProxy.preloadShortBatch(items);
      return ResponseUtil.success(req, res, result, 'common.SUCCESS', 200);
    } catch (e) {
      Logger.warn('[externalMedia.preloadShort]', e && e.message);
      return ResponseUtil.error(req, res, 'common.ERROR', 500);
    }
  }

  /** 统一解析一条外链：视频页返回可播放直链，图集页返回图片列表 */
  async resolve(req, res) {
    try {
      const user = getUser(req);
      if (!user) return ResponseUtil.unauthorized(req, res);
      const data = await externalMediaService.resolve(user, (req.body || {}).id);
      if (!data) return ResponseUtil.error(req, res, 'common.NOT_FOUND', 404);
      return ResponseUtil.success(req, res, data, 'common.SUCCESS', 200);
    } catch (e) {
      Logger.warn('[externalMedia.resolve]', e && e.message);
      return ResponseUtil.error(req, res, 'common.ERROR', 500);
    }
  }

  /** 获取某条外链解析出的图片列表（网页图集）；refresh=true 强制重新抓取解析。
   *  stream=true 为渐进模式：立即返回当前已解析图片与 parsing 状态，供前端轮询边解析边展示。 */
  async images(req, res) {
    try {
      const user = getUser(req);
      if (!user) return ResponseUtil.unauthorized(req, res);
      const body = req.body || {};
      const opts = { refresh: body.refresh === true, poll: body.poll === true };
      const data = body.stream === true
        ? await externalMediaService.getImagesStream(user, body.id, opts)
        : await externalMediaService.getImages(user, body.id, opts);
      if (!data) return ResponseUtil.error(req, res, 'common.NOT_FOUND', 404);
      return ResponseUtil.success(req, res, data, 'common.SUCCESS', 200);
    } catch (e) {
      Logger.warn('[externalMedia.images]', e && e.message);
      return ResponseUtil.error(req, res, 'common.ERROR', 500);
    }
  }

  // ---------- 阶段2：分页 / 源 / 下载 ----------

  async listPaged(req, res) {
    try {
      const user = getUser(req);
      if (!user) return ResponseUtil.unauthorized(req, res);
      const data = await externalMediaService.listPaged(user, req.body || {});
      return ResponseUtil.success(req, res, data, 'common.SUCCESS', 200);
    } catch (e) {
      Logger.warn('[externalMedia.listPaged]', e && e.message);
      return ResponseUtil.error(req, res, 'common.ERROR', 500);
    }
  }

  async favorites(req, res) {
    try {
      const user = getUser(req);
      if (!user) return ResponseUtil.unauthorized(req, res);
      const items = await externalMediaService.listFavorites(user);
      return ResponseUtil.success(req, res, { items }, 'common.SUCCESS', 200);
    } catch (e) {
      Logger.warn('[externalMedia.favorites]', e && e.message);
      return ResponseUtil.error(req, res, 'common.ERROR', 500);
    }
  }

  async sourceList(req, res) {
    try {
      const user = getUser(req);
      if (!user) return ResponseUtil.unauthorized(req, res);
      const data = await externalSourceService.list(user, req.body || {});
      return ResponseUtil.success(req, res, data, 'common.SUCCESS', 200);
    } catch (e) {
      Logger.warn('[externalMedia.sourceList]', e && e.message);
      return ResponseUtil.error(req, res, 'common.ERROR', 500);
    }
  }

  async sourceSave(req, res) {
    try {
      const user = getUser(req);
      if (!user) return ResponseUtil.unauthorized(req, res);
      const data = await externalSourceService.save(user, req.body || {});
      return ResponseUtil.success(req, res, data, 'common.SUCCESS', 200);
    } catch (e) {
      const statusCode = e && e.statusCode ? Number(e.statusCode) : 500;
      Logger.warn('[externalMedia.sourceSave]', e && (e.stack || e.message));
      return ResponseUtil.error(req, res, 'common.ERROR', statusCode);
    }
  }

  /** 手动/自动重试同步某个源或分类标签（解析失败、空内容、每日新增视频补偿） */
  async sourceSync(req, res) {
    try {
      const user = getUser(req);
      if (!user) return ResponseUtil.unauthorized(req, res);
      const data = await externalSourceService.sync(user, (req.body || {}).id);
      if (!data) return ResponseUtil.error(req, res, 'common.NOT_FOUND', 404);
      return ResponseUtil.success(req, res, data, 'common.SUCCESS', 200);
    } catch (e) {
      Logger.warn('[externalMedia.sourceSync]', e && (e.stack || e.message));
      return ResponseUtil.error(req, res, 'common.ERROR', 500);
    }
  }

  /** 随机页同步：在源的页面范围内随机选页抓取（范围/确定性参数持久化在源上） */
  async sourceSyncRandom(req, res) {
    try {
      const user = getUser(req);
      if (!user) return ResponseUtil.unauthorized(req, res);
      const data = await externalSourceService.syncRandom(user, (req.body || {}).id);
      if (!data) return ResponseUtil.error(req, res, 'common.NOT_FOUND', 404);
      return ResponseUtil.success(req, res, data, 'common.SUCCESS', 200);
    } catch (e) {
      Logger.warn('[externalMedia.sourceSyncRandom]', e && (e.stack || e.message));
      return ResponseUtil.error(req, res, 'common.ERROR', 500);
    }
  }

  async sourceSyncNext(req, res) {
    try {
      const user = getUser(req);
      if (!user) return ResponseUtil.unauthorized(req, res);
      const data = await externalSourceService.syncNext(user, (req.body || {}).id);
      if (!data) return ResponseUtil.error(req, res, 'common.NOT_FOUND', 404);
      return ResponseUtil.success(req, res, data, 'common.SUCCESS', 200);
    } catch (e) {
      Logger.warn('[externalMedia.sourceSyncNext]', e && (e.stack || e.message));
      return ResponseUtil.error(req, res, 'common.ERROR', 500);
    }
  }

  async sourceRemove(req, res) {
    try {
      const user = getUser(req);
      if (!user) return ResponseUtil.unauthorized(req, res);
      const ok = await externalSourceService.remove(user, (req.body || {}).id);
      return ResponseUtil.success(req, res, { success: ok }, 'common.SUCCESS', 200);
    } catch (e) {
      Logger.warn('[externalMedia.sourceRemove]', e && e.message);
      return ResponseUtil.error(req, res, 'common.ERROR', 500);
    }
  }

  async linkList(req, res) {
    try {
      const user = getUser(req);
      if (!user) return ResponseUtil.unauthorized(req, res);
      const items = await externalMediaService.listLinks(user);
      return ResponseUtil.success(req, res, { items }, 'common.SUCCESS', 200);
    } catch (e) {
      Logger.warn('[externalMedia.linkList]', e && e.message);
      return ResponseUtil.error(req, res, 'common.ERROR', 500);
    }
  }

  async linkSave(req, res) {
    try {
      const user = getUser(req);
      if (!user) return ResponseUtil.unauthorized(req, res);
      const data = await externalMediaService.saveLink(user, req.body || {});
      return ResponseUtil.success(req, res, data, 'common.SUCCESS', 200);
    } catch (e) {
      Logger.warn('[externalMedia.linkSave]', e && (e.stack || e.message));
      const statusCode = e && e.statusCode ? Number(e.statusCode) : 500;
      return ResponseUtil.error(req, res, 'common.ERROR', statusCode);
    }
  }

  async linkRemove(req, res) {
    try {
      const user = getUser(req);
      if (!user) return ResponseUtil.unauthorized(req, res);
      const ok = await externalMediaService.removeLink(user, (req.body || {}).id);
      return ResponseUtil.success(req, res, { success: ok }, 'common.SUCCESS', 200);
    } catch (e) {
      Logger.warn('[externalMedia.linkRemove]', e && e.message);
      return ResponseUtil.error(req, res, 'common.ERROR', 500);
    }
  }

  async downloadRootGet(req, res) {
    try {
      const user = getUser(req);
      if (!user) return ResponseUtil.unauthorized(req, res);
      const root = await externalMediaDownloadService.getRoot(user);
      return ResponseUtil.success(req, res, { root }, 'common.SUCCESS', 200);
    } catch (e) {
      Logger.warn('[externalMedia.downloadRootGet]', e && e.message);
      return ResponseUtil.error(req, res, 'common.ERROR', 500);
    }
  }

  async downloadRootSet(req, res) {
    try {
      const user = getUser(req);
      if (!user) return ResponseUtil.unauthorized(req, res);
      const root = await externalMediaDownloadService.setRoot(user, (req.body || {}).root);
      if (!root) return ResponseUtil.error(req, res, 'common.PARAM_ERROR', 400);
      return ResponseUtil.success(req, res, { root }, 'common.SUCCESS', 200);
    } catch (e) {
      Logger.warn('[externalMedia.downloadRootSet]', e && e.message);
      return ResponseUtil.error(req, res, 'common.ERROR', 500);
    }
  }

  /** 统一缓存根：读取当前生效路径与各分区占用 */
  async cacheRootGet(req, res) {
    try {
      const user = getUser(req);
      if (!user) return ResponseUtil.unauthorized(req, res);
      const root = await mediaCache.getRoot();
      const zones = {};
      for (const z of mediaCache.ZONES) {
        const dir = mediaCache.zoneDir(z);
        let bytes = 0;
        let files = 0;
        try {
          for (const n of fs.readdirSync(dir)) {
            const p = path.join(dir, n);
            try {
              const st = fs.statSync(p);
              if (st.isDirectory()) {
                for (const m of fs.readdirSync(p)) {
                  try { bytes += fs.statSync(path.join(p, m)).size; files += 1; } catch (_) {}
                }
              } else {
                bytes += st.size; files += 1;
              }
            } catch (_) {}
          }
        } catch (_) {}
        zones[z] = { dir, bytes, files };
      }
      return ResponseUtil.success(req, res, { root, defaultRoot: mediaCache.defaultRoot(), zones }, 'common.SUCCESS', 200);
    } catch (e) {
      Logger.warn('[externalMedia.cacheRootGet]', e && e.message);
      return ResponseUtil.error(req, res, 'common.ERROR', 500);
    }
  }

  /** 统一缓存根：保存（空值=恢复默认） */
  async cacheRootSet(req, res) {
    try {
      const user = getUser(req);
      if (!user) return ResponseUtil.unauthorized(req, res);
      const root = await mediaCache.setRoot((req.body || {}).root);
      return ResponseUtil.success(req, res, { root }, 'common.SUCCESS', 200);
    } catch (e) {
      Logger.warn('[externalMedia.cacheRootSet]', e && e.message);
      return ResponseUtil.error(req, res, 'common.ERROR', 500);
    }
  }

  /** 统一缓存根：清理（zone 为空=全清，否则只清该分区），返回实际删除/失败/剩余数量 */
  async cacheClear(req, res) {
    try {
      const user = getUser(req);
      if (!user) return ResponseUtil.unauthorized(req, res);
      const zone = String((req.body || {}).zone || '').trim();
      const stats = zone ? await mediaCache.clearAll(zone) : await mediaCache.clearAll();
      try { require('./externalStreamCache').resetMemory(); } catch (_) {}
      try { require('./externalStreamProxy').resetPrefetchState(); } catch (_) {}
      return ResponseUtil.success(
        req,
        res,
        { cleared: zone || 'all', deleted: stats.deleted, failed: stats.failed, remaining: stats.remaining },
        'common.SUCCESS',
        200
      );
    } catch (e) {
      Logger.warn('[externalMedia.cacheClear]', e && e.message);
      return ResponseUtil.error(req, res, 'common.ERROR', 500);
    }
  }

  /** 外链代理：读取保存值与检测状态 */
  async proxyGet(req, res) {
    try {
      const user = getUser(req);
      if (!user) return ResponseUtil.unauthorized(req, res);
      const st = await externalMediaDownloadService.getProxyStatus();
      return ResponseUtil.success(req, res, st, 'common.SUCCESS', 200);
    } catch (e) {
      Logger.warn('[externalMedia.proxyGet]', e && e.message);
      return ResponseUtil.error(req, res, 'common.ERROR', 500);
    }
  }

  /** 外链代理：保存（空值清除），返回规范化地址与最新状态 */
  async proxySet(req, res) {
    try {
      const user = getUser(req);
      if (!user) return ResponseUtil.unauthorized(req, res);
      const proxy = await externalMediaDownloadService.setProxy((req.body || {}).proxy);
      const st = await externalMediaDownloadService.getProxyStatus();
      return ResponseUtil.success(req, res, { proxy, ...st }, 'common.SUCCESS', 200);
    } catch (e) {
      Logger.warn('[externalMedia.proxySet]', e && e.message);
      return ResponseUtil.error(req, res, 'common.ERROR', 500);
    }
  }

  /** 外链代理：连通性测试（直连 vs 代理） */
  async proxyTest(req, res) {
    try {
      const user = getUser(req);
      if (!user) return ResponseUtil.unauthorized(req, res);
      const result = await externalMediaDownloadService.testProxy((req.body || {}).url);
      return ResponseUtil.success(req, res, result, 'common.SUCCESS', 200);
    } catch (e) {
      Logger.warn('[externalMedia.proxyTest]', e && e.message);
      return ResponseUtil.error(req, res, 'common.ERROR', 500);
    }
  }

  async downloadOne(req, res) {
    try {
      const user = getUser(req);
      if (!user) return ResponseUtil.unauthorized(req, res);
      const id = (req.body || {}).id;
      const row = await externalMediaService.findById(user, id);
      if (!row) return ResponseUtil.error(req, res, 'common.NOT_FOUND', 404);
      const result = await externalMediaDownloadService.downloadOne(user, row);
      return ResponseUtil.success(req, res, result, 'common.SUCCESS', 200);
    } catch (e) {
      Logger.warn('[externalMedia.downloadOne]', e && e.message);
      return ResponseUtil.error(req, res, 'common.ERROR', 500);
    }
  }

  /** 单条下载（后台任务）：图集整包 / 视频，返回 task 快照，前端轮询 /download/task 获取进度 */
  async downloadStart(req, res) {
    try {
      const user = getUser(req);
      if (!user) return ResponseUtil.unauthorized(req, res);
      const id = (req.body || {}).id;
      const row = await externalMediaService.findById(user, id);
      if (!row) return ResponseUtil.error(req, res, 'common.NOT_FOUND', 404);
      const task = await externalMediaDownloadService.startItem(user, row);
      if (!task) return ResponseUtil.error(req, res, 'common.ERROR', 500);
      return ResponseUtil.success(req, res, task, 'common.SUCCESS', 200);
    } catch (e) {
      Logger.warn('[externalMedia.downloadStart]', e && e.message);
      return ResponseUtil.error(req, res, 'common.ERROR', 500);
    }
  }

  /** 图集浏览里下载单张图片到 NAS */
  async downloadImage(req, res) {
    try {
      const user = getUser(req);
      if (!user) return ResponseUtil.unauthorized(req, res);
      const body = req.body || {};
      const row = await externalMediaService.findById(user, body.id);
      if (!row) return ResponseUtil.error(req, res, 'common.NOT_FOUND', 404);
      const result = await externalMediaDownloadService.downloadSingleImage(user, row, {
        url: body.url,
        index: body.index,
      });
      return ResponseUtil.success(req, res, result, 'common.SUCCESS', 200);
    } catch (e) {
      Logger.warn('[externalMedia.downloadImage]', e && e.message);
      return ResponseUtil.error(req, res, 'common.ERROR', 500);
    }
  }

  async downloadFavorites(req, res) {
    try {
      const user = getUser(req);
      if (!user) return ResponseUtil.unauthorized(req, res);
      const rows = await externalMediaService.listFavorites(user);
      if (!rows.length) return ResponseUtil.success(req, res, { id: '', total: 0, status: 'done' }, 'common.SUCCESS', 200);
      const task = await externalMediaDownloadService.startFavorites(user, rows);
      return ResponseUtil.success(req, res, task, 'common.SUCCESS', 200);
    } catch (e) {
      Logger.warn('[externalMedia.downloadFavorites]', e && e.message);
      return ResponseUtil.error(req, res, 'common.ERROR', 500);
    }
  }

  async downloadTask(req, res) {
    try {
      const user = getUser(req);
      if (!user) return ResponseUtil.unauthorized(req, res);
      const task = await externalMediaDownloadService.getTask(user, (req.body || {}).id);
      if (!task) return ResponseUtil.error(req, res, 'common.NOT_FOUND', 404);
      return ResponseUtil.success(req, res, task, 'common.SUCCESS', 200);
    } catch (e) {
      Logger.warn('[externalMedia.downloadTask]', e && e.message);
      return ResponseUtil.error(req, res, 'common.ERROR', 500);
    }
  }

  // ---------- 磁力站解析 / 搜索 / 详情（内存解析，不落库） ----------

  /** 解析一个磁力站列表页：返回可用 magnet 条目或退回详情页链接列表。 */
  async magnetList(req, res) {
    try {
      const user = getUser(req);
      if (!user) return ResponseUtil.unauthorized(req, res);
      const body = req.body || {};
      let url = _toString(body.url || body.source);
      if (!url) url = await externalMediaDownloadService.getMagnetSource(user);
      if (!url) return ResponseUtil.error(req, res, 'common.PARAM_ERROR', 400);
      const data = await magnetScraper.fetchMagnetListing(url);
      return ResponseUtil.success(req, res, data, 'common.SUCCESS', 200);
    } catch (e) {
      Logger.warn('[externalMedia.magnetList]', e && e.message);
      return ResponseUtil.error(req, res, 'common.ERROR', 500);
    }
  }

  /** 关键词搜索磁力：基于用户保存的磁力站地址（或请求里带 source/sources），返回统一条目列表。
   *  import=true 时把结果写入磁力分区网格（zone='magnet'），让搜索就像"磁力源同步"一样
   *  把内容沉淀到分区里，随后按源/标签展示。
   *  支持多源：body.sources 数组或多行/逗号分隔的 body.source，多源并发聚合去重。 */
  async magnetSearch(req, res) {
    try {
      const user = getUser(req);
      if (!user) return ResponseUtil.unauthorized(req, res);
      const body = req.body || {};
      const keyword = _toString(body.keyword || body.q || body.search);
      if (!keyword) return ResponseUtil.error(req, res, 'common.PARAM_ERROR', 400);
      // 多源输入：sources 数组优先，其次 source/url 里的多行/逗号分隔，最后用保存的配置
      let rawSources = Array.isArray(body.sources) ? body.sources : body.source || body.url;
      if (!rawSources || (Array.isArray(rawSources) && !rawSources.length)) {
        rawSources = await externalMediaDownloadService.getMagnetSource(user);
      }
      const sources = magnetScraper.normalizeSources(rawSources);
      if (!sources.length) return ResponseUtil.error(req, res, 'magnet_source_missing', 400);
      const data = sources.length > 1
        ? await magnetScraper.searchMagnetsMulti(sources, keyword)
        : await magnetScraper.searchMagnets(sources[0], keyword);
      // 列表结果常只有详情页链接：搜索场景下也补全出真正的 magnet，便于直接入库/播放
      if (data && Array.isArray(data.entries) && data.entries.length &&
          data.entries.some(e => e && !e.magnet && e.detailUrl)) {
        try {
          data.entries = await magnetScraper.resolveEntries(data.entries, { limit: 60, concurrency: 16 });
        } catch (_) {}
      }
      // 默认把搜索结果沉淀进磁力分区网格，使「磁力」标签像视频/图片分区一样有内容可看
      if (body.import !== false && Array.isArray(data.entries) && data.entries.length) {
        try {
          let magnetSourceId = _toInt(body.source_id);
          // 关联磁力站源行：搜索导入的条目归属该源，源过滤/顺序/随机同步才有一致的目标
          if (!magnetSourceId) {
            const ensured = await externalSourceService.ensureMagnetSource(user, sources[0]).catch(() => null);
            magnetSourceId = _toInt(ensured && ensured.id);
          }
          const imp = await externalMediaService.importMagnetEntries(
            user,
            data.entries.map(e => ({ ...e, cover: e.cover || '' })),
            { source_id: magnetSourceId, title: keyword, origin_url: data.searchedUrl || sources[0] }
          );
          data.imported = imp.added;
        } catch (e) {
          Logger.warn('[externalMedia.magnetSearch] import failed:', e && e.message);
        }
      }
      return ResponseUtil.success(req, res, data, 'common.SUCCESS', 200);
    } catch (e) {
      Logger.warn('[externalMedia.magnetSearch]', e && e.message);
      return ResponseUtil.error(req, res, 'common.ERROR', 500);
    }
  }

  /**
   * 磁力直链解析：返回条目对应的 .torrent 直链（aria2 直取元数据后注入 libtorrent）。
   * 库里已有直接返回；没有则现场解析详情页并回写，供下次命中。
   */
  async magnetDirect(req, res) {
    try {
      const user = getUser(req);
      if (!user) return ResponseUtil.unauthorized(req, res);
      const data = await externalMediaService.resolveMagnetDirect(user, req.body || {});
      return ResponseUtil.success(req, res, data, 'common.SUCCESS', 200);
    } catch (e) {
      Logger.warn('[externalMedia.magnetDirect]', e && e.message);
      return ResponseUtil.error(req, res, 'common.ERROR', 500);
    }
  }

  /** 打开一条磁力详情页：取图集图片 + 页面里的磁力链接。 */
  async magnetDetail(req, res) {
    try {
      const user = getUser(req);
      if (!user) return ResponseUtil.unauthorized(req, res);
      const body = req.body || {};
      let url = _toString(body.url);
      const magnet = _toString(body.magnet);
      const infohash = _toString(body.infohash) || magnetScraper.infohashFromMagnet(magnet);
      // 行内已带磁力：仍需打开详情页图集，但即使抓取失败也把 magnet 原样带回
      if (!url) {
        return ResponseUtil.error(req, res, 'common.PARAM_ERROR', 400);
      }
      // 旧数据没保存 detail_url 时，传入的是列表页地址：按 infohash 反查真正的详情页
      if (infohash && !url.toLowerCase().includes(infohash.toLowerCase())) {
        const found = await magnetScraper.findDetailUrlByHash(url, infohash);
        if (found) url = found;
      }
      // 磁力详情页结果缓存（magnet 分区，24h）：重复打开同一详情页直接复用，减少抓取。
      const cacheName = 'detail:' + url;
      let data = null;
      try { data = mediaCache.readJson('magnet', cacheName, 24 * 3600 * 1000); } catch (_) {}
      if (!data || typeof data !== 'object') {
        data = await magnetScraper.fetchMagnetDetail(url);
        try {
          if (data && (data.magnets && data.magnets.length || data.images && data.images.length)) {
            mediaCache.writeJson('magnet', cacheName, data);
          }
        } catch (_) {}
      }
      if (magnet && (!data.magnets || !data.magnets.length)) {
        const ih = magnetScraper.infohashFromMagnet(magnet);
        // 行内磁力自带 xs= 元数据直链时也要带回去，供 aria2 直连解析
        const ml = magnetScraper.metadataLinkFromMagnet(magnet);
        data.magnets = [{
          title: data.title || '', magnet, infohash: ih, size: '',
          torrentUrl: (ml && ml.kind === 'metadata') ? ml.url : '',
        }];
      }
      // 单条磁力且详情里没解析到 .torrent 直链时，用 xs= 兜底
      if (magnet && data.magnets && data.magnets.length === 1 && !data.magnets[0].torrentUrl) {
        const ml = magnetScraper.metadataLinkFromMagnet(magnet);
        if (ml && ml.kind === 'metadata') data.magnets[0].torrentUrl = ml.url;
      }
      return ResponseUtil.success(req, res, data, 'common.SUCCESS', 200);
    } catch (e) {
      Logger.warn('[externalMedia.magnetDetail]', e && e.message);
      return ResponseUtil.error(req, res, 'common.ERROR', 500);
    }
  }

  async magnetSourceGet(req, res) {
    try {
      const user = getUser(req);
      if (!user) return ResponseUtil.unauthorized(req, res);
      const source = await externalMediaDownloadService.getMagnetSource(user);
      return ResponseUtil.success(req, res, { source }, 'common.SUCCESS', 200);
    } catch (e) {
      Logger.warn('[externalMedia.magnetSourceGet]', e && e.message);
      return ResponseUtil.error(req, res, 'common.ERROR', 500);
    }
  }

  async magnetSourceSet(req, res) {
    try {
      const user = getUser(req);
      if (!user) return ResponseUtil.unauthorized(req, res);
      const source = await externalMediaDownloadService.setMagnetSource(user, (req.body || {}).source);
      // 保存磁力站地址时补齐磁力源行（不触发整站解析），后续顺序/随机同步才有目标源。
      // 多源配置逐个补齐，保证每个站点都能在源过滤里看到。
      if (source) {
        const sources = magnetScraper.normalizeSources(source);
        for (const s of sources) {
          await externalSourceService.ensureMagnetSource(user, s).catch(() => null);
        }
      }
      return ResponseUtil.success(req, res, { source }, 'common.SUCCESS', 200);
    } catch (e) {
      Logger.warn('[externalMedia.magnetSourceSet]', e && e.message);
      return ResponseUtil.error(req, res, 'common.ERROR', 500);
    }
  }

  /** 补齐磁力站源行（幂等、不触发整站解析）：客户端进入磁力区/下拉拉取前调用，
   *  保证「顺序/随机同步」始终有目标源。 */
  async magnetSourceEnsure(req, res) {
    try {
      const user = getUser(req);
      if (!user) return ResponseUtil.unauthorized(req, res);
      let source = await externalMediaDownloadService.getMagnetSource(user);
      const row = await externalSourceService.ensureMagnetSource(user, source);
      // 源行里带了站点地址、但用户设置里还没存（从历史磁力条目推回的）：回写设置，
      // 保证磁力搜索也有站点可用
      if (!source && row) {
        let urls = [];
        try { urls = JSON.parse(row.urls || '[]'); } catch (_) {}
        const u = Array.isArray(urls) && urls[0] ? String(urls[0]) : '';
        if (u) source = await externalMediaDownloadService.setMagnetSource(user, u).catch(() => '');
      }
      return ResponseUtil.success(req, res, { source: row || null, url: source || '' }, 'common.SUCCESS', 200);
    } catch (e) {
      Logger.warn('[externalMedia.magnetSourceEnsure]', e && e.message);
      return ResponseUtil.error(req, res, 'common.ERROR', 500);
    }
  }
}

const externalMediaController = new ExternalMediaController();
// 供下载服务复用图片代理的常驻浏览器会话（保留站点校验 Cookie，避免重复拉起渲染进程）
externalMediaController.getSharedImageSession = getImageSession;
module.exports = externalMediaController;
