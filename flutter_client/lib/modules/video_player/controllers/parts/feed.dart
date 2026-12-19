part of '../video_player_controller.dart';

/// 短视频式随机刷：列表末尾自动追加、播放次数上报
extension PlayerFeed on PlayerController {
  /// 当前是否可以在上下滑切条时热换源（复用同一个 Media3 PlatformView/ExoPlayer）。
  bool get canHotSwapFeedSwitch =>
      onLoadMore != null && _canMedia3HotSwap(false);

  /// 当前播放项对应的影音索引 id（非影音库来源时为 0）
  int get currentIndexId {
    if (playlist.isEmpty) return 0;
    final idx = currentIndex.value;
    if (idx < 0 || idx >= playlist.length) return 0;
    final raw = playlist[idx]['indexId'];
    if (raw == null) return 0;
    final parsed = int.tryParse(raw.toString());
    return parsed != null && parsed > 0 ? parsed : 0;
  }

  /// 切换播放项后重置本条的播放上报状态（每会话每视频最多上报一次）
  void _resetPlayReportState() {
    _playReportWatched = Duration.zero;
    _playReportLastTickAt = null;
  }

  /// 播放态采样：只累加真正处于播放中的时长，暂停 / 缓冲时清空基准点。
  void _samplePlayReport({required bool isPlaying}) {
    if (!isPlaying) {
      _playReportLastTickAt = null;
      return;
    }
    final now = DateTime.now();
    final last = _playReportLastTickAt;
    _playReportLastTickAt = now;
    if (last != null) {
      var delta = now.difference(last);
      // 单次采样上限 1 秒：切后台 / 卡顿后的跳变不计入观看时长
      if (delta > const Duration(seconds: 1)) {
        delta = const Duration(seconds: 1);
      }
      if (delta > Duration.zero) _playReportWatched += delta;
    }
    _maybeReportPlayed();
  }

  /// 上报播放次数：只要真正开始播放就算一次，不再要求累计时长；
  /// 同一会话内同一条目最多上报一次，失败静默。
  void _maybeReportPlayed() {
    if (isClosed) return;
    if (_playReportInFlight) return;
    if (!isPlaying.value) return;
    final indexId = currentIndexId;
    if (indexId <= 0) return;
    if (_reportedPlayedIndexIds.contains(indexId)) return;

    _reportedPlayedIndexIds.add(indexId);
    _playReportInFlight = true;
    unawaited(() async {
      try {
        await VideoFeedApiService.instance.reportPlayed(indexId);
      } finally {
        _playReportInFlight = false;
      }
    }());
  }

  /// 随机刷：超过 10 分钟的长视频从随机时间段起播，避免每次都从 0 秒开始。
  ///
  /// 起播点取片长的 10%~60%，并保证片尾至少保留 60 秒；
  /// 仅作用于随机刷（[onLoadMore] 非空）且时长已知的视频，无法获取时长时不动。
  void _applyFeedRandomStartPosition() {
    if (onLoadMore == null) return;
    if (isUrlSource.value) return;
    final total = _sourceDurationSeconds ?? 0;
    if (total <= 10 * 60) return;
    final minSec = max(1, (total * 0.10).round());
    var maxSec = (total * 0.60).round();
    final tailLimit = total - 60;
    if (maxSec > tailLimit) maxSec = tailLimit;
    if (maxSec <= minSec) return;
    final startSec = minSec + _feedRandom.nextInt(maxSec - minSec + 1);
    _pendingResumePosition = Duration(seconds: startSec);
    _isFeedRandomStart = true;
  }

  /// 随机刷缓存窗口：当前 + 后续 8 条，合计最多 9 条同时预取；字节预取按
  /// [_feedPrefetchConcurrency] 并发推进（原来是逐条 await，靠后的几条迟迟预热不到）。
  /// 缓存管理器保留最近 [VideoRangeCacheManager.maxSessions] 个会话，超出即循环覆盖。
  static const int _feedPrefetchAhead = 8;
  /// 同时进行的字节前缀预取条数：并发太少后面几条赶不上，太多会和当前播放抢带宽。
  static const int _feedPrefetchConcurrency = 3;

  /// 前 10 秒对应的字节数：优先用索引里的片长/文件大小估算平均码率；
  /// 元数据缺失时给一个保守默认值，避免预取整部电影。
  static const int _feedPrefixSeconds = 10;
  static const int _feedPrefixMinBytes = 2 * 1024 * 1024;
  static const int _feedPrefixMaxBytes = 64 * 1024 * 1024;
  static const int _feedPrefixFallbackBytes = 16 * 1024 * 1024;

  int feedPrefixBytesFor(Map<String, dynamic> item) {
    final size = int.tryParse(item['fileSizeBytes']?.toString() ?? '') ?? 0;
    final seconds =
        int.tryParse(item['durationSeconds']?.toString() ?? '') ?? 0;
    if (size <= 0 || seconds <= 0) return _feedPrefixFallbackBytes;
    final estimated = (size / seconds * _feedPrefixSeconds).round();
    return min(_feedPrefixMaxBytes, max(_feedPrefixMinBytes, estimated));
  }

