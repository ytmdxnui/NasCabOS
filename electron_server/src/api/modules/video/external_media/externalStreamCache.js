/**
 * 外链短视频播放缓存（服务端磁盘缓存）。
 *
 * 目录：<缓存根>/short/<groupKey>/   —— 缓存根由 externalMediaCache 统一管理（可配置），
 *        按分区落盘，短视频缓存固定在 short 分区，便于单独清理。
 *   p_<sha1>.txt  重写后的 m3u8 播放列表
 *   s_<sha1>.bin  分片 / 直链视频字节（首行 JSON 头 {ct} + 原始字节）
 *   .last         最近访问时间（毫秒）
 *
 * 说明：缓存按「视频（group）」分组，同一条 m3u8 及其分片/密钥/子列表归属同一个 group；
 * 多个 express worker 共享磁盘目录，采用原子写 + 容忍并发覆盖，无需额外锁。
 * 缓存不做自动 LRU 淘汰（用户要求「不删除」）：只有用户显式清空缓存或淘汰目标
 * 才会被移除；正在缓存/已缓存的视频都保留在磁盘上。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const mediaCache = require('./externalMediaCache');

/** 单个分片/直链视频最大缓存字节 */
const MAX_SEGMENT_BYTES = 64 * 1024 * 1024;
/** 单个视频缓存总大小上限：短视频 1GB，普通视频 4GB（长视频完整缓存下来才能「缓存完成」直接转码） */
const MAX_GROUP_BYTES = 1024 * 1024 * 1024;
const MAX_GROUP_BYTES_VIDEO = 4 * 1024 * 1024 * 1024;
const TOUCH_THROTTLE_MS = 2000;

function groupBytesCap(key) {
  return zoneOfKey(key) === 'video' ? MAX_GROUP_BYTES_VIDEO : MAX_GROUP_BYTES;
}

const _lastTouch = new Map(); // groupKey -> ms
const _groupSizes = new Map(); // groupKey -> bytes（本进程估算）

/** 短视频流缓存根：统一缓存根下的 short 分区（可用设置里的缓存目录覆盖） */
const STREAM_ZONES = ['short', 'video'];

/** 所有流缓存分区根目录（short + video），用于跨区遍历/清理 */
function streamRoots() {
  const out = [];
  for (const z of STREAM_ZONES) {
    try { const d = mediaCache.zoneDir(z); if (d) out.push(d); } catch (_) {}
  }
  return out;
}

function sha1(s) {
  return crypto.createHash('sha1').update(String(s || '')).digest('hex');
}

/**
 * 分组键 = `<zone>~<sha1前24位>`。把分区编码进 key 里，这样分片/子列表回传时
 * 只带 g=<groupKey> 就能同时恢复「分区（写入哪个目录）」和「分组」，无需额外参数。
 */
function groupKeyFor(rawUrl, zone) {
  const z = mediaCache.normZone(zone === 'short' ? 'short' : (zone || 'video'));
  // 只有 short / video 两个流缓存分区，磁力/图片另走各自逻辑
  const zz = STREAM_ZONES.includes(z) ? z : 'video';
  return `${zz}~${sha1(rawUrl).slice(0, 24)}`;
}

function validGroupKey(key) {
  return /^(?:(?:short|video)~)?[a-f0-9]{12,40}$/.test(String(key || ''));
}

/** 从分组键解析出分区；旧的无前缀 key 兼容为 short */
function zoneOfKey(key) {
  const s = String(key || '');
  const i = s.indexOf('~');
  if (i > 0) {
    const z = s.slice(0, i);
    if (STREAM_ZONES.includes(z)) return z;
  }
  return 'short';
}

function groupDir(key) {
  const root = mediaCache.zoneDir(zoneOfKey(key));
  return root ? path.join(root, String(key)) : null;
}

function playlistFile(key, rawUrl) {
  const dir = groupDir(key);
  return dir ? path.join(dir, `p_${sha1(rawUrl)}.txt`) : null;
}

function segmentFile(key, rawUrl) {
  const dir = groupDir(key);
  return dir ? path.join(dir, `s_${sha1(rawUrl)}.bin`) : null;
}

// ---------- 「整组缓存已完成」标记 ----------
// 后台预取把一个视频的全部分片都拉完后写 .done 标记，下载/转码据此判断
// 是否可以直接从本地缓存取（否则仍走上游边下边存）。
function completeMarker(key) {
  const dir = groupDir(key);
  return dir ? path.join(dir, '.done') : null;
}

function markGroupComplete(key) {
  if (!validGroupKey(key)) return false;
  try {
    const dir = ensureGroup(key);
    if (!dir) return false;
    fs.writeFileSync(path.join(dir, '.done'), String(Date.now()));
    return true;
  } catch (_) {
    return false;
  }
}

function isGroupComplete(key) {
  if (!validGroupKey(key)) return false;
  try { return fs.existsSync(completeMarker(key)); } catch (_) { return false; }
}

