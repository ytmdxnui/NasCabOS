'use strict';

const path = require('path');
const { WORKER_NAME, libtorrentPath } = require('../workers/libtorrent/libtorrentWorker');

function waitForWorkerMessage({ worker, type, requestId, timeoutMs = 8000 }) {
  return new Promise((resolve, reject) => {
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      worker.removeListener('message', onMessage);
      reject(new Error('ipc_timeout'));
    }, Math.max(500, Number(timeoutMs) || 0));
    const onMessage = msg => {
      if (!msg || msg.type !== type) return;
      const data = msg.data || {};
      if (requestId && data.requestId !== requestId) return;
      if (done) return;
      done = true;
      clearTimeout(timer);
      worker.removeListener('message', onMessage);
      resolve(data);
    };
    worker.on('message', onMessage);
  });
}

function ensureWorker({ singletonWorkerManager, initUtil, Logger }) {
  if (singletonWorkerManager.workers.has(WORKER_NAME)) {
    return singletonWorkerManager.workers.get(WORKER_NAME);
  }
  return singletonWorkerManager.startWorker(
    WORKER_NAME,
    `libtorrent${path.sep}libtorrentWorkerEntry.js`,
    {
      env: {
        WORKER_TYPE: 'libtorrent',
        PATH_CACHE: initUtil ? initUtil.pathCache : '',
      },
      onStop: async () => {
        try { Logger.info('[libtorrent] worker stopped'); } catch (_) {}
      },
    }
  );
}

function mkRequestId(prefix) {
  return `${prefix}_${Date.now()}_${Math.random().toString(16).slice(2)}`;
}

function handleStartLibtorrent({ expressWorker, singletonWorkerManager, initUtil, Logger, message }) {
  const requestId = message && message.data && message.data.requestId;
  Promise.resolve().then(async () => {
    if (!libtorrentPath.exists) {
      expressWorker.send({
        type: 'startLibtorrentResponse',
        data: { requestId, ok: false, running: false, error: 'binary_not_found', path: libtorrentPath.path },
      });
      return;
    }
    const worker = ensureWorker({ singletonWorkerManager, initUtil, Logger });
    const innerId = mkRequestId('ltStart');
    worker.send({ type: 'start', data: { ...(message.data || {}), requestId: innerId } });
    const data = await waitForWorkerMessage({ worker, type: 'libtorrentStartResponse', requestId: innerId, timeoutMs: 15000 });
    expressWorker.send({
      type: 'startLibtorrentResponse',
      data: {
        requestId,
        ok: !!data.ok,
        running: !!data.running,
        http_port: data.http_port,
        peer_port: data.peer_port,
        error: data.error || null,
      },
    });
  }).catch(err => {
    expressWorker.send({
      type: 'startLibtorrentResponse',
      data: { requestId, ok: false, running: false, error: err && err.message ? err.message : 'start_failed' },
    });
  });
}

function handleStopLibtorrent({ expressWorker, singletonWorkerManager, initUtil, Logger, message }) {
  const requestId = message && message.data && message.data.requestId;
  Promise.resolve().then(async () => {
    const worker = singletonWorkerManager.workers.get(WORKER_NAME);
    if (worker) {
      const innerId = mkRequestId('ltStop');
      worker.send({ type: 'stop', data: { requestId: innerId } });
      await waitForWorkerMessage({ worker, type: 'libtorrentStopResponse', requestId: innerId, timeoutMs: 8000 });
    }
    expressWorker.send({ type: 'stopLibtorrentResponse', data: { requestId, stopped: true } });
  }).catch(err => {
    expressWorker.send({
      type: 'stopLibtorrentResponse',
      data: { requestId, stopped: false, error: err && err.message ? err.message : 'stop_failed' },
    });
  });
}

