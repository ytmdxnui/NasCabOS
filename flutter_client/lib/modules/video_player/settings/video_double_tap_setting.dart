import 'package:flutter/foundation.dart';
import 'package:get/get.dart';
import 'package:shared_preferences/shared_preferences.dart';

/// 播放器双击画面的行为模式。
///
/// 全局唯一设置，保存在本地 SharedPreferences 中：
/// 影视库（随机刷入口）与多标签短视频 App 共用同一份设置，任一处修改立即同步；
/// 播放器任意视频播放（影视库、照片、文件等）双击时都按该设置执行。
enum VideoDoubleTapAction { favorite, dislike }

class VideoDoubleTapSetting {
  VideoDoubleTapSetting._();

  static final VideoDoubleTapSetting instance = VideoDoubleTapSetting._();

  static const String prefsKey = 'video_player_double_tap_action';

  /// 当前双击行为（默认「喜爱」）
  final Rx<VideoDoubleTapAction> action = VideoDoubleTapAction.favorite.obs;

  bool _loaded = false;
  Future<void>? _loading;

  bool get isFavorite => action.value == VideoDoubleTapAction.favorite;

  /// 只加载一次；并发调用复用同一个 Future。
  Future<void> ensureLoaded() {
    if (_loaded) return Future.value();
    return _loading ??= _load();
  }

  Future<void> _load() async {
    try {
      final prefs = await SharedPreferences.getInstance();
      final saved = prefs.getString(prefsKey);
      action.value = saved == VideoDoubleTapAction.dislike.name
          ? VideoDoubleTapAction.dislike
          : VideoDoubleTapAction.favorite;
    } catch (e) {
      if (kDebugMode) {
        debugPrint('[VideoDoubleTapSetting] load failed: $e');
      }
    } finally {
      _loaded = true;
      _loading = null;
    }
  }

  Future<void> setAction(VideoDoubleTapAction value) async {
    action.value = value;
    try {
      final prefs = await SharedPreferences.getInstance();
      await prefs.setString(prefsKey, value.name);
    } catch (e) {
      if (kDebugMode) {
        debugPrint('[VideoDoubleTapSetting] save failed: $e');
      }
    }
  }
}
