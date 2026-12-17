part of '../video_player_controller.dart';

extension PlayerListener on PlayerController {
  /// 视频监听
  void _videoListener() {
    final engine = playbackEngine.value;
    if (engine == null) return;
    if (isClosed) return;
    if (_isClosingPlayer) return;

    final pv = engine.value;
    // 错误可能早于「初始化完成」上报（典型如转码 HLS 清单加载失败、
    // 服务端 ffmpeg 缺失）。必须先判错误，否则会被 isInitialized 门槛挡掉，
    // 表现就是一直转圈、既不切转码也不跳过。
    if (pv.hasError) {
      if (_isSwitchingVideo) return; // 切源过渡期旧内核的错误已过期
      unawaited(_handlePlaybackFailure(pv.errorDescription ?? 'unknown'));
      return;
    }

    if (!pv.isInitialized) return;
    // 切源过渡期旧内核仍会上报上一条的片尾位置，此时任何「播放结束」判定都是过期的，
    // 直接忽略，避免一次划动被重复推进多条。
    if (_isSwitchingVideo) return;

    isPlaying.value = pv.isPlaying;

    if (currentQuality.value == 'original') {
      var pos = pv.position;
      if (pos.isNegative) pos = Duration.zero;
      position.value = pos;
      // 引擎已经出帧（在播 / 有进度）但初始化标记没置位时兜底置位，
      // 否则 loading 遮罩会一直盖在画面上，表现就是「有声音、没画面、一直转圈」
      if (!isInitialized.value && (pv.isPlaying || pos > Duration.zero)) {
        isInitialized.value = true;
      }
      if (_sourceDurationSeconds != null && _sourceDurationSeconds! > 0) {
        duration.value = Duration(seconds: _sourceDurationSeconds!);
      } else {
        duration.value = pv.duration;
      }
    } else {
      final pendingSeekSeconds = _pendingTranscodeSeekSeconds;
      if (pendingSeekSeconds != null) {
        position.value = Duration(seconds: pendingSeekSeconds);
        if (_sourceDurationSeconds != null && _sourceDurationSeconds! > 0) {
          duration.value = Duration(seconds: _sourceDurationSeconds!);
        }
        return;
      }
      // 转码重载期间保持 UI 进度，避免进度条圆点闪回起点。
      if (!isInitialized.value) {
        return;
      }
      var pos = pv.position;
      if (pos.isNegative) pos = Duration.zero;
      position.value = _transcodeTimelinePosition(pos);
      if (_sourceDurationSeconds != null && _sourceDurationSeconds! > 0) {
        duration.value = Duration(seconds: _sourceDurationSeconds!);
      }
    }

    // 真正播起来了就清零「无法播放被跳过」的计数（随机刷兜底用）
    if (_feedSkipCount > 0 && position.value.inSeconds >= 2) {
      _feedSkipCount = 0;
    }

    // Media3 静默黑屏检测：有视频轨、在播、有进度，但迟迟不出首帧 → 自动切 FVP。
    _checkSilentBlackScreen(pv);

    _maybeAdvanceOnCompleted();

    if (pv.buffered.isNotEmpty) {
      final end = pv.buffered.last.end;
      if (currentQuality.value == 'original') {
        buffered.value = end;
      } else {
        buffered.value = _transcodeTimelinePosition(end);
      }
    }

    _webUpdateActiveCue();

    // 播放次数上报：一开始播放就计一次，同一会话每条视频最多报一次
    _samplePlayReport(isPlaying: pv.isPlaying);

    final dur = duration.value;
    final pos2 = position.value;
    if (dur > Duration.zero &&
        pos2 >= dur - const Duration(seconds: 1) &&
        !pv.isPlaying) {
      if (_singleLoopCooldown) return;
      // 进度触发的片尾推进已在处理中：这里不能再补一次，否则一次片尾连跳两条。
      if (_handlingCompletion) return;
      _handlePlaybackComplete();
    }
  }

