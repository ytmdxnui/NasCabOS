'use strict';

const path = require('path');
const fs = require('fs');
const net = require('net');
const { spawn } = require('child_process');
const portfinder = require('portfinder');
const libtorrentPath = require('../../libsPath/libtorrentPath');
const { Aria2Manager } = require('../../api/modules/libtorrent/libtorrentAria2');
const { fetchTorrentBuffer } = require('../../api/modules/libtorrent/libtorrentDirectFetch');
const { AmuleManager } = require('../../api/modules/libtorrent/libtorrentAmule');

const WORKER_NAME = 'libtorrent';
const config = require('../../config/config');
const libtorrentSettings = require('../../api/modules/libtorrent/libtorrentSettings');
const trackerList = require('../../api/modules/libtorrent/libtorrentTrackers');

function toPort(v) {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : null;
}

function isPortFree(port) {
  return new Promise(resolve => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => srv.close(() => resolve(true)));
    srv.listen(port, '127.0.0.1');
  });
}

async function pickPort(preferred, avoid) {
  const avoidSet = new Set((avoid || []).filter(Boolean));
  if (preferred && !avoidSet.has(preferred) && (await isPortFree(preferred))) return preferred;
  return portfinder.getPortPromise({ port: preferred || 52030, stopPort: 65535 });
}

function httpGetJson(port, apiPath, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const http = require('http');
    const req = http.get({
      host: '127.0.0.1', port, path: apiPath, timeout: timeoutMs,
      agent: false, headers: { Connection: 'close' },
    }, res => {
      let data = '';
      res.on('data', c => (data += c));
      res.on('end', () => {
        try { resolve(JSON.parse(data)); } catch (e) { reject(e); }
      });
    });
    req.on('timeout', () => { req.destroy(new Error('timeout')); });
    req.on('error', reject);
  });
}

function httpPostJson(port, apiPath, payload, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const http = require('http');
    const body = JSON.stringify(payload || {});
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: apiPath,
        method: 'POST',
        // sidecar 侧可能关闭空闲的 keep-alive 连接；复用连接池会偶发 read ECONNRESET。
        // 本机回环短请求直接禁用连接复用，避免大体积 /api/add 被复用死连接打断。
        agent: false,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
          Connection: 'close',
        },
        timeout: timeoutMs,
      },
      res => {
        let data = '';
        res.on('data', c => (data += c));
        res.on('end', () => {
          try { resolve(JSON.parse(data)); } catch (e) { reject(e); }
        });
        res.on('error', reject);
      }
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end(body);
  });
}

class LibtorrentWorker {
  constructor(ctx = {}) {
    this.ctx = ctx;
    this.child = null;
    this.httpPort = null;
    this.peerPort = null;
    this.lastError = null;
    this.startedAt = null;
    this.config = null;
    this._baseDataDir = null;
    // aria2 离线补源管理器（仅在该 worker 进程内存在一份），在 start() 里创建。
    this.aria2 = null;
    // 冷门检测定时器 + 每任务的速度/进度采样（用于 60s 均速、进度停滞判定）。
    this._aria2Timer = null;
    this._aria2Samples = new Map(); // infohash -> { times:[], speeds:[], lastProgress, lastProgressAt, addedAt }
    // eD2K/Kad 引擎（aMule），惰性创建。
    this.amule = null;
    // eD2K server.met 自动更新定时器 + 上次更新时间。
    this._ed2kServerTimer = null;
    this._ed2kServerLastUpdate = 0;
  }

  getLogger() {
    return this.ctx.Logger || console;
  }

  // 懒创建 aria2 管理器：直链下载场景可能从未启动过 libtorrent sidecar（start()），
  // 因此不能只在 start() 里创建。这里独立解析数据目录，确保任何入口都能拿到实例。
  _ensureAria2() {
    if (this.aria2) return this.aria2;
    const baseDataDir = this._baseDataDir
      || (typeof config.getUserDataPath === 'function' && config.getUserDataPath())
      || (this.ctx.initUtil && this.ctx.initUtil.pathCache)
      || require('os').tmpdir();
    this._baseDataDir = baseDataDir;
    this.aria2 = new Aria2Manager({
      logger: this.getLogger(),
      getUserDataDir: () => baseDataDir,
      getSettings: () => libtorrentSettings.getSettings(),
      rootDir: path.join(baseDataDir, 'libtorrent', 'aria2'),
    });
    // 一旦创建就起调度器：保证「运行时关掉 aria2 开关 → 15s 内停掉守护进程」
    // 在从未启动过 libtorrent sidecar 的纯直链场景下也成立。
    this._startAria2Scheduler();
    return this.aria2;
  }

