'use strict';

// STUN-based NAT behaviour probe.
//
// Why a Node-side probe instead of the C++ sidecar: the sidecar's nat_type is a
// hardcoded "unknown" placeholder (native/libtorrent_sidecar/src/torrent_session.cpp),
// and changing it means rebuilding the shipped nas_torrent.exe. The probe only needs
// UDP + DNS, both available here.
//
// The classification rule matters more than the labels: querying SEVERAL servers
// from the SAME source port is what separates cone NAT (one stable mapping for
// every destination) from symmetric NAT (a fresh mapping per destination). A probe
// that opens a new socket per server cannot tell them apart at all.

const dgram = require('dgram');
const dns = require('dns');
const os = require('os');
const crypto = require('node:crypto');

const MAGIC_COOKIE = 0x2112a442;

// Mix of domestic and overseas servers so one blocked endpoint does not decide the
// result. Ports differ per operator; each entry is "host:port".
const DEFAULT_SERVERS = [
  'stun.miwifi.com:3478',
  'stun.qq.com:3478',
  'stun.chat.bilibili.com:3478',
  'stun.l.google.com:19302',
];

const ATTR_MAPPED_ADDRESS = 0x0001;
const ATTR_XOR_MAPPED_ADDRESS = 0x0020;
const BINDING_REQUEST = 0x0001;
const BINDING_SUCCESS = 0x0101;

function buildBindingRequest(transactionId) {
  const buf = Buffer.alloc(20);
  buf.writeUInt16BE(BINDING_REQUEST, 0);
  buf.writeUInt16BE(0, 2); // no attributes
  buf.writeUInt32BE(MAGIC_COOKIE, 4);
  transactionId.copy(buf, 8);
  return buf;
}

// Parse a STUN binding response. Returns {ip, port} or null when malformed.
function parseBindingResponse(buf, transactionId) {
  if (buf.length < 20) return null;
  const type = buf.readUInt16BE(0);
  if (type !== BINDING_SUCCESS) return null;
  if (buf.readUInt32BE(4) !== MAGIC_COOKIE) return null;
  for (let i = 0; i < 12; i++) {
    if (buf[8 + i] !== transactionId[i]) return null;
  }
  const total = 20 + buf.readUInt16BE(2);
  let offset = 20;
  let result = null;
  while (offset + 4 <= total && offset + 4 <= buf.length) {
    const attrType = buf.readUInt16BE(offset);
    const attrLen = buf.readUInt16BE(offset + 2);
    const valStart = offset + 4;
    if (valStart + attrLen > buf.length) break;
    if (attrType === ATTR_XOR_MAPPED_ADDRESS && attrLen >= 8) {
      const family = buf[valStart + 1];
      if (family === 0x01) {
        const port = buf.readUInt16BE(valStart + 2) ^ (MAGIC_COOKIE >>> 16);
        const ip = Buffer.from(buf.subarray(valStart + 4, valStart + 8));
        for (let i = 0; i < 4; i++) {
          ip[i] ^= (MAGIC_COOKIE >>> ((3 - i) * 8)) & 0xff;
        }
        result = { ip: ip.join('.'), port };
      }
    } else if (attrType === ATTR_MAPPED_ADDRESS && attrLen >= 8 && !result) {
      const family = buf[valStart + 1];
      if (family === 0x01) {
        result = {
          ip: Buffer.from(buf.subarray(valStart + 4, valStart + 8)).join('.'),
          port: buf.readUInt16BE(valStart + 2),
        };
      }
    }
    offset = valStart + attrLen + ((4 - (attrLen % 4)) % 4);
  }
  return result;
}

function resolveHost(host) {
  return new Promise(resolve => {
    dns.lookup(host, { family: 4 }, (err, address) => {
      resolve(err ? null : address);
    });
  });
}

// This machine's own IPv4 addresses. Used to recognise "no NAT at all": if the
// outside sees an address we already own, nothing is translating.
function localIPv4s() {
  const out = [];
  const ifaces = os.networkInterfaces();
  for (const name of Object.keys(ifaces)) {
    for (const info of ifaces[name] || []) {
      if (info.family === 'IPv4' && !info.internal) out.push(info.address);
    }
  }
  return out;
}

function splitServer(entry) {
  const idx = entry.lastIndexOf(':');
  if (idx < 0) return { host: entry, port: 3478 };
  return { host: entry.slice(0, idx), port: Number(entry.slice(idx + 1)) || 3478 };
}

// One transaction on an already-bound socket. Reusing the socket is the point:
// the source port must stay identical across servers for the comparison to mean
// anything.
function queryOnSocket(socket, host, port, timeoutMs) {
  return new Promise(resolve => {
    const transactionId = crypto.randomBytes(12);
    const payload = buildBindingRequest(transactionId);
    let done = false;
    const finish = value => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.removeListener('message', onMessage);
      resolve(value);
    };
    const onMessage = msg => {
      const parsed = parseBindingResponse(msg, transactionId);
      if (parsed) finish({ ok: true, ip: parsed.ip, port: parsed.port });
    };
    const timer = setTimeout(() => finish({ ok: false, error: 'timeout' }), timeoutMs);
    socket.on('message', onMessage);
    socket.send(payload, 0, payload.length, port, host, err => {
      if (err) finish({ ok: false, error: err.code || err.message });
    });
  });
}

