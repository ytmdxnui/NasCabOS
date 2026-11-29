const fs = require('fs');
const path = require('path');
const fileService = require('../../file/core/fileService');
const FileUtil = require('../../../../utils/fileUtil');
const tableFileLog = require('../../../../db/table/tableFileLog');
const { hasPermission } = require('../../../../utils/permissionUtil');
const VideoSourceService = require('../source/videoSourceService');

class VideoDislikeService {
  constructor(knexVideo) {
    this.knexVideo = knexVideo;
    this.tableName = 'video_dislike';
  }

  _getUid(user) {
    const uid = user && user.id ? Number(user.id) : 0;
    return uid > 0 ? uid : 0;
  }

  /** 标记不喜爱：与「喜爱」互斥（删除该用户对该索引的收藏行） */
  async addDislike(user, indexId) {
    const uid = this._getUid(user);
    const safeIndexId = Number(indexId) || 0;
    if (!uid || !safeIndexId) return { is_disliked: false, is_favorite: false };

    const exists = await this.knexVideo('video_index')
      .where({ id: safeIndexId })
      .first('id')
      .catch(() => null);
    if (!exists) {
      const err = new Error('video.DISLIKE_INDEX_NOT_FOUND');
      err.statusCode = 404;
      throw err;
    }

    await this.knexVideo('video_favorite')
      .where({ uid, index_id: safeIndexId })
      .del()
      .catch(() => {});

    const insertRow = { uid, index_id: safeIndexId, create_time: this.knexVideo.fn.now() };
    const q = this.knexVideo(this.tableName).insert(insertRow);
    if (typeof q.onConflict === 'function') {
      await q.onConflict(['uid', 'index_id']).ignore();
    } else {
      try {
        await q;
      } catch (_) {}
    }
    return { is_disliked: true, is_favorite: false };
  }

  async removeDislike(user, indexId) {
    const uid = this._getUid(user);
    const safeIndexId = Number(indexId) || 0;
    if (!uid || !safeIndexId) return { is_disliked: false, is_favorite: false };

    await this.knexVideo(this.tableName)
      .where({ uid, index_id: safeIndexId })
      .del()
      .catch(() => {});
    return { is_disliked: false, is_favorite: false };
  }

  /**
   * 拉黑目录：把某个目录下所有视频索引标记为当前用户「不喜爱」。
   * 仅作用于当前管理员可见目录，与「喜爱」互斥（删除收藏行）。
   */
  async blockDirectory(user, params = {}) {
    const uid = this._getUid(user);
    if (!uid) return { marked: 0, index_ids: [] };

    const knex = this.knexVideo;
    const sourceService = new VideoSourceService(knex);
    const validPaths = await sourceService.getValidPaths(user);
    if (!validPaths || validPaths.length === 0) {
      return { marked: 0, index_ids: [] };
    }
    const { applyVideoIndexPathPrefixFilter } = require('../common/videoIndexQueryUtil');

    // 客户端传的 dir 可能就是「完整文件路径」（播放器 playlist 的 path 是文件路径），
    // 而 video_index.path 存的是目录，直接等值匹配会一条都命中不了。
    // 因此以 index_id 为准：先反查该行在库里记录的目录原值，再据此拉黑整目录，
    // 同时无条件把当前视频自身纳入，保证「连当前视频都没标记」不再发生。
    const indexId = Number(params.index_id ?? params.indexId) || 0;
    let selfIndexId = 0;
    let selfDir = '';
    if (indexId > 0) {
      const row = await knex('video_index')
        .where({ id: indexId })
        .first('id', 'path', 'is_file', 'filename')
        .catch(() => null);
      if (row) {
        selfIndexId = indexId;
        selfDir = row.path === undefined || row.path === null ? '' : String(row.path).trim();
      }
    }

    // 未给 index_id 时退回 dir 参数；若是文件路径则取所在目录。
    let dir = params.dir ?? params.path ?? params.directory;
    dir = dir === undefined || dir === null ? '' : String(dir).trim();
    if (selfDir) {
      dir = selfDir; // 以库里的目录原值为准，避免前后端尾斜杠/分隔符差异
    } else if (dir && path.extname(dir)) {
      dir = path.dirname(dir);
    }

    if (!dir && !selfIndexId) return { marked: 0, index_ids: [] };

    // 精确匹配该目录；再并上当前视频自身（防止目录字段有细微差异导致当前项漏标）。
    const rows = await knex('video_index as v')
      .select('v.id as index_id')
      .where(function () {
        if (dir) this.where('v.path', dir);
        if (selfIndexId) {
          if (dir) this.orWhere('v.id', selfIndexId);
          else this.where('v.id', selfIndexId);
        }
      })
      .modify(qb => applyVideoIndexPathPrefixFilter(qb, validPaths))
      .catch(() => []);

    const indexIds = [...new Set((rows || []).map(r => Number(r && r.index_id) || 0).filter(v => v > 0))];
    if (indexIds.length === 0) return { marked: 0, index_ids: [] };

    // 与收藏互斥：删除该用户对这些索引的收藏行
    await knex('video_favorite').where({ uid }).whereIn('index_id', indexIds).del().catch(() => {});

    let marked = 0;
    for (const indexId of indexIds) {
      const insertRow = { uid, index_id: indexId, create_time: knex.fn.now() };
      const q = knex(this.tableName).insert(insertRow);
      try {
        if (typeof q.onConflict === 'function') {
          await q.onConflict(['uid', 'index_id']).ignore();
          marked++;
        } else {
          await q;
          marked++;
        }
      } catch (_) {
        // 唯一冲突（已标记）也视为目标状态达成
        marked++;
      }
    }
    return { marked, index_ids: indexIds };
  }