function handleGetLibtorrentStatus({ expressWorker, singletonWorkerManager, initUtil, Logger, message }) {
  const requestId = message && message.data && message.data.requestId;
  Promise.resolve().then(async () => {
    const worker = ensureWorker({ singletonWorkerManager, initUtil, Logger });
    const innerId = mkRequestId('ltStatus');
    worker.send({ type: 'status', data: { requestId: innerId } });
    const data = await waitForWorkerMessage({ worker, type: 'libtorrentStatusResponse', requestId: innerId, timeoutMs: 6000 });
    expressWorker.send({
      type: 'getLibtorrentStatusResponse',
      data: {
        requestId,
        running: !!data.running,
        http_port: data.http_port,
        peer_port: data.peer_port,
        started_at: data.started_at,
        last_error: data.last_error,
        binary_exists: !!data.binary_exists,
      },
    });
  }).catch(err => {
    expressWorker.send({
      type: 'getLibtorrentStatusResponse',
      data: {
        requestId,
        running: false,
        binary_exists: libtorrentPath.exists,
        error: err && err.message ? err.message : 'status_failed',
      },
    });
  });
}

function handleGetAria2Status({ expressWorker, singletonWorkerManager, initUtil, Logger, message }) {
  const requestId = message && message.data && message.data.requestId;
  Promise.resolve().then(async () => {
    const worker = singletonWorkerManager.workers.get(WORKER_NAME);
    if (!worker) {
      expressWorker.send({
        type: 'getAria2StatusResponse',
        data: { requestId, enabled: false, running: false, status: null },
      });
      return;
    }
    const innerId = mkRequestId('a2Status');
    worker.send({ type: 'aria2Status', data: { requestId: innerId } });
    const data = await waitForWorkerMessage({ worker, type: 'libtorrentAria2StatusResponse', requestId: innerId, timeoutMs: 6000 });
    expressWorker.send({
      type: 'getAria2StatusResponse',
      data: {
        requestId,
        enabled: !!data.enabled,
        running: !!data.running,
        status: data.status || null,
      },
    });
  }).catch(err => {
    expressWorker.send({
      type: 'getAria2StatusResponse',
      data: { requestId, enabled: false, running: false, status: null, error: err && err.message ? err.message : 'status_failed' },
    });
  });
}

function handleAria2Offload({ expressWorker, singletonWorkerManager, initUtil, Logger, message }) {
  const requestId = message && message.data && message.data.requestId;
  const args = (message && message.data) || {};
  Promise.resolve().then(async () => {
    const worker = ensureWorker({ singletonWorkerManager, initUtil, Logger });
    const innerId = mkRequestId('a2Offload');
    worker.send({ type: 'aria2Offload', data: { requestId: innerId, infohash: args.infohash, magnet: args.magnet } });
    const data = await waitForWorkerMessage({ worker, type: 'libtorrentAria2OffloadResponse', requestId: innerId, timeoutMs: 20000 });
    expressWorker.send({
      type: 'aria2OffloadResponse',
      data: { requestId, ok: !!data.ok, gid: data.gid, already: !!data.already, error: data.error || null },
    });
  }).catch(err => {
    expressWorker.send({
      type: 'aria2OffloadResponse',
      data: { requestId, ok: false, error: err && err.message ? err.message : 'offload_failed' },
    });
  });
}

function handleAria2Cancel({ expressWorker, singletonWorkerManager, initUtil, Logger, message }) {
  const requestId = message && message.data && message.data.requestId;
  const args = (message && message.data) || {};
  Promise.resolve().then(async () => {
    const worker = singletonWorkerManager.workers.get(WORKER_NAME);
    if (!worker) {
      expressWorker.send({ type: 'aria2CancelResponse', data: { requestId, ok: true } });
      return;
    }
    const innerId = mkRequestId('a2Cancel');
    worker.send({ type: 'aria2Cancel', data: { requestId: innerId, infohash: args.infohash } });
    const data = await waitForWorkerMessage({ worker, type: 'libtorrentAria2CancelResponse', requestId: innerId, timeoutMs: 8000 });
    expressWorker.send({ type: 'aria2CancelResponse', data: { requestId, ok: !!data.ok, error: data.error || null } });
  }).catch(err => {
    expressWorker.send({
      type: 'aria2CancelResponse',
      data: { requestId, ok: false, error: err && err.message ? err.message : 'cancel_failed' },
    });
  });
}

