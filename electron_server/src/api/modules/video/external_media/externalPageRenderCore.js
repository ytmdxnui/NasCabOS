'use strict';

/**
 * 浏览器渲染内核（Electron 隐藏窗口）：
 * 把页面当作真实浏览器加载，等待 JS 执行完成 / 人机校验通过后，取回渲染后的 DOM HTML。
 * 仅作为静态抓取的兜底（静态失败、被盾、或页面是 JS 空壳时使用）；
 * 不注入脚本、不修改页面、不绕过登录/付费/权限，只读取浏览器正常可见的公开内容。
 */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const imageMime = require('./imageMime');
const MAX_HTML = 6 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 25000;
const DEFAULT_SETTLE_MS = 700;

const CHALLENGE_TITLE_RE =
  /^(just a moment|attention required|checking your browser|please wait|please stand by|请稍候|请稍等|安全验证|安全防御|工作量验证|人机验证|access denied|ddos-guard|verifying you are human|one more step|redirecting)/i;
const CHALLENGE_BODY_RE =
  /cf-browser-verification|cf_chl_opt|__cf_chl|cf-challenge|challenge-platform|challenge-running|cf-turnstile-wrapper|ddos-guard|__cdnlah|cdnlah_pow|pow\/verify/i;

function extractTitle(html) {
  const m = String(html || '').match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  return m ? m[1].replace(/\s+/g, ' ').trim() : '';
}

function isChallengeHtml(html, title) {
  const h = String(html || '');
  const t = title === undefined ? extractTitle(h) : String(title || '');
  if (t && CHALLENGE_TITLE_RE.test(t)) return true;
  if (h.length < 40000 && CHALLENGE_BODY_RE.test(h)) return true;
  return false;
}

