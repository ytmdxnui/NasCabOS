import 'package:get/get.dart';
import '../../video/feed/controller/random_feed_orientation.dart';
import '../../video/feed/service/video_feed_api_service.dart';
import '../../video_player/views/app_components/app_video_feed_tab_bar.dart';
import '../models/short_video_tag.dart';
import '../service/short_video_tag_api_service.dart';

/// 单个标签（含内置的全部/喜爱）的随机刷会话：
/// 维护本标签已推送集合与是否还有更多。
class _TagFeedSession {
  _TagFeedSession({
    required this.tabId,
    this.folders,
    this.favoriteOnly = false,
  });

  final String tabId;

  /// 自定义标签对应的文件夹；内置标签为 null（按全部/喜爱范围过滤）
  final List<String>? folders;

  /// 是否只推当前用户标记为喜爱的视频
  final bool favoriteOnly;

  final Set<int> excludeIds = <int>{};
  bool hasMore = true;

  bool get canFetch => hasMore;

  void reset() {
    excludeIds.clear();
    hasMore = true;
  }
}

/// 多标签短视频 App 的核心控制器：
/// - 管理标签配置（内置全部/喜爱 + 自定义标签增删改查）
/// - 维护每个标签独立的随机刷会话
/// - 提供播放器所需的 preparePlaylist / loadMore / onFeedTabTap
class ShortVideoFeedController extends GetxController {
  static ShortVideoFeedController get instance =>
      Get.isRegistered<ShortVideoFeedController>()
      ? Get.find<ShortVideoFeedController>()
      : Get.put(ShortVideoFeedController());

  static const int pageSize = 20;

  /// 自定义标签（保存在服务端）
  final RxList<ShortVideoTag> tags = <ShortVideoTag>[].obs;

  /// 「喜爱」标签开关（保存在服务端）；「全部」恒定存在
  final RxBool favoriteEnabled = false.obs;

  /// 当前激活标签：默认「全部」
  final RxString activeTagId = ShortVideoTabs.all.obs;

  final RxBool loadingTags = false.obs;
  final RxBool savingTags = false.obs;

  /// 首次配置是否已拉取完成（完成前 UI 显示加载态）
  final RxBool configLoaded = false.obs;

  final Map<String, _TagFeedSession> _sessions = <String, _TagFeedSession>{};

  /// 当前随机刷方向：横屏只推横屏分辨率，竖屏只推竖屏分辨率。
  bool _landscape = RandomFeedOrientation.defaultLandscape;

  bool get hasTags => tags.isNotEmpty;

  /// 播放器顶部标签顺序：全部 → 喜爱（开启时）→ 自定义标签
  List<FeedTabItem> get playerTabs {
    final list = <FeedTabItem>[
      FeedTabItem(id: ShortVideoTabs.all, label: 'short_video_tab_all'.tr),
    ];
    if (favoriteEnabled.value) {
      list.add(
        FeedTabItem(
          id: ShortVideoTabs.favorite,
          label: 'short_video_tab_favorite'.tr,
        ),
      );
    }
    for (final tag in tags) {
      list.add(FeedTabItem(id: tag.id, label: tag.name));
    }
    return list;
  }

  Future<void> loadTags() async {
    if (loadingTags.value) return;
    loadingTags.value = true;
    try {
      final res = await ShortVideoTagApiService.instance.getConfig();
      if (res.success && res.data != null) {
        tags.assignAll(res.data!.tags);
        favoriteEnabled.value = res.data!.favoriteEnabled;
        _syncActiveTag();
      }
    } finally {
      loadingTags.value = false;
      configLoaded.value = true;
    }
  }

  /// 确保当前激活标签仍然有效；无效时回到「全部」。
  void _syncActiveTag() {
    final id = activeTagId.value;
    if (id == ShortVideoTabs.all) return;
    if (id == ShortVideoTabs.favorite) {
      if (favoriteEnabled.value) return;
      activeTagId.value = ShortVideoTabs.all;
      return;
    }
    if (id.isNotEmpty && tags.any((e) => e.id == id)) return;
    activeTagId.value = ShortVideoTabs.all;
  }

