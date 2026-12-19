'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const config = require('../../../config/config');

function getUserDataDir() {
  try {
    if (typeof config.getUserDataPath === 'function') {
      const p = config.getUserDataPath();
      if (p) return p;
    }
  } catch (_) {}
  return path.join(os.tmpdir(), 'nascab');
}

function getStorePath() {
  return path.join(getUserDataDir(), 'libtorrent', 'tasks.json');
}

const EMPTY = { tasks: {}, tags: [] };

function load() {
  try {
    const raw = fs.readFileSync(getStorePath(), 'utf8');
    const data = JSON.parse(raw);
    return {
      tasks: data && typeof data.tasks === 'object' && data.tasks ? data.tasks : {},
      tags: data && Array.isArray(data.tags) ? data.tags : [],
    };
  } catch (_) {
    return { tasks: {}, tags: [] };
  }
}

function save(data, logger) {
  try {
    const file = getStorePath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf8');
  } catch (e) {
    if (logger) logger.warn && logger.warn('[libtorrent] save task store failed', e.message);
  }
}

function cleanTags(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const t of list) {
    const s = String(t || '').trim();
    if (s && !out.includes(s)) out.push(s.slice(0, 40));
  }
  return out;
}

function upsert(task) {
  if (!task || !task.hash) return null;
  const data = load();
  const prev = data.tasks[task.hash] || {};
  const next = {
    hash: task.hash,
    name: task.name || prev.name || '',
    source: task.source || prev.source || '',
    save_path: task.save_path || prev.save_path || '',
    added_at: prev.added_at || task.added_at || Date.now(),
    tags: cleanTags(prev.tags),
    trashed: prev.trashed === true,
    trashed_at: prev.trashed_at || 0,
    completed: prev.completed === true,
    completed_at: prev.completed_at || 0,
    hardlinked: prev.hardlinked === true,
    hardlinked_at: prev.hardlinked_at || 0,
    hardlink_report: prev.hardlink_report || null,
  };
  data.tasks[task.hash] = next;
  save(data);
  return next;
}

function get(hash) {
  const data = load();
  return data.tasks[hash] || null;
}

function listAll() {
  return load().tasks;
}

function listTrash() {
  const data = load();
  return Object.values(data.tasks)
    .filter(t => t && t.trashed === true)
    .sort((a, b) => (b.trashed_at || 0) - (a.trashed_at || 0));
}

function markTrashed(hash) {
  const data = load();
  const t = data.tasks[hash];
  if (!t) return false;
  t.trashed = true;
  t.trashed_at = Date.now();
  save(data);
  return true;
}

function restore(hash) {
  const data = load();
  const t = data.tasks[hash];
  if (!t) return null;
  t.trashed = false;
  t.trashed_at = 0;
  save(data);
  return t;
}

function removeRecord(hash) {
  const data = load();
  delete data.tasks[hash];
  save(data);
}

function ensureTags(data, names) {
  for (const name of cleanTags(names)) {
    if (!data.tags.some(t => t.name === name)) {
      const palette = ['#4CAF50', '#2196F3', '#FF9800', '#9C27B0', '#E91E63', '#00BCD4', '#795548'];
      data.tags.push({ name, color: palette[data.tags.length % palette.length] });
    }
  }
}

function getTags() {
  return load().tags;
}

function addTag(name, color) {
  const data = load();
  const s = String(name || '').trim().slice(0, 40);
  if (!s) return null;
  const exists = data.tags.find(t => t.name === s);
  if (exists) {
    if (color) exists.color = color;
    save(data);
    return exists;
  }
  const palette = ['#4CAF50', '#2196F3', '#FF9800', '#9C27B0', '#E91E63', '#00BCD4', '#795548'];
  const tag = { name: s, color: color || palette[data.tags.length % palette.length] };
  data.tags.push(tag);
  save(data);
  return tag;
}

function renameTag(oldName, newName) {
  const data = load();
  const oldS = String(oldName || '').trim();
  const newS = String(newName || '').trim().slice(0, 40);
  if (!oldS || !newS) return false;
  const tag = data.tags.find(t => t.name === oldS);
  if (!tag) return false;
  if (!data.tags.some(t => t.name === newS)) tag.name = newS;
  for (const t of Object.values(data.tasks)) {
    if (!Array.isArray(t.tags)) continue;
    const idx = t.tags.indexOf(oldS);
    if (idx >= 0) {
      t.tags.splice(idx, 1);
      if (!t.tags.includes(newS)) t.tags.push(newS);
    }
  }
  save(data);
  return true;
}

function deleteTag(name) {
  const data = load();
  const s = String(name || '').trim();
  data.tags = data.tags.filter(t => t.name !== s);
  for (const t of Object.values(data.tasks)) {
    if (Array.isArray(t.tags)) t.tags = t.tags.filter(x => x !== s);
  }
  save(data);
  return true;
}

function setTaskTags(hash, tags) {
  const data = load();
  const t = data.tasks[hash];
  if (!t) return false;
  const cleaned = cleanTags(tags);
  ensureTags(data, cleaned);
  t.tags = cleaned;
  save(data);
  return true;
}

function markCompleted(hash) {
  const data = load();
  const t = data.tasks[hash];
  if (!t) return null;
  if (t.completed) return t;
  t.completed = true;
  t.completed_at = Date.now();
  save(data);
  return t;
}

function markHardlinked(hash, report) {
  const data = load();
  const t = data.tasks[hash];
  if (!t) return null;
  t.hardlinked = true;
  t.hardlinked_at = Date.now();
  t.hardlink_report = report || null;
  save(data);
  return t;
}

function emptyTrash() {
  const data = load();
  const removed = [];
  for (const [hash, t] of Object.entries(data.tasks)) {
    if (t && t.trashed) {
      delete data.tasks[hash];
      removed.push(hash);
    }
  }
  save(data);
  return removed;
}

module.exports = {
  getStorePath,
  get,
  listAll,
  upsert,
  listTrash,
  markTrashed,
  restore,
  removeRecord,
  getTags,
  addTag,
  renameTag,
  deleteTag,
  setTaskTags,
  markCompleted,
  markHardlinked,
  emptyTrash,
  EMPTY,
};
