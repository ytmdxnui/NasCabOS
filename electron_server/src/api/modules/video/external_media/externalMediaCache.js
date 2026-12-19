'use strict';

/**
 * 外链媒体统一缓存根目录（可配置 + 按分区隔离）。
 *
 * 目的：把缩略图 / 解析到的图片 / 短视频流缓存放进同一个可指定路径的目录，
 * 且再按分区再分文件夹，方便用户用「选择目录」指定位置、直接清理，也不强行限制大小
 * （大了用户自己删即可）。
 *
 * 目录结构：
 *   <root>/image/   —— 图片（缩略图 / 图集大图），按 URL sha1 落盘，首行 {ct} 头 + 原始字节
 *   <root>/video/   —— 普通外链视频流缓存（按视频分组）
 *   <root>/short/   —— 短视频流缓存（按视频分组）
 *   <root>/magnet/  —— 磁力相关缓存
 *
 * 配置项 external_media_cache_root 存 config 表（全局 uid=0，机器级缓存）。
 * 多 express worker 各进程内缓存一段 _override，用短节流从 config 表同步。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('../../../../config/config');
const tableConfig = require('../../../../db/table/tableConfig');

const CONFIG_KEY = 'external_media_cache_root';
const ZONES = ['image', 'video', 'short', 'magnet'];
const RELOAD_THROTTLE_MS = 10000;

let _override = '';
let _loadedAt = 0;
let _loading = null;

function defaultRoot() {
  try {
    const base = config.getCachePath && config.getCachePath();
    return base ? path.join(base, 'externalMediaCache') : '';
  } catch (_) {
    return '';
  }
}

function normZone(zone) {
  const z = String(zone || '').trim().toLowerCase();
  return ZONES.includes(z) ? z : 'video';
}

/** 同步拿到缓存根（未加载时先用默认值），并确保目录存在 */
function rootSync() {
  const root = _override || defaultRoot();
  if (!root) return '';
  try { fs.mkdirSync(root, { recursive: true }); } catch (_) {}
  return root;
}

/** 某个分区的缓存目录（如 image / video / short / magnet），确保存在 */
function zoneDir(zone) {
  const r = rootSync();
  if (!r) return '';
  const dir = path.join(r, normZone(zone));
  try { fs.mkdirSync(dir, { recursive: true }); } catch (_) {}
  return dir;
}

function imagesDir() { return zoneDir('image'); }

/**
 * 从 config 表加载/刷新配置的缓存根（带节流）。请求入口（async）调用一次即可，
 * 之后同步读取（imagesDir/zoneDir）就能拿到最新值。
 */
async function ensureLoaded(force = false) {
  if (!force && _loadedAt && Date.now() - _loadedAt < RELOAD_THROTTLE_MS) return;
  if (_loading) { try { await _loading; } catch (_) {} return; }
  _loading = (async () => {
    try {
      const v = await tableConfig.getConfigByKey(CONFIG_KEY, 0);
      _override = v && String(v).trim() ? String(v).trim() : '';
    } catch (_) {}
    _loadedAt = Date.now();
  })();
  try { await _loading; } finally { _loading = null; }
}

/** 读取当前生效的缓存根（供设置界面展示） */
async function getRoot() {
  await ensureLoaded(true);
  return _override || defaultRoot();
}

/** 保存缓存根（空值 = 恢复默认） */
async function setRoot(root) {
  const value = String(root || '').trim();
  await tableConfig.setConfigByKey(CONFIG_KEY, value, 0);
  _override = value;
  _loadedAt = Date.now();
  if (value) { try { fs.mkdirSync(value, { recursive: true }); } catch (_) {} }
  return value || defaultRoot();
}

/**
 * 清空缓存；zone 为空则清空所有分区，否则只清该分区。
 * 异步逐项删除，不阻塞其它请求；单项被占用/删除失败时不中断，最后重试一轮，
 * 并返回 {deleted, failed, remaining} 让界面能明确显示清理结果。
 */
