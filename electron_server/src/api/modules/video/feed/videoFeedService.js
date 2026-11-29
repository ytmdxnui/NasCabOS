const path = require('path');
const VideoSourceService = require('../source/videoSourceService');
const VideoFavoriteService = require('../favorite/videoFavoriteService');
const { applyVideoIndexPathPrefixFilter, normalizeListRow } = require('../common/videoIndexQueryUtil');

const FEED_MEDIA_TYPES = ['movie', 'episod'];
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;

function _normalizeIdList(input) {
  const raw = Array.isArray(input) ? input : [];
  const seen = new Set();
  const out = [];
  for (const v of raw) {
    const n = Number(v) || 0;
    if (n <= 0 || seen.has(n)) continue;
    seen.add(n);
    out.push(n);
  }
  return out;
}

function _normalizePathList(input) {
  const raw = Array.isArray(input) ? input : [];
  return raw.map(p => String(p || '').trim()).filter(Boolean);
}

class VideoFeedService {
  constructor(knexVideo) {
    this.knexVideo = knexVideo;
    this.tableName = 'video_index';
  }

  _getUid(user) {
    const uid = user && user.id ? Number(user.id) : 0;
    return uid > 0 ? uid : 0;
  }

  /**
   * 随机推送一页：优先播放次数少的视频（同层随机），排除当前用户「不喜爱」的视频。
   * exclude_ids 会随会话增长；当已排除数量覆盖全部候选时忽略 exclude 并回 reset_excludes，保证永不返回空列表。
   */
  async getFeed(user, params = {}) {
    const uid = this._getUid(user);
    if (!uid) return { items: [], has_more: false, reset_excludes: false };

    const knex = this.knexVideo;
    const safeLimit = Math.min(MAX_LIMIT, Math.max(1, Number(params.limit ?? params.page_size ?? params.pageSize) || DEFAULT_LIMIT));
    const excludeIds = _normalizeIdList(params.exclude_ids ?? params.excludeIds);
    const sourceList = _normalizePathList(params.source_list ?? params.sourceList ?? params.paths);

    const sourceService = new VideoSourceService(knex);
    const validPaths = await sourceService.getValidPaths(user);
    if (!validPaths || validPaths.length === 0) {
      return { items: [], has_more: false, reset_excludes: false };
    }

    const finalPaths = sourceList.length > 0 ? validPaths.filter(p => sourceList.some(s => String(p).startsWith(s) || String(s).startsWith(p))) : validPaths;
    if (finalPaths.length === 0) {
      return { items: [], has_more: false, reset_excludes: false };
    }

    const buildBase = () =>
      knex('video_index as v')
        .where('v.is_file', 1)
        .whereIn('v.media_type', FEED_MEDIA_TYPES)
        .whereNotExists(function () {
          this.select(1).from('video_dislike as d').whereRaw('d.index_id = v.id').andWhere('d.uid', uid);
        })
        .modify(qb => applyVideoIndexPathPrefixFilter(qb, finalPaths));

    const countRow = await buildBase()
      .clearSelect()
      .clearOrder()
      .count({ cnt: 'v.id' })
      .first()
      .catch(() => null);
    const total = Math.max(0, Number((countRow && (countRow.cnt ?? countRow['count(`v`.`id`)'] ?? countRow['count(*)'])) || 0) || 0);

    let appliedExcludeIds = excludeIds;
    let resetExcludes = false;
    if (total > 0 && excludeIds.length >= total) {
      appliedExcludeIds = [];
      resetExcludes = true;
    }

    const query = buildBase()
      .leftJoin('video_play_stat as s', function () {
        this.on('s.index_id', '=', 'v.id').andOn('s.uid', '=', knex.raw('?', [uid]));
      })
      .modify(qb => {
        if (appliedExcludeIds.length > 0) qb.whereNotIn('v.id', appliedExcludeIds);
      })
      .orderByRaw('coalesce(s.play_count, 0) asc')
      .orderByRaw('random()')
      .limit(safeLimit)
      .select('v.*', 's.play_count');

    const rows = await query.catch(() => []);
    const items = (rows || []).map(row => {
      const normalized = normalizeListRow(row);
      const indexId = Number(normalized && normalized.id) || 0;
      const name = (normalized.nfo_name ? String(normalized.nfo_name).trim() : '') || (normalized.filename ? String(normalized.filename) : '');
      return {
        ...normalized,
        index_id: indexId,
        name,
        play_count: Number(normalized && normalized.play_count) || 0,
        is_favorite: false,
        is_disliked: false,
      };
    });

    const indexIds = items.map(it => it.index_id).filter(v => v > 0);
    if (indexIds.length > 0) {
      const favoriteService = new VideoFavoriteService(knex);
      const favSet = await favoriteService.getFavoriteIndexIdSet(user, indexIds);
      for (const it of items) it.is_favorite = favSet.has(it.index_id);
    }

    return {
      items,
      // 随机刷是循环消费：只要有候选就始终允许继续拉，
      // 不能因为「本页没凑满一页」就让客户端以为刷到底了
      has_more: total > 0,
      reset_excludes: resetExcludes,
    };
  }

  /** 播放次数 +1（同一用户同一索引最多一行；失败重试一次 update，幂等） */
  async reportPlayed(user, indexId) {
    const uid = this._getUid(user);
    const safeIndexId = Number(indexId) || 0;
    if (!uid || !safeIndexId) return { play_count: 0 };

    const knex = this.knexVideo;
    const now = knex.fn.now();

    const updated = await knex('video_play_stat')
      .where({ uid, index_id: safeIndexId })
      .update({ play_count: knex.raw('play_count + 1'), last_play_at: now })
      .catch(() => 0);

    if (Number(updated) > 0) {
      const row = await knex('video_play_stat')
        .where({ uid, index_id: safeIndexId })
        .first('play_count')
        .catch(() => null);
      return { play_count: Number(row && row.play_count) || 0 };
    }

    const inserted = await knex('video_play_stat')
      .insert({ uid, index_id: safeIndexId, play_count: 1, last_play_at: now, create_time: now })
      .catch(() => null);
    if (inserted !== null) return { play_count: 1 };

    // 唯一冲突（并发插入）后重试一次 update
    await knex('video_play_stat')
      .where({ uid, index_id: safeIndexId })
      .update({ play_count: knex.raw('play_count + 1'), last_play_at: now })
      .catch(() => 0);
    const row = await knex('video_play_stat')
      .where({ uid, index_id: safeIndexId })
      .first('play_count')
      .catch(() => null);
    return { play_count: Number(row && row.play_count) || 0 };
  }
}

module.exports = VideoFeedService;
