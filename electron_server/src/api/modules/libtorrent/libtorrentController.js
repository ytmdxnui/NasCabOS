'use strict';

const fs = require('fs');
const http = require('http');
const multer = require('multer');
const ResponseUtil = require('../../apiUtils/responseUtil');
const { LibtorrentService } = require('./libtorrentService');
const libtorrentSettings = require('./libtorrentSettings');
const taskStore = require('./libtorrentTaskStore');
const postProcess = require('./libtorrentPostProcess');
const trackerList = require('./libtorrentTrackers');
const natProbe = require('./libtorrentNatProbe');
const libtorrentLinkRouter = require('./libtorrentLinkRouter');

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } });

function parseJsonArray(v) {
  if (Array.isArray(v)) return v;
  if (typeof v === 'string') {
    try {
      const p = JSON.parse(v);
      return Array.isArray(p) ? p : [];
    } catch (_) {
      return [];
    }
  }
  return [];
}

function boolOf(v) {
  return v === true || v === 'true' || v === 1 || v === '1';
}

class LibtorrentController {
  constructor() {
    this.service = new LibtorrentService();
    this._postProcessed = new Set();
    this._lastTrashPrune = 0;
    this._natCache = null;
    this._natInFlight = null;
  }

  // The sidecar's nat_type is a hardcoded placeholder, so the real value comes
  // from libtorrentNatProbe. A probe costs ~2s of UDP round trips, far too slow
  // for the stats poll, hence the cache; concurrent callers share one in-flight
  // probe instead of stampeding the STUN servers.
  async _natInfo({ force = false, bindPort = 0, maxAgeMs = 10 * 60 * 1000, background = false } = {}) {
    const now = Date.now();
    if (!force && this._natCache && now - this._natCache.at < maxAgeMs) {
      return this._natCache.value;
    }
    if (background) {
      // Never make the caller wait: start the probe and report "still probing".
      if (!this._natInFlight) this._natInfo({ force: true, bindPort });
      return this._natCache ? this._natCache.value : { nat_type: 'probing', reachable: false, reason: 'probe_in_progress' };
    }
    if (this._natInFlight) return this._natInFlight;
    this._natInFlight = (async () => {
      try {
        const result = await natProbe.probe({ bindPort });
        this._natCache = { at: Date.now(), value: result };
        return result;
      } catch (e) {
        const failure = {
          ok: false,
          nat_type: 'unknown',
          reachable: false,
          reason: 'probe_error',
          error: e.message || 'probe_error',
        };
        this._natCache = { at: Date.now(), value: failure };
        return failure;
      } finally {
        this._natInFlight = null;
      }
    })();
    return this._natInFlight;
  }

  // Fire-and-forget hardlink pass for torrents that just finished. Kept off the
  // list() response path so a slow disk never delays the UI poll.
  _schedulePostProcess(port, list) {
    const settings = libtorrentSettings.getSettings();
    if (!settings.auto_hardlink || !settings.hardlink_dir) return;
    // Keep the dedupe set bounded; the list page never holds this many active tasks.
    if (this._postProcessed.size > 512) this._postProcessed.clear();
    for (const t of list) {
      if (!t.finished) continue;
      if (this._postProcessed.has(t.infohash)) continue;
      if (!postProcess.needsPostProcess(t.infohash, t)) {
        this._postProcessed.add(t.infohash);
        continue;
      }
      this._postProcessed.add(t.infohash);
      this._doPostProcess(port, t, settings);
    }
  }

  async _doPostProcess(port, item, settings) {
    try {
      const data = await this.service.callSidecar(
        port, 'GET', '/api/files?hash=' + encodeURIComponent(item.infohash)
      );
      const files = (data && Array.isArray(data.files)) ? data.files : [];
      await postProcess.runPostProcess(item.infohash, item, files, settings);
    } catch (_) {
      // Left unmarked so the next poll retries.
      this._postProcessed.delete(item.infohash);
    }
  }

  // Expire recycle-bin bookkeeping entries past the retention window. Throttled
  // to once a minute regardless of how often the UI polls.
  _maybePruneTrash() {
    const now = Date.now();
    if (now - this._lastTrashPrune < 60 * 1000) return;
    this._lastTrashPrune = now;
    try {
      postProcess.pruneTrash();
    } catch (_) {}
  }

  async getStatus(req, res) {
    try {
      const st = await this.service.getStatus();
      return ResponseUtil.success(req, res, st, 'common.SUCCESS', 200);
    } catch (e) {
      return ResponseUtil.success(req, res, { running: false, error: e.message }, 'common.SUCCESS', 200);
    }
  }

  async start(req, res) {
    try {
      const data = await this.service.start(req.body || {});
      if (!data.ok && !data.running) {
        return ResponseUtil.error(req, res, data.error || 'common.ERROR', 500);
      }
      return ResponseUtil.success(req, res, data, 'common.SUCCESS', 200);
    } catch (e) {
      return ResponseUtil.error(req, res, e.message || 'common.ERROR', 500);
    }
  }

  async stop(req, res) {
    try {
      const data = await this.service.stop();
      return ResponseUtil.success(req, res, data, 'common.SUCCESS', 200);
    } catch (e) {
      return ResponseUtil.error(req, res, e.message || 'common.ERROR', 500);
    }
  }

  async list(req, res) {
    try {
      const port = await this.service.ensurePort();
      const data = await this.service.callSidecar(port, 'GET', '/api/list');
      const meta = taskStore.listAll();
      const list = (data.torrents || [])
        .filter(t => !(meta[t.infohash] && meta[t.infohash].trashed))
        .map(t => {
          const m = meta[t.infohash];
          return {
            ...t,
            tags: m && Array.isArray(m.tags) ? m.tags : [],
            added_at: (m && m.added_at) || (t.added_time ? t.added_time * 1000 : 0),
            source: m && m.source ? m.source : '',
            hardlinked: !!(m && m.hardlinked),
          };
        });
      this._maybePruneTrash();
      const trashCount = taskStore.listTrash().length;
      this._schedulePostProcess(port, list);
      return ResponseUtil.success(req, res, { torrents: list, trash_count: trashCount }, 'common.SUCCESS', 200);
    } catch (e) {
      return ResponseUtil.error(req, res, e.message || 'common.ERROR', 500);
    }
  }

