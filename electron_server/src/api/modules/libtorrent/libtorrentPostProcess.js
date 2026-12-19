'use strict';

const fs = require('fs');
const path = require('path');
const checkDiskSpace = require('check-disk-space').default;
const libtorrentSettings = require('./libtorrentSettings');
const taskStore = require('./libtorrentTaskStore');

// Free-space guard. Called before accepting a new task so a full disk does not
// silently stall every download. Returns { ok, free, required, path }.
async function checkFreeSpace(saveDir) {
  const settings = libtorrentSettings.getSettings();
  const required = Math.max(0, Number(settings.min_free_space_gb) || 0) * 1024 * 1024 * 1024;
  if (required <= 0) return { ok: true, required: 0 };
  const dir = saveDir || settings.save_dir;
  try {
    const info = await checkDiskSpace(dir);
    const free = Number(info && info.free) || 0;
    return { ok: free >= required, free, required, path: dir };
  } catch (e) {
    // Unknown path (not created yet) — do not block the add.
    return { ok: true, required, error: e.message };
  }
}

function ensureDir(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (_) {}
}

// Hardlink every file of a completed torrent into the configured media dir,
// keeping the torrent's own relative layout. Hardlinks cost no extra space and
// keep Plex/Emby/Jellyfin free to scrape/rename without breaking seeding.
function hardlinkTorrent(item, files, settings) {
  const out = { ok: true, linked: 0, skipped: 0, errors: [] };
  const target = (settings.hardlink_dir || '').trim();
  const base = (item.save_path || settings.save_dir || '').trim();
  if (!target || !base) {
    out.ok = false;
    out.errors.push('path_not_configured');
    return out;
  }
  if (files.length === 0) {
    out.errors.push('no_files');
    return out;
  }
  ensureDir(target);
  for (const f of files) {
    const rel = String(f.path || '');
    if (!rel) {
      out.skipped += 1;
      continue;
    }
    const src = path.join(base, rel);
    const dest = path.join(target, rel);
    try {
      if (!fs.existsSync(src)) {
        out.skipped += 1;
        continue;
      }
      ensureDir(path.dirname(dest));
      if (fs.existsSync(dest)) {
        out.skipped += 1;
        continue;
      }
      fs.linkSync(src, dest);
      out.linked += 1;
    } catch (e) {
      // EXDEV (hardlink across volumes) or permission problems: keep the download
      // intact and report the failure instead of throwing.
      out.errors.push(`${rel}: ${e.code || e.message}`);
    }
  }
  return out;
}

// Only post-process each torrent once; the flag lives in tasks.json.
function needsPostProcess(hash, item) {
  if (!item || !item.finished) return false;
  const meta = taskStore.get(hash);
  if (meta && meta.hardlinked) return false;
  return true;
}

async function runPostProcess(hash, item, files, settings) {
  if (!settings.auto_hardlink) return null;
  const result = hardlinkTorrent(item, files, settings);
  if (result.linked > 0 || result.ok) {
    taskStore.markHardlinked(hash, {
      linked: result.linked,
      skipped: result.skipped,
      errors: result.errors.slice(0, 5),
    });
  }
  return result;
}

// Drop recycle-bin records older than trash_retention_days. Files stay on disk
// (that is what the recycle bin is for); only the bookkeeping entry expires.
function pruneTrash() {
  const settings = libtorrentSettings.getSettings();
  const days = Math.max(0, Number(settings.trash_retention_days) || 0);
  if (days <= 0) return { removed: 0 };
  const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
  const removed = [];
  for (const t of taskStore.listTrash()) {
    if ((t.trashed_at || 0) > 0 && t.trashed_at < cutoff) {
      taskStore.removeRecord(t.hash);
      removed.push(t.hash);
    }
  }
  return { removed: removed.length };
}

module.exports = {
  checkFreeSpace,
  hardlinkTorrent,
  needsPostProcess,
  runPostProcess,
  pruneTrash,
};
