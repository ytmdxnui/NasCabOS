'use strict';

/**
 * 外链站点「声明式解析规则」引擎
 * ------------------------------------------------------------------
 * 目的：把原本散落在 externalPageScraper.js 里、针对具体站点的硬编码解析逻辑
 * （parseShuaConfig / loadShuaEntries / detectPagination 等）抽象为「配置驱动」。
 * 新增或修复一个站点，只需要在 externalSiteRules.config.js 里加一条规则，
 * 不必再改动解析器核心代码。
 *
 * 设计原则：
 *  1. 零外部依赖：所有网络 / DOM 能力通过 helpers 注入，便于独立单测；
 *  2. 正则优先：项目未引入 cheerio/jsdom，抽取器基于正则 + 已有工具函数；
 *  3. 渐进回退：规则未命中或解析无结果时，调用方继续走原有通用嗅探逻辑；
 *  4. 可组合：策略（strategy）支持嵌套 follow，解决「落地页 → 点开某条 →
 *     才能拿到连续播放列表」这类两阶段解析场景。
 *
 * 规则结构（详见 externalSiteRules.config.js 顶部注释）：
 * {
 *   id, name, enabled, priority,
 *   match: { hosts, pathPattern, urlPattern },
 *   fetch: { headers, auth, render, timeoutMs },
 *   strategies: [ strategy, ... ]
 * }
 */

// ---------------------------------------------------------------------------
// 规则注册表
// ---------------------------------------------------------------------------
let RULES = [];

/** 注册单条规则（同 id 覆盖）。 */
function registerRule(rule) {
  const normalized = normalizeRule(rule);
  if (!normalized) return false;
  const idx = RULES.findIndex((r) => r.id === normalized.id);
  if (idx >= 0) RULES[idx] = normalized;
  else RULES.push(normalized);
  RULES.sort((a, b) => (b.priority || 0) - (a.priority || 0));
  return true;
}

/** 批量替换规则集（用于从配置文件加载 / 热更新）。 */
function setRules(rules) {
  RULES = [];
  (Array.isArray(rules) ? rules : []).forEach(registerRule);
  return RULES.length;
}

function getRules() {
  return RULES.slice();
}

/** 规范化并做基础校验，返回 null 表示规则非法。 */
function normalizeRule(rule) {
  if (!rule || typeof rule !== 'object') return null;
  const id = String(rule.id || '').trim();
  if (!id) return null;
  const match = rule.match && typeof rule.match === 'object' ? rule.match : {};
  return Object.assign({}, rule, {
    id,
    name: String(rule.name || id),
    enabled: rule.enabled !== false,
    // fallback:true 的规则无需 match 条件，作为兜底参与遍历（通常配内置嗅探策略）
    fallback: rule.fallback === true,
    priority: Number(rule.priority) || 0,
    match: {
      hosts: Array.isArray(match.hosts) ? match.hosts.map(String) : [],
      pathPattern: match.pathPattern ? String(match.pathPattern) : '',
      urlPattern: match.urlPattern ? String(match.urlPattern) : '',
    },
    strategies: Array.isArray(rule.strategies) ? rule.strategies : [],
  });
}

// ---------------------------------------------------------------------------
// 规则匹配
// ---------------------------------------------------------------------------
function hostMatches(host, pattern) {
  const h = String(host || '').toLowerCase().replace(/\.$/, '');
  const p = String(pattern || '').toLowerCase().replace(/^\*\./, '').replace(/^\./, '').replace(/\.$/, '');
  if (!p) return false;
  return h === p || h.endsWith('.' + p);
}

/** 单条规则是否适用于该 URL。fallback 规则无条件适用。 */
function ruleApplies(rule, parsed) {
  if (rule.enabled === false) return false;
  if (rule.fallback) return true;
  const m = rule.match || {};
  if (!m.hosts.length && !m.pathPattern && !m.urlPattern) return false;
  if (m.hosts.length && !m.hosts.some((p) => hostMatches(parsed.hostname, p))) return false;
  if (m.pathPattern && !safeTest(m.pathPattern, parsed.pathname, m.pathFlags)) return false;
  if (m.urlPattern && !safeTest(m.urlPattern, parsed.toString(), m.urlFlags)) return false;
  return true;
}

/** 找到第一条匹配该 URL 的启用规则（按 priority 降序）。 */
function matchRule(url, opts = {}) {
  let parsed;
  try {
    parsed = new URL(String(url || '').trim());
  } catch (_) {
    return null;
  }
  for (const rule of RULES) {
    if (ruleApplies(rule, parsed)) return rule;
  }
  return null;
}

