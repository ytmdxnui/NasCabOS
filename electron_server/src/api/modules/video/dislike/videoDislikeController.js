const ResponseUtil = require('../../../apiUtils/responseUtil');
const VideoDislikeService = require('./videoDislikeService');

class VideoDislikeController {
  async add(req, res) {
    try {
      const user = req.user;
      const uid = user && user.id ? Number(user.id) : 0;
      if (!uid) return ResponseUtil.unauthorized(req, res);

      const indexId = req.body && (req.body.index_id ?? req.body.indexId);
      if (!indexId) return ResponseUtil.error(req, res, 'common.PARAM_ERROR', 400);

      const service = new VideoDislikeService(req.dbVideo);
      const data = await service.addDislike(user, indexId);
      return ResponseUtil.success(req, res, data, 'video.DISLIKE_ADD_SUCCESS', 200);
    } catch (e) {
      console.log(e);
      const msgKey = e && e.message ? e.message : 'video.DISLIKE_ADD_FAILED';
      const statusCode = e && e.statusCode ? Number(e.statusCode) : 500;
      return ResponseUtil.error(req, res, msgKey === 'common.ERROR' ? 'video.DISLIKE_ADD_FAILED' : msgKey, statusCode);
    }
  }

  async remove(req, res) {
    try {
      const user = req.user;
      const uid = user && user.id ? Number(user.id) : 0;
      if (!uid) return ResponseUtil.unauthorized(req, res);

      const indexId = req.body && (req.body.index_id ?? req.body.indexId);
      if (!indexId) return ResponseUtil.error(req, res, 'common.PARAM_ERROR', 400);

      const service = new VideoDislikeService(req.dbVideo);
      const data = await service.removeDislike(user, indexId);
      return ResponseUtil.success(req, res, data, 'video.DISLIKE_REMOVE_SUCCESS', 200);
    } catch (e) {
      console.log(e);
      const msgKey = e && e.message ? e.message : 'video.DISLIKE_REMOVE_FAILED';
      const statusCode = e && e.statusCode ? Number(e.statusCode) : 500;
      return ResponseUtil.error(req, res, msgKey === 'common.ERROR' ? 'video.DISLIKE_REMOVE_FAILED' : msgKey, statusCode);
    }
  }

  async stats(req, res) {
    try {
      const user = req.user;
      const uid = user && user.id ? Number(user.id) : 0;
      if (!uid) return ResponseUtil.unauthorized(req, res);

      const service = new VideoDislikeService(req.dbVideo);
      const data = await service.getStats(user, req.body || {});
      return ResponseUtil.success(req, res, data, 'common.SUCCESS', 200);
    } catch (e) {
      console.log(e);
      const msgKey = e && e.message ? e.message : 'video.DISLIKE_STATS_FAILED';
      const statusCode = e && e.statusCode ? Number(e.statusCode) : 500;
      return ResponseUtil.error(req, res, msgKey === 'common.ERROR' ? 'video.DISLIKE_STATS_FAILED' : msgKey, statusCode);
    }
  }

  async batchDelete(req, res) {
    try {
      const user = req.user;
      const uid = user && user.id ? Number(user.id) : 0;
      if (!uid) return ResponseUtil.unauthorized(req, res);

      const service = new VideoDislikeService(req.dbVideo);
      const data = await service.batchDelete(user, { ...(req.body || {}), dbMain: req.dbMain });
      return ResponseUtil.success(req, res, data, 'video.DISLIKE_BATCH_DELETE_SUCCESS', 200);
    } catch (e) {
      console.log(e);
      const msgKey = e && e.message ? e.message : 'video.DISLIKE_BATCH_DELETE_FAILED';
      const statusCode = e && e.statusCode ? Number(e.statusCode) : 500;
      return ResponseUtil.error(req, res, msgKey === 'common.ERROR' ? 'video.DISLIKE_BATCH_DELETE_FAILED' : msgKey, statusCode);
    }
  }

  async blockDirectory(req, res) {
    try {
      const user = req.user;
      const uid = user && user.id ? Number(user.id) : 0;
      if (!uid) return ResponseUtil.unauthorized(req, res);

      const service = new VideoDislikeService(req.dbVideo);
      const data = await service.blockDirectory(user, req.body || {});
      return ResponseUtil.success(req, res, data, 'video.DISLIKE_ADD_SUCCESS', 200);
    } catch (e) {
      console.log(e);
      const msgKey = e && e.message ? e.message : 'video.DISLIKE_ADD_FAILED';
      const statusCode = e && e.statusCode ? Number(e.statusCode) : 500;
      return ResponseUtil.error(req, res, msgKey === 'common.ERROR' ? 'video.DISLIKE_ADD_FAILED' : msgKey, statusCode);
    }
  }

  async clearAll(req, res) {
    try {
      const user = req.user;
      const uid = user && user.id ? Number(user.id) : 0;
      if (!uid) return ResponseUtil.unauthorized(req, res);

      const service = new VideoDislikeService(req.dbVideo);
      const data = await service.clearAll(user, { ...(req.body || {}), dbMain: req.dbMain });
      return ResponseUtil.success(req, res, data, 'video.DISLIKE_BATCH_DELETE_SUCCESS', 200);
    } catch (e) {
      console.log(e);
      const msgKey = e && e.message ? e.message : 'video.DISLIKE_BATCH_DELETE_FAILED';
      const statusCode = e && e.statusCode ? Number(e.statusCode) : 500;
      return ResponseUtil.error(req, res, msgKey === 'common.ERROR' ? 'video.DISLIKE_BATCH_DELETE_FAILED' : msgKey, statusCode);
    }
  }
}

module.exports = new VideoDislikeController();
