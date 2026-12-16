const tableConfig = require('../../../../db/table/tableConfig');

const MAX_TAGS = 50;
const MAX_FOLDERS_PER_TAG = 100;
const MAX_NAME_LENGTH = 60;
const MAX_PATH_LENGTH = 2000;

// 内置标签（全部 / 喜爱）由客户端固定生成，不允许自定义标签占用这些 id。
const RESERVED_TAG_IDS = new Set(['__all__', '__favorite__']);

function _toString(v) {
  if (v === undefined || v === null) return '';
  return String(v).trim();
}

/**
 * 多标签短视频 App 的配置，按用户隔离存储。
 * 数据格式：{ tags: [{ id, name, folders: [path, ...] }], favoriteEnabled: boolean }
 * 兼容旧版纯数组 [{ id, name, folders }]，读取时自动转换为 favoriteEnabled=false。
 */
class ShortVideoTagService {
  constructor() {
    this.key = tableConfig.KEY_SHORT_VIDEO_TAGS;
  }

  _getUid(user) {
    const uid = user && user.id ? Number(user.id) : 0;
    return uid > 0 ? uid : 0;
  }

  async getConfig(user) {
    const uid = this._getUid(user);
    const raw = await tableConfig.getJsonConfigByKey(this.key, uid);
    if (Array.isArray(raw)) {
      // 旧数据：只有自定义标签数组
      return { tags: this._normalizeList(raw, true), favoriteEnabled: false };
    }
    if (raw && typeof raw === 'object') {
      return {
        tags: this._normalizeList(raw.tags, true),
        favoriteEnabled: raw.favoriteEnabled === true,
      };
    }
    return { tags: [], favoriteEnabled: false };
  }

  async saveConfig(user, input) {
    const uid = this._getUid(user);
    let rawTags = [];
    let favoriteEnabled = false;
    if (Array.isArray(input)) {
      rawTags = input;
    } else if (input && typeof input === 'object') {
      rawTags = input.tags;
      favoriteEnabled = input.favoriteEnabled === true;
    }
    const tags = this._normalizeList(rawTags, false);
    const value = { tags, favoriteEnabled };
    const ok = await tableConfig.setJsonConfigByKey(this.key, value, uid);
    if (!ok) {
      const err = new Error('common.ERROR');
      err.statusCode = 500;
      throw err;
    }
    return value;
  }

  /**
   * 归一化自定义标签列表。读取时容忍历史脏数据；写入时做严格裁剪与去重。
   * @param {*} input 原始列表
   * @param {boolean} forRead 读取模式（id 缺失时按索引补一个稳定 id）
   */
  _normalizeList(input, forRead) {
    const raw = Array.isArray(input) ? input : [];
    const usedIds = new Set();
    const usedNames = new Set();
    const out = [];

    for (let i = 0; i < raw.length && out.length < MAX_TAGS; i++) {
      const item = raw[i];
      if (!item || typeof item !== 'object') continue;

      const name = _toString(item.name ?? item.label).slice(0, MAX_NAME_LENGTH);
      if (!name) continue;
      // 同名标签只保留一个（忽略大小写），同时清理历史重复数据。
      const nameKey = name.toLowerCase();
      if (usedNames.has(nameKey)) continue;
      usedNames.add(nameKey);

      let id = _toString(item.id);
      if (id && RESERVED_TAG_IDS.has(id)) continue;
      if (!id) {
        id = forRead ? `tag_${i + 1}` : `tag_${Date.now()}_${i}_${Math.random().toString(36).slice(2, 8)}`;
      }
      if (usedIds.has(id)) continue;
      usedIds.add(id);

      const foldersRaw = Array.isArray(item.folders) ? item.folders : [];
      const seenFolders = new Set();
      const folders = [];
      for (const f of foldersRaw) {
        const p = _toString(f).slice(0, MAX_PATH_LENGTH);
        if (!p || seenFolders.has(p)) continue;
        seenFolders.add(p);
        folders.push(p);
        if (folders.length >= MAX_FOLDERS_PER_TAG) break;
      }

      out.push({ id, name, folders });
    }
    return out;
  }
}

module.exports = new ShortVideoTagService();
