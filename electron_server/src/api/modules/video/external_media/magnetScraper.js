'use strict';

/**
 * 磁力站解析器：从公开静态页面里提取 magnet 链接 / 磁力条目列表 / 详情图集。
 * 风格参考 u9a9 一类站点，但不绑定具体站点结构——能直接解析到 magnet 链接就用，
 * 否则退回「缩略图+标题」的列表页（点开详情页再取 magnet 与图片）。
 * 仅做公开静态页面解析，不执行 JS、不绕过签名/反爬（与 externalPageScraper 一致）。
 */

const scraper = require('./externalPageScraper');

const MAX_ENTRIES = 200;
const MAGNET_RE = /magnet:\?[^\s"'<>\\]+/gi;
const SIZE_RE = /(\d+(?:\.\d+)?)\s*(TB|TiB|GB|GiB|MB|MiB|KB|KiB|B)\b/i;

/** HTML 实体还原（复用 scraper，避免各写一套）。 */
function unescapeHtml(s) {
  try { return scraper.cleanText(String(s || '')); } catch (_) { return String(s || ''); }
}

/** 把 HTML 属性/文本里被转义的 magnet 还原成真实的 magnet URI（&amp; -> & 等）。 */
function decodeMagnet(raw) {
  let s = String(raw || '')
    .replace(/&amp;/gi, '&')
    .replace(/&#0*38;/g, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#0*39;|&apos;/gi, "'")
    .trim();
  // 去掉可能粘连的尾部标点
  s = s.replace(/[.,;)\]]+$/, '');
  return s;
}

/** 从 magnet URI 里取 infohash（btih 支持 40 位 hex 或 32 位 base32）。 */
function infohashFromMagnet(magnet) {
  const m = /xt=urn:btih:([a-zA-Z0-9]{32,40})/i.exec(String(magnet || ''));
  return m ? m[1] : '';
}

/** 从 magnet URI 里取 dn（display name）参数。 */
function dnFromMagnet(magnet) {
  const m = /[?&]dn=([^&]+)/i.exec(String(magnet || ''));
  if (!m) return '';
  try {
    return decodeURIComponent(m[1].replace(/\+/g, ' ')).trim();
  } catch (_) {
    return m[1].trim();
  }
}

/**
 * 从 magnet URI 里取「元数据直链」：xs= 指向 .torrent 文件（http/https/ftp），
 * as= / ws= 指向可直接下载的文件或 web seed。aria2 接入后优先用这些直链
 * 拉元数据，避免纯 DHT/peer 解析冷门种子时等几分钟。
 * 返回 { url, kind }：kind = 'metadata' | 'content'。
 */
