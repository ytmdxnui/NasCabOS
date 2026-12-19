'use strict';

// aria2 离线补源编排模块。
//
// 运行位置：libtorrent 单例 worker 进程内（不是 express worker，否则会起 N 份）。
// 职责：spawn 一个 aria2c RPC 守护进程，把 libtorrent 的冷门任务提交给 aria2 并行下载，
// 再把 aria2 已「整文件完成」的文件通过 sidecar 的 /api/aria2file 静态路由作为
// BEP-19 URL seed 注入回 libtorrent，两路并行拉取不同 piece。
//
// 安全门控（v1）：只有某文件在 aria2 侧 completedLength === length 时才标记完成并对外供源，
// 未完成/稀疏文件一律 404，避免把 0 字节喂给 libtorrent 造成 piece 反复校验失败。

const fs = require('fs');
const os = require('os');
const net = require('net');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { PUBLIC_TRACKERS } = require('./libtorrentTrackers');

function isPortFree(port) {
  return new Promise(resolve => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => srv.close(() => resolve(true)));
    srv.listen(port, '127.0.0.1');
  });
}

async function pickFreePort(start = 6801, end = 6999) {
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

function httpJsonRequest(port, apiPath, payload, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(payload || {});
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: apiPath,
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
        timeout: timeoutMs,
      },
      res => {
        let data = '';
        res.on('data', c => (data += c));
        res.on('end', () => {
          let parsed = null;
          try { parsed = JSON.parse(data); } catch (e) { return reject(new Error('bad_json')); }
          if (parsed && parsed.error) {
            return reject(new Error(parsed.error.message || 'rpc_error'));
          }
          resolve(parsed);
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

class Aria2Manager {
  constructor(ctx = {}) {
    this.ctx = ctx;
    this.logger = ctx.logger || console;
    this.child = null;
    this.rpcPort = null;
    this.secret = null;
    this.rootDir = ctx.rootDir || path.join(
      (typeof ctx.getUserDataDir === 'function' ? ctx.getUserDataDir() : '') || os.tmpdir(),
      'libtorrent', 'aria2'
    );
    // infohash -> { infohash, gid, dir, injectedUrls:Set, startedAt, name }
    this.tasks = new Map();
    // gid -> { gid, url, dir, name, addedAt } —— 直链（http/https/ftp）下载任务。
    this.downloads = new Map();
  }

  _fmtArgs(args) {
    return args.map(a => {
      if (typeof a === 'string') return a;
      try { return JSON.stringify(a); } catch (_) { return String(a); }
    }).join(' ');
  }
  log(...args) {
    try { this.logger.info('[aria2] ' + this._fmtArgs(args)); } catch (_) {}
  }
  warn(...args) {
    try { this.logger.warn('[aria2] ' + this._fmtArgs(args)); } catch (_) {}
  }

  isRunning() {
    return !!(this.child && !this.child.killed);
  }

  getStatus() {
    return {
      running: this.isRunning(),
      rpc_port: this.rpcPort,
      root_dir: this.rootDir,
      tasks: Array.from(this.tasks.values()).map(t => ({
        infohash: t.infohash,
        gid: t.gid,
        name: t.name || '',
        dir: t.dir,
        urls: Array.from(t.injectedUrls),
        // 补源下载速度/进度快照（由 poll() 每轮刷新）。供 UI 在补源任务旁展示。
        speed: Number(t.speed) || 0,
        total: Number(t.total) || 0,
        completed: Number(t.completed) || 0,
        status: t.status || '',
      })),
      download_count: this.downloads.size,
    };
  }

  // ---------------- 直链下载（http/https/ftp）----------------

  /**
   * 读取“下载代理”（全局设置）。空 = 仅直连；非空 = 优先直连，直连失败回退代理。
   * aria2 只接受 HTTP 代理（不支持 socks/ssh），非 http 代理忽略并告警。
   */
  downloadProxy() {
    let raw = '';
    try {
      const s = (this.ctx.getSettings && this.ctx.getSettings()) || {};
      raw = String(s.download_proxy || '').trim();
    } catch (_) {}
    if (!raw) return '';
    let v = raw;
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(v)) v = 'http://' + v;
    try {
      const u = new URL(v);
      if (!u.hostname) return '';
      if (u.protocol !== 'http:') {
        this.warn('download_proxy only supports http proxy, ignored:', raw);
        return '';
      }
      return v;
    } catch (_) {
      return '';
    }
  }

  /**
   * 提交一个直链给 aria2 下载（NAS 服务端离线下载）。
   * 配置了下载代理时：先直连（短连接超时 + 单次尝试，失败得快），
   * 后台监视该任务，若直连在无任何数据前失败/超时未建连，自动移除并带代理重投（gid 换新）。
   * @param {object} opts { url, dir?, filename? }
   */
  async addDownload(opts = {}) {
    const url = String(opts.url || '').trim();
    if (!url) throw new Error('url_required');
    await this.ensureStarted();
    const dir = (opts.dir && String(opts.dir).trim()) || this.rootDir;
    try { fs.mkdirSync(dir, { recursive: true }); } catch (_) {}
    const proxy = this.downloadProxy();
    const ariaOptions = { dir };
    if (opts.filename) ariaOptions.out = String(opts.filename);
    if (proxy) {
      // 直连试探：连不上尽快报错，交给后台监视器回退代理
      ariaOptions['connect-timeout'] = '6';
      ariaOptions.timeout = '15';
      ariaOptions['max-tries'] = '1';
    }
    const r = await this._rpc('aria2.addUri', [[url], ariaOptions], 15000);
    const gid = r && r.result;
    if (!gid) throw new Error('aria2_add_failed');
    this.downloads.set(gid, {
      gid, url, dir, name: opts.filename ? String(opts.filename) : '', addedAt: Date.now(),
      viaProxy: false,
    });
    this.log('download added', gid, url, proxy ? '(direct first, proxy fallback)' : '');
    if (proxy) this._watchDirectDownloadFallback(gid, { url, dir, filename: opts.filename, proxy });
    return { ok: true, gid };
  }

  /**
   * 监视直连任务：直连拿到连接/数据即结束监视；若直连报错（未下载到任何数据）
   * 则自动改用代理重新提交，并沿用原任务展示信息。
   */
  _watchDirectDownloadFallback(gid, { url, dir, filename, proxy }) {
    const deadline = Date.now() + 45000;
    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
    const tick = async () => {
      if (!this.downloads.has(gid) || !this.isRunning()) return;
      if (Date.now() > deadline) return;
      try {
        const st = await this._rpc('aria2.tellStatus', [gid, [
          'status', 'completedLength', 'downloadSpeed', 'errorCode', 'errorMessage',
        ]], 4000);
        const s = (st && st.result) || {};
        const done = Number(s.completedLength) || 0;
        const status = s.status || '';
        if (status === 'complete') return;
        // 已经有数据/速度：直连可用，不再监视（aria2 连接中也可能 connections=1 但未建连，不能作为判据）
        if (done > 0 || Number(s.downloadSpeed) > 0) return;
        if (status === 'error' || status === 'removed') {
          this.warn('direct download failed, retry via proxy:', url, s.errorCode || '', s.errorMessage || '');
          await this._retryDownloadViaProxy(gid, { url, dir, filename, proxy });
          return;
        }
        // waiting/paused/active(connecting)：继续观察
        await sleep(1200);
        return tick();
      } catch (e) {
        const msg = String((e && e.message) || e);
        if (/not found|GID/i.test(msg)) return;
        if (Date.now() < deadline) {
          await sleep(1500);
          return tick();
        }
      }
    };
    setTimeout(() => { tick().catch(() => {}); }, 1200);
  }

  async _retryDownloadViaProxy(oldGid, { url, dir, filename, proxy }) {
    const cur = this.downloads.get(oldGid);
    if (!cur) return;
    try { await this._rpc('aria2.forceRemove', [oldGid], 4000); } catch (_) {}
    try { await this._rpc('aria2.removeDownloadResult', [oldGid], 4000); } catch (_) {}
    const ariaOptions = { dir, 'all-proxy': proxy };
    if (filename) ariaOptions.out = String(filename);
    let newGid = null;
    try {
      const r = await this._rpc('aria2.addUri', [[url], ariaOptions], 15000);
      newGid = r && r.result;
    } catch (e) {
      this.warn('proxy retry add failed:', url, String((e && e.message) || e));
      return;
    }
    if (!newGid) return;
    // 重投窗口里用户可能已删除该任务：撤回新任务
    if (!this.downloads.has(oldGid)) {
      try { await this._rpc('aria2.forceRemove', [newGid], 4000); } catch (_) {}
      return;
    }
    this.downloads.delete(oldGid);
    this.downloads.set(newGid, {
      gid: newGid, url, dir, name: filename ? String(filename) : '',
      addedAt: cur.addedAt || Date.now(), viaProxy: true,
    });
    this.log('download switched to proxy', oldGid, '->', newGid, proxy);
  }

  /**
   * 直连下载 .torrent 元数据文件（http/https/ftp），返回 base64。
   * 磁力详情页解析出的种子直链走这里：aria2 多连接直连拉取，拿到 .torrent 后
   * 由调用方注入 libtorrent，跳过纯 DHT/peer 取元数据的漫长等待。
   * 与普通直链下载的区别：follow-torrent=false（只要种子文件本身，不按其内文件续下）、
   * 下载完立刻读盘并清理，不留在 downloads 任务列表里。
   * 配置了下载代理时优先直连（短超时快速失败），直连失败/超时再自动带代理重试一次。
   * @param {string} url
   * @param {object} opts { timeoutMs?, expectedInfohash? }
   */
  async fetchTorrentMeta(url, opts = {}) {
    const target = String(url || '').trim();
    const isMagnet = /^magnet:\?/i.test(target);
    if (!isMagnet && !/^(https?|ftp):\/\//i.test(target)) {
      throw new Error('bad_torrent_url');
    }
    await this.ensureStarted();

    const timeoutMs = Number(opts.timeoutMs) || 30000;
    const expectedInfohash = opts.expectedInfohash;
    const proxy = this.downloadProxy();
    // magnet 取元数据走 BT peer/DHT，aria2 的 HTTP 代理不作用于 BT 连接，保持直连
    if (!proxy || isMagnet) {
      return this._fetchTorrentMetaOnce(target, { timeoutMs, expectedInfohash, proxy: '' });
    }
    const startedAt = Date.now();
    const directMs = Math.min(timeoutMs, 10000);
    try {
      return await this._fetchTorrentMetaOnce(target, {
        timeoutMs: directMs, expectedInfohash, proxy: '', fastFail: true,
      });
    } catch (directErr) {
      const dm = String((directErr && directErr.message) || directErr);
      const remain = Math.max(timeoutMs - (Date.now() - startedAt), 10000);
      this.warn('direct torrent fetch failed, retry via proxy:', proxy, dm);
      try {
        const res = await this._fetchTorrentMetaOnce(target, {
          timeoutMs: remain, expectedInfohash, proxy,
        });
        return { ...res, via_proxy: true };
      } catch (proxyErr) {
        const pm = String((proxyErr && proxyErr.message) || proxyErr);
        throw new Error(`direct: ${dm}; proxy: ${pm}`);
      }
    }
  }

  /** fetchTorrentMeta 的单次尝试（proxy 非空时对该任务启用 all-proxy）。 */
  async _fetchTorrentMetaOnce(target, opts = {}) {
    const isMagnet = /^magnet:\?/i.test(target);
    const proxy = opts.proxy || '';
    const fastFail = !!opts.fastFail;

    // 每次用独立子目录：aria2 从 magnet 取回的元数据会按 <infohash>.torrent 命名，
    // 固定文件名拿不到；独立目录里直接找唯一的 *.torrent 即可，也便于整体清理。
    const metaDir = path.join(this.rootDir, '_meta', crypto.randomBytes(6).toString('hex'));
    try { fs.mkdirSync(metaDir, { recursive: true }); } catch (_) {}
    const name = 'meta_' + crypto.randomBytes(8).toString('hex') + '.torrent';
    const directPath = path.join(metaDir, name);
    const ariaOptions = isMagnet
      ? {
          dir: metaDir,
          // 关键：只取元数据 + 落盘 .torrent，不下载任何文件内容。
          'bt-metadata-only': 'true',
          'bt-save-metadata': 'true',
          'seed-time': '0',
          // 纯 magnet 解析最大的瓶颈是找 peer：补上公开 tracker 列表走 announce，
          // 不再只靠 DHT 慢慢找（冷门种子解析率/速度都会明显改善）。
          ...(() => {
            const list = (PUBLIC_TRACKERS || []).filter(Boolean).slice(0, 80);
            return list.length ? { 'bt-tracker': list.join(','), 'bt-max-peers': '200' } : {};
          })(),
        }
      : {
          dir: metaDir,
          out: name,
          'follow-torrent': 'false',
          'max-connection-per-server': 32,
          'min-split-size': '1M',
          split: 32,
          'file-allocation': 'none',
          'connect-timeout': fastFail ? '5' : '30',
          timeout: fastFail ? '15' : '60',
          ...(fastFail ? { 'max-tries': '1' } : {}),
        };
    if (proxy) ariaOptions['all-proxy'] = proxy;

    const r = await this._rpc('aria2.addUri', [[target], ariaOptions], 15000);
    const gid = r && r.result;
    if (!gid) throw new Error('aria2_add_failed');
    this.log('fetchTorrentMeta added', gid, isMagnet ? 'magnet' : target, proxy ? 'via ' + proxy : '');

    const deadline = Date.now() + (Number(opts.timeoutMs) || 30000);
    const findTorrentFile = () => {
      if (!isMagnet) return fs.existsSync(directPath) ? directPath : '';
      try {
        const hits = fs.readdirSync(metaDir)
          .filter(f => /\.torrent$/i.test(f) && fs.statSync(path.join(metaDir, f)).size > 0);
        if (!hits.length) return '';
        const expected = String(opts.expectedInfohash || '').toLowerCase();
        const match = expected && hits.find(f => f.toLowerCase().includes(expected));
        return path.join(metaDir, match || hits[0]);
      } catch (_) { return ''; }
    };

    try {
      while (Date.now() < deadline) {
        let st;
        try {
          st = await this._rpc('aria2.tellStatus', [gid, [
            'status', 'totalLength', 'completedLength', 'errorCode', 'errorMessage', 'bittorrent',
          ]], 5000);
        } catch (e) {
          const msg = String((e && e.message) || e);
          if (/not found|GID/i.test(msg)) break;
          throw e;
        }
        const s = (st && st.result) || {};
        if (s.status === 'complete' || s.status === 'seeding') {
          const found = findTorrentFile();
          if (!found) throw new Error('torrent_file_missing');
          const buf = fs.readFileSync(found);
          if (!buf.length || buf[0] !== 0x64) throw new Error('bad_torrent_file');
          return { ok: true, base64: buf.toString('base64'), size: buf.length, from: isMagnet ? 'magnet' : 'url' };
        }
        // magnet 取元数据时 aria2 可能先把文件落盘再转 fetching metadata，
        // 命中即返回，不必等状态收敛（省几秒）。
        if (isMagnet) {
          const found = findTorrentFile();
          if (found) {
            const buf = fs.readFileSync(found);
            if (buf.length && buf[0] === 0x64) {
              return { ok: true, base64: buf.toString('base64'), size: buf.length, from: 'magnet' };
            }
          }
        }
        if (s.status === 'error' || s.status === 'removed') {
          const code = s.errorCode ? `(${s.errorCode})` : '';
          throw new Error(String(s.errorMessage || 'aria2_meta_failed') + code);
        }
        await new Promise(resolve => setTimeout(resolve, 250));
      }
      throw new Error('aria2_meta_timeout');
    } finally {
      // 元数据只是临时中转：无论成败都从 aria2 清掉任务与临时目录，
      // 不进 downloads 列表，避免和用户的直链下载任务混在一起。
      try { await this._rpc('aria2.forceRemove', [gid], 3000); } catch (_) {}
      try { await this._rpc('aria2.removeDownloadResult', [gid], 3000); } catch (_) {}
      try { fs.rmSync(metaDir, { recursive: true, force: true }); } catch (_) {}
    }
  }

  /** 列出直链下载任务（含实时状态）。 */
  async listDownloads() {
    if (!this.isRunning() || this.downloads.size === 0) return [];
    // 一次 tellStatus 只能查一个 gid，用 tellActive/tellWaiting/tellStopped 更省；
    // 这里任务量小，逐个查更简单可靠。
    const out = [];
    for (const item of Array.from(this.downloads.values())) {
      try {
        const st = await this._rpc('aria2.tellStatus', [item.gid, [
          'gid', 'status', 'totalLength', 'completedLength', 'downloadSpeed',
          'errorCode', 'errorMessage', 'files', 'dir',
        ]], 5000);
        const r = (st && st.result) || {};
        const files = Array.isArray(r.files) ? r.files : [];
        const filePath = files.length ? (files[0].path || '') : '';
        out.push({
          gid: item.gid,
          url: item.url,
          status: r.status || 'unknown',
          total: Number(r.totalLength) || 0,
          completed: Number(r.completedLength) || 0,
          speed: Number(r.downloadSpeed) || 0,
          dir: r.dir || item.dir,
          name: item.name || (filePath ? path.basename(filePath) : ''),
          path: filePath,
          error: r.errorMessage || null,
          added_at: item.addedAt,
        });
      } catch (e) {
        const msg = String((e && e.message) || e);
        // aria2 已不认识该 gid（进程重启/外部清理）：剔除，不再显示幽灵任务。
        if (/not found|GID/i.test(msg)) {
          this.downloads.delete(item.gid);
          continue;
        }
        out.push({
          gid: item.gid, url: item.url, status: 'unknown',
          total: 0, completed: 0, speed: 0, dir: item.dir,
          name: item.name || '', path: '', error: null, added_at: item.addedAt,
        });
      }
    }
    // 移除已经查不到的 gid（tellStatus 抛错且 aria2 明确 not found 的情况在下方清理）。
    return out;
  }

  /** 暂停/恢复/删除一个直链下载。action: pause|resume|remove */
  async downloadAction(gid, action) {
    if (!gid) throw new Error('gid_required');
    const a = String(action || '').toLowerCase();
    if (a === 'pause') {
      await this._rpc('aria2.pause', [gid], 5000);
    } else if (a === 'resume') {
      // 暂停后在 waiting/paused 列表里，用 unpause。
      try { await this._rpc('aria2.unpause', [gid], 5000); }
      catch (_) { await this._rpc('aria2.unpause', [gid], 5000); }
    } else if (a === 'remove') {
      try { await this._rpc('aria2.forceRemove', [gid], 5000); } catch (_) {}
      try { await this._rpc('aria2.removeDownloadResult', [gid], 5000); } catch (_) {}
      this.downloads.delete(gid);
    } else {
      throw new Error('bad_action');
    }
    return { ok: true };
  }

  _binary() {
    try {
      const aria2Path = require('../../../libsPath/aria2Path');
      const settings = this.ctx.getSettings ? this.ctx.getSettings() : {};
      const resolved = aria2Path.resolveAria2Binary(settings && settings.aria2_path);
      return resolved;
    } catch (e) {
      return { exists: false, path: '', binaryDir: '' };
    }
  }

  async ensureStarted() {
    if (this.isRunning()) return this.rpcPort;
    const bin = this._binary();
    if (!bin.exists) {
      throw new Error('aria2_binary_not_found');
    }
    const settings = (this.ctx.getSettings && this.ctx.getSettings()) || {};
    const rpcPort = await pickFreePort(6801, 6999);
    const secret = crypto.randomBytes(16).toString('hex');
    this.secret = secret;
    try { fs.mkdirSync(this.rootDir, { recursive: true }); } catch (_) {}

    const maxTasks = Math.max(1, Number(settings.aria2_max_tasks) || 3);
    const args = [
      '--enable-rpc=true',
      '--rpc-listen-all=false',
      '--rpc-listen-port=' + rpcPort,
      '--rpc-secret=' + secret,
      '--dir=' + this.rootDir,
      '--continue=true',
      '--auto-file-renaming=false',
      '--allow-overwrite=true',
      '--file-allocation=none',
      '--seed-time=0',
      '--enable-dht=true',
      '--enable-peer-exchange=true',
      '--bt-enable-lpd=true',
      '--max-concurrent-downloads=' + maxTasks,
      '--max-connection-per-server=32',
      '--min-split-size=1M',
      '--disk-cache=256M',
      '--summary-interval=0',
      '--quiet=true',
      '--log-level=warn',
    ];

    this.log('spawning', bin.path, 'rpcPort', rpcPort);
    const child = spawn(bin.path, args, {
      cwd: bin.binaryDir || undefined,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env },
    });
    this.child = child;
    this.rpcPort = rpcPort;

    child.stdout.on('data', buf => this.log(String(buf).trim()));
    child.stderr.on('data', buf => this.warn(String(buf).trim()));
    child.on('exit', (code, signal) => {
      if (this.child === child) {
        this.warn('exited', { code, signal });
        this.child = null;
        this.rpcPort = null;
      }
    });
    child.on('error', err => {
      this.warn('spawn error', err && err.message ? err.message : err);
    });

    // 等待 RPC 就绪：aria2.getVersion。
    let ready = false;
    for (let i = 0; i < 40; i++) {
      await new Promise(r => setTimeout(r, 200));
      try {
        const r = await this._rpc('aria2.getVersion', [], 1500);
        if (r && r.result) { ready = true; break; }
      } catch (_) {}
    }
    if (!ready) {
      throw new Error('aria2_rpc_not_ready');
    }
    this.log('rpc ready on', rpcPort);
    return rpcPort;
  }

  async _rpc(method, params = [], timeoutMs = 5000) {
    if (!this.rpcPort) throw new Error('aria2_not_started');
    const payload = {
      jsonrpc: '2.0',
      id: 'nascab',
      method,
      params: ['token:' + this.secret, ...params],
    };
    return httpJsonRequest(this.rpcPort, '/jsonrpc', payload, timeoutMs);
  }

  // ---- sidecar helpers ----
  _sidecarGet(port, apiPath, timeoutMs = 5000) {
    return new Promise((resolve, reject) => {
      const req = http.get({ host: '127.0.0.1', port, path: apiPath, timeout: timeoutMs }, res => {
        let data = '';
        res.on('data', c => (data += c));
        res.on('end', () => { try { resolve(JSON.parse(data)); } catch (e) { reject(e); } });
      });
      req.on('timeout', () => req.destroy(new Error('timeout')));
      req.on('error', reject);
    });
  }

  _sidecarPost(port, apiPath, payload, timeoutMs = 5000) {
    return httpJsonRequest(port, apiPath, payload, timeoutMs);
  }

  _webSeedBase(sidecarPort, infohash) {
    // 必须以 '/' 结尾：多文件 libtorrent 会自动拼 name/relpath；单文件会拼文件名。
    return 'http://127.0.0.1:' + sidecarPort + '/api/aria2file/' + infohash + '/';
  }

  /**
   * 把任务提交给 aria2。
   * @param {object} opts { infohash, sidecarPort, magnet, trackers }
   */
  async offload(opts = {}) {
    const infohash = String(opts.infohash || '').trim();
    if (!infohash) throw new Error('infohash_required');
    if (this.tasks.has(infohash)) {
      return { ok: true, already: true, gid: this.tasks.get(infohash).gid };
    }
    await this.ensureStarted();

    const taskDir = path.join(this.rootDir, infohash);
    try { fs.mkdirSync(taskDir, { recursive: true }); } catch (_) {}

    const trackerList = Array.isArray(opts.trackers) ? opts.trackers.filter(Boolean) : [];
    const ariaOptions = {
      dir: taskDir,
      'seed-time': '0',
      'follow-torrent': 'false',
    };
    if (trackerList.length) ariaOptions['bt-tracker'] = trackerList.join(',');

    let gid = null;
    let name = '';
    // 优先用 sidecar 里已拿到的元数据（.torrent base64），避免 aria2 再走 DHT。
    let b64 = '';
    try {
      const r = await this._sidecarGet(
        opts.sidecarPort, '/api/torrent_b64?hash=' + encodeURIComponent(infohash), 5000
      );
      if (r && r.base64) b64 = r.base64;
    } catch (_) {}

    if (b64) {
      const r = await this._rpc('aria2.addTorrent', [b64, [], ariaOptions], 15000);
      gid = r && r.result;
    } else if (opts.magnet) {
      const r = await this._rpc('aria2.addUri', [[opts.magnet], ariaOptions], 15000);
      gid = r && r.result;
    } else {
      throw new Error('no_source_for_aria2');
    }
    if (!gid) throw new Error('aria2_add_failed');

    this.tasks.set(infohash, {
      infohash,
      gid,
      dir: taskDir,
      injectedUrls: new Set(),
      startedAt: Date.now(),
      name,
    });
    this.log('offloaded', infohash, '->', gid);
    return { ok: true, gid };
  }

  /**
   * 轮询所有 aria2 任务：更新每文件完成标记、注入 / 维护 web seed。
   * @returns {Promise<Array>} 每个任务的状态快照
   */
  async poll(sidecarPort) {
    if (!this.isRunning() || this.tasks.size === 0) return [];
    const results = [];
    for (const task of Array.from(this.tasks.values())) {
      try {
        const st = await this._rpc('aria2.tellStatus', [task.gid, [
          'gid', 'status', 'totalLength', 'completedLength', 'downloadSpeed', 'errorCode',
          'errorMessage', 'files', 'bittorrent',
        ]], 5000);
        const r = (st && st.result) || {};
        const files = Array.isArray(r.files) ? r.files : [];
        const completeIndices = [];
        files.forEach((f, idx) => {
          const len = Number(f.length) || 0;
          const done = Number(f.completedLength) || 0;
          // selected!=='false' 且长度正且已下满 → 整文件完成。
          if (f.selected !== 'false' && len > 0 && done >= len) completeIndices.push(idx);
        });

        // 同步完成标记给 sidecar（决定 aria2file 路由是否供源）。
        try {
          await this._sidecarPost(sidecarPort, '/api/aria2_complete', {
            hash: task.infohash, files: completeIndices,
          }, 4000);
        } catch (_) {}

        // 有任意整文件完成 → 注入 web seed（一次）。
        const status = r.status || '';
        const finished = status === 'complete' || status === 'seeding';
        if ((completeIndices.length > 0 || finished) && task.injectedUrls.size === 0) {
          const url = this._webSeedBase(sidecarPort, task.infohash);
          try {
            const sr = await this._sidecarPost(sidecarPort, '/api/url_seeds', {
              hash: task.infohash, action: 'add', url,
            }, 4000);
            if (sr && sr.ok) task.injectedUrls.add(url);
          } catch (_) {}
        }

        // 任务失败/结束：清理（失败则取消；完成则保留供源，等 libtorrent 完成后由 worker 取消）。
        if (status === 'error') {
          this.warn('task error', task.infohash, r.errorCode, r.errorMessage);
        }

        // 记录本轮速度/进度快照，供 UI 在补源任务旁展示实时补源速度。
        task.speed = Number(r.downloadSpeed) || 0;
        task.total = Number(r.totalLength) || 0;
        task.completed = Number(r.completedLength) || 0;
        task.status = status;

        results.push({
          infohash: task.infohash,
          gid: task.gid,
          status,
          total: Number(r.totalLength) || 0,
          completed: Number(r.completedLength) || 0,
          speed: Number(r.downloadSpeed) || 0,
          complete_files: completeIndices,
          injected: task.injectedUrls.size > 0,
          error_code: r.errorCode || null,
        });
      } catch (e) {
        // gid 可能已不存在
        results.push({ infohash: task.infohash, gid: task.gid, status: 'unknown', error: String(e && e.message || e) });
      }
    }
    return results;
  }

  async cancel(infohash, sidecarPort, opts = {}) {
    const task = this.tasks.get(infohash);
    if (!task) return { ok: true, already: true };
    // 先撤 sidecar 的 web seed 与完成标记。
    if (sidecarPort) {
      for (const url of task.injectedUrls) {
        try { await this._sidecarPost(sidecarPort, '/api/url_seeds', { hash: infohash, action: 'remove', url }, 4000); } catch (_) {}
      }
      try { await this._sidecarPost(sidecarPort, '/api/aria2_complete', { hash: infohash, files: [] }, 4000); } catch (_) {}
    }
    // 移除 aria2 任务与结果记录。
    try { await this._rpc('aria2.forceRemove', [task.gid], 5000); } catch (_) {}
    try { await this._rpc('aria2.removeDownloadResult', [task.gid], 5000); } catch (_) {}
    this.tasks.delete(infohash);
    if (opts.removeFiles) {
      try { fs.rmSync(task.dir, { recursive: true, force: true }); } catch (_) {}
    }
    this.log('cancelled', infohash);
    return { ok: true };
  }

  has(infohash) {
    return this.tasks.has(infohash);
  }

  async stopAll() {
    for (const infohash of Array.from(this.tasks.keys())) {
      try { await this.cancel(infohash, null, {}); } catch (_) {}
    }
    this.tasks.clear();
    if (this.child && !this.child.killed) {
      try { this.child.kill('SIGTERM'); } catch (_) {}
      const child = this.child;
      await new Promise(resolve => {
        let done = false;
        const t = setTimeout(() => {
          if (!done) { done = true; try { child.kill('SIGKILL'); } catch (_) {} resolve(); }
        }, 4000);
        child.once('exit', () => { if (!done) { done = true; clearTimeout(t); resolve(); } });
      });
    }
    this.child = null;
    this.rpcPort = null;
    this.log('stopped');
  }
}

module.exports = { Aria2Manager };
