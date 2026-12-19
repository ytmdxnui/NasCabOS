'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const config = require('../../../config/config');
const trackerList = require('./libtorrentTrackers');

const DEFAULTS = {
  save_dir: '',
  peer_port: 51413,
  download_rate_limit: 0, // bytes/s, 0 = unlimited
  upload_rate_limit: 0, // bytes/s, 0 = unlimited
  connections_limit: 600,
  max_peers_per_torrent: 200,
  max_uploads_per_torrent: 20,
  active_downloads: 10,
  active_seeds: 10,
  active_limit: 20,
  enable_dht: true,
  enable_lsd: true,
  enable_upnp: true,
  enable_natpmp: true,
  encryption: 1, // 0 disabled / 1 auto / 2 forced
  auto_start: true,
  sequential_default: false,
  notify_completed: true,
  // --- disk / storage ---
  min_free_space_gb: 0, // 0 = disabled; below this, new tasks are refused
  auto_hardlink: false, // link completed files into a media library dir
  hardlink_dir: '',
  trash_retention_days: 0, // 0 = keep trash forever
  // --- trackers ---
  custom_trackers: [], // user-managed extra announce URLs
  auto_add_trackers: false, // append the tracker list to every new task
  // --- aria2 离线补源 ---
  aria2_enabled: false, // 总开关：关闭时整条 aria2 补源链路静默
  aria2_path: '', // 自定义 aria2c 路径，空=使用内置二进制
  aria2_max_tasks: 3, // 同时交给 aria2 补源的最大任务数
  aria2_auto_offload: true, // 冷门任务自动触发（关掉后仅手动触发）
  aria2_min_seeds: 10, // 下载 30s 后 seeds 低于此值视为冷门
  aria2_min_speed_kbps: 100, // 连续 60s 平均速度低于此值(KB/s)视为冷门
  aria2_stall_minutes: 5, // 进度停滞超过该分钟数视为冷门
  aria2_meta_timeout_sec: 15, // 磁力超过该秒数仍未取到元数据视为冷门
  // --- 下载代理（全局，aria2 下载直链/种子直链/磁力元数据使用） ---
  // 空 = 仅直连；非空 = 优先直连，直连失败后自动改走该代理（http/socks5）。
  download_proxy: '',
  // --- eD2K / Kad（aMule 引擎） ---
  ed2k_enabled: false, // 总开关：关闭时不 spawn amuled，ed2k 链接按未知处理
  ed2k_bin_dir: '', // 自定义 aMule 二进制目录，空=使用内置 libs/amule/<os>/<arch>
  ed2k_incoming_dir: '', // 完成目录，空=<amule root>/Incoming
  ed2k_connect_ed2k: true, // 启动后自动连接 eD2K 服务器
  ed2k_kad_enabled: true, // 是否启用 Kad
  ed2k_max_upload_kbps: 0, // 0=不限
  ed2k_max_download_kbps: 0, // 0=不限
  ed2k_max_sources: 300, // 每文件最大来源数
  ed2k_min_free_mb: 100, // 低于该剩余空间(MB)拒绝新任务
  ed2k_proxy_enabled: false, // eD2K 走代理（默认关：aMule 连 eD2K 服务器/Kad 在 SOCKS5 隧道下大量超时，直连可正常取源）
  ed2k_proxy_type: 'socks5', // http | socks5 | socks4 | socks4a
  ed2k_proxy_host: '127.0.0.1',
  ed2k_proxy_port: 65532,
  // --- eD2K server.met 源列表 ---
  ed2k_server_met_urls: [
    'https://upd.emule-security.org/server.met',
    'http://ed2k.sharing-devils.to/server.met',
    'https://shortypower.org/server.met',
  ],
  ed2k_server_auto_update: true, // 启动/定时自动拉取上面的 server.met
  ed2k_server_update_hours: 24, // 自动更新间隔（小时）
};

const BOOL_KEYS = [
  'enable_dht',
  'enable_lsd',
  'enable_upnp',
  'enable_natpmp',
  'auto_start',
  'sequential_default',
  'notify_completed',
  'auto_hardlink',
  'auto_add_trackers',
  'aria2_enabled',
  'aria2_auto_offload',
  'ed2k_enabled',
  'ed2k_connect_ed2k',
  'ed2k_kad_enabled',
  'ed2k_proxy_enabled',
  'ed2k_server_auto_update',
];

function getUserDataDir() {
  try {
    if (typeof config.getUserDataPath === 'function') {
      const p = config.getUserDataPath();
      if (p) return p;
    }
  } catch (_) {}
  return path.join(os.tmpdir(), 'nascab');
}

function getSettingsPath() {
  return path.join(getUserDataDir(), 'libtorrent', 'settings.json');
}

function getDefaultSaveDir() {
  return path.join(getUserDataDir(), 'libtorrent', 'downloads');
}

function toInt(v, def, min = 0, max = 1000000000) {
  const n = Number(v);
  if (!Number.isFinite(n)) return def;
  const i = Math.floor(n);
  if (i < min) return min;
  if (i > max) return max;
  return i;
}

function toBool(v, def) {
  if (typeof v === 'boolean') return v;
  if (v === 1 || v === '1' || v === 'true') return true;
  if (v === 0 || v === '0' || v === 'false') return false;
  return def;
}

