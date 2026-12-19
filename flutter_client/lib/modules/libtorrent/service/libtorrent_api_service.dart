import 'package:get/get.dart';

import '../../../core/api/api_controller.dart';
import '../../../core/api/base_api_service.dart';

/// libtorrent 边下边播 sidecar 接口。
class LibtorrentApiService extends BaseApiService {
  static LibtorrentApiService get instance =>
      Get.isRegistered<LibtorrentApiService>()
          ? Get.find<LibtorrentApiService>()
          : LibtorrentApiService();

  Future<ApiResponse<Map<String, dynamic>>> getStatus() {
    return apiGet<Map<String, dynamic>>(
      '/api/libtorrent/status',
      dataParser: (json, code) => json,
      showLoading: false,
      showNetworkIssueOnFailure: false,
    );
  }

  Future<ApiResponse<Map<String, dynamic>>> startService() {
    return apiPost<Map<String, dynamic>>(
      '/api/libtorrent/start',
      body: const <String, dynamic>{},
      dataParser: (json, code) => json,
      timeout: const Duration(seconds: 30),
      showNetworkIssueOnFailure: false,
    );
  }

  Future<ApiResponse<Map<String, dynamic>>> stopService() {
    return apiPost<Map<String, dynamic>>(
      '/api/libtorrent/stop',
      body: const <String, dynamic>{},
      dataParser: (json, code) => json,
      showNetworkIssueOnFailure: false,
    );
  }

  Future<ApiResponse<dynamic>> listTorrents() {
    return apiGet<dynamic>('/api/libtorrent/list', showLoading: false,
      showNetworkIssueOnFailure: false,
    );
  }

  Future<ApiResponse<Map<String, dynamic>>> getStats() {
    return apiGet<Map<String, dynamic>>(
      '/api/libtorrent/stats',
      dataParser: (json, code) => json,
      showLoading: false,
      showNetworkIssueOnFailure: false,
    );
  }

  Future<ApiResponse<Map<String, dynamic>>> portCheck({bool force = false}) {
    return apiPost<Map<String, dynamic>>(
      '/api/libtorrent/port-check',
      body: <String, dynamic>{'force': force},
      dataParser: (json, code) => json,
      timeout: const Duration(seconds: 15),
      showNetworkIssueOnFailure: false,
    );
  }

  Future<ApiResponse<dynamic>> getFiles(String hash) {
    return apiGet<dynamic>(
      '/api/libtorrent/files',
      queryParams: {'hash': hash},
      showLoading: false,
      showNetworkIssueOnFailure: false,
    );
  }

  Future<ApiResponse<dynamic>> getTrackers(String hash) {
    return apiGet<dynamic>(
      '/api/libtorrent/trackers/$hash',
      showLoading: false,
      showNetworkIssueOnFailure: false,
    );
  }

  Future<ApiResponse<Map<String, dynamic>>> trackerAction({
    required String hash,
    required String action,
    String url = '',
  }) {
    return apiPost<Map<String, dynamic>>(
      '/api/libtorrent/trackers',
      body: {'hash': hash, 'action': action, 'url': url},
      dataParser: (json, code) => json,
      showNetworkIssueOnFailure: false,
    );
  }

  Future<ApiResponse<dynamic>> getPeers(String hash) {
    return apiGet<dynamic>('/api/libtorrent/peers/$hash', showLoading: false,
      showNetworkIssueOnFailure: false,
    );
  }

  Future<ApiResponse<Map<String, dynamic>>> addByUrl(
    String url, {
    List<int>? selectFiles,
    bool? paused,
    bool? sequential,
    String? saveDir,
    List<String>? tags,
    bool? metadataOnly,
  }) {
    return apiPost<Map<String, dynamic>>(
      '/api/libtorrent/add',
      body: <String, dynamic>{
        'source': url,
        if (paused != null) 'paused': paused,
        if (sequential != null) 'sequential': sequential,
        if (saveDir != null && saveDir.isNotEmpty) 'save_dir': saveDir,
        if (tags != null && tags.isNotEmpty) 'tags': tags,
        if (selectFiles != null) 'select_files': selectFiles,
        if (metadataOnly != null) 'metadata_only': metadataOnly,
      },
      dataParser: (json, code) => json,
      timeout: const Duration(seconds: 60),
      showNetworkIssueOnFailure: false,
    );
  }