/** 列出所有适用于该 URL 的启用规则（按 priority 降序）——供统一引擎逐条尝试。 */
function listApplicable(url) {
  let parsed;
  try {
    parsed = new URL(String(url || '').trim());
  } catch (_) {
    return [];
  }
  return RULES.filter((r) => ruleApplies(r, parsed));
}

function safeTest(pattern, text, flags) {
  try {
    return new RegExp(pattern, flags || 'i').test(String(text || ''));
  } catch (_) {
    return false;
  }
}

// ---------------------------------------------------------------------------
// 抽取器（extractor）：把字符串 / HTML 变成值
// ---------------------------------------------------------------------------
function asExtractor(spec) {
  if (spec == null) return null;
  if (typeof spec === 'string') return { type: 'regex', pattern: spec };
  if (Array.isArray(spec)) return { type: 'first', of: spec };
  if (typeof spec !== 'object') return null;
  return spec;
}

/**
 * 执行一个抽取器（异步：支持 http 抽取器发起请求后再抽取响应）。
 * @param spec  抽取器规格
 * @param ctx   { html, base, url, vars }
 * @param H     helpers（decodeEntities / cleanText / unescapeJsUrl / normalizeImageUrl / fetchText ...）
 * @returns Promise<string | string[] | null>
 */
async function extractValue(spec, ctx, H) {
  const s = asExtractor(spec);
  if (!s) return null;
  const html = String(ctx.html || '');
  let value = null;

  switch (s.type) {
    case 'const': {
      value = s.value == null ? '' : String(s.value);
      break;
    }
    case 'regex': {
      const m = safeExec(s.pattern, html, s.flags || 'i');
      if (!m) return null;
      value = pickGroup(m, s.group);
      break;
    }
    case 'regexAll': {
      const all = safeExecAll(s.pattern, html, s.flags || 'gi', s.limit || 200);
      value = all.map((m) => pickGroup(m, s.group));
      break;
    }
    case 'meta': {
      const metaRe = /<meta\b[^>]*>/gi;
      let m;
      const out = [];
      while ((m = metaRe.exec(html))) {
        const attrs = parseAttrsLight(m[0]);
        const key = String(attrs.name || attrs.property || attrs.itemprop || '').toLowerCase();
        if (key === String(s.name || '').toLowerCase()) {
          out.push(String(attrs[s.attr || 'content'] || ''));
        }
      }
      value = s.all ? out : out[0] || null;
      break;
    }
    case 'attr': {
      const tags = safeExecAll(s.tagPattern || '<[a-zA-Z][^>]*>', html, 'gi', s.limit || 200);
      const out = [];
      for (const m of tags) {
        const attrs = parseAttrsLight(m[0]);
        const v = attrs[String(s.attr || 'src').toLowerCase()];
        if (v != null && v !== '') out.push(String(v));
      }
      value = s.all ? out : out[0] || null;
      break;
    }
    case 'json': {
      // 优先用 ctx.json（loadJsonApi 已解析好的单条记录对象，供对记录字段按路径取值）；
      // 否则从 spec.json / spec.jsonPattern / 页面 html 里解析。
      if (s.json == null && s.jsonPattern == null && ctx && ctx.json && typeof ctx.json === 'object') {
        value = jsonPathValue(ctx.json, s.path);
      } else {
        value = extractFromJson(s, html);
      }
      break;
    }
    case 'var': {
      // 从 `var NAME = {...};` / `NAME = [...]` 里抓取字面量并解析
      const re = new RegExp(
        '(?:var\\s+|let\\s+|const\\s+|window\\.)?' + escapeRe(s.name || '') + '\\s*=\\s*([\\{\\[][\\s\\S]*?)[;\\n]',
        'i'
      );
      const m = re.exec(html);
      value = m ? extractFromJson({ json: m[1], path: s.path }, '') : null;
      break;
    }
    case 'http': {
      // 通用「请求后再抽取」：用抽取器组合出请求地址（如 join/const/regex），
      // 以 GET/POST 请求接口后，把响应文本当作 html 交给 then 子抽取器（如 json）。
      // 典型场景：详情页静态 HTML 无直链，播放地址需 POST 站点 JSON 接口才能拿到。
      value = await extractViaHttp(s, ctx, H);
      break;
    }
    case 'first': {
      for (const sub of s.of || []) {
        const v = await extractValue(sub, ctx, H);
        if (v !== null && v !== undefined && v !== '' && !(Array.isArray(v) && !v.length)) {
          value = v;
          break;
        }
      }
      if (value === null || value === undefined) return null;
      break;
    }
    case 'join': {
      const parts = [];
      for (const sub of s.of || []) {
        const v = await extractValue(sub, ctx, H);
        if (v != null && v !== '') parts.push(v);
      }
      value = parts.join(s.sep || '');
      break;
    }
    default:
      return null;
  }

  if (value === null || value === undefined) return null;
  return applyTransforms(value, s.transform, ctx, H, s);
}

