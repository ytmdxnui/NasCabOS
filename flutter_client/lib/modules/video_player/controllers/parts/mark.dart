part of '../video_player_controller.dart';

/// 喜爱 / 不喜爱：跟随当前播放项，乐观更新 + 失败回滚
///
/// 任意视频播放均支持标记：
/// - 影视库来源（indexId > 0）走 /api/video/favorite|dislike
/// - 照片时间线等非影音索引来源（photoFileHash 非空）走照片收藏/不喜爱接口
extension PlayerMark on PlayerController {
  /// 从当前播放项同步标记状态（列表项携带 indexId/isFavorite/isDisliked 时生效）
  void syncCurrentMarkState() {
    if (playlist.isEmpty) {
      currentIsFavorite.value = false;
      currentIsDisliked.value = false;
      return;
    }
    final idx = currentIndex.value;
    if (idx < 0 || idx >= playlist.length) return;
    final item = playlist[idx];
    currentIsFavorite.value = _readBool(item['isFavorite']);
    currentIsDisliked.value = _readBool(item['isDisliked']);
  }

  bool _readBool(dynamic raw) {
    if (raw == null) return false;
    if (raw is bool) return raw;
    final s = raw.toString().trim().toLowerCase();
    return s == 'true' || s == '1';
  }

  /// 写回列表项，保证切换视频后状态不丢
  void _writeCurrentMarkToPlaylist({bool? isFavorite, bool? isDisliked}) {
    if (playlist.isEmpty) return;
    final idx = currentIndex.value;
    if (idx < 0 || idx >= playlist.length) return;
    final item = playlist[idx];
    if (isFavorite != null) item['isFavorite'] = isFavorite;
    if (isDisliked != null) item['isDisliked'] = isDisliked;
  }

  /// 当前播放项关联的照片文件哈希（照片时间线的视频来源）
  String get currentPhotoFileHash {
    if (playlist.isEmpty) return '';
    final idx = currentIndex.value;
    if (idx < 0 || idx >= playlist.length) return '';
    final item = playlist[idx];
    return (item['photoFileHash']?.toString() ?? '').trim();
  }

  /// 当前播放项是否可标记喜爱/不喜爱（不再局限于随机刷）
  bool get canMarkCurrent {
    if (isUrlSource.value) return false;
    return currentPhotoFileHash.isNotEmpty || currentIndexId > 0;
  }

  /// 切换喜爱（与不喜爱互斥）；返回是否成功提交
  Future<bool> toggleFavoriteCurrent() async {
    // 照片来源优先走照片接口（即便同文件也存在于影音索引）
    final photoHash = currentPhotoFileHash;
    final indexId = photoHash.isNotEmpty ? 0 : currentIndexId;
    if (indexId <= 0 && photoHash.isEmpty) return false;
    if (currentMarkBusy.value) return false;

    final wasFavorite = currentIsFavorite.value;
    final wasDisliked = currentIsDisliked.value;
    currentIsFavorite.value = !wasFavorite;
    if (!wasFavorite) currentIsDisliked.value = false;
    _writeCurrentMarkToPlaylist(
      isFavorite: currentIsFavorite.value,
      isDisliked: currentIsDisliked.value,
    );

    currentMarkBusy.value = true;
    try {
      if (indexId > 0) {
        final service = VideoFavoriteApiService.instance;
        final ok = wasFavorite
            ? await service.removeFavorite(indexId)
            : await service.addFavorite(indexId);
        if (!ok) {
          _rollbackMark(wasFavorite, wasDisliked);
          return false;
        }
        return true;
      }

      // 照片来源视频：照片收藏接口，服务端保证与照片不喜爱互斥
      final res = await PhotoTimelineApiService().toggleFavorite(photoHash);
      if (!res.success || res.data == null) {
        _rollbackMark(wasFavorite, wasDisliked);
        ToastUtil.show('player_mark_failed'.tr);
        return false;
      }
      final data = res.data!;
      currentIsFavorite.value = _readBool(data['is_favorite']);
      currentIsDisliked.value = _readBool(data['is_disliked']);
      _writeCurrentMarkToPlaylist(
        isFavorite: currentIsFavorite.value,
        isDisliked: currentIsDisliked.value,
      );
      return true;
    } catch (_) {
      _rollbackMark(wasFavorite, wasDisliked);
      ToastUtil.show('player_mark_failed'.tr);
      return false;
    } finally {
      currentMarkBusy.value = false;
    }
  }

