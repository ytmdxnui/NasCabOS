part of '../video_player_controller.dart';

extension PlayerTracks on PlayerController {
  /// 切换音轨
  Future<void> setAudioTrack(String trackLabel, {bool force = false}) async {
    if (currentAudioTrack.value == trackLabel && !force) return;
    currentAudioTrack.value = trackLabel;

    // 保存偏好
    savePreference();

    if (!kIsWeb) {
      //非web端处理
      if (currentQuality.value == 'original') {
        final track = _rawAudioTracks.cast<Map<String, dynamic>>().firstWhere(
          (e) => e['label'] == trackLabel,
          orElse: () => <String, dynamic>{},
        );
        if (track.isEmpty || playbackEngine.value == null) return;
        final mapIndex = track['mapIndex'] as int? ??
            _rawAudioTracks.indexWhere((e) => e['label'] == trackLabel);
        if (mapIndex >= 0) {
          await playbackEngine.value!.setAudioTracks([mapIndex]);
        }
      } else {
        // 转码模式：重启播放以应用新的音轨
        await _initializePlayer(keepPosition: true);
      }
    } else {
      //web端处理
      checkWebIfNeedTranscode();
      // 转码模式：重启播放以应用新的音轨
      await _initializePlayer(keepPosition: true);
    }
  }

  /// 解析原画外挂字幕的 native URL（Media3 侧挂字幕需 sourcePath 推断 MIME）。
  Future<({String url, String sourcePath, String label})?>
      resolveExternalSubtitleNativeConfig(
    String trackLabel, {
    bool forMedia3 = true,
  }) async {
    if (isNoSubtitle(trackLabel)) return null;
    final track = _rawSubtitleTracks.firstWhere(
      (e) => e['label'] == trackLabel,
      orElse: () => <String, dynamic>{},
    );
    if (track.isEmpty || track['isExternal'] != true) return null;
    final sourcePath = track['path']?.toString().trim() ?? '';
    if (sourcePath.isEmpty) return null;
    final label = track['label']?.toString().trim().isNotEmpty == true
        ? track['label']!.toString().trim()
        : path.basename(sourcePath);
    final url = ApiController.instance.getRawFileUrl(
      sourcePath,
      withAccessToken: true,
      isRawFile: true,
    );
    final playbackUrl = forMedia3
        ? await resolveP2pProxyUrlForNativeIfNeeded(url)
        : url;
    return (url: playbackUrl, sourcePath: sourcePath, label: label);
  }

  /// 切换字幕
  Future<void> setSubtitleTrack(String trackLabel, {bool force = false}) async {
    if (currentSubtitleTrack.value == trackLabel && !force) return;
    if (kIsWeb || currentQuality.value != 'original') {
      await applySubtitleTrackWhileTranscoding(
        trackLabel: trackLabel,
        prevLabel: currentSubtitleTrack.value,
      );
      return;
    }

    // 非 web 原画：内嵌字幕走原生；文本外挂走 WebSubtitleOverlay
    final prevSubtitleLabel = currentSubtitleTrack.value;
    var currentSubtitleIsExternal = checkSubtitleIsExternal(prevSubtitleLabel);
    var newSubtitleIsExternal = checkSubtitleIsExternal(trackLabel);
    currentSubtitleTrack.value = trackLabel;
    savePreference();

    final engine = playbackEngine.value;
    if (engine == null) return;
    final isMedia3 = engine.type == PlaybackEngineType.media3;

    if (isNoSubtitle(trackLabel)) {
      if (currentSubtitleIsExternal) {
        _webClearSubtitle();
        if (isTextExternalSubtitleLabel(prevSubtitleLabel)) {
          await engine.setSubtitleTracks([]);
          return;
        }
        await _initializePlayer(keepPosition: true);
        return;
      }
      _webClearSubtitle();
      await engine.setSubtitleTracks([]);
    } else if (newSubtitleIsExternal) {
      if (isTextExternalSubtitleLabel(trackLabel)) {
        await engine.setSubtitleTracks([]);
        await loadWebSubtitleIfNeeded(force: true);
        return;
      }
      final cfg = await resolveExternalSubtitleNativeConfig(
        trackLabel,
        forMedia3: isMedia3,
      );
      if (cfg == null) return;
      _webClearSubtitle();
      if (!isMedia3 || !currentSubtitleIsExternal) {
        await engine.setSubtitleTracks([]);
      }
      await engine.setExternalSubtitle(
        cfg.url,
        label: cfg.label,
        sourcePath: cfg.sourcePath,
      );
    } else {
      if (currentSubtitleIsExternal) {
        _webClearSubtitle();
        if (isTextExternalSubtitleLabel(prevSubtitleLabel)) {
          final newSubtitleIndex = getInnerSubtitleIndex(trackLabel);
          if (newSubtitleIndex != -1) {
            await engine.setSubtitleTracks([newSubtitleIndex]);
          }
          return;
        }
        await _initializePlayer(keepPosition: true);
        return;
      }
      final newSubtitleIndex = getInnerSubtitleIndex(trackLabel);
      if (newSubtitleIndex != -1) {
        await engine.setSubtitleTracks([newSubtitleIndex]);
      }
    }
  }

