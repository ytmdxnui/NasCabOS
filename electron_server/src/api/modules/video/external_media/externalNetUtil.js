'use strict';

const { execFileSync } = require('child_process');
const { Agent: HttpAgent } = require('http');
const { Agent: HttpsAgent } = require('https');
const { HttpProxyAgent } = require('http-proxy-agent');
const { HttpsProxyAgent } = require('https-proxy-agent');

/**
 * 外链请求统一出网工具：
 * 许多站点（及本机网络环境）需要经由系统代理才能访问；Node 原生 http/https 不会自动读取系统代理，
 * 而 Electron 渲染窗口会走 Chromium 系统代理，因此会出现「页面能渲染、封面/分片直连失败」。
 * 这里按 环境变量 > Windows 系统代理 的顺序解析代理地址，并为请求返回对应 proxy agent。
 * 本机回环地址始终直连。
 *
 * 路由策略（可靠性关键）：
 *  - 默认优先直连，失败/被拦截时自动回退系统代理；显式配置了 HTTP(S)_PROXY 环境变量时优先代理；
 *  - 每个主机记住最近成功的路由（10 分钟），避免每次请求都重复试探：
 *    有些站点（如短视频播放 CDN）会封禁代理出口 IP，返回 403 或占位图，此时必须直连；
 *    另一些站点（如部分图片站）直连会被重置，必须走代理。
 */

let _cached = { at: 0, url: '' };
// 界面里手动配置的外链代理（external_media_proxy），优先级最高；空字符串表示未配置
let _customProxy = '';

/** 设置/清除自定义代理地址；会清空检测缓存与各主机路由记忆。 */
function setCustomProxy(raw) {
  _customProxy = _normalizeProxy(raw);
  _cached = { at: 0, url: '' };
  _routeCache.clear();
  _destroyProxyAgents();
  return _customProxy;
}

/** 代理地址变化时释放旧代理连接（避免旧代理的隧道连接一直占着） */
function _destroyProxyAgents() {
  try {
    for (const a of _proxyAgents.values()) {
      try { a.destroy(); } catch (_) {}
    }
  } catch (_) {}
  _proxyAgents.clear();
  _proxyAgentsKey = '';
}

function getCustomProxy() {
  return _customProxy;
}

/** 启动时从配置表恢复自定义代理（由 controller 在初始化时调用）。 */
function initCustomProxy(raw) {
  _customProxy = _normalizeProxy(raw);
  return _customProxy;
}

/** 同步自定义代理（仅值变化时更新并清空路由缓存，供多 worker 刷新配置使用）。 */
function syncCustomProxy(raw) {
  const next = _normalizeProxy(raw);
  if (next === _customProxy) return _customProxy;
  return setCustomProxy(next);
}

/** 当前生效的代理地址（自定义 > 环境变量 > Windows 系统代理），以及三处检测值，便于界面诊断。 */
function proxyStatus() {
  const envProxy = _normalizeProxy(_fromEnv());
  const systemProxy = process.platform === 'win32' ? _normalizeProxy(_fromWindowsRegistry()) : '';
  return {
    custom: _customProxy,
    env: envProxy,
    system: systemProxy,
    effective: _customProxy || envProxy || systemProxy,
  };
}

function _fromEnv() {
  const env = process.env || {};
  const keys = [
    'HTTPS_PROXY', 'https_proxy',
    'ALL_PROXY', 'all_proxy',
    'HTTP_PROXY', 'http_proxy',
  ];
  for (const k of keys) {
    const v = String(env[k] || '').trim();
    if (v) return v;
  }
  return '';
}

function _normalizeProxy(raw) {
  let s = String(raw || '').trim();
  if (!s) return '';
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = 'http://' + s;
  try {
    const u = new URL(s);
    if (!u.hostname) return '';
    return (u.toString().replace(/\/+$/, ''));
  } catch (_) {
    return '';
  }
}

function _fromWindowsRegistry() {
  if (process.platform !== 'win32') return '';
  try {
    const out = execFileSync(
      'reg',
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
      { encoding: 'utf8', timeout: 3000, windowsHide: true }
    );
    const en = /ProxyEnable\s+REG_DWORD\s+0x([0-9a-f]+)/i.exec(out);
    if (!en || parseInt(en[1], 16) !== 1) return '';
    const srv = /ProxyServer\s+REG_SZ\s+([^\r\n]+)/i.exec(out);
    if (!srv) return '';
    let raw = srv[1].trim();
    // 形如 "http=127.0.0.1:7890;https=127.0.0.1:7890"
    if (raw.includes('=')) {
      const parts = {};
      for (const p of raw.split(';')) {
        const i = p.indexOf('=');
        if (i > 0) parts[p.slice(0, i).trim().toLowerCase()] = p.slice(i + 1).trim();
      }
      raw = parts.https || parts.http || parts.socks || Object.values(parts)[0] || '';
    }
    return _normalizeProxy(raw);
  } catch (_) {
    return '';
  }
}

function getSystemProxyUrl() {
  if (_customProxy) return _customProxy;
  const envProxy = _normalizeProxy(_fromEnv());
  if (envProxy) return envProxy;
  const now = Date.now();
  if (now - _cached.at < 60000) return _cached.url;
  const url = _fromWindowsRegistry();
  _cached = { at: now, url };
  return url;
}

function isLocalHost(hostname) {
  const h = String(hostname || '').toLowerCase();
  return h === 'localhost' || h === '::1' || h === '0.0.0.0' || /^127\./.test(h);
}

