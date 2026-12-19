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
  /// 磁力：独立标签页（不入库、不做网格分页，走 MagnetSearchView）
  static const String magnet = 'magnet';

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

  /// 磁力站：地址 + 关键词 + 搜索结果
  final RxString magnetSource = ''.obs;
  final RxString magnetKeyword = ''.obs;
  final RxList<MagnetEntry> magnetEntries = <MagnetEntry>[].obs;
  final RxBool magnetLoading = false.obs;
  final RxString magnetError = ''.obs;
  /// 搜索是否已执行过（用于空态提示区分「未搜索」与「无结果」）
  final RxBool magnetSearched = false.obs;

  /// 正在下载 / 刚完成的任务，按外链条目 id 索引（播放器下载按钮实时展示进度）
  final RxMap<int, DownloadTask> activeDownloadTasks = <int, DownloadTask>{}.obs;
  /// 任务状态变化计数：供界面 Obx 显式订阅，避免依赖 Map 键读取的响应式细节
  final RxInt activeDownloadTick = 0.obs;
  Timer? _downloadPollTimer;

  void _notifyDownloadChanged() {
    activeDownloadTick.value++;
  }

  /// 当前播放器正在使用的随机刷会话（负荷：短视频无限刷 / 视频区续拉 / 横竖屏切换）
  _ExternalFeedSession? _activeFeedSession;
  /// 短视频按播放位置向下预取的窗口大小（每次只缓存当前起 10 条）
  static const int shortPreloadWindow = 10;
  Timer? _shortPreloadTimer;
  String _shortPreloadLastKey = '';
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
    unawaited(loadCacheRoot());
    unawaited(loadProxyStatus());
    unawaited(loadMagnetSource());
    unawaited(_bootstrapGrid());
  }

  // ---------- 磁力站 ----------

  Future<void> loadMagnetSource() async {
    try {
      final s = await ExternalMediaApiService.instance.magnetSource();
      if (s.isNotEmpty) magnetSource.value = s;
    } catch (_) {}
  }

  Future<void> saveMagnetSource(String source) async {
    final s = source.trim();
    magnetSource.value = s;
    try {
      await ExternalMediaApiService.instance.setMagnetSource(s);
    } catch (_) {}
  }

  /// 确保磁力站有一条 magnet 分区的源行（顺序/随机同步与源过滤都以源行为目标）。
  /// 磁力内容来自磁力站搜索/翻页导入，历史上不写 external_source，导致磁力区在「全部」下
  /// 没有任何可同步的源；这里按已保存的磁力站地址让服务端幂等补齐源行（不触发整站解析），
  /// 补齐后刷新源列表，分类下拉里即可看到该磁力站源。
  Future<void> ensureMagnetSource() async {
    if (sources.isEmpty) await loadSources();
    bool hasMagnetRoot() => sources.any(
          (s) => s.zone == ExternalZone.magnet && s.isRoot && s.urls.isNotEmpty,
        );
    if (magnetSource.value.trim().isEmpty) await loadMagnetSource();
    if (hasMagnetRoot()) return;
    final url = await ExternalMediaApiService.instance.ensureMagnetSource();
    if (url.isEmpty) return;
    if (magnetSource.value.trim().isEmpty) magnetSource.value = url;
    await loadSources();
  }

  /// 关键词搜索磁力（u9a9 风格：来源地址 ?type=2&search=关键词）。
  /// 服务端会把搜索结果沉淀进磁力分区网格（zone='magnet'），搜完即刷新网格，
  /// 与视频/图片分区一样按源/标签展示。
  /// 配置了多个源时并发聚合，单个源失效不影响其它源。
  Future<void> searchMagnets(String keyword) async {
    final kw = keyword.trim();
    final src = magnetSource.value.trim();
    if (kw.isEmpty) return;
    if (src.isEmpty) {
      magnetError.value = 'magnet_source_missing';
      magnetSearched.value = true;
      return;
    }
    final srcList = src
        .split(RegExp(r'[\r\n,;]+'))
        .map((e) => e.trim())
        .where((e) => e.isNotEmpty)
        .toList();
    magnetKeyword.value = kw;
    magnetLoading.value = true;
    magnetError.value = '';
    try {
      final res = await ExternalMediaApiService.instance.magnetSearch(
        keyword: kw,
        source: srcList.length == 1 ? srcList.first : '',
        sources: srcList.length > 1 ? srcList : const [],
      );
      magnetSearched.value = true;
      magnetEntries.assignAll(res.entries);
      if (res.entries.isEmpty) magnetError.value = res.error;
      // 搜索结果已入库：刷新磁力网格（走统一的分页/源过滤逻辑）
      await loadGrid(refresh: true, sourceId: _gridSourceId);
    } catch (e) {
      magnetSearched.value = true;
      magnetError.value = '$e';
    } finally {
      magnetLoading.value = false;
    }
  }

  /// 打开磁力详情页：优先用入库时保存的 detail_url；旧数据退回 origin_url（列表页），
  /// 服务端按 infohash 反查真正详情页。抓取失败时仍把当前 magnet 带回，保证可播放/下载。
  /// 磁力直链解析：取条目的 .torrent 直链（优先用已保存的，没有则请服务端解析详情页并回写）。
  /// 成功后把新直链写回网格条目，后续点击直接命中。
  Future<String> resolveMagnetDirect(ExternalMediaItem item) async {
    final saved = item.torrentUrl.trim();
    if (saved.isNotEmpty) return saved;
    try {
      final u = await ExternalMediaApiService.instance.magnetDirect(
        id: item.id,
        url: item.detailUrl.isNotEmpty ? item.detailUrl : item.originUrl,
        magnet: item.magnetLink,
        infohash: item.infohash,
      );
      if (u.isNotEmpty) {
        final idx = gridItems.indexWhere((e) => e.id == item.id);
        if (idx >= 0) {
          gridItems[idx] = gridItems[idx].copyWith(torrentUrl: u);
        }
        return u;
      }
    } catch (_) {}
    return '';
  }

  Future<MagnetDetail> loadMagnetDetail(ExternalMediaItem item) async {
    final url = item.detailUrl.isNotEmpty ? item.detailUrl : item.originUrl;
    if (url.isEmpty) return const MagnetDetail(images: [], magnets: []);
    try {
      return await ExternalMediaApiService.instance.magnetDetail(
        url: url,
        magnet: item.magnetLink,
        infohash: item.infohash,
      );
    } catch (_) {
      return const MagnetDetail(images: [], magnets: []);
    }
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
    _shortPreloadTimer?.cancel();
    super.onClose();
  }

  // ---------- 分区网格（无限滚动） ----------

  Future<void> switchZone(String zone, {String sourceFilter = ''}) async {
    final filterId = _parseSourceFilter(sourceFilter);
    if (activeZone.value == zone && _gridSourceId == filterId && gridItems.isNotEmpty) return;
    activeZone.value = zone;
    _gridSourceId = filterId;
    if (zone == ExternalZone.magnet) {
      // 进入磁力区：补齐磁力站源行（有源才可以在底部顺序/随机继续拉）
      if (magnetSource.value.isEmpty) await loadMagnetSource();
      await ensureMagnetSource();
    }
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
      } else {
        gridHasMore.value = false;
      }
    } finally {
      if (seq == _gridReqSeq) gridLoading.value = false;
    }
  }

  /// 短视频区按播放位置向下预取：每次把当前位置起的 10 条交给服务端缓存 short 分区。
  /// 普通视频区不预取视频（封面由图片代理缓存，视频只在播放时边看边缓存）。
  void scheduleShortFeedPreload(int index, List<Map<String, dynamic>> playlist) {
    if (playlist.isEmpty) return;
    final start = index.clamp(0, playlist.length - 1);
    final targets = <Map<String, String>>[];
    for (var i = start; i < playlist.length && targets.length < shortPreloadWindow; i++) {
      final item = playlist[i];
      if (item['externalPreloadZone']?.toString() != ExternalZone.short) continue;
      final url = (item['externalPreloadUrl'] ?? '').toString().trim();
      if (url.isEmpty) continue;
      targets.add(<String, String>{
        'url': url,
        'ref': (item['externalPreloadRef'] ?? '').toString(),
      });
    }
    if (targets.isEmpty) return;
    final key = targets.map((t) => t['url']).join('|');
    if (key == _shortPreloadLastKey) return;
    _shortPreloadTimer?.cancel();
    _shortPreloadTimer = Timer(const Duration(milliseconds: 250), () {
      if (key == _shortPreloadLastKey) return;
      _shortPreloadLastKey = key;
      unawaited(
        ExternalMediaApiService.instance
            .preloadShort(targets)
            .catchError((_) {}),
      );
    });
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

  /// 转成播放器条目：外链播放地址统一走服务端流代理（剥离内嵌凭据 / 重写 m3u8 / 补 CORS 与 Referer）；
  /// 外链视频/短视频都启用服务端磁盘缓存，按分区落盘（short / video），播放即预缓存、回看秒开。
  Map<String, dynamic> _toPlayItem(ExternalMediaItem item) {
    final raw = item.toPlayItem();
    final path = (raw['path'] ?? '').toString();
    final isShort = item.zone == ExternalZone.short;
    final referer = item.isPage ? item.url : '';
    raw['path'] = ExternalMediaApiService.instance.streamProxyUrl(
      path,
      referer: referer,
      cache: true,
      zone: isShort ? 'short' : 'video',
    );
    // 仅短视频区带按位置窗口预取信息；普通视频区不预取整条（看才缓存）
    if (isShort) {
      raw['externalPreloadZone'] = ExternalZone.short;
      raw['externalPreloadUrl'] = path;
      raw['externalPreloadRef'] = referer;
    }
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
  final Map<int, void Function(ExternalPageImages)> _imageStreamListeners = {};
  final Set<int> _imageStreamRunning = <int>{};

  /// 已解析并缓存过的图集图片（不发请求），用于点击时立即打开图片浏览。
  ExternalPageImages? cachedItemImages(int id) => _imageCache[id];

  ExternalPageImages _applyItemImages(ExternalMediaItem item, ExternalPageImages res) {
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

  /// 渐进式加载某条外链图集的图片：服务端边解析边写库，客户端轮询拿到新增图片后立即回调；
  /// 同一图集只跑一个轮询任务，打开图集时注册/替换最新回调即可接管后续增量结果。
  Future<ExternalPageImages?> streamItemImages(
    ExternalMediaItem item, {
    bool refresh = false,
    void Function(ExternalPageImages res)? onUpdate,
  }) async {
    final id = item.id;
    if (onUpdate != null) _imageStreamListeners[id] = onUpdate;
    final cached = _imageCache[id];
    if (cached != null && onUpdate != null && !refresh) {
      try { onUpdate(cached); } catch (_) {}
    }
    if (_imageStreamRunning.contains(id) && !refresh) {
      while (_imageStreamRunning.contains(id)) {
        await Future<void>.delayed(const Duration(milliseconds: 150));
      }
      return _imageCache[id];
    }
    _imageStreamRunning.add(id);
    ExternalPageImages? latest = cached;
    try {
      var first = true;
      final deadline = DateTime.now().add(const Duration(minutes: 8));
      while (DateTime.now().isBefore(deadline)) {
        final res = await ExternalMediaApiService.instance.fetchImages(
          id,
          refresh: first && refresh,
          stream: true,
          poll: !first,
        );
        first = false;
        if (res == null) break;
        latest = _applyItemImages(item, res);
        final listener = _imageStreamListeners[id];
        if (listener != null) {
          try { listener(res); } catch (_) {}
        }
        if (!res.parsing) break;
        await Future<void>.delayed(const Duration(milliseconds: 350));
      }
    } catch (_) {
      // 网络失败保留已拿到的部分图片
    } finally {
      _imageStreamRunning.remove(id);
      _imageStreamListeners.remove(id);
    }
    return latest;
  }

  /// 获取某条外链里的图片（网页图集 / 直链图片），带内存缓存；refresh=true 重新抓取解析。
  Future<ExternalPageImages?> loadItemImages(
    ExternalMediaItem item, {
    bool refresh = false,
  }) async {
    final cached = _imageCache[item.id];
    if (!refresh && cached != null && cached.images.isNotEmpty) return cached;
    final res = await ExternalMediaApiService.instance.fetchImages(item.id, refresh: refresh);
    if (res == null) return cached;
    return _applyItemImages(item, res);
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
      final isBackgroundSync = res['syncing'] == true && sid > 0;
      if (isBackgroundSync) {
        // 服务端已保存源并转入后台解析：轮询增量刷新，解析一条显示一条
        unawaited(_pollBackgroundSync(sid));
      } else if (sid > 0 && (res['total'] ?? 0) == 0) {
        // 首次同步没解析出任何内容（站点临时被盾/网络抖动/代理异常）：自动再重试一次，
        // 避免一次失败后源一直空着、整天看不到内容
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

  final Set<int> _bgSyncPolling = <int>{};

  /// 后台解析轮询：源 sync_status=3 期间每 ~1s 拉一次新条目，解析完立即显示。
  Future<void> _pollBackgroundSync(int sourceId) async {
    if (!_bgSyncPolling.add(sourceId)) return;
    syncingSources.value = true;
    try {
      final deadline = DateTime.now().add(const Duration(minutes: 10));
      var ticks = 0;
      while (DateTime.now().isBefore(deadline)) {
        await Future<void>.delayed(const Duration(milliseconds: 800));
        ticks++;
        var finished = false;
        try {
          final latest = await ExternalMediaApiService.instance.sources();
          sources.assignAll(latest);
          final matched = latest.where((s) => s.id == sourceId).toList();
          if (matched.isEmpty) {
            finished = true;
          } else if (matched.first.syncStatus != 3) {
            finished = true;
          }
        } catch (_) {}
        // 每 2 个周期（约 1.6s）合并一次新增条目；结束时再补一次
        if (ticks % 2 == 0 || finished) {
          await refreshGridIncremental();
        }
        if (finished) break;
      }
      await refreshGridIncremental();
    } finally {
      _bgSyncPolling.remove(sourceId);
      if (_bgSyncPolling.isEmpty) syncingSources.value = false;
    }
  }

  /// 轻量增量刷新当前网格：不闪 loading、不清空已有条目，只把新解析出的条目插到最前。
  Future<void> refreshGridIncremental() async {
    final seq = _gridReqSeq;
    try {
      final zone = activeZone.value == ExternalZone.all ? '' : activeZone.value;
      final page = await ExternalMediaApiService.instance.listPaged(
        offset: 0,
        limit: pageSize,
        zone: zone,
        sourceId: _gridSourceId,
      );
      if (page.failed || seq != _gridReqSeq) return;
      final existingIds = gridItems.map((e) => e.id).toSet();
      final fresh = page.items.where((e) => !existingIds.contains(e.id)).toList();
      if (fresh.isNotEmpty) {
        gridItems.insertAll(0, fresh);
        gridTotal.value = page.total;
      } else if (gridItems.isEmpty && page.items.isNotEmpty) {
        gridItems.addAll(page.items);
        gridTotal.value = page.total;
      } else if (page.total != gridTotal.value &&
          gridItems.length <= pageSize) {
        // 首屏范围内有条目被更新（封面/标题补齐）或总数变化：整体替换首屏
        gridItems.assignAll(page.items);
        gridTotal.value = page.total;
      }
    } catch (_) {}
  }

  /// 同步拉到新内容后的增量合并：保留网格里已加载的条目（不清空、不把滚动位置顶回顶部），
  /// 按当前过滤从最新一条起补拉到「旧长度 + 新增数」，让列表真正变长、可以继续往下滚。
  /// 用于底部自动拉取：若像首屏刷新那样只留 20 条，用户停在底部会永远只看到一屏就"停住"。
  Future<void> _mergeSyncedItems(int addedHint) async {
    final seq = _gridReqSeq;
    final zone = activeZone.value == ExternalZone.all ? '' : activeZone.value;
    final keep = gridItems.length;
    final target = keep + (addedHint > 0 ? addedHint : pageSize);
    const int chunk = 50; // 服务端单页上限
    final fetched = <ExternalMediaItem>[];
    var total = gridTotal.value;
    var hasMore = false;
    while (true) {
      final need = target - fetched.length;
      final limit = need > chunk ? chunk : (need > 0 ? need : chunk);
      final page = await ExternalMediaApiService.instance.listPaged(
        offset: fetched.length,
        limit: limit,
        zone: zone,
        sourceId: _gridSourceId,
      );
      if (seq != _gridReqSeq) return;
      if (page.failed) break;
      fetched.addAll(page.items);
      total = page.total;
      hasMore = page.hasMore;
      if (page.items.isEmpty || !hasMore || fetched.length >= target) break;
    }
    if (fetched.isEmpty) return;
    gridItems.assignAll(fetched);
    _gridOffset = fetched.length;
    gridHasMore.value = hasMore;
    gridTotal.value = total;
  }

  /// 底部持续拉取专用：新同步入库的条目 id 最大（在「最新在前」的库里排最前），
  /// 但用户正停在列表底部，所以不能像首屏刷新那样把新条目顶到最上面（用户看不到），
  /// 而是把新增条目取出来**追加到网格末尾**，让用户继续往下滚就能看到刚拉到的内容。
  /// 顶部新插入 N 行会让 offset 分页基准整体后移，_gridOffset 同步平移 N，
  /// 保证后续 loadMoreGrid 的 offset 仍然指向已加载窗口之后的下一行。
  Future<void> _appendSyncedItems(int addedHint) async {
    if (addedHint <= 0) return;
    final seq = _gridReqSeq;
    final zone = activeZone.value == ExternalZone.all ? '' : activeZone.value;
    final known = gridItems.map((e) => e.id).toSet();
    final fresh = <ExternalMediaItem>[];
    var scanned = 0;
    var total = gridTotal.value;
    const int chunk = 50;
    // 多扫 20 条余量：同步期间可能有并发导入/更新，确保把此次新增全部取到
    final cap = addedHint + 20;
    while (scanned < cap) {
      final remain = cap - scanned;
      final limit = remain > chunk ? chunk : remain;
      final page = await ExternalMediaApiService.instance.listPaged(
        offset: scanned,
        limit: limit,
        zone: zone,
        sourceId: _gridSourceId,
      );
      if (seq != _gridReqSeq) return;
      if (page.failed) break;
      for (final it in page.items) {
        if (known.add(it.id)) fresh.add(it);
      }
      scanned += page.items.length;
      total = page.total;
      if (page.items.isEmpty || !page.hasMore) break;
    }
    if (fresh.isEmpty) return;
    gridItems.addAll(fresh);
    _gridOffset += fresh.length;
    gridTotal.value = total > gridItems.length ? total : gridItems.length;
    gridHasMore.value = _gridOffset < gridTotal.value;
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
  Future<Map<String, dynamic>> syncRandomBatch(int? sourceFilterId, {bool appendBottom = false}) async {
    if (syncingSources.value) return {'added': 0, 'pages': <int>[]};
    syncingSources.value = true;
    var totalAdded = 0;
    final pages = <int>[];
    try {
      // 磁力区没有显式选择源时，先补齐磁力站源行，保证有可同步的目标源
      if (activeZone.value == ExternalZone.magnet && (sourceFilterId == null || sourceFilterId <= 0)) {
        await ensureMagnetSource();
      }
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
      // 补齐源行后可能仍为空（未保存磁力站地址）：直接返回，不当作"拉取到底"反复重试
      if (targets.isEmpty) return {'added': 0, 'pages': <int>[]};
      await _runParallel(targets, 3, (t) async {
        final res = await ExternalMediaApiService.instance.syncSourceRandom(t.id);
        if (res['ok'] == true) {
          totalAdded += (res['added'] is int) ? res['added'] as int : 0;
          final p = (res['page'] is int) ? res['page'] as int : 0;
          if (p > 0) pages.add(p);
        }
      });
      if (totalAdded > 0) {
        await Future.wait([
          loadSources(),
          // 底部持续拉取时把新内容追加到列表末尾，用户往下滚就能看到
          (appendBottom && activeZone.value == ExternalZone.magnet)
              ? _appendSyncedItems(totalAdded)
              : _mergeSyncedItems(totalAdded),
        ]);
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
  Future<int> syncOrderBatch(int? sourceFilterId, {bool appendBottom = false}) async {
    if (syncingSources.value) return 0;
    syncingSources.value = true;
    var totalAdded = 0;
    try {
      if (activeZone.value == ExternalZone.magnet && (sourceFilterId == null || sourceFilterId <= 0)) {
        await ensureMagnetSource();
      }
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
      if (targets.isEmpty) return 0;
      await _runParallel(targets, 3, (t) async {
        final res = await ExternalMediaApiService.instance.syncSourceNext(t.id);
        if (res['ok'] == true) {
          totalAdded += (res['added'] is int) ? res['added'] as int : 0;
        }
      });
      if (totalAdded > 0) {
        await Future.wait([
          loadSources(),
          // 底部持续拉取时把新内容追加到列表末尾，用户往下滚就能看到
          (appendBottom && activeZone.value == ExternalZone.magnet)
              ? _appendSyncedItems(totalAdded)
              : _mergeSyncedItems(totalAdded),
        ]);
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

  // ---------- 统一缓存根 ----------

  /// 统一缓存根当前值（缩略图/图片/视频/短视频/磁力全走这里）
  final RxString cacheRoot = ''.obs;
  /// 各分区占用：zone -> {dir, bytes, files}
  final RxMap<String, Map<String, dynamic>> cacheZones = <String, Map<String, dynamic>>{}.obs;

  Future<void> loadCacheRoot() async {
    final info = await ExternalMediaApiService.instance.cacheRootInfo();
    cacheRoot.value = (info['root'] ?? '').toString();
    final zones = info['zones'];
    if (zones is Map) {
      cacheZones.clear();
      zones.forEach((k, v) {
        if (v is Map) {
          cacheZones[k.toString()] = Map<String, dynamic>.from(v);
        }
      });
      cacheZones.refresh();
    }
  }

  Future<bool> setCacheRoot(String root) async {
    final saved = await ExternalMediaApiService.instance.setCacheRoot(root);
    if (saved.isNotEmpty || root.trim().isEmpty) {
      cacheRoot.value = saved;
      await loadCacheRoot();
      return true;
    }
    return false;
  }

  /// 清理缓存并刷新占用；返回服务端统计 {deleted, failed, remaining}，空 Map 表示失败
  Future<Map<String, dynamic>> clearCache({String zone = ''}) async {
    final res = await ExternalMediaApiService.instance.clearCache(zone: zone);
    if (res.isNotEmpty) await loadCacheRoot();
    return res;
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

  final RxSet<int> _activeDownloadIds = <int>{}.obs;

  bool isDownloadingById(int id) => _activeDownloadIds.contains(id);

  /// 按条目 id 下载到 NAS（播放器外链短视频下载按钮用）：启动后台任务并轮询至完成。
  Future<Map<String, dynamic>> downloadExternalById(int id) async {
    if (id <= 0) return {'ok': false, 'path': '', 'count': 0};
    if (_activeDownloadIds.contains(id)) {
      return {'ok': false, 'path': '', 'count': 0, 'busy': true};
    }
    _activeDownloadIds.add(id);
    _notifyDownloadChanged();
    DownloadTask? lastTask;
    try {
      final task = await ExternalMediaApiService.instance.startDownloadItem(id);
      if (task == null) return {'ok': false, 'path': '', 'count': 0};
      lastTask = task;
      activeDownloadTasks[id] = task;
      _notifyDownloadChanged();
      DownloadTask finalTask = task;
      if (!finalTask.isDone) {
        finalTask = await _pollTaskUntilDone(
              task.id,
              onUpdate: (t) {
                lastTask = t;
                activeDownloadTasks[id] = t;
                _notifyDownloadChanged();
              },
            ) ??
            task;
      }
      lastTask = finalTask;
      activeDownloadTasks[id] = finalTask;
      _notifyDownloadChanged();
      final ok = finalTask.ok;
      final path = finalTask.path;
      if (ok) {
        final idx = gridItems.indexWhere((e) => e.id == id);
        if (idx >= 0) {
          gridItems[idx] = gridItems[idx].copyWith(
            downloadStatus: 2,
            localPath: path,
          );
        }
      }
      return {
        'ok': ok,
        'path': path,
        'count': finalTask.count,
        'message': finalTask.message,
      };
    } catch (e) {
      return {'ok': false, 'path': '', 'count': 0, 'message': e.toString()};
    } finally {
      _activeDownloadIds.remove(id);
      _notifyDownloadChanged();
      if (lastTask?.isDone != true) {
        activeDownloadTasks.remove(id);
        _notifyDownloadChanged();
      } else {
        Future<void>.delayed(const Duration(seconds: 3), () {
          final cur = activeDownloadTasks[id];
          if (cur != null && cur.isDone) {
            activeDownloadTasks.remove(id);
            _notifyDownloadChanged();
          }
        });
      }
    }
  }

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

  Future<DownloadTask?> _pollTaskUntilDone(
    String id, {
    void Function(DownloadTask)? onUpdate,
  }) async {
    var missing = 0;
    for (var i = 0; i < 3600; i++) {
      await Future<void>.delayed(const Duration(milliseconds: 900));
      DownloadTask? t;
      try {
        t = await ExternalMediaApiService.instance.downloadTask(id);
      } catch (_) {
        t = null;
      }
      if (t == null) {
        // 任务查询连续失败/404 不再傻等 54 分钟，避免按钮一直转圈没有任何反馈
        if (++missing >= 20) return null;
        continue;
      }
      missing = 0;
      downloadTask.value = t;
      onUpdate?.call(t);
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