  async stats(req, res) {
    try {
      const port = await this.service.ensurePort();
      const data = await this.service.callSidecar(port, 'GET', '/api/stats');
      const trashCount = taskStore.listTrash().length;
      const settings = libtorrentSettings.getSettings();
      const nat = await this._natInfo({ bindPort: settings.peer_port, background: true });
      return ResponseUtil.success(
        req,
        res,
        {
          ...(data.stats || {}),
          trash_count: trashCount,
          nat_type: nat.nat_type,
          nat_reachable: !!nat.reachable,
          nat_reason: nat.reason || '',
          nat_port_preserved: !!nat.port_preserved,
          nat_probed_at:
            this._natCache && this._natCache.value.nat_type !== 'probing'
              ? this._natCache.at
              : 0,
        },
        'common.SUCCESS',
        200
      );
    } catch (e) {
      return ResponseUtil.error(req, res, e.message || 'common.ERROR', 500);
    }
  }

  async portCheck(req, res) {
    try {
      const port = await this.service.ensurePort();
      const data = await this.service.callSidecar(port, 'GET', '/api/stats');
      const s = data.stats || {};
      const settings = libtorrentSettings.getSettings();
      // An explicit check should not serve a stale verdict.
      const force = boolOf((req.body && req.body.force) || (req.query && req.query.force));
      const nat = await this._natInfo({ force, bindPort: settings.peer_port });

      let level = 'unknown';
      if (s.port_status === 'open') level = 'ok';
      else if (s.port_status === 'mapped') level = 'ok';
      else if (s.port_status === 'closed') level = 'error';

      // STUN tells us whether the LAN can be reached from outside at all; the
      // sidecar only knows about traffic it happened to see. When STUN says
      // unreachable, that outranks a merely "unknown" sidecar verdict.
      let advice = 'none';
      if (nat.nat_type === 'symmetric') advice = 'symmetric_need_relay';
      else if (nat.nat_type === 'blocked') advice = 'stun_blocked';
      else if (!nat.reachable && s.port_status !== 'open') advice = 'port_map_required';
      else if (nat.reachable || s.port_status === 'open') advice = 'reachable';

      return ResponseUtil.success(
        req,
        res,
        {
          level,
          port_status: s.port_status || 'unknown',
          nat_type: nat.nat_type || s.nat_type || 'unknown',
          nat_reachable: !!nat.reachable,
          nat_reason: nat.reason || '',
          nat_port_preserved: !!nat.port_preserved,
          nat_unique_mappings: nat.unique_mappings || 0,
          nat_mapped: nat.mapped || [],
          nat_servers_ok: nat.servers_ok || 0,
          nat_servers_tried: nat.servers_tried || 0,
          nat_elapsed_ms: nat.elapsed_ms || 0,
          advice,
          listen_port: s.listen_port || settings.peer_port,
          listen_ok: !!s.listen_ok,
          portmap_ok: !!s.portmap_ok,
          incoming_connections: s.incoming_connections || 0,
          dht_nodes: s.dht_nodes || 0,
          upnp_enabled: settings.enable_upnp,
          natpmp_enabled: settings.enable_natpmp,
        },
        'common.SUCCESS',
        200
      );
    } catch (e) {
      return ResponseUtil.error(req, res, e.message || 'common.ERROR', 500);
    }
  }

  async status(req, res) {
    try {
      const hash = (req.query && req.query.hash) || (req.body && req.body.hash) || '';
      const port = await this.service.ensurePort();
      const data = await this.service.callSidecar(port, 'GET', '/api/status?hash=' + encodeURIComponent(hash));
      const t = data.torrent || null;
      if (t) {
        const m = taskStore.get(hash);
        if (m) {
          t.tags = Array.isArray(m.tags) ? m.tags : [];
          t.added_at = m.added_at || t.added_at;
        }
      }
      return ResponseUtil.success(req, res, t, 'common.SUCCESS', 200);
    } catch (e) {
      return ResponseUtil.error(req, res, e.message || 'common.ERROR', 500);
    }
  }

  async files(req, res) {
    try {
      const hash = (req.query && req.query.hash) || (req.body && req.body.hash) || '';
      const port = await this.service.ensurePort();
      const data = await this.service.callSidecar(port, 'GET', '/api/files?hash=' + encodeURIComponent(hash));
      return ResponseUtil.success(req, res, data.files || [], 'common.SUCCESS', 200);
    } catch (e) {
      return ResponseUtil.error(req, res, e.message || 'common.ERROR', 500);
    }
  }

  async trackers(req, res) {
    try {
      const hash = req.params.hash || (req.query && req.query.hash) || '';
      const port = await this.service.ensurePort();
      const data = await this.service.callSidecar(port, 'GET', '/api/trackers?hash=' + encodeURIComponent(hash));
      return ResponseUtil.success(req, res, data.trackers || [], 'common.SUCCESS', 200);
    } catch (e) {
      return ResponseUtil.error(req, res, e.message || 'common.ERROR', 500);
    }
  }

  async trackerAction(req, res) {
    try {
      const body = req.body || {};
      const hash = body.hash || body.infohash || '';
      const action = body.action || 'add';
      const url = (body.url || '').trim();
      if (!hash || (action !== 'reannounce' && !url)) {
        return ResponseUtil.error(req, res, 'common.INVALID_PARAMS', 400);
      }
      const port = await this.service.ensurePort();
      const data = await this.service.callSidecar(port, 'POST', '/api/trackers', { hash, action, url });
      return ResponseUtil.success(req, res, data, 'common.SUCCESS', 200);
    } catch (e) {
      return ResponseUtil.error(req, res, e.message || 'common.ERROR', 500);
    }
  }

  // Push the settings tracker list onto every live torrent. Runs sequentially
  // because the sidecar handles one request at a time per torrent.
  async applyTrackers(req, res) {
    try {
      const settings = libtorrentSettings.getSettings();
      const port = await this.service.ensurePort();
      const list = await this.service.callSidecar(port, 'GET', '/api/list');
      const torrents = (list && Array.isArray(list.torrents)) ? list.torrents : [];
      const urls = settings.custom_trackers || [];
      const applied = [];
      const failed = [];
      for (const t of torrents) {
        for (const url of urls) {
          try {
            await this.service.callSidecar(port, 'POST', '/api/trackers', {
              hash: t.infohash,
              action: 'add',
              url,
            });
          } catch (e) {
            failed.push({ hash: t.infohash, url, error: e.message || 'failed' });
          }
        }
        try {
          await this.service.callSidecar(port, 'POST', '/api/trackers', {
            hash: t.infohash,
            action: 'reannounce',
            url: '',
          });
          applied.push(t.infohash);
        } catch (_) {}
      }
      return ResponseUtil.success(
        req, res,
        { ok: true, torrents: torrents.length, trackers: urls.length, applied, failed: failed.slice(0, 20) },
        'common.SUCCESS', 200
      );
    } catch (e) {
      return ResponseUtil.error(req, res, e.message || 'common.ERROR', 500);
    }
  }