  // 懒创建 eD2K 管理器，理由同 aria2：纯 ed2k 场景可能从未启动 sidecar。
  _ensureAmule() {
    if (this.amule) return this.amule;
    const baseDataDir = this._baseDataDir
      || (typeof config.getUserDataPath === 'function' && config.getUserDataPath())
      || (this.ctx.initUtil && this.ctx.initUtil.pathCache)
      || require('os').tmpdir();
    this._baseDataDir = baseDataDir;
    this.amule = new AmuleManager({
      logger: this.getLogger(),
      getUserDataDir: () => baseDataDir,
      getSettings: () => libtorrentSettings.getSettings(),
      rootDir: path.join(baseDataDir, 'libtorrent', 'amule'),
    });
    // 任一 eD2K 操作触发 aMule 创建时，顺带启动 server.met 自动更新调度。
    this._startEd2kServerScheduler();
    return this.amule;
  }

  send(type, data) {
    try { this.ctx.worker && this.ctx.worker.send({ type, data }); } catch (_) {}
  }

  async handleMessage(msg) {
    const type = msg && msg.type;
    const data = (msg && msg.data) || {};
    if (type === 'start') return this.start(data);
    if (type === 'stop') return this.stop(data);
    if (type === 'status') return this.status(data);
    if (type === 'aria2Status') return this.aria2Status(data);
    if (type === 'aria2Offload') return this.aria2Offload(data);
    if (type === 'aria2Cancel') return this.aria2Cancel(data);
    if (type === 'aria2Poll') return this.aria2Poll(data);
    if (type === 'aria2DownloadAdd') return this.aria2DownloadAdd(data);
    if (type === 'aria2DownloadList') return this.aria2DownloadList(data);
    if (type === 'aria2DownloadAction') return this.aria2DownloadAction(data);
    if (type === 'aria2TorrentAdd') return this.aria2TorrentAdd(data);
    if (type === 'ed2kStatus') return this.ed2kStatus(data);
    if (type === 'ed2kDownloads') return this.ed2kDownloads(data);
    if (type === 'ed2kAdd') return this.ed2kAdd(data);
    if (type === 'ed2kAction') return this.ed2kAction(data);
    if (type === 'ed2kNetwork') return this.ed2kNetwork(data);
    if (type === 'ed2kSearch') return this.ed2kSearch(data);
    if (type === 'ed2kSearchResults') return this.ed2kSearchResults(data);
    if (type === 'ed2kServersUpdate') return this.ed2kServersUpdate(data);
    if (type === 'ed2kServers') return this.ed2kServers(data);
    if (type === 'ed2kKadBootstrap') return this.ed2kKadBootstrap(data);
  }

