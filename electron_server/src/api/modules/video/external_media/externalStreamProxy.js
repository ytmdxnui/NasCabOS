/**
 * 外链媒体流代理（GET，供 <video> / hls.js / 原生播放器直接访问，无法携带 JWT）。
 *
 * GET /api/video/external_media/stream_proxy?url=<encodeURIComponent>&ref=<referer 可选>
 *
 * 解决的问题：
 * 1. 外链地址里内嵌 `user:pass@` 凭据时，浏览器 <video> / hls.js(XHR/fetch) 会直接拒绝请求；
 *    这里把凭据剥离出来改写成 Authorization: Basic 头。
 * 2. 外站不给 CORS / 校验 Referer 时，Flutter Web 端无法直接播放；统一经本服务转发。
 * 3. m3u8 播放列表中的分片 / 子列表 / 密钥 URI 全部重写回本接口（相对路径），
 *    播放器只需与本服务同源即可；分片请求继续带上原凭据与 Referer。
 *
 * 仅允许 http/https；支持 Range 透传（mp4 拖动进度）；限制重定向次数与超时。
 */
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');
const netUtil = require('./externalNetUtil');
const streamCache = require('./externalStreamCache');
const mediaCache = require('./externalMediaCache');

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const MAX_REDIRECTS = 4;
const MAX_PLAYLIST_BYTES = 5 * 1024 * 1024;
const PROXY_PATH = '/api/video/external_media/stream_proxy';
const FILL_CONCURRENCY = 16;
const MAX_FILL_URLS_PER_TRIGGER = 16;
const MAX_FILL_PENDING_GROUPS = 16;
const FILL_TARGET_TIMEOUT_MS = 45000;
const FILL_HEADER_TIMEOUT_MS = 8000;
const FILL_MAX_TARGET_BYTES = Math.min(streamCache.MAX_SEGMENT_BYTES, 48 * 1024 * 1024);
/** 短视频预取只预热起播所需的前几个目标（播放列表下的前 2 个分片/密钥），不做整部视频后台下载 */
const SHORT_PRELOAD_CHILD_TARGETS = 2;
/** 预取单个目标的最大字节数：超出则放弃预取，真正播放时再按需流式缓存 */
const SHORT_PRELOAD_MAX_TARGET_BYTES = 12 * 1024 * 1024;