  // Best-effort: append the configured tracker list to a freshly added task.
  _addTrackers(port, hash, urls) {
    if (!hash || !urls || !urls.length) return;
    (async () => {
      for (const url of urls) {
        try {
          await this.service.callSidecar(port, 'POST', '/api/trackers', { hash, action: 'add', url });
        } catch (_) {}
      }
      try {
        await this.service.callSidecar(port, 'POST', '/api/trackers', { hash, action: 'reannounce', url: '' });
      } catch (_) {}
    })();
  }

  async peers(req, res) {
    try {
      const hash = req.params.hash || (req.query && req.query.hash) || '';
      const port = await this.service.ensurePort();
      const data = await this.service.callSidecar(port, 'GET', '/api/peers?hash=' + encodeURIComponent(hash));
      return ResponseUtil.success(req, res, data.peers || [], 'common.SUCCESS', 200);
    } catch (e) {
      return ResponseUtil.error(req, res, e.message || 'common.ERROR', 500);
    }
  }

  uploadMiddleware(req, res, next) {
    return upload.single('torrent')(req, res, next);
  }

  async addOne(req, res) {
    try {
      const body = req.body || {};
      let source = body.source || body.url || '';
      let isBase64 = false;

      if (req.file && req.file.buffer) {
        source = req.file.buffer.toString('base64');
        isBase64 = true;
      } else if (body.base64) {
        source = body.base64;
        isBase64 = true;
      } else if (source && /\.(torrent)$/i.test(source) && fs.existsSync(source)) {
        source = fs.readFileSync(source).toString('base64');
        isBase64 = true;
      }

      if (!source) return ResponseUtil.error(req, res, 'common.INVALID_PARAMS', 400);

      const settings = libtorrentSettings.getSettings();
      const selectFiles = parseJsonArray(body.select_files);
      // 仅取元数据模式：不暂停（暂停会连不上 peer/tracker 拿不到元数据），但默认
      // 不下载任何文件数据；文件列表就绪后由前端选好文件再 setFilePriorities 开下。
      const metadataOnly = boolOf(body.metadata_only);
      const paused = metadataOnly
        ? false
        : (body.paused === undefined ? !settings.auto_start : boolOf(body.paused));
      const sequential = body.sequential === undefined
        ? settings.sequential_default
        : boolOf(body.sequential);
      const saveDir = typeof body.save_dir === 'string' && body.save_dir.trim()
        ? body.save_dir.trim()
        : (typeof body.save_path === 'string' ? body.save_path.trim() : '');

      // 自动路由：http(s)/ftp 普通文件直链交给 aria2 服务端下载，其余（磁力/.torrent/
      // base64）仍走 libtorrent。调用方若显式 force_engine 可覆盖（'bt' | 'aria2'）。
      const cls = libtorrentLinkRouter.classifySource(source);
      const forceEngine = typeof body.force_engine === 'string' ? body.force_engine : '';
      // eD2K → aMule 引擎。
      const routeToEd2k = forceEngine === 'ed2k' ||
        (forceEngine !== 'bt' && forceEngine !== 'aria2' && libtorrentLinkRouter.isEd2k(cls.kind));
      if (routeToEd2k) {
        if (!settings.ed2k_enabled) {
          return ResponseUtil.error(req, res, 'ed2k_disabled', 400);
        }
        const space = await postProcess.checkFreeSpace(saveDir || settings.save_dir);
        if (!space.ok) return ResponseUtil.error(req, res, 'disk_space_low', 400);
        const dl = await this.service.ed2kAdd([cls.url || source]);
        if (!dl.ok) return ResponseUtil.error(req, res, dl.error || 'add_failed', 400);
        return ResponseUtil.success(
          req, res,
          { ok: true, engine: 'ed2k', kind: cls.kind, url: cls.url || source, results: dl.results },
          'common.SUCCESS', 200
        );
      }
      const routeToAria2 = forceEngine === 'aria2' ||
        (forceEngine !== 'bt' && forceEngine !== 'ed2k' && libtorrentLinkRouter.isDirectDownload(cls.kind));
      if (routeToAria2) {
        if (!settings.aria2_enabled) {
          return ResponseUtil.error(req, res, 'aria2_disabled', 400);
        }
        const space = await postProcess.checkFreeSpace(saveDir || settings.save_dir);
        if (!space.ok) return ResponseUtil.error(req, res, 'disk_space_low', 400);
        const dl = await this.service.aria2DownloadAdd(cls.url || source, saveDir || undefined);
        if (!dl.ok) return ResponseUtil.error(req, res, dl.error || 'add_failed', 400);
        return ResponseUtil.success(
          req, res,
          { ok: true, engine: 'aria2', gid: dl.gid, kind: cls.kind, url: cls.url || source },
          'common.SUCCESS', 200
        );
      }

      const port = await this.service.ensurePort();
      const space = await postProcess.checkFreeSpace(saveDir || settings.save_dir);
      if (!space.ok) {
        return ResponseUtil.error(req, res, 'disk_space_low', 400);
      }
      const data = await this.service.callSidecar(port, 'POST', '/api/add', {
        source,
        base64: isBase64,
        paused,
        sequential,
        save_path: saveDir || settings.save_dir,
        select_files: selectFiles,
        metadata_only: metadataOnly,
      }, 60000);
      if (!data.ok) return ResponseUtil.error(req, res, data.error || 'common.ERROR', 400);

      const tags = parseJsonArray(body.tags);
      taskStore.upsert({
        hash: data.infohash,
        name: data.name || '',
        source: isBase64 ? '' : String(source).slice(0, 4096),
        save_path: saveDir || settings.save_dir,
      });
      if (tags.length) taskStore.setTaskTags(data.infohash, tags);
      if (settings.auto_add_trackers && (settings.custom_trackers || []).length) {
        this._addTrackers(port, data.infohash, settings.custom_trackers);
      }
      return ResponseUtil.success(req, res, { ...data, tags }, 'common.SUCCESS', 200);
    } catch (e) {
      return ResponseUtil.error(req, res, e.message || 'common.ERROR', 500);
    }
  }

