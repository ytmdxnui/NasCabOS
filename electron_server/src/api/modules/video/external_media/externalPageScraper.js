'use strict';

/**
 * 外链网页解析器：抓取 HTML 页面，解析标题 / 封面 / 图片链接。
 * 仅做公开静态页面解析（不执行 JS、不做签名/反爬绕过），用于"添加网页链接 → 展示封面+标题 → 点开看里面图片"。
 */

const http = require('http');
const https = require('https');
const zlib = require('zlib');
const iconv = require('iconv-lite');
const { URL } = require('url');
const renderer = require('./externalPageRenderer');
const netUtil = require('./externalNetUtil');
const { isChallengeHtml: isChallengePageHtml } = require('./externalPageRenderCore');
// 声明式站点规则引擎：命中规则走配置解析，未命中则继续走下面的通用嗅探
const siteRules = require('./externalSiteRules');
try {
  siteRules.setRules(require('./externalSiteRules.config.js'));
} catch (e) {
  // 规则配置损坏不应导致解析器整体不可用
}

const MAX_BYTES = 3 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const TIMEOUT_MS = 15000;
const MAX_IMAGES = 500;
const MAX_URL_LEN = 4000;
// 用完整的桌面浏览器标识（UA + 客户端提示 + Fetch Metadata），很多站点/CDN 会对精简 UA 直接返回校验页
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const BROWSER_HEADERS = {
  'User-Agent': UA,
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
  'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
  'Accept-Encoding': 'gzip, deflate, br',
  'sec-ch-ua': '"Chromium";v="131", "Not_A Brand";v="24"',
  'sec-ch-ua-mobile': '?0',
  'sec-ch-ua-platform': '"Windows"',
  'Sec-Fetch-Dest': 'document',
  'Sec-Fetch-Mode': 'navigate',
  'Sec-Fetch-Site': 'none',
  'Upgrade-Insecure-Requests': '1',
};

/** 从 URL 中解析 Basic Auth 凭据（很多外链把账号密码内嵌在链接里）；没有则返回 null。 */
function extractUrlAuth(url) {
  try {
    const u = new URL(String(url || '').trim());
    if (!u.username && !u.password) return null;
    return {
      user: decodeURIComponent(u.username || ''),
      pass: decodeURIComponent(u.password || ''),
    };
  } catch (_) {
    return null;
  }
}

/**
 * 抓取原始字节（支持重定向 / gzip / 大小上限）。
 * 出网路由：失败/被拦截时自动在「直连 ↔ 系统代理」间回退，并记住该主机可用路由
 * （短视频播放 CDN 会封代理出口 IP，图片站又可能必须走代理）。
 */
