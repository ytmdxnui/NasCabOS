'use strict';

/**
 * 服务端直取小文件（.torrent 种子等）——与浏览器走同一条出网线路。
 *
 * 背景：aria2 不会读取系统代理，境外/受限的 .torrent 直链常直接超时（表现为「下不动」）；
 * 而浏览器访问同一站点会走系统代理，很快。
 * 这里复用外链模块的代理解析（externalNetUtil：App 内自定义代理 > 环境变量 > Windows 系统代理）：
 *  - 有可用代理时优先代理，失败自动回退直连；无代理时纯直连；
 *  - 每个主机记住最近成功的路由（10 分钟），避免每次都重新试探失败线路；
 *  - 支持重定向、gzip/deflate/br 解压、大小上限与整体超时。
 */

const http = require('http');
const https = require('https');
const zlib = require('zlib');
const netUtil = require('../video/external_media/externalNetUtil');
const { HttpProxyAgent } = require('http-proxy-agent');
const { HttpsProxyAgent } = require('https-proxy-agent');

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const MAX_REDIRECTS = 5;
const ROUTE_TTL_MS = 10 * 60 * 1000;

// host -> { route: 'direct' | 'proxy', at }
const _routeCache = new Map();

function normalizeProxy(raw) {
  let s = String(raw || '').trim();
  if (!s) return '';
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = 'http://' + s;
  try {
    const u = new URL(s);
    if (!u.hostname) return '';
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    return s;
  } catch (_) {
    return '';
  }
}

function systemProxy() {
  try {
    return normalizeProxy(netUtil.getSystemProxyUrl() || '');
  } catch (_) {
    return '';
  }
}

function candidates(host, proxy) {
  if (!proxy) return ['direct'];
  const hit = _routeCache.get(host);
  if (hit && Date.now() - hit.at < ROUTE_TTL_MS) {
    return hit.route === 'direct' ? ['direct', 'proxy'] : ['proxy', 'direct'];
  }
  // 与浏览器一致：系统有代理时优先代理，失败再回退直连
  return ['proxy', 'direct'];
}

function rememberRoute(host, route) {
  if (!host) return;
  _routeCache.set(host, { route, at: Date.now() });
}

function requestOnce(u, route, proxy, timeoutMs, maxBytes, cb) {
  const isHttps = u.protocol === 'https:';
  const proto = isHttps ? https : http;
  let agent;
  if (route === 'proxy') {
    try {
      agent = isHttps ? new HttpsProxyAgent(proxy) : new HttpProxyAgent(proxy);
    } catch (_) {
      agent = null;
    }
    if (!agent) return cb(new Error('bad_proxy'));
  }
  let done = false;
  const finish = (err, res) => {
    if (done) return;
    done = true;
    if (agent && agent.destroy) {
      try { agent.destroy(); } catch (_) {}
    }
    cb(err, res);
  };
  let req;
  try {
    req = proto.request(
      u,
      {
        method: 'GET',
        agent,
        timeout: timeoutMs,
        headers: {
          'User-Agent': UA,
          Accept: '*/*',
          'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
          'Accept-Encoding': 'gzip, deflate, br',
          Connection: 'close',
        },
      },
      res => {
        const code = Number(res.statusCode) || 0;
        if (code >= 300 && code < 400 && res.headers.location) {
          res.resume();
          return finish(null, { redirect: res.headers.location });
        }
        if (code < 200 || code >= 300) {
          res.resume();
          return finish(new Error('http_' + code));
        }
        const chunks = [];
        let size = 0;
        res.on('data', chunk => {
          if (done) return;
          size += chunk.length;
          if (size > maxBytes) {
            finish(new Error('too_large'));
            try { req.destroy(); } catch (_) {}
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          let buf = Buffer.concat(chunks);
          try {
            const enc = String(res.headers['content-encoding'] || '').toLowerCase();
            if (enc.includes('gzip')) buf = zlib.gunzipSync(buf);
            else if (enc.includes('br') && typeof zlib.brotliDecompressSync === 'function') {
              buf = zlib.brotliDecompressSync(buf);
            } else if (enc.includes('deflate')) {
              try { buf = zlib.inflateSync(buf); } catch (_) { buf = zlib.inflateRawSync(buf); }
            }
          } catch (_) {}
          finish(null, { buffer: buf });
        });
        res.on('error', e => finish(e));
      }
    );
  } catch (e) {
    return finish(e);
  }
  req.on('timeout', () => {
    try { req.destroy(new Error('timeout')); } catch (_) {}
  });
  req.on('error', e => finish(e));
  req.end();
}

/**
 * 拉取一个小文件（.torrent），返回 { buffer, finalUrl, viaProxy, proxy }。
 * @param {string} url http/https 地址
 * @param {object} opts { timeoutMs?, maxBytes?, proxy? }  proxy 为额外代理（如 download_proxy），
 *   仅在没有系统代理时作为兜底使用；系统代理存在时优先走系统代理（与浏览器一致）。
 */
function fetchTorrentBuffer(url, opts = {}) {
  const timeoutMs = Math.max(2000, Number(opts.timeoutMs) || 12000);
  const maxBytes = Math.max(1024, Number(opts.maxBytes) || 20 * 1024 * 1024);
  const proxy = systemProxy() || normalizeProxy(opts.proxy);
  const startedAt = Date.now();
  const deadline = startedAt + Math.max(timeoutMs * 3, 25000);

  return new Promise((resolve, reject) => {
    let current = String(url || '').trim();
    let redirects = 0;

    const step = () => {
      let u;
      try {
        u = new URL(current);
      } catch (_) {
        return reject(new Error('bad_url'));
      }
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return reject(new Error('bad_protocol'));
      const host = u.hostname.toLowerCase();
      const routes = candidates(host, proxy);
      let idx = 0;
      let lastErr = null;

      const tryNext = () => {
        if (Date.now() > deadline) return reject(lastErr || new Error('fetch_timeout'));
        if (idx >= routes.length) return reject(lastErr || new Error('fetch_failed'));
        const route = routes[idx++];
        const remain = Math.max(deadline - Date.now(), 2500);
        requestOnce(u, route, proxy, Math.min(timeoutMs, remain), maxBytes, (err, r) => {
          if (err || !r) {
            lastErr = err || new Error('fetch_failed');
            return tryNext();
          }
          if (r.redirect) {
            if (++redirects > MAX_REDIRECTS) return reject(new Error('too_many_redirects'));
            try {
              current = new URL(r.redirect, u).toString();
            } catch (_) {
              return reject(new Error('bad_redirect'));
            }
            return step();
          }
          rememberRoute(host, route);
          resolve({
            buffer: r.buffer,
            finalUrl: u.toString(),
            viaProxy: route === 'proxy',
            proxy: route === 'proxy' ? proxy : '',
          });
        });
      };
      tryNext();
    };
    step();
  });
}

module.exports = { fetchTorrentBuffer, normalizeProxy };
