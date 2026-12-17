import 'dart:async';

import 'package:get/get.dart';
import '../../../modules/video/feed/controller/random_feed_orientation.dart';
import '../models/external_media_item.dart';
import '../service/external_media_api_service.dart';

/// 外链随机刷会话：维护本会话已推送 id、是否还有更多（短视频刷流用）。
class _ExternalFeedSession {
  _ExternalFeedSession({
    required this.mediaType,
    this.favoriteOnly = false,
    this.zone = '',
    this.sourceId = 0,
  });

  final String mediaType;
  final bool favoriteOnly;
  final String zone;
  final int sourceId;
  final Set<int> excludeIds = <int>{};
  bool hasMore = true;

  void reset() {
    excludeIds.clear();
    hasMore = true;
  }
}

/// 外链分区。
class ExternalZone {
  static const String image = 'image';
  static const String video = 'video';
  static const String short = 'short';
  static const String all = 'all';

  static const List<String> allZones = [video, short, image];
}

/// 外链内置 App 核心控制器：
/// - 分区网格（无限滚动分页）：图片/视频/短视频/全部
/// - 源管理（每区多源）
/// - 随机刷会话（短视频刷流 + 播放器 loadMore）
/// - 下载到 NAS（播放时下载 / 喜爱整包下载）
class ExternalMediaController extends GetxController {
  static ExternalMediaController get instance =>
      Get.isRegistered<ExternalMediaController>()
      ? Get.find<ExternalMediaController>()
      : Get.put(ExternalMediaController());

  static const int pageSize = 20;
  static const String mediaVideo = 'video';
  static const String mediaImage = 'image';
  static const String mediaFavorite = '__favorite__';

  /// 当前分区网格：image / video / short / all
  final RxString activeZone = ExternalZone.video.obs;
  final RxList<ExternalMediaItem> gridItems = <ExternalMediaItem>[].obs;
  final RxBool gridLoading = false.obs;
  final RxBool gridLoadingMore = false.obs;
  final RxBool gridHasMore = true.obs;
  final RxInt gridTotal = 0.obs;

  /// 管理页列表（兼容阶段1）
  final RxList<ExternalMediaItem> items = <ExternalMediaItem>[].obs;
  final RxBool loading = false.obs;
  final RxBool importing = false.obs;

  /// 源管理
  final RxList<ExternalSource> sources = <ExternalSource>[].obs;
  final RxBool sourcesLoading = false.obs;

  /// 链接存档（添加网址记录）
  final RxList<ExternalLinkRecord> links = <ExternalLinkRecord>[].obs;
  final RxBool linksLoading = false.obs;

  /// 下载
  final RxString downloadRoot = ''.obs;
  final Rxn<DownloadTask> downloadTask = Rxn<DownloadTask>();
  Timer? _downloadPollTimer;

  /// 当前播放器正在使用的随机刷会话（负荷：短视频无限刷 / 视频区续拉 / 横竖屏切换）
  _ExternalFeedSession? _activeFeedSession;
  /// 已在后台预解析过的网页条目 id，避免反复请求
  final Set<int> _prefetchAttempted = <int>{};
  int _gridOffset = 0;
  /// 当前网格生效的源/分类过滤（内部重载时保持过滤不变）
  int _gridSourceId = 0;
  /// 每个分区/过滤组合只自动补偿同步一次，避免反复请求
  final Set<String> _autoSyncAttempted = <String>{};
  final RxBool syncingSources = false.obs;
  /// 保存源/分类标签并解析中（给界面进度提示）
  final RxBool savingSource = false.obs;
  /// 保存队列中的任务数（含正在执行的）：支持连续添加多个源/分类时按顺序排队解析
  final RxInt saveQueueCount = 0.obs;
  Future<void> _saveQueue = Future<void>.value();
  /// 网格请求序号：切换过滤/分区时旧请求的结果到达后直接丢弃，避免旧内容覆盖新视图
  int _gridReqSeq = 0;
  bool _landscape = RandomFeedOrientation.defaultLandscape;

  @override
  void onInit() {
    super.onInit();
    unawaited(loadItems());
    unawaited(loadLinks());
    unawaited(loadDownloadRoot());
    unawaited(loadProxyStatus());
    unawaited(_bootstrapGrid());
  }

  Future<void> _bootstrapGrid() async {
    await loadSources();
    await loadGrid(refresh: true);
    // 首屏为空时补偿同步（例如上次保存源时站点被盾/网络抖动导致 0 条）
    await autoRecoverIfEmpty();
  }

  @override
  void onClose() {
    _downloadPollTimer?.cancel();
    super.onClose();
  }

  // ---------- 分区网格（无限滚动） ----------

  Future<void> switchZone(String zone, {String sourceFilter = ''}) async {
    final filterId = _parseSourceFilter(sourceFilter);
    if (activeZone.value == zone && _gridSourceId == filterId && gridItems.isNotEmpty) return;
    activeZone.value = zone;
    _gridSourceId = filterId;
    await loadGrid(refresh: true, sourceId: filterId);
  }

