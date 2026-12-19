'use strict';

const http = require('http');
const ResponseUtil = require('../../apiUtils/responseUtil');

function ipcRequest({ type, responseType, data = {}, timeoutMs = 8000 }) {
  return new Promise((resolve, reject) => {
    if (typeof process.send !== 'function') {
      return reject(new Error('ipc_unavailable'));
    }
    const requestId = `${type}_${Date.now()}_${Math.random().toString(16).slice(2)}`;
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      process.removeListener('message', onMessage);
      reject(new Error('ipc_timeout'));
    }, timeoutMs);
    const onMessage = msg => {
      if (!msg || msg.type !== responseType) return;
      const d = msg.data || {};
      if (d.requestId !== requestId) return;
      if (done) return;
      done = true;
      clearTimeout(timer);
      process.removeListener('message', onMessage);
      resolve(d);
    };
    process.on('message', onMessage);
    process.send({ type, data: { ...data, requestId } });
  });
}

class LibtorrentService {
  async getStatus() {
    return ipcRequest({ type: 'getLibtorrentStatus', responseType: 'getLibtorrentStatusResponse' });
  }

  async start(opts = {}) {
    return ipcRequest({ type: 'startLibtorrent', responseType: 'startLibtorrentResponse', data: opts, timeoutMs: 20000 });
  }

  async stop() {
    return ipcRequest({ type: 'stopLibtorrent', responseType: 'stopLibtorrentResponse' });
  }

  async getAria2Status() {
    return ipcRequest({ type: 'getAria2Status', responseType: 'getAria2StatusResponse' });
  }

  async aria2Offload(infohash, magnet) {
    return ipcRequest({
      type: 'aria2Offload', responseType: 'aria2OffloadResponse',
      data: { infohash, magnet }, timeoutMs: 25000,
    });
  }

  async aria2Cancel(infohash) {
    return ipcRequest({
      type: 'aria2Cancel', responseType: 'aria2CancelResponse',
      data: { infohash }, timeoutMs: 10000,
    });
  }

  /**
   * aria2 直连/磁力直取元数据 → 注入 libtorrent（跳过 DHT 慢解析）。
   * @param {string} url .torrent 直链或 magnet
   * @param {object} opts { infohash?, saveDir?, metadataOnly?, sequential? }
   */
  async aria2TorrentAdd(url, opts = {}) {
    return ipcRequest({
      type: 'aria2TorrentAdd', responseType: 'aria2TorrentAddResponse',
      data: {
        url,
        infohash: opts.infohash,
        saveDir: opts.saveDir,
        metadataOnly: opts.metadataOnly,
        sequential: opts.sequential,
      }, timeoutMs: 65000,
    });
  }

  async aria2DownloadAdd(url, dir, filename) {
    return ipcRequest({
      type: 'aria2DownloadAdd', responseType: 'aria2DownloadAddResponse',
      data: { url, dir, filename }, timeoutMs: 25000,
    });
  }

  async aria2DownloadList() {
    return ipcRequest({
      type: 'aria2DownloadList', responseType: 'aria2DownloadListResponse',
      timeoutMs: 10000,
    });
  }

  async aria2DownloadAction(gid, action) {
    return ipcRequest({
      type: 'aria2DownloadAction', responseType: 'aria2DownloadActionResponse',
      data: { gid, action }, timeoutMs: 10000,
    });
  }

  // ---- eD2K / Kad（aMule） ----

  async ed2kStatus() {
    return ipcRequest({ type: 'ed2kStatus', responseType: 'ed2kStatusResponse', timeoutMs: 8000 });
  }

  async ed2kDownloads() {
    return ipcRequest({ type: 'ed2kDownloads', responseType: 'ed2kDownloadsResponse', timeoutMs: 12000 });
  }

  async ed2kAdd(links) {
    return ipcRequest({
      type: 'ed2kAdd', responseType: 'ed2kAddResponse',
      data: { links: Array.isArray(links) ? links : [links] }, timeoutMs: 40000,
    });
  }

  async ed2kAction(hash, action) {
    return ipcRequest({
      type: 'ed2kAction', responseType: 'ed2kActionResponse',
      data: { hash, action }, timeoutMs: 15000,
    });
  }

  async ed2kNetwork(action, network) {
    return ipcRequest({
      type: 'ed2kNetwork', responseType: 'ed2kNetworkResponse',
      data: { action, network }, timeoutMs: 20000,
    });
  }

  async ed2kSearch(query, type) {
    return ipcRequest({
      type: 'ed2kSearch', responseType: 'ed2kSearchResponse',
      data: { query, type }, timeoutMs: 25000,
    });
  }

  async ed2kSearchResults(searchId) {
    return ipcRequest({
      type: 'ed2kSearchResults', responseType: 'ed2kSearchResultsResponse',
      data: { searchId }, timeoutMs: 15000,
    });
  }

  async ed2kServersUpdate(url) {
    return ipcRequest({
      type: 'ed2kServersUpdate', responseType: 'ed2kServersUpdateResponse',
      data: { url }, timeoutMs: 25000,
    });
  }

  async ed2kServers() {
    return ipcRequest({ type: 'ed2kServers', responseType: 'ed2kServersResponse', timeoutMs: 10000 });
  }

  async ed2kKadBootstrap() {
    return ipcRequest({ type: 'ed2kKadBootstrap', responseType: 'ed2kKadBootstrapResponse', timeoutMs: 20000 });
  }
  // Resolve the running sidecar http port, starting it if needed.
  async ensurePort(opts = {}) {
    let st = await this.getStatus().catch(() => ({}));
    if (st.running && st.http_port) return st.http_port;
    const started = await this.start(opts);
    if (started && started.ok && started.http_port) return started.http_port;
    throw new Error(started && started.error ? started.error : 'libtorrent_unavailable');
  }

  // HTTP JSON proxy to the sidecar control API.
  callSidecar(port, method, apiPath, bodyObj, timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
      const payload = bodyObj ? JSON.stringify(bodyObj) : null;
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          path: apiPath,
          method,
          headers: payload
            ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
            : {},
          timeout: timeoutMs,
        },
        res => {
          let data = '';
          res.on('data', c => (data += c));
          res.on('end', () => {
            try { resolve(JSON.parse(data)); } catch (e) { reject(new Error('bad_sidecar_response')); }
          });
        }
      );
      req.on('timeout', () => req.destroy(new Error('sidecar_timeout')));
      req.on('error', reject);
      if (payload) req.write(payload);
      req.end();
    });
  }
}

module.exports = { LibtorrentService };