  void _handlePlaybackComplete() {
    if (isClosed) return;
    if (_isClosingPlayer) return;
    if (_isSwitchingVideo) return;
    final mode = loopMode.value;
    if (mode == 'single') {
      _singleLoopCooldownTimer?.cancel();
      _singleLoopCooldown = true;
      _singleLoopCooldownTimer = Timer(const Duration(milliseconds: 1500), () {
        _singleLoopCooldown = false;
        _singleLoopCooldownTimer = null;
      });
      seekTo(Duration.zero);
      unawaited(() async {
        await _ensureMacosAudioOutputActive();
        await playbackEngine.value?.play();
      }());
      return;
    }

    if (mode == 'shuffle') {
      if (playlist.length <= 1) return;
      final next = _pickShuffleIndex();
      playAt(next);
      return;
    }

    if (mode == 'all') {
      if (playlist.isEmpty) return;
      if (currentIndex.value >= playlist.length - 1) {
        playAt(0);
        return;
      }
      playNext();
      return;
    }

    playNext();
  }

  int _pickShuffleIndex() {
    final len = playlist.length;
    if (len <= 1) return currentIndex.value;
    final r = Random();
    var next = r.nextInt(len);
    if (next == currentIndex.value) {
      next = (next + 1) % len;
    }
    return next;
  }

  /// 播到片尾自动切下一条：随机刷续拉、多集连播都靠它，避免停在片尾不动。
  /// 单条播放（列表只有 1 条且没有续拉）不处理，交给正常结束态。
  ///
  /// 快速划动时，旧内核在卸载前仍会持续上报「进度≈片尾」。这里用两层保护
  /// 防止一次片尾被推进多条：
  /// 1. [_isSwitchingVideo] 在切源开始时即置位，过渡期的监听全部忽略；
  /// 2. 延时推进携带发起时的代次，期间一旦发生任何切换（划动/点下一条/
  ///    打开新列表），代次变化即放弃本次推进。
  void _maybeAdvanceOnCompleted() {
    if (_handlingCompletion) return;
    if (_isSwitchingVideo) return;
    if (loopMode.value == 'single') return; // 单曲循环交给 _handlePlaybackComplete 重播
    if (playlist.length <= 1 && onLoadMore == null) return;
    final total = duration.value;
    if (total <= const Duration(seconds: 1)) return;
    if (position.value < total - const Duration(milliseconds: 800)) return;

    _handlingCompletion = true;
    final generation = _switchGeneration;
    unawaited(() async {
      try {
        await Future<void>.delayed(const Duration(milliseconds: 300));
        if (isClosed) return;
        if (generation != _switchGeneration) return;
        if (_isSwitchingVideo) return;
        await playNextWithFeedAppend();
      } finally {
        // 只清理自己这一轮设置的标记，避免误清新一轮切换产生的标记
        if (generation == _switchGeneration) {
          _handlingCompletion = false;
        }
      }
    }());
  }

  /// 随机刷里遇到无法解码的片子：直接跳下一条，不弹转码/重试对话框；
  /// 连续跳过过多（整批都解不了）才用一次轻提示兜底，避免无限重试。
  Future<void> _skipUnplayableInFeed() async {
    _autoSwitchedToFvp = false;
    _reloadRetryCount = 0;
    _isPlaybackErrorDialogOpen = false;
    _resetPlayReportState();

    // 连续放不出来的条数上限：达到上限就停下提示，不再无限往后跳，
    // 否则链接整体失效时会一路狂跳把列表刷空、画面一直黑屏。
    const maxSkips = 5;
    if (_feedSkipCount >= maxSkips) {
      _feedSkipCount = 0;
      isInitialized.value = false;
      ToastUtil.show('player_playback_error'.tr);
      return;
    }
    _feedSkipCount++;
    isInitialized.value = false;
    await playNextWithFeedAppend();
  }

  /// 统一的失败重建：进入恢复态 → 短暂延时 → 重新初始化。
  /// [resetRetry]=true 时重置普通列表重试计数。
  Future<void> _recoverByReinitialize({bool resetRetry = false}) async {
    _isRecoveringFromError = true;
    isInitialized.value = false;
    if (resetRetry) _reloadRetryCount = 0;
    await Future<void>.delayed(const Duration(milliseconds: 300));
    if (isClosed) return;
    _isRecoveringFromError = false;
    await _initializePlayer(keepPosition: true);
  }