  int _parseSourceFilter(String s) => int.tryParse(s) ?? 0;

  /// 刷新/首屏加载当前分区网格。
  Future<void> loadGrid({
    bool refresh = true,
    int? sourceId,
    String mediaType = '',
    bool favoriteOnly = false,
  }) async {
    final sid = sourceId ?? _gridSourceId;
    _gridSourceId = sid;
    final seq = ++_gridReqSeq;
    if (refresh) {
      _gridOffset = 0;
      gridItems.clear();
      gridHasMore.value = true;
      gridTotal.value = 0;
    }
    gridLoading.value = true;
    try {
      final zone = activeZone.value == ExternalZone.all ? '' : activeZone.value;
      final filterId = sid;
      final page = await ExternalMediaApiService.instance.listPaged(
        offset: _gridOffset,
        limit: pageSize,
        zone: zone,
        sourceId: filterId,
        mediaType: mediaType,
        favoriteOnly: favoriteOnly,
      );
      // 期间切换了分区/源过滤：丢弃旧请求结果，避免把旧内容写回当前视图
      if (seq != _gridReqSeq) return;
      if (!page.failed) {
        gridItems.addAll(page.items);
        _gridOffset += page.items.length;
        gridHasMore.value = page.hasMore && page.items.isNotEmpty;
        gridTotal.value = page.total;
        _schedulePrefetch();
      } else {
        gridHasMore.value = false;
      }
    } finally {
      if (seq == _gridReqSeq) gridLoading.value = false;
    }
  }

  /// 后台预解析当前网格靠前的网页条目（视频区列表页条目）：
  /// 提前把 play_url 解析好并回写，用户点开时可直接播放，不用再等几秒解析。
  void _schedulePrefetch() {
    if (activeZone.value != ExternalZone.video) return;
    final targets = gridItems
        .where(
          (e) =>
              e.isPage &&
              e.playUrl.isEmpty &&
              !_prefetchAttempted.contains(e.id),
        )
        .take(6)
        .toList();
    for (final item in targets) {
      _prefetchAttempted.add(item.id);
      unawaited(
        resolveItem(item).whenComplete(() {
          // 解析后条目已转为 video/hls，占位图/标题同步更新
        }),
      );
    }
  }

  /// 滚动到底续拉。
  Future<void> loadMoreGrid({
    int? sourceId,
    String mediaType = '',
    bool favoriteOnly = false,
  }) async {
    if (gridLoadingMore.value || !gridHasMore.value) return;
    final seq = _gridReqSeq;
    gridLoadingMore.value = true;
    try {
      final zone = activeZone.value == ExternalZone.all ? '' : activeZone.value;
      final page = await ExternalMediaApiService.instance.listPaged(
        offset: _gridOffset,
        limit: pageSize,
        zone: zone,
        sourceId: sourceId ?? _gridSourceId,
        mediaType: mediaType,
        favoriteOnly: favoriteOnly,
      );
      // 分页请求期间切换了分区/过滤：丢弃旧分页结果
      if (seq != _gridReqSeq) return;
      if (!page.failed) {
        gridItems.addAll(page.items);
        _gridOffset += page.items.length;
        gridHasMore.value = page.hasMore && page.items.isNotEmpty;
        gridTotal.value = page.total;
      } else {
        gridHasMore.value = false;
      }
    } finally {
      gridLoadingMore.value = false;
    }
  }

  /// 从当前网格位置进入播放器（视频/短视频），图片走图片浏览。
  Future<List<Map<String, dynamic>>> playlistFromGrid(int startIndex) async {
    final out = <Map<String, dynamic>>[];
    for (var i = startIndex; i < gridItems.length; i++) {
      final item = gridItems[i];
      if (item.isVideo) out.add(_toPlayItem(item));
    }
    return out;
  }

  /// 转成播放器条目：外链播放地址统一走服务端流代理（剥离内嵌凭据 / 重写 m3u8 / 补 CORS 与 Referer）。
  Map<String, dynamic> _toPlayItem(ExternalMediaItem item) {
    final raw = item.toPlayItem();
    final path = (raw['path'] ?? '').toString();
    raw['path'] = ExternalMediaApiService.instance.streamProxyUrl(
      path,
      referer: item.isPage ? item.url : '',
    );
    return raw;
  }

  // ---------- 管理页列表（兼容阶段1） ----------

  Future<void> loadItems({String mediaType = '', String keyword = ''}) async {
    loading.value = true;
    try {
      final list = await ExternalMediaApiService.instance.list(
        mediaType: mediaType,
        keyword: keyword,
      );
      items.assignAll(list);
    } finally {
      loading.value = false;
    }
  }