  /**
   * 管理端：不喜爱统计（跨用户聚合，按当前管理员可见目录过滤）。
   * 按 index_id 分组统计去重用户数，同时汇总该索引的全局播放次数。
   */
  async getStats(user, params = {}) {
    const knex = this.knexVideo;
    const safePage = Math.max(1, Number(params.page || 1) || 1);
    const safeLimit = Math.min(100, Math.max(1, Number(params.page_size ?? params.pageSize) || 20));
    const offset = (safePage - 1) * safeLimit;
    const minCount = Math.max(1, Number(params.min_count ?? params.minCount) || 1);
    const q = params.q === undefined || params.q === null ? '' : String(params.q).trim();

    const sourceService = new VideoSourceService(knex);
    const validPaths = await sourceService.getValidPaths(user);
    if (!validPaths || validPaths.length === 0) {
      return {
        items: [],
        pagination: { total: 0, page: safePage, limit: safeLimit, totalPages: 0 },
        summary: { total_items: 0, total_dislikes: 0, distinct_users: 0 },
      };
    }

    const { applyVideoIndexPathPrefixFilter, normalizeListRow } = require('../common/videoIndexQueryUtil');

    const buildBase = () =>
      knex('video_dislike as d')
        .join('video_index as v', 'v.id', 'd.index_id')
        .modify(qb => applyVideoIndexPathPrefixFilter(qb, validPaths))
        .modify(qb => {
          if (q) {
            qb.andWhere(function () {
              this.where('v.nfo_name', 'like', `%${q}%`).orWhere('v.filename', 'like', `%${q}%`);
            });
          }
        });

    const grouped = buildBase()
      .groupBy('v.id')
      .select('v.id as index_id', 'v.media_type', 'v.path', 'v.filename', 'v.nfo_name', 'v.poster_path', 'v.play_rel_path', 'v.size', 'v.is_file')
      .countDistinct({ dislike_count: 'd.uid' })
      .count({ dislike_rows: 'd.id' });

    const allRows = await grouped.catch(() => []);
    const filteredRows = (allRows || []).filter(r => Number(r && (r.dislike_count ?? r.dislike_rows)) >= minCount);

    const summary = {
      total_items: filteredRows.length,
      total_dislikes: filteredRows.reduce((acc, r) => acc + (Number(r && r.dislike_rows) || 0), 0),
      distinct_users: 0,
    };
    const userRows = await buildBase()
      .clearSelect()
      .clearOrder()
      .countDistinct({ cnt: 'd.uid' })
      .first()
      .catch(() => null);
    summary.distinct_users = Number(userRows && (userRows.cnt ?? userRows['count(distinct `d`.`uid`)'])) || 0;

    const ordered = filteredRows.sort((a, b) => {
      const ca = Number(a && (a.dislike_count ?? a.dislike_rows)) || 0;
      const cb = Number(b && (b.dislike_count ?? b.dislike_rows)) || 0;
      if (cb !== ca) return cb - ca;
      return (Number(b && b.index_id) || 0) - (Number(a && a.index_id) || 0);
    });
    const pageRows = ordered.slice(offset, offset + safeLimit);

    const indexIds = pageRows.map(r => Number(r && r.index_id) || 0).filter(v => v > 0);
    const playCountMap = new Map();
    if (indexIds.length > 0) {
      const playRows = await knex('video_play_stat')
        .whereIn('index_id', indexIds)
        .groupBy('index_id')
        .select('index_id')
        .sum({ play_count: 'play_count' })
        .catch(() => []);
      for (const r of playRows || []) {
        playCountMap.set(Number(r && r.index_id) || 0, Number(r && r.play_count) || 0);
      }
    }

    const items = pageRows.map(row => {
      const normalized = normalizeListRow(row);
      const indexId = Number(normalized && normalized.index_id) || 0;
      const dislikeCount = Number(normalized && (normalized.dislike_count ?? normalized.dislike_rows)) || 0;
      const name = (normalized.nfo_name ? String(normalized.nfo_name).trim() : '') || (normalized.filename ? String(normalized.filename) : '');
      return {
        index_id: indexId,
        dislike_count: dislikeCount,
        distinct_users: dislikeCount,
        play_count: playCountMap.get(indexId) || 0,
        media_type: normalized && normalized.media_type ? String(normalized.media_type) : '',
        path: normalized && normalized.path ? String(normalized.path) : '',
        filename: normalized && normalized.filename ? String(normalized.filename) : '',
        nfo_name: normalized && normalized.nfo_name ? String(normalized.nfo_name) : '',
        poster_path: normalized && normalized.poster_path ? String(normalized.poster_path) : '',
        full_path: normalized && normalized.full_path ? String(normalized.full_path) : '',
        play_file_path: normalized && normalized.play_file_path ? String(normalized.play_file_path) : '',
        size: Number(normalized && normalized.size) || 0,
        is_file: Number(normalized && normalized.is_file) || 0,
        name,
      };
    });

    const total = ordered.length;
    return {
      items,
      pagination: {
        total,
        page: safePage,
        limit: safeLimit,
        totalPages: Math.ceil(total / safeLimit),
      },
      summary,
    };
  }

