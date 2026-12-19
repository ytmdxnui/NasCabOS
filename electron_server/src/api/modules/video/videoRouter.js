const express = require('express');
const router = express.Router();
const { authenticateJWT, requireAdmin } = require('../../middleware/authMiddleware');
const videoSourceController = require('./source/videoSourceController');
const videoHomeController = require('./home/videoHomeController');
const videoDetailController = require('./detail/detailController');
const videoListController = require('./list/videoListController');
const videoFavoriteController = require('./favorite/videoFavoriteController');
const videoFeedController = require('./feed/videoFeedController');
const shortVideoTagController = require('./shortVideo/shortVideoTagController');
const externalMediaController = require('./external_media/externalMediaController');
const externalMediaDownloadService = require('./external_media/externalMediaDownloadService');
const externalMediaCache = require('./external_media/externalMediaCache');
const videoDislikeController = require('./dislike/videoDislikeController');
const videoCollectionController = require('./collection/videoCollectionController');
const videoSmartAlbumController = require('./smartAlbum/videoSmartAlbumController');
const videoAlbumController = require('./album/videoAlbumController');
const videoConfigController = require('./config/videoConfigController');
const videoTmdbController = require('./tmdb/videoTmdbController');
const videoScrapeController = require('./scrape/videoScrapeController');
const fileListController = require('../file/list/fileListController');

function createFileViewHandler(sourceType, action) {
  return (req, res) => {
    req.body = { ...(req.body || {}), sourceType };
    return fileListController[action](req, res);
  };
}

router.post('/source/list', authenticateJWT, requireAdmin, videoSourceController.listSources);
router.post('/source/add', authenticateJWT, requireAdmin, videoSourceController.addSource);
router.post('/source/delete', authenticateJWT, requireAdmin, videoSourceController.deleteSource);
router.post('/source/update/:id', authenticateJWT, requireAdmin, videoSourceController.updateSource);
router.post('/source/media_type/:id', authenticateJWT, requireAdmin, videoSourceController.updateMediaType);
router.post('/source/match_nfo/:id', authenticateJWT, requireAdmin, videoSourceController.updateMatchNfo);
router.post('/source/relocate/:id', authenticateJWT, requireAdmin, videoSourceController.relocateSource);
router.post('/source/scan', authenticateJWT, requireAdmin, videoSourceController.scanSource);
router.post('/source/scan_index', authenticateJWT, requireAdmin, videoSourceController.scanIndex);

router.post('/getTmdbConfig', authenticateJWT, requireAdmin, videoConfigController.getTmdbConfig);
router.post('/setTmdbConfig', authenticateJWT, requireAdmin, videoConfigController.setTmdbConfig);
router.post('/getTranscodeConfig', authenticateJWT, requireAdmin, videoConfigController.getTranscodeConfig);
router.post('/setTranscodeConfig', authenticateJWT, requireAdmin, videoConfigController.setTranscodeConfig);
router.post('/getSubtitleConfig', authenticateJWT, requireAdmin, videoConfigController.getSubtitleConfig);
router.post('/setSubtitleConfig', authenticateJWT, requireAdmin, videoConfigController.setSubtitleConfig);

router.post('/tmdb/search', authenticateJWT, videoTmdbController.search);
router.post('/scrape/start', authenticateJWT, requireAdmin, videoScrapeController.start);
router.post('/scrape/cleanup', authenticateJWT, requireAdmin, videoScrapeController.cleanup);

router.post('/home/data', authenticateJWT, videoHomeController.getHomeData);

router.post('/list', authenticateJWT, videoListController.list);
router.post('/list/count', authenticateJWT, videoListController.count);
router.post('/history/list', authenticateJWT, videoListController.historyList);
router.post('/history/clear', authenticateJWT, videoListController.clearHistory);

router.post('/favorite/add', authenticateJWT, videoFavoriteController.add);
router.post('/favorite/remove', authenticateJWT, videoFavoriteController.remove);

// 短视频式随机推送：优先播放次数低者，排除「不喜爱」
router.post('/feed', authenticateJWT, videoFeedController.getFeed);
router.post('/feed/played', authenticateJWT, videoFeedController.reportPlayed);

// 独立的多标签短视频 App：标签与文件夹配置（按用户隔离）
router.post('/short_video/tags/get', authenticateJWT, shortVideoTagController.getTags);
router.post('/short_video/tags/save', authenticateJWT, shortVideoTagController.saveTags);