  /// aria2 直取元数据（磁力 bt-metadata-only / .torrent 直链）→ 注入 libtorrent。
  /// 跳过纯 DHT 解析冷门种子时「基本没几个能解析出来」的慢路径。
  Future<ApiResponse<Map<String, dynamic>>> aria2TorrentAdd(
    String url, {
    String? infohash,
    String? saveDir,
    bool? metadataOnly,
    bool? sequential,
  }) {
    return apiPost<Map<String, dynamic>>(
      '/api/libtorrent/aria2/torrent-add',
      body: <String, dynamic>{
        'url': url,
        if (infohash != null && infohash.isNotEmpty) 'infohash': infohash,
        if (saveDir != null && saveDir.isNotEmpty) 'save_dir': saveDir,
        if (metadataOnly != null) 'metadata_only': metadataOnly,
        if (sequential != null) 'sequential': sequential,
      },
      dataParser: (json, code) => json,
      // 服务端 aria2 直取元数据上限 15s，超时即返回由前端回退 DHT；这里留足裕量。
      timeout: const Duration(seconds: 35),
      showNetworkIssueOnFailure: false,
    );
  }

  Future<ApiResponse<Map<String, dynamic>>> addSources(
    List<String> sources, {
    bool? paused,
    bool? sequential,
    String? saveDir,
    List<String>? tags,
    List<int>? selectFiles,
    bool? metadataOnly,
  }) {
    return apiPost<Map<String, dynamic>>(
      '/api/libtorrent/add',
      body: <String, dynamic>{
        'sources': sources,
        if (paused != null) 'paused': paused,
        if (sequential != null) 'sequential': sequential,
        if (saveDir != null && saveDir.isNotEmpty) 'save_dir': saveDir,
        if (tags != null && tags.isNotEmpty) 'tags': tags,
        if (selectFiles != null) 'select_files': selectFiles,
        if (metadataOnly != null) 'metadata_only': metadataOnly,
      },
      dataParser: (json, code) => json,
      timeout: const Duration(seconds: 120),
      showNetworkIssueOnFailure: false,
    );
  }

  Future<ApiResponse<Map<String, dynamic>>> addByBase64(
    String base64, {
    List<int>? selectFiles,
    bool? paused,
    bool? sequential,
    String? saveDir,
    List<String>? tags,
    bool? metadataOnly,
  }) {
    return apiPost<Map<String, dynamic>>(
      '/api/libtorrent/add',
      body: <String, dynamic>{
        'base64': base64,
        if (paused != null) 'paused': paused,
        if (sequential != null) 'sequential': sequential,
        if (saveDir != null && saveDir.isNotEmpty) 'save_dir': saveDir,
        if (tags != null && tags.isNotEmpty) 'tags': tags,
        if (selectFiles != null) 'select_files': selectFiles,
        if (metadataOnly != null) 'metadata_only': metadataOnly,
      },
      dataParser: (json, code) => json,
      timeout: const Duration(seconds: 60),
      showNetworkIssueOnFailure: false,
    );
  }

  Future<ApiResponse<Map<String, dynamic>>> setPriorities(
    String hash,
    List<int> files,
  ) {
    return apiPost<Map<String, dynamic>>(
      '/api/libtorrent/priorities',
      body: {'hash': hash, 'files': files},
      dataParser: (json, code) => json,
      showNetworkIssueOnFailure: false,
    );
  }

  Future<ApiResponse<Map<String, dynamic>>> setFilePriorities(
    String hash,
    List<int> priorities,
  ) {
    return apiPost<Map<String, dynamic>>(
      '/api/libtorrent/file-priorities',
      body: {'hash': hash, 'priorities': priorities},
      dataParser: (json, code) => json,
      showNetworkIssueOnFailure: false,
    );
  }

  Future<ApiResponse<Map<String, dynamic>>> setSequential(
    String hash,
    bool sequential,
  ) {
    return apiPost<Map<String, dynamic>>(
      '/api/libtorrent/sequential',
      body: {'hash': hash, 'sequential': sequential},
      dataParser: (json, code) => json,
      showNetworkIssueOnFailure: false,
    );
  }