// server.met 源列表规范化：仅保留 http(s) URL，去空、去重（保序）。
function normalizeUrlList(list) {
  const arr = Array.isArray(list) ? list : [];
  const seen = new Set();
  const out = [];
  for (const raw of arr) {
    const u = String(raw || '').trim();
    if (!u) continue;
    if (!/^https?:\/\//i.test(u)) continue;
    const key = u.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(u);
  }
  return out;
}

function normalize(input = {}) {
  const out = { ...DEFAULTS };
  const dir = typeof input.save_dir === 'string' ? input.save_dir.trim() : '';
  out.save_dir = dir || getDefaultSaveDir();
  out.peer_port = toInt(input.peer_port, 51413, 1, 65535);
  out.download_rate_limit = toInt(input.download_rate_limit, 0, 0);
  out.upload_rate_limit = toInt(input.upload_rate_limit, 0, 0);
  out.connections_limit = toInt(input.connections_limit, 600, 1, 100000);
  out.max_peers_per_torrent = toInt(input.max_peers_per_torrent, 200, 4, 1000);
  out.max_uploads_per_torrent = toInt(input.max_uploads_per_torrent, 20, 1, 100);
  out.active_downloads = toInt(input.active_downloads, 10, 1, 100);
  out.active_seeds = toInt(input.active_seeds, 10, 1, 100);
  out.active_limit = toInt(input.active_limit, 20, 1, 200);
  out.encryption = toInt(input.encryption, 1, 0, 2);
  out.min_free_space_gb = toInt(input.min_free_space_gb, 0, 0, 1000000);
  out.trash_retention_days = toInt(input.trash_retention_days, 0, 0, 3650);
  out.hardlink_dir =
    typeof input.hardlink_dir === 'string' ? input.hardlink_dir.trim() : '';
  out.custom_trackers = trackerList.normalizeList(input.custom_trackers);
  out.aria2_path = typeof input.aria2_path === 'string' ? input.aria2_path.trim() : '';
  out.aria2_max_tasks = toInt(input.aria2_max_tasks, 3, 1, 20);
  out.aria2_min_seeds = toInt(input.aria2_min_seeds, 10, 0, 10000);
  out.aria2_min_speed_kbps = toInt(input.aria2_min_speed_kbps, 100, 0, 1000000);
  out.aria2_stall_minutes = toInt(input.aria2_stall_minutes, 5, 1, 1440);
  out.aria2_meta_timeout_sec = toInt(input.aria2_meta_timeout_sec, 15, 3, 600);
  out.download_proxy = typeof input.download_proxy === 'string'
    ? input.download_proxy.trim().slice(0, 300) : '';
  out.ed2k_bin_dir = typeof input.ed2k_bin_dir === 'string' ? input.ed2k_bin_dir.trim() : '';
  out.ed2k_incoming_dir = typeof input.ed2k_incoming_dir === 'string' ? input.ed2k_incoming_dir.trim() : '';
  out.ed2k_max_upload_kbps = toInt(input.ed2k_max_upload_kbps, 0, 0, 10000000);
  out.ed2k_max_download_kbps = toInt(input.ed2k_max_download_kbps, 0, 0, 10000000);
  out.ed2k_max_sources = toInt(input.ed2k_max_sources, 300, 0, 100000);
  out.ed2k_min_free_mb = toInt(input.ed2k_min_free_mb, 100, 0, 10000000);
  out.ed2k_proxy_port = toInt(input.ed2k_proxy_port, 65532, 1, 65535);
  out.ed2k_proxy_host = typeof input.ed2k_proxy_host === 'string' && input.ed2k_proxy_host.trim()
    ? input.ed2k_proxy_host.trim() : '127.0.0.1';
  const pt = typeof input.ed2k_proxy_type === 'string' ? input.ed2k_proxy_type.trim().toLowerCase() : '';
  out.ed2k_proxy_type = ['http', 'socks5', 'socks4', 'socks4a'].includes(pt) ? pt : 'http';
  // server.met 源列表：去重、去空、仅保留 http(s)
  const rawUrls = Array.isArray(input.ed2k_server_met_urls) ? input.ed2k_server_met_urls : DEFAULTS.ed2k_server_met_urls;
  out.ed2k_server_met_urls = normalizeUrlList(rawUrls);
  out.ed2k_server_update_hours = toInt(input.ed2k_server_update_hours, 24, 1, 720);
  for (const k of BOOL_KEYS) {
    out[k] = toBool(input[k], DEFAULTS[k]);
  }
  return out;
}

function getSettings() {
  try {
    const raw = fs.readFileSync(getSettingsPath(), 'utf8');
    return normalize(JSON.parse(raw));
  } catch (_) {
    return normalize({});
  }
}

function saveSettings(patch = {}) {
  const cur = getSettings();
  const merged = normalize({ ...cur, ...patch });
  const file = getSettingsPath();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(merged, null, 2), 'utf8');
  } catch (_) {}
  try {
    fs.mkdirSync(merged.save_dir, { recursive: true });
  } catch (_) {}
  return merged;
}

// Fields pushed to the sidecar's /api/settings.
function toSidecarPayload(s) {
  return {
    download_rate_limit: s.download_rate_limit,
    upload_rate_limit: s.upload_rate_limit,
    connections_limit: s.connections_limit,
    max_peers_per_torrent: s.max_peers_per_torrent,
    max_uploads_per_torrent: s.max_uploads_per_torrent,
    active_downloads: s.active_downloads,
    active_seeds: s.active_seeds,
    active_limit: s.active_limit,
    encryption: s.encryption,
    enable_dht: s.enable_dht,
    enable_lsd: s.enable_lsd,
    enable_upnp: s.enable_upnp,
    enable_natpmp: s.enable_natpmp,
    auto_start: s.auto_start,
    sequential_default: s.sequential_default,
    save_dir: s.save_dir,
  };
}

module.exports = {
  DEFAULTS,
  getSettings,
  saveSettings,
  normalize,
  toSidecarPayload,
  getSettingsPath,
  getDefaultSaveDir,
};