  Future<Map<String, int>> importFromText(String text, {String zone = ''}) async {
    final lines = text
        .split(RegExp(r'\r?\n'))
        .map((e) => e.trim())
        .where((e) => e.isNotEmpty)
        .toList();
    final payload = <Map<String, dynamic>>[];
    for (final line in lines) {
      final parts = line
          .split('|')
          .map((e) => e.trim())
          .where((e) => e.isNotEmpty)
          .toList();
      String url;
      String? name;
      String? cover;
      if (parts.length >= 3) {
        cover = parts[0];
        name = parts[1];
        url = parts[2];
      } else if (parts.length == 2) {
        name = parts[0];
        url = parts[1];
      } else {
        url = parts[0];
      }
      payload.add({
        'url': url,
        'name': name ?? '',
        'cover_url': cover ?? '',
        if (zone.isNotEmpty) 'zone': zone,
      });
    }
    if (payload.isEmpty) return {'added': 0, 'skipped': 0};

    importing.value = true;
    try {
      final res = await ExternalMediaApiService.instance.importUrls(payload);
      await Future.wait([loadItems(), loadGrid(refresh: true)]);
      return {'added': res.added, 'skipped': res.skipped};
    } finally {
      importing.value = false;
    }
  }

  Future<bool> removeItem(int id) async {
    final ok = await ExternalMediaApiService.instance.remove(id);
    if (ok) await Future.wait([loadItems(), loadGrid(refresh: true)]);
    return ok;
  }

  Future<bool> reprobeItem(int id) async {
    final ok = await ExternalMediaApiService.instance.reprobe(id);
    if (ok) await Future.wait([loadItems(), loadGrid(refresh: true)]);
    return ok;
  }

  Future<bool> markItem(
    ExternalMediaItem item, {
    required String field,
    required bool value,
  }) async {
    final ok = await ExternalMediaApiService.instance.mark(
      item.id,
      field: field,
      value: value,
    );
    if (ok) {
      final idx = gridItems.indexWhere((e) => e.id == item.id);
      if (idx >= 0) {
        gridItems[idx] = gridItems[idx].copyWith(
          isFavorite: field == 'is_favorite' ? value : null,
          isDisliked: field == 'is_disliked' ? value : null,
        );
      }
      await loadItems();
    }
    return ok;
  }

  // ---------- 网页图集图片解析 ----------

  final Map<int, ExternalPageImages> _imageCache = <int, ExternalPageImages>{};

  /// 已解析并缓存过的图集图片（不发请求），用于点击时立即打开图片浏览。
  ExternalPageImages? cachedItemImages(int id) => _imageCache[id];

  /// 获取某条外链里的图片（网页图集 / 直链图片），带内存缓存；refresh=true 重新抓取解析。
  Future<ExternalPageImages?> loadItemImages(
    ExternalMediaItem item, {
    bool refresh = false,
  }) async {
    final cached = _imageCache[item.id];
    if (!refresh && cached != null && cached.images.isNotEmpty) return cached;
    final res = await ExternalMediaApiService.instance.fetchImages(item.id, refresh: refresh);
    if (res == null) return cached;
    if (res.images.isNotEmpty) {
      _imageCache[item.id] = res;
      final idx = gridItems.indexWhere((e) => e.id == item.id);
      if (idx >= 0) {
        final old = gridItems[idx];
        if (old.imageCount != res.images.length ||
            (old.coverUrl.isEmpty && res.coverUrl.isNotEmpty) ||
            (_looksLikeJunkTitle(old.title) && res.title.isNotEmpty)) {
          gridItems[idx] = old.copyWith(
            imageCount: res.images.length,
            coverUrl: old.coverUrl.isEmpty ? res.coverUrl : null,
            title: (old.title.isEmpty || _looksLikeJunkTitle(old.title)) &&
                    res.title.isNotEmpty
                ? res.title
                : null,
          );
        }
      }
    }
    return res;
  }

  /// 标题是否是路径/URL/图片文件名（部分站点列表 alt 是服务器路径，解析出真实标题后需要替换）
  static bool _looksLikeJunkTitle(String t) {
    final s = t.trim();
    if (s.isEmpty) return true;
    if (RegExp(r'^(\/|\.\/|https?:\/\/|www\.)', caseSensitive: false).hasMatch(s)) return true;
    if (!s.contains(' ') &&
        RegExp(r'\.(jpe?g|png|gif|webp|avif|bmp|heic)(\?|#|$)', caseSensitive: false)
            .hasMatch(s)) {
      return true;
    }
    return false;
  }

