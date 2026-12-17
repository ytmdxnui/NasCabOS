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
const { URL } = require('url');
const netUtil = require('./externalNetUtil');

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const MAX_REDIRECTS = 4;
const MAX_PLAYLIST_BYTES = 5 * 1024 * 1024;
const PROXY_PATH = '/api/video/external_media/stream_proxy';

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
function rewritePlaylist(text, baseUrl) {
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
            return `URI="${buildProxyUrl(abs)}"`;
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
        return needsTsHint ? `${buildProxyUrl(abs)}&seg=.ts` : buildProxyUrl(abs);
      } catch (_) {
        return line;
      }
    })
    .join('\n');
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

function handleStreamProxy(req, res) {
  const raw = String((req.query && req.query.url) || '').trim();
  if (!/^https?:\/\//i.test(raw)) {
    res.statusCode = 400;
    return res.end('bad url');
  }
  const refParam = String((req.query && req.query.ref) || '').trim();
  let settled = false;
  let activeReq = null;
  let activeRes = null;
  const cleanup = () => {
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
          const rewritten = rewritePlaylist(text, base);
          settled = true;
          try {
            res.statusCode = 200;
            res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
            res.setHeader('Cache-Control', 'no-cache');
            res.setHeader('Access-Control-Allow-Origin', '*');
            res.end(rewritten);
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
      pres.on('error', () => {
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

module.exports = { handleStreamProxy, rewritePlaylist, parseTarget };