function handleAria2TorrentAdd({ expressWorker, singletonWorkerManager, initUtil, Logger, message }) {
  const requestId = message && message.data && message.data.requestId;
  const args = (message && message.data) || {};
  Promise.resolve().then(async () => {
    const worker = ensureWorker({ singletonWorkerManager, initUtil, Logger });
    const innerId = mkRequestId('a2Ta');
    worker.send({
      type: 'aria2TorrentAdd',
      data: {
        requestId: innerId,
        url: args.url,
        infohash: args.infohash,
        saveDir: args.saveDir,
        metadataOnly: args.metadataOnly,
        sequential: args.sequential,
      },
    });
    const data = await waitForWorkerMessage({
      worker, type: 'libtorrentAria2TorrentAddResponse', requestId: innerId, timeoutMs: 60000,
    });
    expressWorker.send({
      type: 'aria2TorrentAddResponse',
      data: {
        requestId,
        ok: !!data.ok,
        infohash: data.infohash,
        name: data.name,
        files: data.files,
        from: data.from,
        error: data.error || null,
      },
    });
  }).catch(err => {
    expressWorker.send({
      type: 'aria2TorrentAddResponse',
      data: { requestId, ok: false, error: err && err.message ? err.message : 'fetch_meta_failed' },
    });
  });
}

function handleAria2DownloadAdd({ expressWorker, singletonWorkerManager, initUtil, Logger, message }) {
  const requestId = message && message.data && message.data.requestId;
  const args = (message && message.data) || {};
  Promise.resolve().then(async () => {
    const worker = ensureWorker({ singletonWorkerManager, initUtil, Logger });
    const innerId = mkRequestId('a2DlAdd');
    worker.send({ type: 'aria2DownloadAdd', data: { requestId: innerId, url: args.url, dir: args.dir, filename: args.filename } });
    const data = await waitForWorkerMessage({ worker, type: 'libtorrentAria2DownloadAddResponse', requestId: innerId, timeoutMs: 25000 });
    expressWorker.send({
      type: 'aria2DownloadAddResponse',
      data: { requestId, ok: !!data.ok, gid: data.gid, error: data.error || null },
    });
  }).catch(err => {
    expressWorker.send({
      type: 'aria2DownloadAddResponse',
      data: { requestId, ok: false, error: err && err.message ? err.message : 'add_failed' },
    });
  });
}

function handleAria2DownloadList({ expressWorker, singletonWorkerManager, initUtil, Logger, message }) {
  const requestId = message && message.data && message.data.requestId;
  Promise.resolve().then(async () => {
    const worker = singletonWorkerManager.workers.get(WORKER_NAME);
    if (!worker) {
      expressWorker.send({ type: 'aria2DownloadListResponse', data: { requestId, ok: true, downloads: [] } });
      return;
    }
    const innerId = mkRequestId('a2DlList');
    worker.send({ type: 'aria2DownloadList', data: { requestId: innerId } });
    const data = await waitForWorkerMessage({ worker, type: 'libtorrentAria2DownloadListResponse', requestId: innerId, timeoutMs: 10000 });
    expressWorker.send({
      type: 'aria2DownloadListResponse',
      data: { requestId, ok: !!data.ok, downloads: data.downloads || [], error: data.error || null },
    });
  }).catch(err => {
    expressWorker.send({
      type: 'aria2DownloadListResponse',
      data: { requestId, ok: false, downloads: [], error: err && err.message ? err.message : 'list_failed' },
    });
  });
}

