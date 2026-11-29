part of '../video_player_controller.dart';

/// 短视频式随机刷：列表末尾自动追加、播放次数上报
extension PlayerFeed on PlayerController {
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
      return playlist.length - before;
    } catch (_) {
      return 0;
    } finally {
      isLoadingMore = false;
    }
  }
}
