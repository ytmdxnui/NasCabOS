'use strict';

/**
 * 外链页面渲染会话：对外只暴露 createRenderSession() -> { render(url, opts), close() }。
 * 两种运行形态：
 *  - 生产（Electron 主进程内直接 require('electron') 可用）：在当前进程用隐藏窗口渲染；
 *  - 开发/测试端（服务以 ELECTRON_RUN_AS_NODE 纯 Node 模式运行）：另起 Electron 子进程渲染（本机临时 HTTP 端口通信）。
 * 一个会话内复用同一个窗口（保留 Cookie / 校验通过状态），翻页时后续页渲染更快。
 */

const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const { createRenderCore } = require('./externalPageRenderCore');
const externalNetUtil = require('./externalNetUtil');

/** 取当前有效代理，随每次渲染请求传给子进程；改为显式直连时返回 ''，未配置时返回 undefined（让子进程自行判断）。 */
function currentProxyForChild() {
  try {
    return externalNetUtil.getSystemProxyUrl() || '';
  } catch (_) {
    return '';
  }
}

/** 给渲染 opts 注入当前代理（子进程渲染层据此设置 Electron 会话代理）。 */
function withProxy(opts) {
  const o = Object.assign({}, opts || {});
  o.proxy = currentProxyForChild();
  return o;
}

function loadElectronInProcess() {
  try {
    // eslint-disable-next-line global-require
    const e = require('electron');
    if (e && typeof e === 'object' && e.app && e.BrowserWindow) return e;
  } catch (_) {}
  return null;
}

const IN_PROCESS = loadElectronInProcess();
const DEFAULT_TIMEOUT_MS = 25000;

function createInProcessSession() {
  const core = createRenderCore(IN_PROCESS);
  let chain = Promise.resolve();
  return {
    kind: 'in-process',
    render(url, opts = {}) {
      const run = async () => {
        try {
          if (!IN_PROCESS.app.isReady()) {
            await Promise.race([IN_PROCESS.app.whenReady(), new Promise((r) => setTimeout(r, 3000))]);
          }
        } catch (_) {}
        try {
          return await core.render(url, Object.assign({ timeoutMs: DEFAULT_TIMEOUT_MS }, opts));
        } catch (e) {
          return { ok: false, error: String((e && e.message) || e), html: '' };
        }
      };
      const p = chain.then(run);
      chain = p.catch(() => {});
      return p;
    },
    fetchResource(url, opts = {}) {
      const run = async () => {
        try {
          if (!IN_PROCESS.app.isReady()) {
            await Promise.race([IN_PROCESS.app.whenReady(), new Promise((r) => setTimeout(r, 3000))]);
          }
        } catch (_) {}
        try {
          return await core.fetchResource(url, opts);
        } catch (e) {
          return { ok: false, error: String((e && e.message) || e) };
        }
      };
      const p = chain.then(run);
      chain = p.catch(() => {});
      return p;
    },
    fetchPage(url, opts = {}) {
      const run = async () => {
        try {
          if (!IN_PROCESS.app.isReady()) {
            await Promise.race([IN_PROCESS.app.whenReady(), new Promise((r) => setTimeout(r, 3000))]);
          }
        } catch (_) {}
        try {
          return await core.fetchPage(url, opts);
        } catch (e) {
          return { ok: false, error: String((e && e.message) || e) };
        }
      };
      const p = chain.then(run);
      chain = p.catch(() => {});
      return p;
    },
    close() {
      try {
        core.close();
      } catch (_) {}
    },
  };
}

function postJson(port, urlPath, payload, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (v) => {
      if (settled) return;
      settled = true;
      resolve(v);
    };
    let body = '';
    try {
      body = JSON.stringify(payload || {});
    } catch (_) {
      return done({ ok: false, error: 'serialize_failed', html: '' });
    }
    let req;
    try {
      req = http.request(
        {
          host: '127.0.0.1',
          port,
          path: urlPath,
          method: 'POST',
          headers: { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) },
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            try {
              const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
              if (parsed && typeof parsed === 'object') {
                if (!parsed.html) parsed.html = '';
                done(parsed);
              } else done({ ok: false, error: 'bad_renderer_response', html: '' });
            } catch (_) {
              done({ ok: false, error: 'bad_renderer_response', html: '' });
            }
          });
          res.on('error', () => done({ ok: false, error: 'renderer_response_error', html: '' }));
        }
      );
    } catch (_) {
      return done({ ok: false, error: 'renderer_unreachable', html: '' });
    }
    req.on('error', () => done({ ok: false, error: 'renderer_unreachable', html: '' }));
    req.setTimeout(timeoutMs, () => {
      try {
        req.destroy();
      } catch (_) {}
      done({ ok: false, error: 'render_timeout', html: '' });
    });
    req.end(body);
  });
}