function handleAria2DownloadAction({ expressWorker, singletonWorkerManager, initUtil, Logger, message }) {
  const requestId = message && message.data && message.data.requestId;
  const args = (message && message.data) || {};
  Promise.resolve().then(async () => {
    const worker = singletonWorkerManager.workers.get(WORKER_NAME);
    if (!worker) {
      expressWorker.send({ type: 'aria2DownloadActionResponse', data: { requestId, ok: true } });
      return;
    }
    const innerId = mkRequestId('a2DlAct');
    worker.send({ type: 'aria2DownloadAction', data: { requestId: innerId, gid: args.gid, action: args.action } });
    const data = await waitForWorkerMessage({ worker, type: 'libtorrentAria2DownloadActionResponse', requestId: innerId, timeoutMs: 10000 });
    expressWorker.send({ type: 'aria2DownloadActionResponse', data: { requestId, ok: !!data.ok, error: data.error || null } });
  }).catch(err => {
    expressWorker.send({
      type: 'aria2DownloadActionResponse',
      data: { requestId, ok: false, error: err && err.message ? err.message : 'action_failed' },
    });
  });
}

function handleEd2kStatus({ expressWorker, singletonWorkerManager, initUtil, Logger, message }) {
  const requestId = message && message.data && message.data.requestId;
  Promise.resolve().then(async () => {
    const worker = ensureWorker({ singletonWorkerManager, initUtil, Logger });
    const innerId = mkRequestId('ed2kStatus');
    worker.send({ type: 'ed2kStatus', data: { requestId: innerId } });
    const data = await waitForWorkerMessage({ worker, type: 'libtorrentEd2kStatusResponse', requestId: innerId, timeoutMs: 8000 });
    expressWorker.send({
      type: 'ed2kStatusResponse',
      data: { requestId, enabled: !!data.enabled, running: !!data.running, status: data.status || null, network: data.network || null },
    });
  }).catch(err => {
    expressWorker.send({
      type: 'ed2kStatusResponse',
      data: { requestId, enabled: false, running: false, status: null, error: err && err.message ? err.message : 'status_failed' },
    });
  });
}

function handleEd2kDownloads({ expressWorker, singletonWorkerManager, initUtil, Logger, message }) {
  const requestId = message && message.data && message.data.requestId;
  Promise.resolve().then(async () => {
    const worker = ensureWorker({ singletonWorkerManager, initUtil, Logger });
    const innerId = mkRequestId('ed2kList');
    worker.send({ type: 'ed2kDownloads', data: { requestId: innerId } });
    const data = await waitForWorkerMessage({ worker, type: 'libtorrentEd2kDownloadsResponse', requestId: innerId, timeoutMs: 12000 });
    expressWorker.send({
      type: 'ed2kDownloadsResponse',
      data: { requestId, ok: !!data.ok, downloads: data.downloads || [], error: data.error || null },
    });
  }).catch(err => {
    expressWorker.send({
      type: 'ed2kDownloadsResponse',
      data: { requestId, ok: false, downloads: [], error: err && err.message ? err.message : 'list_failed' },
    });
  });
}

function handleEd2kAdd({ expressWorker, singletonWorkerManager, initUtil, Logger, message }) {
  const requestId = message && message.data && message.data.requestId;
  const args = (message && message.data) || {};
  Promise.resolve().then(async () => {
    const worker = ensureWorker({ singletonWorkerManager, initUtil, Logger });
    const innerId = mkRequestId('ed2kAdd');
    worker.send({ type: 'ed2kAdd', data: { requestId: innerId, links: args.links } });
    const data = await waitForWorkerMessage({ worker, type: 'libtorrentEd2kAddResponse', requestId: innerId, timeoutMs: 40000 });
    expressWorker.send({
      type: 'ed2kAddResponse',
      data: { requestId, ok: !!data.ok, results: data.results || [], error: data.error || null },
    });
  }).catch(err => {
    expressWorker.send({
      type: 'ed2kAddResponse',
      data: { requestId, ok: false, results: [], error: err && err.message ? err.message : 'add_failed' },
    });
  });
}

