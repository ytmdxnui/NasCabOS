'use strict';

/**
 * Electron 隐藏窗口渲染的独立子进程入口：
 * 服务端以 ELECTRON_RUN_AS_NODE 运行（纯 Node 环境）时，另起一个真正的 Electron 进程执行渲染。
 * Windows 下 GUI 进程的 stdin 不可靠，这里用本机临时 HTTP 端口通信：
 *   stdout 输出 "@@RENDER_READY@@{"port":12345}"
 *   POST /render  {url, opts} -> {ok, finalUrl, title, html, error}
 *   POST /quit    -> 退出
 */

let electron = null;
try {
  electron = require('electron');
} catch (_) {}

function rawSend(line) {
  try {
    process.stdout.write('\n' + line + '\n');
  } catch (_) {}
}

if (!electron || typeof electron !== 'object' || !electron.app || !electron.BrowserWindow) {
  rawSend('@@RENDER@@' + JSON.stringify({ ok: false, error: 'electron_unavailable' }) + '@@END@@');
  setTimeout(() => process.exit(1), 50);
} else {
  const { app } = electron;
  const http = require('http');
  const { createRenderCore } = require('./externalPageRenderCore');
  const core = createRenderCore(electron);
  let chain = Promise.resolve();

  const server = http.createServer((req, res) => {
    if (req.method !== 'POST') {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end('{"ok":false,"error":"not_found"}');
      return;
    }
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > 1024 * 1024) {
        try {
          req.destroy();
        } catch (_) {}
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      let payload = {};
      try {
        payload = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      } catch (_) {}
      const reply = (obj) => {
        let json = '';
        try {
          json = JSON.stringify(obj);
        } catch (_) {
          json = '{"ok":false,"error":"serialize_failed"}';
        }
        try {
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
          res.end(json);
        } catch (_) {}
      };
      if (req.url === '/quit') {
        reply({ ok: true });
        setTimeout(() => {
          try {
            core.close();
          } catch (_) {}
          app.exit(0);
        }, 80);
        return;
      }
      chain = chain.then(async () => {
        try {
          if (req.url === '/fetch') {
            const r = await core.fetchResource(payload.url, payload.opts || {});
            reply(r);
            return;
          }
          if (req.url === '/fetch_page') {
            const r = await core.fetchPage(payload.url, payload.opts || {});
            reply(r);
            return;
          }
          const r = await core.render(payload.url, payload.opts || {});
          reply(r);
        } catch (e) {
          reply({ ok: false, error: String((e && e.message) || e), html: '' });
        }
      });
    });
  });
  server.on('error', (e) => {
    rawSend('@@RENDER_ERR@@' + JSON.stringify({ error: String((e && e.message) || e) }));
    setTimeout(() => app.exit(1), 50);
  });
  app.whenReady().then(() => {
    server.listen(0, '127.0.0.1', () => {
      const port = server.address() && server.address().port;
      // 文件握手：Windows 上 GUI 进程的 stdout 管道不一定可靠，父进程轮询该文件拿端口
      try {
        const pf = process.env.EXTERNAL_RENDER_PORT_FILE;
        if (pf) require('fs').writeFileSync(pf, JSON.stringify({ port }));
      } catch (_) {}
      rawSend('@@RENDER_READY@@' + JSON.stringify({ port }));
    });
  });
  app.on('window-all-closed', () => {});
  process.on('uncaughtException', () => {});
}