function parseTarget(rawStr) {
  let target;
  try {
    target = new URL(rawStr);
  } catch (_) {
    return null;
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') return null;
  let authHeader = '';
  let creds = null;
  if (target.username || target.password) {
    const u = decodeURIComponent(target.username || '');
    const p = decodeURIComponent(target.password || '');
    authHeader = 'Basic ' + Buffer.from(u + ':' + p, 'utf8').toString('base64');
    creds = { u, p };
    target.username = '';
    target.password = '';
  }
  return { target, authHeader, creds };
}

function buildProxyUrl(absUrl) {
  return `${PROXY_PATH}?url=${encodeURIComponent(absUrl)}`;
}

/** 生成代理 URL；开启缓存时附带 cache=1 与分组 g，子分片/子列表/密钥继续归到同一视频组 */
function buildProxyUrlWithOpts(absUrl, opts) {
  let url = buildProxyUrl(absUrl);
  if (opts && opts.cache && opts.groupKey) {
    url += `&cache=1&g=${encodeURIComponent(opts.groupKey)}`;
    if (opts.ref) url += `&ref=${encodeURIComponent(opts.ref)}`;
  }
  return url;
}

// 常见通用目录名，不能当作视频身份标识
const GENERIC_PATH_TOKENS = new Set([
  'video', 'videos', 'hls', 'index', 'media', 'files', 'file', 'stream', 'streams',
  'content', 'vod', 'play', 'player', 'playlist', 'assets', 'data', 'static',
  'uploads', 'upload', 'mp4', 'm3u8', 'ts', 'videojs', 'default', 'source', 'sources',
]);

function collectIdentityTokens(urlStr, tokens) {
  let u;
  try {
    u = new URL(urlStr);
  } catch (_) {
    return;
  }
  const dirs = String(u.pathname || '').split('/').filter(Boolean);
  // 最后一段是文件名/目录本身（如 index.m3u8、key），取它前面的目录
  for (const d of dirs.slice(0, Math.max(0, dirs.length - 1))) {
    const low = d.toLowerCase();
    if (low.length < 6 || low.length > 64) continue;
    if (!/^[a-z0-9_-]+$/.test(low)) continue;
    if (!/[a-z]/.test(low)) continue; // 纯日期/数字不算身份标识
    if (GENERIC_PATH_TOKENS.has(low)) continue;
    tokens.add(low);
  }
}

/**
 * 移除播放列表中被服务端插播（SSAI）的广告段。
 *
 * 部分站点（如 jpxm3u8.com / jpts1.top）会在 m3u8 里插入贴片/中插广告段：
 *   - 主内容段地址带该视频的身份目录（与播放列表目录/密钥地址一致），通常 AES-128 加密；
 *   - 广告段来自另一个随机目录、METHOD=NONE，站点自己的播放器靠脚本跳时间跳过广告。
 * 这里按“段地址是否包含主内容身份标识”识别并剔除广告段，其余播放列表原样返回。
 */
function stripInjectedAds(text, baseUrl) {
  const raw = String(text || '');
  if (!raw) return raw;
  // 多清晰度 master playlist 不处理
  if (/#EXT-X-STREAM-INF/i.test(raw)) return raw;
  const tokens = new Set();
  collectIdentityTokens(baseUrl, tokens);
  const rawLines = raw.split(/\r?\n/);
  for (const line of rawLines) {
    const t = line.trim();
    if (/^#EXT-X-(?:SESSION-)?KEY/i.test(t)) {
      const m = /URI="([^"]+)"/i.exec(t);
      if (m) {
        try {
          collectIdentityTokens(new URL(m[1], baseUrl).toString(), tokens);
        } catch (_) {}
      }
    }
  }
  if (!tokens.size) return raw;

  const headerLines = [];
  const blocks = [];
  let pending = [];
  let curKey = '';
  let sawUri = false;
  for (const line of rawLines) {
    const t = line.trim();
    if (!t) continue;
    if (t.startsWith('#')) {
      if (/^#EXT-X-KEY/i.test(t)) curKey = t;
      if (
        !sawUri &&
        /^#EXT(?:M3U|-X-(?:VERSION|TARGETDURATION|MEDIA-SEQUENCE|PLAYLIST-TYPE|INDEPENDENT-SEGMENTS|START|I-FRAMES-ONLY))/i.test(t)
      ) {
        headerLines.push(t);
        continue;
      }
      pending.push(t);
      continue;
    }
    sawUri = true;
    let abs = t;
    try {
      abs = new URL(t, baseUrl).toString();
    } catch (_) {}
    blocks.push({ tags: pending, uri: t, abs, key: curKey });
    pending = [];
  }
  if (blocks.length < 2) return raw;

  const isMainSegment = b => {
    const low = b.abs.toLowerCase();
    for (const tok of tokens) {
      if (low.includes(tok)) return true;
    }
    return false;
  };
  const kept = blocks.filter(isMainSegment);
  if (!kept.length || kept.length === blocks.length) return raw;

  // 只剔除不加密的广告段（METHOD=NONE 或无密钥），避免误删正常加密清晰度
  const dropped = blocks.filter(b => !isMainSegment(b));
  const isNoneKey = b => !b.key || !/METHOD=(?:AES-128|SAMPLE-AES)/i.test(b.key);
  if (!dropped.every(isNoneKey)) return raw;

  const out = [...headerLines];
  let prevKey = null;
  let prevEmitted = false;
  for (const b of kept) {
    const keyLine = b.key && /METHOD=/i.test(b.key) ? b.key : '';
    if (keyLine && keyLine !== prevKey) out.push(keyLine);
    prevKey = keyLine;
    for (const tg of b.tags) {
      if (/^#EXT-X-KEY/i.test(tg)) continue;
      if (/^#EXT-X-DISCONTINUITY/i.test(tg)) {
        if (prevEmitted) out.push(tg);
        continue;
      }
      out.push(tg);
    }
    out.push(b.uri);
    prevEmitted = true;
  }
  if (/#EXT-X-ENDLIST/i.test(raw)) out.push('#EXT-X-ENDLIST');
  return out.join('\n');
}

/** 重写 m3u8：先剔除插播广告段，再把分片 / 子列表 / 密钥 URI 重写回代理相对路径 */
function rewritePlaylist(text, baseUrl, opts = {}) {
  const cleaned = stripInjectedAds(text, baseUrl);
  return cleaned
    .split(/\r?\n/)
    .map(line => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith('#')) {
        return line.replace(/URI="([^"]+)"/g, (m, uri) => {
          try {
            const abs = new URL(uri, baseUrl).toString();
            return `URI="${buildProxyUrlWithOpts(abs, opts)}"`;
          } catch (_) {
            return m;
          }
        });
      }
      try {
        const abs = new URL(trimmed, baseUrl).toString();
        // 部分站点把 TS 分片伪装成 .jpg/.png 等图片扩展名；代理 URL 末尾补一个 .ts 伪扩展，
        // 让 ffmpeg 等下载器按 MPEG-TS 探测分片（js 播放器不受影响，代理会忽略多余参数）。
        let ext = '';
        try { ext = (new URL(abs).pathname.match(/\.([a-zA-Z0-9]{1,5})$/i) || [])[1] || ''; } catch (_) {}
        const low = ext.toLowerCase();
        const needsTsHint = !low || /^(jpe?g|png|webp|gif|bmp|avif|heic)$/.test(low);
        return needsTsHint ? `${buildProxyUrlWithOpts(abs, opts)}&seg=.ts` : buildProxyUrlWithOpts(abs, opts);
      } catch (_) {
        return line;
      }
    })
    .join('\n');
}

