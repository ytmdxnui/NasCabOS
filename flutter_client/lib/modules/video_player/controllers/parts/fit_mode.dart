part of '../video_player_controller.dart';

/// 画面适配模式（右下角按钮循环切换）：
/// - normal  正常：等比缩放留黑边（contain）
/// - stretch 拉伸：保持视频比例，放大到铺满播放视口，超出部分裁掉（cover）。
///   竖屏播放状态下对竖屏视频生效，横屏状态下对横屏视频生效。
/// - fill    平铺：不保持比例，直接铺满播放视口（fill）。方向匹配规则同上。
///
/// 渲染路径：
/// - Media3（平台视图）→ 下发原生 PlayerView.resizeMode（FIT/ZOOM/FILL）。
/// - FVP 原生 Texture / Web video 元素 → 由 [PlaybackVideoSurface] 按模式布局；
///   Web 端通过 video 元素 object-fit（contain/cover/fill）实现。
extension PlayerFitMode on PlayerController {
  static const List<String> kVideoFitModes = <String>[
    'normal',
    'stretch',
    'fill',
  ];

  /// 点击右下角按钮：normal → stretch → fill → normal
  void cycleVideoFitMode({required Size viewport}) {
    final idx = kVideoFitModes.indexOf(videoFitMode.value);
    final next = kVideoFitModes[(idx + 1) % kVideoFitModes.length];
    setVideoFitMode(next, viewport: viewport);
  }

  void setVideoFitMode(String mode, {Size? viewport}) {
    if (!kVideoFitModes.contains(mode)) return;
    if (viewport != null) lastFitViewport = viewport;
    videoFitMode.value = mode;
    _pushVideoFitToEngine();
    ToastUtil.show(_fitModeLabel(mode));
  }

  String _fitModeLabel(String mode) {
    switch (mode) {
      case 'stretch':
        return 'player_fit_stretch'.tr;
      case 'fill':
        return 'player_fit_fill'.tr;
      default:
        return 'player_fit_normal'.tr;
    }
  }

  /// 视频方向是否与播放视口方向一致（拉伸/平铺只对同向视频生效，不同向保持正常）。
  bool videoOrientationMatchesViewport(double aspectRatio, Size viewport) {
    if (aspectRatio <= 0 || !aspectRatio.isFinite) return false;
    final videoPortrait = aspectRatio < 1.0;
    final viewportPortrait = viewport.height >= viewport.width;
    return videoPortrait == viewportPortrait;
  }

  /// 当前视频宽高比：优先用流信息里的宽高（Media3 引擎的 value.aspectRatio
  /// 是 16/9 默认值不可信），没有流信息（URL 源）时退回引擎值。
  double? currentVideoAspectRatio() {
    for (final v in _rawVideoTracks) {
      final w = (v['width'] as num?)?.toDouble();
      final h = (v['height'] as num?)?.toDouble();
      if (w != null && h != null && w > 0 && h > 0) return w / h;
    }
    final engine = playbackEngine.value;
    if (engine != null && engine.value.isInitialized) {
      final ar = engine.value.aspectRatio;
      if (ar > 0 && ar.isFinite) return ar;
    }
    return null;
  }

  /// 实际生效的适配模式：不同向时拉伸/平铺回退为 normal；方向未知时按所选模式生效。
  String effectiveVideoFitMode({required Size viewport}) {
    final mode = videoFitMode.value;
    if (mode == 'normal') return 'normal';
    final ar = currentVideoAspectRatio();
    if (ar == null) return mode;
    if (!videoOrientationMatchesViewport(ar, viewport)) return 'normal';
    return mode;
  }

  /// Media3：把生效模式下发到原生 PlayerView.resizeMode。
  /// FVP/Web 走布局实现，不需要下发。
  void pushVideoFitToEngine() {
    _pushVideoFitToEngine();
  }

  void _pushVideoFitToEngine() {
    final engine = playbackEngine.value;
    if (engine == null) return;
    if (engine.type != PlaybackEngineType.media3) return;
    final viewport = lastFitViewport;
    if (viewport == null || viewport.width <= 0 || viewport.height <= 0) {
      return;
    }
    engine.applyVideoFit(effectiveVideoFitMode(viewport: viewport));
  }
}