  /**
   * 管理端：一键清空全部「不喜爱」。
   * 复用统计页的可见目录 / q / min_count 过滤拿到所有匹配 index_id（不分页），
   * 再交给 batchDelete 逐条做受保护路径 + 删除权限校验，避免误删。
   */
  async clearAll(user, params = {}) {
    const knex = this.knexVideo;
    const sourceService = new VideoSourceService(knex);
    const validPaths = await sourceService.getValidPaths(user);
    if (!validPaths || validPaths.length === 0) {
      return { deleted: 0, skipped: [], failed: [], total: 0 };
    }

    const minCount = Math.max(1, Number(params.min_count ?? params.minCount) || 1);
    const q = params.q === undefined || params.q === null ? '' : String(params.q).trim();
    const { applyVideoIndexPathPrefixFilter } = require('../common/videoIndexQueryUtil');

    const grouped = knex('video_dislike as d')
      .join('video_index as v', 'v.id', 'd.index_id')
      .modify(qb => applyVideoIndexPathPrefixFilter(qb, validPaths))
      .modify(qb => {
        if (q) {
          qb.andWhere(function () {
            this.where('v.nfo_name', 'like', `%${q}%`).orWhere('v.filename', 'like', `%${q}%`);
          });
        }
      })
      .groupBy('v.id')
      .select('v.id as index_id')
      .countDistinct({ dislike_count: 'd.uid' })
      .count({ dislike_rows: 'd.id' });

    const allRows = await grouped.catch(() => []);
    const indexIds = (allRows || [])
      .filter(r => Number(r && (r.dislike_count ?? r.dislike_rows)) >= minCount)
      .map(r => Number(r && r.index_id) || 0)
      .filter(v => v > 0);

    if (indexIds.length === 0) {
      return { deleted: 0, skipped: [], failed: [], total: 0 };
    }

    const result = await this.batchDelete(user, {
      ...params,
      index_ids: indexIds,
    });
    return { ...result, total: indexIds.length };
  }