async function clearAll(zone) {
  const fsp = fs.promises;
  const targets = zone ? [zoneDir(zone)] : ZONES.map(z => zoneDir(z));
  let deleted = 0;
  const failedItems = [];
  for (const d of targets) {
    if (!d) continue;
    let names = [];
    try { names = fs.readdirSync(d); } catch (_) { continue; }
    for (const n of names) {
      try {
        await fsp.rm(path.join(d, n), { recursive: true, force: true, maxRetries: 2, retryDelay: 60 });
        deleted += 1;
      } catch (_) {
        failedItems.push({ dir: d, name: n });
      }
    }
  }
  // 被瞬时占用的条目稍后补删一次
  let failed = 0;
  if (failedItems.length) {
    await new Promise(r => setTimeout(r, 150));
    for (const it of failedItems) {
      try {
        await fsp.rm(path.join(it.dir, it.name), { recursive: true, force: true, maxRetries: 2, retryDelay: 80 });
        deleted += 1;
      } catch (_) {
        failed += 1;
      }
    }
  }
  let remaining = 0;
  for (const d of targets) {
    if (!d) continue;
    try { remaining += fs.readdirSync(d).length; } catch (_) {}
  }
  return { deleted, failed, remaining };
}

// ---------- 图片磁盘缓存（缩略图 / 图集大图）：按 URL sha1 落盘，首行 {ct} 头 + 原始字节 ----------

function imageCacheKey(raw) {
  return crypto.createHash('sha1').update(String(raw || '')).digest('hex');
}

function imageCacheFile(key) {
  const dir = imagesDir();
  return dir ? path.join(dir, key + '.bin') : '';
}

/** 读图片缓存；返回 { buffer, contentType } 或 null */
function readImage(key) {
  const file = imageCacheFile(key);
  if (!file) return null;
  try {
    const data = fs.readFileSync(file);
    const nl = data.indexOf(0x0a);
    if (nl <= 0 || nl > 256) return null;
    let meta = null;
    try { meta = JSON.parse(data.subarray(0, nl).toString('utf8')); } catch (_) { return null; }
    const buffer = data.subarray(nl + 1);
    if (!buffer.length || !meta || !meta.ct) return null;
    return { buffer, contentType: String(meta.ct) };
  } catch (_) {
    return null;
  }
}

/** 写图片缓存（原子写） */
function writeImage(key, buffer, contentType) {
  if (!buffer || !buffer.length) return false;
  const file = imageCacheFile(key);
  if (!file) return false;
  try {
    const head = Buffer.from(JSON.stringify({ ct: contentType || 'image/jpeg' }), 'utf8');
    const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
    fs.writeFileSync(tmp, Buffer.concat([head, Buffer.from('\n'), buffer]));
    fs.renameSync(tmp, file);
    return true;
  } catch (_) {
    return false;
  }
}

function imageExists(key) {
  const file = imageCacheFile(key);
  if (!file) return false;
  try { return fs.statSync(file).size > 0; } catch (_) { return false; }
}

// ---------- 通用分区 JSON 小缓存（磁力详情等） ----------

function jsonFile(zone, name) {
  const dir = zoneDir(zone);
  return dir ? path.join(dir, `j_${imageCacheKey(name)}.json`) : '';
}

/** 读分区 JSON 缓存；过期（超 ttlMs）返回 null */
function readJson(zone, name, ttlMs = 0) {
  const file = jsonFile(zone, name);
  if (!file) return null;
  try {
    const st = fs.statSync(file);
    if (ttlMs > 0 && Date.now() - st.mtimeMs > ttlMs) return null;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (_) {
    return null;
  }
}

function writeJson(zone, name, obj) {
  const file = jsonFile(zone, name);
  if (!file) return false;
  try {
    const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(obj));
    fs.renameSync(tmp, file);
    return true;
  } catch (_) {
    return false;
  }
}

module.exports = {
  CONFIG_KEY,
  ZONES,
  defaultRoot,
  normZone,
  rootSync,
  zoneDir,
  imagesDir,
  ensureLoaded,
  getRoot,
  setRoot,
  clearAll,
  imageCacheKey,
  readImage,
  writeImage,
  imageExists,
  readJson,
  writeJson,
};