function _hostOf(targetUrl) {
  try {
    const u = targetUrl instanceof URL ? targetUrl : new URL(String(targetUrl || ''));
    return String(u.hostname || '').toLowerCase();
  } catch (_) {
    return '';
  }
}

const ROUTE_TTL_MS = 10 * 60 * 1000;
const _routeCache = new Map(); // hostname -> { route: 'direct'|'proxy', at }

// 外链代理/直连统一复用连接：浏览器播放 HLS 时一个视频有几十个分片请求，
// Node 默认 proxy agent 每次请求都新建 TCP + CONNECT 隧道 + TLS 握手（每条多 0.5~1.5s），
// 直连在旧版本 Node 上默认也是短连接；这里统一开启 keep-alive 并限制连接数。
const AGENT_OPTS = {
  keepAlive: true,
  keepAliveMsecs: 60000,
  // 拉满速度：单 host 并发连接从 64 提到 256（HLS 分片/图集图片可同时多条）
  maxSockets: 256,
  maxFreeSockets: 64,
  scheduling: 'lifo',
};
const _directHttpAgent = new HttpAgent(AGENT_OPTS);
const _directHttpsAgent = new HttpsAgent(AGENT_OPTS);
_directHttpAgent.on('error', () => {});
_directHttpsAgent.on('error', () => {});
const _proxyAgents = new Map();
let _proxyAgentsKey = '';

/** 该地址是否有可用的系统/环境代理（本机地址永远没有）。 */
function hasProxyFor(targetUrl) {
  const host = _hostOf(targetUrl);
  if (!host || isLocalHost(host)) return false;
  return !!getSystemProxyUrl();
}

/** 该主机的首选路由。配置了系统/环境代理时优先代理（与浏览器一致：直连境外 CDN 常被限速到几十 KB/s
 *  甚至挂起，代理线路才够流畅），代理被站点拦截/失败时自动回退直连；每个主机记住最近成功的路由。 */
function preferredRoute(targetUrl) {
  if (!hasProxyFor(targetUrl)) return 'direct';
  const host = _hostOf(targetUrl);
  const hit = _routeCache.get(host);
  if (hit && Date.now() - hit.at < ROUTE_TTL_MS) return hit.route;
  return 'proxy';
}

/** 路由失败后应回退到的另一条路由；没有可回退路由时返回 ''。 */
function alternateRoute(targetUrl, route) {
  if (!hasProxyFor(targetUrl)) return '';
  const r = route === 'proxy' ? 'direct' : 'proxy';
  return r;
}

function rememberRoute(targetUrl, route) {
  if (!hasProxyFor(targetUrl)) return;
  if (route !== 'direct' && route !== 'proxy') return;
  const host = _hostOf(targetUrl);
  if (!host) return;
  _routeCache.set(host, { route, at: Date.now() });
}

function forgetRoute(targetUrl) {
  const host = _hostOf(targetUrl);
  if (host) _routeCache.delete(host);
}

function getProxyAgentForUrl(targetUrl) {
  let u;
  try {
    u = targetUrl instanceof URL ? targetUrl : new URL(String(targetUrl || ''));
  } catch (_) {
    return undefined;
  }
  if (isLocalHost(u.hostname)) return undefined;
  const proxy = getSystemProxyUrl();
  if (!proxy) return undefined;
  const isHttp = u.protocol === 'http:';
  if (proxy !== _proxyAgentsKey) {
    _destroyProxyAgents();
    _proxyAgentsKey = proxy;
  }
  const key = (isHttp ? 'http|' : 'https|') + proxy;
  if (_proxyAgents.has(key)) return _proxyAgents.get(key);
  let agent;
  try {
    const Ctor = isHttp ? HttpProxyAgent : HttpsProxyAgent;
    agent = new Ctor(proxy, AGENT_OPTS);
    agent.on('error', () => {});
  } catch (_) {
    agent = undefined;
  }
  if (agent) _proxyAgents.set(key, agent);
  return agent;
}

/** 直连也走共享 keep-alive agent，避免每个分片/图片都重新建 TCP/TLS 连接。 */
function getDirectAgentForUrl(targetUrl) {
  let u;
  try {
    u = targetUrl instanceof URL ? targetUrl : new URL(String(targetUrl || ''));
  } catch (_) {
    return undefined;
  }
  return u.protocol === 'http:' ? _directHttpAgent : _directHttpsAgent;
}

/** 给 http/https request options 补充指定路由的 agent（direct 走直连 keep-alive，proxy 走代理 keep-alive）。 */
function requestOptionsForRoute(targetUrl, route) {
  const r = route === 'direct' || route === 'proxy' ? route : preferredRoute(targetUrl);
  if (r === 'direct') {
    const agent = getDirectAgentForUrl(targetUrl);
    return agent ? { agent } : {};
  }
  const agent = getProxyAgentForUrl(targetUrl);
  return agent ? { agent } : {};
}

/** 给 http/https request options 补充代理 agent（按路由缓存自动选择；无需代理时原样返回）。 */
function requestOptionsFor(targetUrl, extra = {}) {
  return Object.assign({}, extra, requestOptionsForRoute(targetUrl));
}

module.exports = {
  setCustomProxy,
  getCustomProxy,
  initCustomProxy,
  syncCustomProxy,
  proxyStatus,
  getSystemProxyUrl,
  getProxyAgentForUrl,
  requestOptionsFor,
  requestOptionsForRoute,
  preferredRoute,
  alternateRoute,
  rememberRoute,
  forgetRoute,
  hasProxyFor,
  isLocalHost,
};