// Classify from mapped addresses. `localPort` is the probe socket's own port,
// which lets us detect port-preserving NAT — the property that actually decides
// whether a fixed listen port stays reachable.
function classify(localAddr, results, ownsAddress) {
  const answered = results.filter(r => r.ok);
  if (!answered.length) {
    return {
      nat_type: 'blocked',
      reachable: false,
      reason: 'no_stun_response',
    };
  }
  const mappings = new Set(answered.map(r => `${r.ip}:${r.port}`));
  const first = answered[0];
  // No NAT at all: the outside sees this machine's own address on our own port.
  if (ownsAddress(first.ip) && first.port === localAddr.port) {
    return {
      nat_type: 'open',
      reachable: true,
      unique_mappings: mappings.size,
      port_preserved: true,
      reason: 'no_nat',
    };
  }
  if (mappings.size > 1) {
    return {
      nat_type: 'symmetric',
      reachable: false,
      unique_mappings: mappings.size,
      port_preserved: false,
      reason: 'mapping_differs_per_destination',
    };
  }
  // Single stable mapping: cone-type NAT. Port preservation decides whether the
  // torrent listen port stays reachable without an explicit port map.
  const portPreserved = first.port === localAddr.port;
  return {
    nat_type: 'cone',
    reachable: portPreserved,
    unique_mappings: mappings.size,
    port_preserved: portPreserved,
    reason: portPreserved ? 'stable_port_preserving_mapping' : 'stable_mapping_port_rewritten',
  };
}

// One probe pass: bind once, then query every server from that single socket
// (same source port is what makes the cone/symmetric comparison meaningful).
async function probeOnce({ servers, timeoutMs, bindPort }) {
  const socket = dgram.createSocket('udp4');
  let portMode = bindPort ? 'requested' : 'ephemeral';
  await new Promise((resolve, reject) => {
    const onError = err => {
      if (bindPort && (err.code === 'EADDRINUSE' || err.code === 'EACCES')) {
        socket.removeListener('error', onError);
        socket.once('error', reject);
        portMode = 'ephemeral';
        socket.bind(0, () => {
          socket.removeListener('error', reject);
          resolve();
        });
        return;
      }
      reject(err);
    };
    socket.once('error', onError);
    socket.bind(bindPort, () => {
      socket.removeListener('error', onError);
      resolve();
    });
  });
  const localAddr = socket.address();

  const results = [];
  try {
    for (const entry of servers.slice(0, 6)) {
      const { host, port } = splitServer(entry);
      const ip = await resolveHost(host);
      if (!ip) {
        results.push({ server: entry, ok: false, error: 'dns_failed' });
        continue;
      }
      const r = await queryOnSocket(socket, ip, port, timeoutMs);
      results.push({ server: entry, ...r });
    }
  } finally {
    try {
      socket.close();
    } catch (_) {}
  }
  return { localAddr, portMode, results };
}

// `port_preserved` describes the NAT's general behaviour rather than that exact
// port when the requested bind could not be used; the caller is told so through
// `bind_port` / `port_mode`.
async function probe({ servers = DEFAULT_SERVERS, timeoutMs = 1200, bindPort = 0 } = {}) {
  const started = Date.now();
  const list = servers.slice(0, 6);
  let run = await probeOnce({ servers: list, timeoutMs, bindPort });
  let portMode = run.portMode;

  // The libtorrent sidecar already owns peer_port. On Windows a second bind on
  // that UDP port can succeed yet receive no replies (the packets go to the
  // sidecar), which looks exactly like a blocked network. When the requested
  // port got zero answers, retry from an ephemeral port before calling it
  // blocked.
  if (bindPort && !run.results.some(r => r.ok)) {
    const retry = await probeOnce({ servers: list, timeoutMs, bindPort: 0 });
    if (retry.results.some(r => r.ok)) {
      run = retry;
      portMode = 'ephemeral_fallback';
    }
  }

  const owns = localIPv4s();
  const verdict = classify(run.localAddr, run.results, ip => owns.includes(ip));
  return {
    ok: verdict.nat_type !== 'blocked',
    ...verdict,
    local_port: run.localAddr.port,
    local_ips: owns,
    bind_port: bindPort || 0,
    port_mode: portMode,
    mapped: run.results.filter(r => r.ok).map(r => ({ server: r.server, ip: r.ip, port: r.port })),
    servers_tried: run.results.length,
    servers_ok: run.results.filter(r => r.ok).length,
    failures: run.results.filter(r => !r.ok).map(r => ({ server: r.server, error: r.error })),
    elapsed_ms: Date.now() - started,
  };
}

module.exports = { probe, classify, parseBindingResponse, DEFAULT_SERVERS };
