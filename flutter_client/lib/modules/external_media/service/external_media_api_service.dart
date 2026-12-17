import 'package:get/get.dart';
import '../../../core/api/api_controller.dart';
import '../../../core/api/base_api_service.dart';
import '../models/external_media_item.dart';

/// 外链媒体内置 App 接口（自有/公开直链，按用户隔离）。
class ExternalMediaApiService extends BaseApiService {
  /// 解析类接口（保存源/同步/解析详情/图集/导入）服务端要抓取解析外站，耗时常超默认 10s；
  /// 且默认重试会把「保存源」这类非幂等请求重复提交导致重复创建，必须单独放宽超时并关闭重试。
  static const Duration _parseTimeout = Duration(seconds: 180);
  static const Duration _resolveTimeout = Duration(seconds: 120);

  static ExternalMediaApiService get instance =>
      Get.isRegistered<ExternalMediaApiService>()
      ? Get.find<ExternalMediaApiService>()
      : ExternalMediaApiService();

  /// 批量导入外链。每一项可含 url / name / cover_url。
  Future<ExternalImportResult> importUrls(
    List<Map<String, dynamic>> items,
  ) async {
    final res = await apiPost<Map<String, dynamic>>(
      '/api/video/external_media/import',
      body: {'urls': items},
      showLoading: false,
      showNetworkIssueOnFailure: false,
      timeout: _parseTimeout,
      maxRetries: 0,
    );
    if (!res.success || res.data == null) {
      return const ExternalImportResult(added: 0, skipped: 0, items: []);
    }
    return ExternalImportResult.fromJson(res.data!);
  }

  /// 随机刷一页。excludeIds 为本会话已推送；mediaType 默认只刷视频/HLS。
  Future<ExternalFeedPage> getFeed({
    int limit = 20,
    List<int> excludeIds = const [],
    String mediaType = '',
    bool favoriteOnly = false,
    String? orientation,
    String zone = '',
    int sourceId = 0,
  }) async {
    final body = <String, dynamic>{'limit': limit};
    if (excludeIds.isNotEmpty) body['exclude_ids'] = excludeIds;
    if (mediaType.isNotEmpty) body['media_type'] = mediaType;
    if (zone.isNotEmpty) body['zone'] = zone;
    if (sourceId > 0) body['source_id'] = sourceId;
    if (favoriteOnly) body['favorite_only'] = true;
    if (orientation != null &&
        (orientation == 'landscape' || orientation == 'portrait')) {
      body['orientation'] = orientation;
    }
    final res = await apiPost<Map<String, dynamic>>(
      '/api/video/external_media/feed',
      body: body,
      showLoading: false,
      showNetworkIssueOnFailure: false,
    );
    if (!res.success || res.data == null) {
      return const ExternalFeedPage(items: [], hasMore: false, total: 0, failed: true);
    }
    return ExternalFeedPage.fromJson(res.data!);
  }

  /// 全部外链列表（管理页用），可按类型/关键词过滤。
  Future<List<ExternalMediaItem>> list({
    String mediaType = '',
    String keyword = '',
  }) async {
    final res = await apiPost<Map<String, dynamic>>(
      '/api/video/external_media/list',
      body: {'media_type': mediaType, 'keyword': keyword},
      showLoading: false,
      showNetworkIssueOnFailure: false,
    );
    if (!res.success || res.data == null) return const [];
    final raw = res.data!['items'];
    final list = <ExternalMediaItem>[];
    if (raw is List) {
      for (final e in raw) {
        if (e is Map) {
          list.add(ExternalMediaItem.fromJson(e.cast<String, dynamic>()));
        }
      }
    }
    return list;
  }

  Future<bool> mark(
    int id, {
    required String field,
    required bool value,
  }) async {
    final res = await apiPost<Map<String, dynamic>>(
      '/api/video/external_media/mark',
      body: {'id': id, 'field': field, 'value': value},
      showLoading: false,
      showNetworkIssueOnFailure: false,
    );
    return res.success;
  }