function fetchRaw(url, opts = {}) {
  const timeoutMs = opts.timeoutMs || TIMEOUT_MS;
  const maxBytes = opts.maxBytes || MAX_BYTES;
  const method = String(opts.method || 'GET').toUpperCase();
  // 规则引擎 http 抽取器可能以 POST 调站点 JSON 接口（如播放地址接口）；
  // 默认 GET 且不传 body 时与原有行为完全一致。
  const reqBody =
    method !== 'GET' && method !== 'HEAD' && opts.body != null && opts.body !== ''
      ? Buffer.isBuffer(opts.body)
        ? opts.body
        : Buffer.from(String(opts.body), 'utf8')
      : null;
  let target;
  try {
    target = new URL(String(url || '').trim());
  } catch (_) {
    return Promise.resolve(null);
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') return Promise.resolve(null);
  // Basic Auth：支持 URL 内嵌 user:pass@ 或 opts.auth {user,pass}；请求时剥离 URL 凭据改用 Authorization 头
  let authUser = '';
  let authPass = '';
  if (target.username || target.password) {
    authUser = decodeURIComponent(target.username || '');
    authPass = decodeURIComponent(target.password || '');
    target.username = '';
    target.password = '';
  } else if (opts.auth && (opts.auth.user || opts.auth.pass)) {
    authUser = String(opts.auth.user || '');
    authPass = String(opts.auth.pass || '');
  }
  const authHeader =
    authUser || authPass
      ? 'Basic ' + Buffer.from(authUser + ':' + authPass, 'utf8').toString('base64')
      : '';
  const authObj = authUser || authPass ? { user: authUser, pass: authPass } : null;

  return new Promise(resolve => {
    let settled = false;
    let redirects = 0;
    const finish = v => {
      if (settled) return;
      settled = true;
      resolve(v);
    };

    const requestOnce = (u, route, cb) => {
      const proto = u.protocol === 'http:' ? http : https;
      let req;
      try {
        req = proto.request(
          u,
          Object.assign(
            {
              method,
              // 规则可通过 opts.headers 注入自定义请求头（如 Referer / Cookie / X-Requested-With）；
              // 不传时行为与原来完全一致。
              headers: Object.assign(
                {},
                BROWSER_HEADERS,
                reqBody ? { 'Content-Length': reqBody.length } : {},
                opts.headers && typeof opts.headers === 'object' ? opts.headers : {},
                authHeader ? { Authorization: authHeader } : {}
              )
            },
            netUtil.requestOptionsForRoute(u, route)
          ),
          res => {
            const code = Number(res.statusCode || 0);
            const headers = res.headers || {};
            const loc = headers.location;
            if (code >= 300 && code < 400 && loc) {
              res.resume();
              let next;
              try {
                next = new URL(loc, u);
              } catch (_) {
                return cb({ redirect: null });
              }
              return cb({ redirect: next.toString() });
            }
            if (code < 200 || code >= 300) {
              res.resume();
              return cb({
                retryable: true,
                result: {
                  statusCode: code,
                  headers,
                  finalUrl: u.toString(),
                  body: null,
                  error: 'http_' + code,
                  auth: authObj,
                },
              });
            }
            const chunks = [];
            let size = 0;
            let aborted = false;
            res.on('data', chunk => {
              if (aborted) return;
              size += chunk.length;
              if (size > maxBytes) {
                aborted = true;
                try { req.destroy(); } catch (_) {}
                return cb({
                  result: {
                    statusCode: code, headers, finalUrl: u.toString(), body: null, truncated: true,
                    auth: authObj,
                  },
                });
              }
              chunks.push(chunk);
            });
            res.on('end', () => {
              if (aborted) return;
              const body = Buffer.concat(chunks);
              // 被反爬盾/风控拦截的 HTML 当作失败，尝试另一条路由
              const ct = String(headers['content-type'] || '').toLowerCase();
              if ((!ct || ct.includes('html')) && body.length < 200000) {
                try {
                  if (isChallengePageHtml(body.toString('utf8'))) {
                    return cb({
                      retryable: true,
                      result: { statusCode: code, headers, finalUrl: u.toString(), body: null, error: 'bot_challenge', auth: authObj },
                    });
                  }
                } catch (_) {}
              }
              cb({
                result: {
                  statusCode: code, headers, finalUrl: u.toString(), body, truncated: false,
                  auth: authObj,
                },
              });
            });
            res.on('error', () => cb({ retryable: true, result: null }));
          }
        );
      } catch (_) {
        return cb({ retryable: true, result: null });
      }
      req.setTimeout(timeoutMs, () => {
        try { req.destroy(new Error('timeout')); } catch (_) {}
      });
      req.on('error', () => cb({ retryable: true, result: null }));
      req.end(reqBody || undefined);
    };

    const run = u => {
      // 每次（含重定向后）按该主机首选路由开始，失败再切换另一条路由
      const first = netUtil.preferredRoute(u);
      const order = [first];
      const alt = netUtil.alternateRoute(u, first);
      if (alt) order.push(alt);
      let idx = 0;
      let lastErrResult = null;
      const next = () => {
        if (idx >= order.length) return finish(lastErrResult);
        const route = order[idx++];
        requestOnce(u, route, out => {
          if (out && out.redirect !== undefined) {
            if (!out.redirect || redirects++ >= MAX_REDIRECTS) return finish(null);
            return run(out.redirect);
          }
          if (out && out.result && !out.retryable) {
            netUtil.rememberRoute(u, route);
            return finish(out.result);
          }
          if (out && out.result) lastErrResult = out.result;
          return next();
        });
      };
      next();
    };
    run(target.toString());
  });
}

/** 解码 HTML 字节（自动识别 Content-Type / meta 里的字符集，支持 GBK 等） */
function decodeHtmlBuffer(buf, contentType) {
  if (!buf || !Buffer.isBuffer(buf) || buf.length === 0) return '';
  let charset = '';
  const ct = String(contentType || '');
  const m1 = ct.match(/charset\s*=\s*["']?([\w-]+)/i);
  if (m1) charset = m1[1].toLowerCase();
  if (!charset || charset === 'utf-8' || charset === 'utf8') {
    const head = buf.slice(0, 4096).toString('latin1');
    const m2 = head.match(/<meta[^>]+charset\s*=\s*["']?\s*([\w-]+)/i);
    if (m2) charset = m2[1].toLowerCase();
  }
  try {
    if (charset && charset !== 'utf-8' && charset !== 'utf8' && iconv.encodingExists(charset)) {
      return iconv.decode(buf, charset);
    }
  } catch (_) {}
  return buf.toString('utf8');
}

function decodeBody(res) {
  if (!res || !res.body) return '';
  const headers = res.headers || {};
  const encoding = String(headers['content-encoding'] || '').toLowerCase();
  let buf = res.body;
  try {
    if (encoding.includes('gzip')) buf = zlib.gunzipSync(buf);
    else if (encoding.includes('br')) buf = zlib.brotliDecompressSync(buf);
    else if (encoding.includes('deflate')) {
      try { buf = zlib.inflateSync(buf); } catch (_) { buf = zlib.inflateRawSync(buf); }
    }
  } catch (_) {
    buf = res.body;
  }
  return decodeHtmlBuffer(buf, headers['content-type']);
}

const NAMED_ENTITIES = {
  raquo: '\u00bb', laquo: '\u00ab', rsquo: '\u2019', lsquo: '\u2018',
  rdquo: '\u201d', ldquo: '\u201c', hellip: '\u2026', mdash: '\u2014',
  ndash: '\u2013', middot: '\u00b7', bull: '\u2022', times: '\u00d7',
  copy: '\u00a9', reg: '\u00ae', trade: '\u2122', deg: '\u00b0',
  plusmn: '\u00b1', sup2: '\u00b2', sup3: '\u00b3', frac12: '\u00bd',
  frac14: '\u00bc', frac34: '\u00be', pound: '\u00a3', euro: '\u20ac',
  yen: '\u00a5', cent: '\u00a2', sect: '\u00a7', para: '\u00b6',
  dagger: '\u2020', permil: '\u2030', larr: '\u2190', rarr: '\u2192',
  uarr: '\u2191', darr: '\u2193', harr: '\u2194', ensp: '\u2002',
  emsp: '\u2003', thinsp: '\u2009', shy: '\u00ad',
};

function decodeEntities(s) {
  return String(s || '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#0*39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => {
      try { return String.fromCodePoint(parseInt(h, 16)); } catch (_) { return ''; }
    })
    .replace(/&#(\d+);/g, (_, d) => {
      try { return String.fromCodePoint(parseInt(d, 10)); } catch (_) { return ''; }
    })
    // 常见命名实体（&raquo; 等）——部分站点响应里箭头符号以实体形式输出
    .replace(/&([a-zA-Z][a-zA-Z0-9]{1,7});/g, (m, name) => {
      const v = NAMED_ENTITIES[name.toLowerCase()];
      return v !== undefined ? v : m;
    });
}

function cleanText(s) {
  return decodeEntities(String(s || '').replace(/<[^>]*>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

/** 解析标签属性（去掉标签名后匹配 key="v" / key='v' / key=v / 布尔 key）。 */
function parseAttrs(tag) {
  const attrs = {};
  const body = String(tag || '').replace(/^<\s*[a-zA-Z0-9:-]+/, '').replace(/\/?>$/, '');
  const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let m;
  while ((m = re.exec(body))) {
    const key = m[1].toLowerCase();
    if (key in attrs) continue;
    attrs[key] = m[2] !== undefined ? m[2] : m[3] !== undefined ? m[3] : m[4] !== undefined ? m[4] : '';
  }
  return attrs;
}

const JUNK_RE = /(^|[/_.-])(sprite|favicon|logo|icon|avatar|loading|lazyload|placeholder|blank|spacer|pixel|1x1|transparent|emoji|btn_|button_|timg|dummy|nopic|noimage|no-image|no_image)([/_.-]|$)/i;
const IMG_EXT_RE = /\.(jpe?g|png|gif|webp|bmp|avif|heic)(\?|#|$)/i;
// 懒加载占位图（如 timg.gif / 1x1.gif 等）不是真实图片地址
const PLACEHOLDER_RE = /(^|[/_.-])(timg|lazyload|lazy_load|loader|loading|placeholder|placehold|spacer|blank|pixel|1x1|transparent|grey|gray|dummy|nopic|noimage|no-image|no_image|default[_-]?(cover|img|image))([/_.-]|\d|$)/i;
// 图片真实地址的常见属性：懒加载 data-* 优先于 src（src 常常只是小占位图）
const IMG_URL_ATTRS = [
  'data-original-src',
  'data-original',
  'data-src',
  'data-lazy-src',
  'data-lazy',
  'data-actualsrc',
  'data-echo',
  'data-original-url',
  'data-url',
  'data-img',
  'data-image',
  'data-large',
  'data-src-large',
  'data-original-image',
  'data-origin',
  'src',
];

function normalizeImageUrl(raw, base) {
  let s = decodeEntities(String(raw == null ? '' : raw).trim());
  if (!s) return '';
  if (/^(data|javascript|blob|about):/i.test(s)) return '';
  if (s.startsWith('//')) s = 'https:' + s;
  let u;
  try {
    u = new URL(s, base);
  } catch (_) {
    return '';
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
  const p = u.pathname.toLowerCase();
  if (p.endsWith('.svg')) return '';
  let decoded = p;
  try {
    decoded = decodeURIComponent(p);
  } catch (_) {}
  if (PLACEHOLDER_RE.test(decoded)) return '';
  const full = u.toString();
  if (full.length > MAX_URL_LEN) return '';
  return full;
}

/** 从 img 属性里取真实图片地址：data-* 懒加载属性 > srcset 大图 > src。 */
function pickImageAttrs(attrs) {
  for (const key of IMG_URL_ATTRS) {
    if (key === 'src') continue;
    const v = String(attrs[key] || '').trim();
    if (v && !/^data:/i.test(v)) return v;
  }
  for (const key of ['data-srcset', 'data-lazy-srcset', 'srcset']) {
    if (attrs[key]) {
      const big = pickFromSrcset(attrs[key]);
      if (big && !/^data:/i.test(big)) return big;
    }
  }
  const s = String(attrs.src || '').trim();
  if (s && !/^data:/i.test(s)) return s;
  return '';
}

/** 在一段 HTML 里找第一张真实图片（跳过占位图/图标），用于列表条目取封面。 */
function pickImageFromHtml(html, baseUrl) {
  const tags = String(html || '').match(/<img\b[^>]*>/gi) || [];
  let altFallback = '';
  for (const tag of tags) {
    const a = parseAttrs(tag);
    const alt = cleanText(a.alt || a.title || '');
    if (!altFallback && alt) altFallback = alt;
    const raw = pickImageAttrs(a);
    if (!raw) continue;
    const cover = normalizeImageUrl(raw, baseUrl);
    if (!cover) continue;
    try {
      const pathname = decodeURIComponent(new URL(cover).pathname);
      if (JUNK_RE.test(pathname)) continue;
    } catch (_) {}
    return { cover, alt: alt || '' };
  }
  return { cover: '', alt: altFallback };
}

function pickFromSrcset(srcset) {
  const parts = String(srcset || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
  if (!parts.length) return '';
  let best = '';
  let bestScore = -1;
  for (const part of parts) {
    const seg = part.split(/\s+/);
    const url = seg[0] || '';
    const desc = seg[1] || '';
    let score = 1;
    const m = desc.match(/^(\d+(?:\.\d+)?)(w|x)$/i);
    if (m) score = parseFloat(m[1]) * (m[2].toLowerCase() === 'x' ? 1000 : 1);
    if (score >= bestScore) {
      bestScore = score;
      best = url;
    }
  }
  return best;
}

/**
 * 解析 HTML：返回 { title, cover, images }。
 */
function parseHtml(html, baseUrl) {
  const src = String(html || '');
  let title = '';
  let cover = '';
  const rawCandidates = []; // { url, fromImg, junkHint }

  // meta / link
  const metaRe = /<meta\b[^>]*>/gi;
  let m;
  while ((m = metaRe.exec(src))) {
    const attrs = parseAttrs(m[0]);
    const key = String(attrs.property || attrs.name || attrs.itemprop || '').toLowerCase();
    const content = attrs.content || '';
    if (!content) continue;
    if (key === 'og:title' || key === 'twitter:title') {
      if (!title) title = cleanText(content);
    } else if (
      key === 'og:image' ||
      key === 'og:image:url' ||
      key === 'og:image:secure_url' ||
      key === 'twitter:image' ||
      key === 'twitter:image:src'
    ) {
      if (!cover) cover = content.trim();
    }
  }
  const linkRe = /<link\b[^>]*>/gi;
  while ((m = linkRe.exec(src))) {
    const attrs = parseAttrs(m[0]);
    const rel = String(attrs.rel || '').toLowerCase();
    if (rel.includes('image_src') && attrs.href && !cover) cover = attrs.href.trim();
  }
  if (!title) {
    const tm = src.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    if (tm) title = cleanText(tm[1]);
  }
  if (!title) {
    const hm = src.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
    if (hm) title = cleanText(hm[1]);
  }
  if (title.length > 200) title = title.slice(0, 200);

  // —— 图片候选收集 ——
  // a[href] 直接指向图片文件（相册页常见：缩略图链到原图），记录位置，以便把被包裹的缩略图替换成大图
  const imgAnchors = [];
  const plainImageAnchors = [];
  const anchorImgRe = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  while ((m = anchorImgRe.exec(src))) {
    const attrs = parseAttrs('<a ' + m[1] + '>');
    const href = attrs.href || '';
    if (!href || /^(javascript:|mailto:|tel:)/i.test(href.trim()) || href.trim().startsWith('#')) continue;
    if (!IMG_EXT_RE.test(href)) continue;
    let abs = '';
    try {
      const u = new URL(href.startsWith('//') ? 'https:' + href : href, baseUrl);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') continue;
      abs = u.toString();
    } catch (_) {
      continue;
    }
    const inner = m[2] || '';
    if (/<img\b/i.test(inner)) imgAnchors.push({ start: m.index, end: anchorImgRe.lastIndex, url: abs });
    else plainImageAnchors.push(abs);
  }
  const bigForImgAt = (pos) => {
    for (const a of imgAnchors) {
      if (pos >= a.start && pos <= a.end) return a.url;
    }
    return '';
  };
  const PREF_RE =
    /(tupian|gallery|photos?|article|detail|zoom|preview|album|content[-_]?img|main[-_]?img|item[-_]?imag|item[-_]?img|entry[-_]?content|post[-_]?content|content[-_]?image)/i;
  const imgRe = /<img\b[^>]*>/gi;
  while ((m = imgRe.exec(src))) {
    const tag = m[0];
    const attrs = parseAttrs(tag);
    // 明确声明为小尺寸（图标/像素）的跳过
    const wAttr = parseInt(String(attrs.width || '').replace(/[^\d]/g, ''), 10);
    const hAttr = parseInt(String(attrs.height || '').replace(/[^\d]/g, ''), 10);
    const tiny = wAttr > 0 && hAttr > 0 && wAttr <= 48 && hAttr <= 48;
    // 声明为小尺寸的图先记为缩略图，页面同时存在大图时会被过滤掉（常见于正文大图 + 推荐位小封面）
    const thumbHint = wAttr > 0 && hAttr > 0 && Math.max(wAttr, hAttr) <= 320;
    const anchorBig = bigForImgAt(m.index);
    let url = anchorBig || pickImageAttrs(attrs);
    if (!url) continue;
    const clsAndAlt = String(attrs.class || '') + ' ' + String(attrs.alt || '');
    const pref =
      !!anchorBig ||
      PREF_RE.test(clsAndAlt) ||
      /第\s*\d+\s*张/.test(String(attrs.alt || ''));
    rawCandidates.push({
      url,
      tiny,
      thumb: thumbHint && !anchorBig,
      fromImg: true,
      pref,
      alt: cleanText(attrs.alt || ''),
    });
  }
  // 未包裹图片、只以链接形式指向图片的 a[href]
  for (const abs of plainImageAnchors) {
    rawCandidates.push({ url: abs, tiny: false, thumb: false, fromImg: false, pref: false });
  }

  // 内联 <script> 里的图片地址兜底（常见 JSON 数据/懒加载配置），先还原 \/ 转义
  const scriptRe = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;
  let scriptHits = 0;
  while ((m = scriptRe.exec(src)) && scriptHits < 80) {
    const body = String(m[1] || '').replace(/\\\//g, '/');
    const urlRe = /https?:\/\/[^\s"'<>\\]+?\.(?:jpe?g|png|webp|gif|bmp|avif)(?:\?[^\s"'<>\\]*)?/gi;
    let um;
    while ((um = urlRe.exec(body)) && scriptHits < 80) {
      rawCandidates.push({ url: um[0], tiny: false, thumb: false, fromImg: false, pref: false });
      scriptHits++;
    }
  }

  // 去重 + 过滤占位图/图标
  const unique = [];
  const seen = new Set();
  for (const c of rawCandidates) {
    if (unique.length >= MAX_IMAGES * 2) break;
    if (c.fromImg && c.tiny) continue;
    const u = normalizeImageUrl(c.url, baseUrl);
    if (!u || seen.has(u)) continue;
    let pathname = '';
    try {
      pathname = decodeURIComponent(new URL(u).pathname);
    } catch (_) {
      pathname = u;
    }
    if (JUNK_RE.test(pathname)) continue;
    if (!c.fromImg && !IMG_EXT_RE.test(pathname)) continue;
    seen.add(u);
    unique.push({ url: u, pref: !!c.pref, thumb: !!c.thumb });
  }
  // 同时存在大图与声明小尺寸的缩略图时，只保留大图（正文图集 vs 推荐位/侧栏缩略图）
  const large = unique.filter((c) => !c.thumb);
  const pool = large.length >= 2 && large.length >= unique.length * 0.2 ? large : unique;
  const prefList = pool.filter((c) => c.pref).map((c) => c.url);
  const poolUrls = pool.map((c) => c.url);
  let images = poolUrls;
  if (prefList.length >= 2 || (prefList.length === 1 && poolUrls.length <= 3)) images = prefList;

  // 封面优先排第一
  let coverUrl = '';
  if (cover) {
    coverUrl = normalizeImageUrl(cover, baseUrl);
    if (coverUrl && JUNK_RE.test(coverUrl)) coverUrl = '';
  }
  if (coverUrl) {
    const idx = images.indexOf(coverUrl);
    if (idx > 0) {
      images.splice(idx, 1);
      images.unshift(coverUrl);
    }
  }
  // og:image 只作封面兜底；页面没有任何图时才把封面当唯一图片
  if (images.length === 0 && coverUrl) images.push(coverUrl);
  if (!coverUrl && images.length > 0) coverUrl = images[0];

  return { title, cover: coverUrl, images, pref: prefList };
}

// 复用一个长驻渲染会话：保留隐藏窗口/子进程与站点校验 Cookie，连续解析多个条目时不用每次重新拉起
let _sharedRenderSession = null;
function getSharedRenderSession() {
  if (!_sharedRenderSession) {
    try {
      _sharedRenderSession = renderer.createRenderSession();
    } catch (_) {
      _sharedRenderSession = null;
    }
  }
  return _sharedRenderSession;
}

/**
 * 快速抓取 HTML：优先用浏览器会话的 Chromium 网络栈 net.fetch（不渲染整页，几百毫秒）。
 * 拿到的是人机校验页/非 HTML/失败时返回 null，由调用方决定是否再走隐藏窗口渲染。
 */
async function quickFetchHtml(session, url, auth, timeoutMs) {
  if (!session || typeof session.fetchPage !== 'function') return null;
  const wait = Math.max(4000, Number(timeoutMs) || 12000);
  try {
    const r = await Promise.race([
      session.fetchPage(url, { auth: auth || null, timeoutMs: wait }),
      new Promise((resolve) => setTimeout(() => resolve(null), wait + 3000)),
    ]);
    if (!r || !r.ok || !r.bodyBase64) return null;
    const buf = Buffer.from(r.bodyBase64, 'base64');
    const html = decodeHtmlBuffer(buf, r.contentType || 'text/html');
    if (!html || !/<(html|body|img|meta|title)\b/i.test(html)) return null;
    if (isChallengePageHtml(html)) return null;
    return { html, finalUrl: r.finalUrl || url };
  } catch (_) {
    return null;
  }
}

/** 把凭据拼回 URL（Chromium 导航会剥离地址栏里的 user:pass） */
function urlWithAuth(url, auth) {
  if (!auth || (auth.user === undefined && auth.pass === undefined)) return url;
  try {
    if (extractUrlAuth(url)) return url;
    const u = new URL(url);
    u.username = auth.user || '';
    u.password = auth.pass || '';
    return u.toString();
  } catch (_) {
    return url;
  }
}

/**
 * 抓取并解析一个外链 URL。
 * 返回值：
 *  - { kind:'image', title, cover, images:[url] } 直接是图片
 *  - { kind:'page', title, cover, images:[...], finalUrl, contentType }
 *  - { kind:'none', contentType, error } 不是图片/网页，或失败
 */
async function fetchPage(url, opts = {}) {
  const session = (opts && opts._session) || getSharedRenderSession() || renderer.createRenderSession();
  const own = !(opts && opts._session) && !getSharedRenderSession();
  try {
    const res = await fetchRaw(url);
    const ct = String((res && res.headers && res.headers['content-type']) || '').toLowerCase();
    const finalUrl0 = (res && res.finalUrl) || url;
    if (res && res.body && ct.startsWith('image/')) {
      return { kind: 'image', title: '', cover: finalUrl0, images: [finalUrl0], finalUrl: finalUrl0, contentType: ct };
    }
    let html = res && res.body ? decodeBody(res) : '';
    let finalUrl = finalUrl0;
    let contentType = ct;
    let fetchError = (res && res.error) || '';
    if (!res) fetchError = 'fetch_failed';
    if (!html || isChallengePageHtml(html, res && res.headers) || !/<(html|body|img|meta|title)\b/i.test(html)) {
      // 静态抓取失败 / 被人机校验拦截 / 页面是 JS 空壳：
      // 先用浏览器网络栈快速抓一次 HTML（快），仍拿不到再隐藏窗口渲染兜底
      const quick = await quickFetchHtml(session, url, (res && res.auth) || null, 12000);
      if (quick) {
        html = quick.html;
        finalUrl = quick.finalUrl;
        contentType = 'text/html';
        fetchError = '';
      } else {
        const rendered = await Promise.resolve(session.render(urlWithAuth(url, res && res.auth))).catch(() => null);
        if (rendered && rendered.ok && rendered.html) {
          html = rendered.html;
          finalUrl = rendered.finalUrl || url;
          contentType = 'text/html';
          fetchError = '';
        } else if (!html) {
          const reason = (rendered && rendered.error) || fetchError || 'fetch_failed';
          return { kind: 'none', contentType: ct, images: [], finalUrl, error: reason };
        }
      }
    }
    if (ct && ct.startsWith('image/') === false && ct && !ct.includes('html') && !ct.includes('xml') && !ct.includes('text/plain')) {
      if (!html) return { kind: 'none', contentType: ct, images: [], finalUrl, error: 'unsupported_content_type' };
    }
    if (!html || !/<(html|body|img|meta|title)\b/i.test(html)) {
      return { kind: 'none', contentType: ct, images: [], finalUrl, error: fetchError || 'not_html' };
    }
    const parsed = parseHtml(html, finalUrl);
    let hostTitle = '';
    try { hostTitle = new URL(finalUrl).hostname; } catch (_) {}
    return {
      kind: 'page',
      title: parsed.title || hostTitle,
      cover: parsed.cover,
      images: parsed.images,
      html,
      finalUrl,
      contentType: contentType || ct,
    };
  } finally {
    if (own) session.close();
  }
}

/** 无效/导航类链接（不作为图集条目） */
const NAV_TEXT_RE =
  /^(首页|主页|登录|注册|退出|更多|下一页|上一页|下页|上页|尾页|末页|返回|关于|关于我们|联系|联系我们|帮助|隐私|条款|设置|分类|标签|归档|评论|分享|收藏|点赞|home|login|register|sign in|sign up|next|prev|previous|more|about|contact|help|privacy|terms|settings|comments?|share|back)$/i;

/** 标题是否是路径/URL/图片文件名（不少站点 img alt 直接写服务器相对路径，不能当标题） */
function looksLikePathOrUrlTitle(s) {
  const t = String(s || '').trim();
  if (!t) return true;
  if (/^(\/|\.\/|https?:\/\/|www\.)/i.test(t)) return true;
  if (!/\s/.test(t) && /\.(jpe?g|png|gif|webp|avif|bmp|heic)(\?|#|$)/i.test(t)) return true;
  return false;
}

/** 列表条目标题：显式 title 属性 > 卡片内标题元素（h1-h6/strong/类名含 title）> 图片 alt > 整段文字。 */
function pickAnchorTitle(inner, attrs, imgAlt) {
  const explicit = cleanText(attrs.title || '');
  if (explicit) return explicit;
  const body = String(inner || '');
  const hm = body.match(/<(h[1-6]|strong|b)\b[^>]*>([\s\S]{1,300}?)<\/\1>/i);
  let cand = hm ? cleanText(hm[2]) : '';
  if (!cand) {
    const cm = body.match(/<([a-z0-9]+)\b[^>]*class="[^"]*title[^"]*"[^>]*>([\s\S]{1,300}?)<\/\1>/i);
    if (cm) cand = cleanText(cm[2]);
  }
  if (cand && cand.length <= 120) return cand;
  const alt = looksLikePathOrUrlTitle(imgAlt) ? '' : String(imgAlt || '').trim();
  return alt || cleanText(body) || '';
}

/**
 * 解析列表页里的图集/文章条目：<a href> 包裹 <img>（有封面图 + 标题）。
 * 只保留带封面图的链接，天然过滤导航/文字链。返回 [{url, title, cover}]。
 */
function parseListing(html, baseUrl) {
  const src = String(html || '');
  const entries = [];
  const seen = new Set();
  // 站内/站外区分：列表页常夹杂大量外链广告位（<a target=_blank rel=nofollow><img>），
  // 只要页面存在指向本站的条目链接，就丢弃外站链接，避免把广告当条目入库。
  let baseHost = '';
  try {
    baseHost = new URL(baseUrl).host.toLowerCase().replace(/^www\./, '');
  } catch (_) {}
  const sameSite = (u) => {
    if (!baseHost) return true;
    const h = String(u.host || '').toLowerCase().replace(/^www\./, '');
    return h === baseHost || h.endsWith('.' + baseHost) || baseHost.endsWith('.' + h);
  };
  // 很多站点把「封面图链接」和「标题文字链接」拆成两个同 href 的 <a>（卡片结构），
  // 图片那个 <a> 内没有文字（alt 可能只是服务器路径），先扫一遍带文字的链接按 href 建标题表
  const titleByHref = new Map();
  const titleScanRe = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  let tm;
  while ((tm = titleScanRe.exec(src))) {
    const tAttrs = parseAttrs('<a ' + tm[1] + '>');
    const tHref = tAttrs.href || '';
    if (!tHref || /^(javascript:|mailto:|tel:)/i.test(tHref.trim()) || tHref.trim().startsWith('#')) continue;
    const tInner = tm[2] || '';
    if (/<img\b/i.test(tInner)) continue; // 只要纯文字链接
    const tText = cleanText(tInner);
    if (!tText || tText.length > 120 || NAV_TEXT_RE.test(tText)) continue;
    if (looksLikePathOrUrlTitle(tText)) continue;
    try {
      const tAbs = new URL(tHref.startsWith('//') ? 'https:' + tHref : tHref, baseUrl).toString();
      if (!titleByHref.has(tAbs)) titleByHref.set(tAbs, tText);
    } catch (_) {}
  }
  const re = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = re.exec(src)) && entries.length < MAX_IMAGES) {
    const outer = '<a ' + m[1] + '>';
    const attrs = parseAttrs(outer);
    const href = attrs.href || '';
    if (!href || /^(javascript:|mailto:|tel:)/i.test(href.trim()) || href.trim().startsWith('#')) continue;
    let abs = '';
    let ext = false;
    try {
      const u = new URL(href.startsWith('//') ? 'https:' + href : href, baseUrl);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') continue;
      if (IMG_EXT_RE.test(u.pathname) || /\.(mp4|m3u8|webm|mov)$/i.test(u.pathname)) continue;
      ext = !sameSite(u);
      abs = u.toString();
    } catch (_) {
      continue;
    }
    if (seen.has(abs)) continue;
    const inner = m[2] || '';
    const picked = pickImageFromHtml(inner, baseUrl);
    if (!picked.cover) continue;
    const cover = picked.cover;
    const imgAlt = picked.alt;
    let title = pickAnchorTitle(inner, attrs, imgAlt);
    if (looksLikePathOrUrlTitle(title)) title = titleByHref.get(abs) || '';
    if (title && NAV_TEXT_RE.test(title)) continue;
    if (!title) title = titleByHref.get(abs) || '';
    if (title.length > 200) title = title.slice(0, 200);
    seen.add(abs);
    entries.push({ url: abs, title, cover, _ext: ext });
  }
  const internal = entries.filter((e) => !e._ext);
  const picked = internal.length > 0 ? internal : entries;
  return picked.map((e) => ({ url: e.url, title: e.title, cover: e.cover }));
}

/** 查找下一页链接（rel=next / 文字"下一页"等），没有返回空串。 */
function findNextPage(html, baseUrl) {
  const src = String(html || '');
  const linkRe = /<link\b[^>]*>/gi;
  let m;
  while ((m = linkRe.exec(src))) {
    const a = parseAttrs(m[0]);
    if (String(a.rel || '').toLowerCase().split(/\s+/).includes('next') && a.href) {
      try { return new URL(a.href, baseUrl).toString(); } catch (_) {}
    }
  }
  const aRe = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  while ((m = aRe.exec(src))) {
    const a = parseAttrs('<a ' + m[1] + '>');
    const rel = String(a.rel || '').toLowerCase();
    const cls = String(a.class || '');
    const aria = String(a['aria-label'] || '');
    const text = cleanText(m[2]);
    if (!a.href || a.href.startsWith('#')) continue;
    const isNext =
      rel.split(/\s+/).includes('next') ||
      /(^|[\s_-])next([\s_-]|$)/i.test(cls) ||
      /下一页|下页|下一頁|后一页|後一頁|next/i.test(aria) ||
      /^(下一页|下页|下一頁|后一页|下一张|next|next page|next\s*[›»>]?|›|»|>)$/i.test(text);
    if (!isNext) continue;
    try {
      const next = new URL(a.href, baseUrl).toString();
      if (next !== baseUrl) return next;
    } catch (_) {}
  }
  // 兜底：next class 挂在父级 <li> 上的分页（Bootstrap 分页条常见写法 <li class="page-item next"><a ...>»</a></li>）
  const liNextRe = /<li\b[^>]*class=["'][^"']*\bnext\b[^"']*["'][^>]*>\s*<a\b([^>]*)>/gi;
  while ((m = liNextRe.exec(src))) {
    const a = parseAttrs('<a ' + m[1] + '>');
    if (!a.href || a.href.startsWith('#')) continue;
    try {
      const next = new URL(a.href, baseUrl).toString();
      if (next !== baseUrl) return next;
    } catch (_) {}
  }
  return '';
}

const VIDEO_EXT_RE = /\.(mp4|m3u8|webm|mov|m4v|flv)(\?|#|$)/i;

function unescapeJsUrl(raw) {
  return decodeEntities(String(raw || ''))
    .replace(/\\u002[fF]/g, '/')
    .replace(/\\\//g, '/')
    .replace(/\\u0026/g, '&')
    .replace(/\\u003[dD]/g, '=')
    .trim();
}

/**
 * 从页面提取可直接播放的视频地址（m3u8 / mp4 等）与封面。
 * 支持 <video>/<source>、og:video、JSON-LD contentUrl、内联脚本里的视频直链。
 * 返回 { playUrl, mediaType, poster, sources:[...] } 或 null。
 */
function parseVideo(html, baseUrl) {
  const src = String(html || '');
  const found = [];
  const seen = new Set();
  const push = raw => {
    let u = unescapeJsUrl(raw);
    if (!u) return;
    if (u.startsWith('//')) u = 'https:' + u;
    try {
      const abs = new URL(u, baseUrl);
      if (abs.protocol !== 'http:' && abs.protocol !== 'https:') return;
      const full = abs.toString();
      if (full.length > MAX_URL_LEN || seen.has(full)) return;
      seen.add(full);
      found.push(full);
    } catch (_) {}
  };

  let poster = '';
  // <video src poster> / <source src>
  const videoRe = /<(video|source)\b[^>]*>/gi;
  let m;
  while ((m = videoRe.exec(src))) {
    const a = parseAttrs(m[0]);
    if (a.src) push(a.src);
    if (a.poster && !poster) poster = normalizeImageUrl(a.poster, baseUrl);
    if (a['data-src']) push(a['data-src']);
  }
  // meta og:video / twitter:player:stream
  const metaRe = /<meta\b[^>]*>/gi;
  while ((m = metaRe.exec(src))) {
    const a = parseAttrs(m[0]);
    const key = String(a.property || a.name || '').toLowerCase();
    if (!a.content) continue;
    if (key === 'og:video' || key === 'og:video:url' || key === 'og:video:secure_url' || key === 'twitter:player:stream') {
      push(a.content);
    } else if (key === 'og:video' || key === 'video:poster') {
      if (!poster) poster = normalizeImageUrl(a.content, baseUrl);
    }
  }
  // 脚本 / JSON-LD 中的 contentUrl / playUrl / videoUrl 与视频直链
  const scriptRe = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;
  let hits = 0;
  while ((m = scriptRe.exec(src)) && hits < 60) {
    const body = m[1] || '';
    const keyRe = /"(?:contentUrl|playUrl|play_url|videoUrl|video_url|src)"\s*:\s*"([^"]{4,2000})"/gi;
    let km;
    while ((km = keyRe.exec(body)) && hits < 60) {
      const val = unescapeJsUrl(km[1]);
      if (VIDEO_EXT_RE.test(val.split('?')[0]) || /\.(mp4|m3u8|webm|mov)/i.test(val)) {
        push(val);
        hits++;
      }
    }
    const urlRe = /https?:\/\/[^\s"'<>\\]+?\.(?:m3u8|mp4|webm|mov)(?:\?[^\s"'<>\\]*)?/gi;
    let um;
    while ((um = urlRe.exec(body)) && hits < 60) {
      push(um[0]);
      hits++;
    }
  }
  // <a href> 指向视频文件
  const aRe = /<a\b[^>]*>/gi;
  while ((m = aRe.exec(src))) {
    const a = parseAttrs(m[0]);
    if (a.href && VIDEO_EXT_RE.test(a.href.split('?')[0])) push(a.href);
  }

  if (!found.length) return null;
  // 优先 HLS（m3u8），其次 mp4/webm
  found.sort((a, b) => {
    const sa = /\.m3u8(\?|#|$)/i.test(a) ? 0 : 1;
    const sb = /\.m3u8(\?|#|$)/i.test(b) ? 0 : 1;
    return sa - sb;
  });
  const playUrl = found[0];
  const mediaType = /\.m3u8(\?|#|$)/i.test(playUrl) ? 'hls' : 'video';
  return { playUrl, mediaType, poster: poster || '', sources: found };
}

/**
 * 抓取图集详情页：自动跟进图集内部的分页（下一页 / xxx_2.html 等）拼接全部图片。
 * 返回 { title, cover, images, pages } 或 null。
 */
async function fetchAlbum(url, opts = {}) {
  const maxPages = Math.max(1, Math.min(40, Number(opts.maxPages) || 25));
  const maxImages = Math.max(1, Math.min(800, Number(opts.maxImages) || 500));
  const session = (opts && opts._session) || getSharedRenderSession() || renderer.createRenderSession();
  const own = !(opts && opts._session) && !getSharedRenderSession();
  const o = Object.assign({}, opts, { _session: session });
  const visited = new Set();
  let current = url;
  let title = '';
  let cover = '';
  const images = [];
  const seen = new Set();
  let pages = 0;
  // 每解析完一页就把当前累计结果回调给调用方（用于渐进入库/前端边解析边展示）
  const emitPage = (finalUrl) => {
    if (typeof opts.onPage !== 'function' || !images.length) return;
    try {
      opts.onPage({
        title,
        cover: cover || images[0] || '',
        images: images.slice(),
        pages,
        finalUrl: finalUrl || current,
      });
    } catch (_) {}
  };
  try {
    while (current && pages < maxPages && !visited.has(current) && images.length < maxImages) {
      visited.add(current);
      // 网络抖动/连接重置会导致单次抓取失败：首页失败时重试一次，避免图集点开解析出 0 张
      let p = await fetchSitePage(current, o);
      if (pages === 0 && (!p || (!p.html && !p.imageOnly))) {
        p = await fetchSitePage(current, o);
      }
      pages++;
      if (!p) break;
      if (p.imageOnly) {
        if (!seen.has(p.cover)) { seen.add(p.cover); images.push(p.cover); }
        cover = cover || p.cover;
        emitPage(p.finalUrl);
        break;
      }
      if (!p.html) break;
      const parsed = parseHtml(p.html, p.finalUrl);
      if (!title && parsed.title) title = parsed.title;
      if (!cover && parsed.cover) cover = parsed.cover;
      const before = images.length;
      for (const u of parsed.images) {
        if (seen.has(u)) continue;
        seen.add(u);
        images.push(u);
        if (images.length >= maxImages) break;
      }
      if (images.length > before) emitPage(p.finalUrl);
      // 后续页没有任何新图 → 不再是同一图集，停止
      if (pages > 1 && images.length === before) break;
      const next = findNextPage(p.html, p.finalUrl);
      if (!next) break;
      try {
        if (new URL(next).host !== new URL(p.finalUrl).host) break;
      } catch (_) {
        break;
      }
      current = next;
    }
  } finally {
    if (own) session.close();
  }
  if (!images.length) return null;
  return { title, cover: cover || images[0], images, pages };
}

/** 识别"刷视频"类站点（JS 直连分块文本 + 多播放源）：解析 SERVER_LIST / SHORT_TXT_BASE */
function parseShuaConfig(html, baseUrl) {
  const src = String(html || '');
  const listM = src.match(/SERVER_LIST\s*=\s*\[([\s\S]*?)\]/);
  if (!listM) return null;
  const hosts = [];
  const re = /['"`](https?:\/\/[^'"`]+)['"`]/g;
  let m;
  while ((m = re.exec(listM[1]))) {
    const h = m[1].replace(/\/+$/, '');
    if (h && !hosts.includes(h)) hosts.push(h);
  }
  // 部分刷视频站支持「横屏/竖屏切换」，分别用 SHORT_TXT_BASE（竖屏）与 LAND_TXT_BASE（横屏）
  // 两条独立分块文本 feed 拉对应方向的视频。两条都要解析出来；只有单一 feed 的普通站点维持原行为。
  const resolveBase = (raw) => {
    if (!raw) return '';
    try {
      let b = new URL(raw, baseUrl).toString();
      if (!b.endsWith('/')) b += '/';
      return b;
    } catch (_) {
      return '';
    }
  };
  const shortM = src.match(/SHORT_TXT_BASE\s*=\s*['"`]([^'"`]+)['"`]/);
  const landM = src.match(/LAND_TXT_BASE\s*=\s*['"`]([^'"`]+)['"`]/);
  const shortTxtBase = resolveBase(shortM && shortM[1]);
  const landTxtBase = resolveBase(landM && landM[1]);
  const txtBase = shortTxtBase || landTxtBase;
  if (!hosts.length || !txtBase) return null;
  // 页面脚本里常直接写着访问分块文本用的账号密码，链接里没带凭据时用它兜底
  let pageUser = '';
  let pagePass = '';
  const uM = src.match(/AUTH_USER\s*=\s*['"`]([^'"`]*)['"`]/);
  const pM = src.match(/AUTH_PASS\s*=\s*['"`]([^'"`]*)['"`]/);
  if (uM && pM) {
    pageUser = uM[1];
    pagePass = pM[1];
  }
  return { hosts, txtBase, shortTxtBase, landTxtBase, finalUrl: baseUrl, pageUser, pagePass };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 带重试的抓取：对网络抖动/超时/5xx 重试，404/401 等明确结果直接返回。 */
async function fetchRawRetry(url, opts = {}, attempts = 3) {
  let last = null;
  for (let i = 0; i < attempts; i++) {
    const res = await fetchRaw(url, opts);
    if (res && res.body) return res;
    last = res || last;
    const status = res && res.statusCode;
    if (status === 404 || status === 410 || status === 401 || status === 403) return res;
    if (i < attempts - 1) await sleep(400 + i * 500);
  }
  return last;
}

/**
 * 刷视频站点接入：读取 stxt/000001.txt...（自动连续探测，最多 maxChunks 个）
 * 每行一个视频路径，拼上播放源 host + 原始 Basic Auth 凭据 → 可直接播放的 hls/mp4 地址。
 */
async function loadShuaEntries(html, baseUrl, opts = {}) {
  const cfg = parseShuaConfig(html, baseUrl);
  if (!cfg) return null;
  let pageUrl;
  try {
    pageUrl = new URL(baseUrl);
  } catch (_) {
    return null;
  }
  let auth =
    opts.auth && (opts.auth.user || opts.auth.pass)
      ? { user: String(opts.auth.user || ''), pass: String(opts.auth.pass || '') }
      : pageUrl.username || pageUrl.password
      ? { user: decodeURIComponent(pageUrl.username || ''), pass: decodeURIComponent(pageUrl.password || '') }
      : cfg.pageUser || cfg.pagePass
      ? { user: cfg.pageUser || '', pass: cfg.pagePass || '' }
      : null;
  const maxChunks = Math.max(1, Math.min(30, Number(opts.maxChunks) || 8));
  const maxEntries = Math.max(1, Math.min(3000, Number(opts.maxEntries) || 1500));
  const entries = [];
  const seen = new Set();

  // 各方向对应的分块文本 feed：竖屏优先，其次横屏。普通单 feed 站点只会有一个。
  // 只有「同时存在横/竖两条 feed」时才按方向打上名义宽高（供 getFeed 过滤精确命中）；
  // 单 feed 站点保持原行为（不标注、宽高留 0，交给 backfillDimensions 用 ffprobe 真实探测），
  // 以免把其它源的竖屏内容误标成某个固定方向而影响原本正常的播放。
  const feeds = [];
  const hasShort = !!cfg.shortTxtBase;
  const hasLand = !!(cfg.landTxtBase && cfg.landTxtBase !== cfg.shortTxtBase);
  const dualFeed = hasShort && hasLand;
  if (hasShort) feeds.push({ base: cfg.shortTxtBase, orientation: dualFeed ? 'portrait' : '', width: dualFeed ? 720 : 0, height: dualFeed ? 1280 : 0, count: 0 });
  if (hasLand) feeds.push({ base: cfg.landTxtBase, orientation: dualFeed ? 'landscape' : '', width: dualFeed ? 1280 : 0, height: dualFeed ? 720 : 0, count: 0 });

  for (const feed of feeds) {
    let curAuth = auth;
    let emptyStreak = 0;
    for (let idx = 1; idx <= maxChunks && feed.count < maxEntries && emptyStreak < 3; idx++) {
      const fileName = String(idx).padStart(6, '0') + '.txt';
      const res = await fetchRawRetry(
        feed.base + fileName,
        Object.assign({ auth: curAuth || undefined, timeoutMs: 12000 }, {})
      );
      if (!res || !res.body) {
        // 网络抖动与 404 都算未命中；连续 3 个分块没有内容才停止探测
        emptyStreak++;
        if (res && (res.statusCode === 401 || res.statusCode === 403) && cfg.pageUser) {
          // 凭据可能已变：页面脚本里的账号再试一次，成功则更新后续分块使用的凭据
          const altAuth = { user: cfg.pageUser, pass: cfg.pagePass || '' };
          const retry = await fetchRawRetry(feed.base + fileName, { auth: altAuth, timeoutMs: 12000 });
          const text2 = retry && retry.body ? decodeBody(retry) : '';
          const lines2 = text2.split(/\r?\n/).map(x => x.trim()).filter(x => x && !x.startsWith('#'));
          if (lines2.length) {
            emptyStreak = 0;
            curAuth = altAuth;
            for (const line of lines2) pushLine(line, feed, curAuth);
          }
        }
        continue;
      }
      const text = decodeBody(res);
      const lines = text
        .split(/\r?\n/)
        .map(x => x.trim())
        .filter(x => x && !x.startsWith('#'));
      if (!lines.length) {
        emptyStreak++;
        continue;
      }
      emptyStreak = 0;
      for (const line of lines) pushLine(line, feed, curAuth);
    }
  }

  function pushLine(line, feed, feedAuth) {
    if (feed.count >= maxEntries) return;
    let path = line;
    let host = cfg.hosts[0];
    if (/^https?:\/\//i.test(line)) {
      try {
        const u = new URL(line);
        path = u.pathname + u.search;
        if (u.host) host = u.protocol + '//' + u.host;
      } catch (_) {
        return;
      }
    } else if (!path.startsWith('/')) {
      path = '/' + path;
    }
    if (!/\.(m3u8|mp4|webm|mov)(\?|#|$)/i.test(path)) return;
    let full = '';
    try {
      const hu = new URL(host);
      if (feedAuth && !hu.username) {
        hu.username = feedAuth.user;
        hu.password = feedAuth.pass;
      }
      full = hu.toString().replace(/\/+$/, '') + path;
    } catch (_) {
      return;
    }
    if (seen.has(full)) return;
    seen.add(full);
    feed.count++;
    const cleanPath = path.split('?')[0].replace(/^\/+/, '').replace(/\.[a-z0-9]+$/i, '');
    const segs = cleanPath.split('/').filter(Boolean);
    const title = segs.slice(-2).join('-') || cleanPath || 'video-' + entries.length;
    entries.push({
      url: full,
      title,
      cover: '',
      mediaType: /\.m3u8(\?|#|$)/i.test(path) ? 'hls' : 'video',
      orientation: feed.orientation,
      width: feed.width,
      height: feed.height,
    });
  }

  if (!entries.length) return null;
  return { kind: 'shua', title: '', entries, pages: 1 };
}

/** 判定一页 HTML 属于：刷视频站点 / 列表页 / 视频详情 / 图集详情；判断不出内容时返回 null（供渲染兜底重试）。 */
/**
 * 统一解析入口：所有页面判定都先经过规则引擎（站点规则优先 → 内置嗅探兜底）。
 * 规则引擎遍历所有适用规则，命中站点规则则用它，否则最后由 fallback 规则调用
 * builtinAnalyze（即原来的内置嗅探逻辑），从而所有解析路径都是「规则驱动」。
 */
async function analyzeSitePage(page, o, requestUrl) {
  const html = page.html;
  const base = page.finalUrl || requestUrl;
  const helpers = {
    fetchText: (url, fetchOpts = {}) => {
      const auth = fetchOpts.auth || (o && o._auth) || page.auth || null;
      return fetchRawRetry(url, Object.assign({ auth: auth || undefined, timeoutMs: 12000 }, fetchOpts)).then(
        (res) => (res && res.body ? decodeBody(res) : '')
      );
    },
    builtinAnalyze: (p, opts, u) => builtinAnalyze(p, opts, u),
    decodeEntities,
    cleanText,
    unescapeJsUrl,
    normalizeImageUrl,
  };
  try {
    // 完全信任引擎：内置嗅探本身已是配置里的 fallback 规则（可开关、可调优先级）。
    // 引擎返回 null 表示所有适用规则都无结果（或被禁用），由 fetchSite 触发浏览器渲染重试。
    return await siteRules.resolve(
      { html, base, url: requestUrl || base, opts: o, page },
      helpers
    );
  } catch (_) {
    // 引擎本身异常（非规则无结果）时返回 null，交由上层渲染兜底。
    return null;
  }
}

/** 内置通用嗅探（规则引擎的 fallback 策略目标）：保留原有全部分页/媒体/图集判定逻辑。 */
async function builtinAnalyze(page, o, requestUrl) {
  const html = page.html;
  const base = page.finalUrl || requestUrl;

  // 刷视频站点（分块文本 + 多播放源）：直接解析出全部可播视频
  if (parseShuaConfig(html, base)) {
    const shua = await loadShuaEntries(html, base, Object.assign({}, o, { auth: page.auth || null }));
    if (shua) return shua;
  }

  const entries = parseListing(html, base);
  const parsed = parseHtml(html, base);
  const video = parseVideo(html, base);
  const title = parsed.title || '';

  // 视频/短视频详情页优先判定：详情页页尾常带「相关推荐/广告位」条目，先解析到视频直链时
  // 不应再被误判成列表页（否则点击条目会重新吐出一堆条目而不是播放地址）
  if (video && video.playUrl) {
    return {
      kind: 'media',
      title,
      playUrl: video.playUrl,
      mediaType: video.mediaType,
      cover: video.poster || parsed.cover || parsed.images[0] || '',
      images: parsed.images || [],
      finalUrl: base,
    };
  }

  // 列表页判定：
  //  - 页面本身是"缩略图 + 标题"的条目网格（条目封面与页面图片重合），是列表页；
  //  - 详情页即使页尾带推荐位条目，页面也存在独立的正文大图（pref 命中且不全是条目封面），不算列表页。
  const imgCount = parsed.images.length;
  const prefList = parsed.pref || [];
  const entryCovers = new Set(entries.map(e => e.cover));
  const coverOverlap = parsed.images.reduce((n, u) => n + (entryCovers.has(u) ? 1 : 0), 0);
  const prefIsContent = prefList.length >= 2 && prefList.some(u => !entryCovers.has(u));
  let listingMode = false;
  if (entries.length >= 3 && !prefIsContent) {
    if (coverOverlap >= Math.max(2, Math.ceil(entries.length * 0.5))) listingMode = true;
    else if (imgCount > 0 && imgCount <= entries.length * 1.2) listingMode = true;
    else if (imgCount === 0) listingMode = true;
  } else if (!prefIsContent && entries.length > 0 && imgCount === 0) {
    listingMode = true;
  }

  if (listingMode) {
    const maxPages = Math.max(1, Math.min(12, Number(o.maxPages) || 10));
    const maxEntries = Math.max(1, Math.min(300, Number(o.maxEntries) || 200));
    const all = [];
    const seen = new Set();
    const pushEntries = list => {
      for (const e of list) {
        if (seen.has(e.url)) continue;
        seen.add(e.url);
        all.push(e);
        if (all.length >= maxEntries) return;
      }
    };
    pushEntries(entries);
    let next = findNextPage(html, base);
    let pages = 1;
    const visited = new Set([base]);
    while (next && pages < maxPages && all.length < maxEntries && !visited.has(next)) {
      visited.add(next);
      const more = await fetchSitePage(next, o);
      pages++;
      if (!more || !more.html) break;
      pushEntries(parseListing(more.html, more.finalUrl));
      next = findNextPage(more.html, more.finalUrl);
    }
    // 嗅探条目详情页：判断是视频列表还是图片图集列表（首个条目可能解析失败，顺延探测最多 3 个）
    let listingType = '';
    for (const probeEntry of all.slice(0, 3)) {
      try {
        const probe = await fetchSitePage(probeEntry.url, o);
        if (!probe || !probe.html) continue;
        const pv = parseVideo(probe.html, probe.finalUrl);
        if (pv && pv.playUrl) { listingType = 'video'; break; }
        const pPage = parseHtml(probe.html, probe.finalUrl);
        const pEntries = parseListing(probe.html, probe.finalUrl);
        // 详情页自身有正文图片（不是推荐位缩略图）才判定为图集
        const covers = new Set(pEntries.map(e => e.cover));
        const ownImgs = (pPage.images || []).filter(u => !covers.has(u));
        if (ownImgs.length >= 1 || (pPage.images || []).length >= 2) { listingType = 'image'; break; }
      } catch (_) {}
    }
    return { kind: 'listing', title, entries: all, pages, listingType };
  }

  // 视频/短视频详情页：直接给出可播放直链，App 内直接播，无需在网页里点
  if (video && video.playUrl) {
    return {
      kind: 'media',
      title,
      playUrl: video.playUrl,
      mediaType: video.mediaType,
      cover: video.poster || parsed.cover || parsed.images[0] || '',
      images: parsed.images || [],
      finalUrl: base,
    };
  }

  if (imgCount > 0) {
    // 图集详情页：自动拼接图集内部分页的全部图片
    const album = await fetchAlbum(base, o);
    if (album) {
      return {
        kind: 'page',
        title: title || album.title,
        cover: album.cover || parsed.cover,
        images: album.images,
        finalUrl: base,
      };
    }
    return { kind: 'page', title, cover: parsed.cover, images: parsed.images, finalUrl: base };
  }
  if (entries.length > 0) {
    return { kind: 'listing', title, entries, pages: 1, listingType: 'image' };
  }
  return null;
}

/**
 * 站点级解析入口：区分直链图片 / 列表页（多图集条目，自动翻页） / 单个图集页。
 * 返回：
 *  - { kind:'image', cover, images:[url] }
 *  - { kind:'listing', title, entries:[{url,title,cover}], pages }
 *  - { kind:'page', title, cover, images:[...] }   // 单图集/详情页（图片已在页面内）
 *  - { kind:'none', error }
 */
async function fetchSite(url, opts = {}) {
  const session = (opts && opts._session) || getSharedRenderSession() || renderer.createRenderSession();
  const own = !(opts && opts._session) && !getSharedRenderSession();
  const urlAuth = extractUrlAuth(url);
  const o = Object.assign({}, opts, {
    _session: session,
    _auth: (opts && opts._auth) || urlAuth || null,
  });
  try {
    const first = await fetchSitePage(url, o);
    if (!first) return { kind: 'none', error: 'fetch_failed' };
    if (first.imageOnly) return { kind: 'image', cover: first.cover || url, images: [first.cover || url] };
    if (!first.html) return { kind: 'none', error: first.error || 'not_html' };

    let result = await analyzeSitePage(first, o, url);
    // 静态拿到的是 JS 空壳（内容靠 XHR 异步渲染）时，用浏览器渲染后再判定一次
    if (!result && !first.rendered) {
      const rendered = await Promise.resolve(session.render(first.finalUrl || url)).catch(() => null);
      if (rendered && rendered.ok && rendered.html) {
        result = await analyzeSitePage(
          {
            html: rendered.html,
            finalUrl: rendered.finalUrl || first.finalUrl,
            // 渲染兜底时页面地址里的凭据会被浏览器剥离，必须把原链接/请求头里的凭据继续传下去，
            // 否则刷视频站点的 stxt 分块（需要 Basic Auth）拉不到，会整天一条视频都解析不出来
            auth: first.auth || o._auth || null,
            rendered: true,
          },
          o,
          url
        );
      }
    }
    return result || { kind: 'none', error: 'no_images' };
  } finally {
    if (own) session.close();
  }
}

/** fetchSite 内部：抓单页并解码（静态失败或被反爬校验拦截时用浏览器渲染兜底）；图片直链单独返回 */
async function fetchSitePage(url, opts = {}) {
  const session = opts && opts._session;
  const baseAuth = (opts && opts._auth) || extractUrlAuth(url) || null;
  const res = await fetchRaw(url, { auth: baseAuth || undefined });
  const auth = (res && res.auth) || baseAuth || null;
  const ct = String((res && res.headers && res.headers['content-type']) || '').toLowerCase();
  const finalUrl0 = (res && res.finalUrl) || url;
  if (res && res.body) {
    if (ct.startsWith('image/')) {
      return { imageOnly: true, cover: finalUrl0, finalUrl: finalUrl0, auth };
    }
    if (ct && !ct.includes('html') && !ct.includes('xml') && !ct.includes('text/plain')) {
      return { html: '', finalUrl: finalUrl0, error: 'unsupported_content_type', auth };
    }
    const html = decodeBody(res);
    if (html && /<(html|body|img|meta|title)\b/i.test(html) && !isChallengePageHtml(html, res.headers)) {
      return { html, finalUrl: finalUrl0, auth };
    }
  }
  const staticError = (res && res.error) || 'fetch_failed';
  if (!session) return { html: '', finalUrl: finalUrl0, error: staticError, auth };
  // 静态抓取失败/被人机校验拦截：先用浏览器会话的 Chromium 网络栈直接抓 HTML（不渲染整页，快），
  // 只有它也被盾/拿不到内容时才退回隐藏窗口渲染
  const quickTimeout = Number(opts.quickTimeoutMs) || 12000;
  const quick = await quickFetchHtml(session, urlWithAuth(url, baseAuth), baseAuth, quickTimeout);
  if (quick && quick.html) {
    return { html: quick.html, finalUrl: quick.finalUrl || url, auth: baseAuth, quick: true };
  }
  // 渲染时把凭据拼回 URL（Chromium 会在导航后剥离地址栏里的凭据）
  const renderUrl = urlWithAuth(url, baseAuth);
  const rendered = await Promise.resolve(
    session.render(renderUrl, { timeoutMs: opts.renderTimeoutMs || 25000 })
  ).catch(() => null);
  if (rendered && rendered.ok && rendered.html) {
    return { html: rendered.html, finalUrl: rendered.finalUrl || url, auth: baseAuth, rendered: true };
  }
  return { html: '', finalUrl: finalUrl0, error: (rendered && rendered.error) || staticError, auth: baseAuth };
}

/** 由「下一页」链接（第 2 页 URL）推导分页 URL 模板，并从分页条检测总页数。
 * 返回 { template, total, certain }：template 为含 {n} 占位符的完整 URL（''=无法推导）；
 * certain=站点分页条里能明确看到最大页码或「共 N 页」文本。 */
function detectPagination(html, baseUrl) {
  const next = findNextPage(html, baseUrl);
  if (!next) return { template: '', total: 0, certain: false };
  // 找 next URL 中值为 2 的数字段（从第 1 页跳到第 2 页，页码就是 2）。
  // 关键点：像 u9a9 的 /?type=2&p=2 里有两个「2」，必须选真正的页码参数（p/page/...），
  // 否则会生成 /?type={n}&p=2 这种永远翻不动的模板（历史 bug：下拉无法解析下一页）。
  const runs = [];
  const re = /\d+/g;
  let m;
  while ((m = re.exec(next))) runs.push({ s: m.index, e: m.index + m[0].length, v: parseInt(m[0], 10) });
  // 页码参数优先级（出现在数字段之前的 key）：p/page/page_no/pageNum/pn 等；
  // 排除 type/cat/cid/id 这类内容分类参数。
  const PAGE_KEY_RE = /(?:^|[?&])(p|page|page_no|pageno|page_num|pagenum|pageNumber|pn|pg|offset|start)\s*=\s*[^0-9]*$/i;
  const NON_PAGE_KEY_RE = /(?:^|[?&])(type|cat|cate|category|cid|id|tid|sort|class|kind)\s*=\s*[^0-9]*$/i;
  const isPageRun = (r) => {
    const before = next.slice(0, r.s);
    return PAGE_KEY_RE.test(before) && !NON_PAGE_KEY_RE.test(before);
  };
  // 1) 值为 2 且位于页码参数之后；2) 仅值为 2（取最靠后的，避开 type=2 这类前置分类）；
  // 3) 页码参数位置的任意数字段；4) 最后一个数字段兜底。
  const target =
    runs.find(r => r.v === 2 && isPageRun(r)) ||
    runs.filter(r => r.v === 2).sort((a, b) => b.s - a.s)[0] ||
    runs.find(r => isPageRun(r)) ||
    runs[runs.length - 1];
  if (!target) return { template: '', total: 0, certain: false };
  const template = next.slice(0, target.s) + '{n}' + next.slice(target.e);
  // 同构链接里的最大页码
  const esc = template.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\\\{n\\\}/, '(\\d{1,4})');
  let total = 0;
  const hrefRe = /href\s*=\s*["']([^"']+)["']/gi;
  let hm;
  while ((hm = hrefRe.exec(html))) {
    let abs = '';
    try { abs = new URL(hm[1], baseUrl).toString(); } catch (_) { continue; }
    const em = new RegExp('^' + esc + '$', 'i').exec(abs);
    if (em) {
      const n = parseInt(em[1], 10);
      if (Number.isFinite(n) && n > total && n < 100000) total = n;
    }
  }
  // 「共 N 页」/「Total N pages」类文本
  const tm = String(html || '').match(/共\s*(\d{1,5})\s*页/) || String(html || '').match(/total[:\s]*(\d{1,5})\s*pages?/i);
  if (tm) {
    const n = parseInt(tm[1], 10);
    if (Number.isFinite(n) && n > total && n < 100000) total = n;
  }
  return { template, total, certain: total > 0 };
}

/** 用模板生成第 n 页的 URL；模板无效返回 ''。 */
function pageUrlFromTemplate(template, n) {
  const t = String(template || '');
  if (!t.includes('{n}')) return '';
  return t.replace('{n}', String(Math.max(1, Math.trunc(n) || 1)));
}

/** 重新加载站点解析规则配置（改配置后无需重启解析器）。 */
function reloadSiteRules() {
  try {
    delete require.cache[require.resolve('./externalSiteRules.config.js')];
    return siteRules.setRules(require('./externalSiteRules.config.js'));
  } catch (_) {
    return 0;
  }
}

module.exports = {
  fetchPage,
  fetchSite,
  fetchAlbum,
  parseHtml,
  parseListing,
  parseVideo,
  parseShuaConfig,
  findNextPage,
  detectPagination,
  pageUrlFromTemplate,
  fetchRaw,
  decodeBody,
  normalizeImageUrl,
  siteRules,
  reloadSiteRules,
  // 供 magnetScraper 等兄弟模块复用的文本/属性解析工具
  cleanText,
  parseAttrs,
  decodeEntities,
  isChallengeHtml: isChallengePageHtml,
};
