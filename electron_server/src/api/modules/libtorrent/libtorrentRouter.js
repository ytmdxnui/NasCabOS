const express = require('express');
const { authenticateJWT, requireAdmin } = require('../../middleware/authMiddleware');
const controller = require('./libtorrentController');

const router = express.Router();

router.get('/status', authenticateJWT, requireAdmin, (req, res) => controller.getStatus(req, res));
router.post('/start', authenticateJWT, requireAdmin, (req, res) => controller.start(req, res));
router.post('/stop', authenticateJWT, requireAdmin, (req, res) => controller.stop(req, res));
router.get('/stats', authenticateJWT, requireAdmin, (req, res) => controller.stats(req, res));
router.post('/port-check', authenticateJWT, requireAdmin, (req, res) => controller.portCheck(req, res));

router.get('/list', authenticateJWT, requireAdmin, (req, res) => controller.list(req, res));
router.post('/list', authenticateJWT, requireAdmin, (req, res) => controller.list(req, res));
router.get('/status/torrent', authenticateJWT, requireAdmin, (req, res) => controller.status(req, res));
router.get('/files', authenticateJWT, requireAdmin, (req, res) => controller.files(req, res));
router.get('/trackers/:hash', authenticateJWT, requireAdmin, (req, res) => controller.trackers(req, res));
router.post('/trackers', authenticateJWT, requireAdmin, (req, res) => controller.trackerAction(req, res));
router.get('/peers/:hash', authenticateJWT, requireAdmin, (req, res) => controller.peers(req, res));

router.post('/add', authenticateJWT, requireAdmin, (req, res) => controller.add(req, res));
router.post(
  '/add/upload',
  authenticateJWT,
  requireAdmin,
  (req, res, next) => controller.uploadMiddleware(req, res, next),
  (req, res) => controller.addOne(req, res)
);
router.post('/pause', authenticateJWT, requireAdmin, (req, res) => controller.pause(req, res));
router.post('/resume', authenticateJWT, requireAdmin, (req, res) => controller.resume(req, res));
router.post('/pause-all', authenticateJWT, requireAdmin, (req, res) => controller.pauseAll(req, res));
router.post('/resume-all', authenticateJWT, requireAdmin, (req, res) => controller.resumeAll(req, res));
router.post('/remove', authenticateJWT, requireAdmin, (req, res) => controller.remove(req, res));
router.post('/priorities', authenticateJWT, requireAdmin, (req, res) => controller.setPriorities(req, res));
router.post('/file-priorities', authenticateJWT, requireAdmin, (req, res) => controller.setFilePriorities(req, res));
router.post('/sequential', authenticateJWT, requireAdmin, (req, res) => controller.setSequential(req, res));
router.post('/prepare-playback', authenticateJWT, requireAdmin, (req, res) => controller.preparePlayback(req, res));

// Recycle bin (soft-deleted tasks)
router.get('/trash', authenticateJWT, requireAdmin, (req, res) => controller.listTrash(req, res));
router.post('/trash', authenticateJWT, requireAdmin, (req, res) => controller.trash(req, res));
router.post('/trash/restore', authenticateJWT, requireAdmin, (req, res) => controller.restoreTrash(req, res));
router.post('/trash/remove', authenticateJWT, requireAdmin, (req, res) => controller.removeTrash(req, res));
router.post('/trash/empty', authenticateJWT, requireAdmin, (req, res) => controller.emptyTrash(req, res));

// Task metadata and tags
router.post('/tasks/meta', authenticateJWT, requireAdmin, (req, res) => controller.updateTaskMeta(req, res));
router.get('/tags', authenticateJWT, requireAdmin, (req, res) => controller.getTags(req, res));
router.post('/tags', authenticateJWT, requireAdmin, (req, res) => controller.tagAction(req, res));

// Built-in public tracker list
router.get('/tracker-list', authenticateJWT, requireAdmin, (req, res) => controller.getTrackerList(req, res));
router.post('/tracker-list', authenticateJWT, requireAdmin, (req, res) => controller.trackerListAction(req, res));
router.post('/tracker-list/apply', authenticateJWT, requireAdmin, (req, res) => controller.applyTrackers(req, res));

router.get('/settings', authenticateJWT, requireAdmin, (req, res) => controller.getSettings(req, res));
router.post('/settings', authenticateJWT, requireAdmin, (req, res) => controller.saveSettings(req, res));

// aria2 离线补源
router.get('/aria2/status', authenticateJWT, requireAdmin, (req, res) => controller.getAria2Status(req, res));
router.post('/aria2/offload', authenticateJWT, requireAdmin, (req, res) => controller.aria2Offload(req, res));
router.post('/aria2/cancel', authenticateJWT, requireAdmin, (req, res) => controller.aria2Cancel(req, res));

// aria2 直取元数据（magnet bt-metadata-only / .torrent 直链）→ 注入 libtorrent，跳过 DHT 慢解析
router.post('/aria2/torrent-add', authenticateJWT, requireAdmin, (req, res) => controller.aria2TorrentAdd(req, res));

// aria2 直链下载（NAS 服务端离线下载 http/https/ftp）
router.get('/aria2/downloads', authenticateJWT, requireAdmin, (req, res) => controller.aria2Downloads(req, res));
router.post('/aria2/downloads', authenticateJWT, requireAdmin, (req, res) => controller.aria2DownloadAdd(req, res));
router.post('/aria2/downloads/action', authenticateJWT, requireAdmin, (req, res) => controller.aria2DownloadAction(req, res));

// eD2K / Kad（aMule 引擎）
router.get('/ed2k/status', authenticateJWT, requireAdmin, (req, res) => controller.getEd2kStatus(req, res));
router.get('/ed2k/downloads', authenticateJWT, requireAdmin, (req, res) => controller.ed2kDownloads(req, res));
router.post('/ed2k/downloads', authenticateJWT, requireAdmin, (req, res) => controller.ed2kAdd(req, res));
router.post('/ed2k/downloads/action', authenticateJWT, requireAdmin, (req, res) => controller.ed2kAction(req, res));
router.post('/ed2k/network', authenticateJWT, requireAdmin, (req, res) => controller.ed2kNetwork(req, res));
router.post('/ed2k/search', authenticateJWT, requireAdmin, (req, res) => controller.ed2kSearch(req, res));
router.get('/ed2k/search/:id/results', authenticateJWT, requireAdmin, (req, res) => {
  req.body = { search_id: req.params.id };
  return controller.ed2kSearchResults(req, res);
});
router.post('/ed2k/servers/update', authenticateJWT, requireAdmin, (req, res) => controller.ed2kServersUpdate(req, res));
router.get('/ed2k/servers', authenticateJWT, requireAdmin, (req, res) => controller.ed2kServers(req, res));
router.post('/ed2k/kad/bootstrap', authenticateJWT, requireAdmin, (req, res) => controller.ed2kKadBootstrap(req, res));

// Range stream proxy (binary). Rendered as a plain URL for the video player.
router.get('/stream/:hash/:index', authenticateJWT, (req, res) => controller.stream(req, res));

module.exports = router;