  Future<bool> remove(int id) async {
    final res = await apiPost<Map<String, dynamic>>(
      '/api/video/external_media/remove',
      body: {'id': id},
      showLoading: false,
      showNetworkIssueOnFailure: false,
    );
    return res.success;
  }

  Future<bool> reprobe(int id) async {
    final res = await apiPost<Map<String, dynamic>>(
      '/api/video/external_media/reprobe',
      body: {'id': id},
      showLoading: false,
      showNetworkIssueOnFailure: false,
    );
    return res.success;
  }

  // ---------- 阶段2 ----------

  /// 分页列表（无限滚动）。
  Future<ExternalFeedPage> listPaged({
    int offset = 0,
    int limit = 20,
    String zone = '',
    int sourceId = 0,
    String mediaType = '',
    bool favoriteOnly = false,
    bool downloadedOnly = false,
    String keyword = '',
  }) async {
    final body = <String, dynamic>{'offset': offset, 'limit': limit};
    if (zone.isNotEmpty) body['zone'] = zone;
    if (sourceId > 0) body['source_id'] = sourceId;
    if (mediaType.isNotEmpty) body['media_type'] = mediaType;
    if (favoriteOnly) body['favorite_only'] = true;
    if (downloadedOnly) body['downloaded_only'] = true;
    if (keyword.isNotEmpty) body['keyword'] = keyword;
    final res = await apiPost<Map<String, dynamic>>(
      '/api/video/external_media/list_paged',
      body: body,
      showLoading: false,
      showNetworkIssueOnFailure: false,
    );
    if (!res.success || res.data == null) {
      return const ExternalFeedPage(items: [], hasMore: false, total: 0, failed: true);
    }
    return ExternalFeedPage.fromJson(res.data!);
  }

  /// 外链图片走本服务代理（Flutter Web/CanvasKit 直连外站图会被 CORS 拦；代理端会补 Referer）。
  String imageProxyUrl(String url, {String referer = ''}) {
    if (url.isEmpty) return url;
    if (!url.startsWith('http://') && !url.startsWith('https://')) return url;
    var base = ApiController.instance.baseUrl.trim();
    if (base.isEmpty) return url;
    if (base.endsWith('/')) base = base.substring(0, base.length - 1);
    final ref = referer.isNotEmpty ? '&ref=${Uri.encodeQueryComponent(referer)}' : '';
    return '$base/api/video/external_media/image_proxy?url=${Uri.encodeQueryComponent(url)}$ref';
  }

  /// 外链播放地址统一走本服务流代理：
  /// - URL 内嵌 user:pass@ 凭据时浏览器会直接拒绝，代理端改成 Authorization 头；
  /// - m3u8 重写分片地址，补 CORS / Referer，并把外站分片转成同源请求。
  String streamProxyUrl(String url, {String referer = ''}) {
    final raw = url.trim();
    if (raw.isEmpty) return raw;
    final lower = raw.toLowerCase();
    if (!lower.startsWith('http://') && !lower.startsWith('https://')) return raw;
    var base = ApiController.instance.baseUrl.trim();
    if (base.isEmpty) return raw;
    if (base.endsWith('/')) base = base.substring(0, base.length - 1);
    if (lower.startsWith('${base.toLowerCase()}/api/video/external_media/stream_proxy')) {
      return raw;
    }
    final ref = referer.isNotEmpty ? '&ref=${Uri.encodeQueryComponent(referer)}' : '';
    return '$base/api/video/external_media/stream_proxy?url=${Uri.encodeQueryComponent(raw)}$ref';
  }