function safeExec(pattern, text, flags) {
  try {
    return new RegExp(pattern, flags || 'i').exec(String(text || ''));
  } catch (_) {
    return null;
  }
}

function safeExecAll(pattern, text, flags, limit) {
  try {
    const re = new RegExp(pattern, flags || 'gi');
    const out = [];
    let m;
    let guard = 0;
    while ((m = re.exec(String(text || ''))) && out.length < limit && guard++ < 100000) {
      out.push(m);
      if (m[0] === '' && !re.global) break;
    }
    return out;
  } catch (_) {
    return [];
  }
}

function pickGroup(match, group) {
  if (group === undefined || group === null) return match[0] || '';
  return match[group] != null ? match[group] : match[0] || '';
}

function escapeRe(s) {
  return String(s || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 极简标签属性解析（与 scraper 的 parseAttrs 行为一致，避免耦合）。 */
function parseAttrsLight(tag) {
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

/** http 抽取器：发起 GET/POST 请求并把响应文本交给 then 子抽取器。 */
async function extractViaHttp(s, ctx, H) {
  if (!H.fetchText) return null;
  let url = await extractValue(s.url, ctx, H);
  if (Array.isArray(url)) url = url[0];
  url = String(url || '').trim();
  if (!/^https?:\/\//i.test(url)) return null;
  const reqOpts = {};
  if (s.method) reqOpts.method = String(s.method).toUpperCase();
  if (s.timeoutMs) reqOpts.timeoutMs = Number(s.timeoutMs);
  if (s.body != null && s.body !== '') {
    reqOpts.body = typeof s.body === 'string' ? s.body : JSON.stringify(s.body);
  }
  if (s.headers && typeof s.headers === 'object') {
    reqOpts.headers =
      typeof s.headers.type === 'string' ? await extractValue(s.headers, ctx, H) : s.headers;
  }
  let text = '';
  try {
    text = await Promise.resolve(H.fetchText(url, reqOpts));
  } catch (_) {
    return null;
  }
  text = String(text == null ? '' : text);
  if (!text) return null;
  const subCtx = Object.assign({}, ctx, { html: text });
  const then = s.then || { type: 'regex', pattern: '([\\s\\S]+)', group: 1 };
  const v = await extractValue(then, subCtx, H);
  if (v === null || v === undefined) return null;
  return v;
}

/** 按点分路径从已解析的对象里取值；对象/数组值序列化为 JSON 字符串。 */
function jsonPathValue(obj, path) {
  let cur = obj;
  const p = String(path || '').trim();
  if (p) {
    for (const seg of p.split('.')) {
      if (cur == null) return null;
      cur = cur[seg];
    }
  }
  if (cur == null) return null;
  return typeof cur === 'object' ? JSON.stringify(cur) : String(cur);
}

/** 从一段 HTML/JS 里找 JSON 字面量并按点分路径取值；不给 jsonPattern 时按整段文本解析 JSON。 */
function extractFromJson(spec, html) {
  let obj = null;
  if (spec.json != null) {
    try {
      obj = JSON.parse(spec.json);
    } catch (_) {
      return null;
    }
  } else if (spec.jsonPattern) {
    const m = safeExec(spec.jsonPattern, html, 'i');
    if (!m) return null;
    try {
      obj = JSON.parse(m[1] != null ? m[1] : m[0]);
    } catch (_) {
      return null;
    }
  } else {
    // 整段文本本身就是一个 JSON（如接口响应）
    try {
      obj = JSON.parse(String(html || '').trim());
    } catch (_) {
      return null;
    }
  }
  if (obj == null) return null;
  const path = String(spec.path || '').trim();
  if (!path) return typeof obj === 'object' ? JSON.stringify(obj) : String(obj);
  let cur = obj;
  for (const seg of path.split('.')) {
    if (cur == null) return null;
    cur = cur[seg];
  }
  if (cur == null) return null;
  return typeof cur === 'object' ? JSON.stringify(cur) : String(cur);
}

function applyTransforms(value, transforms, ctx, H, spec) {
  const list = Array.isArray(transforms) ? transforms : transforms ? [transforms] : [];
  const isArray = Array.isArray(value);
  const wholeArrayOps = new Set(['dedupe', 'compact', 'filterVideo', 'filterImage', 'join']);

  let v = value;
  for (const t of list) {
    if (wholeArrayOps.has(t)) {
      let arr = Array.isArray(v) ? v : [v];
      if (t === 'dedupe') arr = dedupe(arr);
      else if (t === 'compact') arr = arr.filter((x) => x != null && x !== '');
      else if (t === 'filterVideo') arr = arr.filter((x) => VIDEO_EXT_RE.test(String(x).split('?')[0]));
      else if (t === 'filterImage') arr = arr.filter((x) => IMAGE_EXT_RE.test(String(x).split('?')[0]));
      else if (t === 'join') v = arr.join(spec.joinSep || ',');
      if (t !== 'join') v = arr;
      continue;
    }
    if (isArray && Array.isArray(v)) {
      v = v.map((x) => transformOne(x, t, ctx, H, spec));
    } else {
      v = transformOne(v, t, ctx, H, spec);
    }
  }
  return v;
}

function transformOne(x, t, ctx, H, spec) {
  let s = x == null ? '' : String(x);
  switch (t) {
    case 'url': {
      const base = spec.baseOverride || ctx.base || '';
      if (!s) return '';
      if (s.startsWith('//')) s = 'https:' + s;
      try {
        return new URL(s, base).toString();
      } catch (_) {
        return s;
      }
    }
    case 'text':
      return H.cleanText ? H.cleanText(s) : s.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
    case 'decode':
      return H.decodeEntities ? H.decodeEntities(s) : s;
    case 'unescapeJs':
      return H.unescapeJsUrl
        ? H.unescapeJsUrl(s)
        : s.replace(/\\u002[fF]/g, '/').replace(/\\\//g, '/').replace(/\\u0026/g, '&');
    case 'trim':
      return s.trim();
    case 'int': {
      const n = parseInt(s.replace(/[^\d-]/g, ''), 10);
      return Number.isFinite(n) ? n : 0;
    }
    case 'lower':
      return s.toLowerCase();
    case 'upper':
      return s.toUpperCase();
    case 'basename':
      return s.split('?')[0].split('#')[0].split('/').filter(Boolean).pop() || '';
    case 'prefix':
      return String(spec.prefix || '') + s;
    case 'suffix':
      return s + String(spec.suffix || '');
    case 'replace':
      try {
        return s.replace(new RegExp(spec.from || '', spec.replaceFlags || 'g'), spec.to || '');
      } catch (_) {
        return s;
      }
    default:
      return s;
  }
}

const VIDEO_EXT_RE = /\.(m3u8|mp4|webm|mov|m4v|flv)(\?|#|$)/i;
const IMAGE_EXT_RE = /\.(jpe?g|png|gif|webp|bmp|avif|heic)(\?|#|$)/i;

function dedupe(arr) {
  const seen = new Set();
  const out = [];
  for (const x of arr) {
    const k = String(x);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(x);
  }
  return out;
}

// ---------------------------------------------------------------------------
// 策略执行（strategy）
// ---------------------------------------------------------------------------
function inferMediaType(url) {
  return /\.(m3u8)(\?|#|$)/i.test(String(url || '')) ? 'hls' : 'video';
}

/**
 * 执行一个策略，返回与 analyzeSitePage 一致的结果对象，或 null。
 * ctx: { html, base, url, opts, vars }
 * H:   helpers
 */
async function applyStrategy(strategy, ctx, H) {
  const st = asExtractor(strategy) && typeof strategy === 'object' ? strategy : null;
  if (!st) return null;

  switch (st.type) {
    case 'media':
      return emitMedia(st, ctx, H);
    case 'shua':
      return emitShua(st, ctx, H);
    case 'list':
      return emitList(st, ctx, H);
    case 'gallery':
      return emitGallery(st, ctx, H);
    case 'follow':
      return applyFollow(st, ctx, H);
    case 'builtin':
      // 内置嗅探策略：把原有 analyzeSitePage 的通用逻辑作为一条「兜底规则」纳入统一引擎。
      // 具体函数由调用方通过 H.builtinAnalyze 注入，引擎保持零外部依赖。
      return H.builtinAnalyze ? H.builtinAnalyze(ctx.page, ctx.opts, ctx.url) : null;
    default:
      return null;
  }
}

async function emitMedia(st, ctx, H) {
  const playUrl = firstString(await extractValue(st.playUrl, ctx, H));
  if (!playUrl) return null;
  const mt = firstString(await extractValue(st.mediaType, ctx, H)) || inferMediaType(playUrl);
  const title = firstString(await extractValue(st.title, ctx, H)) || '';
  const cover = firstString(await extractValue(st.cover, ctx, H)) || '';
  const images = toArray(await extractValue(st.images, ctx, H));
  return {
    kind: 'media',
    playUrl,
    mediaType: /hls|m3u8/i.test(mt) ? 'hls' : 'video',
    title,
    cover,
    images,
    finalUrl: ctx.base || ctx.url || '',
  };
}

/** 在给定上下文的 html 里按 entries 配置（block/url/title/cover/mediaType）抽取视频条目。 */
async function extractShuaEntries(item, ctx, H) {
  const entries = [];
  if (!item) return entries;
  const blocks = toArray(await extractValue(item.block, ctx, H));
  for (const block of blocks) {
    const bctx = Object.assign({}, ctx, { html: block });
    const url = firstString(await extractValue(item.url, bctx, H));
    if (!url) continue;
    entries.push({
      url,
      title: firstString(await extractValue(item.title, bctx, H)) || '',
      cover: firstString(await extractValue(item.cover, bctx, H)) || '',
      mediaType: firstString(await extractValue(item.mediaType, bctx, H)) || inferMediaType(url),
    });
  }
  return entries;
}

// 默认「下一页」链接抽取器：<link rel="next" href="...">（属性顺序不限，相对地址按当前页转绝对）
const DEFAULT_NEXT_LINK = {
  type: 'first',
  of: [
    {
      type: 'regex',
      pattern: '<link\\b[^>]*\\brel=["\']next["\'][^>]*\\bhref=["\']([^"\']+)["\']',
      group: 1,
    },
    {
      type: 'regex',
      pattern: '<link\\b[^>]*\\bhref=["\']([^"\']+)["\'][^>]*\\brel=["\']next["\']',
      group: 1,
    },
  ],
  transform: ['decode', 'url'],
};

/**
 * HTML 分页连续播放（如 WordPress 竖屏 feed：每页 5 条视频 + <link rel="next" href="/page/2/">）。
 * 先抽当前页条目，再沿「下一页」链接逐页抓取并抽取（条目用 pages.entries 或策略顶层 entries 配置），
 * 跨页按去查询串 URL 去重；无下一页 / 连续 stopEmpty 页没有新条目 / 达到 max 页即停止。
 */
async function loadPagedHtml(pages, fallbackEntries, ctx, H) {
  const out = [];
  const seen = new Set();
  const item = pages.entries || fallbackEntries;
  if (!item) return out;
  const max = Math.max(1, Math.min(50, Number(pages.max) || 10));
  const maxEntries = Number(pages.maxEntries) || 1500;
  const stopEmpty = Math.max(1, Number(pages.stopEmpty) || 2);
  const nextSpec = pages.next || DEFAULT_NEXT_LINK;

  let html = String(ctx.html || '');
  let pageUrl = ctx.base || ctx.url || '';
  let emptyStreak = 0;
  const visited = new Set();
  if (pageUrl) visited.add(pageUrl);

  for (let i = 0; i < max && out.length < maxEntries; i++) {
    const pageCtx = Object.assign({}, ctx, { html, base: pageUrl, url: pageUrl });
    const items = await extractShuaEntries(item, pageCtx, H);
    let added = 0;
    for (const e of items) {
      if (out.length >= maxEntries) break;
      const key = e.url.split('?')[0]; // 跨页同一视频带不同查询串（签名/时间戳）时按去参数去重
      if (!key || seen.has(key)) continue;
      seen.add(key);
      out.push(e);
      added++;
    }
    if (added === 0) {
      emptyStreak++;
      // 当前页本身就没有视频（如纯图片帖）：不是视频 feed，直接返回空交给后续策略/兜底，不必再翻下一页
      if (i === 0 || emptyStreak >= stopEmpty) break;
    } else {
      emptyStreak = 0;
    }
    if (!H.fetchText || i + 1 >= max) break;
    let next = await extractValue(nextSpec, pageCtx, H);
    if (Array.isArray(next)) next = next[0] || '';
    next = String(next || '').trim();
    if (!/^https?:\/\//i.test(next) || visited.has(next)) break;
    visited.add(next);
    const nextHtml = await Promise.resolve(
      H.fetchText(next, Object.assign({}, pages.fetch, ctx.fetchOpts))
    ).catch(() => '');
    if (!nextHtml) break;
    html = nextHtml;
    pageUrl = next;
  }
  return out;
}

/** 多条可播视频（连续播放）。支持 api（JSON 分页接口）、sequence（分块文本）、pages（HTML 分页）与 entries（块抽取）。 */
async function emitShua(st, ctx, H) {
  let entries = [];

  if (st.api) {
    // 站点真实数据源是 JSON 分页接口（如 ?page=N），SSR 首屏通常只给几条，翻页才能连续播放。
    entries = await loadJsonApi(st.api, ctx, H);
  } else if (st.sequence) {
    entries = await loadSequence(st.sequence, ctx, H);
  } else if (st.pages) {
    // HTML 分页 feed：当前页 + 沿「下一页」链接逐页抓取合并（跨页去重）
    entries = await loadPagedHtml(st.pages, st.entries, ctx, H);
  } else if (st.entries) {
    entries = await extractShuaEntries(st.entries, ctx, H);
  }

  entries = entries.filter((e) => e && e.url).slice(0, st.maxEntries || 3000);
  if (!entries.length) return null;
  return { kind: 'shua', title: firstString(await extractValue(st.title, ctx, H)) || '', entries, pages: 1 };
}

/**
 * JSON 分页接口作为连续播放来源（如 91porna /melonshort/list?page=N）。
 * 逐页请求接口 → 用 listPath 定位数组 → 每项用 url/title/cover 抽取器取值 →
 * 依据 hasMorePath 判定是否继续翻页，直到无更多 or 达到 max 页 / 条目上限。
 *
 * spec:
 *   urlTemplate: 'https://host/list?page={n}&cate_id=0'  // {n} 替换为页码（start 起）
 *   idPattern: '/video/(\\d+)'   // 从 ctx.url 提取 id，供 {id} / {idParam} 使用（可选）
 *   // {id}       → 原始 id（无则空串）
 *   // {idParam}  → 有 id 时展开为 '&entry_id=<id>'，无 id 时为空串（用于可选查询参数，避免出现空的 &entry_id=）
 *   start / max / stopOnEmpty / hasMorePath / listPath
 *   url / title / cover / mediaType: 在「单条 JSON 对象文本」上执行的抽取器
 *     （可写 { type:'json', path:'video_url' }，对单条 JSON.parse 后按路径取值）
 */
async function loadJsonApi(spec, ctx, H) {
  const out = [];
  const seen = new Set();
  const templateUrl = String(spec.urlTemplate || '');
  if (!templateUrl || !H.fetchText) return out;
  const start = Number(spec.start) || 1;
  const max = Math.max(1, Math.min(200, Number(spec.max) || 5));
  const maxEntries = Number(spec.maxEntries) || Number(spec.max_items) || 1500;
  const listPath = String(spec.listPath || 'data.list');
  const hasMorePath = spec.hasMorePath != null ? String(spec.hasMorePath) : '';
  // {id}：从入口 URL（如 /melonshort/video/40594）里提取视频 id，用于让 feed 从该视频开始
  let entryId = '';
  if (spec.idPattern) {
    const mm = safeExec(spec.idPattern, String(ctx.url || ctx.base || ''), 'i');
    if (mm) entryId = String(pickGroup(mm, 1) || '');
  }

  const pickPath = (obj, path) => {
    let cur = obj;
    for (const seg of String(path || '').split('.')) {
      if (cur == null) return null;
      cur = cur[seg];
    }
    return cur;
  };

  for (let i = 0; i < max && out.length < maxEntries; i++) {
    const n = start + i;
    let url = templateUrl
      .replace(/\{n\}/g, String(n))
      .replace(/\{idParam\}/g, entryId ? `&entry_id=${entryId}` : '')
      .replace(/\{id\}/g, entryId);
    // 相对模板（以 / 开头）按当前页面 base 解析为绝对地址，便于单测把域名换成本地服务器
    if (!/^https?:\/\//i.test(url)) {
      try {
        url = new URL(url, ctx.base || ctx.url || '').toString();
      } catch (_) {
        break;
      }
    }
    if (!/^https?:\/\//i.test(url)) break;
    const text = await Promise.resolve(H.fetchText(url, Object.assign({}, spec.fetch, ctx.fetchOpts))).catch(() => '');
    let doc = null;
    try {
      doc = text ? JSON.parse(text) : null;
    } catch (_) {
      doc = null;
    }
    if (!doc) {
      if (spec.stopOnEmpty !== false) break;
      continue;
    }
    const arr = listPath ? pickPath(doc, listPath) : doc;
    const list = Array.isArray(arr) ? arr : [];
    if (!list.length) {
      if (spec.stopOnEmpty !== false) break;
      continue;
    }
    for (const raw of list) {
      if (out.length >= maxEntries) break;
      const rawText = typeof raw === 'string' ? raw : JSON.stringify(raw);
      // 单条记录：优先把已解析对象挂到 ctx.json，供 { type:'json', path } 抽取器直接按字段取值；
      // 同时保留 html=rawText，兼容用 regex 抽取器在原始 JSON 文本上匹配。
      let itemObj = null;
      if (raw && typeof raw === 'object') itemObj = raw;
      else if (typeof raw === 'string') {
        try { itemObj = JSON.parse(raw); } catch (_) { itemObj = null; }
      }
      const itemCtx = Object.assign({}, ctx, { html: rawText, json: itemObj });
      const v = firstString(await extractValue(spec.url, itemCtx, H));
      if (!v) continue;
      const key = v.split('?')[0]; // 同一条视频每页签名不同，按去参数后的地址去重
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        url: v,
        title: firstString(await extractValue(spec.title, itemCtx, H)) || '',
        cover: firstString(await extractValue(spec.cover, itemCtx, H)) || '',
        mediaType: firstString(await extractValue(spec.mediaType, itemCtx, H)) || inferMediaType(v),
      });
    }
    if (hasMorePath) {
      const more = pickPath(doc, hasMorePath);
      if (more === false || more === 0 || more === '0' || more === 'false') break;
    }
  }
  return out;
}

/** 分块文本序列：000001.txt / 000002.txt ... 每行一条视频路径。 */
async function loadSequence(seq, ctx, H) {
  const out = [];
  const seen = new Set();
  const pad = Number(seq.pad) || 6;
  const start = Number(seq.start) || 1;
  const max = Math.max(1, Math.min(60, Number(seq.max) || 8));
  const emptyStop = Math.max(1, Number(seq.emptyStop) || 3);
  const servers = (Array.isArray(seq.servers) ? seq.servers : []).map(String);
  let emptyStreak = 0;

  for (let i = 0; i < max && out.length < (seq.maxEntries || 1500) && emptyStreak < emptyStop; i++) {
    const n = start + i;
    const token = seq.pad ? String(n).padStart(pad, '0') : String(n);
    const templateUrl = String(seq.urlTemplate || '');
    const url = templateUrl.replace(/\{n\}/g, token).replace(/\{n0\}/g, String(n));
    if (!/^https?:\/\//i.test(url) || !H.fetchText) break;
    const text = await Promise.resolve(H.fetchText(url, Object.assign({}, seq.fetch, ctx.fetchOpts))).catch(() => '');
    const lines = String(text || '')
      .split(/\r?\n/)
      .map((x) => x.trim())
      .filter((x) => x && !x.startsWith('#'));
    if (!lines.length) {
      emptyStreak++;
      continue;
    }
    emptyStreak = 0;
    for (const line of lines) {
      const lctx = Object.assign({}, ctx, { html: line });
      let path = firstString(await extractValue(seq.lineUrl || seq.line, lctx, H)) || line;
      if (!path) continue;
      let full = '';
      if (/^https?:\/\//i.test(path)) {
        full = path;
      } else {
        const server = servers.length ? servers[0] : ctx.base || '';
        full = String(server).replace(/\/+$/, '') + '/' + String(path).replace(/^\/+/, '');
      }
      if (!VIDEO_EXT_RE.test(full.split('?')[0]) && !seq.allowAnyExt) continue;
      if (seen.has(full)) continue;
      seen.add(full);
      const clean = full.split('?')[0].split('#')[0].replace(/^\w+:\/\/[^/]+\//, '');
      out.push({
        url: full,
        title: firstString(await extractValue(seq.lineTitle, lctx, H)) || clean || 'video-' + out.length,
        cover: '',
        mediaType: inferMediaType(full),
      });
    }
  }
  return out;
}

async function emitList(st, ctx, H) {
  const item = st.items || {};
  const blocks = toArray(await extractValue(item.block, ctx, H));
  const entries = [];
  const seen = new Set();
  for (const block of blocks) {
    const bctx = Object.assign({}, ctx, { html: block });
    const url = firstString(await extractValue(item.url, bctx, H));
    if (!url || seen.has(url)) continue;
    seen.add(url);
    entries.push({
      url,
      title: firstString(await extractValue(item.title, bctx, H)) || '',
      cover: firstString(await extractValue(item.cover, bctx, H)) || '',
    });
  }
  if (!entries.length) return null;
  return {
    kind: 'listing',
    title: firstString(await extractValue(st.title, ctx, H)) || '',
    entries,
    pages: 1,
    listingType: st.listingType || 'video',
    pagination: st.pagination || null,
  };
}

async function emitGallery(st, ctx, H) {
  const images = toArray(await extractValue(st.images, ctx, H)).filter(Boolean);
  if (!images.length) return null;
  const cover = firstString(await extractValue(st.cover, ctx, H)) || images[0];
  return {
    kind: 'page',
    title: firstString(await extractValue(st.title, ctx, H)) || '',
    cover,
    images,
    finalUrl: ctx.base || ctx.url || '',
  };
}

/** 两阶段解析：先从当前页抽取若干入口 URL，抓取后对每个入口页执行 then 策略并合并结果。 */
async function applyFollow(st, ctx, H) {
  const urls = toArray(await extractValue(st.urls, ctx, H)).filter((u) => /^https?:\/\//i.test(u));
  if (!urls.length) return null;
  const limit = Math.max(1, Number(st.limit) || 1);
  const picked = dedupe(urls).slice(0, limit);
  const results = [];
  for (const u of picked) {
    if (!H.fetchText) break;
    const html = await Promise.resolve(H.fetchText(u, Object.assign({}, st.fetch, ctx.fetchOpts))).catch(() => '');
    if (!html) continue;
    const subCtx = Object.assign({}, ctx, { html, base: u, url: u });
    const r = await applyStrategy(st.then, subCtx, H);
    if (r) results.push(r);
  }
  if (!results.length) return null;
  return mergeResults(results, st.merge || 'auto');
}

function mergeResults(results, mode) {
  const kind = results[0].kind;
  if (mode === 'first' || kind === 'media' || kind === 'page') return results[0];
  if (kind === 'shua' || kind === 'listing') {
    const entries = [];
    const seen = new Set();
    for (const r of results) {
      for (const e of r.entries || []) {
        if (seen.has(e.url)) continue;
        seen.add(e.url);
        entries.push(e);
      }
    }
    return Object.assign({}, results[0], { entries, kind });
  }
  return results[0];
}

// ---------------------------------------------------------------------------
// 顶层入口
// ---------------------------------------------------------------------------
/**
 * 统一解析入口：遍历所有适用于该 URL 的规则（priority 降序），逐条尝试其 strategies，
 * 第一个产出结果的即返回。站点规则命中并成功后，优先级更低的兜底规则（builtin 嗅探）
 * 自然不会执行；若站点规则未命中或无结果，兜底规则继续工作。
 *
 * @param ctx  { html, base, url, opts, page }
 * @param H    helpers: { fetchText, builtinAnalyze, decodeEntities, cleanText, ... }
 * @returns 结果对象或 null
 */
async function resolve(ctx, H = {}) {
  const url = ctx.url || ctx.base || '';
  const rules = listApplicable(url);
  for (const rule of rules) {
    const fetchOpts = Object.assign({}, rule.fetch || {});
    const runCtx = Object.assign({}, ctx, { fetchOpts });
    for (const strategy of rule.strategies || []) {
      try {
        const result = await applyStrategy(strategy, runCtx, H);
        if (result) return Object.assign(result, { _ruleId: rule.id });
      } catch (_) {
        // 单条策略失败不影响后续策略与规则
      }
    }
  }
  return null;
}

// 兼容旧调用名
const tryResolve = resolve;

function firstString(v) {
  if (Array.isArray(v)) return v.length ? String(v[0]) : '';
  return v == null ? '' : String(v);
}

function toArray(v) {
  if (v == null) return [];
  return Array.isArray(v) ? v : [v];
}

module.exports = {
  // 规则注册 / 匹配
  registerRule,
  setRules,
  getRules,
  matchRule,
  listApplicable,
  normalizeRule,
  // 解析入口
  resolve,
  tryResolve, // 兼容别名
  applyStrategy,
  // 供单测使用
  extractValue,
  applyTransforms,
  inferMediaType,
  parseAttrsLight,
};
