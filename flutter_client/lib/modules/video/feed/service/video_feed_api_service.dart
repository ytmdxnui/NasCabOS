import 'package:get/get.dart';
import '../../../../core/api/base_api_service.dart';

/// 短视频式随机推送接口
class VideoFeedApiService extends BaseApiService {
  static VideoFeedApiService get instance =>
      Get.isRegistered<VideoFeedApiService>()
      ? Get.find<VideoFeedApiService>()
      : VideoFeedApiService();

  /// 拉取一页推送；返回 items / hasMore / resetExcludes
  Future<VideoFeedPage> getFeed({
    int limit = 20,
    List<int> excludeIds = const [],
    List<String> sourceList = const [],
    List<String> folderPaths = const [],
    String? orientation,
    bool favoriteOnly = false,
  }) async {
    final body = <String, dynamic>{'limit': limit};
    if (excludeIds.isNotEmpty) body['exclude_ids'] = excludeIds;
    if (sourceList.isNotEmpty) body['source_list'] = sourceList;
    if (folderPaths.isNotEmpty) body['folder_paths'] = folderPaths;
    if (favoriteOnly) body['favorite_only'] = true;
    if (orientation != null &&
        (orientation == 'landscape' || orientation == 'portrait')) {
      body['orientation'] = orientation;
    }

    final res = await apiPost<Map<String, dynamic>>(
      '/api/video/feed',
      body: body,
      showLoading: false,
      showNetworkIssueOnFailure: false,
    );
    if (!res.success || res.data == null) {
      return const VideoFeedPage(
        items: [],
        hasMore: false,
        resetExcludes: false,
        failed: true,
      );
    }

    final data = res.data!;
    final rawItems = data['items'];
    final items = <Map<String, dynamic>>[];
    if (rawItems is List) {
      for (final raw in rawItems) {
        if (raw is! Map) continue;
        final item = _toPlayItem(raw.cast<String, dynamic>());
        if (item != null) items.add(item);
      }
    }
    return VideoFeedPage(
      items: items,
      hasMore: data['has_more'] == true,
      resetExcludes: data['reset_excludes'] == true,
    );
  }

  /// 播放次数 +1（失败静默，不影响播放）
  Future<bool> reportPlayed(int indexId) async {
    if (indexId <= 0) return false;
    final res = await apiPost<Map<String, dynamic>>(
      '/api/video/feed/played',
      body: {'index_id': indexId},
      showLoading: false,
      showNetworkIssueOnFailure: false,
    );
    return res.success;
  }

  /// 服务端推送行 → 播放器列表项（播放器只认 path/name，其余为标记字段）
  Map<String, dynamic>? _toPlayItem(Map<String, dynamic> row) {
    final indexId = _asInt(row['index_id'] ?? row['id']);
    final path = (row['play_file_path'] ?? '').toString().trim().isNotEmpty
        ? row['play_file_path'].toString()
        : (row['first_file_path'] ?? '').toString().trim().isNotEmpty
        ? row['first_file_path'].toString()
        : (row['full_path'] ?? '').toString();
    if (path.trim().isEmpty || indexId <= 0) return null;

    final name = (row['nfo_name'] ?? '').toString().trim().isNotEmpty
        ? row['nfo_name'].toString()
        : (row['filename'] ?? '').toString();

    return <String, dynamic>{
      'path': path,
      'name': name,
      'indexId': indexId,
      'isFavorite': row['is_favorite'] == true,
      'isDisliked': row['is_disliked'] == true,
      'playCount': _asInt(row['play_count']),
      'mediaType': (row['media_type'] ?? '').toString(),
      // 预取前 10 秒用：索引表里的片长（秒）与文件字节数，缺失时为 0。
      'durationSeconds': _asInt(row['duration']),
      'fileSizeBytes': _asInt(row['size']),
      // 横竖切换按分辨率精准推送时使用（仅记录，不参与本地筛选）
      'width': _asInt(row['width']),
      'height': _asInt(row['height']),
    };
  }

  int _asInt(dynamic raw) {
    if (raw is int) return raw;
    if (raw is num) return raw.toInt();
    return int.tryParse(raw?.toString() ?? '') ?? 0;
  }
}

class VideoFeedPage {
  final List<Map<String, dynamic>> items;
  final bool hasMore;
  final bool resetExcludes;
  final bool failed;

  const VideoFeedPage({
    required this.items,
    required this.hasMore,
    required this.resetExcludes,
    this.failed = false,
  });
}