  /// 统一解析一条外链：视频/短视频页返回可播放直链（kind=video），图集页返回图片列表（kind=images）。
  Future<ExternalResolveResult?> resolveItem(int id, {bool refresh = false}) async {
    final res = await apiPost<Map<String, dynamic>>(
      '/api/video/external_media/resolve',
      body: {'id': id, 'refresh': refresh},
      showLoading: false,
      showNetworkIssueOnFailure: false,
      timeout: _resolveTimeout,
      maxRetries: 0,
    );
    if (!res.success || res.data == null) return null;
    return ExternalResolveResult.fromJson(res.data!);
  }

  /// 获取某条外链解析出的图片列表（网页图集）。refresh=true 强制服务端重新抓取解析。
  Future<ExternalPageImages?> fetchImages(int id, {bool refresh = false}) async {
    final res = await apiPost<Map<String, dynamic>>(
      '/api/video/external_media/images',
      body: {'id': id, 'refresh': refresh},
      showLoading: false,
      showNetworkIssueOnFailure: false,
      timeout: _resolveTimeout,
      maxRetries: 0,
    );
    if (!res.success || res.data == null) return null;
    return ExternalPageImages.fromJson(res.data!);
  }

  Future<List<ExternalMediaItem>> favorites() async {
    final res = await apiPost<Map<String, dynamic>>(
      '/api/video/external_media/favorites',
      body: const {},
      showLoading: false,
      showNetworkIssueOnFailure: false,
    );
    if (!res.success || res.data == null) return const [];
    return _parseItems(res.data!['items']);
  }

  Future<List<ExternalSource>> sources({String zone = ''}) async {
    final res = await apiPost<Map<String, dynamic>>(
      '/api/video/external_media/source/list',
      body: {'zone': zone},
      showLoading: false,
      showNetworkIssueOnFailure: false,
    );
    if (!res.success || res.data == null) return const [];
    final raw = res.data!['items'];
    final out = <ExternalSource>[];
    if (raw is List) {
      for (final e in raw) {
        if (e is Map) out.add(ExternalSource.fromJson(e.cast<String, dynamic>()));
      }
    }
    return out;
  }

  /// 链接存档列表（「添加网址」的记录）
  Future<List<ExternalLinkRecord>> links() async {
    final res = await apiPost<Map<String, dynamic>>(
      '/api/video/external_media/link/list',
      body: const {},
      showLoading: false,
      showNetworkIssueOnFailure: false,
    );
    if (!res.success || res.data == null) return const [];
    final raw = res.data!['items'];
    final out = <ExternalLinkRecord>[];
    if (raw is List) {
      for (final e in raw) {
        if (e is Map) {
          out.add(ExternalLinkRecord.fromJson(e.cast<String, dynamic>()));
        }
      }
    }
    return out;
  }

  /// 新增/编辑一条链接存档（编辑会清理旧链接解析内容并重解析）
  Future<Map<String, dynamic>> saveLink({
    int id = 0,
    required String url,
    String zone = '',
    String name = '',
  }) async {
    final res = await apiPost<Map<String, dynamic>>(
      '/api/video/external_media/link/save',
      body: {'id': id, 'url': url, 'zone': zone, 'name': name},
      showLoading: false,
      showNetworkIssueOnFailure: false,
      timeout: _resolveTimeout,
      maxRetries: 0,
    );
    if (!res.success || res.data == null) return {'ok': false, 'added': 0, 'skipped': 0};
    final data = res.data!;
    return {
      'ok': true,
      'added': (data['added'] is num) ? (data['added'] as num).toInt() : 0,
      'skipped': (data['skipped'] is num) ? (data['skipped'] as num).toInt() : 0,
      'link': data['link'] != null
          ? ExternalLinkRecord.fromJson((data['link'] as Map).cast<String, dynamic>())
          : null,
    };
  }

  /// 移除链接存档（连带删除解析入库内容）
  Future<bool> removeLink(int id) async {
    final res = await apiPost<Map<String, dynamic>>(
      '/api/video/external_media/link/remove',
      body: {'id': id},
      showLoading: false,
      showNetworkIssueOnFailure: false,
    );
    return res.success;
  }

