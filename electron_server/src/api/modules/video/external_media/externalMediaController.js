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
const Logger = require('../../../../utils/logger');

// Express 以函数引用调用路由处理器，this 会丢失；用模块级函数取 user，不依赖 this。
function getUser(req) {
  const user = req && req.user;
  return user && user.id ? user : null;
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
      try {
        preq = proto.request(
          target,
          Object.assign({ method: 'GET', headers }, externalNetUtil.requestOptionsForRoute(target, route)),
          (pres) => {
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
            if (ct && !ct.startsWith('image/') && !ct.startsWith('application/octet-stream')) {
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
      preq.setTimeout(15000, () => {
        try { preq.destroy(new Error('timeout')); } catch (_) {}
      });
      preq.on('error', () => next());
      preq.end();
    };
    next();
  });
}

/** 浏览器会话侧拉图片资源（Chromium 网络栈 + 共享 Cookie，能过 TLS 指纹/工作量验证） */
async function fetchImageViaBrowser(session, urlStr, referer) {
  if (!session || typeof session.fetchResource !== 'function') return null;
  try {
    const out = await session.fetchResource(urlStr, { referer: referer || '' });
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

function imageCacheDir() {
  try {
    const base = config.getCachePath && config.getCachePath();
    if (!base) return '';
    const dir = path.join(base, 'externalImage');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  } catch (_) {
    return '';
  }
}

function imageCacheKey(raw) {
  return crypto.createHash('sha1').update(String(raw || '')).digest('hex');
}

/** 缓存文件格式：一行 JSON 头 + 原始字节 */
function readImageCache(key) {
  const dir = imageCacheDir();
  if (!dir) return null;
  try {
    const data = fs.readFileSync(path.join(dir, key + '.bin'));
    const nl = data.indexOf(0x0a);
    if (nl <= 0 || nl > 256) return null;
    const meta = JSON.parse(data.slice(0, nl).toString('utf8'));
    const buffer = data.slice(nl + 1);
    if (!buffer.length || !meta || !meta.ct) return null;
    return { buffer, contentType: String(meta.ct) };
  } catch (_) {
    return null;
  }
}

let _imgCacheWrites = 0;
function writeImageCache(key, buffer, contentType) {
  const dir = imageCacheDir();
  if (!dir) return;
  try {
    const head = Buffer.from(JSON.stringify({ ct: contentType }), 'utf8');
    fs.writeFileSync(path.join(dir, key + '.bin'), Buffer.concat([head, Buffer.from('\n'), buffer]));
    _imgCacheWrites += 1;
    if (_imgCacheWrites % 200 === 0) pruneImageCache(dir);
  } catch (_) {}
}

/** 条目过多时删掉最旧的一批（按 mtime） */
function pruneImageCache(dir, maxFiles = 4000, keep = 3000) {
  try {
    const names = fs.readdirSync(dir).filter((n) => n.endsWith('.bin'));
    if (names.length <= maxFiles) return;
    const items = names
      .map((n) => {
        try {
          const st = fs.statSync(path.join(dir, n));
          return { n, t: st.mtimeMs };
        } catch (_) {
          return { n, t: 0 };
        }
      })
      .sort((a, b) => a.t - b.t);
    const removeCount = items.length - keep;
    for (let i = 0; i < removeCount; i++) {
      try { fs.unlinkSync(path.join(dir, items[i].n)); } catch (_) {}
    }
  } catch (_) {}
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

    // 磁盘缓存命中：直接返回（已转码为 JPEG）
    const cacheKey = imageCacheKey(raw);
    const cached = readImageCache(cacheKey);
    if (cached) {
      res.statusCode = 200;
      res.setHeader('Content-Type', cached.contentType);
      res.setHeader('Cache-Control', 'public, max-age=86400');
      res.setHeader('Content-Length', String(cached.buffer.length));
      return res.end(cached.buffer);
    }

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
    if (!out || !out.ok) {
      if (!res.headersSent) res.statusCode = 502;
      try { res.end(); } catch (_) {}
      return;
    }
    // AVIF/HEIC 等客户端解码不了的格式转 JPEG 后再发，并写入缓存
    const converted = await transcodeImageToJpeg(out.buffer, out.contentType, raw);
    if (converted.contentType && /^image\//i.test(converted.contentType)) {
      writeImageCache(cacheKey, converted.buffer, converted.contentType);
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

  /** 获取某条外链解析出的图片列表（网页图集）；refresh=true 强制重新抓取解析 */
  async images(req, res) {
    try {
      const user = getUser(req);
      if (!user) return ResponseUtil.unauthorized(req, res);
      const body = req.body || {};
      const data = await externalMediaService.getImages(user, body.id, { refresh: body.refresh === true });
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
}

const externalMediaController = new ExternalMediaController();
// 供下载服务复用图片代理的常驻浏览器会话（保留站点校验 Cookie，避免重复拉起渲染进程）
externalMediaController.getSharedImageSession = getImageSession;
module.exports = externalMediaController;
