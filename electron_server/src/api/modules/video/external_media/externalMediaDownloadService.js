'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const { spawn } = require('child_process');
const { URL } = require('url');

const config = require('../../../../config/config');
const knexUtil = require('../../../../db/knexUtil');
const dbUtil = require('../../../../db/dbUtil');
const tableConfig = require('../../../../db/table/tableConfig');
const tableExternalMedia = require('../../../../db/table/tableExternalMedia');
const externalPageScraper = require('./externalPageScraper');
const externalPageRenderer = require('./externalPageRenderer');
const netUtil = require('./externalNetUtil');
const Logger = require('../../../../utils/logger');
const ffmpegPath = require('../../../../libsPath/ffmpegPath');
// 须在任何 sharp 操作之前 require（内置 libvips 带 AVIF 解码）
const sharpConfigured = require('../../../../utils/sharpConfigured');

const CONFIG_KEY_ROOT = 'external_media_download_root';
const CONFIG_KEY_PROXY = 'external_media_proxy';
const CONFIG_KEY_TASK_PREFIX = 'external_media_dl_task_';
const DEFAULT_TIMEOUT_MS = 300000;
const MAX_REDIRECTS = 5;
const IMAGE_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const MAX_IMAGE_BYTES = 30 * 1024 * 1024;
const _nodeBlockedHosts = new Set();

function _knex() {
  return knexUtil.getInstance(dbUtil.DB_PATHS.VIDEO_DB);
}

function _getUid(user) {
  const uid = user && user.id ? Number(user.id) : 0;
  return uid > 0 ? uid : 0;
}

function _sleep(ms) {
  const n = Math.max(0, Number(ms || 0) || 0);
  return n ? new Promise(r => setTimeout(r, n)) : Promise.resolve();
}

/** 下载根目录：config 按 uid 配置，默认 <userData>/external_media_downloads */
async function getDownloadRoot(uid) {
  let root = '';
  try {
    root = await tableConfig.getConfigByKey(CONFIG_KEY_ROOT, uid);
  } catch (_) {}
  if (!root) {
    const userData = process.env.userDataFolder || config.getUserDataPath();
    root = path.join(userData, 'external_media_downloads');
  }
  return String(root).trim();
}

/** 文件名/目录名安全化：去非法字符、防穿越、限长 */
function safeName(raw, fallback) {
  let s = String(raw == null ? '' : raw).trim();
  s = s.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').replace(/\s+/g, ' ').trim();
  s = s.replace(/^\.+$/, '').slice(0, 120);
  return s || fallback || 'untitled';
}

function extFromUrl(u) {
  try {
    const parsed = new URL(String(u));
    const m = path.basename(parsed.pathname).match(/\.([a-zA-Z0-9]{2,6})$/);
    if (m) return '.' + m[1].toLowerCase();
  } catch (_) {}
  return '';
}

function imageExtHint(u) {
  const ext = extFromUrl(u);
  if (/^\.(jpe?g|png|gif|webp|avif|heic|heif|bmp|tiff?)$/i.test(ext)) return ext;
  return '';
}

function extFromContentType(ct) {
  const s = String(ct || '').toLowerCase();
  if (s.includes('avif')) return '.avif';
  if (s.includes('webp')) return '.webp';
  if (s.includes('png')) return '.png';
  if (s.includes('gif')) return '.gif';
  if (s.includes('heic') || s.includes('heif')) return '.heic';
  if (s.includes('jpeg') || s.includes('jpg')) return '.jpg';
  return '';
}

async function ensureDir(p) {
  await fs.promises.mkdir(p, { recursive: true });
}

// Flutter 引擎与多数看图工具无法解码的非常规格式：下载时就地转码 JPEG
const TRANSCODE_TO_JPEG_EXT = new Set(['.avif', '.heic', '.heif']);

/** AVIF/HEIC → JPEG（quality 82, mozjpeg）；失败返回 null 由调用方保留原格式 */
async function transcodeToJpeg(buffer) {
  try {
    const out = await sharpConfigured(buffer, { failOn: 'none', animated: false, limitInputPixels: 64e6 })
      .jpeg({ quality: 82, mozjpeg: true })
      .toBuffer();
    return out && out.length ? out : null;
  } catch (_) {
    return null;
  }
}

async function fileExistsNonEmpty(p) {
  try {
    const st = await fs.promises.stat(p);
    return st.isFile() && st.size > 0;
  } catch (_) {
    return false;
  }
}

/**
 * 流式下载 URL 到 outPath（支持重定向、超时）。
 * 落盘用 .part 临时文件，成功由调用方 rename，失败清理。
 */