  /// 播放优先：目标文件最高优先级 + 预取首段 + 拉起任务。
  Future<ApiResponse<Map<String, dynamic>>> preparePlayback(
    String hash,
    int fileIndex, {
    int offset = 0,
  }) {
    return apiPost<Map<String, dynamic>>(
      '/api/libtorrent/prepare-playback',
      body: {'hash': hash, 'file_index': fileIndex, 'offset': offset},
      dataParser: (json, code) => json,
      timeout: const Duration(seconds: 15),
      showNetworkIssueOnFailure: false,
    );
  }

  Future<ApiResponse<Map<String, dynamic>>> getSettings() {
    return apiGet<Map<String, dynamic>>(
      '/api/libtorrent/settings',
      dataParser: (json, code) => json,
      showLoading: false,
      showNetworkIssueOnFailure: false,
    );
  }

  Future<ApiResponse<Map<String, dynamic>>> saveSettings(
    Map<String, dynamic> settings,
  ) {
    return apiPost<Map<String, dynamic>>(
      '/api/libtorrent/settings',
      body: settings,
      dataParser: (json, code) => json,
      timeout: const Duration(seconds: 20),
      showNetworkIssueOnFailure: false,
    );
  }

  Future<ApiResponse<Map<String, dynamic>>> pause(String hash) {
    return apiPost<Map<String, dynamic>>(
      '/api/libtorrent/pause',
      body: {'hash': hash},
      dataParser: (json, code) => json,
      showNetworkIssueOnFailure: false,
    );
  }

  Future<ApiResponse<Map<String, dynamic>>> resume(String hash) {
    return apiPost<Map<String, dynamic>>(
      '/api/libtorrent/resume',
      body: {'hash': hash},
      dataParser: (json, code) => json,
      showNetworkIssueOnFailure: false,
    );
  }

  Future<ApiResponse<Map<String, dynamic>>> pauseAll() {
    return apiPost<Map<String, dynamic>>(
      '/api/libtorrent/pause-all',
      body: const <String, dynamic>{},
      dataParser: (json, code) => json,
      showNetworkIssueOnFailure: false,
    );
  }

  Future<ApiResponse<Map<String, dynamic>>> resumeAll() {
    return apiPost<Map<String, dynamic>>(
      '/api/libtorrent/resume-all',
      body: const <String, dynamic>{},
      dataParser: (json, code) => json,
      showNetworkIssueOnFailure: false,
    );
  }

  Future<ApiResponse<Map<String, dynamic>>> remove(String hash,
      {bool deleteFiles = false}) {
    return apiPost<Map<String, dynamic>>(
      '/api/libtorrent/remove',
      body: {'hash': hash, 'delete_files': deleteFiles},
      dataParser: (json, code) => json,
      showNetworkIssueOnFailure: false,
    );
  }

  Future<ApiResponse<Map<String, dynamic>>> trash(String hash) {
    return apiPost<Map<String, dynamic>>(
      '/api/libtorrent/trash',
      body: {'hash': hash},
      dataParser: (json, code) => json,
      showNetworkIssueOnFailure: false,
    );
  }

  Future<ApiResponse<dynamic>> listTrash() {
    return apiGet<dynamic>('/api/libtorrent/trash', showLoading: false,
      showNetworkIssueOnFailure: false,
    );
  }

  Future<ApiResponse<Map<String, dynamic>>> restoreTrash(String hash) {
    return apiPost<Map<String, dynamic>>(
      '/api/libtorrent/trash/restore',
      body: {'hash': hash},
      dataParser: (json, code) => json,
      showNetworkIssueOnFailure: false,
    );
  }

  Future<ApiResponse<Map<String, dynamic>>> removeTrash(String hash) {
    return apiPost<Map<String, dynamic>>(
      '/api/libtorrent/trash/remove',
      body: {'hash': hash},
      dataParser: (json, code) => json,
      showNetworkIssueOnFailure: false,
    );
  }

  Future<ApiResponse<Map<String, dynamic>>> emptyTrash() {
    return apiPost<Map<String, dynamic>>(
      '/api/libtorrent/trash/empty',
      body: const <String, dynamic>{},
      dataParser: (json, code) => json,
      showNetworkIssueOnFailure: false,
    );
  }

