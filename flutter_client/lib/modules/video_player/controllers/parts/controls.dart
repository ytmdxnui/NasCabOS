part of '../video_player_controller.dart';

extension PlayerControls on PlayerController {
  /// 播放/暂停
  Future<void> togglePlay() async {
    if (playbackEngine.value == null || !isInitialized.value) {
      resetControlsTimer();
      return;
    }

    if (isPlaying.value) {
      await pausePlayback();
    } else {
      await _ensureMacosAudioOutputActive();
      await playbackEngine.value!.play();
    }
    resetControlsTimer();
  }

  /// 切换播放项前统一递增代次并封锁片尾判定。
  ///
  /// 快速划动时可能连续调用多次；旧内核尚未卸载期间仍会上报上一条的片尾位置，
  /// 若不封锁，会被误判成「播放结束」再补一次 playNext，表现为一次划动跳过多条。
  void _beginVideoSwitch() {
    _switchGeneration++;
    _handlingCompletion = false;
    _isSwitchingVideo = true;
    // 上一条若因原画播不了临时切到 FVP，新视频恢复回原内核（Media3）
    restoreEngineTypeForNewVideo();
    _switchGuardTimer?.cancel();
    _switchGuardTimer = Timer(const Duration(seconds: 8), () {
      if (isClosed) return;
      _isSwitchingVideo = false;
      _switchGuardTimer = null;
    });
  }

  /// 新源真正起播后调用：解除切源封锁并撤销兜底计时器
  void _finishVideoSwitch() {
    _switchGuardTimer?.cancel();
    _switchGuardTimer = null;
    _isSwitchingVideo = false;
    _handlingCompletion = false;
  }

  /// 上一个
  void playPrev() {
    if (currentIndex.value > 0) {
      _beginVideoSwitch();
      currentIndex.value--;
      _notifyFeedIndexChanged();
      _initializePlayer();
    }
  }

  /// 下一个
  void playNext() {
    if (currentIndex.value < playlist.length - 1) {
      _beginVideoSwitch();
      currentIndex.value++;
      _notifyFeedIndexChanged();
      _initializePlayer();
    }
  }

  void playAt(int index) {
    if (index < 0 || index >= playlist.length) return;
    if (currentIndex.value == index) return;
    _beginVideoSwitch();
    currentIndex.value = index;
    _notifyFeedIndexChanged();
    _initializePlayer(keepPosition: false);
  }

  /// 快退
  void rewind({int seconds = 10}) {
    if (playbackEngine.value == null) return;
    final newPos = position.value - Duration(seconds: seconds);
    seekTo(newPos < Duration.zero ? Duration.zero : newPos);
  }

  /// 快进
  void fastForward({int seconds = 30}) {
    if (playbackEngine.value == null) return;
    final newPos = position.value + Duration(seconds: seconds);
    seekTo(newPos > duration.value ? duration.value : newPos);
  }

  /// 跳转
  void seekTo(Duration pos) {
    // 时长未知（原生归一为 0）时不能把目标夹到 0，否则进度手势静默失效
    final total = effectiveDuration;
    final clamped = pos < Duration.zero
        ? Duration.zero
        : (total > Duration.zero && pos > total)
        ? total
        : pos;

    if (currentQuality.value != 'original') {
      // 转码/切片流：优先在当前会话内直接 seek。
      // 原来一律走「重建播放会话」，拖动结束时整段重开，观感上就是「拖了没反应」。
      final engine = playbackEngine.value;
      if (engine != null && isInitialized.value) {
        engine.seekTo(clamped);
        position.value = clamped;
        _verifySeekApplied(clamped);
        resetControlsTimer();
        return;
      }
      // 引擎尚未就绪才退回重建
      _pendingTranscodeSeekSeconds = clamped.inSeconds;
      position.value = clamped;
      _transcodeSeekTimer?.cancel();
      _transcodeSeekTimer = Timer(const Duration(milliseconds: 120), () {
        if (isClosed) return;
        _initializePlayer(keepPosition: true);
        // 重建后位置若未落在目标 ±2s 内，补发一次 seek
        _transcodeSeekTimer = Timer(const Duration(milliseconds: 900), () {
          if (isClosed) return;
          if (_pendingTranscodeSeekSeconds == null) return;
          final drift =
              (position.value.inSeconds - _pendingTranscodeSeekSeconds!.toInt())
                  .abs();
          if (drift > 2) {
            playbackEngine.value?.seekTo(clamped);
          }
        });
      });
      resetControlsTimer();
      return;
    }

    playbackEngine.value?.seekTo(clamped);
    resetControlsTimer();
  }