  /// 点开网页条目时统一解析：视频/短视频页拿到 playUrl 并更新条目；图集页返回图片列表。
  Future<ExternalResolveResult?> resolveItem(
    ExternalMediaItem item, {
    bool refresh = false,
  }) async {
    final res = await ExternalMediaApiService.instance.resolveItem(item.id, refresh: refresh);
    if (res == null) return null;
    final idx = gridItems.indexWhere((e) => e.id == item.id);
    if (res.isVideo) {
      if (idx >= 0) {
        final old = gridItems[idx];
        gridItems[idx] = old.copyWith(
          mediaType: res.mediaType.isNotEmpty ? res.mediaType : 'video',
          playUrl: res.playUrl,
          coverUrl: old.coverUrl.isEmpty && res.coverUrl.isNotEmpty ? res.coverUrl : null,
          title: old.title.isEmpty && res.title.isNotEmpty ? res.title : null,
        );
      }
    } else if (res.images.isNotEmpty) {
      _imageCache[item.id] = ExternalPageImages(
        id: item.id,
        url: item.url,
        title: res.title.isNotEmpty ? res.title : item.displayTitle,
        coverUrl: res.coverUrl,
        mediaType: res.mediaType,
        images: res.images,
      );
      if (idx >= 0) {
        final old = gridItems[idx];
        if (old.imageCount != res.images.length ||
            (old.coverUrl.isEmpty && res.coverUrl.isNotEmpty) ||
            (_looksLikeJunkTitle(old.title) && res.title.isNotEmpty)) {
          gridItems[idx] = old.copyWith(
            imageCount: res.images.length,
            coverUrl: old.coverUrl.isEmpty ? res.coverUrl : null,
            title: (_looksLikeJunkTitle(old.title) && res.title.isNotEmpty)
                ? res.title
                : null,
          );
        }
      }
    }
    return res;
  }

  // ---------- 链接存档 ----------

  Future<void> loadLinks() async {
    linksLoading.value = true;
    try {
      links.assignAll(await ExternalMediaApiService.instance.links());
    } finally {
      linksLoading.value = false;
    }
  }

  Future<Map<String, dynamic>> saveLink({
    int id = 0,
    required String url,
    String zone = '',
    String name = '',
  }) async {
    final res = await ExternalMediaApiService.instance.saveLink(
      id: id, url: url, zone: zone, name: name,
    );
    if (res['ok'] == true) {
      await Future.wait([loadLinks(), loadGrid(refresh: true), loadItems()]);
    }
    return res;
  }

  /// 「添加网址」文本批量存档：每行一条（支持 cover|name|url / name|url / url），
  /// 存档后逐条解析入库并在链接存档列表展示，可继续修改/移除。
  Future<Map<String, int>> importLinksFromText(String text, {String zone = ''}) async {
    final lines = text
        .split(RegExp(r'\r?\n'))
        .map((e) => e.trim())
        .where((e) => e.isNotEmpty)
        .toList();
    final entries = <Map<String, String>>[];
    for (final line in lines) {
      final parts = line
          .split('|')
          .map((e) => e.trim())
          .where((e) => e.isNotEmpty)
          .toList();
      String url;
      String name;
      if (parts.length >= 3) {
        url = parts[2];
        name = parts[1];
      } else if (parts.length == 2) {
        name = parts[0];
        url = parts[1];
      } else {
        url = parts[0];
        name = '';
      }
      if (url.isEmpty) continue;
      entries.add({'url': url, 'name': name});
    }
    if (entries.isEmpty) return {'added': 0, 'skipped': 0};

    importing.value = true;
    var added = 0;
    var skipped = 0;
    try {
      for (final e in entries) {
        final res = await ExternalMediaApiService.instance.saveLink(
          url: e['url']!,
          zone: zone,
          name: e['name'] ?? '',
        );
        if (res['ok'] == true) {
          added += (res['added'] as num?)?.toInt() ?? 0;
          skipped += (res['skipped'] as num?)?.toInt() ?? 0;
        }
      }
      await Future.wait([loadLinks(), loadGrid(refresh: true), loadItems()]);
    } finally {
      importing.value = false;
    }
    return {'added': added, 'skipped': skipped};
  }

  Future<bool> removeLink(int id) async {
    final ok = await ExternalMediaApiService.instance.removeLink(id);
    if (ok) {
      await Future.wait([loadLinks(), loadGrid(refresh: true), loadItems()]);
    }
    return ok;
  }

  // ---------- 源管理 ----------

  Future<void> loadSources() async {
    sourcesLoading.value = true;
    try {
      sources.assignAll(await ExternalMediaApiService.instance.sources());
    } finally {
      sourcesLoading.value = false;
    }
  }

  /// 保存源/分类标签并解析。连续提交多个时按提交顺序排队逐个执行，
  /// 不会因为前一个还在解析就直接报错或重复创建。
  Future<Map<String, dynamic>> saveSource({
    int id = 0,
    required String zone,
    required String name,
    required List<String> urls,
    bool enabled = true,
    int parentId = 0,
  }) {
    final completer = Completer<Map<String, dynamic>>();
    saveQueueCount.value = saveQueueCount.value + 1;
    savingSource.value = true;
    _saveQueue = _saveQueue.then((_) async {
      try {
        final res = await _saveSourceNow(
          id: id,
          zone: zone,
          name: name,
          urls: urls,
          enabled: enabled,
          parentId: parentId,
        );
        completer.complete(res);
      } catch (_) {
        completer.complete({'ok': false, 'added': 0, 'total': 0, 'sync_error': 'exception'});
      } finally {
        saveQueueCount.value = saveQueueCount.value > 0 ? saveQueueCount.value - 1 : 0;
        savingSource.value = saveQueueCount.value > 0;
      }
    });
    return completer.future;
  }

