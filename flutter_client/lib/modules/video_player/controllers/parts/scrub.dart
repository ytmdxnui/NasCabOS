part of '../video_player_controller.dart';

/// 手势相关的进度/缩放状态：横向拖动预览、纵向切片、双指缩放
extension PlayerScrub on PlayerController {
  /// 有效时长：优先使用源信息里的时长（原生把未知时长归一为 0）
  Duration get effectiveDuration {
    final d = duration.value;
    if (d > Duration.zero) return d;
    final src = _sourceDurationSeconds;
    if (src != null && src > 0) return Duration(seconds: src);
    return Duration.zero;
  }

  /// 是否用固定速率映射（时长未知时：100vp = 10s）
  bool get scrubFixedRateUsed => scrubFixedRate;

  /// 开始拖动调进度；时长未知时退化为固定速率映射，而不是静默失效
  /// 开始拖动调进度。
  ///
  /// 注意：这里**不能**重置 [scrubHorizontalLocked]。手势层是先置位再调用本方法，
  /// 早期版本在这里把它清成 false，导致 updateScrub 每帧都被跳过、松手时 apply=false，
  /// 表现就是「拖动只出浮层、根本不跳」。
  bool beginScrub() {
    if (isLocked.value) return false;
    // 不再要求 isInitialized：时长/首帧未知时也应该能拖动并出预览浮窗，
    // 之前的硬门槛会让手机端拖着只弹「时间未知」，完全看不到浮层。
    scrubOrigin = position.value;
    scrubAccumDxPx = 0;
    scrubFixedRate = effectiveDuration <= Duration.zero;
    scrubPreview.value = scrubOrigin;
    return true;
  }

  /// 拖动中更新预览。
  ///
  /// 时长已知时按**片长比例**映射：
  /// - 短片（< 5 分钟）：整屏宽 ≈ 片长的 25%，一次常规横滑
  ///   （约 40% 屏宽）≈ 10% 进度；
  /// - 长片（≥ 5 分钟）：整屏宽 ≈ 片长的 10%，一次常规横滑 ≈ 4% 进度。
  ///
  /// 单次拖动最低 2 秒，短片不会因为比例太小而「拖了不动」。
  /// 时长未知时保留原来的固定速率（整屏宽 = 3 分钟），不静默失效。
  void updateScrub({required double deltaWidth, required double screenWidth}) {
    if (!isScrubbing) return;
    final width = screenWidth > 1 ? screenWidth : 1;
    final fraction = deltaWidth / width;
    final totalMs = effectiveDuration.inMilliseconds;
    int deltaMs;
    // scrubFixedRate 在 beginScrub 时锁定：拖动过程中才拿到时长也不中途换映射，
    // 避免同一次拖动里预览位置突然跳变。
    if (totalMs > 0 && !scrubFixedRate) {
      const shortVideoThresholdMs = 5 * 60 * 1000;
      // 5 分钟以下：整屏宽 ≈ 25% 片长，40% 屏宽 ≈ 10% 进度
      const shortFullWidthProgressRatio = 0.25;
      // 5 分钟以上：整屏宽 ≈ 10% 片长，40% 屏宽 ≈ 4% 进度
      const longFullWidthProgressRatio = 0.10;
      final progressRatio = totalMs < shortVideoThresholdMs
          ? shortFullWidthProgressRatio
          : longFullWidthProgressRatio;
      var proportionalMs = (fraction * progressRatio * totalMs).round();
      // 单次拖动最低 2 秒：短片按比例换算可能不足 2 秒，避免手感上「没动」
      const minScrubStepMs = 2 * 1000;
      if (proportionalMs != 0 && proportionalMs.abs() < minScrubStepMs) {
        proportionalMs = proportionalMs.isNegative
            ? -minScrubStepMs
            : minScrubStepMs;
      }
      deltaMs = proportionalMs;
    } else {
      const fullWidthDeltaMs = 3 * 60 * 1000; // 时长未知：整屏 = 3 分钟
      deltaMs = (fraction * fullWidthDeltaMs).round();
    }
    var targetMs = scrubOrigin.inMilliseconds + deltaMs;
    if (targetMs < 0) targetMs = 0;
    if (totalMs > 0 && targetMs > totalMs) targetMs = totalMs;
    scrubPreview.value = Duration(milliseconds: targetMs);
  }

  /// 结束拖动；[apply] 为 true 时真正 seek
  void endScrub({required bool apply}) {
    if (!isScrubbing) {
      _resetScrubState();
      return;
    }
    final target = scrubPreview.value;
    _resetScrubState();
    if (apply && target != null && target != scrubOrigin) {
      final quality = currentQuality.value;
      seekTo(target);
      // 原画分支 seekTo 不校验；这里补一次，防止内核静默吞掉 seek
      if (quality == 'original') _verifySeekApplied(target);
      HapticFeedback.selectionClick();
    }
  }

  void _resetScrubState() {
    scrubPreview.value = null;
    scrubHorizontalLocked = false;
    scrubVerticalLocked = false;
    scrubAccumDxPx = 0;
    scrubAccumDy = 0;
    scrubStartGlobalPosition = null;
    scrubFixedRate = false;
  }

  /// 纵向切片：上滑 = 下一部，下滑 = 上一部
  Future<void> handleVerticalSwipe({required bool toNext}) async {
    if (isLocked.value) return;
    _resetScrubState();
    HapticFeedback.lightImpact();
    if (toNext) {
      await playNextWithFeedAppend();
    } else {
      playPrevWithBoundaryTip();
    }
  }

  /// 下一部：列表末尾时尝试向服务端追加更多（随机刷），没有更多则提示
  Future<void> playNextWithFeedAppend() async {
    if (currentIndex.value < playlist.length - 1) {
      playNext();
      unawaited(_prefetchFeedPrefixes());
      return;
    }
    if (onLoadMore != null) {
      final isLast = currentIndex.value >= playlist.length - 1;
      if (isLast) {
        final added = await _appendMoreFromFeed();
        if (added > 0) {
          playNext();
          return;
        }
      }
    }
    ToastUtil.show('video_feed_end'.tr);
  }

  /// 上一部：列表首位时提示
  void playPrevWithBoundaryTip() {
    if (currentIndex.value > 0) {
      playPrev();
      return;
    }
    ToastUtil.show('video_feed_first'.tr);
  }
}