function createRenderCore(electron, options = {}) {
  let win = null;

  // App 里配置的代理只注入到 Node 的 http/https 层，Electron 的 net.fetch / BrowserWindow
  // 不会自动使用它。这里把当前有效代理同步到本 Electron 会话，使渲染层与 Node 层走同一条
  // 出网线路；否则 NAS 上（系统层面无代理、代理只填在 App 里）列表/封面解析会直连失败。
  const PROXY_BYPASS = 'localhost,127.0.0.1,::1,[::1],<local>';
  let ses = null;
  try {
    ses = electron.session && electron.session.defaultSession;
  } catch (_) {
    ses = null;
  }
  let appliedProxy = undefined; // undefined=尚未设置过；''=已显式设为直连

  async function applyProxy(proxy) {
    if (!ses || typeof ses.setProxy !== 'function') return false;
    const rules = proxy ? String(proxy).trim() : '';
    if (rules === appliedProxy) return true;
    try {
      await ses.setProxy({
        proxyRules: rules || 'direct://',
        proxyBypassRules: PROXY_BYPASS,
      });
      appliedProxy = rules;
      return true;
    } catch (_) {
      return false;
    }
  }

  async function ensureProxy(explicitProxy) {
    let proxy = explicitProxy;
    if (proxy === undefined || proxy === null) {
      try { proxy = process.env.EXTERNAL_MEDIA_PROXY || ''; } catch (_) { proxy = ''; }
    }
    if (!proxy) {
      try {
        const netUtil = require('./externalNetUtil');
        proxy = netUtil.getSystemProxyUrl() || '';
      } catch (_) { proxy = ''; }
    }
    return applyProxy(proxy);
  }

  function disposeWindow() {
    if (win) {
      try {
        if (!win.isDestroyed()) win.destroy();
      } catch (_) {}
    }
    win = null;
  }

  function ensureWindow() {
    if (win && !win.isDestroyed()) return win;
    const { BrowserWindow } = electron;
    win = new BrowserWindow({
      show: false,
      width: 1280,
      height: 900,
      webPreferences: {
        backgroundThrottling: false,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webSecurity: true,
      },
    });
    try {
      win.webContents.setAudioMuted(true);
    } catch (_) {}
    try {
      win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    } catch (_) {}
    win.webContents.on('render-process-gone', () => {
      disposeWindow();
    });
    return win;
  }

  async function exec(w, code) {
    try {
      return await w.webContents.executeJavaScript(code, true);
    } catch (_) {
      return null;
    }
  }

  async function render(url, opts = {}) {
    await ensureProxy(opts && opts.proxy);
    let target = '';
    try {
      const u = new URL(String(url || '').trim());
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return { ok: false, error: 'invalid_url', html: '' };
      target = u.toString();
    } catch (_) {
      return { ok: false, error: 'invalid_url', html: '' };
    }
    const timeoutMs = Math.max(3000, Math.min(60000, Number(opts.timeoutMs) || DEFAULT_TIMEOUT_MS));
    const settleMs = Math.max(0, Math.min(5000, opts.settleMs === undefined ? DEFAULT_SETTLE_MS : Number(opts.settleMs) || 0));

    const w = ensureWindow();
    try {
      w.webContents.stop();
    } catch (_) {}

    let loadErr = '';
    // 不等待 loadURL 完成（did-finish-load 会被广告/慢图拖到十几秒），直接轮询 DOM 是否已可用
    w.webContents.loadURL(target).catch((e) => {
      loadErr = String((e && e.message) || e || '').slice(0, 300);
    });
    await sleep(120);

    const deadline = Date.now() + timeoutMs;
    let html = '';
    let title = '';
    let ready = '';
    let prevHtml = '';
    let goodSince = 0;
    while (Date.now() < deadline) {
      if (!win || win.isDestroyed()) {
        return { ok: false, error: 'renderer_crashed', html: '' };
      }
      html = (await exec(w, 'document.documentElement ? document.documentElement.outerHTML : ""')) || '';
      if (html.length > MAX_HTML) html = html.slice(0, MAX_HTML);
      title = extractTitle(html);
      ready = (await exec(w, 'document.readyState')) || '';
      if (!isChallengeHtml(html, title) && ready !== 'loading' && ready !== '' && html.length > 300) {
        if (!goodSince) goodSince = Date.now();
        // 连续两次读到相同 DOM，或 DOM 已可用超过 1.6s（页面有持续变动的广告/计时器），都认为可读取了
        if (html === prevHtml || Date.now() - goodSince >= 1600) break;
        prevHtml = html;
      } else {
        prevHtml = '';
        goodSince = 0;
      }
      await sleep(500);
    }

    if (!isChallengeHtml(html, title) && settleMs > 0) {
      await sleep(settleMs);
      const h2 = (await exec(w, 'document.documentElement ? document.documentElement.outerHTML : ""')) || '';
      if (h2 && h2.length >= html.length * 0.8) {
        html = h2.length > MAX_HTML ? h2.slice(0, MAX_HTML) : h2;
        title = extractTitle(html);
      }
    }

    let finalUrl = target;
    try {
      finalUrl = (win && !win.isDestroyed() && w.webContents.getURL()) || target;
    } catch (_) {}

    const challenge = isChallengeHtml(html, title);
    const ok = html.length > 300 && !challenge;
    let error = '';
    if (!ok) error = challenge ? 'bot_challenge' : loadErr || 'render_failed';
    return { ok, finalUrl, title, html: ok ? html : '', error };
  }

  /**
   * 用浏览器会话（Chromium 网络栈 + 共享 Cookie）抓取图片等资源：
   * 不少站点的图片 CDN 会拦截 Node 的 TLS 指纹（连接重置/工作量验证 492），
   * 必须先由隐藏窗口完成校验拿到 Cookie，再用同一会话的 net.fetch 拉取。
   * 返回 { ok, status, contentType, bodyBase64 }。
   */
  async function fetchResource(url, opts = {}) {
    await ensureProxy(opts && opts.proxy);
    const MAX_RESOURCE = 20 * 1024 * 1024;
    let target = '';
    try {
      const u = new URL(String(url || '').trim());
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return { ok: false, error: 'invalid_url' };
      target = u.toString();
    } catch (_) {
      return { ok: false, error: 'invalid_url' };
    }
    let net = null;
    let ses = null;
    try {
      net = electron.net;
      ses = electron.session && electron.session.defaultSession;
    } catch (_) {}
    if (!net || typeof net.fetch !== 'function') return { ok: false, error: 'net_unavailable' };
    const headers = {};
    if (opts && opts.referer) headers.Referer = String(opts.referer);
    if (opts && opts.accept) headers.Accept = String(opts.accept);
    const tryFetch = async () => {
      const res = await net.fetch(target, { headers });
      const ct = String(res.headers.get('content-type') || '').toLowerCase();
      const ab = await res.arrayBuffer();
      const buf = Buffer.from(ab);
      // 图床常把图片标成 binary/octet-stream 等别名，旧白名单会把真图判成非图片，
      // 进而触发下面的「渲染图片地址」兜底——浏览器会把图片当文件下载并弹「另存为」。
      // 这里统一用魔数 + 放宽后的类型白名单判断，并把 Content-Type 纠正为真实类型。
      const sniffed = imageMime.sniffImageMime(buf);
      const isImage = imageMime.isImageContentType(ct) || !!sniffed;
      if (res.status >= 200 && res.status < 300 && isImage && buf.length > 0 && buf.length <= MAX_RESOURCE) {
        return {
          ok: true,
          status: res.status,
          contentType: sniffed || imageMime.normalizeImageContentType(buf, ct),
          bodyBase64: buf.toString('base64'),
        };
      }
      return { ok: false, status: res.status, contentType: ct };
    };
    // 首次直接尝试（会话里已有校验 Cookie 时很快）
    let first = null;
    try {
      first = await tryFetch();
      if (first.ok) return first;
    } catch (_) {}
    // 未通过校验/被拦截：只在隐藏窗口里渲染来源页（HTML），绝不在浏览器里直接打开图片地址。
    // Chromium 打开 binary/octet-stream 图片会走下载器，弹出「另存为」并把图片下到客户端，
    // 这正是用户看到的「图片没走服务器缓存、一直弹下载」。图片本身始终由 net.fetch 服务端拉取。
    let challengePage = '';
    try {
      const ref = String((opts && opts.referer) || '').trim();
      if (/^https?:\/\//i.test(ref) && new URL(ref).origin === new URL(target).origin) {
        challengePage = ref;
      } else {
        challengePage = new URL(target).origin + '/';
      }
    } catch (_) {}
    if (!challengePage || challengePage === target) {
      try { challengePage = new URL(target).origin + '/'; } catch (_) { challengePage = ''; }
    }
    for (let i = 0; i < 3; i++) {
      try {
        await render(challengePage, { timeoutMs: 18000, settleMs: 600 });
      } catch (_) {}
      await sleep(400);
      try {
        const out = await tryFetch();
        if (out.ok) return out;
        first = out;
      } catch (e) {
        first = { ok: false, error: String((e && e.message) || e) };
      }
    }
    return Object.assign({ ok: false, error: 'fetch_failed' }, first || {});
  }

  const CHROME_UA =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
  const MAX_PAGE_BYTES = 5 * 1024 * 1024;

  /**
   * 用浏览器会话的 Chromium 网络栈直接抓取 HTML 页面（不渲染、不等待图片/广告）：
   * 很多站点会拦截 Node 的 TLS 指纹或要求会话 Cookie，但又不需要执行 JS；
   * 走 net.fetch 比隐藏窗口渲染快一个数量级，失败时再退回 render。
   * 返回 { ok, status, contentType, finalUrl, bodyBase64 }。
   */
  async function fetchPage(url, opts = {}) {
    await ensureProxy(opts && opts.proxy);
    let target = '';
    try {
      const u = new URL(String(url || '').trim());
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return { ok: false, error: 'invalid_url' };
      target = u.toString();
    } catch (_) {
      return { ok: false, error: 'invalid_url' };
    }
    let net = null;
    try {
      net = electron.net;
    } catch (_) {}
    if (!net || typeof net.fetch !== 'function') return { ok: false, error: 'net_unavailable' };
    const headers = {
      'User-Agent': CHROME_UA,
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    };
    if (opts && opts.referer) headers.Referer = String(opts.referer);
    const auth = opts && opts.auth;
    if (auth && (auth.user || auth.pass)) {
      headers.Authorization =
        'Basic ' + Buffer.from(String(auth.user || '') + ':' + String(auth.pass || ''), 'utf8').toString('base64');
    }
    const timeoutMs = Math.max(3000, Math.min(30000, Number(opts && opts.timeoutMs) || 12000));
    let timer = null;
    try {
      const req = net.fetch(target, { headers, redirect: 'follow' });
      const res = await Promise.race([
        req,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('timeout')), timeoutMs);
        }),
      ]);
      if (timer) clearTimeout(timer);
      const status = Number(res.status || 0);
      const ct = String(res.headers.get('content-type') || '').toLowerCase();
      const finalUrl = String(res.url || target);
      if (status < 200 || status >= 300) {
        try { await res.body?.cancel?.(); } catch (_) {}
        return { ok: false, status, contentType: ct, finalUrl };
      }
      const isText =
        !ct ||
        ct.includes('html') ||
        ct.includes('xml') ||
        ct.includes('text/plain') ||
        ct.includes('json');
      if (!isText) {
        try { await res.body?.cancel?.(); } catch (_) {}
        return { ok: false, status, contentType: ct, finalUrl, error: 'unsupported_content_type' };
      }
      const ab = await res.arrayBuffer();
      const buf = Buffer.from(ab);
      if (buf.length === 0 || buf.length > MAX_PAGE_BYTES) {
        return { ok: false, status, contentType: ct, finalUrl, error: 'size_limit' };
      }
      return { ok: true, status, contentType: ct, finalUrl, bodyBase64: buf.toString('base64') };
    } catch (e) {
      if (timer) clearTimeout(timer);
      return { ok: false, error: String((e && e.message) || e) };
    }
  }

  return { render, close: disposeWindow, fetchResource, fetchPage };
}

module.exports = { createRenderCore, isChallengeHtml, extractTitle };