  /// 保存源，返回 (source, added)。
  Future<Map<String, dynamic>> saveSource({
    int id = 0,
    required String zone,
    required String name,
    required List<String> urls,
    bool enabled = true,
    int sortOrder = 0,
    int parentId = 0,
  }) async {
    final res = await apiPost<Map<String, dynamic>>(
      '/api/video/external_media/source/save',
      body: {
        'id': id,
        'parent_id': parentId,
        'zone': zone,
        'name': name,
        'urls': urls,
        'enabled': enabled,
        'sort_order': sortOrder,
      },
      showLoading: false,
      showNetworkIssueOnFailure: false,
      timeout: _parseTimeout,
      maxRetries: 0,
    );
    if (!res.success || res.data == null) {
      return {'ok': false, 'added': 0, 'total': 0, 'sync_error': ''};
    }
    return {
      'ok': true,
      'added': (res.data!['added'] is num) ? (res.data!['added'] as num).toInt() : 0,
      'total': (res.data!['total'] is num) ? (res.data!['total'] as num).toInt() : 0,
      'sync_error': (res.data!['sync_error'] ?? '').toString(),
      'source': res.data!['source'] != null
          ? ExternalSource.fromJson((res.data!['source'] as Map).cast<String, dynamic>())
          : null,
    };
  }

  /// 重新同步某个源/分类标签（解析失败重试、空内容补偿、每日新增内容刷新）。
  Future<Map<String, dynamic>> syncSource(int id) async {
    final res = await apiPost<Map<String, dynamic>>(
      '/api/video/external_media/source/sync',
      body: {'id': id},
      showLoading: false,
      showNetworkIssueOnFailure: false,
      timeout: _parseTimeout,
      maxRetries: 0,
    );
    if (!res.success || res.data == null) {
      return {'ok': false, 'added': 0, 'total': 0, 'sync_error': 'request_failed'};
    }
    return {
      'ok': true,
      'added': (res.data!['added'] is num) ? (res.data!['added'] as num).toInt() : 0,
      'total': (res.data!['total'] is num) ? (res.data!['total'] as num).toInt() : 0,
      'sync_error': (res.data!['sync_error'] ?? '').toString(),
      'source': res.data!['source'] != null
          ? ExternalSource.fromJson((res.data!['source'] as Map).cast<String, dynamic>())
          : null,
    };
  }

  /// 随机页同步：服务端在源的页面范围内随机选页抓取入库。
  /// 返回 {ok, added, skipped, page, page_max, page_certain, sync_error, source}
  Future<Map<String, dynamic>> syncSourceRandom(int id) async {
    final res = await apiPost<Map<String, dynamic>>(
      '/api/video/external_media/source/sync_random',
      body: {'id': id},
      showLoading: false,
      showNetworkIssueOnFailure: false,
      timeout: _parseTimeout,
      maxRetries: 0,
    );
    if (!res.success || res.data == null) {
      return {'ok': false, 'added': 0, 'page': 0, 'sync_error': 'request_failed'};
    }
    return {
      'ok': true,
      'added': (res.data!['added'] is num) ? (res.data!['added'] as num).toInt() : 0,
      'skipped': (res.data!['skipped'] is num) ? (res.data!['skipped'] as num).toInt() : 0,
      'page': (res.data!['page'] is num) ? (res.data!['page'] as num).toInt() : 0,
      'page_max': (res.data!['page_max'] is num) ? (res.data!['page_max'] as num).toInt() : 0,
      'page_certain': (res.data!['page_certain'] is num) ? (res.data!['page_certain'] as num).toInt() : 0,
      'sync_error': (res.data!['sync_error'] ?? '').toString(),
      'source': res.data!['source'] != null
          ? ExternalSource.fromJson((res.data!['source'] as Map).cast<String, dynamic>())
          : null,
    };
  }

