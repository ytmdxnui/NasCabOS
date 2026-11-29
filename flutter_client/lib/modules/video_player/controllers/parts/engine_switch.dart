part of '../video_player_controller.dart';

extension PlayerEngineSwitch on PlayerController {
  static const _prefKey = 'video_player_playback_engine';

  /// Android 是否允许使用 Media3 内核。
  bool get canUseMedia3Engine =>
      !kIsWeb && defaultTargetPlatform == TargetPlatform.android;

  Future<void> loadPlaybackEnginePreference() async {
    if (!canUseMedia3Engine) {
      playbackEngineType.value = PlaybackEngineType.fvp;
      return;
    }
    try {
      final prefs = await SharedPreferences.getInstance();
      final saved = prefs.getString(_prefKey);
      playbackEngineType.value = saved == null
          ? defaultPlaybackEngineType()
          : PlaybackEngineTypeX.fromPreference(saved);
    } catch (_) {
      playbackEngineType.value = defaultPlaybackEngineType();
    }
  }

  Future<void> switchPlaybackEngine(PlaybackEngineType type) async {
    if (!canUseMedia3Engine && type == PlaybackEngineType.media3) {
      return;
    }
    if (playbackEngineType.value == type) return;
    playbackEngineType.value = type;
    try {
      final prefs = await SharedPreferences.getInstance();
      await prefs.setString(_prefKey, type.preferenceKey);
    } catch (_) {}
    await _initializePlayer(keepPosition: true);
  }

  /// 按当前片源临时切换内核（不写 SharedPreferences，不影响用户默认设置）。
  bool applyPlaybackEngineForCurrentSource(PlaybackEngineType type) {
    if (!canUseMedia3Engine && type == PlaybackEngineType.media3) {
      return false;
    }
    if (playbackEngineType.value == type) return false;
    // 切到 FVP 时记下原内核（通常 Media3），供切下一条视频时恢复
    if (type == PlaybackEngineType.fvp &&
        _engineTypeBeforeFvp == null) {
      _engineTypeBeforeFvp = playbackEngineType.value;
    }
    playbackEngineType.value = type;
    return true;
  }

  /// 切到下一条视频：把临时切到 FVP 的内核恢复回原内核（通常 Media3）。
  ///
  /// 这样「原画播不了 → 临时用 FVP」只作用于当前这条视频，
  /// 下一条仍从用户默认内核（Media3）开始尝试，避免 FVP 在部分机型
  /// 「只有声音没有画面」的问题被带到后续所有视频。
  void restoreEngineTypeForNewVideo() {
    final previous = _engineTypeBeforeFvp;
    if (previous == null) return;
    _engineTypeBeforeFvp = null;
    if (playbackEngineType.value != previous) {
      playbackEngineType.value = previous;
    }
    _autoSwitchedToFvp = false;
  }

  /// [PlaybackVideoSurface] 在 Media3 PlatformView 就绪后调用。
  Future<void> onMedia3SurfaceReady(int viewId) async {
    if (_media3WaitInitGeneration == null ||
        _media3WaitInitGeneration != _initGeneration) {
      return;
    }
    final engine = playbackEngine.value;
    if (engine == null || engine.type != PlaybackEngineType.media3) return;
    final c = _media3SurfaceReady;
    if (c != null && !c.isCompleted) {
      c.complete();
    }
    // 平台视图就绪后把当前画面适配模式补发到原生（换片/重试会重建视图）。
    final viewport = lastFitViewport;
    if (viewport != null && viewport.width > 0 && viewport.height > 0) {
      engine.applyVideoFit(effectiveVideoFitMode(viewport: viewport));
    }
  }
}