// 外链媒体内置 App：自有/公开直链入库、随机刷、标记（按用户隔离）
// 外链代理配置是服务级全局项（配置表 external_media_proxy），但每个 express worker 各有一份
// 进程内缓存：这里在每个外链请求前从配置表刷新，避免「保存/测试在 A 进程生效、解析落在 B 进程读到空代理」。
// 图片/分片代理是高频请求，用 2s 节流；其余接口强制读最新配置。
router.use('/external_media', (req, res, next) => {
  const p = String(req.path || '');
  const force = p !== '/image_proxy' && p !== '/stream_proxy';
  // 统一缓存根（external_media_cache_root）也是服务级全局项，多 worker 各有一份进程内缓存，
  // 每个外链请求前顺带刷新一次（10s 节流的 ensureLoaded），保证设置保存后各 worker 都生效。
  Promise.all([
    externalMediaDownloadService.refreshProxyFromConfig(force).catch(() => {}),
    externalMediaCache.ensureLoaded(force).catch(() => {}),
  ]).then(() => next());
});
router.post('/external_media/import', authenticateJWT, externalMediaController.importUrls);
router.post('/external_media/feed', authenticateJWT, externalMediaController.getFeed);
router.post('/external_media/list', authenticateJWT, externalMediaController.list);
router.post('/external_media/mark', authenticateJWT, externalMediaController.mark);
router.post('/external_media/played', authenticateJWT, externalMediaController.reportPlayed);
router.post('/external_media/remove', authenticateJWT, externalMediaController.remove);
router.post('/external_media/reprobe', authenticateJWT, externalMediaController.reprobe);
router.post('/external_media/backfill_dims', authenticateJWT, externalMediaController.backfillDims);
router.post('/external_media/images', authenticateJWT, externalMediaController.images);
// 外链图片代理（Image.network 无法带 JWT，GET 直连，仅转发 image/*）
router.get('/external_media/image_proxy', externalMediaController.imageProxy);
// 外链流代理（m3u8 重写 / 分片透传，供 video 标签与 hls.js 直接访问，GET 直连）
router.get('/external_media/stream_proxy', externalMediaController.streamProxy);
router.post('/external_media/resolve', authenticateJWT, externalMediaController.resolve);
// 短视频按位置窗口预取（仅 short 分区；每次最多 10 条）
router.post('/external_media/preload_short', authenticateJWT, externalMediaController.preloadShort);
// 阶段2：分页列表 / 源管理 / 下载到 NAS
router.post('/external_media/list_paged', authenticateJWT, externalMediaController.listPaged);
router.post('/external_media/favorites', authenticateJWT, externalMediaController.favorites);
router.post('/external_media/source/list', authenticateJWT, externalMediaController.sourceList);
router.post('/external_media/source/save', authenticateJWT, externalMediaController.sourceSave);
router.post('/external_media/source/sync', authenticateJWT, externalMediaController.sourceSync);
router.post('/external_media/source/sync_random', authenticateJWT, externalMediaController.sourceSyncRandom);
router.post('/external_media/source/sync_next', authenticateJWT, externalMediaController.sourceSyncNext);
router.post('/external_media/source/remove', authenticateJWT, externalMediaController.sourceRemove);
router.post('/external_media/link/list', authenticateJWT, externalMediaController.linkList);
router.post('/external_media/link/save', authenticateJWT, externalMediaController.linkSave);
router.post('/external_media/link/remove', authenticateJWT, externalMediaController.linkRemove);
router.post('/external_media/download/root/get', authenticateJWT, externalMediaController.downloadRootGet);
router.post('/external_media/download/root/set', authenticateJWT, externalMediaController.downloadRootSet);
router.post('/external_media/cache/root/get', authenticateJWT, externalMediaController.cacheRootGet);
router.post('/external_media/cache/root/set', authenticateJWT, externalMediaController.cacheRootSet);
router.post('/external_media/cache/clear', authenticateJWT, externalMediaController.cacheClear);
router.post('/external_media/download/one', authenticateJWT, externalMediaController.downloadOne);
router.post('/external_media/download/start', authenticateJWT, externalMediaController.downloadStart);
router.post('/external_media/download/image', authenticateJWT, externalMediaController.downloadImage);
router.post('/external_media/download/favorites', authenticateJWT, externalMediaController.downloadFavorites);
router.post('/external_media/download/task', authenticateJWT, externalMediaController.downloadTask);
router.post('/external_media/proxy/get', authenticateJWT, externalMediaController.proxyGet);
router.post('/external_media/proxy/set', authenticateJWT, externalMediaController.proxySet);
router.post('/external_media/proxy/test', authenticateJWT, externalMediaController.proxyTest);
// 磁力站解析 / 搜索 / 详情（内存解析，不落库）
router.post('/external_media/magnet/list', authenticateJWT, externalMediaController.magnetList);
router.post('/external_media/magnet/search', authenticateJWT, externalMediaController.magnetSearch);
router.post('/external_media/magnet/detail', authenticateJWT, externalMediaController.magnetDetail);
router.post('/external_media/magnet/direct', authenticateJWT, externalMediaController.magnetDirect);
router.post('/external_media/magnet/source/get', authenticateJWT, externalMediaController.magnetSourceGet);
router.post('/external_media/magnet/source/set', authenticateJWT, externalMediaController.magnetSourceSet);
router.post('/external_media/magnet/source/ensure', authenticateJWT, externalMediaController.magnetSourceEnsure);

