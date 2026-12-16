import 'package:get/get.dart';
import '../../../core/api/base_api_service.dart';
import '../models/short_video_tag.dart';

/// 多标签短视频 App 的标签配置接口（按用户隔离存储）
class ShortVideoTagApiService extends BaseApiService {
  static ShortVideoTagApiService get instance =>
      Get.isRegistered<ShortVideoTagApiService>()
      ? Get.find<ShortVideoTagApiService>()
      : ShortVideoTagApiService();

  Future<ApiResponse<ShortVideoTagConfig>> getConfig() {
    return apiPost<ShortVideoTagConfig>(
      '/api/video/short_video/tags/get',
      showLoading: false,
      showNetworkIssueOnFailure: false,
      dataParser: (json, code) => _parseConfig(json),
    );
  }

  Future<ApiResponse<ShortVideoTagConfig>> saveConfig({
    required List<ShortVideoTag> tags,
    required bool favoriteEnabled,
  }) {
    return apiPost<ShortVideoTagConfig>(
      '/api/video/short_video/tags/save',
      body: {
        'tags': tags.map((e) => e.toJson()).toList(),
        'favorite_enabled': favoriteEnabled,
      },
      showLoading: false,
      showNetworkIssueOnFailure: false,
      dataParser: (json, code) => _parseConfig(json),
    );
  }

  ShortVideoTagConfig _parseConfig(Map<String, dynamic> json) {
    final raw = json['tags'];
    final list = <ShortVideoTag>[];
    if (raw is List) {
      for (final item in raw) {
        if (item is Map) {
          list.add(ShortVideoTag.fromJson(item.cast<String, dynamic>()));
        }
      }
    }
    return ShortVideoTagConfig(
      tags: list,
      favoriteEnabled: json['favorite_enabled'] == true,
    );
  }
}