/** 从重写后的播放列表中提取所有被代理的原始 URL（用于后台预下载缓存） */
function extractProxyTargets(rewrittenText) {
  const out = [];
  const seen = new Set();
  const re = /\/api\/video\/external_media\/stream_proxy\?url=([^"'\s&]+)/g;
  let m;
  const text = String(rewrittenText || '');
  while ((m = re.exec(text))) {
    let raw = '';
    try { raw = decodeURIComponent(m[1]); } catch (_) { continue; }
    if (!raw || seen.has(raw)) continue;
    seen.add(raw);
    out.push(raw);
  }
  return out;
}

function isDirectMediaUrl(rawUrl) {
  try {
    const p = new URL(rawUrl).pathname.toLowerCase();
    return /\.(mp4|m4v|webm|mov|mkv|flv|ts)$/.test(p);
  } catch (_) {
    return false;
  }
}

function looksLikePlaylist(target, contentType, rawUrl) {
  const ct = String(contentType || '').toLowerCase();
  if (ct.includes('mpegurl')) return true;
  const path = String(target && target.pathname ? target.pathname : '').toLowerCase();
  if (path.endsWith('.m3u8')) return true;
  const raw = String(rawUrl || '').toLowerCase();
  const q = raw.indexOf('?');
  const pathPart = q >= 0 ? raw.slice(0, q) : raw;
  return pathPart.endsWith('.m3u8');
}

// ---------- 外链短视频磁盘缓存：后台预下载 + 命中回放 ----------

/**
 * 后台预取调度（仅短视频分区，轻量起播前缀）：
 * - 普通视频区（video）不预下载整条视频：只在真正播放时按请求分片边看边缓存；
 * - 短视频区（short）只预取播放列表 + 前 2 个分片/密钥（客户端按位置窗口每次传 10 条），
 *   不把整部视频在后台拉完；当前正在观看的视频由 stream_proxy 边播边缓存；
 * - 直接向上游拉取，不经 127.0.0.1 回环请求自己的 stream_proxy；
 * - 全局共享并发上限，最新触发的窗口优先；
 * - 每个目标用磁盘锁（跨 worker）互斥，避免预取与播放重复下载同一分段。
 */
const _fillGroups = new Map(); // groupKey -> { entries: [{url, child}], queued: Set, attempted: Set, ref, running, failed }
const _fillOrder = []; // groupKey，最新触发的在最前
let _fillActive = 0;
/** 已尝试过预取前缀但失败的目标（进程内），避免窗口滑动时反复重试同一前缀浪费流量 */
const _prefixTried = new Set();
if (typeof _prefixTried.clear === 'function') {
  // 防止长时间运行无限增长
  const origAdd = _prefixTried.add.bind(_prefixTried);
  _prefixTried.add = (v) => {
    if (_prefixTried.size > 5000) _prefixTried.clear();
    return origAdd(v);
  };
}

function cleanupFillGroups() {
  if (_fillGroups.size <= 32) return;
  const active = new Set();
  for (const z of streamCache.STREAM_ZONES) {
    try {
      const root = mediaCache.zoneDir(z);
      if (!root) continue;
      for (const n of fs.readdirSync(root)) active.add(n);
    } catch (_) {}
  }
  for (const k of Array.from(_fillGroups.keys())) {
    const g = _fillGroups.get(k);
    if (!active.has(k) && g && g.running === 0 && !g.entries.length) {
      _fillGroups.delete(k);
      const i = _fillOrder.indexOf(k);
      if (i >= 0) _fillOrder.splice(i, 1);
    }
  }
}

function enqueueTargets(g, targets, isChild) {
  let added = 0;
  for (const t of targets) {
    if (added >= MAX_FILL_URLS_PER_TRIGGER) break;
    if (!t || g.attempted.has(t) || g.queued.has(t)) continue;
    g.attempted.add(t);
    if (streamCache.hasAnyCache(g.groupKey, t)) continue;
    g.queued.add(t);
    g.entries.push({ url: t, child: !!isChild });
    added++;
  }
  return added;
}

function triggerFill(groupKey, targets, ref) {
  if (!streamCache.validGroupKey(groupKey) || !Array.isArray(targets) || !targets.length) return;
  // 只预取短视频分区；普通视频区禁止后台预下载（看才缓存，只缓存当前播放请求到的分片）
  if (streamCache.zoneOfKey(groupKey) !== 'short') return;
  cleanupFillGroups();
  let g = _fillGroups.get(groupKey);
  if (!g) {
    g = { groupKey, entries: [], queued: new Set(), attempted: new Set(), ref: ref || '', running: 0, failed: false };
    _fillGroups.set(groupKey, g);
  }
  if (ref && !g.ref) g.ref = ref;
  const added = enqueueTargets(g, targets, false);
  // 有新目标要补，说明之前的「整组已完成」标记失效，清掉避免误判
  if (added > 0) { try { streamCache.clearGroupComplete(groupKey); } catch (_) {} }
  const idx = _fillOrder.indexOf(groupKey);
  if (idx >= 0) _fillOrder.splice(idx, 1);
  _fillOrder.unshift(groupKey);
  while (_fillOrder.length > MAX_FILL_PENDING_GROUPS) {
    const dropKey = _fillOrder.pop();
    if (dropKey === groupKey) break;
    const dg = _fillGroups.get(dropKey);
    if (dg) {
      dg.entries.length = 0;
      dg.queued.clear();
    }
    _fillGroups.delete(dropKey);
  }
  if (!g.entries.length && g.running === 0) {
    _fillGroups.delete(groupKey);
    const i = _fillOrder.indexOf(groupKey);
    if (i >= 0) _fillOrder.splice(i, 1);
    return;
  }
  pumpFill();
}

/** 播放列表预取完成后，仅把前 2 个子目标（密钥/分片）加入同一组队列，避免整部下载 */
function enqueuePrefetchChildren(job, targets) {
  const g = _fillGroups.get(job.groupKey);
  if (!g || g !== job.state) return;
  const picked = [];
  for (const t of targets) {
    if (picked.length >= SHORT_PRELOAD_CHILD_TARGETS) break;
    if (!t || g.attempted.has(t)) continue;
    // 已被其他窗口/播放缓存过的不占预取名額
    if (streamCache.hasAnyCache(job.groupKey, t)) { g.attempted.add(t); continue; }
    picked.push(t);
  }
  if (!picked.length) return;
  enqueueTargets(g, picked, true);
}

function pumpFill() {
  while (_fillActive < FILL_CONCURRENCY) {
    let job = null;
    for (const key of _fillOrder) {
      const g = _fillGroups.get(key);
      if (!g || !g.entries.length) continue;
      const entry = g.entries.shift();
      g.queued.delete(entry.url);
      job = { groupKey: key, rawUrl: entry.url, child: entry.child, ref: g.ref, state: g };
      break;
    }
    if (!job) return;
    _fillActive++;
    job.state.running++;
    fillOneTarget(job)
      .then(ok => {
        if (!ok) { job.state.attempted.delete(job.rawUrl); job.state.failed = true; }
      })
      .catch(() => {
        job.state.attempted.delete(job.rawUrl);
        job.state.failed = true;
      })
      .finally(() => {
        _fillActive--;
        job.state.running--;
        if (!job.state.entries.length && job.state.running === 0 &&
            _fillGroups.get(job.groupKey) === job.state) {
          // 注意：预取只拉播放列表 + 起播前缀，不写 .done（整组完成标记仅代表全部分片已缓存）
          _fillGroups.delete(job.groupKey);
          const i = _fillOrder.indexOf(job.groupKey);
          if (i >= 0) _fillOrder.splice(i, 1);
        }
        pumpFill();
      });
  }
}

/** 单次上游请求：只拿到响应头/正文结果，不写入客户端响应；失败交给上层换路由。 */
function requestOnce(parsed, headers, route, headerTimeoutMs, totalLeftMs, maxBytes) {
  return new Promise(resolve => {
    const { target } = parsed;
    const proto = target.protocol === 'http:' ? http : https;
    let settled = false;
    let headerTimer = null;
    let preq = null;
    const settle = v => {
      if (settled) return;
      settled = true;
      if (headerTimer) clearTimeout(headerTimer);
      resolve(v);
    };
    try {
      preq = proto.request(
        target,
        Object.assign({ method: 'GET', headers }, netUtil.requestOptionsForRoute(target, route)),
        pres => {
          if (settled) {
            try { pres.destroy(); } catch (_) {}
            return;
          }
          if (headerTimer) clearTimeout(headerTimer);
          const code = Number(pres.statusCode || 0);
          if (code >= 300 && code < 400 && pres.headers && pres.headers.location) {
            pres.resume();
            let next = '';
            try { next = new URL(pres.headers.location, target).toString(); } catch (_) {}
            return settle({ kind: 'redirect', next });
          }
          if (code < 200 || code >= 300) {
            pres.resume();
            return settle({ kind: 'retry', status: code === 404 ? 404 : 502 });
          }
          const ct = String(pres.headers['content-type'] || '');
          const ctLower = ct.toLowerCase();
          const lenHeader = Number(pres.headers['content-length'] || 0);
          if (lenHeader > maxBytes) {
            try { pres.destroy(); } catch (_) {}
            return settle({ kind: 'fail', error: 'too_large' });
          }
          const looksMedia = /\.(ts|m4s|mp4|webm|mov|aac|m4a|key|m3u8)(\?|#|$)/i.test(target.pathname + target.search);
          if (looksMedia && (ctLower.startsWith('image/') || ctLower.startsWith('text/html'))) {
            pres.resume();
            return settle({ kind: 'retry', status: 502 });
          }
          const chunks = [];
          let total = 0;
          let over = false;
          pres.on('data', c => {
            if (over) return;
            total += c.length;
            if (total > maxBytes) {
              over = true;
              try { pres.destroy(); } catch (_) {}
              return;
            }
            chunks.push(c);
          });
          pres.on('end', () => {
            if (over) return settle({ kind: 'fail', error: 'too_large' });
            settle({ kind: 'ok', buffer: Buffer.concat(chunks), contentType: ct, status: code });
          });
          pres.on('error', e => settle({ kind: 'fail', error: String((e && e.message) || e) }));
          pres.on('aborted', () => settle({ kind: 'fail', error: 'aborted' }));
        }
      );
    } catch (e) {
      return settle({ kind: 'fail', error: String((e && e.message) || e) });
    }
    headerTimer = setTimeout(() => {
      if (settled) return;
      try { preq.destroy(new Error('header_timeout')); } catch (_) {}
      settle({ kind: 'retry', status: 502, error: 'header_timeout' });
    }, Math.max(1000, headerTimeoutMs));
    preq.setTimeout(Math.max(1000, totalLeftMs), () => {
      try { preq.destroy(new Error('timeout')); } catch (_) {}
      settle({ kind: 'fail', error: 'timeout' });
    });
    preq.on('error', e => settle({ kind: 'retry', status: 502, error: String((e && e.message) || e) }));
    preq.end();
  });
}

/** 供后台预取使用的完整拉取：自动处理重定向、同源凭据继承、直连/代理路由回退与超时。 */
async function fetchTargetBuffer(targetStr, opts = {}) {
  const ref = cleanReferer(opts.ref);
  const maxBytes = Math.max(1024, Number(opts.maxBytes) || FILL_MAX_TARGET_BYTES);
  const headerTimeoutMs = Number(opts.headerTimeoutMs) || FILL_HEADER_TIMEOUT_MS;
  const timeoutMs = Number(opts.timeoutMs) || FILL_TARGET_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  let currentUrl = targetStr;
  let redirects = 0;
  let ctx = { authHeader: '', ref, creds: null, tried: {}, forcedRoute: '' };
  while (redirects <= MAX_REDIRECTS && Date.now() < deadline) {
    const parsed = parseTarget(currentUrl);
    if (!parsed) return { ok: false, error: 'bad_url' };
    const { target, authHeader, creds: parsedCreds } = parsed;
    const creds = parsedCreds || ctx.creds || null;
    const auth = authHeader || ctx.authHeader || '';
    const headers = {
      'User-Agent': UA,
      Accept: '*/*',
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    };
    if (auth) headers.Authorization = auth;
    const refHeader = ctx.ref || ref;
    if (refHeader && /^https?:\/\//i.test(refHeader)) headers.Referer = refHeader;
    else headers.Referer = target.origin + '/';
    const route = ctx.forcedRoute || netUtil.preferredRoute(target);
    const left = Math.max(1000, deadline - Date.now());
    const res = await requestOnce(parsed, headers, route, headerTimeoutMs, left, maxBytes);
    if (res.kind === 'redirect') {
      if (!res.next || redirects >= MAX_REDIRECTS) return { ok: false, status: 502, error: 'redirect' };
      let nextCtx = { authHeader: auth, ref: refHeader, creds, tried: {}, forcedRoute: '' };
      try {
        const n = new URL(res.next);
        if (n.host !== target.host && n.hostname !== target.hostname) {
          nextCtx = { authHeader: '', ref: refHeader, creds: null, tried: {}, forcedRoute: '' };
        }
      } catch (_) {}
      ctx = nextCtx;
      currentUrl = res.next;
      redirects++;
      continue;
    }
    if (res.kind === 'ok') {
      netUtil.rememberRoute(target, route);
      return { ok: true, buffer: res.buffer, contentType: res.contentType, status: res.status };
    }
    if (res.kind === 'retry') {
      const alt = netUtil.alternateRoute(target, route);
      if (alt && !ctx.tried[alt]) {
        const tried = Object.assign({}, ctx.tried);
        tried[route] = true;
        ctx = Object.assign({}, ctx, { tried, forcedRoute: alt });
        continue;
      }
      return { ok: false, status: res.status || 502, error: res.error || 'retry' };
    }
    return { ok: false, error: res.error || 'fail' };
  }
  return { ok: false, error: 'timeout' };
}

/** 预取单个目标（播放列表或分片/密钥），返回是否已经缓存成功。 */
async function fillOneTarget(job) {
  const { groupKey, rawUrl, ref } = job;
  if (streamCache.hasAnyCache(groupKey, rawUrl)) return true;
  const lock = streamCache.tryAcquireLock(groupKey, rawUrl, 120000);
  if (!lock) return true; // 其他 worker 正在下载同一目标
  try {
    if (streamCache.hasAnyCache(groupKey, rawUrl)) return true;
    const parsed = parseTarget(rawUrl);
    if (!parsed) return false;
    const res = await fetchTargetBuffer(rawUrl, { ref, maxBytes: SHORT_PRELOAD_MAX_TARGET_BYTES });
    if (!res || !res.ok || !res.buffer || !res.buffer.length) return false;
    const ct = res.contentType || '';
    const head = res.buffer.subarray(0, Math.min(64, res.buffer.length)).toString('utf8');
    const isPlaylist = looksLikePlaylist(parsed.target, ct, rawUrl) || /^\s*#EXTM3U/i.test(head);
    if (isPlaylist) {
      let text = res.buffer.toString('utf8');
      if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
      if (!/^\s*#EXTM3U/i.test(text)) return false;
      let base = parsed.target.toString();
      if (parsed.creds && !parsed.target.username) {
        try {
          const b = new URL(base);
          b.username = parsed.creds.u;
          b.password = parsed.creds.p;
          base = b.toString();
        } catch (_) {}
      }
      const rewritten = rewritePlaylist(text, base, { cache: true, groupKey, ref: ref || '' });
      streamCache.writePlaylist(groupKey, rawUrl, rewritten);
      // 只把起播所需的前 2 个子目标加入队列，绝不递归预取整部视频
      enqueuePrefetchChildren(job, extractProxyTargets(rewritten));
      pumpFill();
      return true;
    }
    // 根地址直接返回视频文件（如 mp4 直链）时不预取整部，留给播放时按需缓存
    if (!job.child) return false;
    if (res.buffer.length > streamCache.MAX_SEGMENT_BYTES) return false;
    return !!streamCache.writeSegment(groupKey, rawUrl, res.buffer, ct || 'application/octet-stream');
  } catch (_) {
    return false;
  } finally {
    lock.release();
  }
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/** 已有其他请求/worker 在下载该目标时，短暂轮询等待缓存落盘 */
async function waitForCacheFile(groupKey, rawUrl, waitMs) {
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    await sleep(100);
    if (streamCache.hasSegmentCache(groupKey, rawUrl)) {
      const seg = streamCache.readSegment(groupKey, rawUrl);
      if (seg) return { segment: seg };
    }
    const pl = streamCache.readPlaylist(groupKey, rawUrl);
    if (pl != null) return { playlist: pl };
  }
  return null;
}

function sendCachedPlaylist(res, text) {
  res.statusCode = 200;
  res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.end(text);
}

function sendBufferWithRange(req, res, buffer, contentType) {
  const total = buffer.length;
  const rangeHeader = String((req.headers && (req.headers.range || req.headers.Range)) || '').trim();
  let start = 0;
  let end = total - 1;
  let status = 200;
  if (rangeHeader) {
    const m = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader);
    if (!m || (m[1] === '' && m[2] === '')) {
      res.statusCode = 416;
      res.setHeader('Content-Range', `bytes */${total}`);
      res.end();
      return;
    }
    if (m[1] === '') {
      const suffix = parseInt(m[2], 10);
      if (!Number.isFinite(suffix) || suffix <= 0) {
        res.statusCode = 416;
        res.setHeader('Content-Range', `bytes */${total}`);
        res.end();
        return;
      }
      start = Math.max(0, total - suffix);
      end = total - 1;
    } else {
      start = parseInt(m[1], 10);
      end = m[2] === '' ? total - 1 : parseInt(m[2], 10);
      if (!Number.isFinite(start)) start = 0;
      if (!Number.isFinite(end) || end >= total) end = total - 1;
    }
    if (start < 0 || start >= total || start > end) {
      res.statusCode = 416;
      res.setHeader('Content-Range', `bytes */${total}`);
      res.end();
      return;
    }
    status = 206;
  }
  res.statusCode = status;
  res.setHeader('Content-Type', contentType || 'application/octet-stream');
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.setHeader('Content-Length', String(end - start + 1));
  if (status === 206) res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
  res.end(buffer.subarray(start, end + 1));
}

/** 规范化 Referer：剥离内嵌凭据；若地址本身是媒体文件则只保留站点 origin（避免把带凭据的媒体地址当来源页） */
function cleanReferer(raw) {
  const s = String(raw || '').trim();
  if (!s || !/^https?:\/\//i.test(s)) return '';
  try {
    const u = new URL(s);
    u.username = '';
    u.password = '';
    if (/\.(m3u8|mp4|m4v|webm|mov|mkv|flv|ts)(\?|$)/i.test(u.pathname)) {
      return u.origin + '/';
    }
    return u.toString();
  } catch (_) {
    return '';
  }
}

async function handleStreamProxy(req, res) {
  const raw = String((req.query && req.query.url) || '').trim();
  if (!/^https?:\/\//i.test(raw)) {
    res.statusCode = 400;
    return res.end('bad url');
  }
  const refParam = cleanReferer(req.query && req.query.ref);
  // 外链流缓存：客户端播放项带 cache=1；播放列表重写后分片/子列表带 g=<groupKey> 归到同一视频
  // zone 决定落 short（短视频）还是 video（普通外链视频）分区，便于分区清理
  const cacheFlag = String((req.query && req.query.cache) || '').trim();
  const groupParam = String((req.query && req.query.g) || '').trim();
  const zoneParam = String((req.query && req.query.zone) || '').trim();
  const cacheEnabled = cacheFlag === '1' || cacheFlag === 'true' || streamCache.validGroupKey(groupParam);
  const groupKey = cacheEnabled
    ? (streamCache.validGroupKey(groupParam) ? groupParam : streamCache.groupKeyFor(raw, zoneParam || 'video'))
    : '';
  const parsedEarly = parseTarget(raw);
  const playlistGuess = !!parsedEarly && looksLikePlaylist(parsedEarly.target, '', raw);
  let settled = false;
  let activeReq = null;
  let activeRes = null;
  let heldSegmentLock = null;
  const releaseSegmentLock = () => {
    const lock = heldSegmentLock;
    heldSegmentLock = null;
    if (lock) {
      try { lock.release(); } catch (_) {}
    }
  };
  const cleanup = () => {
    releaseSegmentLock();
    try { if (activeRes) activeRes.destroy(); } catch (_) {}
    try { if (activeReq) activeReq.destroy(); } catch (_) {}
  };
  const finish = () => {
    if (settled) return;
    settled = true;
  };
  const fail = code => {
    if (settled) return;
    settled = true;
    releaseSegmentLock();
    try {
      if (!res.headersSent && !res.writableEnded && !res.destroyed) res.statusCode = code;
      if (!res.writableEnded && !res.destroyed) res.end();
    } catch (_) {}
  };
  res.on('close', () => {
    settled = true;
    cleanup();
  });
  req.on('aborted', () => {
    settled = true;
    cleanup();
  });

  // 命中缓存直接返回（播放列表 / 分片 / 直链视频），未命中再走上游代理
  if (cacheEnabled && groupKey) {
    if (playlistGuess) {
      const cachedPlaylist = streamCache.readPlaylist(groupKey, raw);
      if (cachedPlaylist != null) {
        settled = true;
        try { sendCachedPlaylist(res, cachedPlaylist); } catch (_) {}
        return;
      }
    } else {
      const cachedSeg = streamCache.readSegment(groupKey, raw);
      if (cachedSeg) {
        settled = true;
        try { sendBufferWithRange(req, res, cachedSeg.buffer, cachedSeg.contentType); } catch (_) {}
        return;
      }
      const cachedPlaylist = streamCache.readPlaylist(groupKey, raw);
      if (cachedPlaylist != null) {
        settled = true;
        try { sendCachedPlaylist(res, cachedPlaylist); } catch (_) {}
        return;
      }
    }
  }

  // 未命中缓存：用磁盘锁确保同一分片/直链同一时刻只下载一份。
  // 抢不到锁说明预取或另一个播放请求正在下载，短暂等待它写盘后直接命中；
  // 等待超时再自己直拉（避免播放器长时间卡住）。直链视频的 200/206 完整响应由下方流式写盘。
  if (cacheEnabled && groupKey && !playlistGuess) {
    const lock = streamCache.tryAcquireLock(groupKey, raw, 120000);
    if (lock) {
      heldSegmentLock = lock;
    } else {
      let waited = null;
      try {
        waited = await waitForCacheFile(groupKey, raw, 6000);
      } catch (_) {}
      if (waited && !settled) {
        settled = true;
        try {
          if (waited.segment) {
            sendBufferWithRange(req, res, waited.segment.buffer, waited.segment.contentType);
          } else if (waited.playlist != null) {
            sendCachedPlaylist(res, waited.playlist);
          }
        } catch (_) {}
        return;
      }
      if (settled) return;
    }
  }

  const doGet = (targetStr, redirects, ctx, forcedRoute) => {
    const parsed = parseTarget(targetStr);
    if (!parsed) return fail(400);
    const { target, authHeader, creds: parsedCreds } = parsed;
    const creds = parsedCreds || (ctx && ctx.creds) || null;
    const headers = {
      'User-Agent': UA,
      Accept: '*/*',
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    };
    const auth = authHeader || (ctx && ctx.authHeader) || '';
    if (auth) headers.Authorization = auth;
    // 代理第一次请求用外部传入的 ref；重定向后沿用原 ref 或退回 origin
    const ref = ctx && ctx.ref ? ctx.ref : refParam;
    if (ref && /^https?:\/\//i.test(ref)) headers.Referer = ref;
    else headers.Referer = target.origin + '/';
    const range = req.headers && (req.headers.range || req.headers.Range);
    if (range) headers.Range = range;

    // 出网路由：优先直连；有些站点封代理出口 IP（返回 403 或占位图/HTML），失败自动切系统代理重试
    const route = forcedRoute || netUtil.preferredRoute(target);
    const tried = Object.assign({}, (ctx && ctx.tried) || {});
    let retried = false;
    const retryOther = code => {
      if (settled || retried) return;
      retried = true;
      const alt = netUtil.alternateRoute(target, route);
      if (alt && !tried[route]) {
        tried[route] = true;
        return doGet(targetStr, redirects, Object.assign({}, ctx, { tried }), alt);
      }
      return fail(code);
    };

    const proto = target.protocol === 'http:' ? http : https;
    let headerTimer = null;
    let responded = false;
    const preq = proto.request(
      target,
      Object.assign({ method: 'GET', headers }, netUtil.requestOptionsForRoute(target, route)),
      pres => {
      responded = true;
      if (headerTimer) clearTimeout(headerTimer);
      activeRes = pres;
      // 客户端已断开 / 已响应过（播放器切集、拖动会中断请求）→ 直接丢弃本次上游响应
      if (settled || res.headersSent || res.writableEnded || res.destroyed) {
        try { pres.destroy(); } catch (_) {}
        return;
      }
      const code = Number(pres.statusCode || 0);
      if (code >= 300 && code < 400 && pres.headers && pres.headers.location) {
        pres.resume();
        if (redirects >= MAX_REDIRECTS) return fail(502);
        let next;
        try {
          next = new URL(pres.headers.location, target).toString();
        } catch (_) {
          return fail(502);
        }
        // 同源重定向沿用原凭据
        let nextCtx = { authHeader: auth, ref, creds, tried: {} };
        try {
          const n = new URL(next);
          if (n.host !== target.host && n.hostname !== target.hostname) {
            nextCtx = { authHeader: '', ref, creds: null, tried: {} };
          }
        } catch (_) {}
        return doGet(next, redirects + 1, nextCtx);
      }
      if (code < 200 || code >= 300) {
        pres.resume();
        return retryOther(code === 404 ? 404 : 502);
      }
      const ct = String(pres.headers['content-type'] || '');
      if (looksLikePlaylist(target, ct, targetStr)) {
        const chunks = [];
        let total = 0;
        pres.on('data', c => {
          total += c.length;
          if (total <= MAX_PLAYLIST_BYTES) chunks.push(c);
        });
        pres.on('end', () => {
          if (settled) return;
          let text = Buffer.concat(chunks).toString('utf8');
          if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
          if (!/^\s*#EXTM3U/i.test(text)) {
            // 不是真正的播放列表（常见：被封 IP 返回一张“IP 禁止”占位图/HTML），换路由重试
            return retryOther(502);
          }
          netUtil.rememberRoute(target, route);
          // 相对分片地址按带凭据的地址解析，保证子请求仍能继承原 Basic Auth
          let base = target.toString();
          if (creds && !target.username) {
            try {
              const b = new URL(base);
              b.username = creds.u;
              b.password = creds.p;
              base = b.toString();
            } catch (_) {}
          }
          const rewriteOpts = cacheEnabled && groupKey ? { cache: true, groupKey, ref } : {};
          const rewritten = rewritePlaylist(text, base, rewriteOpts);
          if (cacheEnabled && groupKey) {
            streamCache.writePlaylist(groupKey, raw, rewritten);
          }
          // 播放列表响应不需要继续占用分片下载锁，避免锁文件堆积
          releaseSegmentLock();
          settled = true;
          try {
            sendCachedPlaylist(res, rewritten);
          } catch (_) {
            try { res.end(); } catch (__) {}
          }
        });
        pres.on('error', () => retryOther(502));
        return;
      }
      // 分片 / mp4：原样透传（保留 206 与 Content-Range，支持拖动）
      // 媒体地址却返回图片/HTML，说明是风控占位响应，换路由重试
      const ctLower = ct.toLowerCase();
      const looksMedia = /\.(ts|m4s|mp4|webm|mov|aac|m4a|key|m3u8)(\?|#|$)/i.test(target.pathname + target.search);
      if (looksMedia && (ctLower.startsWith('image/') || ctLower.startsWith('text/html'))) {
        pres.resume();
        return retryOther(502);
      }
      settled = true;
      netUtil.rememberRoute(target, route);
      try {
        res.statusCode = code === 206 ? 206 : 200;
        res.setHeader('Content-Type', ct || 'application/octet-stream');
        if (pres.headers['content-length']) res.setHeader('Content-Length', pres.headers['content-length']);
        if (pres.headers['content-range']) res.setHeader('Content-Range', pres.headers['content-range']);
        res.setHeader('Accept-Ranges', 'bytes');
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Cache-Control', 'public, max-age=3600');
      } catch (_) {
        try { pres.destroy(); } catch (__) {}
        try { res.end(); } catch (__) {}
        return;
      }
      // 首次播放同时写盘缓存：支持完整 200 响应，以及播放器发 `Range: bytes=0-`
      // 时返回的「整文件 206」（Content-Range: bytes 0-(total-1)/total）直链视频。
      if (cacheEnabled && groupKey && !streamCache.hasSegmentCache(groupKey, raw)) {
        const ctForCache = ct || 'application/octet-stream';
        let cacheEligible = false;
        let expectedTotal = 0;
        if (code === 200 && !pres.headers['content-range']) {
          cacheEligible = true;
        } else if (code === 206 && pres.headers['content-range']) {
          const m = /^bytes\s+(\d+)-(\d+)\/(\d+)$/i.exec(String(pres.headers['content-range']).trim());
          if (m) {
            const rs = Number(m[1]);
            const re = Number(m[2]);
            const rt = Number(m[3]);
            if (rs === 0 && re === rt - 1 && rt > 0 && rt <= streamCache.MAX_SEGMENT_BYTES) {
              cacheEligible = true;
              expectedTotal = rt;
            }
          }
        }
        const lenHeader = Number(pres.headers['content-length'] || 0);
        if (cacheEligible && (!lenHeader || lenHeader <= streamCache.MAX_SEGMENT_BYTES) &&
            (!expectedTotal || expectedTotal <= streamCache.MAX_SEGMENT_BYTES)) {
          let cacheChunks = [];
          let cacheBytes = 0;
          pres.on('data', chunk => {
            if (!cacheChunks) return;
            cacheBytes += chunk.length;
            if (cacheBytes > streamCache.MAX_SEGMENT_BYTES ||
                (expectedTotal && cacheBytes > expectedTotal)) {
              cacheChunks = null;
              return;
            }
            cacheChunks.push(chunk);
          });
          pres.on('end', () => {
            try {
              if (cacheChunks && cacheChunks.length) {
                const buf = Buffer.concat(cacheChunks);
                cacheChunks = null;
                if (!expectedTotal || buf.length === expectedTotal) {
                  streamCache.writeSegment(groupKey, raw, buf, ctForCache);
                }
              }
            } catch (_) {}
            releaseSegmentLock();
          });
        } else {
          releaseSegmentLock();
        }
      } else {
        releaseSegmentLock();
      }
      pres.on('error', () => {
        releaseSegmentLock();
        try { res.end(); } catch (_) {}
      });
      pres.pipe(res);
    });
    activeReq = preq;
    preq.setTimeout(45000, () => {
      try { preq.destroy(new Error('timeout')); } catch (_) {}
    });
    // 有些 CDN 直连会一直无响应（不报错、也不给响应头）：给响应头单独设较短超时，
    // 超时后立刻换备用路由（系统代理）重试，避免播放器卡在广告后/分片加载上十几二十秒
    headerTimer = setTimeout(() => {
      if (!responded) {
        try { preq.destroy(new Error('header_timeout')); } catch (_) {}
      }
    }, 6000);
    preq.on('error', () => {
      if (headerTimer) clearTimeout(headerTimer);
      retryOther(502);
    });
    preq.end();
  };

  doGet(raw, 0, { authHeader: '', ref: refParam, tried: {} });
}

/** 预取单个短视频（按位置窗口由客户端触发）：仅 short 分区，已整组缓存完成则跳过 */
function preloadShortUrl(rawUrl, ref) {
  if (!/^https?:\/\//i.test(rawUrl)) return false;
  const groupKey = streamCache.groupKeyFor(rawUrl, 'short');
  if (!streamCache.validGroupKey(groupKey)) return false;
  if (streamCache.isGroupComplete(groupKey)) return false;
  const refClean = cleanReferer(ref);
  const cachedPlaylist = streamCache.readPlaylist(groupKey, rawUrl);
  if (cachedPlaylist != null) {
    // 只检查起播前缀（前 2 个密钥/分片）是否就绪，不要求整部视频全部缓存
    const prefix = extractProxyTargets(cachedPlaylist).slice(0, SHORT_PRELOAD_CHILD_TARGETS);
    const missing = [];
    for (const u of prefix) {
      if (streamCache.hasAnyCache(groupKey, u)) continue;
      const mark = `${groupKey}|${u}`;
      if (_prefixTried.has(mark)) continue;
      _prefixTried.add(mark);
      missing.push(u);
    }
    if (!missing.length) return false;
    triggerFill(groupKey, missing, refClean);
    return true;
  }
  if (streamCache.hasAnyCache(groupKey, rawUrl)) return false;
  // 直链视频（mp4/webm 等）不预取整部，避免一个链接就把整段文件后台拉下来
  if (isDirectMediaUrl(rawUrl)) return false;
  triggerFill(groupKey, [rawUrl], refClean);
  return true;
}

/** 批量预取短视频：单次最多 10 条（客户端按播放位置每次传当前窗口 10 个） */
function preloadShortBatch(items) {
  const out = { queued: 0, skipped: 0 };
  const list = Array.isArray(items) ? items : [];
  try { streamCache.sweepStaleLocks(); } catch (_) {}
  const seen = new Set();
  let handled = 0;
  for (const it of list) {
    if (handled >= 10) break;
    const url = String((it && it.url) || '').trim();
    if (!/^https?:\/\//i.test(url) || seen.has(url)) continue;
    seen.add(url);
    handled++;
    const ref = typeof it.ref === 'string' ? it.ref : '';
    if (preloadShortUrl(url, ref)) out.queued += 1;
    else out.skipped += 1;
  }
  return out;
}

/** 清理缓存后重置进程内预取状态，避免旧分组/失败前缀标记残留 */
function resetPrefetchState() {
  _prefixTried.clear();
  for (const g of _fillGroups.values()) {
    g.entries.length = 0;
    g.queued.clear();
  }
  _fillGroups.clear();
  _fillOrder.length = 0;
}

module.exports = {
  handleStreamProxy,
  rewritePlaylist,
  parseTarget,
  extractProxyTargets,
  preloadShortUrl,
  preloadShortBatch,
  resetPrefetchState,
};
