import 'package:get/get.dart';
import '../../../../core/api/base_api_service.dart';

/// 「不喜爱」标记接口（与「喜爱」互斥，由服务端保证）
class VideoDislikeApiService extends BaseApiService {
  static VideoDislikeApiService get instance =>
      Get.isRegistered<VideoDislikeApiService>()
      ? Get.find<VideoDislikeApiService>()
      : VideoDislikeApiService();

  Future<bool> addDislike(int indexId) async {
    final res = await apiPost<Map<String, dynamic>>(
      '/api/video/dislike/add',
      body: {'index_id': indexId},
      showLoading: false,
      showNetworkIssueOnFailure: false,
    );
    return res.success;
  }

  Future<bool> removeDislike(int indexId) async {
    final res = await apiPost<Map<String, dynamic>>(
      '/api/video/dislike/remove',
      body: {'index_id': indexId},
      showLoading: false,
      showNetworkIssueOnFailure: false,
    );
    return res.success;
  }

  /// 把某个目录下所有视频标记为不喜爱，返回标记条数（失败返回 null）。
  ///
  /// 以 [indexId] 为准：服务端据此反查该行在库里记录的目录原值再整目录拉黑，
  /// 避免把播放器的完整文件路径当目录导致匹配不到（拉黑 0 条）。
  Future<int?> blockDirectory({required int indexId, String? dir}) async {
    final body = <String, dynamic>{'index_id': indexId};
    if (dir != null && dir.trim().isNotEmpty) body['dir'] = dir.trim();
    final res = await apiPost<Map<String, dynamic>>(
      '/api/video/dislike/block_directory',
      body: body,
      showLoading: false,
      showNetworkIssueOnFailure: false,
    );
    if (!res.success || res.data == null) return null;
    final marked = res.data!['marked'];
    if (marked is num) return marked.toInt();
    return int.tryParse(marked?.toString() ?? '') ?? 0;
  }
}