function streamDownload(url, outPath, opts = {}) {
  let target;
  try {
    target = new URL(String(url || '').trim());
  } catch (_) {
    return Promise.resolve(false);
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') return Promise.resolve(false);
  // URL 内嵌 Basic Auth 凭据：剥离后改走 Authorization 头
  let authHeader = '';
  if (target.username || target.password) {
    const u = decodeURIComponent(target.username || '');
    const pw = decodeURIComponent(target.password || '');
    target.username = '';
    target.password = '';
    authHeader = 'Basic ' + Buffer.from(u + ':' + pw, 'utf8').toString('base64');
  }

  return new Promise(resolve => {
    let settled = false;
    let redirects = 0;
    const finish = ok => {
      if (settled) return;
      settled = true;
      resolve(!!ok);
    };
    const doRequest = u => {
      const proto = u.protocol === 'http:' ? http : https;
      const baseHeaders = { Accept: '*/*', 'User-Agent': IMAGE_UA };
      if (authHeader) baseHeaders.Authorization = authHeader;
      if (opts && opts.referer && /^https?:\/\//i.test(opts.referer)) baseHeaders.Referer = opts.referer;
      if (opts && opts.headers && typeof opts.headers === 'object') Object.assign(baseHeaders, opts.headers);
      const req = proto.request(
        u,
        Object.assign(
          { method: 'GET', headers: baseHeaders },
          netUtil.requestOptionsFor(u)
        ),
        res => {
          const code = Number(res.statusCode || 0);
          const loc = res.headers && res.headers.location;
          if (code >= 300 && code < 400 && loc) {
            res.resume();
            if (redirects++ >= MAX_REDIRECTS) return finish(false);
            let next;
            try { next = new URL(loc, u); } catch (_) { return finish(false); }
            return doRequest(next);
          }
          if (code < 200 || code >= 300) {
            res.resume();
            return finish(false);
          }
          const ws = fs.createWriteStream(outPath, { flags: 'w' });
          res.on('data', chunk => ws.write(chunk));
          res.on('end', () => ws.end());
          res.on('error', () => { try { ws.destroy(); } catch (_) {} finish(false); });
          ws.on('finish', () => finish(true));
          ws.on('error', () => finish(false));
        }
      );
      req.setTimeout(DEFAULT_TIMEOUT_MS, () => { try { req.destroy(new Error('timeout')); } catch (_) {} });
      req.on('error', () => finish(false));
      req.end();
    };
    doRequest(target);
  });
}

async function cleanupFile(p) {
  try { await fs.promises.unlink(p); } catch (_) {}
}

// ---------- 图片拉取：Node（直连/代理）失败后走常驻浏览器会话 ----------
// photo 类站点的图床会拦 Node TLS 指纹（ECONNRESET），需要用 Chromium 网络栈拉取。

function getSharedImageSession() {
  try {
    // 运行时再 require，复用图片代理已通过校验的会话（保留 Cookie，避免重复拉起渲染子进程）
    // eslint-disable-next-line global-require
    const ctrl = require('./externalMediaController');
    if (ctrl && typeof ctrl.getSharedImageSession === 'function') {
      const s = ctrl.getSharedImageSession();
      if (s) return s;
    }
  } catch (_) {}
  try {
    return externalPageRenderer.createRenderSession();
  } catch (_) {
    return null;
  }
}

function fetchImageNodeBuffer(urlStr, headers, depth) {
  return new Promise(resolve => {
    let target;
    try {
      target = new URL(String(urlStr || '').trim());
    } catch (_) {
      return resolve({ ok: false });
    }
    if (target.protocol !== 'http:' && target.protocol !== 'https:') return resolve({ ok: false });
    const first = netUtil.preferredRoute(target);
    const routes = [first];
    const alt = netUtil.alternateRoute(target, first);
    if (alt && alt !== first) routes.push(alt);
    let idx = 0;
    let done = false;
    const next = () => {
      if (done) return;
      if (idx >= routes.length) return resolve({ ok: false });
      const route = routes[idx++];
      const proto = target.protocol === 'http:' ? http : https;
      let preq;
      try {
        preq = proto.request(
          target,
          Object.assign({ method: 'GET', headers }, netUtil.requestOptionsForRoute(target, route)),
          pres => {
            const code = Number(pres.statusCode || 0);
            if (code >= 300 && code < 400 && pres.headers && pres.headers.location) {
              pres.resume();
              if (done) return;
              done = true;
              if ((depth || 0) >= 3) return resolve({ ok: false });
              let nextUrl;
              try { nextUrl = new URL(pres.headers.location, target).toString(); } catch (_) { return resolve({ ok: false }); }
              return fetchImageNodeBuffer(nextUrl, headers, (depth || 0) + 1).then(resolve);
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
            pres.on('data', c => {
              size += c.length;
              if (size > MAX_IMAGE_BYTES) {
                over = true;
                try { pres.destroy(); } catch (_) {}
                return;
              }
              chunks.push(c);
            });
            pres.on('end', () => {
              if (done) return;
              done = true;
              if (over || !chunks.length) return resolve({ ok: false });
              netUtil.rememberRoute(target, route);
              resolve({ ok: true, contentType: ct || 'image/jpeg', buffer: Buffer.concat(chunks) });
            });
            pres.on('error', () => {
              if (done) return;
              done = true;
              resolve({ ok: false });
            });
          }
        );
      } catch (_) {
        return next();
      }
      preq.setTimeout(10000, () => {
        try { preq.destroy(new Error('timeout')); } catch (_) {}
      });
      preq.on('error', () => next());
      preq.end();
    };
    next();
  });
}

async function fetchImageViaBrowser(session, urlStr, referer) {
  if (!session || typeof session.fetchResource !== 'function') return null;
  try {
    const out = await session.fetchResource(urlStr, { referer: referer || '' });
    if (out && out.ok && out.bodyBase64) {
      return {
        ok: true,
        contentType: out.contentType || 'image/jpeg',
        buffer: Buffer.from(out.bodyBase64, 'base64'),
      };
    }
  } catch (_) {}
  return null;
}

/** 拉取图片字节：Node 直连/代理优先（快），失败了交给浏览器会话；图床与来源页不同源时尝试同源镜像 */
async function fetchImageBuffer(rawUrl, referer) {
  const raw = String(rawUrl || '').trim();
  if (!/^https?:\/\//i.test(raw)) return null;
  let refHeader = String(referer || '').trim();
  if (!refHeader || !/^https?:\/\//i.test(refHeader)) {
    try { refHeader = new URL(raw).origin + '/'; } catch (_) { refHeader = ''; }
  }
  const headers = {
    'User-Agent': IMAGE_UA,
    Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
  };
  if (refHeader) headers.Referer = refHeader;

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

  // 某些图床 CDN 会直接重置 Node TLS 连接（ECONNRESET）：按主机记住失败，后续直接走浏览器会话
  let hostKey = '';
  try { hostKey = new URL(raw).hostname; } catch (_) {}
  if (!hostKey || !_nodeBlockedHosts.has(hostKey)) {
    for (const cand of candidates) {
      const out = await fetchImageNodeBuffer(cand, headers, 0);
      if (out && out.ok) return out;
    }
    if (hostKey) {
      if (_nodeBlockedHosts.size > 200) _nodeBlockedHosts.clear();
      _nodeBlockedHosts.add(hostKey);
    }
  }
  const session = getSharedImageSession();
  for (const cand of candidates) {
    const out = await fetchImageViaBrowser(session, cand, refHeader);
    if (out && out.ok) return out;
  }
  return null;
}

/** 图片落盘到 dir/<baseNoExt><ext>；AVIF/HEIC 等在写盘前就地转码 JPEG；已存在且非空直接跳过（支持失败后重试续下） */
async function saveImageToDir(url, dir, baseNoExt, referer) {
  const hint = imageExtHint(url);
  const jpgPath = path.join(dir, baseNoExt + '.jpg');
  const origPath = hint ? path.join(dir, baseNoExt + hint) : '';
  // 续下检查：优先看转码结果 jpg，再看原始格式文件
  if (await fileExistsNonEmpty(jpgPath)) return { ok: true, path: jpgPath, skipped: true };
  if (origPath && (await fileExistsNonEmpty(origPath))) return { ok: true, path: origPath, skipped: true };
  const img = await fetchImageBuffer(url, referer);
  if (!img || !img.ok || !img.buffer || !img.buffer.length) return { ok: false, path: '' };
  let ext = hint || extFromContentType(img.contentType) || '.jpg';
  let data = img.buffer;
  // 非常规格式（AVIF/HEIC）：一边下载一边转码为 JPEG，转码失败保留原始字节
  if (TRANSCODE_TO_JPEG_EXT.has(ext.toLowerCase())) {
    const jpg = await transcodeToJpeg(data);
    if (jpg) {
      data = jpg;
      ext = '.jpg';
    }
  }
  const out = path.join(dir, baseNoExt + ext);
  if (await fileExistsNonEmpty(out)) return { ok: true, path: out, skipped: true };
  const tmp = `${out}.${process.pid}.part`;
  try {
    await fs.promises.writeFile(tmp, data);
    await fs.promises.rename(tmp, out);
    return { ok: true, path: out, skipped: false };
  } catch (_) {
    await cleanupFile(tmp);
    return { ok: false, path: '' };
  }
}

// ---------- 视频下载 ----------

function localServerOrigin() {
  const port = Number(config.port || process.env.PORT || 6789) || 6789;
  return `http://127.0.0.1:${port}`;
}

/** 通过本机流代理（自动剔除 SSAI 广告、分片走代理/直连路由）用 ffmpeg 下载 HLS 为 mp4 */
function downloadHlsWithFfmpeg(row, outPath) {
  return new Promise(async resolve => {
    const playUrl = String(row.play_url || '').trim();
    if (!/^https?:\/\//i.test(playUrl)) return resolve({ ok: false, error: 'bad_play_url' });
    const proxyUrl =
      `${localServerOrigin()}/api/video/external_media/stream_proxy` +
      `?url=${encodeURIComponent(playUrl)}` +
      `&ref=${encodeURIComponent(String(row.url || ''))}`;
    const tmp = `${outPath}.${process.pid}.part.mp4`;
    await ensureDir(path.dirname(outPath)).catch(() => {});
    const bin = ffmpegPath && ffmpegPath.path;
    if (!bin) return resolve({ ok: false, error: 'ffmpeg_missing' });
    let stderrTail = '';
    let settled = false;
    const finish = r => {
      if (settled) return;
      settled = true;
      resolve(r);
    };
    let child;
    try {
      child = spawn(
        bin,
        ['-y', '-hide_banner', '-loglevel', 'error', '-i', proxyUrl, '-c', 'copy', '-movflags', '+faststart', tmp],
        { windowsHide: true }
      );
    } catch (e) {
      return finish({ ok: false, error: String((e && e.message) || e) });
    }
    const timer = setTimeout(() => {
      try { child.kill(); } catch (_) {}
    }, 60 * 60 * 1000);
    child.stderr.on('data', d => {
      stderrTail = (stderrTail + d.toString()).slice(-600);
    });
    child.on('error', e => {
      clearTimeout(timer);
      cleanupFile(tmp).finally(() => finish({ ok: false, error: String((e && e.message) || e) }));
    });
    child.on('close', async code => {
      clearTimeout(timer);
      if (code !== 0 || !(await fileExistsNonEmpty(tmp))) {
        await cleanupFile(tmp);
        return finish({ ok: false, error: stderrTail.trim() || `ffmpeg_exit_${code}` });
      }
      try {
        await fs.promises.rename(tmp, outPath);
        finish({ ok: true });
      } catch (e) {
        await cleanupFile(tmp);
        finish({ ok: false, error: String((e && e.message) || e) });
      }
    });
  });
}

/** 下载单条视频到 <root>/<zone>/<title>/<文件名>，返回 {ok, path, count, total} */
async function downloadVideoItem(uid, row, root) {
  const zone = safeName(row.zone || 'video', 'video');
  const title = safeName(row.title || row.name || '未命名', 'untitled');
  const dir = path.join(root, zone, title);
  await ensureDir(dir);
  const srcUrl = String(row.play_url || row.url || '');
  const isHls = /\.m3u8(\?|$)/i.test(srcUrl) || String(row.media_type || '') === 'hls';
  let base = safeName(row.name || row.title || 'media', 'media');
  if (/\.(mp4|m3u8|webm|mov|mkv|ts)$/i.test(base)) base = base.replace(/\.[^.]+$/, '');
  const ext = isHls ? '.mp4' : (extFromUrl(srcUrl) || '.mp4');
  let out = path.join(dir, `${base}${ext}`);
  let n = 1;
  while (await fileExistsNonEmpty(out)) out = path.join(dir, `${base}_${n++}${ext}`);

  if (isHls) {
    const res = await downloadHlsWithFfmpeg(row, out);
    if (!res.ok) {
      Logger.warn('[externalMedia.downloadVideo] hls failed', title, res.error);
      return { ok: false, path: '', count: 0, total: 1 };
    }
    return { ok: true, path: out, count: 1, total: 1 };
  }
  const tmp = `${out}.${process.pid}.part`;
  const ok = await streamDownload(srcUrl, tmp, { referer: row.url || '' });
  if (!ok) {
    await cleanupFile(tmp);
    return { ok: false, path: '', count: 0, total: 1 };
  }
  let size = 0;
  try {
    const st = await fs.promises.stat(tmp);
    size = Number(st.size || 0);
  } catch (_) {}
  if (!size) {
    await cleanupFile(tmp);
    return { ok: false, path: '', count: 0, total: 1 };
  }
  try {
    await fs.promises.rename(tmp, out);
  } catch (_) {
    await cleanupFile(tmp);
    return { ok: false, path: '', count: 0, total: 1 };
  }
  return { ok: true, path: out, count: 1, total: 1 };
}

// ---------- 图集下载 ----------

/**
 * 整包下载一个图集到 <root>/<zone>/<图集名>/ 文件夹（不打 zip）。
 * 文件夹名用图集标题（目录名）；图片按序号命名 0001.jpg / 0002.jpg …
 *（AVIF/HEIC 等非常规格式在下载时自动转码为 JPEG）
 */
async function downloadImagePack(uid, rows, packTitle, root, onProgress) {
  const zone = safeName((rows[0] && rows[0].zone) || 'image', 'image');
  const title = safeName(packTitle || '图包', '图包');
  const dir = path.join(root, zone, title);
  await ensureDir(dir);

  let okCount = 0;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const extra = safeName(row.name || '', '');
    const baseNoExt = extra ? `${String(i + 1).padStart(4, '0')}_${extra}` : String(i + 1).padStart(4, '0');
    const r = await saveImageToDir(row.url, dir, baseNoExt, row.referer || '');
    if (r.ok) okCount++;
    if (typeof onProgress === 'function') {
      try { onProgress(i + 1, rows.length, okCount); } catch (_) {}
    }
    await _sleep(0);
  }
  return { ok: rows.length > 0 && okCount >= rows.length, path: okCount > 0 ? dir : '', count: okCount, total: rows.length };
}

/** 任务状态持久化到 config 表（跨 API 进程可轮询） */
async function saveTask(uid, task) {
  await tableConfig.setConfigByKey(CONFIG_KEY_TASK_PREFIX + task.id, JSON.stringify(task), uid);
}
async function readTask(uid, id) {
  const raw = await tableConfig.getConfigByKey(CONFIG_KEY_TASK_PREFIX + id, uid).catch(() => null);
  if (!raw) return null;
  try { return JSON.parse(raw); } catch (_) { return null; }
}

/** 解析 page 条目的图片链接：优先 images_json（DB 缓存），否则实时抓取整本图集并回写缓存 */
async function resolvePageImageUrls(uid, row) {
  let images = [];
  const parse = raw => {
    try {
      const parsed = JSON.parse(String(raw || '[]'));
      if (Array.isArray(parsed)) return parsed.filter(u => typeof u === 'string' && /^https?:\/\//i.test(u));
    } catch (_) {}
    return [];
  };
  images = parse(row && row.images_json);
  if (!images.length && row && row.id) {
    try {
      const fresh = await _knex()(tableExternalMedia.tableName).where({ uid, id: row.id }).first();
      if (fresh && fresh.images_json) images = parse(fresh.images_json);
    } catch (_) {}
  }
  if (!images.length) {
    let album = null;
    try { album = await externalPageScraper.fetchAlbum(row.url); } catch (_) {}
    if (album && Array.isArray(album.images)) {
      images = album.images.filter(u => typeof u === 'string' && /^https?:\/\//i.test(u));
    }
    if (!images.length) {
      try {
        const page = await externalPageScraper.fetchPage(row.url);
        if (page && Array.isArray(page.images)) {
          images = page.images.filter(u => typeof u === 'string' && /^https?:\/\//i.test(u));
        }
      } catch (_) {}
    }
    if (images.length && row && row.id) {
      try {
        const update = { images_json: JSON.stringify(images), image_count: images.length, mtime: new Date() };
        if (album && album.title) update.title = album.title;
        await _knex()(tableExternalMedia.tableName).where({ uid, id: row.id }).update(update);
      } catch (_) {}
    }
  }
  return images;
}

function pageRowToImageRows(row, images) {
  const zone = String(row.zone || 'image');
  const title = String(row.title || row.name || '图集');
  return images.map(url => ({
    url,
    name: '',
    zone,
    title,
    referer: String(row.url || ''),
    media_type: 'image',
  }));
}

function newTaskId() {
  return `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

/** 下载单条（图集 / 单图 / 视频）的统一入口；onProgress(done,total,okCount) 用于任务进度 */
async function performItemDownload(uid, row, root, onProgress) {
  const type = String(row.media_type || '');
  if (type === 'page' || (!type && String(row.images_json || '').length)) {
    const title = row.title || row.name || '图集';
    const images = await resolvePageImageUrls(uid, row);
    if (!images.length) return { ok: false, path: '', count: 0, total: 0 };
    if (typeof onProgress === 'function') {
      try { onProgress(0, images.length, 0); } catch (_) {}
    }
    const imgRows = pageRowToImageRows(row, images);
    return downloadImagePack(uid, imgRows, title, root, onProgress);
  }
  if (type === 'image') {
    const title = row.title || row.name || '图片';
    const imgRows = [{
      url: String(row.url || ''),
      name: '',
      zone: String(row.zone || 'image'),
      title,
      referer: '',
      media_type: 'image',
    }];
    if (typeof onProgress === 'function') {
      try { onProgress(0, 1, 0); } catch (_) {}
    }
    const pack = await downloadImagePack(uid, imgRows, title, root, (done, total, okCount) => {
      if (typeof onProgress === 'function') {
        try { onProgress(done, total, okCount); } catch (_) {}
      }
    });
    return pack;
  }
  if (typeof onProgress === 'function') {
    try { onProgress(0, 1, 0); } catch (_) {}
  }
  const res = await downloadVideoItem(uid, row, root);
  if (typeof onProgress === 'function') {
    try { onProgress(res.ok ? 1 : 0, 1, res.ok ? 1 : 0); } catch (_) {}
  }
  return res;
}

/**
 * 后台任务：下载"喜爱"到 NAS。
 * - 视频/短视频：按标题分目录 <root>/<zone>/<title>/files
 * - 图片：按图包（title，默认取源名）整包下载到 <root>/<zone>/<图包名>/ 文件夹
 */
async function runDownloadFavoritesTask(uid, taskId, rows) {
  const task = await readTask(uid, taskId) || {
    id: taskId, status: 'running', total: rows.length, done: 0, failed: 0, message: '', startedAt: Date.now(),
  };
  const root = await getDownloadRoot(uid);
  task.status = 'running';
  await saveTask(uid, task);

  const knex = _knex();
  try {
    // 网页图集：解析出页面图片后整包下载到 <root>/<zone>/<标题>/
    const pageRows = rows.filter(r => String(r.media_type) === 'page');
    for (const r of pageRows) {
      const title = safeName(r.title || r.name || '图包', '图包');
      const res = await performItemDownload(uid, r, root, (done, total, okCount) => {
        task.message = `${title}/ (${okCount}/${total}张)`;
        saveTask(uid, task).catch(() => {});
      });
      try {
        await knex(tableExternalMedia.tableName).where({ uid, id: r.id }).update({
          download_status: res.ok ? 2 : 3,
          local_path: res.ok ? res.path : null,
          mtime: new Date(),
        });
      } catch (_) {}
      task[res.ok ? 'done' : 'failed']++;
      task.message = res.ok ? `${title}/ (${res.count}张)` : `${title} 下载失败`;
      await saveTask(uid, task);
    }

    // 图片按图包（title）分组，整包下载到一个文件夹
    const imageRows = rows.filter(r => String(r.media_type) === 'image');
    const imageGroups = new Map();
    for (const r of imageRows) {
      const key = safeName(r.title || r.name || '图包', '图包');
      if (!imageGroups.has(key)) imageGroups.set(key, []);
      imageGroups.get(key).push(r);
    }
    for (const [title, groupRows] of imageGroups) {
      const res = await downloadImagePack(uid, groupRows, title, root, (done, total, okCount) => {
        task.message = `${title}/ (${okCount}/${total}张)`;
        saveTask(uid, task).catch(() => {});
      });
      for (const r of groupRows) {
        try {
          await knex(tableExternalMedia.tableName).where({ uid, id: r.id }).update({
            download_status: res.ok ? 2 : 3,
            local_path: res.ok ? res.path : null,
            mtime: new Date(),
          });
        } catch (_) {}
      }
      task[res.ok ? 'done' : 'failed']++;
      task.message = res.ok ? `${title}/ (${res.count}张)` : `${title} 下载失败`;
      await saveTask(uid, task);
    }

    // 视频逐条下载到标题目录
    const videoRows = rows.filter(r => String(r.media_type) !== 'image' && String(r.media_type) !== 'page');
    for (const r of videoRows) {
      const title = safeName(r.title || r.name || 'video', 'video');
      task.message = `${title} 下载中…`;
      await saveTask(uid, task);
      const res = await downloadVideoItem(uid, r, root);
      try {
        await knex(tableExternalMedia.tableName).where({ uid, id: r.id }).update({
          download_status: res.ok ? 2 : 3,
          local_path: res.ok ? res.path : null,
          mtime: new Date(),
        });
      } catch (_) {}
      task[res.ok ? 'done' : 'failed']++;
      task.message = res.ok ? path.basename(res.path) : `${r.name || r.url} 下载失败`;
      await saveTask(uid, task);
    }
  } catch (e) {
    task.message = (e && e.message ? e.message : 'task_error').slice(0, 300);
    task.failed++;
  } finally {
    task.status = 'done';
    task.finishedAt = Date.now();
    await saveTask(uid, task);
  }
  return task;
}

/** 后台任务：单条下载（图集整包 / 视频）；进度写入 task 供前端轮询显示 */
async function runDownloadItemTask(uid, taskId, row) {
  const task = await readTask(uid, taskId) || {
    id: taskId, status: 'running', total: 1, done: 0, failed: 0, message: '', startedAt: Date.now(), itemId: row.id,
  };
  const root = await getDownloadRoot(uid);
  task.status = 'running';
  task.message = `${safeName(row.title || row.name || 'media', 'media')} 下载中…`;
  await saveTask(uid, task);

  const knex = _knex();
  let res = { ok: false, path: '', count: 0, total: 1 };
  try {
    res = await performItemDownload(uid, row, root, (done, total, okCount) => {
      if (total > 0) {
        task.total = total;
        task.done = done;
        task.failed = Math.max(0, done - okCount);
      }
      task.message = `${safeName(row.title || row.name || 'media', 'media')} (${okCount}/${total || 1})`;
      saveTask(uid, task).catch(() => {});
    });
  } catch (e) {
    task.message = (e && e.message ? e.message : 'task_error').slice(0, 300);
    res = { ok: false, path: '', count: 0, total: 1, error: task.message };
  }

  const total = Number(res.total || 0) || 1;
  const count = Number(res.count || 0);
  task.total = total;
  task.done = res.ok ? total : count;
  task.failed = res.ok ? 0 : Math.max(1, total - count);
  task.ok = res.ok === true;
  task.path = res.path || '';
  task.count = count;
  task.error = res.error || '';
  task.message = res.ok
    ? `${safeName(row.title || row.name || 'media', 'media')}/ (${count}个文件)`
    : (res.error || `${safeName(row.title || row.name || 'media', 'media')} 下载失败`);
  task.status = 'done';
  task.finishedAt = Date.now();

  try {
    await knex(tableExternalMedia.tableName).where({ uid, id: row.id }).update({
      download_status: res.ok ? 2 : 3,
      local_path: res.ok ? res.path : null,
      mtime: new Date(),
    });
  } catch (_) {}
  await saveTask(uid, task);
  return task;
}

class ExternalMediaDownloadService {
  async getRoot(user) {
    return getDownloadRoot(_getUid(user));
  }

  async setRoot(user, root) {
    const uid = _getUid(user);
    const value = String(root || '').trim();
    if (!value) return '';
    await tableConfig.setConfigByKey(CONFIG_KEY_ROOT, value, uid);
    await ensureDir(value).catch(() => {});
    return value;
  }

  // ---------- 外链代理配置（服务级，uid=0 全局） ----------

  /** 服务启动时恢复自定义代理到网络工具。 */
  async initProxy() {
    try {
      const saved = await tableConfig.getConfigByKey(CONFIG_KEY_PROXY, 0);
      netUtil.initCustomProxy(saved || '');
    } catch (_) {}
  }

  /** 读取代理配置与当前检测状态。 */
  async getProxyStatus() {
    let saved = '';
    try {
      saved = String(await tableConfig.getConfigByKey(CONFIG_KEY_PROXY, 0) || '').trim();
    } catch (_) {}
    netUtil.initCustomProxy(saved);
    const st = netUtil.proxyStatus();
    return { saved, ...st };
  }

  /** 保存代理配置；空值表示清除。返回规范化后的地址。 */
  async setProxy(raw) {
    const value = netUtil.setCustomProxy(String(raw || '').trim());
    await tableConfig.setConfigByKey(CONFIG_KEY_PROXY, value, 0);
    return value;
  }

  /** 连通性测试：对目标地址分别走直连与代理各请求一次，返回两条路由的结果。 */
  async testProxy(targetUrl) {
    const url = String(targetUrl || '').trim() || 'https://www.gstatic.com/generate_204';
    async function once(route) {
      const t0 = Date.now();
      return new Promise(resolve => {
        let settled = false;
        const done = r => { if (!settled) { settled = true; resolve(r); } };
        try {
          const u = new URL(url);
          const mod = u.protocol === 'http:' ? http : https;
          const req = mod.request(u, {
            method: 'GET',
            timeout: 8000,
            headers: { 'User-Agent': 'Mozilla/5.0', Connection: 'close' },
            ...netUtil.requestOptionsForRoute(url, route),
          }, res => {
            res.resume();
            done({ route, ok: res.statusCode >= 200 && res.statusCode < 400, status: res.statusCode, ms: Date.now() - t0 });
          });
          req.on('timeout', () => { try { req.destroy(new Error('timeout')); } catch (_) {} });
          req.on('error', e => done({ route, ok: false, error: e.message, ms: Date.now() - t0 }));
          req.end();
        } catch (e) {
          done({ route, ok: false, error: e.message, ms: Date.now() - t0 });
        }
      });
    }
    const [direct, proxy] = await Promise.all([once('direct'), once('proxy')]);
    return { url, direct, proxy };
  }

  /** 单条下载（同步）：落盘后更新 DB，返回 {ok, path, count, total} */
  async downloadOne(user, row) {
    const uid = _getUid(user);
    if (!uid || !row) return { ok: false, path: '' };
    const knex = _knex();
    try {
      await knex(tableExternalMedia.tableName).where({ uid, id: row.id }).update({ download_status: 1, mtime: new Date() });
    } catch (_) {}
    const root = await getDownloadRoot(uid);
    let res;
    try {
      res = await performItemDownload(uid, row, root, null);
    } catch (e) {
      Logger.warn('[externalMedia.downloadOne]', e && e.message);
      res = { ok: false, path: '', count: 0, total: 0 };
    }
    try {
      await knex(tableExternalMedia.tableName).where({ uid, id: row.id }).update({
        download_status: res.ok ? 2 : 3,
        local_path: res.ok ? res.path : null,
        mtime: new Date(),
      });
    } catch (_) {}
    return res;
  }

  /** 单条下载（后台任务）：立即返回 task 快照，前端轮询 /download/task 获取进度与结果 */
  async startItem(user, row) {
    const uid = _getUid(user);
    if (!uid || !row) return null;
    const taskId = newTaskId();
    const task = {
      id: taskId,
      status: 'running',
      total: 1,
      done: 0,
      failed: 0,
      message: '',
      startedAt: Date.now(),
      finishedAt: null,
      itemId: row.id,
      ok: false,
      path: '',
      count: 0,
    };
    await saveTask(uid, task);
    try {
      await _knex()(tableExternalMedia.tableName).where({ uid, id: row.id }).update({ download_status: 1, mtime: new Date() });
    } catch (_) {}
    setImmediate(() => {
      runDownloadItemTask(uid, taskId, row).catch(e => {
        Logger.error('[externalMedia.runDownloadItemTask] error', e);
      });
    });
    return task;
  }

  /** 图集浏览里下载单张图片到 <root>/<zone>/<图集名>/<序号>.<ext>（与整包下载命名一致，可共用目录） */
  async downloadSingleImage(user, row, options = {}) {
    const uid = _getUid(user);
    if (!uid || !row) return { ok: false, path: '' };
    const url = String(options.url || '').trim();
    if (!/^https?:\/\//i.test(url)) return { ok: false, path: '' };
    const root = await getDownloadRoot(uid);
    const zone = safeName(row.zone || 'image', 'image');
    const title = safeName(row.title || row.name || '图集', '图集');
    const dir = path.join(root, zone, title);
    await ensureDir(dir);
    const idxRaw = Number(options.index);
    const idx = Number.isFinite(idxRaw) && idxRaw >= 0 ? Math.floor(idxRaw) : 0;
    const baseNoExt = row.media_type === 'image'
      ? safeName(row.name || title, 'image')
      : String(idx + 1).padStart(4, '0');
    const res = await saveImageToDir(url, dir, baseNoExt, String(row.url || ''));
    if (res.ok && String(row.media_type || '') === 'image') {
      try {
        await _knex()(tableExternalMedia.tableName).where({ uid, id: row.id }).update({
          download_status: 2,
          local_path: res.path,
          mtime: new Date(),
        });
      } catch (_) {}
    }
    return res;
  }

  /** 启动"下载喜爱"后台任务，返回 task 快照 */
  async startFavorites(user, rows) {
    const uid = _getUid(user);
    const taskId = newTaskId();
    const task = {
      id: taskId, status: 'running', total: (rows || []).length, done: 0, failed: 0,
      message: '', startedAt: Date.now(), finishedAt: null,
    };
    await saveTask(uid, task);
    setImmediate(() => {
      runDownloadFavoritesTask(uid, taskId, rows || []).catch(e => {
        Logger.error('[externalMedia.runDownloadFavoritesTask] error', e);
      });
    });
    return task;
  }

  async getTask(user, id) {
    return readTask(_getUid(user), String(id || ''));
  }
}

const externalMediaDownloadService = new ExternalMediaDownloadService();
module.exports = externalMediaDownloadService;

// 服务加载即恢复已保存的外链代理配置（异步，不阻塞启动）
Promise.resolve(externalMediaDownloadService.initProxy()).catch(() => {});
