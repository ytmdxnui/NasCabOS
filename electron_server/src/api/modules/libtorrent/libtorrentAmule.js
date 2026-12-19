'use strict';

// eD2K / Kad 下载引擎适配器（基于 aMule）。
//
// 运行位置：libtorrent 单例 worker 进程内（与 Aria2Manager 同级），这样
// 「引擎按需启停 / 全局限速 / 任务模型统一」都沿用现有下载模块的编排方式。
//
// 架构：
//   - spawn amuled.exe --config-dir=<cfg>，它是 headless 守护进程；
//   - amuled 启动时会自动拉起同目录的 amuleapi.exe（REST+SSE），监听 loopback；
//   - 本模块通过 amuleapi 的 REST 接口做增删查（/api/v1/...），JWT 认证；
//   - amule.conf 由本模块根据设置生成（正斜杠路径，避免反斜杠被当转义符吞掉）。
//
// 代理：用户要求 eD2K 下载统一走 127.0.0.1:65532 代理。aMule 内置代理同时作用于
// eD2K/Kad 的 TCP 连接与 HTTP 传输，ProxyType 枚举（见 aMule 源码 src/Proxy.h）：
//   PROXY_NONE=-1 / SOCKS5=0 / SOCKS4=1 / HTTP=2 / SOCKS4a=3，配置里写整数。

const fs = require('fs');
const os = require('os');
const net = require('net');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const PROXY_TYPE_INT = { none: -1, socks5: 0, socks4: 1, http: 2, socks4a: 3 };

function isPortFree(port) {
  return new Promise(resolve => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => srv.close(() => resolve(true)));
    srv.listen(port, '127.0.0.1');
  });
}

async function pickFreePort(start = 4701, end = 4899) {
  for (let p = start; p <= end; p++) {
    if (await isPortFree(p)) return p;
  }
  try {
    const portfinder = require('portfinder');
    return await portfinder.getPortPromise({ port: start, stopPort: 65535 });
  } catch (_) {
    return start;
  }
}

// amule.conf 用 wxFileConfig 解析，值里的反斜杠会被当转义符（\w \d \T 被吞），
// 所以所有路径统一转正斜杠。
function toSlash(p) {
  return String(p || '').replace(/\\/g, '/');
}

// 删除已完成任务时，amuleapi 要求 confirmed_target 携带 ecid/name/directory/status
// 用于并发安全校验（见 aMule src/webapi/Api.cpp ValidDeleteTarget/MatchesDeleteTarget）。
function buildDeleteTarget(detail) {
  if (!detail || typeof detail !== 'object') return null;
  const ecid = typeof detail.ecid === 'number' ? detail.ecid : null;
  if (ecid == null) return null;
  return {
    ecid,
    name: String(detail.name || ''),
    directory: String(detail.directory || ''),
    status: String(detail.status || ''),
  };
}