function handleEd2kAction({ expressWorker, singletonWorkerManager, initUtil, Logger, message }) {
  const requestId = message && message.data && message.data.requestId;
  const args = (message && message.data) || {};
  Promise.resolve().then(async () => {
    const worker = ensureWorker({ singletonWorkerManager, initUtil, Logger });
    const innerId = mkRequestId('ed2kAct');
    worker.send({ type: 'ed2kAction', data: { requestId: innerId, hash: args.hash, action: args.action } });
    const data = await waitForWorkerMessage({ worker, type: 'libtorrentEd2kActionResponse', requestId: innerId, timeoutMs: 15000 });
    expressWorker.send({ type: 'ed2kActionResponse', data: { requestId, ok: !!data.ok, error: data.error || null } });
  }).catch(err => {
    expressWorker.send({
      type: 'ed2kActionResponse',
      data: { requestId, ok: false, error: err && err.message ? err.message : 'action_failed' },
    });
  });
}

function handleEd2kNetwork({ expressWorker, singletonWorkerManager, initUtil, Logger, message }) {
  const requestId = message && message.data && message.data.requestId;
  const args = (message && message.data) || {};
  Promise.resolve().then(async () => {
    const worker = ensureWorker({ singletonWorkerManager, initUtil, Logger });
    const innerId = mkRequestId('ed2kNet');
    worker.send({ type: 'ed2kNetwork', data: { requestId: innerId, action: args.action, network: args.network } });
    const data = await waitForWorkerMessage({ worker, type: 'libtorrentEd2kNetworkResponse', requestId: innerId, timeoutMs: 20000 });
    expressWorker.send({ type: 'ed2kNetworkResponse', data: { requestId, ok: !!data.ok, error: data.error || null } });
  }).catch(err => {
    expressWorker.send({
      type: 'ed2kNetworkResponse',
      data: { requestId, ok: false, error: err && err.message ? err.message : 'network_failed' },
    });
  });
}

function handleEd2kSearch({ expressWorker, singletonWorkerManager, initUtil, Logger, message }) {
  const requestId = message && message.data && message.data.requestId;
  const args = (message && message.data) || {};
  Promise.resolve().then(async () => {
    const worker = ensureWorker({ singletonWorkerManager, initUtil, Logger });
    const innerId = mkRequestId('ed2kSearch');
    worker.send({ type: 'ed2kSearch', data: { requestId: innerId, query: args.query, type: args.type } });
    const data = await waitForWorkerMessage({ worker, type: 'libtorrentEd2kSearchResponse', requestId: innerId, timeoutMs: 25000 });
    expressWorker.send({ type: 'ed2kSearchResponse', data: { requestId, ok: !!data.ok, search: data.search || null, error: data.error || null } });
  }).catch(err => {
    expressWorker.send({
      type: 'ed2kSearchResponse',
      data: { requestId, ok: false, error: err && err.message ? err.message : 'search_failed' },
    });
  });
}

function handleEd2kSearchResults({ expressWorker, singletonWorkerManager, initUtil, Logger, message }) {
  const requestId = message && message.data && message.data.requestId;
  const args = (message && message.data) || {};
  Promise.resolve().then(async () => {
    const worker = ensureWorker({ singletonWorkerManager, initUtil, Logger });
    const innerId = mkRequestId('ed2kRes');
    worker.send({ type: 'ed2kSearchResults', data: { requestId: innerId, searchId: args.searchId } });
    const data = await waitForWorkerMessage({ worker, type: 'libtorrentEd2kSearchResultsResponse', requestId: innerId, timeoutMs: 15000 });
    expressWorker.send({ type: 'ed2kSearchResultsResponse', data: { requestId, ok: !!data.ok, results: data.results || null, error: data.error || null } });
  }).catch(err => {
    expressWorker.send({
      type: 'ed2kSearchResultsResponse',
      data: { requestId, ok: false, error: err && err.message ? err.message : 'results_failed' },
    });
  });
}
function handleEd2kServersUpdate({ expressWorker, singletonWorkerManager, initUtil, Logger, message }) {
  const requestId = message && message.data && message.data.requestId;
  const args = (message && message.data) || {};
  Promise.resolve().then(async () => {
    const worker = ensureWorker({ singletonWorkerManager, initUtil, Logger });
    const innerId = mkRequestId('ed2kSrvUpd');
    worker.send({ type: 'ed2kServersUpdate', data: { requestId: innerId, url: args.url } });
    const data = await waitForWorkerMessage({ worker, type: 'libtorrentEd2kServersUpdateResponse', requestId: innerId, timeoutMs: 25000 });
    expressWorker.send({ type: 'ed2kServersUpdateResponse', data: { requestId, ok: !!data.ok, started: !!data.started, busy: !!data.busy, error: data.error || null } });
  }).catch(err => {
    expressWorker.send({
      type: 'ed2kServersUpdateResponse',
      data: { requestId, ok: false, error: err && err.message ? err.message : 'update_failed' },
    });
  });
}