// 「不喜爱」标记（与「喜爱」互斥）与管理员统计/批量删除
router.post('/dislike/add', authenticateJWT, videoDislikeController.add);
router.post('/dislike/remove', authenticateJWT, videoDislikeController.remove);
router.post('/dislike/block_directory', authenticateJWT, videoDislikeController.blockDirectory);
router.post('/dislike/stats', authenticateJWT, requireAdmin, videoDislikeController.stats);
router.post('/dislike/batch_delete', authenticateJWT, requireAdmin, videoDislikeController.batchDelete);
router.post('/dislike/clear_all', authenticateJWT, requireAdmin, videoDislikeController.clearAll);

router.post('/collection/list', authenticateJWT, videoCollectionController.listCollections);
router.post('/collection/get', authenticateJWT, videoCollectionController.getCollection);
router.post('/collection/create', authenticateJWT, videoCollectionController.createCollection);
router.post('/collection/delete', authenticateJWT, videoCollectionController.deleteCollection);
router.post('/collection/update', authenticateJWT, videoCollectionController.updateCollection);

router.post('/smart_album/list', authenticateJWT, videoSmartAlbumController.listSmartAlbums);
router.post('/smart_album/get', authenticateJWT, videoSmartAlbumController.getSmartAlbum);
router.post('/smart_album/create', authenticateJWT, videoSmartAlbumController.createSmartAlbum);
router.post('/smart_album/update', authenticateJWT, videoSmartAlbumController.updateSmartAlbum);
router.post('/smart_album/delete', authenticateJWT, videoSmartAlbumController.deleteSmartAlbum);

router.post('/album/list', authenticateJWT, videoAlbumController.listAlbums);
router.post('/album/overview', authenticateJWT, videoAlbumController.getAlbumOverview);
router.post('/album/get', authenticateJWT, videoAlbumController.getAlbum);
router.post('/album/create', authenticateJWT, videoAlbumController.createAlbum);
router.post('/album/update', authenticateJWT, videoAlbumController.updateAlbum);
router.post('/album/delete', authenticateJWT, videoAlbumController.deleteAlbum);
router.post('/album/index/add', authenticateJWT, videoAlbumController.addAlbumIndexes);
router.post('/album/index/remove', authenticateJWT, videoAlbumController.removeAlbumIndexes);
router.post('/album/cover/set', authenticateJWT, videoAlbumController.setAlbumCover);

router.get('/detail', authenticateJWT, videoDetailController.getDetail);
router.get('/episodes', authenticateJWT, videoDetailController.getEpisodes);
router.get('/tvPlayInfo', authenticateJWT, videoDetailController.getTvPlayInfo);
router.get('/discContents', authenticateJWT, videoDetailController.getDiscContents);
router.get('/discContents/thumb', authenticateJWT, videoDetailController.getDiscContentThumb);
router.post('/detail/open_skip/set', authenticateJWT, requireAdmin, videoDetailController.setOpenSkip);
router.get('/person/image', authenticateJWT, videoDetailController.getPersonImage);
router.get('/poster/image', authenticateJWT, videoDetailController.getPosterImage);
router.post('/file_view/list', authenticateJWT, createFileViewHandler('video', 'list'));
router.post('/file_view/search', authenticateJWT, createFileViewHandler('video', 'globalSearch'));

module.exports = router;
