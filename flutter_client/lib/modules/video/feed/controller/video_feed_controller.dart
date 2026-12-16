import 'package:get/get.dart';
import 'random_feed_orientation.dart';
import '../service/video_feed_api_service.dart';

/// 随机刷控制器：维护本会话已推送集合，按需追加下一页
class VideoFeedController extends GetxController {
  static const int pageSize = 20;

  /// 本会话已推送的 indexId（服务端据此去重）
  final Set<int> _excludeIds = <int>{};

  /// 服务端是否还有更多
  final RxBool hasMore = true.obs;

  /// 是否正在请求
  final RxBool loading = false.obs;

  /// 首页入口是否可用（没有可推送视频时隐藏/置灰）
  final RxBool available = true.obs;

  bool _initialized = false;

  /// 当前随机刷方向：横屏只推横屏分辨率，竖屏只推竖屏分辨率。
  /// 只在两个「随便刷」入口里使用，不影响普通影视播放。
  bool _landscape = RandomFeedOrientation.defaultLandscape;

  /// 拉取首批（入口卡片点开时调用）
  Future<List<Map<String, dynamic>>> loadFirstPage() async {
    _excludeIds.clear();
    hasMore.value = true;
    _initialized = true;
    return _fetch();
  }

  /// 播放器末尾继续追加；返回追加的播放项
  Future<List<Map<String, dynamic>>> loadMore() async {
    if (!hasMore.value) return const [];
    return _fetch();
  }

  Future<List<Map<String, dynamic>>> _fetch() async {
    if (loading.value) return const [];
    loading.value = true;
    try {
      // 最多两轮：第一轮有排除集，空页时清空排除集再取一次，
      // 保证「理论上还有视频」时不会出现刷不动的情况
      for (var attempt = 0; attempt < 2; attempt++) {
        final page = await VideoFeedApiService.instance.getFeed(
          limit: pageSize,
          excludeIds: _excludeIds.toList(growable: false),
          orientation: RandomFeedOrientation.param(_landscape),
        );
        if (page.resetExcludes) {
          _excludeIds.clear();
        }
        if (page.failed) {
          // 网络/服务异常：本轮给空，但不锁死，下次滑动还会再试
          return const [];
        }
        final items = <Map<String, dynamic>>[];
        for (final item in page.items) {
          final indexId = (item['indexId'] as int?) ?? 0;
          if (indexId > 0) {
            if (_excludeIds.contains(indexId)) continue;
            _excludeIds.add(indexId);
          }
          items.add(item);
        }
        if (items.isNotEmpty) {
          available.value = true;
          hasMore.value = true;
          return items;
        }
        _excludeIds.clear();
      }
      return const [];
    } catch (_) {
      return const [];
    } finally {
      loading.value = false;
    }
  }

  /// 入口卡片点击：每次开刷都回到设备默认方向并拉首屏，
  /// 避免上一次会话的横竖屏状态泄漏到新会话。
  Future<List<Map<String, dynamic>>> preparePlaylist() async {
    _landscape = RandomFeedOrientation.defaultLandscape;
    final items = _initialized ? await _fetch() : await loadFirstPage();
    return items;
  }

  /// 播放器横竖切换：更新方向并重置会话，重新拉一批匹配分辨率的视频，
  /// 由播放器从第一条重新播放。返回 null 表示同方向或没有匹配视频。
  Future<List<Map<String, dynamic>>?> resetForOrientation(
    bool landscape,
  ) async {
    if (_landscape == landscape) return null;
    _landscape = landscape;
    _excludeIds.clear();
    hasMore.value = true;
    final items = await _fetch();
    return items.isEmpty ? null : items;
  }
}