  /// Media3 静默黑屏检测。
  ///
  /// 有些片子视频轨解不出来但音频正常，ExoPlayer 不会触发 onPlayerError，
  /// 表现为「有声音、进度在走、画面全黑」。这类不会进入 _handlePlaybackFailure，
  /// 只能靠「有视频轨 + 已起播 + 长时间没渲染首帧」来判定。
  /// 命中后复用同一条恢复链：原画 → 临时切 FVP → （仍不行）跳过。
  void _checkSilentBlackScreen(PlaybackValue pv) {
    if (isClosed || _isClosingPlayer) return;
    // 只针对 Android Media3 原画：FVP 引擎的 value 兜底为「已出帧」，不会命中。
    if (kIsWeb ||
        defaultTargetPlatform != TargetPlatform.android ||
        playbackEngineType.value != PlaybackEngineType.media3 ||
        currentQuality.value != 'original') {
      _blackScreenSince = null;
      return;
    }
    // 已经切过 FVP / 已发起本次恢复：交给 _handlePlaybackFailure 的后续链处理，
    // 不要重复触发，否则会反复重建播放器。
    if (_autoSwitchedToFvp || _blackScreenRecoveryStarted) return;
    // 切源过渡期不算。
    if (_isSwitchingVideo || !isInitialized.value) return;

    final hasVideo = pv.hasVideoTrack || pv.videoWidth > 0;
    final reallyPlaying = pv.isPlaying && position.value > Duration.zero;

    if (!hasVideo || pv.renderedFirstFrame || !reallyPlaying) {
      // 条件不满足（出帧了 / 纯音频 / 还没真正起播）：重置计时。
      _blackScreenSince = null;
      return;
    }

    final now = DateTime.now();
    _blackScreenSince ??= now;
    if (now.difference(_blackScreenSince!).inMilliseconds < 2500) return;

    // 持续 2.5s 有进度但没首帧：判定黑屏，走统一的失败恢复链。
    _blackScreenSince = null;
    _blackScreenRecoveryStarted = true;
    unawaited(_handlePlaybackFailure('silent_black_screen'));
  }

  /// 统一的播放失败兜底：原画 → 临时切 FVP → 跳过。
  ///
  /// 转码不再作为兜底：实测很多片子原画能播、FVP 也能播，转码反而依赖 ffmpeg
  /// 且常常播不出来。所以只在「原画 + Media3」这一种组合下临时切一次 FVP，
  /// 切了还播不了就跳过；新视频由 _beginVideoSwitch 恢复回 Media3。
  Future<void> _handlePlaybackFailure(Object _) async {
    if (isClosed) return;
    if (_isClosingPlayer) return;
    if (_isRecoveringFromError) return;

    final isFeedMode = onLoadMore != null;
    final isOriginal = currentQuality.value == 'original';
    final isAndroidMedia3Original =
        !kIsWeb &&
        defaultTargetPlatform == TargetPlatform.android &&
        playbackEngineType.value == PlaybackEngineType.media3 &&
        isOriginal;

    // 原画播不了：临时切 FVP 内核重试一次（覆盖解封装/硬解问题）
    if (isAndroidMedia3Original && !_autoSwitchedToFvp) {
      _autoSwitchedToFvp = true;
      if (applyPlaybackEngineForCurrentSource(PlaybackEngineType.fvp)) {
        await _recoverByReinitialize(resetRetry: true);
        return;
      }
    }

    // FVP 也播不了（或当前已非原画）→ 走跳过/询问，不再尝试转码
    if (isFeedMode) {
      await _skipUnplayableInFeed();
      return;
    }

    // 普通列表：短暂重试一次；仍失败则询问（不再提供「测试转码」选项）
    if (_reloadRetryCount < maxReloadRetries) {
      _reloadRetryCount++;
      await _recoverByReinitialize();
      return;
    }

    if (_isPlaybackErrorDialogOpen) return;
    _isPlaybackErrorDialogOpen = true;
    final ok = await DialogUtil.showConfirmDialog(
      title: 'player_playback_error'.tr,
      content: 'player_if_retry'.tr,
      cancelText: 'cancel'.tr,
      confirmText: 'retry'.tr,
    );
    _isPlaybackErrorDialogOpen = false;
    if (ok == true) {
      _reloadRetryCount = 0;
      await _recoverByReinitialize();
    }
  }
}