function handleEd2kServers({ expressWorker, singletonWorkerManager, initUtil, Logger, message }) {
  const requestId = message && message.data && message.data.requestId;
  Promise.resolve().then(async () => {
    const worker = ensureWorker({ singletonWorkerManager, initUtil, Logger });
    const innerId = mkRequestId('ed2kSrvs');
    worker.send({ type: 'ed2kServers', data: { requestId: innerId } });
    const data = await waitForWorkerMessage({ worker, type: 'libtorrentEd2kServersResponse', requestId: innerId, timeoutMs: 10000 });
    expressWorker.send({ type: 'ed2kServersResponse', data: { requestId, ok: !!data.ok, servers: data.servers || [], total: Number(data.total) || 0, error: data.error || null } });
  }).catch(err => {
    expressWorker.send({
      type: 'ed2kServersResponse',
      data: { requestId, ok: false, servers: [], total: 0, error: err && err.message ? err.message : 'list_failed' },
    });
  });
}

function handleEd2kKadBootstrap({ expressWorker, singletonWorkerManager, initUtil, Logger, message }) {
  const requestId = message && message.data && message.data.requestId;
  Promise.resolve().then(async () => {
    const worker = ensureWorker({ singletonWorkerManager, initUtil, Logger });
    const innerId = mkRequestId('ed2kKad');
    worker.send({ type: 'ed2kKadBootstrap', data: { requestId: innerId } });
    const data = await waitForWorkerMessage({ worker, type: 'libtorrentEd2kKadBootstrapResponse', requestId: innerId, timeoutMs: 20000 });
    expressWorker.send({ type: 'ed2kKadBootstrapResponse', data: { requestId, ok: !!data.ok, error: data.error || null } });
  }).catch(err => {
    expressWorker.send({
      type: 'ed2kKadBootstrapResponse',
      data: { requestId, ok: false, error: err && err.message ? err.message : 'bootstrap_failed' },
    });
  });
}

module.exports = {
  startLibtorrent: handleStartLibtorrent,
  stopLibtorrent: handleStopLibtorrent,
  getLibtorrentStatus: handleGetLibtorrentStatus,
  getAria2Status: handleGetAria2Status,
  aria2Offload: handleAria2Offload,
  aria2Cancel: handleAria2Cancel,
  aria2TorrentAdd: handleAria2TorrentAdd,
  aria2DownloadAdd: handleAria2DownloadAdd,
  aria2DownloadList: handleAria2DownloadList,
  aria2DownloadAction: handleAria2DownloadAction,
  ed2kStatus: handleEd2kStatus,
  ed2kDownloads: handleEd2kDownloads,
  ed2kAdd: handleEd2kAdd,
  ed2kAction: handleEd2kAction,
  ed2kNetwork: handleEd2kNetwork,
  ed2kSearch: handleEd2kSearch,
  ed2kSearchResults: handleEd2kSearchResults,
  ed2kServersUpdate: handleEd2kServersUpdate,
  ed2kServers: handleEd2kServers,
  ed2kKadBootstrap: handleEd2kKadBootstrap,
};