function createChildSession() {
  let child = null;
  let buf = '';
  let port = 0;
  let disposed = false;
  let readyWaiters = [];

  function spawnChild() {
    if (disposed || child) return;
    const env = Object.assign({}, process.env);
    delete env.ELECTRON_RUN_AS_NODE;
    env.ELECTRON_DISABLE_SECURITY_WARNINGS = 'true';
    env.EXTERNAL_MEDIA_PROXY = currentProxyForChild();
    const worker = path.join(__dirname, 'externalPageRenderWorker.js');
    let c;
    try {
      c = spawn(process.execPath, [worker], { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (_) {
      child = null;
      return;
    }
    child = c;
    buf = '';
    port = 0;
    c.stdout.setEncoding('utf8');
    c.stdout.on('data', (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        if (line.includes('@@RENDER_READY@@')) {
          const m = line.match(/@@RENDER_READY@@([\s\S]*)$/);
          try {
            const info = JSON.parse((m && m[1]) || '{}');
            if (info && info.port) port = Number(info.port);
          } catch (_) {}
          const ws = readyWaiters;
          readyWaiters = [];
          ws.forEach((fn) => fn(port > 0));
        } else if (line.includes('@@RENDER_ERR@@')) {
          const ws = readyWaiters;
          readyWaiters = [];
          ws.forEach((fn) => fn(false));
        }
      }
      if (buf.length > 16 * 1024 * 1024) buf = '';
    });
    c.stderr.on('data', () => {});
    c.on('error', () => {
      if (child === c) child = null;
      port = 0;
      const ws = readyWaiters;
      readyWaiters = [];
      ws.forEach((fn) => fn(false));
    });
    c.on('exit', () => {
      if (child === c) child = null;
      port = 0;
      const ws = readyWaiters;
      readyWaiters = [];
      ws.forEach((fn) => fn(false));
    });
  }

  function waitReady(ms) {
    if (port > 0) return Promise.resolve(true);
    return new Promise((resolve) => {
      let done = false;
      const t = setTimeout(() => {
        if (done) return;
        done = true;
        resolve(false);
      }, ms);
      readyWaiters.push((ok) => {
        if (done) return;
        done = true;
        clearTimeout(t);
        resolve(ok);
      });
    });
  }

  let chain = Promise.resolve();

  function render(url, opts = {}) {
    const run = async () => {
      if (disposed) return { ok: false, error: 'renderer_closed', html: '' };
      spawnChild();
      if (!child) return { ok: false, error: 'renderer_unavailable', html: '' };
      const okReady = await waitReady(15000);
      if (!okReady || port <= 0) {
        try { if (child) child.kill(); } catch (_) {}
        child = null;
        port = 0;
        return { ok: false, error: 'renderer_unavailable', html: '' };
      }
      const timeoutMs = Number(opts.timeoutMs) || DEFAULT_TIMEOUT_MS;
      const out = await postJson(port, '/render', { url, opts: withProxy(Object.assign({ timeoutMs }, opts)) }, timeoutMs + 10000);
      if (out && out.error === 'renderer_unreachable') {
        // 渲染子进程可能已崩溃，下次调用时重新拉起
        const c = child;
        child = null;
        port = 0;
        try { if (c) c.kill(); } catch (_) {}
      }
      return out;
    };
    const p = chain.then(run);
    chain = p.catch(() => {});
    return p;
  }

  /** 通过渲染子进程的浏览器会话抓取资源（解决图片 CDN 拦 Node / 工作量验证） */
  function fetchResource(url, opts = {}) {
    const run = async () => {
      if (disposed) return { ok: false, error: 'renderer_closed' };
      spawnChild();
      if (!child) return { ok: false, error: 'renderer_unavailable' };
      const okReady = await waitReady(15000);
      if (!okReady || port <= 0) {
        try { if (child) child.kill(); } catch (_) {}
        child = null;
        port = 0;
        return { ok: false, error: 'renderer_unavailable' };
      }
      const timeoutMs = Number(opts.timeoutMs) || 60000;
      const out = await postJson(port, '/fetch', { url, opts: withProxy(opts) }, timeoutMs + 15000);
      if (out && out.error === 'renderer_unreachable') {
        const c = child;
        child = null;
        port = 0;
        try { if (c) c.kill(); } catch (_) {}
      }
      return out;
    };
    const p = chain.then(run);
    chain = p.catch(() => {});
    return p;
  }

  /** 通过渲染子进程的浏览器网络栈直接抓取 HTML（无需渲染整页，快） */
  function fetchPage(url, opts = {}) {
    const run = async () => {
      if (disposed) return { ok: false, error: 'renderer_closed' };
      spawnChild();
      if (!child) return { ok: false, error: 'renderer_unavailable' };
      const okReady = await waitReady(15000);
      if (!okReady || port <= 0) {
        try { if (child) child.kill(); } catch (_) {}
        child = null;
        port = 0;
        return { ok: false, error: 'renderer_unavailable' };
      }
      const timeoutMs = Number(opts.timeoutMs) || 12000;
      const out = await postJson(port, '/fetch_page', { url, opts: withProxy(opts) }, timeoutMs + 8000);
      if (out && out.error === 'renderer_unreachable') {
        const c = child;
        child = null;
        port = 0;
        try { if (c) c.kill(); } catch (_) {}
      }
      return out;
    };
    const p = chain.then(run);
    chain = p.catch(() => {});
    return p;
  }

  function close() {
    disposed = true;
    const p = port;
    const c = child;
    child = null;
    port = 0;
    const ws = readyWaiters;
    readyWaiters = [];
    ws.forEach((fn) => fn(false));
    if (p > 0) postJson(p, '/quit', {}, 800).catch(() => {});
    if (c) {
      setTimeout(() => {
        try {
          c.kill();
        } catch (_) {}
      }, 400);
    }
  }

  return { kind: 'child', render, fetchResource, fetchPage, close };
}

function createRenderSession() {
  return IN_PROCESS ? createInProcessSession() : createChildSession();
}

module.exports = { createRenderSession, hasInProcess: !!IN_PROCESS };