  // Batch add: body.sources = [magnet|url, ...] with shared options.
  async add(req, res) {
    const body = req.body || {};
    if (!Array.isArray(body.sources)) {
      return this.addOne(req, res);
    }
    try {
      const sources = body.sources.map(s => String(s || '').trim()).filter(Boolean);
      if (!sources.length) return ResponseUtil.error(req, res, 'common.INVALID_PARAMS', 400);
      const settings = libtorrentSettings.getSettings();
      const metadataOnly = boolOf(body.metadata_only);
      const batchSelectFiles = parseJsonArray(body.select_files);
      const paused = metadataOnly
        ? false
        : (body.paused === undefined ? !settings.auto_start : boolOf(body.paused));
      const sequential = body.sequential === undefined
        ? settings.sequential_default
        : boolOf(body.sequential);
      const saveDir = typeof body.save_dir === 'string' && body.save_dir.trim()
        ? body.save_dir.trim()
        : settings.save_dir;
      const tags = parseJsonArray(body.tags);
      const results = [];
      const space = await postProcess.checkFreeSpace(saveDir);
      if (!space.ok) return ResponseUtil.error(req, res, 'disk_space_low', 400);

      // 先按链接类型分流：直链交给 aria2，BT 走 sidecar。sidecar 端口按需懒启动，
      // 只有确实存在 BT 链接时才需要它（纯直链批量不拉起 libtorrent）。
      const btSources = [];
      const directSources = [];
      const ed2kSources = [];
      for (const src of sources.slice(0, 200)) {
        const cls = libtorrentLinkRouter.classifySource(src);
        if (libtorrentLinkRouter.isEd2k(cls.kind)) {
          ed2kSources.push(cls.url || src);
        } else if (libtorrentLinkRouter.isDirectDownload(cls.kind)) {
          directSources.push(cls.url || src);
        } else {
          btSources.push(src);
        }
      }

      // eD2K → aMule（未启用时逐条记失败）。
      if (ed2kSources.length) {
        if (!settings.ed2k_enabled) {
          for (const src of ed2kSources) results.push({ source: src, ok: false, engine: 'ed2k', error: 'ed2k_disabled' });
        } else {
          try {
            const dl = await this.service.ed2kAdd(ed2kSources);
            const rr = (dl && Array.isArray(dl.results)) ? dl.results : [];
            if (rr.length) {
              for (const r of rr) results.push({ source: r.id || '', ok: !!r.ok, engine: 'ed2k', error: r.error || null });
            } else {
              const ok = !!(dl && dl.ok);
              for (const src of ed2kSources) results.push({ source: src, ok, engine: 'ed2k', error: ok ? null : ((dl && dl.error) || 'add_failed') });
            }
          } catch (e) {
            for (const src of ed2kSources) results.push({ source: src, ok: false, engine: 'ed2k', error: e.message || 'add_failed' });
          }
        }
      }

      // 直链 → aria2（未启用时逐条记失败，不阻断 BT 部分）。
      for (const url of directSources) {
        if (!settings.aria2_enabled) {
          results.push({ source: url, ok: false, engine: 'aria2', error: 'aria2_disabled' });
          continue;
        }
        try {
          const dl = await this.service.aria2DownloadAdd(url, saveDir || undefined);
          results.push(dl.ok
            ? { source: url, ok: true, engine: 'aria2', gid: dl.gid }
            : { source: url, ok: false, engine: 'aria2', error: dl.error || 'add_failed' });
        } catch (e) {
          results.push({ source: url, ok: false, engine: 'aria2', error: e.message || 'add_failed' });
        }
      }

      // BT → libtorrent sidecar。
      let port = null;
      if (btSources.length) {
        port = await this.service.ensurePort();
      }
      for (const src of btSources) {
        try {
          const data = await this.service.callSidecar(port, 'POST', '/api/add', {
            source: src,
            base64: false,
            paused,
            sequential,
            save_path: saveDir,
            select_files: batchSelectFiles,
            metadata_only: metadataOnly,
          }, 60000);
          if (data.ok) {
            taskStore.upsert({
              hash: data.infohash,
              name: data.name || '',
              source: src.slice(0, 4096),
              save_path: saveDir,
            });
            if (tags.length) taskStore.setTaskTags(data.infohash, tags);
            if (settings.auto_add_trackers && (settings.custom_trackers || []).length) {
              this._addTrackers(port, data.infohash, settings.custom_trackers);
            }
            results.push({ source: src, ok: true, engine: 'bt', infohash: data.infohash, name: data.name || '' });
          } else {
            results.push({ source: src, ok: false, engine: 'bt', error: data.error || 'add_failed' });
          }
        } catch (e) {
          results.push({ source: src, ok: false, engine: 'bt', error: e.message || 'add_failed' });
        }
      }
      const okCount = results.filter(r => r.ok).length;
      return ResponseUtil.success(
        req,
        res,
        { ok: okCount > 0, added: okCount, failed: results.length - okCount, results },
        'common.SUCCESS',
        200
      );
    } catch (e) {
      return ResponseUtil.error(req, res, e.message || 'common.ERROR', 500);
    }
  }

  async pause(req, res) {
    return this._simpleAction(req, res, '/api/pause');
  }

  async resume(req, res) {
    return this._simpleAction(req, res, '/api/resume');
  }

  async pauseAll(req, res) {
    try {
      const port = await this.service.ensurePort();
      const data = await this.service.callSidecar(port, 'POST', '/api/pause_all', {});
      return ResponseUtil.success(req, res, data, 'common.SUCCESS', 200);
    } catch (e) {
      return ResponseUtil.error(req, res, e.message || 'common.ERROR', 500);
    }
  }

  async resumeAll(req, res) {
    try {
      const port = await this.service.ensurePort();
      const data = await this.service.callSidecar(port, 'POST', '/api/resume_all', {});
      return ResponseUtil.success(req, res, data, 'common.SUCCESS', 200);
    } catch (e) {
      return ResponseUtil.error(req, res, e.message || 'common.ERROR', 500);
    }
  }

  async remove(req, res) {
    try {
      const body = req.body || {};
      const hash = body.hash || body.infohash || '';
      const port = await this.service.ensurePort();
      const data = await this.service.callSidecar(port, 'POST', '/api/remove', {
        hash,
        delete_files: boolOf(body.delete_files),
      });
      if (data && data.ok) taskStore.removeRecord(hash);
      return ResponseUtil.success(req, res, data, 'common.SUCCESS', 200);
    } catch (e) {
      return ResponseUtil.error(req, res, e.message || 'common.ERROR', 500);
    }
  }

