import '../../../../utils/device_utils.dart';

/// 随机刷横竖屏推送的共用约定。
///
/// 仅用于「随便刷」：横屏模式只推宽 > 高的视频，竖屏模式只推高 > 宽的视频。
/// 普通影视播放不读取这里，逻辑完全不变。
class RandomFeedOrientation {
  RandomFeedOrientation._();

  /// 移动端进入播放器默认是竖屏，桌面/网页端默认是横屏（铺满播放器区域）。
  /// 与两个播放器各自 isLandscape 的初始值保持一致。
  static bool get defaultLandscape => !DeviceUtils.isMobile;

  static String param(bool landscape) => landscape ? 'landscape' : 'portrait';
}
