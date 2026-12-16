const ResponseUtil = require('../../../apiUtils/responseUtil');
const shortVideoTagService = require('./shortVideoTagService');

class ShortVideoTagController {
  async getTags(req, res) {
    try {
      const user = req.user;
      if (!user || !user.id) return ResponseUtil.unauthorized(req, res);
      const config = await shortVideoTagService.getConfig(user);
      return ResponseUtil.success(
        req,
        res,
        { tags: config.tags, favorite_enabled: config.favoriteEnabled },
        'common.SUCCESS',
        200,
      );
    } catch (e) {
      console.log('[shortVideo.getTags]', e);
      return ResponseUtil.error(req, res, 'common.ERROR', 500);
    }
  }

  async saveTags(req, res) {
    try {
      const user = req.user;
      if (!user || !user.id) return ResponseUtil.unauthorized(req, res);
      const body = req.body || {};
      const favoriteEnabled =
        body.favorite_enabled === true || body.favoriteEnabled === true;
      const config = await shortVideoTagService.saveConfig(user, {
        tags: body.tags,
        favoriteEnabled,
      });
      return ResponseUtil.success(
        req,
        res,
        { tags: config.tags, favorite_enabled: config.favoriteEnabled },
        'common.SUCCESS',
        200,
      );
    } catch (e) {
      console.log('[shortVideo.saveTags]', e);
      const msgKey = e && e.message ? e.message : 'common.ERROR';
      const statusCode = e && e.statusCode ? Number(e.statusCode) : 500;
      return ResponseUtil.error(
        req,
        res,
        msgKey === 'common.ERROR' ? 'common.ERROR' : msgKey,
        statusCode,
      );
    }
  }
}

module.exports = new ShortVideoTagController();