  // Soft delete: remove task from engine, keep files, move record to recycle bin.
  async trash(req, res) {
    try {
      const body = req.body || {};
      const hash = body.hash || body.infohash || '';
      if (!hash) return ResponseUtil.error(req, res, 'common.INVALID_PARAMS', 400);
      const port = await this.service.ensurePort();
      await this.service.callSidecar(port, 'POST', '/api/remove', { hash, delete_files: false }).catch(() => {});
      taskStore.markTrashed(hash);
      return ResponseUtil.success(req, res, { ok: true }, 'common.SUCCESS', 200);
    } catch (e) {
      return ResponseUtil.error(req, res, e.message || 'common.ERROR', 500);
    }
  }

  async listTrash(req, res) {
    try {
      return ResponseUtil.success(req, res, taskStore.listTrash(), 'common.SUCCESS', 200);
    } catch (e) {
      return ResponseUtil.error(req, res, e.message || 'common.ERROR', 500);
    }
  }

  async restoreTrash(req, res) {
    try {
      const body = req.body || {};
      const hash = body.hash || body.infohash || '';
      const task = taskStore.get(hash);
      if (!task || !task.trashed) return ResponseUtil.error(req, res, 'task_not_found', 404);
      if (!task.source) {
        taskStore.restore(hash);
        return ResponseUtil.error(req, res, 'no_source', 400);
      }
      const port = await this.service.ensurePort();
      const settings = libtorrentSettings.getSettings();
      const data = await this.service.callSidecar(port, 'POST', '/api/add', {
        source: task.source,
        base64: false,
        paused: false,
        save_path: task.save_path || settings.save_dir,
        select_files: [],
      }, 60000);
      if (!data.ok) return ResponseUtil.error(req, res, data.error || 'common.ERROR', 400);
      taskStore.restore(hash);
      if (data.infohash !== hash) {
        taskStore.upsert({
          hash: data.infohash,
          name: data.name || task.name,
          source: task.source,
          save_path: task.save_path,
        });
        taskStore.removeRecord(hash);
      }
      return ResponseUtil.success(req, res, { ok: true, infohash: data.infohash }, 'common.SUCCESS', 200);
    } catch (e) {
      return ResponseUtil.error(req, res, e.message || 'common.ERROR', 500);
    }
  }

  async removeTrash(req, res) {
    try {
      const body = req.body || {};
      const hash = body.hash || body.infohash || '';
      if (!hash) return ResponseUtil.error(req, res, 'common.INVALID_PARAMS', 400);
      taskStore.removeRecord(hash);
      return ResponseUtil.success(req, res, { ok: true }, 'common.SUCCESS', 200);
    } catch (e) {
      return ResponseUtil.error(req, res, e.message || 'common.ERROR', 500);
    }
  }

  async emptyTrash(req, res) {
    try {
      const removed = taskStore.emptyTrash();
      return ResponseUtil.success(req, res, { ok: true, removed: removed.length }, 'common.SUCCESS', 200);
    } catch (e) {
      return ResponseUtil.error(req, res, e.message || 'common.ERROR', 500);
    }
  }

  async setPriorities(req, res) {
    try {
      const body = req.body || {};
      const hash = body.hash || body.infohash || '';
      const files = parseJsonArray(body.files);
      if (!hash || !files.length) {
        return ResponseUtil.error(req, res, 'common.INVALID_PARAMS', 400);
      }
      const port = await this.service.ensurePort();
      const data = await this.service.callSidecar(port, 'POST', '/api/priorities', {
        hash,
        files: files.map(n => Number(n)).filter(n => Number.isInteger(n)),
      });
      return ResponseUtil.success(req, res, data, 'common.SUCCESS', 200);
    } catch (e) {
      return ResponseUtil.error(req, res, e.message || 'common.ERROR', 500);
    }
  }

  async setFilePriorities(req, res) {
    try {
      const body = req.body || {};
      const hash = body.hash || body.infohash || '';
      const priorities = parseJsonArray(body.priorities);
      if (!hash || !priorities.length) {
        return ResponseUtil.error(req, res, 'common.INVALID_PARAMS', 400);
      }
      const port = await this.service.ensurePort();
      const data = await this.service.callSidecar(port, 'POST', '/api/file_priorities', {
        hash,
        priorities: priorities.map(n => Math.max(0, Math.min(7, Number(n) || 0))),
      });
      return ResponseUtil.success(req, res, data, 'common.SUCCESS', 200);
    } catch (e) {
      return ResponseUtil.error(req, res, e.message || 'common.ERROR', 500);
    }
  }

  async setSequential(req, res) {
    try {
      const body = req.body || {};
      const hash = body.hash || body.infohash || '';
      if (!hash) return ResponseUtil.error(req, res, 'common.INVALID_PARAMS', 400);
      const port = await this.service.ensurePort();
      const data = await this.service.callSidecar(port, 'POST', '/api/sequential', {
        hash,
        sequential: boolOf(body.sequential),
      });
      return ResponseUtil.success(req, res, data, 'common.SUCCESS', 200);
    } catch (e) {
      return ResponseUtil.error(req, res, e.message || 'common.ERROR', 500);
    }
  }

  /**
   * 播放优先：把目标文件提到最高优先级并预取首段，恢复被暂停/未激活的任务。
   * 播放器打开前先调用它，避免"点了播放但任务没启动 / 首包没下来直接报错"。
   */
  async preparePlayback(req, res) {
    try {
      const body = req.body || {};
      const hash = body.hash || body.infohash || '';
      const fileIndex = Number(body.file_index !== undefined ? body.file_index : body.fileIndex);
      const offset = Math.max(0, Number(body.offset) || 0);
      if (!hash || !Number.isInteger(fileIndex) || fileIndex < 0) {
        return ResponseUtil.error(req, res, 'common.INVALID_PARAMS', 400);
      }
      const port = await this.service.ensurePort();
      const data = await this.service.callSidecar(port, 'POST', '/api/prepare_playback', {
        hash,
        file_index: fileIndex,
        offset,
      });
      return ResponseUtil.success(req, res, data, 'common.SUCCESS', 200);
    } catch (e) {
      return ResponseUtil.error(req, res, e.message || 'common.ERROR', 500);
    }
  }

  // ---- task metadata / tags ----