  Future<ApiResponse<Map<String, dynamic>>> updateTaskMeta(
    String hash, {
    List<String>? tags,
  }) {
    return apiPost<Map<String, dynamic>>(
      '/api/libtorrent/tasks/meta',
      body: {
        'hash': hash,
        if (tags != null) 'tags': tags,
      },
      dataParser: (json, code) => json,
      showNetworkIssueOnFailure: false,
    );
  }

  Future<ApiResponse<dynamic>> getTags() {
    return apiGet<dynamic>('/api/libtorrent/tags', showLoading: false,
      showNetworkIssueOnFailure: false,
    );
  }

  Future<ApiResponse<Map<String, dynamic>>> getTrackerList() {
    return apiGet<Map<String, dynamic>>(
      '/api/libtorrent/tracker-list',
      dataParser: (json, code) => json,
      showLoading: false,
      showNetworkIssueOnFailure: false,
    );
  }

  Future<ApiResponse<Map<String, dynamic>>> trackerListAction({
    required String action,
    String? url,
  }) {
    return apiPost<Map<String, dynamic>>(
      '/api/libtorrent/tracker-list',
      body: {
        'action': action,
        if (url != null) 'url': url,
      },
      dataParser: (json, code) => json,
      showNetworkIssueOnFailure: false,
    );
  }

  Future<ApiResponse<Map<String, dynamic>>> applyTrackers() {
    return apiPost<Map<String, dynamic>>(
      '/api/libtorrent/tracker-list/apply',
      body: const <String, dynamic>{},
      dataParser: (json, code) => json,
      timeout: const Duration(seconds: 60),
      showNetworkIssueOnFailure: false,
    );
  }

  Future<ApiResponse<Map<String, dynamic>>> tagAction({
    required String action,
    required String name,
    String? newName,
    String? color,
  }) {
    return apiPost<Map<String, dynamic>>(
      '/api/libtorrent/tags',
      body: {
        'action': action,
        'name': name,
        if (newName != null) 'newName': newName,
        if (color != null) 'color': color,
      },
      dataParser: (json, code) => json,
      showNetworkIssueOnFailure: false,
    );
  }

  // ---------------- aria2 离线补源 / 直链下载 ----------------

  Future<ApiResponse<Map<String, dynamic>>> getAria2Status() {
    return apiGet<Map<String, dynamic>>(
      '/api/libtorrent/aria2/status',
      dataParser: (json, code) => json,
      showLoading: false,
      showNetworkIssueOnFailure: false,
    );
  }

  Future<ApiResponse<Map<String, dynamic>>> aria2Offload(String hash,
      {String? magnet}) {
    return apiPost<Map<String, dynamic>>(
      '/api/libtorrent/aria2/offload',
      body: {'infohash': hash, if (magnet != null && magnet.isNotEmpty) 'magnet': magnet},
      dataParser: (json, code) => json,
      timeout: const Duration(seconds: 30),
      showNetworkIssueOnFailure: false,
    );
  }

  Future<ApiResponse<Map<String, dynamic>>> aria2Cancel(String hash) {
    return apiPost<Map<String, dynamic>>(
      '/api/libtorrent/aria2/cancel',
      body: {'infohash': hash},
      dataParser: (json, code) => json,
      timeout: const Duration(seconds: 15),
      showNetworkIssueOnFailure: false,
    );
  }

  Future<ApiResponse<dynamic>> listAria2Downloads() {
    return apiGet<dynamic>(
      '/api/libtorrent/aria2/downloads',
      showLoading: false,
      showNetworkIssueOnFailure: false,
    );
  }

  Future<ApiResponse<Map<String, dynamic>>> addAria2Download(
    String url, {
    String? dir,
    String? filename,
  }) {
    return apiPost<Map<String, dynamic>>(
      '/api/libtorrent/aria2/downloads',
      body: <String, dynamic>{
        'url': url,
        if (dir != null && dir.isNotEmpty) 'dir': dir,
        if (filename != null && filename.isNotEmpty) 'filename': filename,
      },
      dataParser: (json, code) => json,
      timeout: const Duration(seconds: 30),
      showNetworkIssueOnFailure: false,
    );
  }

