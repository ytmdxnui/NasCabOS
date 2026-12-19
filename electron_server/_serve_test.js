// 临时：起真实 API 服务在 6789（隔离数据库），供客户端连接验证。
const path = require('path');
const TEST_DATA = path.join(__dirname, 'data_serve_test');
process.env.userDataFolder = TEST_DATA;
process.env.PATH_DATABASE = path.join(TEST_DATA, 'database');
process.env.JWT_SECRET = process.env.JWT_SECRET || 'nascab_test_secret';

// 独立测试端没有 Electron 主进程处理安全策略 IPC，这里内置一个内存版应答桩，
// 否则 checkIpBlacklisted 见不到 process.send 会把所有登录请求判为 IP 已封禁。
if (typeof process.send !== 'function') {
  const securityResponders = {
    securityCheckIp: (d) => ({ ok: true, blacklisted: false, ip: d.ip, entry: null }),
    securityAuthFail: (d) => ({ ok: true, blacklisted: false, count: 1, ip: d.ip, entry: null }),
    securityAuthSuccess: () => ({ ok: true }),
    securityBanIp: () => ({ ok: true, blacklisted: true, entry: null }),
  };
  // libtorrent 边下边播：真实环境里这些消息是主进程 initMsgUtil 转发给
  // msgHandler/libtorrent.js 的；测试端没有主进程转发，这里在进程内直接接上，
  // 否则 libtorrentService.ipcRequest 永远收不到响应，接口全部超时。
  const libtorrentTypes = new Set([
    'startLibtorrent', 'stopLibtorrent', 'getLibtorrentStatus',
    'getAria2Status', 'aria2Offload', 'aria2Cancel',
    'aria2DownloadAdd', 'aria2DownloadList', 'aria2DownloadAction',
    'aria2TorrentAdd',
    'ed2kStatus', 'ed2kDownloads', 'ed2kAdd', 'ed2kAction',
    'ed2kNetwork', 'ed2kSearch', 'ed2kSearchResults',
    'ed2kServersUpdate', 'ed2kServers', 'ed2kKadBootstrap',
  ]);
  let libtorrentBridge = null;
  const getLibtorrentBridge = () => {
    if (libtorrentBridge) return libtorrentBridge;
    const handlers = require('./src/msgHandler/libtorrent');
    const { getSingletonWorkerManager } = require('./src/workers/singletonWorkerManager');
    const Logger = require('./src/utils/logger');
    // handlers 通过 expressWorker.send 回包；ipcRequest 监听的是 process 的 message 事件
    const expressWorker = { send: (message) => setImmediate(() => process.emit('message', message)) };
    libtorrentBridge = {
      handlers,
      ctx: {
        expressWorker,
        singletonWorkerManager: getSingletonWorkerManager(),
        initUtil: { pathCache: process.env.PATH_CACHE || '' },
        Logger,
      },
    };
    return libtorrentBridge;
  };
  process.send = (msg) => {
    if (!msg || !msg.type) return;
    const responder = securityResponders[msg.type];
    if (responder) {
      const data = responder(msg.data || {});
      setImmediate(() => {
        process.emit('message', {
          type: msg.type + 'Response',
          data: { requestId: msg.data && msg.data.requestId, ...data },
        });
      });
      return;
    }
    if (libtorrentTypes.has(msg.type)) {
      try {
        const { handlers, ctx } = getLibtorrentBridge();
        const handler = handlers[msg.type];
        if (typeof handler === 'function') {
          handler({ ...ctx, message: msg });
        }
      } catch (e) {
        try {
          require('./src/utils/logger').error('[serve] libtorrent bridge failed', e);
        } catch (_) {}
      }
    }
  };
}

const http = require('http');

(async () => {
  const dbUtil = require('./src/db/dbUtil');
  await dbUtil.init(true);
  console.log('[serve] db init ok');

  const app = require('./src/api/app');
  const http = require('http');
  const os = require('os');
  // 临时诊断：记录图片代理请求（目标URL + 响应状态），排查「另存为弹窗」是否走了代理。
  const server = http.createServer((req, res) => {
    if (req.url && req.url.indexOf('/api/') >= 0) {
      const tag = new Date().toISOString().slice(11, 23);
      let target = '';
      try { target = new URL(req.url, 'http://x').searchParams.get('url') || ''; } catch (_) {}
      const isImg = req.url.indexOf('image_proxy') >= 0;
      const fs = require('fs');
      const logf = path.join(__dirname, '..', 'tmp', 'tts3', 'reqdiag.log');
      const line = '[diag] ' + tag + ' ' + (isImg ? 'IMG_REQ ' + target.slice(0, 130) : req.method + ' ' + req.url.slice(0, 90)) + '\n';
      try { fs.appendFileSync(logf, line); } catch (_) {}
      res.on('finish', () => {
        try { fs.appendFileSync(logf, '[diag] ' + tag + ' RES ' + res.statusCode + ' ' + (isImg ? (res.getHeader('content-type') || '') : '') + '\n'); } catch (_) {}
      });
    }
    app(req, res);
  });
  const PORT = 6789;
  // 监听 0.0.0.0：同机（127.0.0.1）、模拟器/局域网真机都能连
  server.listen(PORT, '0.0.0.0', () => {
    const lan = [];
    const nets = os.networkInterfaces();
    Object.keys(nets).forEach((name) => {
      (nets[name] || []).forEach((n) => {
        if (n && n.family === 'IPv4' && !n.internal) lan.push(`${name}=${n.address}`);
      });
    });
    console.log('[serve] listening http://127.0.0.1:' + PORT + (lan.length ? ' | LAN: ' + lan.join(', ') : ''));

    // 自检 health
    http.get('http://127.0.0.1:' + PORT + '/health', (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => {
        console.log('[serve] health status=' + res.statusCode + ' body=' + body.slice(0, 200));
      });
    }).on('error', (e) => console.log('[serve] health err=' + e.message));
  });

  const shutdown = () => {
    console.log('[serve] shutdown');
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1000);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
})().catch((e) => {
  console.error('[serve] FATAL', e && e.stack || e);
  process.exit(1);
});