  async updateTaskMeta(req, res) {
    try {
      const body = req.body || {};
      const hash = body.hash || body.infohash || '';
      if (!hash) return ResponseUtil.error(req, res, 'common.INVALID_PARAMS', 400);
      if (body.tags !== undefined) taskStore.setTaskTags(hash, parseJsonArray(body.tags));
      return ResponseUtil.success(req, res, { ok: true, meta: taskStore.get(hash) }, 'common.SUCCESS', 200);
    } catch (e) {
      return ResponseUtil.error(req, res, e.message || 'common.ERROR', 500);
    }
  }

  async getTags(req, res) {
    try {
      return ResponseUtil.success(req, res, taskStore.getTags(), 'common.SUCCESS', 200);
    } catch (e) {
      return ResponseUtil.error(req, res, e.message || 'common.ERROR', 500);
    }
  }

  async tagAction(req, res) {
    try {
      const body = req.body || {};
      const action = body.action || 'add';
      if (action === 'add') {
        const tag = taskStore.addTag(body.name, body.color);
        if (!tag) return ResponseUtil.error(req, res, 'common.INVALID_PARAMS', 400);
      } else if (action === 'rename') {
        taskStore.renameTag(body.name, body.newName);
      } else if (action === 'delete') {
        taskStore.deleteTag(body.name);
      }
      return ResponseUtil.success(req, res, { ok: true, tags: taskStore.getTags() }, 'common.SUCCESS', 200);
    } catch (e) {
      return ResponseUtil.error(req, res, e.message || 'common.ERROR', 500);
    }
  }

  // ---- settings ----

  async getTrackerList(req, res) {
    try {
      const settings = libtorrentSettings.getSettings();
      return ResponseUtil.success(req, res, {
        custom_trackers: settings.custom_trackers || [],
        defaults: trackerList.PUBLIC_TRACKERS,
        auto_add_trackers: !!settings.auto_add_trackers,
      }, 'common.SUCCESS', 200);
    } catch (e) {
      return ResponseUtil.error(req, res, e.message || 'common.ERROR', 500);
    }
  }

  // add / remove / reset one URL or the whole list, persisted in settings.
  async trackerListAction(req, res) {
    try {
      const body = req.body || {};
      const action = body.action || 'add';
      const settings = libtorrentSettings.getSettings();
      let list = (settings.custom_trackers || []).slice();
      if (action === 'reset') {
        list = trackerList.PUBLIC_TRACKERS.slice();
      } else if (action === 'add') {
        const url = String(body.url || '').trim();
        if (!url) return ResponseUtil.error(req, res, 'common.INVALID_PARAMS', 400);
        const normalized = trackerList.normalizeList([url]);
        if (!normalized.length) return ResponseUtil.error(req, res, 'invalid_tracker_url', 400);
        if (!list.includes(normalized[0])) list.unshift(normalized[0]);
      } else if (action === 'remove') {
        const url = String(body.url || '').trim();
        list = list.filter(u => u !== url);
      } else if (action === 'clear') {
        list = [];
      } else {
        return ResponseUtil.error(req, res, 'common.INVALID_PARAMS', 400);
      }
      const next = libtorrentSettings.saveSettings({ ...settings, custom_trackers: list });
      return ResponseUtil.success(req, res, {
        custom_trackers: next.custom_trackers,
      }, 'common.SUCCESS', 200);
    } catch (e) {
      return ResponseUtil.error(req, res, e.message || 'common.ERROR', 500);
    }
  }

  async getSettings(req, res) {
    try {
      const settings = libtorrentSettings.getSettings();
      return ResponseUtil.success(req, res, settings, 'common.SUCCESS', 200);
    } catch (e) {
      return ResponseUtil.error(req, res, e.message || 'common.ERROR', 500);
    }
  }

  async saveSettings(req, res) {
    try {
      const body = req.body || {};
      const before = libtorrentSettings.getSettings();
      const next = libtorrentSettings.saveSettings(body);
      // Push live-applicable settings to a running sidecar.
      let st = await this.service.getStatus().catch(() => ({}));
      if (st && st.running && st.http_port) {
        if (before.peer_port !== next.peer_port) {
          // Listen port is fixed at process start; restart the engine so it takes effect.
          await this.service.stop().catch(() => {});
          await this.service.start({ peer_port: next.peer_port }).catch(() => {});
        } else {
          await this.service
            .callSidecar(st.http_port, 'POST', '/api/settings', libtorrentSettings.toSidecarPayload(next))
            .catch(() => {});
        }
      }
      st = await this.service.getStatus().catch(() => ({}));
      return ResponseUtil.success(
        req,
        res,
        { settings: next, running: !!st.running },
        'common.SUCCESS',
        200
      );
    } catch (e) {
      return ResponseUtil.error(req, res, e.message || 'common.ERROR', 500);
    }
  }

  // ---- aria2 离线补源 ----
  async getAria2Status(req, res) {
    try {
      const settings = libtorrentSettings.getSettings();
      const st = await this.service.getAria2Status().catch(() => ({}));
      return ResponseUtil.success(req, res, {
        enabled: !!settings.aria2_enabled,
        running: !!st.running,
        status: st.status || null,
        settings: {
          aria2_enabled: settings.aria2_enabled,
          aria2_path: settings.aria2_path,
          aria2_max_tasks: settings.aria2_max_tasks,
          aria2_auto_offload: settings.aria2_auto_offload,
          aria2_min_seeds: settings.aria2_min_seeds,
          aria2_min_speed_kbps: settings.aria2_min_speed_kbps,
          aria2_stall_minutes: settings.aria2_stall_minutes,
          aria2_meta_timeout_sec: settings.aria2_meta_timeout_sec,
        },
      }, 'common.SUCCESS', 200);
    } catch (e) {
      return ResponseUtil.error(req, res, e.message || 'common.ERROR', 500);
    }
  }

  // 手动把某任务提交给 aria2 补源。
  async aria2Offload(req, res) {
    try {
      const body = req.body || {};
      const hash = (body.infohash || body.hash || '').trim();
      if (!hash) return ResponseUtil.error(req, res, 'infohash_required', 400);
      const data = await this.service.aria2Offload(hash, body.magnet || null);
      if (!data.ok) return ResponseUtil.error(req, res, data.error || 'offload_failed', 400);
      return ResponseUtil.success(req, res, data, 'common.SUCCESS', 200);
    } catch (e) {
      return ResponseUtil.error(req, res, e.message || 'common.ERROR', 500);
    }
  }