  /// 保存整个配置（自定义标签 + 喜爱开关，服务端按用户整体覆盖）
  Future<bool> saveTags() async {
    if (savingTags.value) return false;
    savingTags.value = true;
    try {
      final res = await ShortVideoTagApiService.instance.saveConfig(
        tags: tags.toList(),
        favoriteEnabled: favoriteEnabled.value,
      );
      if (res.success && res.data != null) {
        tags.assignAll(res.data!.tags);
        favoriteEnabled.value = res.data!.favoriteEnabled;
        _syncActiveTag();
        return true;
      }
      return false;
    } finally {
      savingTags.value = false;
    }
  }

  /// 开启/关闭「喜爱」标签（持久化到服务端）
  Future<bool> setFavoriteEnabled(bool enabled) async {
    if (favoriteEnabled.value == enabled) return true;
    final prev = favoriteEnabled.value;
    favoriteEnabled.value = enabled;
    final ok = await saveTags();
    if (!ok) {
      favoriteEnabled.value = prev;
      return false;
    }
    if (!enabled) {
      _sessions.remove(ShortVideoTabs.favorite);
      if (activeTagId.value == ShortVideoTabs.favorite) {
        activeTagId.value = ShortVideoTabs.all;
      }
    }
    return true;
  }

  /// 自定义标签名是否已被占用（忽略首尾空白与大小写）。
  bool isTagNameTaken(String name, {String? excludeId}) {
    final key = name.trim().toLowerCase();
    if (key.isEmpty) return false;
    return tags.any(
      (e) =>
          e.id != excludeId && e.name.trim().toLowerCase() == key,
    );
  }

  Future<bool> addTag(String name, List<String> folders) async {
    final trimmed = name.trim();
    if (trimmed.isEmpty || folders.isEmpty) return false;
    if (isTagNameTaken(trimmed)) return false;
    final uniqueFolders = <String>[];
    for (final f in folders) {
      final p = f.trim();
      if (p.isNotEmpty && !uniqueFolders.contains(p)) uniqueFolders.add(p);
    }
    if (uniqueFolders.isEmpty) return false;
    final tag = ShortVideoTag(
      id: 'tag_${DateTime.now().microsecondsSinceEpoch}',
      name: trimmed,
      folders: uniqueFolders,
    );
    tags.add(tag);
    final ok = await saveTags();
    if (!ok) {
      tags.removeWhere((e) => e.id == tag.id);
      _syncActiveTag();
    }
    return ok;
  }

  Future<bool> updateTag(
    String id, {
    String? name,
    List<String>? folders,
  }) async {
    final idx = tags.indexWhere((e) => e.id == id);
    if (idx < 0) return false;
    final prev = tags[idx];
    final rawName = name ?? prev.name;
    final nextName = rawName.trim().isEmpty ? prev.name : rawName.trim();
    if (isTagNameTaken(nextName, excludeId: id)) return false;
    final nextFolders = <String>[];
    if (folders != null) {
      for (final f in folders) {
        final p = f.trim();
        if (p.isNotEmpty && !nextFolders.contains(p)) nextFolders.add(p);
      }
    }
    tags[idx] = prev.copyWith(
      name: nextName,
      folders: folders == null ? prev.folders : nextFolders,
    );
    _sessions.remove(id);
    final ok = await saveTags();
    if (!ok) {
      tags[idx] = prev;
      _syncActiveTag();
    }
    return ok;
  }

  Future<bool> deleteTag(String id) async {
    final idx = tags.indexWhere((e) => e.id == id);
    if (idx < 0) return false;
    final removed = tags.removeAt(idx);
    _sessions.remove(id);
    final ok = await saveTags();
    if (!ok) {
      tags.insert(idx, removed);
      _syncActiveTag();
    } else if (activeTagId.value == id) {
      activeTagId.value = ShortVideoTabs.all;
    }
    return ok;
  }