  async start(data = {}) {
    const Logger = this.getLogger();
    // 修复：sidecar 已在运行（被 adopt）时也必须启动补源调度器。
    // 原来这里直接 return，导致「复用已运行 sidecar」的场景下调度器从不启动，
    // 自动补源永远不生效（表现为下载再慢也没有 aria2 介入）。
    if (this.child && !this.child.killed) {
      const ok = await this.healthz();
      if (ok) {
        this.send('libtorrentStartResponse', {
          requestId: data.requestId, ok: true, running: true,
          http_port: this.httpPort, adopted: true,
        });
        this._startAria2Scheduler();
        return;
      }
    }
    if (!libtorrentPath.exists) {
      this.lastError = 'binary_not_found';
      this.send('libtorrentStartResponse', {
        requestId: data.requestId, ok: false, running: false,
        error: 'binary_not_found', path: libtorrentPath.path,
      });
      return;
    }

    try {
      const settings = libtorrentSettings.getSettings();
      const httpPort = await pickPort(toPort(data.http_port) || 52030, []);
      const peerPort = await pickPort(
        toPort(data.peer_port) || toPort(settings.peer_port) || 51413,
        [httpPort]
      );
      const baseDataDir = (typeof config.getUserDataPath === 'function' && config.getUserDataPath())
        || (this.ctx.initUtil && this.ctx.initUtil.pathCache)
        || require('os').tmpdir();
      this._baseDataDir = baseDataDir;
      // aria2 管理器：rootDir 跟随应用数据目录。settings 里 aria2_enabled=false 时
      // 不会 spawn（只在真正 offload 时 ensureStarted）。
      if (!this.aria2) {
        this.aria2 = new Aria2Manager({
          logger: Logger,
          getUserDataDir: () => baseDataDir,
          getSettings: () => libtorrentSettings.getSettings(),
          rootDir: path.join(baseDataDir, 'libtorrent', 'aria2'),
        });
      }
      const saveDir = data.save_dir || settings.save_dir || path.join(baseDataDir, 'libtorrent', 'downloads');
      try { fs.mkdirSync(saveDir, { recursive: true }); } catch (_) {}
      // 续传/元数据缓存放在应用数据目录，不跟着下载目录走：用户换下载目录后
      // 已有任务的进度位图仍然可用。
      const stateDir = path.join(baseDataDir, 'libtorrent', 'state');
      try { fs.mkdirSync(stateDir, { recursive: true }); } catch (_) {}
      const aria2Root = path.join(baseDataDir, 'libtorrent', 'aria2');
      try { fs.mkdirSync(aria2Root, { recursive: true }); } catch (_) {}

      const args = [
        '--port', String(httpPort),
        '--peer-port', String(peerPort),
        '--save-dir', saveDir,
        '--state-dir', stateDir,
        '--bind', '127.0.0.1',
        '--aria2-root', aria2Root,
        '--download-limit', String(settings.download_rate_limit || 0),
        '--upload-limit', String(settings.upload_rate_limit || 0),
        '--connections-limit', String(settings.connections_limit || 600),
      ];

      Logger.info('[libtorrent] spawning', { bin: libtorrentPath.path, httpPort, peerPort });
      const child = spawn(libtorrentPath.path, args, {
        cwd: libtorrentPath.binaryDir,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env },
      });
      this.child = child;
      this.httpPort = httpPort;
      this.peerPort = peerPort;
      this.startedAt = Date.now();
      this.lastError = null;

      child.stdout.on('data', buf => Logger.info('[libtorrent] ' + String(buf).trim()));
      child.stderr.on('data', buf => Logger.warn('[libtorrent] ' + String(buf).trim()));
      child.on('exit', (code, signal) => {
        if (this.child === child) {
          Logger.warn('[libtorrent] child exited', { code, signal });
          this.child = null;
        }
      });
      child.on('error', err => {
        this.lastError = err && err.message ? err.message : 'spawn_error';
        Logger.error('[libtorrent] spawn error', err);
      });

      let ok = false;
      for (let i = 0; i < 40; i++) {
        await new Promise(r => setTimeout(r, 250));
        ok = await this.healthz();
        if (ok) break;
      }
      if (ok) {
        // Push persisted session settings (protocols, queues, per-torrent limits...).
        try {
          await httpPostJson(httpPort, '/api/settings', libtorrentSettings.toSidecarPayload(settings), 3000);
        } catch (_) {}
      }

      this.send('libtorrentStartResponse', {
        requestId: data.requestId,
        ok,
        running: ok,
        http_port: httpPort,
        peer_port: peerPort,
        error: ok ? null : this.lastError || 'healthcheck_failed',
      });
      if (ok) this._startAria2Scheduler();
    } catch (err) {
      this.lastError = err && err.message ? err.message : 'start_failed';
      Logger.error('[libtorrent] start failed', err);
      this.send('libtorrentStartResponse', {
        requestId: data.requestId, ok: false, running: false, error: this.lastError,
      });
    }
  }

  async healthz() {
    if (!this.httpPort) return false;
    try {
      const r = await httpGetJson(this.httpPort, '/api/ping', 1500);
      return !!(r && r.ok);
    } catch (_) { return false; }
  }

  async stop(data = {}) {
    const Logger = this.getLogger();
    this._stopAria2Scheduler();
    this._stopEd2kServerScheduler();
    if (this.aria2) {
      try { await this.aria2.stopAll(); } catch (_) {}
    }
    if (this.amule) {
      try { await this.amule.stopAll(); } catch (_) {}
    }
    if (this.child && !this.child.killed) {
      try { this.child.kill('SIGTERM'); } catch (_) {}
      const child = this.child;
      await new Promise(resolve => {
        let done = false;
        const t = setTimeout(() => { if (!done) { done = true; try { child.kill('SIGKILL'); } catch (_) {} resolve(); } }, 4000);
        child.once('exit', () => { if (!done) { done = true; clearTimeout(t); resolve(); } });
      });
    }
    this.child = null;
    this.httpPort = null;
    this.peerPort = null;
    this.startedAt = null;
    Logger.info('[libtorrent] stopped');
    this.send('libtorrentStopResponse', { requestId: data.requestId, stopped: true });
  }

  async status(data = {}) {
    const running = await this.healthz();
    this.send('libtorrentStatusResponse', {
      requestId: data.requestId,
      running,
      http_port: this.httpPort,
      peer_port: this.peerPort,
      started_at: this.startedAt,
      last_error: this.lastError,
      binary_exists: libtorrentPath.exists,
    });
  }

  // ==================== aria2 离线补源 ====================

  _startAria2Scheduler() {
    if (this._aria2Timer) return;
    // 无条件起定时器：每轮 tick 内部再读 settings 判定是否启用，这样运行时
    // 切换 aria2_enabled 无需重启 sidecar/worker 即可生效。
    this._aria2Timer = setInterval(() => {
      this._aria2Tick().catch(err => {
        this.getLogger().warn('[libtorrent] aria2 tick failed', err && err.message);
      });
    }, 15000);
    if (this._aria2Timer.unref) this._aria2Timer.unref();
    this.getLogger().info('[libtorrent] aria2 scheduler started');
  }

  _stopAria2Scheduler() {
    if (this._aria2Timer) {
      clearInterval(this._aria2Timer);
      this._aria2Timer = null;
    }
    this._aria2Samples.clear();
  }

  async _aria2Tick() {
    const settings = libtorrentSettings.getSettings();
    if (!settings.aria2_enabled) {
      // 运行中被关掉总开关：停掉已 spawn 的 daemon 与所有补源任务。
      if (this.aria2 && this.aria2.isRunning()) {
        try { await this.aria2.stopAll(); } catch (_) {}
      }
      return;
    }
    if (!this.httpPort || !(await this.healthz())) {
      this.getLogger().warn('[libtorrent] aria2 tick skipped: sidecar not ready',
        'httpPort=', this.httpPort);
      return;
    }

    const sidecarPort = this.httpPort;
    // 1) 轮询 aria2 任务状态（更新完成标记 + web seed 注入）。
    if (this.aria2 && this.aria2.isRunning()) {
      try { await this.aria2.poll(sidecarPort); } catch (_) {}
    }

    // 2) 取 libtorrent 任务列表并采样。
    let torrents = [];
    try {
      const list = await httpGetJson(sidecarPort, '/api/list', 5000);
      torrents = (list && Array.isArray(list.torrents)) ? list.torrents : [];
    } catch (_) {
      return;
    }
    const now = Date.now();
    const activeHashes = new Set();
    for (const t of torrents) {
      const hash = t.infohash;
      if (!hash) continue;
      activeHashes.add(hash);
      let s = this._aria2Samples.get(hash);
      if (!s) {
        s = { times: [], speeds: [], lastProgress: -1, lastProgressAt: now, addedAt: now };
        this._aria2Samples.set(hash, s);
      }
      s.times.push(now);
      s.speeds.push(Number(t.download_rate) || 0);
      // 只保留最近 5 分钟（15s * 20）。
      while (s.times.length > 20) { s.times.shift(); s.speeds.shift(); }
      const progress = Number(t.progress) || 0;
      if (progress > s.lastProgress + 1e-9) {
        s.lastProgress = progress;
        s.lastProgressAt = now;
      }

      // 已完成 / 暂停 的任务不参与补源；若在 aria2 里则清理。
      if ((t.finished || t.seeding) && this.aria2 && this.aria2.has(hash)) {
        await this.aria2.cancel(hash, sidecarPort, { removeFiles: true }).catch(() => {});
        this._aria2Samples.delete(hash);
        continue;
      }
      if (t.paused) continue;

      // 已在 aria2 补源中：检查是否该停止（速度回升）。
      if (this.aria2 && this.aria2.has(hash)) {
        const avg = this._avgSpeed(s);
        if (avg > 2 * 1024 * 1024) { // BT 自身均速 > 2MB/s：暂停补源，省资源。
          await this.aria2.cancel(hash, sidecarPort, {}).catch(() => {});
          this.getLogger().info('[libtorrent] aria2 cancelled (speed recovered)', hash, avg);
        }
        continue;
      }

      // 未在补源：判断是否冷门。
      if (!settings.aria2_auto_offload) continue;
      const reason = this._coldReason(t, s, settings, now);
      if (!reason) {
        // 诊断：每 30s 打一次，便于确认「任务在跑但没被判为冷门」。
        if (!s.lastDiagAt || now - s.lastDiagAt > 30000) {
          s.lastDiagAt = now;
          this.getLogger().info('[libtorrent] aria2 no offload (not cold)', hash,
            'meta=', t.has_metadata, 'seeds=', Number(t.num_seeds) || 0,
            'rate=', Math.round(this._avgSpeed(s) / 1024) + 'KB/s',
            'progress=', Number(t.progress) || 0, 'samples=', s.times.length);
        }
        continue;
      }
      if (this.aria2 && this.aria2.tasks.size >= (Number(settings.aria2_max_tasks) || 3)) {
        this.getLogger().info('[libtorrent] aria2 max tasks reached, skip', hash);
        continue;
      }
      try {
        const trackers = (await this._collectTrackers(sidecarPort, hash)) || [];
        this.getLogger().info('[libtorrent] aria2 offloading (cold: ' + reason + ')', hash,
          'trackers=', trackers.length);
        const off = await this.aria2.offload({
          infohash: hash,
          sidecarPort,
          magnet: this._magnetFor(hash, trackers),
          trackers,
        });
        this.getLogger().info('[libtorrent] aria2 offloaded (cold: ' + reason + ')', hash, off && off.gid);
      } catch (e) {
        this.getLogger().warn('[libtorrent] aria2 offload failed', hash, e && e.message);
      }
    }
    // 清理已不存在任务的采样。
    for (const hash of Array.from(this._aria2Samples.keys())) {
      if (!activeHashes.has(hash)) this._aria2Samples.delete(hash);
    }
  }

  _avgSpeed(sample) {
    if (!sample || !sample.speeds.length) return 0;
    // 最近 60s（约 4 个采样点）的平均。
    const recent = sample.speeds.slice(-4);
    return recent.reduce((a, b) => a + b, 0) / recent.length;
  }

  _coldReason(t, sample, settings, now) {
    const minSeeds = Number(settings.aria2_min_seeds) || 0;
    const minSpeed = (Number(settings.aria2_min_speed_kbps) || 0) * 1024;
    const stallMs = (Number(settings.aria2_stall_minutes) || 5) * 60 * 1000;
    const metaMs = (Number(settings.aria2_meta_timeout_sec) || 15) * 1000;
    const ageMs = now - sample.addedAt;

    // 1) 磁力超时未取到元数据。
    if (!t.has_metadata && ageMs > metaMs) return 'no_metadata';
    // 2) 下载启动 30s 后 seeds 不足。
    if (t.has_metadata && !t.finished && !t.seeding && ageMs > 30000 &&
        Number(t.num_seeds) < minSeeds) {
      return 'few_seeds';
    }
    // 3) 60s 平均速度过低。
    if (t.has_metadata && !t.finished && !t.seeding && sample.times.length >= 4 &&
        this._avgSpeed(sample) < minSpeed && Number(t.progress) < 100) {
      return 'slow_speed';
    }
    // 4) 进度停滞。
    if (t.has_metadata && !t.finished && !t.seeding && Number(t.progress) < 100 &&
        now - sample.lastProgressAt > stallMs) {
      return 'stalled';
    }
    return null;
  }

  async _collectTrackers(sidecarPort, hash) {
    let own = [];
    try {
      const r = await httpGetJson(sidecarPort, '/api/trackers?hash=' + encodeURIComponent(hash), 4000);
      if (r && Array.isArray(r.trackers)) own = r.trackers.map(x => x && x.url).filter(Boolean);
    } catch (_) {}
    // 纯 magnet 基本只有 DHT，没有 tracker 就没法快速找到 peer —— 这正是
    // 「磁力解析不出来 / 下载慢」的根因。补源时把已配置的 tracker 列表并进去
    // （用户自定义优先，其次内置公开列表），让 aria2 走 announce 而非只靠 DHT。
    // 去重 + 限量，避免超长 bt-tracker 参数拖慢 aria2。
    const settings = libtorrentSettings.getSettings();
    const extra = [
      ...((settings.custom_trackers || []).map(x => String(x || '').trim()).filter(Boolean)),
      ...trackerList.PUBLIC_TRACKERS,
    ];
    const seen = new Set();
    const merged = [];
    for (const u of [...own, ...extra]) {
      const k = String(u).trim();
      if (!k || seen.has(k)) continue;
      seen.add(k);
      merged.push(k);
    }
    return merged;
  }

  // 用 infohash + tracker 拼磁力链接（aria2 走 addUri 时的兜底来源）。
  _magnetFor(infohash, trackers) {
    if (!infohash) return null;
    const parts = ['magnet:?xt=urn:btih:' + infohash];
    for (const tr of (trackers || [])) {
      if (tr) parts.push('tr=' + encodeURIComponent(tr));
    }
    return parts.join('&');
  }

  async aria2Status(data = {}) {
    const settings = libtorrentSettings.getSettings();
    const aria2 = this._ensureAria2();
    this.send('libtorrentAria2StatusResponse', {
      requestId: data.requestId,
      enabled: !!settings.aria2_enabled,
      running: !!aria2.isRunning(),
      status: aria2.getStatus(),
    });
  }

  async aria2Offload(data = {}) {
    const Logger = this.getLogger();
    const settings = libtorrentSettings.getSettings();
    if (!settings.aria2_enabled) {
      this.send('libtorrentAria2OffloadResponse', {
        requestId: data.requestId, ok: false, error: 'aria2_disabled',
      });
      return;
    }
    const hash = data.infohash || data.hash;
    const sidecarPort = this.httpPort;
    try {
      const aria2 = this._ensureAria2();
      if (!sidecarPort || !(await this.healthz())) throw new Error('sidecar_not_running');
      const off = await aria2.offload({
        infohash: hash,
        sidecarPort,
        magnet: data.magnet || this._magnetFor(hash, await this._collectTrackers(sidecarPort, hash)),
        trackers: (await this._collectTrackers(sidecarPort, hash)) || [],
      });
      this.send('libtorrentAria2OffloadResponse', {
        requestId: data.requestId, ok: !!off.ok, gid: off.gid, already: !!off.already,
      });
    } catch (e) {
      Logger.warn('[libtorrent] aria2Offload failed', e && e.message);
      this.send('libtorrentAria2OffloadResponse', {
        requestId: data.requestId, ok: false, error: e && e.message ? e.message : 'offload_failed',
      });
    }
  }

  async aria2Cancel(data = {}) {
    const hash = data.infohash || data.hash;
    try {
      const r = this.aria2 ? await this.aria2.cancel(hash, this.httpPort, {}) : { ok: true };
      this._aria2Samples.delete(hash);
      this.send('libtorrentAria2CancelResponse', { requestId: data.requestId, ok: !!r.ok });
    } catch (e) {
      this.send('libtorrentAria2CancelResponse', {
        requestId: data.requestId, ok: false, error: e && e.message ? e.message : 'cancel_failed',
      });
    }
  }

  async aria2Poll(data = {}) {
    try {
      const results = (this.aria2 && this.aria2.isRunning())
        ? await this.aria2.poll(this.httpPort) : [];
      this.send('libtorrentAria2PollResponse', { requestId: data.requestId, ok: true, tasks: results });
    } catch (e) {
      this.send('libtorrentAria2PollResponse', {
        requestId: data.requestId, ok: false, error: e && e.message ? e.message : 'poll_failed',
      });
    }
  }

  // ---------------- aria2 直链下载（NAS 服务端离线下载） ----------------

  async aria2DownloadAdd(data = {}) {
    const settings = libtorrentSettings.getSettings();
    if (!settings.aria2_enabled) {
      this.send('libtorrentAria2DownloadAddResponse', {
        requestId: data.requestId, ok: false, error: 'aria2_disabled',
      });
      return;
    }
    try {
      const aria2 = this._ensureAria2();
      const r = await aria2.addDownload({
        url: data.url,
        dir: data.dir || settings.save_dir || undefined,
        filename: data.filename || undefined,
      });
      this.send('libtorrentAria2DownloadAddResponse', {
        requestId: data.requestId, ok: !!r.ok, gid: r.gid,
      });
    } catch (e) {
      this.send('libtorrentAria2DownloadAddResponse', {
        requestId: data.requestId, ok: false, error: e && e.message ? e.message : 'add_failed',
      });
    }
  }

  /**
   * aria2 直连下载详情页 .torrent → 注入 libtorrent，跳过 DHT 慢解析。
   * 注入前按 infohash 校验直链种子与目标是否一致（站点顺序兜底可能错配），
   * 不一致立刻撤回，让调用方回退到原 magnet DHT 流程。
   */
  async aria2TorrentAdd(data = {}) {
    const settings = libtorrentSettings.getSettings();
    const url = String(data.url || '').trim();
    const isHttpTorrent = /^https?:\/\//i.test(url);
    // http/https 的 .torrent 直链走服务端代理感知直取（libtorrentDirectFetch）：
    // aria2 不读系统代理，境外/受限直链会一直「下不动」；这类请求不依赖 aria2 开关。
    if (!settings.aria2_enabled && !isHttpTorrent) {
      this.send('libtorrentAria2TorrentAddResponse', {
        requestId: data.requestId, ok: false, error: 'aria2_disabled',
      });
      return;
    }
    // 既接受详情页 .torrent 直链，也接受 magnet 本身：
    // aria2 用 bt-metadata-only 从磁力直取元数据，比 libtorrent 纯 DHT 快且成功率高。
    if (!/^(https?|ftp):\/\/|^magnet:\?/i.test(url)) {
      this.send('libtorrentAria2TorrentAddResponse', {
        requestId: data.requestId, ok: false, error: 'bad_torrent_url',
      });
      return;
    }
    try {
      let meta = null;
      if (isHttpTorrent) {
        // 1) 首选：服务端按系统代理路由直接拉 .torrent（与浏览器同线路，快）。
        try {
          const f = await fetchTorrentBuffer(url, {
            timeoutMs: 12000,
            maxBytes: 20 * 1024 * 1024,
            proxy: settings.download_proxy || '',
          });
          if (!f.buffer || !f.buffer.length || f.buffer[0] !== 0x64) throw new Error('bad_torrent_file');
          meta = {
            ok: true,
            base64: f.buffer.toString('base64'),
            size: f.buffer.length,
            via_proxy: !!f.viaProxy,
            from: 'http',
          };
          this.getLogger().info('[libtorrent] direct torrent fetch ok: size=' + meta.size + ' via_proxy=' + (f.viaProxy ? '1' : '0') + ' via=' + (f.proxy || 'direct'));
        } catch (directErr) {
          const dm = String((directErr && directErr.message) || directErr);
          this.getLogger().warn('[libtorrent] direct torrent fetch failed, fallback aria2: ' + dm + ' | ' + url);
        }
      }
      // 2) 直取失败 / 磁力：仍交给 aria2（直连失败自动走 download_proxy）。
      if (!meta) {
        const aria2 = this._ensureAria2();
        meta = await aria2.fetchTorrentMeta(url, {
          timeoutMs: Number(data.timeoutMs) || 30000,
          expectedInfohash: data.infohash,
        });
      }
      this.getLogger().info('[libtorrent] meta ready: size=' + meta.size + ' via_proxy=' + (meta.via_proxy ? '1' : '0'));
      if (!this.httpPort || !(await this.healthz())) throw new Error('sidecar_not_running');
      const sidecarPort = this.httpPort;
      this.getLogger().info('[libtorrent] sidecar add begin: port=' + sidecarPort + ' b64len=' + meta.base64.length);
      const added = await httpPostJson(sidecarPort, '/api/add', {
        source: meta.base64,
        base64: true,
        paused: false,
        sequential: !!data.sequential,
        save_path: String(data.saveDir || settings.save_dir || ''),
        metadata_only: data.metadataOnly !== false,
      }, 20000);
      this.getLogger().info('[libtorrent] sidecar add done: ok=' + !!(added && added.ok));
      if (!added || !added.ok) throw new Error((added && added.error) || 'add_failed');
      const expected = String(data.infohash || '').toLowerCase();
      const actual = String(added.infohash || '').toLowerCase();
      if (expected && actual && expected !== actual) {
        // 直链指向了另一个种子：立刻撤回，不污染任务列表，调用方回退 magnet DHT
        try { await httpPostJson(sidecarPort, '/api/remove', { hash: actual, delete_files: false }, 5000); } catch (_) {}
        this.send('libtorrentAria2TorrentAddResponse', {
          requestId: data.requestId, ok: false, error: 'infohash_mismatch',
        });
        return;
      }
      this.getLogger().info('[libtorrent] aria2 torrent meta injected', actual, 'from', url);
      this.send('libtorrentAria2TorrentAddResponse', {
        requestId: data.requestId,
        ok: true,
        infohash: actual,
        name: added.name || '',
        files: added.files || [],
        source: url,
      });
    } catch (e) {
      const errMsg = (e && (e.message || e.stack)) ? String(e.message || e.stack) : String(e || 'fetch_meta_failed');
      this.getLogger().warn('[libtorrent] aria2TorrentAdd failed: ' + errMsg + ' | ' + url);
      this.send('libtorrentAria2TorrentAddResponse', {
        requestId: data.requestId, ok: false,
        error: errMsg,
      });
    }
  }

  async aria2DownloadList(data = {}) {
    try {
      const aria2 = this._ensureAria2();
      const list = aria2.isRunning() ? await aria2.listDownloads() : [];
      this.send('libtorrentAria2DownloadListResponse', {
        requestId: data.requestId, ok: true, downloads: list,
      });
    } catch (e) {
      this.send('libtorrentAria2DownloadListResponse', {
        requestId: data.requestId, ok: false, downloads: [], error: e && e.message ? e.message : 'list_failed',
      });
    }
  }

  async aria2DownloadAction(data = {}) {
    try {
      const aria2 = this._ensureAria2();
      const r = await aria2.downloadAction(data.gid, data.action);
      this.send('libtorrentAria2DownloadActionResponse', {
        requestId: data.requestId, ok: !!r.ok,
      });
    } catch (e) {
      this.send('libtorrentAria2DownloadActionResponse', {
        requestId: data.requestId, ok: false, error: e && e.message ? e.message : 'action_failed',
      });
    }
  }

  // ==================== eD2K / Kad（aMule） ====================

  async ed2kStatus(data = {}) {
    const settings = libtorrentSettings.getSettings();
    const amule = this._ensureAmule();
    let network = null;
    if (amule.isRunning() && amule.token) {
      try { network = await amule.getNetworkStatus(); } catch (_) {}
    }
    this.send('libtorrentEd2kStatusResponse', {
      requestId: data.requestId,
      enabled: !!settings.ed2k_enabled,
      running: !!amule.isRunning(),
      status: amule.getStatus(),
      network: network && { ed2k: network.ed2k, kad: network.kad },
    });
  }

  async ed2kDownloads(data = {}) {
    try {
      const amule = this._ensureAmule();
      const list = amule.isRunning() ? await amule.listDownloads() : [];
      this.send('libtorrentEd2kDownloadsResponse', { requestId: data.requestId, ok: true, downloads: list });
    } catch (e) {
      this.send('libtorrentEd2kDownloadsResponse', {
        requestId: data.requestId, ok: false, downloads: [], error: e && e.message ? e.message : 'list_failed',
      });
    }
  }

  async ed2kAdd(data = {}) {
    const settings = libtorrentSettings.getSettings();
    if (!settings.ed2k_enabled) {
      this.send('libtorrentEd2kAddResponse', { requestId: data.requestId, ok: false, error: 'ed2k_disabled' });
      return;
    }
    try {
      const amule = this._ensureAmule();
      const r = await amule.addDownloads(data.links || data.urls || data.link);
      if (settings.ed2k_connect_ed2k !== false) {
        amule.connect(settings.ed2k_kad_enabled === false ? 'ed2k' : 'both').catch(() => {});
      }
      this.send('libtorrentEd2kAddResponse', { requestId: data.requestId, ok: !!r.ok, results: r.results });
    } catch (e) {
      this.send('libtorrentEd2kAddResponse', {
        requestId: data.requestId, ok: false, error: e && e.message ? e.message : 'add_failed',
      });
    }
  }

  async ed2kAction(data = {}) {
    try {
      const amule = this._ensureAmule();
      const r = await amule.downloadAction(data.hash, data.action);
      this.send('libtorrentEd2kActionResponse', { requestId: data.requestId, ok: !!r.ok });
    } catch (e) {
      this.send('libtorrentEd2kActionResponse', {
        requestId: data.requestId, ok: false, error: e && e.message ? e.message : 'action_failed',
      });
    }
  }

  async ed2kNetwork(data = {}) {
    try {
      const amule = this._ensureAmule();
      const action = data.action || 'connect';
      const network = data.network || 'both';
      if (action === 'disconnect') await amule.disconnect(network);
      else await amule.connect(network);
      this.send('libtorrentEd2kNetworkResponse', { requestId: data.requestId, ok: true });
    } catch (e) {
      this.send('libtorrentEd2kNetworkResponse', {
        requestId: data.requestId, ok: false, error: e && e.message ? e.message : 'network_failed',
      });
    }
  }

  async ed2kSearch(data = {}) {
    try {
      const amule = this._ensureAmule();
      const r = await amule.search(data.query, { type: data.type || 'global' });
      this.send('libtorrentEd2kSearchResponse', { requestId: data.requestId, ok: true, search: r });
    } catch (e) {
      this.send('libtorrentEd2kSearchResponse', {
        requestId: data.requestId, ok: false, error: e && e.message ? e.message : 'search_failed',
      });
    }
  }

  async ed2kSearchResults(data = {}) {
    try {
      const amule = this._ensureAmule();
      const r = await amule.searchResults(data.searchId);
      this.send('libtorrentEd2kSearchResultsResponse', { requestId: data.requestId, ok: true, results: r });
    } catch (e) {
      this.send('libtorrentEd2kSearchResultsResponse', {
        requestId: data.requestId, ok: false, error: e && e.message ? e.message : 'results_failed',
      });
    }
  }

  async ed2kServersUpdate(data = {}) {
    try {
      const amule = this._ensureAmule();
      await amule.ensureStarted();
      const r = await amule.updateServers(data.url);
      this.send('libtorrentEd2kServersUpdateResponse', {
        requestId: data.requestId, ok: !!r.ok, started: !!r.started, busy: !!r.busy,
      });
    } catch (e) {
      this.send('libtorrentEd2kServersUpdateResponse', {
        requestId: data.requestId, ok: false, error: e && e.message ? e.message : 'update_failed',
      });
    }
  }

  async ed2kServers(data = {}) {
    try {
      const amule = this._ensureAmule();
      const r = await amule.listServers();
      this.send('libtorrentEd2kServersResponse', {
        requestId: data.requestId, ok: true, servers: r.servers || [], total: r.total || 0,
      });
    } catch (e) {
      this.send('libtorrentEd2kServersResponse', {
        requestId: data.requestId, ok: false, servers: [], total: 0,
        error: e && e.message ? e.message : 'list_failed',
      });
    }
  }

  async ed2kKadBootstrap(data = {}) {
    try {
      const amule = this._ensureAmule();
      const r = await amule.kadBootstrap();
      this.send('libtorrentEd2kKadBootstrapResponse', {
        requestId: data.requestId, ok: !!r.ok, error: r.error || null,
      });
    } catch (e) {
      this.send('libtorrentEd2kKadBootstrapResponse', {
        requestId: data.requestId, ok: false, error: e && e.message ? e.message : 'bootstrap_failed',
      });
    }
  }

  // ---- eD2K server.met 自动更新 ----
  _startEd2kServerScheduler() {
    if (this._ed2kServerTimer) return;
    this._ed2kServerTimer = setInterval(() => {
      this._ed2kServerTick().catch(err => {
        this.getLogger().warn('[libtorrent] ed2k server tick failed', err && err.message);
      });
    }, 10 * 60 * 1000); // 每 10 分钟检查一次是否到期
    if (this._ed2kServerTimer.unref) this._ed2kServerTimer.unref();
    this.getLogger().info('[libtorrent] ed2k server scheduler started');
  }

  _stopEd2kServerScheduler() {
    if (this._ed2kServerTimer) {
      clearInterval(this._ed2kServerTimer);
      this._ed2kServerTimer = null;
    }
  }

  async _ed2kServerTick() {
    const settings = libtorrentSettings.getSettings();
    if (!settings.ed2k_enabled || !settings.ed2k_server_auto_update) return;
    const urls = Array.isArray(settings.ed2k_server_met_urls) ? settings.ed2k_server_met_urls : [];
    if (!urls.length) return;
    const hours = Math.max(1, Number(settings.ed2k_server_update_hours) || 24);
    const now = Date.now();
    const last = this._ed2kServerLastUpdate || 0;
    if (now - last < hours * 3600 * 1000) return;
    const amule = this._ensureAmule();
    if (!amule.isRunning()) return;
    // 依次拉取，命中一个有效 server.met 即可（aMule 会合并导入）。
    let anyOk = false;
    for (const url of urls) {
      try {
        const r = await amule.updateServers(url);
        if (r && r.ok) { anyOk = true; break; }
      } catch (_) {}
    }
    if (anyOk) {
      this._ed2kServerLastUpdate = now;
      this.getLogger().info('[libtorrent] ed2k server list auto-updated');
    }
  }

}

module.exports = { LibtorrentWorker, WORKER_NAME, libtorrentPath, httpGetJson };