  async aria2Cancel(req, res) {
    try {
      const body = req.body || {};
      const hash = (body.infohash || body.hash || '').trim();
      if (!hash) return ResponseUtil.error(req, res, 'infohash_required', 400);
      const data = await this.service.aria2Cancel(hash);
      return ResponseUtil.success(req, res, data, 'common.SUCCESS', 200);
    } catch (e) {
      return ResponseUtil.error(req, res, e.message || 'common.ERROR', 500);
    }
  }

  // ---- aria2 直链下载（NAS 服务端离线下载 http/https/ftp） ----

  /**
   * aria2 直连/磁力直取元数据 → 注入 libtorrent。
   * body: { url(.torrent直链|magnet), infohash?, save_dir?, metadata_only?, sequential? }
   */
  async aria2TorrentAdd(req, res) {
    try {
      const body = req.body || {};
      const url = String(body.url || body.source || '').trim();
      if (!url) return ResponseUtil.error(req, res, 'common.INVALID_PARAMS', 400);
      const settings = libtorrentSettings.getSettings();
      // http/https .torrent 直链由服务端按系统代理路由直取，不依赖 aria2 开关
      if (!settings.aria2_enabled && !/^https?:\/\//i.test(url)) {
        return ResponseUtil.error(req, res, 'aria2_disabled', 400);
      }
      const saveDir = typeof body.save_dir === 'string' && body.save_dir.trim()
        ? body.save_dir.trim() : (typeof body.save_path === 'string' ? body.save_path.trim() : '');
      const data = await this.service.aria2TorrentAdd(url, {
        infohash: body.infohash,
        saveDir: saveDir || undefined,
        metadataOnly: body.metadata_only === undefined ? true : boolOf(body.metadata_only),
        sequential: body.sequential === undefined ? settings.sequential_default : boolOf(body.sequential),
      });
      if (!data.ok) return ResponseUtil.error(req, res, data.error || 'fetch_meta_failed', 400);
      return ResponseUtil.success(req, res, data, 'common.SUCCESS', 200);
    } catch (e) {
      return ResponseUtil.error(req, res, e.message || 'common.ERROR', 500);
    }
  }

  async aria2DownloadAdd(req, res) {
    try {
      const body = req.body || {};
      const url = String(body.url || body.source || '').trim();
      if (!url) return ResponseUtil.error(req, res, 'common.INVALID_PARAMS', 400);
      const settings = libtorrentSettings.getSettings();
      if (!settings.aria2_enabled) {
        return ResponseUtil.error(req, res, 'aria2_disabled', 400);
      }
      const space = await postProcess.checkFreeSpace(body.dir || settings.save_dir);
      if (!space.ok) return ResponseUtil.error(req, res, 'disk_space_low', 400);
      const data = await this.service.aria2DownloadAdd(url, body.dir, body.filename);
      if (!data.ok) return ResponseUtil.error(req, res, data.error || 'add_failed', 400);
      return ResponseUtil.success(req, res, data, 'common.SUCCESS', 200);
    } catch (e) {
      return ResponseUtil.error(req, res, e.message || 'common.ERROR', 500);
    }
  }

  async aria2Downloads(req, res) {
    try {
      const data = await this.service.aria2DownloadList();
      return ResponseUtil.success(req, res, { downloads: data.downloads || [] }, 'common.SUCCESS', 200);
    } catch (e) {
      return ResponseUtil.error(req, res, e.message || 'common.ERROR', 500);
    }
  }

  async aria2DownloadAction(req, res) {
    try {
      const body = req.body || {};
      const gid = String(body.gid || '').trim();
      const action = String(body.action || '').trim();
      if (!gid || !action) return ResponseUtil.error(req, res, 'common.INVALID_PARAMS', 400);
      const data = await this.service.aria2DownloadAction(gid, action);
      if (!data.ok) return ResponseUtil.error(req, res, data.error || 'action_failed', 400);
      return ResponseUtil.success(req, res, data, 'common.SUCCESS', 200);
    } catch (e) {
      return ResponseUtil.error(req, res, e.message || 'common.ERROR', 500);
    }
  }

  // ---- eD2K / Kad（aMule） ----

  async getEd2kStatus(req, res) {
    try {
      const settings = libtorrentSettings.getSettings();
      const st = await this.service.ed2kStatus().catch(() => ({}));
      const amulePath = require('../../../libsPath/amulePath');
      const bin = amulePath.resolveAmuleBin(settings.ed2k_bin_dir);
      return ResponseUtil.success(req, res, {
        enabled: !!settings.ed2k_enabled,
        running: !!st.running,
        binary_exists: !!bin.exists,
        status: st.status || null,
        network: st.network || null,
        settings: {
          ed2k_enabled: settings.ed2k_enabled,
          ed2k_bin_dir: settings.ed2k_bin_dir,
          ed2k_incoming_dir: settings.ed2k_incoming_dir,
          ed2k_connect_ed2k: settings.ed2k_connect_ed2k,
          ed2k_kad_enabled: settings.ed2k_kad_enabled,
          ed2k_max_upload_kbps: settings.ed2k_max_upload_kbps,
          ed2k_max_download_kbps: settings.ed2k_max_download_kbps,
          ed2k_max_sources: settings.ed2k_max_sources,
          ed2k_min_free_mb: settings.ed2k_min_free_mb,
          ed2k_proxy_enabled: settings.ed2k_proxy_enabled,
          ed2k_proxy_type: settings.ed2k_proxy_type,
          ed2k_proxy_host: settings.ed2k_proxy_host,
          ed2k_proxy_port: settings.ed2k_proxy_port,
          ed2k_server_met_urls: settings.ed2k_server_met_urls,
          ed2k_server_auto_update: settings.ed2k_server_auto_update,
          ed2k_server_update_hours: settings.ed2k_server_update_hours,
        },
      }, 'common.SUCCESS', 200);
    } catch (e) {
      return ResponseUtil.error(req, res, e.message || 'common.ERROR', 500);
    }
  }

  async ed2kAdd(req, res) {
    try {
      const body = req.body || {};
      const links = Array.isArray(body.links) ? body.links
        : (body.link || body.url || body.source ? [body.link || body.url || body.source] : []);
      const clean = links.map(x => String(x || '').trim()).filter(Boolean);
      if (!clean.length) return ResponseUtil.error(req, res, 'common.INVALID_PARAMS', 400);
      const settings = libtorrentSettings.getSettings();
      if (!settings.ed2k_enabled) return ResponseUtil.error(req, res, 'ed2k_disabled', 400);
      const space = await postProcess.checkFreeSpace(settings.save_dir);
      if (!space.ok) return ResponseUtil.error(req, res, 'disk_space_low', 400);
      const data = await this.service.ed2kAdd(clean);
      if (!data.ok) return ResponseUtil.error(req, res, data.error || 'add_failed', 400);
      return ResponseUtil.success(req, res, data, 'common.SUCCESS', 200);
    } catch (e) {
      return ResponseUtil.error(req, res, e.message || 'common.ERROR', 500);
    }
  }