  Future<Map<String, dynamic>> _saveSourceNow({
    int id = 0,
    required String zone,
    required String name,
    required List<String> urls,
    bool enabled = true,
    int parentId = 0,
  }) async {
    final res = await ExternalMediaApiService.instance.saveSource(
      id: id, zone: zone, name: name, urls: urls, enabled: enabled, parentId: parentId,
    );
    if (res['ok'] == true) {
      var out = res;
      final saved = res['source'];
      final sid = saved is ExternalSource ? saved.id : id;
      // 首次同步没解析出任何内容（站点临时被盾/网络抖动/代理异常）：自动再重试一次，
      // 避免一次失败后源一直空着、整天看不到内容
      if (sid > 0 && (res['total'] ?? 0) == 0) {
        final retry = await ExternalMediaApiService.instance.syncSource(sid);
        if (retry['ok'] == true) {
          out = Map<String, dynamic>.from(res)
            ..['added'] = retry['added'] ?? res['added']
            ..['total'] = retry['total'] ?? 0
            ..['sync_error'] = retry['sync_error'] ?? '';
        }
      }
      await Future.wait([loadSources(), loadGrid(refresh: true)]);
      return out;
    }
    return res;
  }

  /// 手动/自动重新同步某个源或分类标签（解析失败重试、空内容补偿、每日新增内容刷新）。
  Future<Map<String, dynamic>> syncSource(int id, {bool reload = true}) async {
    syncingSources.value = true;
    try {
      final res = await ExternalMediaApiService.instance.syncSource(id);
      if (reload) {
        await Future.wait([loadSources(), loadGrid(refresh: true)]);
      }
      return res;
    } finally {
      syncingSources.value = false;
    }
  }

  // ---------- 随机 / 顺序模式 ----------

  /// true=随机模式：在源/标签的页面范围内随机选页拉取新内容；
  /// false=顺序模式：按站点分页顺序同步。范围与确定性参数由服务端按源持久化。
  final RxBool randomMode = false.obs;

  /// 随机页同步单个源/标签。
  Future<Map<String, dynamic>> syncRandom(int id, {bool reload = true}) async {
    syncingSources.value = true;
    try {
      final res = await ExternalMediaApiService.instance.syncSourceRandom(id);
      if (reload) {
        await Future.wait([loadSources(), loadGrid(refresh: true)]);
      }
      return res;
    } finally {
      syncingSources.value = false;
    }
  }

  /// 并发执行任务（单 isolate 内安全）：limit 个 worker 从队列取活干，
  /// 用于多源同步并行提速。
  Future<void> _runParallel<T>(
    List<T> items,
    int limit,
    Future<void> Function(T item) task,
  ) async {
    if (items.isEmpty) return;
    var next = 0;
    Future<void> worker() async {
      while (next < items.length) {
        final idx = next++;
        await task(items[idx]);
      }
    }
    await Future.wait(
      List.generate(limit.clamp(1, items.length).toInt(), (_) => worker()),
    );
  }

  /// 随机刷新：指定源过滤时只随机该源/标签；否则当前分区全部顶层源各随机一页。
  /// 多源并发 3 路同步（每个源本身要抓 2 个页面，串行多源会拖很久）。
  /// 返回 {added, pages}：新增条数与实际抓到的页码列表。
  /// 仅在拉到新内容时重载网格，避免无新内容时界面闪一下、滚动位置被顶回顶部。
  Future<Map<String, dynamic>> syncRandomBatch(int? sourceFilterId) async {
    if (syncingSources.value) return {'added': 0, 'pages': <int>[]};
    syncingSources.value = true;
    var totalAdded = 0;
    final pages = <int>[];
    try {
      List<ExternalSource> targets;
      if (sourceFilterId != null && sourceFilterId > 0) {
        // 源列表可能尚未加载：先确保加载，再按过滤 ID 取目标
        if (!sources.any((s) => s.id == sourceFilterId)) await loadSources();
        targets = sources.where((s) => s.id == sourceFilterId).toList();
      } else {
        final zone = activeZone.value;
        targets = sources
            .where((s) => s.isRoot && s.zone == zone && s.urls.isNotEmpty)
            .toList();
      }
      await _runParallel(targets, 3, (t) async {
        final res = await ExternalMediaApiService.instance.syncSourceRandom(t.id);
        if (res['ok'] == true) {
          totalAdded += (res['added'] is int) ? res['added'] as int : 0;
          final p = (res['page'] is int) ? res['page'] as int : 0;
          if (p > 0) pages.add(p);
        }
      });
      if (totalAdded > 0) {
        await Future.wait([loadSources(), loadGrid(refresh: true)]);
      }
    } finally {
      syncingSources.value = false;
    }
    return {'added': totalAdded, 'pages': pages};
  }

