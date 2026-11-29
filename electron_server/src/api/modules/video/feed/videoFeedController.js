const ResponseUtil = require('../../../apiUtils/responseUtil');
const VideoFeedService = require('./videoFeedService');

class VideoFeedController {
  async getFeed(req, res) {
    try {
      const user = req.user;
      const uid = user && user.id ? Number(user.id) : 0;
      if (!uid) return ResponseUtil.unauthorized(req, res);

      const service = new VideoFeedService(req.dbVideo);
      const data = await service.getFeed(user, req.body || {});
      return ResponseUtil.success(req, res, data, 'video.FEED_FETCH_SUCCESS', 200);
    } catch (e) {
      console.log(e);
      const msgKey = e && e.message ? e.message : 'video.FEED_FETCH_FAILED';
      const statusCode = e && e.statusCode ? Number(e.statusCode) : 500;
      return ResponseUtil.error(req, res, msgKey === 'common.ERROR' ? 'video.FEED_FETCH_FAILED' : msgKey, statusCode);
    }
  }

  async reportPlayed(req, res) {
    try {
      const user = req.user;
      const uid = user && user.id ? Number(user.id) : 0;
      if (!uid) return ResponseUtil.unauthorized(req, res);

      const body = req.body || {};
      const indexId = body.index_id ?? body.indexId;
      if (!indexId) return ResponseUtil.error(req, res, 'common.PARAM_ERROR', 400);

      const service = new VideoFeedService(req.dbVideo);
      const data = await service.reportPlayed(user, indexId);
      return ResponseUtil.success(req, res, data, 'common.SUCCESS', 200);
    } catch (e) {
      console.log(e);
      const msgKey = e && e.message ? e.message : 'video.PLAYED_REPORT_FAILED';
      const statusCode = e && e.statusCode ? Number(e.statusCode) : 500;
      return ResponseUtil.error(req, res, msgKey === 'common.ERROR' ? 'video.PLAYED_REPORT_FAILED' : msgKey, statusCode);
    }
  }
}

module.exports = new VideoFeedController();