function httpJson(method, port, apiPath, payload, token, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const data = payload == null ? null : JSON.stringify(payload);
    const headers = {};
    if (data) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(data);
    }
    if (token) headers['Authorization'] = 'Bearer ' + token;
    const req = http.request(
      { host: '127.0.0.1', port, path: apiPath, method, headers, timeout: timeoutMs },
      res => {
        let buf = '';
        res.on('data', c => (buf += c));
        res.on('end', () => {
          let parsed = null;
          if (buf) { try { parsed = JSON.parse(buf); } catch (_) { parsed = null; } }
          resolve({ status: res.statusCode, body: parsed, raw: buf });
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

class AmuleManager {
  constructor(ctx = {}) {
    this.ctx = ctx;
    this.logger = ctx.logger || console;
    this.child = null;
    this.httpPort = null;
    this.tcpPort = null;
    this.udpPort = null;
    this.token = null;
    this.tokenExpiresAt = 0;
    this.adminPassword = null;
    this.rootDir = ctx.rootDir || path.join(
      (typeof ctx.getUserDataDir === 'function' ? ctx.getUserDataDir() : '') || os.tmpdir(),
      'libtorrent', 'amule'
    );
    this.cfgDir = path.join(this.rootDir, 'cfg');
    this._starting = null;
  }

  log(...args) { try { this.logger.info('[amule]', ...args); } catch (_) {} }
  warn(...args) { try { this.logger.warn('[amule]', ...args); } catch (_) {} }

  isRunning() {
    return !!(this.child && !this.child.killed);
  }

  getStatus() {
    return {
      running: this.isRunning(),
      http_port: this.httpPort,
      tcp_port: this.tcpPort,
      udp_port: this.udpPort,
      root_dir: this.rootDir,
      logged_in: !!this.token,
    };
  }

  _binary() {
    try {
      const amulePath = require('../../../libsPath/amulePath');
      const settings = this.ctx.getSettings ? this.ctx.getSettings() : {};
      return amulePath.resolveAmuleBin(settings && settings.ed2k_bin_dir);
    } catch (e) {
      return { exists: false, dir: '', daemonPath: '', apiPath: '' };
    }
  }

  _getSettings() {
    try { return (this.ctx.getSettings && this.ctx.getSettings()) || {}; } catch (_) { return {}; }
  }

  // 生成 amule.conf。每次启动都按当前设置重写（配置目录由我们独占）。
  _writeConfig(settings) {
    try { fs.mkdirSync(this.cfgDir, { recursive: true }); } catch (_) {}
    const incoming = settings.ed2k_incoming_dir
      ? String(settings.ed2k_incoming_dir)
      : path.join(this.rootDir, 'Incoming');
    const temp = path.join(this.rootDir, 'Temp');
    try { fs.mkdirSync(incoming, { recursive: true }); } catch (_) {}
    try { fs.mkdirSync(temp, { recursive: true }); } catch (_) {}

    // EC 密码：amuled 要求非空。我们只用 amuleapi 的自动 token，不用 EC 直连，
    // 因此写一个随机 32-hex 即可满足校验。
    const ecPassword = crypto.randomBytes(16).toString('hex');

    const proxyEnabled = settings.ed2k_proxy_enabled !== false;
    const proxyType = PROXY_TYPE_INT[String(settings.ed2k_proxy_type || 'http').toLowerCase()];
    const proxyTypeInt = proxyType == null ? 2 : proxyType;

    const lines = [
      '[eMule]',
      'AppName=NasCabED2K',
      'Port=' + (this.tcpPort || 4662),
      'UDPPort=' + (this.udpPort || 4672),
      'IncomingDir=' + toSlash(incoming),
      'TempDir=' + toSlash(temp),
      'MaxUpload=' + (Number(settings.ed2k_max_upload_kbps) > 0 ? Number(settings.ed2k_max_upload_kbps) : 0),
      'MaxDownload=' + (Number(settings.ed2k_max_download_kbps) > 0 ? Number(settings.ed2k_max_download_kbps) : 0),
      'ConnectToED2K=' + (settings.ed2k_connect_ed2k === false ? 0 : 1),
      'ConnectToKad=' + (settings.ed2k_kad_enabled === false ? 0 : 1),
      'AddNewFilesPaused=0',
      'MaxSourcesPerFile=' + (Number(settings.ed2k_max_sources) > 0 ? Number(settings.ed2k_max_sources) : 300),
      'MinFreeDiskSpace=' + (Number(settings.ed2k_min_free_mb) > 0 ? Number(settings.ed2k_min_free_mb) : 100),
      'AllocateFullFile=0',
      '',
      '[ExternalConnect]',
      'AcceptExternalConnections=1',
      'ECPassword=' + ecPassword,
      '',
      '[AmuleApi]',
      'Enabled=1',
      'HttpPort=' + this.httpPort,
      'BindAddress=127.0.0.1',
      '',
      '[Proxy]',
      'ProxyEnableProxy=' + (proxyEnabled ? 1 : 0),
      'ProxyType=' + proxyTypeInt,
      'ProxyName=' + (settings.ed2k_proxy_host || '127.0.0.1'),
      'ProxyPort=' + (Number(settings.ed2k_proxy_port) || 65532),
      'ProxyEnablePassword=0',
      '',
    ];
    const file = path.join(this.cfgDir, 'amule.conf');
    fs.writeFileSync(file, lines.join('\n'), 'utf8');
    return { incoming, temp, file };
  }

  _ensureAdminPassword() {
    if (this.adminPassword) return this.adminPassword;
    const pwFile = path.join(this.cfgDir, 'nascab-admin.pw');
    try {
      const v = fs.readFileSync(pwFile, 'utf8').trim();
      if (v) { this.adminPassword = v; return v; }
    } catch (_) {}
    const pw = 'nascab_ed2k_' + crypto.randomBytes(18).toString('hex');
    try {
      fs.mkdirSync(this.cfgDir, { recursive: true });
      fs.writeFileSync(pwFile, pw, 'utf8');
    } catch (_) {}
    this.adminPassword = pw;
    return pw;
  }

  // 用 amuleapi --set-admin-pass=<plain> 写 amuleapi-passwords（离线，崩溃安全）。
  _setAdminPassword(bin) {
    const pw = this._ensureAdminPassword();
    return new Promise(resolve => {
      let done = false;
      const finish = ok => { if (!done) { done = true; resolve(ok); } };
      try {
        const p = spawn(bin.apiPath, ['--config-dir=' + this.cfgDir, '--set-admin-pass=' + pw], {
          windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
        });
        p.stdout.on('data', () => {});
        p.stderr.on('data', () => {});
        p.on('exit', code => finish(code === 0));
        p.on('error', () => finish(false));
        setTimeout(() => { try { p.kill(); } catch (_) {} finish(false); }, 15000);
      } catch (_) { finish(false); }
    });
  }

  async ensureStarted() {
    if (this.isRunning() && this.token) return this.httpPort;
    if (this._starting) return this._starting;
    this._starting = this._doStart().finally(() => { this._starting = null; });
    return this._starting;
  }

  async _doStart() {
    const bin = this._binary();
    if (!bin.exists) throw new Error('amule_binary_not_found');
    const settings = this._getSettings();

    if (!this.isRunning()) {
      this.httpPort = await pickFreePort(4701, 4899);
      this.tcpPort = await pickFreePort(4662, 4679);
      this.udpPort = await pickFreePort(4672, 4689);
      this._writeConfig(settings);
      await this._setAdminPassword(bin);

      this.log('spawning', bin.daemonPath, 'httpPort', this.httpPort);
      const child = spawn(bin.daemonPath, ['--config-dir=' + this.cfgDir], {
        cwd: bin.dir || undefined,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env },
      });
      this.child = child;
      child.stdout.on('data', buf => this.log(String(buf).trim()));
      child.stderr.on('data', buf => this.warn(String(buf).trim()));
      child.on('exit', (code, signal) => {
        if (this.child === child) {
          this.warn('daemon exited', { code, signal });
          this.child = null;
          this.httpPort = null;
          this.token = null;
          this.tokenExpiresAt = 0;
        }
      });
      child.on('error', err => this.warn('spawn error', err && err.message ? err.message : err));
    }

    // 等 amuleapi 起来（amuled 会自动拉起它）。
    let ready = false;
    for (let i = 0; i < 60; i++) {
      await new Promise(r => setTimeout(r, 500));
      try {
        const r = await httpJson('GET', this.httpPort, '/api/v1/health', null, null, 2000);
        if (r.status === 200 && r.body && r.body.status === 'ok') { ready = true; break; }
      } catch (_) {}
    }
    if (!ready) throw new Error('amule_api_not_ready');

    await this._login();
    this.log('ready on', this.httpPort);
    return this.httpPort;
  }

  async _login() {
    const pw = this._ensureAdminPassword();
    const r = await httpJson('POST', this.httpPort, '/api/v1/auth/login?include_token=true', { password: pw }, null, 8000);
    if (r.status !== 200 || !r.body || !r.body.token) {
      throw new Error('amule_login_failed:' + (r.status || 'no_body'));
    }
    this.token = r.body.token;
    // expires_at 是秒级时间戳；提前 60s 过期以便自动刷新。
    const exp = Number(r.body.expires_at) || 0;
    this.tokenExpiresAt = exp ? exp * 1000 : Date.now() + 3600 * 1000;
    return this.token;
  }

  async _api(method, apiPath, payload, timeoutMs = 10000) {
    if (!this.isRunning()) throw new Error('amule_not_running');
    if (!this.token || Date.now() > this.tokenExpiresAt - 60000) {
      await this._login();
    }
    let r = await httpJson(method, this.httpPort, apiPath, payload, this.token, timeoutMs);
    if (r.status === 401) {
      await this._login();
      r = await httpJson(method, this.httpPort, apiPath, payload, this.token, timeoutMs);
    }
    if (r.status >= 400) {
      const msg = (r.body && r.body.error && (r.body.error.message || r.body.error.code)) || ('http_' + r.status);
      const err = new Error(msg);
      err.status = r.status;
      err.body = r.body;
      throw err;
    }
    return r.body;
  }

  // ---------------- 任务操作 ----------------

  /** 列出下载任务，映射成统一字段。 */
  async listDownloads() {
    if (!this.isRunning()) return [];
    const body = await this._api('GET', '/api/v1/downloads?status=all', null, 10000);
    const list = (body && Array.isArray(body.downloads)) ? body.downloads : [];
    return list.map(d => this._mapDownload(d));
  }

  _mapDownload(d) {
    const total = Number(d.size_bytes) || 0;
    const completed = Number(d.completed_bytes) || 0;
    const pct = d.progress && typeof d.progress.percent === 'number'
      ? d.progress.percent
      : (total > 0 ? (completed / total) * 100 : 0);
    const src = d.sources || {};
    return {
      hash: d.hash || '',
      name: d.name || '',
      ed2k_link: d.ed2k_link || '',
      size: total,
      completed,
      speed: Number(d.speed_bytes_per_second) || 0,
      status: d.status || 'unknown',
      percent: Math.max(0, Math.min(100, pct)),
      priority: d.priority || 'normal',
      ecid: typeof d.ecid === 'number' ? d.ecid : null,
      directory: d.directory || '',
      sources: {
        total: Number(src.total) || 0,
        complete: Number(src.complete) || 0,
        transferring: Number(src.transferring) || 0,
        a4af: Number(src.a4af) || 0,
      },
    };
  }

  /** 批量添加 ed2k/magnet 链接。返回 { ok, results:[{id,ok,error}] }。 */
  async addDownloads(links) {
    await this.ensureStarted();
    const arr = (Array.isArray(links) ? links : [links]).map(s => String(s || '').trim()).filter(Boolean);
    if (!arr.length) throw new Error('no_links');
    const body = await this._api('POST', '/api/v1/downloads', { links: arr }, 30000);
    const results = (body && Array.isArray(body.results)) ? body.results : [];
    const okCount = results.filter(x => x && x.ok).length;
    return { ok: okCount > 0, results };
  }

  /** action: pause|resume|stop|remove|remove_file */
  async downloadAction(hash, action) {
    if (!hash) throw new Error('hash_required');
    const a = String(action || '').toLowerCase();
    if (a === 'remove' || a === 'delete' || a === 'remove_file') {
      const path = '/api/v1/downloads/' + encodeURIComponent(hash);
      try {
        await this._api('DELETE', path, null, 15000);
      } catch (e) {
        // 已完成文件删除需要 confirmed_target（ecid/name/directory/status），
        // 而列表接口不返回 ecid，只能先取详情再带确认体重试一次。
        if (e && e.status === 409) {
          const detail = await this._api('GET', path, null, 10000);
          const target = buildDeleteTarget(detail);
          if (!target) throw e;
          await this._api('DELETE', path, { confirmed_target: target }, 15000);
        } else {
          throw e;
        }
      }
      return { ok: true };
    }
    let amuleAction = a;
    if (a === 'resume') amuleAction = 'resume';
    else if (a === 'pause') amuleAction = 'pause';
    else if (a === 'stop') amuleAction = 'stop';
    else throw new Error('bad_action');
    await this._api('PATCH', '/api/v1/downloads/' + encodeURIComponent(hash), { action: amuleAction }, 15000);
    return { ok: true };
  }

  /** 网络状态（eD2K / Kad 连接情况）。 */
  async getNetworkStatus() {
    await this.ensureStarted();
    const body = await this._api('GET', '/api/v1/status', null, 8000);
    return body || {};
  }

  async connect(network = 'ed2k') {
    await this.ensureStarted();
    try {
      await this._api('POST', '/api/v1/networks/connect', { network }, 15000);
    } catch (e) { this.warn('network connect', e.message); throw e; }
    return { ok: true };
  }

  async disconnect(network = 'ed2k') {
    if (!this.isRunning()) return { ok: true };
    try { await this._api('POST', '/api/v1/networks/disconnect', { network }, 10000); } catch (_) {}
    return { ok: true };
  }

  // ---------------- server.met / Kad ----------------

  /**
   * 从给定 URL 拉取 server.met 并导入。aMule 异步下载，202/409 都属正常：
   * 202=已开始下载，409=已有下载进行中（视为成功，不重复触发）。
   */
  async updateServers(url) {
    await this.ensureStarted();
    const u = String(url || '').trim();
    if (!u) throw new Error('url_required');
    try {
      await this._api('POST', '/api/v1/servers_update', { url: u }, 20000);
      return { ok: true, started: true };
    } catch (e) {
      if (e && e.status === 409) return { ok: true, started: false, busy: true };
      throw e;
    }
  }

  /** 当前 eD2K 服务器列表（含 ecid/name/address/用户数/文件数）。 */
  async listServers() {
    if (!this.isRunning()) return { servers: [], total: 0 };
    try {
      const body = await this._api('GET', '/api/v1/servers', null, 8000);
      const servers = (body && Array.isArray(body.servers)) ? body.servers : [];
      return { servers, total: servers.length };
    } catch (_) {
      return { servers: [], total: 0 };
    }
  }

  /** 触发 Kad 引导（bootstrap），加速冷门资源的节点发现。 */
  async kadBootstrap() {
    if (!this.isRunning()) return { ok: false };
    try {
      await this._api('POST', '/api/v1/kad/bootstrap', {}, 15000);
      return { ok: true };
    } catch (e) {
      this.warn('kad bootstrap', e.message);
      return { ok: false, error: e.message };
    }
  }

  // ---------------- 搜索（可选能力） ----------------

  async search(query, opts = {}) {
    await this.ensureStarted();
    const body = await this._api('POST', '/api/v1/search', {
      query: String(query || ''),
      type: opts.type || 'global',
      file_type: opts.fileType || '',
      min_size_bytes: opts.minSize || 0,
      max_size_bytes: opts.maxSize || 0,
      min_source_count: opts.minSources || 0,
    }, 20000);
    return body || {};
  }

  async searchResults(searchId) {
    await this.ensureStarted();
    const body = await this._api('GET', '/api/v1/search/' + encodeURIComponent(searchId) + '/results', null, 10000);
    return body || {};
  }

  async stopSearch(searchId) {
    if (!this.isRunning()) return { ok: true };
    try { await this._api('DELETE', '/api/v1/search/' + encodeURIComponent(searchId), null, 8000); } catch (_) {}
    return { ok: true };
  }

  async stopAll() {
    if (this.child && !this.child.killed) {
      try { this.child.kill('SIGTERM'); } catch (_) {}
      const child = this.child;
      await new Promise(resolve => {
        let done = false;
        const t = setTimeout(() => {
          if (!done) { done = true; try { child.kill('SIGKILL'); } catch (_) {} resolve(); }
        }, 5000);
        child.once('exit', () => { if (!done) { done = true; clearTimeout(t); resolve(); } });
      });
    }
    this.child = null;
    this.httpPort = null;
    this.token = null;
    this.tokenExpiresAt = 0;
    this.log('stopped');
  }
}

module.exports = { AmuleManager, PROXY_TYPE_INT };