  /// 顺序刷新：指定源过滤时只重新同步该源/标签；否则当前分区全部顶层源各抓取下一页。
  /// 服务端按源的分页模板记住翻页进度（page_next），每次调用抓下一页，到底后回到第 1 页循环，
  /// 所以每次顺序刷新都能按站点顺序往后续拉新内容（而非重复拉第 1 页）。
  /// 仅在拉到新内容时重载网格，避免无新内容时界面闪一下、滚动位置被顶回顶部。
  /// 返回新增条数。
  Future<int> syncOrderBatch(int? sourceFilterId) async {
    if (syncingSources.value) return 0;
    syncingSources.value = true;
    var totalAdded = 0;
    try {
      List<ExternalSource> targets;
      if (sourceFilterId != null && sourceFilterId > 0) {
        // 源列表可能尚未加载：先确保加载，再按过滤 ID 取目标
        if (!sources.any((s) => s.id == sourceFilterId)) await loadSources();
        targets = sources.where((s) => s.id == sourceFilterId).toList();
      } else {
        final zone = activeZone.value;
        targets = sources
            .where((s) => s.isRoot && s.zone == zone && s.urls.isNotEmpty)
            .toList();
      }
      await _runParallel(targets, 3, (t) async {
        final res = await ExternalMediaApiService.instance.syncSourceNext(t.id);
        if (res['ok'] == true) {
          totalAdded += (res['added'] is int) ? res['added'] as int : 0;
        }
      });      if (totalAdded > 0) {
        await Future.wait([loadSources(), loadGrid(refresh: true)]);
      }
    } finally {
      syncingSources.value = false;
    }
    return totalAdded;
  }

  /// 当前分区（或某个源过滤下）列表为空时，自动补偿同步失败/未成功的源；
  /// 每个组合只自动尝试一次，force=true 用于下拉刷新/按钮手动重试。
  Future<void> autoRecoverIfEmpty({int sourceFilterId = 0, bool force = false}) async {
    final zone = activeZone.value;
    if (!force && (gridLoading.value || gridItems.isNotEmpty)) return;
    if (syncingSources.value) return;
    final key = '$zone:$sourceFilterId';
    if (!force && _autoSyncAttempted.contains(key)) return;
    _autoSyncAttempted.add(key);
    if (sources.isEmpty) await loadSources();
    var zoneSources = sources.where((s) => s.zone == zone).toList();
    if (zoneSources.isEmpty && (zone == ExternalZone.short || zone == ExternalZone.video)) {
      // 兼容旧数据：短视频站曾被建在「视频」分区，同步一次后服务端会按实际内容自动纠正到 short
      zoneSources = sources
          .where((s) => (s.zone == ExternalZone.video || s.zone == ExternalZone.short) && s.syncStatus == 0)
          .toList();
    }
    if (zoneSources.isEmpty) return;
    List<ExternalSource> targets;
    if (sourceFilterId > 0) {
      // 选中的源/标签列表为空：只重试它自己的地址（即使之前标记过已同步，
      // 例如旧版本里条目被归到了子标签下，也要重新解析一次源地址本身的内容）
      targets = zoneSources.where((s) => s.id == sourceFilterId).take(1).toList();
    } else {
      final candidates = zoneSources
          .where((s) => s.syncFailed || s.syncStatus == 0)
          .toList();
      targets = candidates.take(3).toList();
    }
    if (targets.isEmpty) return;
    syncingSources.value = true;
    try {
      for (final s in targets) {
        await ExternalMediaApiService.instance.syncSource(s.id);
      }
    } finally {
      syncingSources.value = false;
    }
    await Future.wait([
      loadSources(),
    ]);
    // 同步期间用户可能已切换到别的分类/上级源：只在当前视图仍是原过滤时刷新，
    // 否则会把旧分类的内容重新盖到新视图上
    if (activeZone.value != zone || _gridSourceId != sourceFilterId) return;
    await loadGrid(refresh: true, sourceId: sourceFilterId);
  }