  Future<ApiResponse<Map<String, dynamic>>> aria2DownloadAction(
    String gid,
    String action,
  ) {
    return apiPost<Map<String, dynamic>>(
      '/api/libtorrent/aria2/downloads/action',
      body: {'gid': gid, 'action': action},
      dataParser: (json, code) => json,
      timeout: const Duration(seconds: 15),
      showNetworkIssueOnFailure: false,
    );
  }

  // ---------------- eD2K / Kad（aMule 引擎） ----------------

  Future<ApiResponse<Map<String, dynamic>>> getEd2kStatus() {
    return apiGet<Map<String, dynamic>>(
      '/api/libtorrent/ed2k/status',
      dataParser: (json, code) => json,
      showLoading: false,
      showNetworkIssueOnFailure: false,
    );
  }

  Future<ApiResponse<dynamic>> listEd2kDownloads() {
    return apiGet<dynamic>(
      '/api/libtorrent/ed2k/downloads',
      showLoading: false,
      showNetworkIssueOnFailure: false,
    );
  }

  Future<ApiResponse<Map<String, dynamic>>> addEd2kDownload(List<String> links) {
    return apiPost<Map<String, dynamic>>(
      '/api/libtorrent/ed2k/downloads',
      body: {'links': links},
      dataParser: (json, code) => json,
      timeout: const Duration(seconds: 40),
      showNetworkIssueOnFailure: false,
    );
  }

  Future<ApiResponse<Map<String, dynamic>>> ed2kDownloadAction(
    String hash,
    String action,
  ) {
    return apiPost<Map<String, dynamic>>(
      '/api/libtorrent/ed2k/downloads/action',
      body: {'hash': hash, 'action': action},
      dataParser: (json, code) => json,
      timeout: const Duration(seconds: 20),
      showNetworkIssueOnFailure: false,
    );
  }

  Future<ApiResponse<Map<String, dynamic>>> ed2kNetwork(
    String action,
    String network,
  ) {
    return apiPost<Map<String, dynamic>>(
      '/api/libtorrent/ed2k/network',
      body: {'action': action, 'network': network},
      dataParser: (json, code) => json,
      timeout: const Duration(seconds: 20),
      showNetworkIssueOnFailure: false,
    );
  }

  Future<ApiResponse<Map<String, dynamic>>> ed2kSearch(String query,
      {String type = 'global'}) {
    return apiPost<Map<String, dynamic>>(
      '/api/libtorrent/ed2k/search',
      body: {'query': query, 'type': type},
      dataParser: (json, code) => json,
      timeout: const Duration(seconds: 30),
      showNetworkIssueOnFailure: false,
    );
  }

  Future<ApiResponse<Map<String, dynamic>>> ed2kSearchResults(dynamic searchId) {
    return apiGet<Map<String, dynamic>>(
      '/api/libtorrent/ed2k/search/$searchId/results',
      dataParser: (json, code) => json,
      showLoading: false,
      showNetworkIssueOnFailure: false,
    );
  }

  Future<ApiResponse<Map<String, dynamic>>> ed2kServersUpdate(String url) {
    return apiPost<Map<String, dynamic>>(
      '/api/libtorrent/ed2k/servers/update',
      body: {'url': url},
      dataParser: (json, code) => json,
      timeout: const Duration(seconds: 25),
      showNetworkIssueOnFailure: false,
    );
  }

  Future<ApiResponse<Map<String, dynamic>>> listEd2kServers() {
    return apiGet<Map<String, dynamic>>(
      '/api/libtorrent/ed2k/servers',
      dataParser: (json, code) => json,
      showLoading: false,
      showNetworkIssueOnFailure: false,
    );
  }

  Future<ApiResponse<Map<String, dynamic>>> ed2kKadBootstrap() {
    return apiPost<Map<String, dynamic>>(
      '/api/libtorrent/ed2k/kad/bootstrap',
      dataParser: (json, code) => json,
      timeout: const Duration(seconds: 20),
      showNetworkIssueOnFailure: false,
    );
  }

  /// 边下边播的流地址。播放器无法自定义 header 时，用 accessToken query 参数认证。
  String streamUrl(String hash, int fileIndex) {
    final base = apiController.baseUrl;
    final token = apiController.accessToken ?? '';
    final q = token.isNotEmpty
        ? '?accessToken=${Uri.encodeComponent(token)}'
        : '';
    return '$base/api/libtorrent/stream/$hash/$fileIndex$q';
  }
}