  /// seek 后校验：位置没跟上就补发一次直达引擎的 seek。
  ///
  /// 这里**只补发一次**，绝不重建会话——重建会重新拉起一条转码流，
  /// 拖动频繁时容易堆积 ffmpeg 进程把服务端拖死（表现为整页卡 loading）。
  void _verifySeekApplied(Duration target) {
    _transcodeSeekVerifyTimer?.cancel();
    _transcodeSeekVerifyTimer = Timer(const Duration(milliseconds: 450), () {
      if (isClosed) return;
      if ((position.value - target).abs() <= const Duration(seconds: 3)) {
        return;
      }
      final engine = playbackEngine.value;
      if (engine == null) return;
      engine.seekTo(target);
      position.value = target;
    });
  }

  /// 设置速度
  void setSpeed(double speed) {
    playbackEngine.value?.setPlaybackSpeed(speed);
    playbackSpeed.value = speed;
  }

  /// 按住 Ctrl 时加速 2x，松开恢复
  void setCtrlSpeedBoost(bool held) {
    if (held) {
      if (!isCtrlSpeedBoost.value) {
        _speedBeforeCtrlBoost = playbackSpeed.value;
        setSpeed(2.0);
        isCtrlSpeedBoost.value = true;
      }
    } else {
      if (isCtrlSpeedBoost.value) {
        setSpeed(_speedBeforeCtrlBoost);
        isCtrlSpeedBoost.value = false;
      }
    }
  }

  /// 设置音量
  void setVolume(double vol) {
    playbackEngine.value?.setVolume(vol);
    volume.value = vol;
  }

  /// 增加音量
  void increaseVolume() {
    double newVol = volume.value + 0.1;
    if (newVol > 1.0) newVol = 1.0;
    setVolume(newVol);
  }

  /// 减少音量
  void decreaseVolume() {
    double newVol = volume.value - 0.1;
    if (newVol < 0.0) newVol = 0.0;
    setVolume(newVol);
  }

  Future<void> setLoopMode(String mode) async {
    final nextMode = mode;
    loopMode.value = nextMode;
    final nextLooping = nextMode == 'single';
    isLooping.value = nextLooping;
    final engine = playbackEngine.value;
    if (engine != null && engine.value.isInitialized) {
      await engine.setLooping(nextLooping);
    }
    await _saveLoopMode(nextMode);
  }

  Future<void> _saveLoopMode(String mode) async {
    try {
      final prefs = await SharedPreferences.getInstance();
      await prefs.setString('video_player_loop_mode', mode);
    } catch (_) {}
  }

  Future<void> loadLoopMode() async {
    try {
      final prefs = await SharedPreferences.getInstance();
      final v = prefs.getString('video_player_loop_mode');
      if (v == null || v.isEmpty) {
        loopMode.value = 'sequence';
        isLooping.value = false;
        return;
      }
      loopMode.value = v;
      isLooping.value = v == 'single';
    } catch (_) {
      loopMode.value = 'sequence';
      isLooping.value = false;
    }
  }

  /// 切换画质
  void changeQuality(String quality) {
    if (currentQuality.value == quality) return;
    final wasTranscode = currentQuality.value != 'original';
    final willBeOriginal = quality == 'original';
    // 须在修改 currentQuality 之前采样；Media3 以 UI 时间轴为准（HLS 引擎位可能与 base 叠加方式不同）。
    final switchPosition =
        playbackEngineType.value == PlaybackEngineType.media3
        ? position.value
        : _absolutePlaybackPosition();
    // Media3 可在 HLS 转码与 rawFile 原画间热换源；FVP 仍需完整重建。
    _disallowEngineHotSwap =
        playbackEngineType.value != PlaybackEngineType.media3 &&
        (currentQuality.value == 'original') != (quality == 'original');
    _deferOriginalTracksUntilPlaying = wasTranscode && willBeOriginal;
    currentQuality.value = quality;
    position.value = switchPosition;
    // keepPosition=true 时 _initializePlayer 不会拉 stream info，需在此补跑 Web 端规则
    //（否则 Safari+HEVC 手动切「原画」会跳过自动转码，仅原生探测后报错；与首次打开行为不一致）
    if (kIsWeb) {
      checkWebIfNeedTranscode();
    } else if (defaultTargetPlatform == TargetPlatform.android) {
      checkAndroidIfNeedTranscode();
      applyAndroidFvpEngineIfNeeded();
    }
    _initializePlayer(keepPosition: true, switchPosition: switchPosition);
  }
}