  /// 切换不喜爱（与喜爱互斥）；返回是否成功提交
  Future<bool> toggleDislikeCurrent() async {
    final photoHash = currentPhotoFileHash;
    final indexId = photoHash.isNotEmpty ? 0 : currentIndexId;
    if (indexId <= 0 && photoHash.isEmpty) return false;
    if (currentMarkBusy.value) return false;

    final wasDisliked = currentIsDisliked.value;
    final wasFavorite = currentIsFavorite.value;
    currentIsDisliked.value = !wasDisliked;
    if (!wasDisliked) currentIsFavorite.value = false;
    _writeCurrentMarkToPlaylist(
      isFavorite: currentIsFavorite.value,
      isDisliked: currentIsDisliked.value,
    );

    currentMarkBusy.value = true;
    try {
      if (indexId > 0) {
        final service = VideoDislikeApiService.instance;
        final ok = wasDisliked
            ? await service.removeDislike(indexId)
            : await service.addDislike(indexId);
        if (!ok) {
          _rollbackMark(wasFavorite, wasDisliked);
          return false;
        }
        return true;
      }

      // 照片来源视频：照片不喜爱接口，服务端保证与照片收藏互斥
      final res = await PhotoTimelineApiService().toggleDislike(photoHash);
      if (!res.success || res.data == null) {
        _rollbackMark(wasFavorite, wasDisliked);
        ToastUtil.show('player_mark_failed'.tr);
        return false;
      }
      final data = res.data!;
      currentIsFavorite.value = _readBool(data['is_favorite']);
      currentIsDisliked.value = _readBool(data['is_disliked']);
      _writeCurrentMarkToPlaylist(
        isFavorite: currentIsFavorite.value,
        isDisliked: currentIsDisliked.value,
      );
      return true;
    } catch (_) {
      _rollbackMark(wasFavorite, wasDisliked);
      ToastUtil.show('player_mark_failed'.tr);
      return false;
    } finally {
      currentMarkBusy.value = false;
    }
  }

  void _rollbackMark(bool wasFavorite, bool wasDisliked) {
    currentIsFavorite.value = wasFavorite;
    currentIsDisliked.value = wasDisliked;
    _writeCurrentMarkToPlaylist(
      isFavorite: wasFavorite,
      isDisliked: wasDisliked,
    );
  }

  /// 双击画面：按全局「双击行为」设置执行喜爱或不喜爱，并给出结果提示。
  /// 任意视频播放（影视库、照片、文件等）只要当前项可标记就会生效。
  Future<void> handleDoubleTapMark() async {
    if (!canMarkCurrent) return;
    if (currentMarkBusy.value) return;
    final setting = VideoDoubleTapSetting.instance;
    await setting.ensureLoaded();
    if (isClosed) return;

    if (setting.action.value == VideoDoubleTapAction.favorite) {
      final ok = await toggleFavoriteCurrent();
      if (!ok) return;
      ToastUtil.show(
        currentIsFavorite.value
            ? 'player_mark_favorite_added'.tr
            : 'player_mark_favorite_removed'.tr,
      );
    } else {
      final ok = await toggleDislikeCurrent();
      if (!ok) return;
      ToastUtil.show(
        currentIsDisliked.value
            ? 'player_mark_dislike_added'.tr
            : 'player_mark_dislike_removed'.tr,
      );
    }
  }

  /// 当前播放项所在目录（video_index.path 存的是文件所在目录）
  String get currentItemDir {
    if (playlist.isEmpty) return '';
    final idx = currentIndex.value;
    if (idx < 0 || idx >= playlist.length) return '';
    return (playlist[idx]['path']?.toString() ?? '').trim();
  }

  /// 顶栏「拉黑」图标：把当前目录下所有视频标记为不喜爱。
  /// 返回标记条数（null 表示失败），并同步当前项的标记状态。
  ///
  /// 传 indexId 给服务端反查目录：playlist 的 path 是完整文件路径，
  /// 直接当目录用会匹配不到任何索引行，导致「确认后没生效」。
  Future<int?> blockCurrentDirectory() async {
    final indexId = currentIndexId;
    if (indexId <= 0 || currentMarkBusy.value) return null;
    final itemPath = currentItemDir;
    final dir = itemPath.isEmpty ? null : path.dirname(itemPath);
    currentMarkBusy.value = true;
    try {
      final marked = await VideoDislikeApiService.instance.blockDirectory(
        indexId: indexId,
        dir: dir,
      );
      // 只有实际标记成功才更新本地状态，避免服务端未命中时出现「假已拉黑」。
      if (marked != null && marked > 0) {
        _writeCurrentMarkToPlaylist(isDisliked: true, isFavorite: false);
        currentIsDisliked.value = true;
        currentIsFavorite.value = false;
      }
      return marked;
    } catch (_) {
      return null;
    } finally {
      currentMarkBusy.value = false;
    }
  }

  /// 单点：暂停/播放，并闪一次中央状态指示（600ms 淡出）
  Future<void> togglePlayWithIndicator() async {
    if (isLocked.value) {
      handlePlayerTap();
      return;
    }
    await togglePlay();
    _showPlayStateIndicator(isPlaying.value);
  }

  void _showPlayStateIndicator(bool playing) {
    playStateIndicator.value = playing;
    playStateIndicatorVisible.value = true;
    _playStateIndicatorTimer?.cancel();
    _playStateIndicatorTimer = Timer(const Duration(milliseconds: 600), () {
      if (isClosed) return;
      playStateIndicatorVisible.value = false;
    });
  }
}