  /// 顺序翻页同步：服务端按源的分页模板抓取下一页入库（记住进度，到底循环）。
  /// 返回 {ok, added, skipped, page, page_next, page_max, sync_error, source}
  Future<Map<String, dynamic>> syncSourceNext(int id) async {
    final res = await apiPost<Map<String, dynamic>>(
      '/api/video/external_media/source/sync_next',
      body: {'id': id},
      showLoading: false,
      showNetworkIssueOnFailure: false,
      timeout: _parseTimeout,
      maxRetries: 0,
    );
    if (!res.success || res.data == null) {
      return {'ok': false, 'added': 0, 'page': 0, 'sync_error': 'request_failed'};
    }
    return {
      'ok': true,
      'added': (res.data!['added'] is num) ? (res.data!['added'] as num).toInt() : 0,
      'skipped': (res.data!['skipped'] is num) ? (res.data!['skipped'] as num).toInt() : 0,
      'page': (res.data!['page'] is num) ? (res.data!['page'] as num).toInt() : 0,
      'page_next': (res.data!['page_next'] is num) ? (res.data!['page_next'] as num).toInt() : 0,
      'page_max': (res.data!['page_max'] is num) ? (res.data!['page_max'] as num).toInt() : 0,
      'sync_error': (res.data!['sync_error'] ?? '').toString(),
      'source': res.data!['source'] != null
          ? ExternalSource.fromJson((res.data!['source'] as Map).cast<String, dynamic>())
          : null,
    };
  }

  Future<bool> removeSource(int id) async {
    final res = await apiPost<Map<String, dynamic>>(      '/api/video/external_media/source/remove',
      body: {'id': id},
      showLoading: false,
      showNetworkIssueOnFailure: false,
    );
    return res.success;
  }

  Future<String> downloadRoot() async {
    final res = await apiPost<Map<String, dynamic>>(
      '/api/video/external_media/download/root/get',
      body: const {},
      showLoading: false,
      showNetworkIssueOnFailure: false,
    );
    if (!res.success || res.data == null) return '';
    return (res.data!['root'] ?? '').toString();
  }

  Future<bool> setDownloadRoot(String root) async {
    final res = await apiPost<Map<String, dynamic>>(
      '/api/video/external_media/download/root/set',
      body: {'root': root},
      showLoading: false,
      showNetworkIssueOnFailure: false,
    );
    return res.success;
  }

  /// 外链代理：读取保存值与服务端检测状态（custom/env/system/effective）
  Future<Map<String, dynamic>> proxyStatus() async {
    final res = await apiPost<Map<String, dynamic>>(
      '/api/video/external_media/proxy/get',
      body: const {},
      showLoading: false,
      showNetworkIssueOnFailure: false,
    );
    if (!res.success || res.data == null) return <String, dynamic>{};
    return res.data!;
  }

  /// 外链代理：保存（空串清除），返回 {proxy, saved, custom, env, system, effective}
  Future<Map<String, dynamic>> setProxy(String proxy) async {
    final res = await apiPost<Map<String, dynamic>>(
      '/api/video/external_media/proxy/set',
      body: {'proxy': proxy},
      showLoading: false,
      showNetworkIssueOnFailure: false,
    );
    if (!res.success || res.data == null) return <String, dynamic>{'ok': false};
    return {'ok': true, ...res.data!};
  }

  /// 外链代理：连通性测试（直连 vs 代理各请求一次）
  Future<Map<String, dynamic>> testProxy([String url = '']) async {
    final res = await apiPost<Map<String, dynamic>>(
      '/api/video/external_media/proxy/test',
      body: {'url': url},
      showLoading: false,
      showNetworkIssueOnFailure: false,
      timeout: const Duration(seconds: 25),
      maxRetries: 0,
    );
    if (!res.success || res.data == null) return <String, dynamic>{};
    return res.data!;
  }