  /// 手动重试当前视图的解析：有源过滤时同步该源/分类；否则同步当前分区失败或未同步的源。
  Future<int> retrySync({int sourceFilterId = 0}) async {
    if (syncingSources.value) return 0;
    if (sources.isEmpty) await loadSources();
    final zone = activeZone.value;
    List<int> ids = <int>[];
    if (sourceFilterId > 0) {
      ids = <int>[sourceFilterId];
    } else {
      var list = sources.where((s) => s.zone == zone).toList();
      if (list.isEmpty) {
        // 当前分区没有源时，尝试同步 video/short 下的源（兼容旧数据分区放错，同步后会自动纠正）
        list = sources
            .where((s) => s.zone == ExternalZone.video || s.zone == ExternalZone.short)
            .toList();
      }
      var targets = list.where((s) => s.syncFailed || s.syncStatus == 0).toList();
      if (targets.isEmpty) targets = list.take(4).toList();
      ids = targets.take(4).map((s) => s.id).toList();
    }
    syncingSources.value = true;
    var added = 0;
    try {
      for (final id in ids) {
        final res = await ExternalMediaApiService.instance.syncSource(id);
        added += ((res['added'] is num) ? (res['added'] as num).toInt() : 0);
      }
    } finally {
      syncingSources.value = false;
    }
    if (activeZone.value != zone || _gridSourceId != sourceFilterId) return added;
    await Future.wait([loadSources(), loadGrid(refresh: true, sourceId: sourceFilterId)]);
    return added;
  }

  Future<bool> removeSource(int id) async {
    final ok = await ExternalMediaApiService.instance.removeSource(id);
    if (ok) await Future.wait([loadSources(), loadGrid(refresh: true)]);
    return ok;
  }

  List<ExternalSource> sourcesOfZone(String zone) =>
      sources.where((s) => s.zone == zone && s.isRoot).toList();

  /// 某个顶层源下的分类标签
  List<ExternalSource> categoriesOfSource(int sourceId) =>
      sources.where((s) => s.parentId == sourceId).toList();

  /// 指定分区下所有源/分类标签（含顶层源），供下拉菜单使用
  List<ExternalSource> tagSourcesOfZone(String zone) =>
      zone == ExternalZone.all
          ? sources.toList()
          : sources.where((s) => s.zone == zone).toList();

  // ---------- 下载到 NAS ----------

  Future<void> loadDownloadRoot() async {
    downloadRoot.value = await ExternalMediaApiService.instance.downloadRoot();
  }

  Future<bool> setDownloadRoot(String root) async {
    final ok = await ExternalMediaApiService.instance.setDownloadRoot(root);
    if (ok) downloadRoot.value = root;
    return ok;
  }

  // ---------- 外链代理 ----------

  /// 界面保存的自定义代理地址；空表示未配置（走服务端自动检测）
  final RxString proxySetting = ''.obs;
  /// 服务端当前生效的代理（含检测结果），用于设置界面展示诊断
  final RxString proxyEffective = ''.obs;
  final RxString proxySystemDetected = ''.obs;

  Future<void> loadProxyStatus() async {
    final st = await ExternalMediaApiService.instance.proxyStatus();
    if (st.isEmpty) return;
    proxySetting.value = (st['saved'] ?? '').toString();
    proxyEffective.value = (st['effective'] ?? '').toString();
    proxySystemDetected.value = (st['system'] ?? '').toString();
  }

  Future<bool> setProxy(String proxy) async {
    final res = await ExternalMediaApiService.instance.setProxy(proxy);
    if (res['ok'] != true) return false;
    proxySetting.value = (res['proxy'] ?? '').toString();
    proxyEffective.value = (res['effective'] ?? '').toString();
    return true;
  }

  Future<Map<String, dynamic>> testProxy([String url = '']) =>
      ExternalMediaApiService.instance.testProxy(url);

  /// 下载整条内容（图集整包 / 视频 / 单图）到 NAS：启动后台任务并轮询至完成，
  /// 完成后同步网格条目的下载状态，返回 {ok, path, count}。
  Future<Map<String, dynamic>> downloadOne(ExternalMediaItem item) async {
    final task = await ExternalMediaApiService.instance.startDownloadItem(item.id);
    if (task == null) return {'ok': false, 'path': '', 'count': 0};
    DownloadTask? finalTask = task;
    if (!finalTask.isDone) {
      finalTask = await _pollTaskUntilDone(task.id);
    }
    final ok = finalTask?.ok == true;
    final path = finalTask?.path ?? '';
    final count = finalTask?.count ?? 0;
    if (ok) {
      final idx = gridItems.indexWhere((e) => e.id == item.id);
      if (idx >= 0) {
        gridItems[idx] = gridItems[idx].copyWith(
          downloadStatus: 2,
          localPath: path,
        );
      }
    }
    return {'ok': ok, 'path': path, 'count': count};
  }

  Future<DownloadTask?> _pollTaskUntilDone(String id) async {
    for (var i = 0; i < 3600; i++) {
      await Future<void>.delayed(const Duration(milliseconds: 900));
      final t = await ExternalMediaApiService.instance.downloadTask(id);
      if (t == null) continue;
      downloadTask.value = t;
      if (t.isDone) return t;
    }
    return null;
  }

  /// 图集浏览里下载单张图片到 NAS 图集目录。
  Future<Map<String, dynamic>> downloadItemImage({
    required int itemId,
    required String url,
    required int index,
  }) async {
    return ExternalMediaApiService.instance.downloadImage(
      id: itemId,
      url: url,
      index: index,
    );
  }