  async ed2kDownloads(req, res) {
    try {
      const data = await this.service.ed2kDownloads();
      return ResponseUtil.success(req, res, { downloads: data.downloads || [] }, 'common.SUCCESS', 200);
    } catch (e) {
      return ResponseUtil.error(req, res, e.message || 'common.ERROR', 500);
    }
  }

  async ed2kAction(req, res) {
    try {
      const body = req.body || {};
      const hash = String(body.hash || body.ed2k_hash || '').trim();
      const action = String(body.action || '').trim();
      if (!hash || !action) return ResponseUtil.error(req, res, 'common.INVALID_PARAMS', 400);
      const data = await this.service.ed2kAction(hash, action);
      if (!data.ok) return ResponseUtil.error(req, res, data.error || 'action_failed', 400);
      return ResponseUtil.success(req, res, data, 'common.SUCCESS', 200);
    } catch (e) {
      return ResponseUtil.error(req, res, e.message || 'common.ERROR', 500);
    }
  }

  async ed2kNetwork(req, res) {
    try {
      const body = req.body || {};
      const data = await this.service.ed2kNetwork(body.action || 'connect', body.network || 'both');
      if (!data.ok) return ResponseUtil.error(req, res, data.error || 'network_failed', 400);
      return ResponseUtil.success(req, res, data, 'common.SUCCESS', 200);
    } catch (e) {
      return ResponseUtil.error(req, res, e.message || 'common.ERROR', 500);
    }
  }

  async ed2kSearch(req, res) {
    try {
      const body = req.body || {};
      const q = String(body.query || '').trim();
      if (!q) return ResponseUtil.error(req, res, 'common.INVALID_PARAMS', 400);
      const data = await this.service.ed2kSearch(q, body.type || 'global');
      if (!data.ok) return ResponseUtil.error(req, res, data.error || 'search_failed', 400);
      return ResponseUtil.success(req, res, data, 'common.SUCCESS', 200);
    } catch (e) {
      return ResponseUtil.error(req, res, e.message || 'common.ERROR', 500);
    }
  }

  async ed2kSearchResults(req, res) {
    try {
      const body = req.body || {};
      const sid = body.search_id != null ? body.search_id : body.searchId;
      if (sid == null) return ResponseUtil.error(req, res, 'common.INVALID_PARAMS', 400);
      const data = await this.service.ed2kSearchResults(sid);
      if (!data.ok) return ResponseUtil.error(req, res, data.error || 'results_failed', 400);
      return ResponseUtil.success(req, res, data, 'common.SUCCESS', 200);
    } catch (e) {
      return ResponseUtil.error(req, res, e.message || 'common.ERROR', 500);
    }
  }

  async ed2kServersUpdate(req, res) {
    try {
      const body = req.body || {};
      const url = String(body.url || '').trim();
      if (!url) return ResponseUtil.error(req, res, 'common.INVALID_PARAMS', 400);
      const data = await this.service.ed2kServersUpdate(url);
      if (!data.ok) return ResponseUtil.error(req, res, data.error || 'update_failed', 400);
      return ResponseUtil.success(req, res, data, 'common.SUCCESS', 200);
    } catch (e) {
      return ResponseUtil.error(req, res, e.message || 'common.ERROR', 500);
    }
  }

  async ed2kServers(req, res) {
    try {
      const data = await this.service.ed2kServers();
      return ResponseUtil.success(req, res, { servers: data.servers || [], total: data.total || 0 }, 'common.SUCCESS', 200);
    } catch (e) {
      return ResponseUtil.error(req, res, e.message || 'common.ERROR', 500);
    }
  }

  async ed2kKadBootstrap(req, res) {
    try {
      const data = await this.service.ed2kKadBootstrap();
      if (!data.ok) return ResponseUtil.error(req, res, data.error || 'bootstrap_failed', 400);
      return ResponseUtil.success(req, res, data, 'common.SUCCESS', 200);
    } catch (e) {
      return ResponseUtil.error(req, res, e.message || 'common.ERROR', 500);
    }
  }

  async _simpleAction(req, res, sidecarPath) {
    try {
      const body = req.body || {};
      const port = await this.service.ensurePort();
      const data = await this.service.callSidecar(port, 'POST', sidecarPath, {
        hash: body.hash || body.infohash,
        delete_files: boolOf(body.delete_files),
      });
      return ResponseUtil.success(req, res, data, 'common.SUCCESS', 200);
    } catch (e) {
      return ResponseUtil.error(req, res, e.message || 'common.ERROR', 500);
    }
  }

  // Range streaming proxy. Forwards Range headers and pipes bytes back so the
  // Flutter player (on another device) can stream while the torrent downloads.
  async stream(req, res) {
    try {
      const hash = req.params.hash;
      const index = req.params.index;
      const port = await this.service.ensurePort();
      const sidecarPath = '/api/stream/' + encodeURIComponent(hash) + '/' + encodeURIComponent(index);

      const headers = {};
      if (req.headers.range) headers.Range = req.headers.range;

      const upstream = http.request(
        { host: '127.0.0.1', port, path: sidecarPath, method: 'GET', headers, timeout: 0 },
        upRes => {
          res.status(upRes.statusCode || 200);
          const passthrough = ['content-range', 'content-type', 'accept-ranges', 'content-length', 'retry-after'];
          for (const h of passthrough) {
            if (upRes.headers[h]) res.setHeader(h, upRes.headers[h]);
          }
          res.setHeader('Access-Control-Allow-Origin', '*');
          upRes.pipe(res);
        }
      );
      upstream.on('error', err => {
        if (!res.headersSent) {
          return ResponseUtil.error(req, res, err.message || 'stream_error', 502);
        }
        res.end();
      });
      req.on('close', () => upstream.destroy());
      upstream.end();
    } catch (e) {
      if (!res.headersSent) return ResponseUtil.error(req, res, e.message || 'common.ERROR', 500);
      res.end();
    }
  }
}

module.exports = new LibtorrentController();
