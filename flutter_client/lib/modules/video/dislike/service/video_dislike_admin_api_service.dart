import 'package:get/get.dart';
import '../../../../core/api/api_controller.dart';
import '../../../../core/api/base_api_service.dart';

/// 管理端「不喜爱」统计与批量删除
class VideoDislikeAdminApiService extends BaseApiService {
  static VideoDislikeAdminApiService get instance =>
      Get.isRegistered<VideoDislikeAdminApiService>()
      ? Get.find<VideoDislikeAdminApiService>()
      : VideoDislikeAdminApiService();

  Future<VideoDislikeStatsPage?> getStats({
    int page = 1,
    int pageSize = 20,
    int minCount = 1,
    String q = '',
  }) async {
    final res = await apiPost<Map<String, dynamic>>(
      '/api/video/dislike/stats',
      body: {
        'page': page,
        'page_size': pageSize,
        'min_count': minCount,
        'q': q,
      },
      showLoading: false,
    );
    if (!res.success || res.data == null) return null;
    return VideoDislikeStatsPage.fromJson(res.data!);
  }

  Future<VideoDislikeDeleteResult?> batchDelete({
    required List<int> indexIds,
    bool recycle = false,
    bool deleteScrapeFiles = true,
  }) async {
    final res = await apiPost<Map<String, dynamic>>(
      '/api/video/dislike/batch_delete',
      body: {
        'index_ids': indexIds,
        'recycle': recycle,
        'delete_scrape_files': deleteScrapeFiles,
      },
      showLoading: false,
    );
    if (!res.success || res.data == null) return null;
    return VideoDislikeDeleteResult.fromJson(res.data!);
  }

  /// 管理端一键清空：服务端按当前过滤条件取全部不喜爱条目（不分页）后批量移除
  Future<VideoDislikeDeleteResult?> clearAll({
    int minCount = 1,
    String q = '',
    bool recycle = false,
    bool deleteScrapeFiles = true,
  }) async {
    final res = await apiPost<Map<String, dynamic>>(
      '/api/video/dislike/clear_all',
      body: {
        'min_count': minCount,
        'q': q,
        'recycle': recycle,
        'delete_scrape_files': deleteScrapeFiles,
      },
      showLoading: false,
    );
    if (!res.success || res.data == null) return null;
    return VideoDislikeDeleteResult.fromJson(res.data!);
  }
}

class VideoDislikeStatsItem {
  final int indexId;
  final int dislikeCount;
  final int playCount;
  final String name;
  final String path;
  final String posterPath;
  final String posterUrl;
  final String fullPath;
  final String mediaType;

  const VideoDislikeStatsItem({
    required this.indexId,
    required this.dislikeCount,
    required this.playCount,
    required this.name,
    required this.path,
    required this.posterPath,
    required this.posterUrl,
    required this.fullPath,
    required this.mediaType,
  });

  factory VideoDislikeStatsItem.fromJson(Map<String, dynamic> json) {
    int asInt(dynamic v) {
      if (v is int) return v;
      if (v is num) return v.toInt();
      return int.tryParse(v?.toString() ?? '') ?? 0;
    }

    final posterPath = (json['poster_path'] ?? '').toString();
    return VideoDislikeStatsItem(
      indexId: asInt(json['index_id']),
      dislikeCount: asInt(json['dislike_count']),
      playCount: asInt(json['play_count']),
      name: (json['name'] ?? json['nfo_name'] ?? json['filename'] ?? '')
          .toString(),
      path: (json['path'] ?? '').toString(),
      posterPath: posterPath,
      posterUrl: posterPath.trim().isEmpty
          ? ''
          : ApiController.instance.getTinyUrl(posterPath, size: 240),
      fullPath: (json['full_path'] ?? '').toString(),
      mediaType: (json['media_type'] ?? '').toString(),
    );
  }
}

class VideoDislikeStatsPage {
  final List<VideoDislikeStatsItem> items;
  final int total;
  final int page;
  final int totalPages;
  final int summaryItems;
  final int summaryDislikes;
  final int summaryUsers;

  const VideoDislikeStatsPage({
    required this.items,
    required this.total,
    required this.page,
    required this.totalPages,
    required this.summaryItems,
    required this.summaryDislikes,
    required this.summaryUsers,
  });

  factory VideoDislikeStatsPage.fromJson(Map<String, dynamic> json) {
    int asInt(dynamic v) {
      if (v is int) return v;
      if (v is num) return v.toInt();
      return int.tryParse(v?.toString() ?? '') ?? 0;
    }

    final rawItems = json['items'];
    final items = <VideoDislikeStatsItem>[];
    if (rawItems is List) {
      for (final raw in rawItems) {
        if (raw is Map) {
          items.add(
            VideoDislikeStatsItem.fromJson(raw.cast<String, dynamic>()),
          );
        }
      }
    }
    final pagination = json['pagination'] is Map
        ? (json['pagination'] as Map).cast<String, dynamic>()
        : <String, dynamic>{};
    final summary = json['summary'] is Map
        ? (json['summary'] as Map).cast<String, dynamic>()
        : <String, dynamic>{};

    return VideoDislikeStatsPage(
      items: items,
      total: asInt(pagination['total']),
      page: asInt(pagination['page']),
      totalPages: asInt(pagination['totalPages']),
      summaryItems: asInt(summary['total_items']),
      summaryDislikes: asInt(summary['total_dislikes']),
      summaryUsers: asInt(summary['distinct_users']),
    );
  }
}

class VideoDislikeDeleteResult {
  final int deleted;
  final List<Map<String, dynamic>> skipped;
  final List<Map<String, dynamic>> failed;

  const VideoDislikeDeleteResult({
    required this.deleted,
    required this.skipped,
    required this.failed,
  });

  factory VideoDislikeDeleteResult.fromJson(Map<String, dynamic> json) {
    List<Map<String, dynamic>> listOf(dynamic raw) {
      if (raw is! List) return const [];
      return raw
          .whereType<Map>()
          .map((e) => e.cast<String, dynamic>())
          .toList(growable: false);
    }

    final deleted = json['deleted'];
    return VideoDislikeDeleteResult(
      deleted: deleted is num
          ? deleted.toInt()
          : int.tryParse(deleted?.toString() ?? '') ?? 0,
      skipped: listOf(json['skipped']),
      failed: listOf(json['failed']),
    );
  }
}