  Future<DownloadTask?> startDownloadFavorites() async {
    final task = await ExternalMediaApiService.instance.startDownloadFavorites();
    if (task != null) {
      downloadTask.value = task;
      _startPollDownload(task.id);
    }
    return task;
  }

  void _startPollDownload(String id) {
    _downloadPollTimer?.cancel();
    _downloadPollTimer = Timer.periodic(const Duration(seconds: 2), (timer) async {
      final task = await ExternalMediaApiService.instance.downloadTask(id);
      if (task == null) return;
      downloadTask.value = task;
      if (task.isDone) {
        timer.cancel();
        await Future.wait([loadItems(), loadGrid(refresh: true)]);
      }
    });
  }

  // ---------- 随机刷会话（短视频无限刷 / 播放器续拉 / 横竖屏切换） ----------

  bool _isPlayableItem(ExternalMediaItem item) =>
      item.isVideo && (item.playUrl.isNotEmpty || item.url.isNotEmpty);

  /// 新建一个分区随机刷会话并拉首屏：用于短视频区进入播放器（无限刷）。
  /// [startItem] 为当前点开的条目：可播放时放在第一条，其余按随机刷结果续上。
  Future<List<Map<String, dynamic>>> prepareFeed({
    required String zone,
    int sourceId = 0,
    ExternalMediaItem? startItem,
  }) async {
    _landscape = RandomFeedOrientation.defaultLandscape;
    final session = _ExternalFeedSession(
      mediaType: '',
      zone: zone,
      sourceId: sourceId,
    );
    _activeFeedSession = session;
    final fetched = await _fetch(session);
    final out = <Map<String, dynamic>>[];
    if (startItem != null && _isPlayableItem(startItem)) {
      out.add(_toPlayItem(startItem));
      if (startItem.id > 0) session.excludeIds.add(startItem.id);
    }
    for (final it in fetched) {
      if (startItem != null && it['externalId'] == startItem.id) continue;
      out.add(it);
    }
    return out;
  }

  /// 从网格进入播放器时预置会话：续拉从当前分区 feed 继续，排除已在播放列表中的条目。
  void primeFeedSession({
    required String zone,
    int sourceId = 0,
    Iterable<int> excludeIds = const [],
  }) {
    _landscape = RandomFeedOrientation.defaultLandscape;
    final session = _ExternalFeedSession(
      mediaType: '',
      zone: zone,
      sourceId: sourceId,
    );
    for (final id in excludeIds) {
      if (id > 0) session.excludeIds.add(id);
    }
    _activeFeedSession = session;
  }

  Future<List<Map<String, dynamic>>> _fetch(_ExternalFeedSession session) async {
    if (!session.hasMore) return const [];
    try {
      for (var attempt = 0; attempt < 2; attempt++) {
        final page = await ExternalMediaApiService.instance.getFeed(
          limit: pageSize,
          excludeIds: session.excludeIds.toList(growable: false),
          mediaType: session.mediaType,
          favoriteOnly: session.favoriteOnly,
          orientation: RandomFeedOrientation.param(_landscape),
          zone: session.zone,
          sourceId: session.sourceId,
        );
        if (page.failed) return const [];
        final out = <Map<String, dynamic>>[];
        for (final item in page.items) {
          if (item.id > 0 && session.excludeIds.contains(item.id)) continue;
          if (item.id > 0) session.excludeIds.add(item.id);
          if (!item.isVideo) continue;
          out.add(_toPlayItem(item));
        }
        if (out.isNotEmpty) {
          session.hasMore = true;
          return out;
        }
        session.excludeIds.clear();
      }
      return const [];
    } catch (_) {
      return const [];
    }
  }

  Future<List<Map<String, dynamic>>> preparePlaylist(
    String source, {
    bool resetOrientation = false,
  }) async {
    final zone = (source == ExternalZone.short || source == ExternalZone.video)
        ? source
        : '';
    final session = _ExternalFeedSession(
      mediaType: source == mediaFavorite
          ? mediaVideo
          : (zone.isEmpty ? source : ''),
      favoriteOnly: source == mediaFavorite,
      zone: zone,
    );
    if (resetOrientation) {
      _landscape = RandomFeedOrientation.defaultLandscape;
    }
    _activeFeedSession = session;
    return _fetch(session);
  }

  /// 播放器滑到末尾续拉下一页（始终使用当前激活的刷流会话）
  Future<List<Map<String, dynamic>>> loadMore() async {
    final session = _activeFeedSession;
    if (session == null) return const [];
    return _fetch(session);
  }

  /// 播放器横竖切换：更新方向并重置当前会话，重新拉一批匹配分辨率的条目
  Future<List<Map<String, dynamic>>?> resetForOrientation(bool landscape) async {
    if (_landscape == landscape) return null;
    _landscape = landscape;
    final session = _activeFeedSession;
    if (session == null) return null;
    session.reset();
    final items = await _fetch(session);
    return items.isEmpty ? null : items;
  }
}