  int getInnerSubtitleIndex(String label) {
    //当前显示的不是外挂字幕 直接设置即可 要先筛选出内置字幕才能拿到正确的索引
    var innerSubtitleList = _rawSubtitleTracks.where(
      (e) => e['isExternal'] == false,
    );
    final newSubtitleIndex = innerSubtitleList.toList().indexWhere(
      (e) => e['label'] == label,
    );
    return newSubtitleIndex;
  }

  /// 检查是否为文本外挂字幕（非位图 .sup/.sub/.idx）。
  bool isTextExternalSubtitleLabel(String label) {
    if (label.isEmpty || isNoSubtitle(label)) return false;
    for (final s in _rawSubtitleTracks) {
      if (s['label'] != label || s['isExternal'] != true) continue;
      final subPath = s['path']?.toString() ?? '';
      final dot = subPath.lastIndexOf('.');
      final ext = dot >= 0 ? subPath.substring(dot).toLowerCase() : '';
      return ext != '.sup' && ext != '.sub' && ext != '.idx';
    }
    return false;
  }

  /// 检查字幕是否是外挂字幕
  bool checkSubtitleIsExternal(String label) {
    for (final s in _rawSubtitleTracks) {
      if (s['label'] == label) {
        if (s['isExternal'] == true) {
          return true;
        }
      }
    }
    return false;
  }

  /// Android 原画：不再按扩展名/编码「预先」切转码。
  ///
  /// 之前 m2ts/mts/ts/vob 一进来就被强制转码，而转码依赖服务端 ffmpeg；
  /// ffmpeg 缺失或该片子原画本就能硬解时，结果是「原画能放、换码反而放不了」。
  /// 现在统一「原画优先」：先直接播原画，只有真的报错才由失败兜底链决定切转码。
  void checkAndroidIfNeedTranscode() {
    // 有意留空：保留方法签名供各调用点使用，避免各处重复判断。
  }

  /// AVI / XviD、10-bit H.264 等 Media3 难直链的片源，自动切 FVP（10-bit HEVC 仍走 Media3）。
  ///
  /// 随机刷（连续消费）不切 FVP：FVP 在部分安卓机上只有声音没有画面，
  /// 随机刷宁可直接转码，也不要把一条「有声无画」的流推给用户。
  bool applyAndroidFvpEngineIfNeeded() {
    if (onLoadMore != null) return false;
    if (kIsWeb || defaultTargetPlatform != TargetPlatform.android) return false;
    if (playbackEngineType.value != PlaybackEngineType.media3) return false;
    if (currentQuality.value != 'original') return false;
    if (!androidMedia3SourceNeedsFvpEngine(
      videoTracks: _rawVideoTracks,
      sourcePath: currentSourcePathForInfo(),
    )) {
      return false;
    }
    return applyPlaybackEngineForCurrentSource(PlaybackEngineType.fvp);
  }

  /// Web 端：不再按容器/编码元数据「预先」切转码。
  ///
  /// 之前 AC3/DTS 音轨、m2ts 容器、Safari HEVC 一进来就被强制转码，
  /// 但这些片子很多原画就能直接播；一旦服务端 ffmpeg 不可用或该编码转码失败，
  /// 结果就是「原画能放、自动换码反而放不了」。
  /// 现在统一「原画优先」：先播原画，只有真的报错才由失败兜底链决定切转码。
  void checkWebIfNeedTranscode() {
    // 有意留空：保留方法签名供各调用点使用。Web 端字幕由独立组件渲染，
    // 也不再因为字幕触发自动转码。
  }

  /// 是否是无字幕
  bool isNoSubtitle(String trackLabel) {
    return trackLabel == 'player_no_subtitle'.tr;
  }

  /// 当前字幕是否是无字幕
  bool get currentIsNoSubtitle => isNoSubtitle(currentSubtitleTrack.value);
}