  Future<Map<String, dynamic>> downloadOne(int id) async {
    final res = await apiPost<Map<String, dynamic>>(
      '/api/video/external_media/download/one',
      body: {'id': id},
      showLoading: false,
      showNetworkIssueOnFailure: false,
      timeout: _parseTimeout,
      maxRetries: 0,
    );
    if (!res.success || res.data == null) return {'ok': false, 'path': ''};
    return {
      'ok': res.data!['ok'] == true,
      'path': (res.data!['path'] ?? '').toString(),
      'count': (res.data!['count'] is num) ? (res.data!['count'] as num).toInt() : 0,
    };
  }

  /// 启动单条后台下载任务（图集整包 / 视频），返回 task 快照，后续轮询 downloadTask。
  Future<DownloadTask?> startDownloadItem(int id) async {
    final res = await apiPost<Map<String, dynamic>>(
      '/api/video/external_media/download/start',
      body: {'id': id},
      showLoading: false,
      showNetworkIssueOnFailure: false,
      maxRetries: 0,
    );
    if (!res.success || res.data == null) return null;
    return DownloadTask.fromJson(res.data!);
  }

  /// 图集浏览里下载单张图片到 NAS 图集目录。
  Future<Map<String, dynamic>> downloadImage({
    required int id,
    required String url,
    required int index,
  }) async {
    final res = await apiPost<Map<String, dynamic>>(
      '/api/video/external_media/download/image',
      body: {'id': id, 'url': url, 'index': index},
      showLoading: false,
      showNetworkIssueOnFailure: false,
      timeout: _resolveTimeout,
      maxRetries: 0,
    );
    if (!res.success || res.data == null) return {'ok': false, 'path': ''};
    return {
      'ok': res.data!['ok'] == true,
      'path': (res.data!['path'] ?? '').toString(),
    };
  }

  /// 启动"下载喜爱"任务，返回任务快照。
  Future<DownloadTask?> startDownloadFavorites() async {
    final res = await apiPost<Map<String, dynamic>>(
      '/api/video/external_media/download/favorites',
      body: const {},
      showLoading: false,
      showNetworkIssueOnFailure: false,
    );
    if (!res.success || res.data == null) return null;
    return DownloadTask.fromJson(res.data!);
  }

  Future<DownloadTask?> downloadTask(String id) async {
    final res = await apiPost<Map<String, dynamic>>(
      '/api/video/external_media/download/task',
      body: {'id': id},
      showLoading: false,
      showNetworkIssueOnFailure: false,
    );
    if (!res.success || res.data == null) return null;
    return DownloadTask.fromJson(res.data!);
  }

  static List<ExternalMediaItem> _parseItems(dynamic raw) {
    final out = <ExternalMediaItem>[];
    if (raw is List) {
      for (final e in raw) {
        if (e is Map) out.add(ExternalMediaItem.fromJson(e.cast<String, dynamic>()));
      }
    }
    return out;
  }
}

class ExternalImportResult {
  final int added;
  final int skipped;
  final List<ExternalMediaItem> items;

  const ExternalImportResult({
    required this.added,
    required this.skipped,
    required this.items,
  });

  factory ExternalImportResult.fromJson(Map<String, dynamic> json) {
    final raw = json['items'];
    final items = <ExternalMediaItem>[];
    if (raw is List) {
      for (final e in raw) {
        if (e is Map) {
          items.add(ExternalMediaItem.fromJson(e.cast<String, dynamic>()));
        }
      }
    }
    return ExternalImportResult(
      added: (json['added'] is num) ? (json['added'] as num).toInt() : 0,
      skipped: (json['skipped'] is num) ? (json['skipped'] as num).toInt() : 0,
      items: items,
    );
  }
}

class ExternalFeedPage {
  final List<ExternalMediaItem> items;
  final bool hasMore;
  final int total;
  final bool failed;

  const ExternalFeedPage({
    required this.items,
    required this.hasMore,
    required this.total,
    this.failed = false,
  });