  /** 解析索引行对应的真实文件路径（文件行取 path/filename，光盘目录取目录） */
  _resolveIndexPath(row) {
    if (!row || typeof row !== 'object') return '';
    const baseDir = row.path === undefined || row.path === null ? '' : String(row.path).trim();
    const filename = row.filename === undefined || row.filename === null ? '' : String(row.filename).trim();
    if (!baseDir) return '';
    const isFile = Number(row.is_file) === 1;
    if (isFile && filename) return path.join(baseDir, filename);
    return filename ? path.join(baseDir, filename) : baseDir;
  }

  /**
   * 批量删除不喜爱视频：逐条校验（存在性 / 受保护路径 / 删除权限），成功项删除文件并清理索引行
   * （video_favorite / video_dislike / video_play_stat 由 video_index 触发器级联清理）。
   */
  async batchDelete(user, params = {}) {
    const rawIds = Array.isArray(params.index_ids ?? params.indexIds) ? (params.index_ids ?? params.indexIds) : [];
    const indexIds = [...new Set(rawIds.map(v => Number(v) || 0).filter(v => v > 0))];
    if (indexIds.length === 0) {
      const err = new Error('common.PARAM_ERROR');
      err.statusCode = 400;
      throw err;
    }

    const recycle = params.recycle === true || params.recycle === 1 || params.recycle === '1';
    const deleteScrapeFiles = params.delete_scrape_files === true || params.deleteScrapeFiles === true || params.delete_scrape_files === 1 || params.delete_scrape_files === '1';

    const knex = this.knexVideo;
    const rows = await knex('video_index')
      .whereIn('id', indexIds)
      .catch(() => []);
    const rowMap = new Map((rows || []).map(r => [Number(r && r.id) || 0, r]));

    const skipped = [];
    const failed = [];
    const deletedPaths = [];
    const deletedIds = [];

    for (const indexId of indexIds) {
      const row = rowMap.get(indexId);
      if (!row) {
        skipped.push({ index_id: indexId, reason: 'not_found' });
        continue;
      }

      const filePath = this._resolveIndexPath(row);
      if (!filePath) {
        skipped.push({ index_id: indexId, reason: 'invalid_path' });
        continue;
      }
      const resolved = path.resolve(filePath);
      if (FileUtil.isProtectedPath(resolved)) {
        skipped.push({ index_id: indexId, reason: 'protected' });
        continue;
      }

      let allowed = false;
      try {
        allowed = await hasPermission(params.dbMain, user, 'delete', resolved);
      } catch (_) {
        allowed = false;
      }
      if (!allowed) {
        skipped.push({ index_id: indexId, reason: 'permission' });
        continue;
      }

      let exists = false;
      try {
        await fs.promises.access(resolved, fs.constants.F_OK);
        exists = true;
      } catch (_) {
        exists = false;
      }
      if (!exists) {
        // 文件已不存在：只清理索引行（级联清理收藏/不喜爱/播放次数）
        deletedIds.push(indexId);
        continue;
      }

      const targets = [resolved];
      if (deleteScrapeFiles) targets.push(...fileService.getScrapeSidecarPathsForFilePath(resolved));
      const uniqueTargets = fileService.mergeUniquePaths(targets);
      const existedTargets = [];
      for (const p of uniqueTargets) {
        try {
          await fs.promises.access(path.resolve(p), fs.constants.F_OK);
          existedTargets.push(p);
        } catch (_) {}
      }

      try {
        if (existedTargets.length > 0) await fileService.deleteEntries(existedTargets, recycle);
        deletedPaths.push(...existedTargets);
        deletedIds.push(indexId);
      } catch (e) {
        failed.push({ index_id: indexId, reason: e && e.message ? String(e.message) : 'delete_failed' });
      }
    }

    if (deletedPaths.length > 0) {
      const uid = user && user.id ? Number(user.id) : 0;
      await fileService.addFileLog(uid, tableFileLog.TYPE_DELETE, deletedPaths, null, tableFileLog.STATE_SUCCESS, recycle ? 'RECYCLE' : 'DELETE').catch(() => {});
    }

    if (deletedIds.length > 0) {
      await knex('video_index')
        .whereIn('id', deletedIds)
        .del()
        .catch(() => {});
    }

    return {
      deleted: deletedIds.length,
      skipped,
      failed,
    };
  }
}

module.exports = VideoDislikeService;