function clearGroupComplete(key) {
  try { const f = completeMarker(key); if (f) fs.unlinkSync(f); } catch (_) {}
}

function writeAtomic(filePath, buffer) {
  const tmp = `${filePath}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    fs.writeFileSync(tmp, buffer);
    fs.renameSync(tmp, filePath);
    return true;
  } catch (_) {
    try { fs.unlinkSync(tmp); } catch (__) {}
    return false;
  }
}

function touchGroup(key, force = false) {
  if (!validGroupKey(key)) return;
  const now = Date.now();
  if (!force && now - (_lastTouch.get(key) || 0) < TOUCH_THROTTLE_MS) return;
  _lastTouch.set(key, now);
  try {
    const dir = groupDir(key);
    if (!dir) return;
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '.last'), String(now));
  } catch (_) {}
}

function listGroups() {
  const out = [];
  for (const root of streamRoots()) {
    let dirs = [];
    try {
      dirs = fs.readdirSync(root, { withFileTypes: true }).filter(d => d.isDirectory());
    } catch (_) {
      continue;
    }
    for (const d of dirs) {
      const dir = path.join(root, d.name);
      let ts = 0;
      try {
        const raw = fs.readFileSync(path.join(dir, '.last'), 'utf8').trim();
        ts = Number(raw) || 0;
      } catch (_) {}
      if (!ts) {
        try { ts = fs.statSync(dir).mtimeMs; } catch (_) { ts = 0; }
      }
      out.push({ name: d.name, dir, ts });
    }
  }
  return out;
}

let _lastLockSweepAt = 0;

/** 清理异常退出残留的下载锁/临时文件（超过 maxAgeMs 未更新的才算残留） */
function sweepStaleLocks(maxAgeMs = 5 * 60 * 1000) {
  const now = Date.now();
  if (now - _lastLockSweepAt < 60 * 1000) return;
  _lastLockSweepAt = now;
  for (const g of listGroups()) {
    let names = [];
    try { names = fs.readdirSync(g.dir); } catch (_) { continue; }
    for (const n of names) {
      if (!n.startsWith('.l_') && !n.endsWith('.tmp')) continue;
      const p = path.join(g.dir, n);
      try {
        const st = fs.statSync(p);
        if (now - st.mtimeMs > maxAgeMs) {
          try { fs.unlinkSync(p); } catch (_) {}
        }
      } catch (_) {}
    }
  }
}

function ensureGroup(key) {
  if (!validGroupKey(key)) return null;
  const dir = groupDir(key);
  if (!dir) return null;
  let existed = true;
  try {
    if (!fs.existsSync(dir)) {
      existed = false;
      fs.mkdirSync(dir, { recursive: true });
    }
  } catch (_) {
    return null;
  }
  touchGroup(key, !existed);
  return dir;
}

function dirBytes(key) {
  if (_groupSizes.has(key)) return _groupSizes.get(key);
  let total = 0;
  try {
    const dir = groupDir(key);
    if (dir) {
      for (const n of fs.readdirSync(dir)) {
        if (n === '.last') continue;
        try { total += fs.statSync(path.join(dir, n)).size; } catch (_) {}
      }
    }
  } catch (_) {}
  _groupSizes.set(key, total);
  return total;
}

function hasPlaylistCache(key, rawUrl) {
  if (!validGroupKey(key)) return false;
  try { return fs.existsSync(playlistFile(key, rawUrl)); } catch (_) { return false; }
}

function hasSegmentCache(key, rawUrl) {
  if (!validGroupKey(key)) return false;
  try { return fs.existsSync(segmentFile(key, rawUrl)); } catch (_) { return false; }
}

function hasAnyCache(key, rawUrl) {
  return hasPlaylistCache(key, rawUrl) || hasSegmentCache(key, rawUrl);
}

function readPlaylist(key, rawUrl) {
  if (!validGroupKey(key)) return null;
  try {
    const text = fs.readFileSync(playlistFile(key, rawUrl), 'utf8');
    if (!text || !/^\s*#EXTM3U/i.test(text)) return null;
    touchGroup(key);
    return text;
  } catch (_) {
    return null;
  }
}

function writePlaylist(key, rawUrl, text) {
  if (!ensureGroup(key)) return false;
  try {
    const file = playlistFile(key, rawUrl);
    const buf = Buffer.from(String(text || ''), 'utf8');
    if (!buf.length) return false;
    if (!fs.existsSync(file) && dirBytes(key) + buf.length > groupBytesCap(key)) return false;
    const existed = fs.existsSync(file);
    const ok = writeAtomic(file, buf);
    if (ok) {
      if (!existed) _groupSizes.set(key, dirBytes(key) + buf.length);
      touchGroup(key, true);
    }
    return ok;
  } catch (_) {
    return false;
  }
}

function readSegment(key, rawUrl) {
  if (!validGroupKey(key)) return null;
  try {
    const data = fs.readFileSync(segmentFile(key, rawUrl));
    const nl = data.indexOf(0x0a);
    if (nl <= 0 || nl > 512) return null;
    let meta = null;
    try { meta = JSON.parse(data.subarray(0, nl).toString('utf8')); } catch (_) { return null; }
    const buffer = data.subarray(nl + 1);
    if (!buffer.length) return null;
    touchGroup(key);
    return {
      buffer,
      contentType: String((meta && meta.ct) || 'application/octet-stream'),
    };
  } catch (_) {
    return null;
  }
}

function writeSegment(key, rawUrl, buffer, contentType) {
  if (!buffer || !buffer.length) return false;
  if (buffer.length > MAX_SEGMENT_BYTES) return false;
  if (!ensureGroup(key)) return false;
  try {
    const file = segmentFile(key, rawUrl);
    if (fs.existsSync(file)) {
      touchGroup(key);
      return true;
    }
    if (dirBytes(key) + buffer.length > groupBytesCap(key)) return false;
    const head = Buffer.from(JSON.stringify({ ct: contentType || 'application/octet-stream' }) + '\n', 'utf8');
    const ok = writeAtomic(file, Buffer.concat([head, buffer]));
    if (ok) {
      _groupSizes.set(key, dirBytes(key) + buffer.length);
      touchGroup(key, true);
    }
    return ok;
  } catch (_) {
    return false;
  }
}

// ---------- 跨进程分段锁：防止多 worker / 预取与播放同时重复下载同一分片 ----------

function lockFile(key, rawUrl) {
  const dir = groupDir(key);
  return dir ? path.join(dir, `.l_${sha1(rawUrl)}.lock`) : null;
}

/**
 * 尝试抢占某个目标（分片/播放列表）的下载锁。
 * 返回 { release } 表示抢到；返回 null 表示已有其他请求/worker 正在下载。
 * 锁文件带 TTL，进程异常退出留下的旧锁会自动回收。
 */
function tryAcquireLock(key, rawUrl, ttlMs = 90000) {
  if (!validGroupKey(key) || !ensureGroup(key)) return null;
  const file = lockFile(key, rawUrl);
  if (!file) return null;
  const token = `${process.pid}|${Date.now()}|${Math.random().toString(36).slice(2, 10)}`;
  for (let i = 0; i < 2; i++) {
    try {
      const fd = fs.openSync(file, 'wx');
      try {
        fs.writeSync(fd, token);
      } finally {
        fs.closeSync(fd);
      }
      let released = false;
      return {
        release() {
          if (released) return;
          released = true;
          // Windows 上偶发文件被索引/杀软短暂占用导致 unlink 失败，失败时重试几次避免锁文件残留堆积
          const tryUnlink = (attempt) => {
            try {
              let cur;
              try {
                cur = fs.readFileSync(file, 'utf8');
              } catch (e) {
                if (e && e.code === 'ENOENT') return; // 已被清理
                cur = null;
              }
              if (cur !== null && cur !== token) return; // 已被其他请求接管
              fs.unlinkSync(file);
            } catch (_) {
              if (attempt < 4) setTimeout(() => tryUnlink(attempt + 1), 80 * (attempt + 1));
            }
          };
          tryUnlink(0);
        },
      };
    } catch (e) {
      if (!e || e.code !== 'EEXIST') return null;
      try {
        const st = fs.statSync(file);
        if (Date.now() - st.mtimeMs > ttlMs) {
          try { fs.unlinkSync(file); } catch (_) {}
          continue;
        }
      } catch (_) {}
      return null;
    }
  }
  return null;
}

/** 清空全部流缓存（short + video 分区，供设置/清理入口使用）；传 zone 只清该分区 */
function clearAll(zone) {
  const roots = zone ? (() => { try { const d = mediaCache.zoneDir(zone); return d ? [d] : []; } catch (_) { return []; } })() : streamRoots();
  for (const root of roots) {
    try {
      for (const d of fs.readdirSync(root)) {
        try { fs.rmSync(path.join(root, d), { recursive: true, force: true }); } catch (_) {}
      }
    } catch (_) {}
  }
  _lastTouch.clear();
  _groupSizes.clear();
}

/** 仅重置进程内估算状态（统一清理入口 mediaCache.clearAll 删完磁盘文件后调用） */
function resetMemory() {
  _lastTouch.clear();
  _groupSizes.clear();
}

module.exports = {
  MAX_SEGMENT_BYTES,
  MAX_GROUP_BYTES,
  STREAM_ZONES,
  groupKeyFor,
  validGroupKey,
  zoneOfKey,
  hasPlaylistCache,
  hasSegmentCache,
  hasAnyCache,
  markGroupComplete,
  isGroupComplete,
  clearGroupComplete,
  readPlaylist,
  writePlaylist,
  readSegment,
  writeSegment,
  touchGroup,
  sweepStaleLocks,
  clearAll,
  resetMemory,
  tryAcquireLock,
};