  factory ExternalFeedPage.fromJson(Map<String, dynamic> json) {
    final raw = json['items'];
    final items = <ExternalMediaItem>[];
    if (raw is List) {
      for (final e in raw) {
        if (e is Map) {
          items.add(ExternalMediaItem.fromJson(e.cast<String, dynamic>()));
        }
      }
    }
    return ExternalFeedPage(
      items: items,
      hasMore: json['has_more'] == true,
      total: (json['total'] is num) ? (json['total'] as num).toInt() : 0,
    );
  }
}

/// 统一解析结果：视频页给 playUrl，图集页给 images。
class ExternalResolveResult {
  final String kind; // video | images
  final int id;
  final String url;
  final String playUrl;
  final String mediaType;
  final String title;
  final String coverUrl;
  final List<String> images;

  const ExternalResolveResult({
    required this.kind,
    required this.id,
    required this.url,
    required this.playUrl,
    required this.mediaType,
    required this.title,
    required this.coverUrl,
    required this.images,
  });

  bool get isVideo => kind == 'video' && playUrl.isNotEmpty;

  factory ExternalResolveResult.fromJson(Map<String, dynamic> json) {
    final raw = json['images'];
    final imgs = <String>[];
    if (raw is List) {
      for (final e in raw) {
        final s = e?.toString() ?? '';
        if (s.isNotEmpty) imgs.add(s);
      }
    }
    return ExternalResolveResult(
      kind: (json['kind'] ?? '').toString(),
      id: (json['id'] is num) ? (json['id'] as num).toInt() : 0,
      url: (json['url'] ?? '').toString(),
      playUrl: (json['play_url'] ?? '').toString(),
      mediaType: (json['media_type'] ?? '').toString(),
      title: (json['title'] ?? '').toString(),
      coverUrl: (json['cover_url'] ?? '').toString(),
      images: imgs,
    );
  }
}

/// 网页图集解析结果：标题 + 封面 + 页面内全部图片链接。
class ExternalPageImages {
  final int id;
  final String url;
  final String title;
  final String coverUrl;
  final String mediaType;
  final List<String> images;

  const ExternalPageImages({
    required this.id,
    required this.url,
    required this.title,
    required this.coverUrl,
    required this.mediaType,
    required this.images,
  });

  factory ExternalPageImages.fromJson(Map<String, dynamic> json) {
    final raw = json['images'];
    final imgs = <String>[];
    if (raw is List) {
      for (final e in raw) {
        final s = e?.toString() ?? '';
        if (s.isNotEmpty) imgs.add(s);
      }
    }
    return ExternalPageImages(
      id: (json['id'] is num) ? (json['id'] as num).toInt() : 0,
      url: (json['url'] ?? '').toString(),
      title: (json['title'] ?? '').toString(),
      coverUrl: (json['cover_url'] ?? '').toString(),
      mediaType: (json['media_type'] ?? '').toString(),
      images: imgs,
    );
  }
}

/// 下载到 NAS 的后台任务状态。
class DownloadTask {
  final String id;
  final String status; // running | done
  final int total;
  final int done;
  final int failed;
  final String message;
  final bool ok;
  final String path;
  final int count;

  const DownloadTask({
    required this.id,
    required this.status,
    required this.total,
    required this.done,
    required this.failed,
    this.message = '',
    this.ok = false,
    this.path = '',
    this.count = 0,
  });

  bool get isDone => status == 'done';

  factory DownloadTask.fromJson(Map<String, dynamic> json) {
    return DownloadTask(
      id: (json['id'] ?? '').toString(),
      status: (json['status'] ?? '').toString(),
      total: (json['total'] is num) ? (json['total'] as num).toInt() : 0,
      done: (json['done'] is num) ? (json['done'] as num).toInt() : 0,
      failed: (json['failed'] is num) ? (json['failed'] as num).toInt() : 0,
      message: (json['message'] ?? '').toString(),
      ok: json['ok'] == true,
      path: (json['path'] ?? '').toString(),
      count: (json['count'] is num) ? (json['count'] as num).toInt() : 0,
    );
  }
}