  /// 空闲时预取随机刷列表里接下来几条的前 10 秒。
  /// 只走本地代理的 rawFile 链，Web 端没有该能力，静默跳过。
  ///
  /// 预取顺序：当前条已经由播放器按需缓存，直接从下一条开始向后预热，
  /// 这样用户立刻上滑时下一条最有可能已经就绪。
  Future<void> _prefetchFeedPrefixes() async {
    if (kIsWeb || isClosed || _isClosingPlayer) return;
    if (onLoadMore == null || playlist.isEmpty) return;
    final start = currentIndex.value.clamp(0, playlist.length - 1);
    final end = min(start + _feedPrefetchAhead, playlist.length - 1);
    final targets = <Map<String, dynamic>>[];
    for (var i = start + 1; i <= end; i++) {
      targets.add(playlist[i]);
    }
    if (targets.isEmpty) return;
    // 并发跑：原来逐条 await，窗口拉大后靠后的几条要等前面全部下完才轮到，
    // 用户快速上滑时经常还没预热到。这里用固定并发度把窗口内几条并行推进。
    var cursor = 0;
    Future<void> worker() async {
      while (true) {
        if (isClosed || _isClosingPlayer || onLoadMore == null) return;
        // 已经切到其他条：由新的预取窗口重新规划，避免继续拉旧窗口
        if (currentIndex.value != start) return;
        final idx = cursor++;
        if (idx >= targets.length) return;
        final item = targets[idx];
        unawaited(_prefetchStreamInfoForItem(item));
        await _prefetchFeedItem(item);
      }
    }
    final workers = min(_feedPrefetchConcurrency, targets.length);
    await Future.wait(List.generate(workers, (_) => worker()));
  }

  /// 用户开始上下划时立即预热目标条目的流信息与前缀字节，而不是等滑完再加载。
  Future<void> prefetchFeedDirection({required bool toNext}) async {
    if (kIsWeb || isClosed || _isClosingPlayer) return;
    if (onLoadMore == null || playlist.isEmpty) return;
    final idx = currentIndex.value + (toNext ? 1 : -1);
    if (idx < 0 || idx >= playlist.length) return;
    final item = playlist[idx];
    unawaited(_prefetchStreamInfoForItem(item));
    await _prefetchFeedItem(item);
  }

  /// 预取单条视频的前缀字节到 Range 缓存；按 path|internalPath 去重。
  Future<void> _prefetchFeedItem(Map<String, dynamic> item) async {
    if (kIsWeb) return;
    final mediaPath = item['path']?.toString() ?? '';
    if (_isHttpUrl(mediaPath)) return;
    final key = '$mediaPath|${item['internalPath']?.toString().trim() ?? ''}';
    if (!_feedPrefetchingKeys.add(key)) return;
    try {
      final bytes = feedPrefixBytesFor(item);
      if (bytes <= 0) return;
      final api = ApiController.instance;
      final url = _buildOriginalVideoUrl(api, item, false, Duration.zero);
      final uri = Uri.tryParse(url);
      if (uri == null || !isVideoRawFilePath(uri.path)) return;
      final lowerPath = mediaPath.toLowerCase();
      final mayNeedTailMeta =
          lowerPath.endsWith('.mp4') ||
          lowerPath.endsWith('.mov') ||
          lowerPath.endsWith('.m4v') ||
          lowerPath.endsWith('.3gp');
      final fileSize =
          int.tryParse(item['fileSizeBytes']?.toString() ?? '') ?? 0;
      await LocalWebAssetServer.instance.prefetchVideoRawPrefix(
        uri,
        bytes,
        fileSizeBytes: mayNeedTailMeta && fileSize > 0 ? fileSize : null,
      );
    } catch (_) {
      // 预取失败不应影响播放：正式请求仍会按需向 NAS 拉数据。
    } finally {
      _feedPrefetchingKeys.remove(key);
    }
  }

  /// 列表到达末尾时向服务端追加下一批；返回追加条数（0 表示没有更多）。
  Future<int> _appendMoreFromFeed() async {
    final loader = onLoadMore;
    if (loader == null) return 0;
    if (isLoadingMore) return 0;
    isLoadingMore = true;
    try {
      final next = await loader();
      if (isClosed || _isClosingPlayer) return 0;
      final before = playlist.length;
      for (final item in next) {
        if (item.isEmpty) continue;
        playlist.add(item);
      }
      if (playlist.length > before) {
        _notifyFeedIndexChanged();
        unawaited(_prefetchFeedPrefixes());
      }
      return playlist.length - before;
    } catch (_) {
      return 0;
    } finally {
      isLoadingMore = false;
    }
  }
}
