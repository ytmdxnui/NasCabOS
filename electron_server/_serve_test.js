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
  process.send = (msg) => {
    if (!msg || !msg.type) return;
    const responder = securityResponders[msg.type];
    if (!responder) return;
    const data = responder(msg.data || {});
    setImmediate(() => {
      process.emit('message', {
        type: msg.type + 'Response',
        data: { requestId: msg.data && msg.data.requestId, ...data },
      });
    });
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
  const server = http.createServer(app);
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