  bool _isPlayableTab(String tabId) {
    if (tabId == ShortVideoTabs.all) return true;
    if (tabId == ShortVideoTabs.favorite) return favoriteEnabled.value;
    final found = tags.where((e) => e.id == tabId).toList();
    return found.isNotEmpty && found.first.folders.isNotEmpty;
  }

  _TagFeedSession _sessionFor(String tabId) {
    final existing = _sessions[tabId];
    if (existing != null) return existing;
    _TagFeedSession session;
    if (tabId == ShortVideoTabs.all) {
      session = _TagFeedSession(tabId: tabId);
    } else if (tabId == ShortVideoTabs.favorite) {
      session = _TagFeedSession(tabId: tabId, favoriteOnly: true);
    } else {
      final found = tags.where((e) => e.id == tabId).toList();
      session = _TagFeedSession(
        tabId: tabId,
        folders: found.isEmpty ? const <String>[] : found.first.folders,
      );
    }
    _sessions[tabId] = session;
    return session;
  }

  /// 拉取指定标签的一页随机视频
  Future<List<Map<String, dynamic>>> _fetch(_TagFeedSession session) async {
    if (!_isPlayableTab(session.tabId)) return const [];
    if (!session.canFetch) return const [];
    try {
      for (var attempt = 0; attempt < 2; attempt++) {
        final page = await VideoFeedApiService.instance.getFeed(
          limit: pageSize,
          excludeIds: session.excludeIds.toList(growable: false),
          folderPaths: session.folders ?? const [],
          favoriteOnly: session.favoriteOnly,
          orientation: RandomFeedOrientation.param(_landscape),
        );
        if (page.resetExcludes) session.excludeIds.clear();
        if (page.failed) return const [];

        final items = <Map<String, dynamic>>[];
        for (final item in page.items) {
          final indexId = (item['indexId'] as int?) ?? 0;
          if (indexId > 0) {
            if (session.excludeIds.contains(indexId)) continue;
            session.excludeIds.add(indexId);
          }
          items.add(item);
        }
        if (items.isNotEmpty) {
          session.hasMore = true;
          return items;
        }
        session.excludeIds.clear();
      }
      return const [];
    } catch (_) {
      return const [];
    }
  }

  /// 从某个标签开始刷：重置该标签会话并拉首屏。
  /// [resetOrientation] 只在从 App 首页重新开刷时为 true，换标签时保持当前方向。
  Future<List<Map<String, dynamic>>> preparePlaylist(
    String tabId, {
    bool resetOrientation = false,
  }) async {
    if (!_isPlayableTab(tabId)) return const [];
    if (resetOrientation) {
      _landscape = RandomFeedOrientation.defaultLandscape;
    }
    final session = _sessionFor(tabId);
    session.reset();
    final items = await _fetch(session);
    // 只有拿到可播列表才切换激活标签，避免空标签导致高亮与播放内容不一致
    if (items.isNotEmpty) activeTagId.value = tabId;
    return items;
  }

  /// 播放器列表末尾续拉：始终使用当前激活标签的会话
  Future<List<Map<String, dynamic>>> loadMore() async {
    final tabId = activeTagId.value;
    if (!_isPlayableTab(tabId)) return const [];
    return _fetch(_sessionFor(tabId));
  }

  /// 播放器中点击标签切换播放源（含全部/喜爱/自定义）：换到目标标签并拉首屏
  Future<List<Map<String, dynamic>>?> onFeedTabTap(String tabId) async {
    final items = await preparePlaylist(tabId);
    return items.isEmpty ? null : items;
  }

  /// 播放器横竖切换：更新方向并重置当前标签会话，
  /// 重新拉一批匹配分辨率的视频，由播放器从第一条重新播放。
  Future<List<Map<String, dynamic>>?> resetForOrientation(
    bool landscape,
  ) async {
    if (_landscape == landscape) return null;
    _landscape = landscape;
    final tabId = activeTagId.value;
    if (!_isPlayableTab(tabId)) return null;
    final session = _sessionFor(tabId);
    session.reset();
    final items = await _fetch(session);
    return items.isEmpty ? null : items;
  }
}