function metadataLinkFromMagnet(magnet) {
  const s = String(magnet || '');
  for (const [key, kind] of [['xs', 'metadata'], ['as', 'content'], ['ws', 'content']]) {
    const m = new RegExp('[?&]' + key + '=([^&]+)', 'i').exec(s);
    if (!m) continue;
    let u = '';
    try { u = decodeURIComponent(m[1].replace(/\+/g, ' ')); } catch (_) { u = m[1]; }
    if (/^(https?|ftp):\/\//i.test(u.trim())) return { url: u.trim(), kind };
  }
  return null;
}

/**
 * 从详情页 HTML 里提取 .torrent 下载直链（http/https/ftp）。
 * 站点常见形态：<a href="/down/xxx.torrent">下载种子</a>，或 JS 里的 URL 字符串。
 * 返回去重后的绝对 URL 数组，供 aria2 直连下载元数据。
 */
function extractTorrentLinks(html, baseUrl) {
  const src = String(html || '');
  const out = [];
  const seen = new Set();
  const push = (raw) => {
    const s = decodeMagnet(raw);
    if (!/\.torrent(?:[?#].*)?$/i.test(s)) return;
    const abs = absUrl(s, baseUrl);
    if (!/^(https?|ftp):\/\//i.test(abs) || seen.has(abs)) return;
    seen.add(abs);
    out.push(abs);
  };
  const re = /<a\b[^>]*\bhref\s*=\s*(["'])([\s\S]*?)\1[^>]*>/gi;
  let m;
  while ((m = re.exec(src))) push(m[2]);
  // 内联脚本 / 纯文本里的 "....torrent"（解码后的 \" 边界）
  const inline = /["']((?:https?:|ftp:)?\/\/[^\s"'<>]+?\.torrent(?:[?#][^\s"'<>]*)?)["']/gi;
  while ((m = inline.exec(src))) push(m[1]);
  return out;
}

/** 标题是否是导航/垃圾（空、纯 URL、纯图片文件名、明显广告词）。 */
function looksJunkTitle(t) {
  const s = String(t || '').trim();
  if (!s) return true;
  if (/^(\/|\.\/|https?:\/\/|www\.)/i.test(s)) return true;
  if (s.length > 200) return true;
  // u9a9 一类站点的 magnet 锚点里只有图标 + "Magnet" 字样，不能当标题
  if (/^(magnet|download|torrent|download torrent|磁力|下载|种子)$/i.test(s)) return true;
  if (/^(首页|主页|登录|注册|更多|下一页|上一页|下载app|广告|点击下载|立即下载)$/i.test(s)) return true;
  return false;
}

/** 相对/协议相对链接转绝对 URL（失败返回空）。 */
function absUrl(href, baseUrl) {
  const h = String(href || '').trim();
  if (!h || /^(javascript:|mailto:|tel:|#)/i.test(h)) return '';
  try {
    return new URL(h.startsWith('//') ? 'https:' + h : h, baseUrl || 'http://localhost/').toString();
  } catch (_) {
    return '';
  }
}

/**
 * 表格型列表页（u9a9 等）的「行级元数据」：标题/详情页链接/体积都放在 magnet 锚点的兄弟 <td> 里，
 * magnet 锚点自身往往只有图标。按 infohash 建索引，回填给 extractMagnetEntries 的每条结果。
 * 纯静态解析，不绑定具体站点类名，凡 <tr> 内出现 magnet 的都可受益。
 */
function extractRowMeta(html, baseUrl) {
  const meta = new Map();
  const src = String(html || '');
  const rowRe = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
  let r;
  while ((r = rowRe.exec(src))) {
    const row = r[1];
    const anchors = [];
    const aRe = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
    let a;
    while ((a = aRe.exec(row))) {
      let attrs;
      try { attrs = scraper.parseAttrs('<a ' + a[1] + '>'); } catch (_) { attrs = {}; }
      anchors.push({
        href: String(attrs.href || ''),
        title: String(attrs.title || ''),
        text: unescapeHtml(a[2] || ''),
      });
    }
    // 本行的 magnet：优先锚点 href，其次行内纯文本
    let hash = '';
    for (const an of anchors) {
      const href = decodeMagnet(an.href);
      if (!/^magnet:/i.test(href)) continue;
      hash = infohashFromMagnet(href).toLowerCase();
      if (hash) break;
    }
    if (!hash) {
      const mt = /magnet:\?[^\s"'<>\\]+/i.exec(row);
      if (mt) hash = infohashFromMagnet(decodeMagnet(mt[0])).toLowerCase();
    }
    if (!hash) continue;

    let title = '';
    let detailUrl = '';
    let torrentUrl = '';
    let baseHost = '';
    try { baseHost = new URL(baseUrl || 'http://localhost/').hostname; } catch (_) {}
    for (const an of anchors) {
      const href = an.href.trim();
      if (/^magnet:/i.test(href) || /^(javascript:|mailto:|tel:|#)/i.test(href)) continue;
      // .torrent 直链是元数据补源入口，不当详情页/标题，但要按 infohash 留住
      if (/\.torrent(?:[?#]|$)/i.test(href)) {
        if (!torrentUrl) {
          const abs = absUrl(href, baseUrl);
          if (/^(https?|ftp):\/\//i.test(abs || '')) torrentUrl = abs;
        }
        continue;
      }
      if (/\.(jpe?g|png|gif|webp|avif)(\?|#|$)/i.test(href)) continue;
      const cand = unescapeHtml(an.title || '') || an.text;
      if (!looksJunkTitle(cand) && cand.trim().length > title.length) title = cand.trim();
      if (!detailUrl) {
        const abs = absUrl(href, baseUrl);
        try {
          // 详情页只取站内相对/同源链接，跳过行里的广告外链
          if (abs && new URL(abs).hostname === baseHost) detailUrl = abs;
        } catch (_) {}
      }
    }
    const size = findSizeNear(unescapeHtml(row));
    const prev = meta.get(hash);
    if (!prev || ((!prev.title || prev.title.length < title.length) && title)) {
      meta.set(hash, {
        title, detailUrl,
        size: size || (prev && prev.size) || '',
        torrentUrl: torrentUrl || (prev && prev.torrentUrl) || '',
      });
    } else if (torrentUrl && !prev.torrentUrl) {
      prev.torrentUrl = torrentUrl;
    }
  }
  return meta;
}

/** 在给定文本片段里找体积文本（best-effort）。返回原始字符串，如 "1.4 GB"。 */
function findSizeNear(text) {
  const m = SIZE_RE.exec(String(text || ''));
  return m ? `${m[1]} ${m[2]}`.replace(/\s+/, ' ') : '';
}

/**
 * 从一段 HTML 里提取磁力条目。
 * 优先识别 <a href="magnet:...">标题</a>；再扫描内联脚本/纯文本里的 magnet。
 * 返回 [{ title, magnet, infohash, size, detailUrl, cover }]，已按 infohash/magnet 去重。
 */
function extractMagnetEntries(html, baseUrl) {
  const src = String(html || '');
  const found = [];
  const seen = new Set();
  // u9a9 一类表格页：标题/体积/详情页在 magnet 锚点的兄弟单元格里，按 infohash 回填
  const rowMeta = extractRowMeta(html, baseUrl);

  const push = (magnetRaw, title, size) => {
    const magnet = decodeMagnet(magnetRaw);
    if (!/^magnet:\?/i.test(magnet)) return;
    const infohash = infohashFromMagnet(magnet);
    if (!infohash) return;
    const key = infohash.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    let t = unescapeHtml(title);
    if (looksJunkTitle(t)) t = dnFromMagnet(magnet);
    const rm = rowMeta.get(key);
    if (looksJunkTitle(t) && rm) t = rm.title;
    if (looksJunkTitle(t)) t = '';
    const metaLink = metadataLinkFromMagnet(magnet);
    found.push({
      title: t,
      magnet,
      infohash,
      size: size || (rm && rm.size) || '',
      detailUrl: (rm && rm.detailUrl) || '',
      // 元数据直链：magnet 自带 xs/as 优先，其次详情页同行的 .torrent 下载链接
      torrentUrl: (metaLink && metaLink.kind === 'metadata' ? metaLink.url : '') ||
        (rm && rm.torrentUrl) || '',
      cover: '',
    });
  };

  // 1) 锚点包裹的 magnet：<a href="magnet:....">标题</a>，尽量带上邻近体积文本
  const anchorRe = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  let m;
  let lastEnd = 0;
  while ((m = anchorRe.exec(src)) && found.length < MAX_ENTRIES * 2) {
    let attrs;
    try { attrs = scraper.parseAttrs('<a ' + m[1] + '>'); } catch (_) { attrs = {}; }
    const href = attrs.href || '';
    if (!/^magnet:/i.test(href.trim())) continue;
    const innerText = unescapeHtml(m[2] || '');
    // 体积常在锚点后一小段（列表行结构），取锚点结束后的窗口
    const after = src.slice(anchorRe.lastIndex, anchorRe.lastIndex + 200);
    const before = src.slice(Math.max(0, m.index - 120), m.index);
    const size = findSizeNear(after) || findSizeNear(before);
    push(href, attrs.title || innerText, size);
    lastEnd = anchorRe.lastIndex;
  }
  void lastEnd;

  // 2) 内联脚本 / 纯文本里的 magnet（anchor 之外）
  let mm;
  while ((mm = MAGNET_RE.exec(src)) && found.length < MAX_ENTRIES * 2) {
    push(mm[0], '', '');
  }

  return found.slice(0, MAX_ENTRIES);
}

/** 抓取并解码一个页面（静态抓取即可；失败返回 null）。 */
async function fetchHtml(url) {
  let res;
  try { res = await scraper.fetchRaw(url); } catch (_) { res = null; }
  if (!res || !res.body) return { html: '', finalUrl: url, ok: false };
  const ct = String((res.headers && res.headers['content-type']) || '').toLowerCase();
  if (ct.startsWith('image/')) return { html: '', finalUrl: res.finalUrl || url, ok: false, imageOnly: true, cover: res.finalUrl || url };
  const html = scraper.decodeBody(res);
  if (!html) return { html: '', finalUrl: res.finalUrl || url, ok: false };
  return { html, finalUrl: res.finalUrl || url, ok: true };
}

/**
 * 从图片列表里挑真正的正文图：跳过站点 UI 小图（同站 /image/a/*.gif、favicon、emoji 等）。
 * u9a9 一类站点的详情页把一排装饰 gif 放在正文大图前面，直接取 images[0] 会得到横幅占位图。
 */
function pickContentImage(images, baseUrl) {
  const list = Array.isArray(images) ? images : [];
  let host = '';
  try { host = new URL(baseUrl || 'http://localhost/').hostname; } catch (_) {}
  const score = (u) => {
    const url = String(u || '');
    let isSameHost = false;
    let path = url;
    try { const p = new URL(url); isSameHost = !host || p.hostname === host; path = p.pathname; } catch (_) {}
    // 装饰/统计 gif：同站 + /image/a/ 之类路径，或命中通用 junk 名
    if (/\.gif(\?|#|$)/i.test(path) && isSameHost && /^\/(image|images|img|static)\//i.test(path)) return 0;
    if (/(logo|icon|favicon|emoji|spacer|pixel|blank|loading|avatar)/i.test(path)) return 0;
    if (/\.(jpe?g|png|webp|avif)(\?|#|$)/i.test(path)) return 2;
    if (/\.gif(\?|#|$)/i.test(path)) return 1;
    return 1;
  };
  let best = '';
  let bestScore = 0;
  for (const u of list) {
    const s = score(u);
    if (s > bestScore) { bestScore = s; best = u; }
  }
  return best;
}

/**
 * 过滤详情页里的固定广告/统计图片，只保留正文图集。
 * 命中：站点装饰目录（/image/a/*.gif 等）、统计像素（histats/cnzz/谷歌统计）、
 * 以及 logo/icon/emoji/广告位等通用 junk 名。
 */
function filterDetailImages(images, baseUrl) {
  const list = Array.isArray(images) ? images : [];
  let host = '';
  try { host = new URL(baseUrl || 'http://localhost/').hostname; } catch (_) {}
  const kept = [];
  const seen = new Set();
  for (const raw of list) {
    const url = String(raw || '');
    if (!url || seen.has(url)) continue;
    let p;
    try { p = new URL(url, baseUrl || 'http://localhost/'); } catch (_) { continue; }
    const path = p.pathname || '';
    const h = (p.hostname || '').toLowerCase();
    // 统计/追踪像素域名
    if (/(histats|cnzz|google-analytics|googlesyndication|doubleclick|baidu\.com\/hm|umeng|51\.la)/i.test(h + path)) continue;
    // 站点装饰目录里的 gif（u9a9: /image/a/hgmj.gif 等固定广告横幅）
    const sameHost = !host || h === host;
    if (sameHost && /\.gif(\?|#|$)/i.test(path) && /^\/(image|images|img|static|assets?)\//i.test(path)) continue;
    // 通用 junk 名（含广告位常见命名）
    if (/(^|\/)(logo|icon|favicon|emoji|spacer|pixel|blank|loading|avatar|banner|ad[_/-]?|advert)/i.test(path)) continue;
    // 统计像素：1x1 gif（URL 上带尺寸线索）
    if (/(1x1|0x0|spacer)/i.test(path + p.search)) continue;
    seen.add(url);
    kept.push(url);
  }
  return kept;
}

function guessCoverFromHtml(html, baseUrl) {
  try {
    const parsed = scraper.parseHtml(html, baseUrl);
    const images = filterDetailImages(parsed.images || [], baseUrl);
    const cover = pickContentImage(images, baseUrl) || images[0] || '';
    return { cover, images, title: parsed.title || '' };
  } catch (_) {
    return { cover: '', images: [], title: '' };
  }
}

/**
 * 解析一个磁力列表/详情页。
 * 返回：
 *  - { kind:'magnet', entries:[{title,magnet,infohash,size,detailUrl,cover}], finalUrl }
 *  - { kind:'detail', entries:[{title,detailUrl,cover}], finalUrl }   // 磁力在详情页里，点开再取
 *  - { kind:'none', error }
 */
async function fetchMagnetListing(url) {
  if (!/^https?:\/\//i.test(String(url || ''))) return { kind: 'none', error: 'bad_url' };
  const page = await fetchHtml(url);
  if (page.imageOnly) return { kind: 'none', error: 'image_only' };
  if (!page.ok) return { kind: 'none', error: 'fetch_failed' };
  const { html, finalUrl } = page;

  const magnets = extractMagnetEntries(html, finalUrl);
  if (magnets.length) {
    // 尽力补封面（列表页往往整页共用一张 og:image，未必贴切，仅作缩略图兜底）
    const g = guessCoverFromHtml(html, finalUrl);
    const entries = magnets.map((e, i) => ({ ...e, cover: e.cover || (i === 0 ? g.cover : '') }));
    return { kind: 'magnet', entries, finalUrl };
  }

  // 退回「缩略图+标题」列表页：每条指向详情页
  let list = [];
  try { list = scraper.parseListing(html, finalUrl) || []; } catch (_) { list = []; }
  if (list.length) {
    const entries = [];
    const seen = new Set();
    for (const e of list) {
      if (!e || !e.url || seen.has(e.url)) continue;
      seen.add(e.url);
      entries.push({
        title: unescapeHtml(e.title) || '',
        detailUrl: e.url,
        cover: e.cover || '',
        magnet: '',
        infohash: '',
        size: '',
      });
      if (entries.length >= MAX_ENTRIES) break;
    }
    if (entries.length) return { kind: 'detail', entries, finalUrl };
  }
  return { kind: 'none', error: 'no_result' };
}

/** 构造搜索 URL 候选（u9a9 风格优先：?type=2&search=）*/
function buildSearchCandidates(sourceUrl, keyword) {
  const base = String(sourceUrl || '').trim();
  const kw = String(keyword || '').trim();
  if (!base || !kw) return [];
  const enc = encodeURIComponent(kw);
  // 1) 模板占位
  if (/\{(q|search|keyword|wd)\}/i.test(base)) {
    return [base.replace(/\{(q|search|keyword|wd)\}/gi, enc)];
  }
  const cands = [];
  const hasQuery = base.includes('?');
  const sep = hasQuery ? '&' : '?';
  // 2) 显式 type 参数（u9a9 等）：仅当用户地址里没有 type 时才补 type=2。
  //    注意 base 可能已带查询串（如 /?foo=bar），此时必须用 & 拼接，否则出现 "?foo=bar?type=2"。
  if (!/[?&]type=/i.test(base)) cands.push(`${base}${sep}type=2&search=${enc}`);
  else cands.push(`${base}${sep}search=${enc}`);
  // 3) 通用 search 参数兜底
  cands.push(`${base}${sep}search=${enc}`);
  // 去重
  return Array.from(new Set(cands.filter(Boolean)));
}

/**
 * 搜索磁力：按候选 URL 依次尝试，返回首个有结果的。
 * 返回 { kind, entries, searchedUrl, error }。
 */
async function searchMagnets(sourceUrl, keyword, opts = {}) {
  const candidates = Array.isArray(opts.candidates) && opts.candidates.length
    ? opts.candidates
    : buildSearchCandidates(sourceUrl, keyword);
  if (!candidates.length) return { kind: 'none', entries: [], searchedUrl: '', error: 'bad_input' };
  let lastErr = '';
  for (const u of candidates) {
    const r = await fetchMagnetListing(u);
    if (r.kind !== 'none' && r.entries && r.entries.length) {
      return { kind: r.kind, entries: r.entries, searchedUrl: r.finalUrl || u, error: '' };
    }
    lastErr = r.error || lastErr;
  }
  return { kind: 'none', entries: [], searchedUrl: candidates[0], error: lastErr || 'no_result' };
}

/** 把多个搜索源地址拆成去重后的 URL 列表（支持逗号 / 换行 / 分号分隔）。 */
function normalizeSources(input) {
  const list = Array.isArray(input) ? input : String(input || '').split(/[\r\n,;]+/);
  return Array.from(new Set(list.map(s => String(s || '').trim()).filter(Boolean)));
}

/**
 * 多源并发搜索：所有源同时发请求，聚合去重（按 infohash），先返回快的结果。
 * 单源失败不影响其它源；结果按「磁力条目优先、标题相关性」粗排。
 * 返回 { kind, entries, searchedUrl, sources:[{source,ok,count,error}] }。
 */
async function searchMagnetsMulti(sources, keyword, opts = {}) {
  const list = normalizeSources(sources);
  const kw = String(keyword || '').trim();
  if (!list.length || !kw) {
    return { kind: 'none', entries: [], searchedUrl: '', error: 'bad_input', sources: [] };
  }
  const timeoutMs = Math.max(3000, Math.min(Number(opts.timeoutMs) || 20000, 40000));
  const perSource = list.map(async (source) => {
    try {
      const r = await Promise.race([
        searchMagnets(source, kw),
        new Promise((resolve) => setTimeout(() => resolve({ kind: 'none', entries: [], error: 'timeout' }), timeoutMs)),
      ]);
      return { source, ok: !!(r && r.entries && r.entries.length), count: (r && r.entries) ? r.entries.length : 0, error: (r && r.error) || '', data: r };
    } catch (e) {
      return { source, ok: false, count: 0, error: e && e.message ? e.message : 'error', data: null };
    }
  });
  const settled = await Promise.all(perSource);
  const seen = new Set();
  const merged = [];
  const kwLower = kw.toLowerCase();
  for (const s of settled) {
    if (!s.data || !Array.isArray(s.data.entries)) continue;
    for (const e of s.data.entries) {
      if (!e) continue;
      const key = (e.infohash || infohashFromMagnet(e.magnet || '') || e.detailUrl || e.title || '').toLowerCase();
      if (key && seen.has(key)) continue;
      if (key) seen.add(key);
      merged.push({ ...e, source: s.source });
    }
  }
  // 简单相关度：标题包含关键词的排前，磁力已解析的排前
  merged.sort((a, b) => {
    const ai = (a.title || '').toLowerCase().includes(kwLower) ? 1 : 0;
    const bi = (b.title || '').toLowerCase().includes(kwLower) ? 1 : 0;
    if (ai !== bi) return bi - ai;
    const am = a.magnet ? 1 : 0;
    const bm = b.magnet ? 1 : 0;
    return bm - am;
  });
  const firstOk = settled.find(s => s.ok);
  return {
    kind: merged.length ? ((merged[0].magnet || merged.some(e => e.magnet)) ? 'magnet' : 'detail') : 'none',
    entries: merged,
    searchedUrl: firstOk ? ((firstOk.data && firstOk.data.searchedUrl) || firstOk.source) : (list[0] || ''),
    error: merged.length ? '' : (settled.map(s => s.error).find(Boolean) || 'no_result'),
    sources: settled.map(s => ({ source: s.source, ok: s.ok, count: s.count, error: s.error })),
  };
}

/**
 * 打开某条详情页：取图片（图集）+ 页面内的磁力链接。
 * 返回 { title, cover, images, magnets:[{title,magnet,infohash,size}], finalUrl }。
 */
async function fetchMagnetDetail(url) {
  if (!/^https?:\/\//i.test(String(url || ''))) {
    return { title: '', cover: '', images: [], magnets: [], finalUrl: url, error: 'bad_url' };
  }
  const page = await fetchHtml(url);
  if (page.imageOnly) {
    return { title: '', cover: page.cover || url, images: [page.cover || url], magnets: [], finalUrl: page.cover || url };
  }
  if (!page.ok) return { title: '', cover: '', images: [], magnets: [], finalUrl: url, error: 'fetch_failed' };
  const { html, finalUrl } = page;
  const g = guessCoverFromHtml(html, finalUrl);
  const magnets = extractMagnetEntries(html, finalUrl);
  // 页面级 .torrent 直链兜底：部分站点种子下载链接不在同一 <tr> 里，
  // 按出现顺序补给尚无直链的条目。注入侧会校验 infohash，错配不会生效。
  const pageTorrents = extractTorrentLinks(html, finalUrl);
  if (pageTorrents.length) {
    let cursor = 0;
    for (const e of magnets) {
      if (e.torrentUrl) continue;
      const ml = metadataLinkFromMagnet(e.magnet);
      if (ml && ml.kind === 'metadata') continue;
      if (cursor < pageTorrents.length) e.torrentUrl = pageTorrents[cursor++];
    }
  }
  return {
    title: g.title || '',
    cover: g.cover || '',
    images: g.images || [],
    magnets,
    torrentUrl: pageTorrents[0] || '',
    finalUrl,
  };
}

/**
 * 把「列表条目」补全为「可直接播放/下载的磁力条目」：
 *  - 已有 magnet 的条目原样保留；
 *  - 只有 detailUrl 的条目（磁力在详情页）并发抓取详情页，取第一枚 magnet + 封面/标题。
 * 返回 [{title,magnet,infohash,size,detailUrl,cover}]，过滤掉仍拿不到 magnet 的条目。
 */
async function resolveEntries(entries, opts = {}) {
  const limit = Math.min(Number(opts.limit) || 60, 120);
  const concurrency = Math.max(1, Math.min(Number(opts.concurrency) || 8, 16));
  const list = (Array.isArray(entries) ? entries : []).slice(0, limit);
  const out = [];
  let cursor = 0;
  const worker = async () => {
    while (true) {
      const i = cursor++;
      if (i >= list.length) return;
      const e = list[i];
      if (!e) continue;
      if (e.magnet) {
        out[i] = e;
        continue;
      }
      if (!e.detailUrl) continue;
      try {
        const d = await fetchMagnetDetail(e.detailUrl);
        const m = d.magnets && d.magnets[0];
        if (m && m.magnet) {
          out[i] = {
            title: e.title || d.title || m.title || '',
            magnet: m.magnet,
            infohash: m.infohash || infohashFromMagnet(m.magnet),
            size: e.size || m.size || '',
            detailUrl: e.detailUrl,
            torrentUrl: m.torrentUrl || d.torrentUrl || e.torrentUrl || '',
            cover: e.cover || d.cover || (d.images && d.images[0]) || '',
          };
        }
      } catch (_) {}
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, list.length || 1) }, worker));
  return out.filter(Boolean);
}

/**
 * 从列表页按 infohash 找到对应条目的详情页地址。
 * 供「详情」按钮在旧数据（入库时没保存 detail_url）上兜底使用。
 */
async function findDetailUrlByHash(listUrl, infohash) {
  const hash = String(infohash || '').trim().toLowerCase();
  if (!hash || !/^https?:\/\//i.test(String(listUrl || ''))) return '';
  try {
    const listing = await fetchMagnetListing(listUrl);
    const entries = (listing && listing.entries) || [];
    const hit = entries.find(e => e && String(e.infohash || '').toLowerCase() === hash);
    return (hit && hit.detailUrl) || '';
  } catch (_) {
    return '';
  }
}

module.exports = {
  findDetailUrlByHash,
  extractMagnetEntries,
  fetchMagnetListing,
  searchMagnets,
  searchMagnetsMulti,
  normalizeSources,
  fetchMagnetDetail,
  resolveEntries,
  buildSearchCandidates,
  infohashFromMagnet,
  dnFromMagnet,
  extractTorrentLinks,
  metadataLinkFromMagnet,
  extractRowMeta,
  pickContentImage,
  filterDetailImages,
};
