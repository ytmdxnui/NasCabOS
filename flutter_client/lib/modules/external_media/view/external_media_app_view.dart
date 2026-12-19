import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:get/get.dart';
import '../../../core/routes/app_routes.dart';
import '../../../utils/dialog_util.dart';
import '../../../utils/toast_util.dart';
import '../controller/external_media_controller.dart';
import '../../../utils/device_utils.dart';
import '../../base/components/custom_extended_image.dart';
import '../../gallery/controllers/custom_gallery_controller.dart';
import '../../gallery/views/custom_gallery.dart';
import '../../files/views/folder_picker_dialog.dart';
import '../../home/views/pc_home_controller.dart';
import '../models/external_media_item.dart';
import '../service/external_media_api_service.dart';
import '../../libtorrent/controller/libtorrent_controller.dart';
import '../../libtorrent/utils/lt_format.dart';
import '../../libtorrent/utils/lt_prepare.dart';

/// 独立的内置 App：外链媒体（自有/公开直链）。
/// 分「视频 / 短视频 / 图片」三区 + 「全部」聚合，无限滚动集中展示，
/// 支持多源配置、播放时下载、喜爱整包下载到 NAS。
class ExternalMediaAppView extends StatefulWidget {
  const ExternalMediaAppView({super.key});

  @override
  State<ExternalMediaAppView> createState() => _ExternalMediaAppViewState();
}

class _ExternalMediaAppViewState extends State<ExternalMediaAppView>
    with SingleTickerProviderStateMixin {
  final ExternalMediaController ctrl = ExternalMediaController.instance;
  final TextEditingController _input = TextEditingController();
  final ScrollController _scroll = ScrollController();
  /// 磁力搜索栏文本（与磁力站地址持久化在 controller）
  final TextEditingController _magnetSearchCtrl = TextEditingController();
  int _sourceFilterId = 0;
  /// 图集后台解析序号：用户连续点开不同条目时只应用最后一次解析结果
  int _galleryLoadSeq = 0;
  /// 短视频区进入刷流播放器的防重入标记
  bool _shortFeedOpening = false;
  /// 网格卡片正在下载（后台任务进行中）的条目 id，用于按钮显示转圈与防重复点击
  final Set<int> _downloadingIds = <int>{};
  /// 图集浏览里正在下载单张图片的 URL，防重复点击
  final Set<String> _galleryDownloadingUrls = <String>{};
  /// 磁力「解析→选文件→开始下载」流程防重入：进行中忽略后续点击，
  /// 避免快速连点连续弹出多个解析/选文件界面（含详情面板先关再弹的竞态）。
  bool _magnetBusy = false;

  /// 打开图集后的后台图片预加载队列：按解析顺序把整本图集缓存下来，翻页即显
  final List<String> _galleryPreloadQueue = <String>[];
  final Set<String> _galleryPreloadQueued = <String>{};
  int _galleryPreloadActive = 0;
  static const int _galleryPreloadConcurrency = 10;

  /// 顶部标签：视频 / 短视频 / 图片 / 磁力（与 Controller 的 activeZone 同步）
  static const List<String> _tabZones = [
    ExternalZone.video,
    ExternalZone.short,
    ExternalZone.image,
    ExternalZone.magnet,
  ];
  late final TabController _tabController;

  String _imgUrl(String url, {String referer = ''}) =>
      ExternalMediaApiService.instance.imageProxyUrl(url, referer: referer);

  @override
  void initState() {
    super.initState();
    _scroll.addListener(_onScroll);
    final initial = _tabZones.indexOf(ctrl.activeZone.value);
    _tabController = TabController(
      length: _tabZones.length,
      vsync: this,
      initialIndex: initial < 0 ? 0 : initial,
    );
    // 初始就在短视频区（例如上次停留在这里）：直接进入无限刷
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted && ctrl.activeZone.value == ExternalZone.short) {
        unawaited(_startShortFeed());
      }
    });
  }

  bool _bottomSyncing = false;

  void _onScroll() {
    if (!_scroll.hasClients) return;
    final extentAfter = _scroll.position.extentAfter;
    if (extentAfter < 300) {
      unawaited(ctrl.loadMoreGrid(sourceId: _sourceFilterId));
    }
    // 提前一屏开始预取：站点同步一页要 10 秒左右，提前拉让用户滚到底时新内容已经接上
    if (extentAfter < 600) {
      unawaited(_autoSyncAtBottom());
    }
  }

  /// 滚动到底且本地没有更多内容时：自动按当前模式拉新内容
  /// （顺序模式=按站点分页继续往下抓；随机模式=随机选页拉取）。
  /// 磁力区「全部」视角下也能一直拉（磁力站源由服务端按已保存地址自动补齐）；
  /// 其他分区需先选中源/标签。
  /// 只要用户停在底部就一直拉、失败自动重试（4s→8s→12s 退避），拉到的新内容
  /// 追加在列表末尾（用户往下滚就能看到），不会顶到顶部或把列表重置回首屏。
  Future<void> _autoSyncAtBottom() async {
    if (_bottomSyncing) return;
    final zone = ctrl.activeZone.value;
    if (zone == ExternalZone.short) return; // 短视频区有自己的无限刷
    if (_sourceFilterId <= 0 && zone != ExternalZone.magnet) return;
    if (ctrl.gridHasMore.value || ctrl.gridLoading.value) return;
    _bottomSyncing = true;
    if (mounted) setState(() {});
    try {
      var idleRounds = 0;
      while (mounted) {
        if (ctrl.activeZone.value != zone) return; // 切了分区：立即结束
        if (_scroll.hasClients && _scroll.position.extentAfter >= 600) return;
        if (ctrl.gridLoading.value || ctrl.gridHasMore.value) {
          // 本地还有/正在加载更多（滚动触发了 loadMoreGrid）：等它加载完再决定是否拉站点
          await Future.delayed(const Duration(milliseconds: 500));
          continue;
        }
        if (ctrl.syncingSources.value) {
          await Future.delayed(const Duration(seconds: 1));
          continue;
        }
        int added = 0;
        if (ctrl.randomMode.value) {
          final res = await ctrl.syncRandomBatch(_sourceFilterId, appendBottom: true);
          added = (res['added'] is int) ? res['added'] as int : 0;
        } else {
          added = await ctrl.syncOrderBatch(_sourceFilterId, appendBottom: true);
        }
        if (added > 0) {
          idleRounds = 0; // 新内容已追加到列表末尾，用户继续往下滚即可
          await Future.delayed(const Duration(milliseconds: 300));
          continue;
        }
        idleRounds++;
        final secs = (idleRounds < 2) ? 4 : (idleRounds < 4 ? 8 : 12);
        await Future.delayed(Duration(seconds: secs));
      }
    } finally {
      _bottomSyncing = false;
      if (mounted) setState(() {});
    }
  }

  void _onTabTap(int index) {
    final zone = _tabZones[index];
    if (ctrl.activeZone.value == zone) {
      // 已在短视频区：再次点击标签直接开刷
      if (zone == ExternalZone.short) unawaited(_startShortFeed());
      return;
    }
    setState(() => _sourceFilterId = 0);
    unawaited(() async {
      await ctrl.switchZone(zone);
      if (!mounted) return;
      // 磁力区与视频/图片一样：有源/标签则参与网格补偿同步；否则仅显示本地已搜/已同步内容
      await ctrl.autoRecoverIfEmpty(sourceFilterId: 0);
      if (!mounted) return;
      // 短视频区没有网格列表：对齐网站直接进全屏上下滑无限刷
      if (zone == ExternalZone.short) {
        await _startShortFeed();
      }
    }());
  }

  /// 主界面右上角手动刷新：只刷新当前选中的源/标签（按当前模式拉取站点新内容）；
  /// 未选中源/标签时只快速重读本地列表，不做任何站点同步（避免全量刷新拖很久）。
  /// 随机模式=在源的页面范围内随机选页拉新内容；顺序模式=按站点分页继续往下抓。
  Future<void> _manualRefresh() async {
    if (ctrl.gridLoading.value || ctrl.syncingSources.value) return;
    final zone = ctrl.activeZone.value;
    if (_sourceFilterId <= 0 && zone != ExternalZone.magnet) {
      // 没有选中源/标签：无"当前源"可拉，只重读本地库（毫秒级）
      await ctrl.loadGrid(refresh: true);
      if (!mounted) return;
      if (ctrl.activeZone.value == ExternalZone.short) return;
      ToastUtil.show(
        'external_media_refreshed'.trParams({'count': '${ctrl.gridItems.length}'}),
      );
      return;
    }
    if (ctrl.randomMode.value) {
      final res = await ctrl.syncRandomBatch(_sourceFilterId);
      if (!mounted) return;
      if (ctrl.activeZone.value == ExternalZone.short) return;
      final added = (res['added'] is int) ? res['added'] as int : 0;
      final pages = (res['pages'] as List?) ?? const [];
      final pageStr = pages.isEmpty ? '' : ' (${pages.map((p) => 'P$p').join(',')})';
      ToastUtil.show(
        'external_media_random_done'.trParams({'count': '$added', 'pages': pageStr}),
      );
      return;
    }
    final added = await ctrl.syncOrderBatch(_sourceFilterId);
    if (!mounted) return;
    if (ctrl.activeZone.value == ExternalZone.short) return;
    ToastUtil.show(
      'external_media_refreshed'.trParams({'count': '$added'}),
    );
  }

  /// 下拉刷新/空态重试：先拉列表，仍为空则补偿同步失败/未同步的源。
  Future<void> _refreshGrid({bool forceSyncWhenEmpty = false}) async {
    await ctrl.loadGrid(refresh: true, sourceId: _sourceFilterId);
    if (ctrl.gridItems.isEmpty) {
      await ctrl.autoRecoverIfEmpty(
        sourceFilterId: _sourceFilterId,
        force: forceSyncWhenEmpty,
      );
    }
  }

  @override
  void dispose() {
    _tabController.dispose();
    _scroll.removeListener(_onScroll);
    _scroll.dispose();
    _input.dispose();
    _magnetSearchCtrl.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Scaffold(
      appBar: AppBar(
        title: Text('external_media_title'.tr),
        leading: IconButton(
          icon: const Icon(Icons.arrow_back),
          onPressed: () => AppRoutes.toHome(),
        ),
        actions: [
          Obx(() => IconButton(
                icon: Icon(ctrl.randomMode.value
                    ? Icons.shuffle
                    : Icons.format_list_numbered),
                tooltip: ctrl.randomMode.value
                    ? 'external_media_mode_random'.tr
                    : 'external_media_mode_order'.tr,
                onPressed: () {
                  ctrl.randomMode.value = !ctrl.randomMode.value;
                  ToastUtil.show((ctrl.randomMode.value
                          ? 'external_media_mode_random_on'
                          : 'external_media_mode_order_on')
                      .tr);
                },
              )),
          Obx(() => IconButton(
                // 同步进行中立即显示转圈并禁点，给出明确"正在刷新"反馈
                icon: ctrl.syncingSources.value
                    ? const SizedBox(
                        width: 20,
                        height: 20,
                        child: CircularProgressIndicator(strokeWidth: 2.4),
                      )
                    : const Icon(Icons.refresh),
                tooltip: 'refresh'.tr,
                onPressed: ctrl.syncingSources.value
                    ? null
                    : () => unawaited(_manualRefresh()),
              )),
          IconButton(
            icon: const Icon(Icons.settings_outlined),
            tooltip: 'external_media_settings'.tr,
            onPressed: _openSettingsSheet,
          ),
        ],
        bottom: PreferredSize(
          preferredSize: const Size.fromHeight(48),
          child: SizedBox(
            height: 48,
            child: Row(
              children: [
                Expanded(
                  child: TabBar(
                    controller: _tabController,
                    isScrollable: true,
                    tabAlignment: TabAlignment.start,
                    onTap: _onTabTap,
                    tabs: [
                      Tab(
                        child: Row(mainAxisSize: MainAxisSize.min, children: [
                          const Icon(Icons.movie_outlined, size: 16),
                          const SizedBox(width: 6),
                          Text('external_media_zone_video'.tr),
                        ]),
                      ),
                      Tab(
                        child: Row(mainAxisSize: MainAxisSize.min, children: [
                          const Icon(Icons.smartphone_outlined, size: 16),
                          const SizedBox(width: 6),
                          Text('external_media_zone_short'.tr),
                        ]),
                      ),
                      Tab(
                        child: Row(mainAxisSize: MainAxisSize.min, children: [
                          const Icon(Icons.image_outlined, size: 16),
                          const SizedBox(width: 6),
                          Text('external_media_zone_image'.tr),
                        ]),
                      ),
                      Tab(
                        child: Row(mainAxisSize: MainAxisSize.min, children: [
                          const Icon(Icons.travel_explore, size: 16),
                          const SizedBox(width: 6),
                          Text('external_media_zone_magnet'.tr),
                        ]),
                      ),
                    ],
                  ),
                ),
                _buildCategoryDropdown(theme),
                const SizedBox(width: 4),
              ],
            ),
          ),
        ),
      ),
      body: SafeArea(
        child: Column(
          children: [
            const Divider(height: 1),
            // 保存源/分类标签并解析期间：顶部细进度条，避免用户以为没反应重复点击
            Obx(() => ctrl.savingSource.value
                ? const LinearProgressIndicator(minHeight: 2)
                : const SizedBox(height: 2)),
            // 磁力区：额外提供一个搜索栏（在常态"源+标签网格"之上叠加搜索能力）
            Obx(() => ctrl.activeZone.value == ExternalZone.magnet
                ? _buildMagnetSearchBar(theme)
                : const SizedBox.shrink()),
            Expanded(child: _buildGrid()),
          ],
        ),
      ),
    );
  }

  // ---------- 设置弹窗（接入链接 / 源管理 / 下载） ----------

  void _openSettingsSheet() {
    Get.bottomSheet(
      SafeArea(
        child: Wrap(
          children: [
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 14, 16, 6),
              child: Text('external_media_settings'.tr,
                  style: Theme.of(context).textTheme.titleMedium),
            ),
            ListTile(
              leading: const Icon(Icons.add_link),
              title: Text('external_media_import_title'.tr),
              subtitle: Text('external_media_settings_import_desc'.tr),
              onTap: () {
                Get.back();
                _openImportDialog();
              },
            ),
            ListTile(
              leading: const Icon(Icons.source_outlined),
              title: Text('external_media_sources'.tr),
              subtitle: Text('external_media_sources_desc'.tr),
              onTap: () {
                Get.back();
                _openSourcesDialog();
              },
            ),
            ListTile(
              leading: const Icon(Icons.save_alt),
              title: Text('external_media_download_favorites'.tr),
              onTap: () {
                Get.back();
                _startDownloadFavorites();
              },
            ),
            ListTile(
              leading: const Icon(Icons.folder_outlined),
              title: Text('external_media_download_root'.tr),
              subtitle: Obx(() => Text(
                    ctrl.downloadRoot.value.isEmpty ? '-' : ctrl.downloadRoot.value,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: const TextStyle(fontSize: 12),
                  )),
              onTap: () {
                Get.back();
                unawaited(_editDownloadRoot());
              },
            ),
            ListTile(
              leading: const Icon(Icons.sd_storage_outlined),
              title: Text('external_media_cache_manage'.tr),
              subtitle: Obx(() => Text(
                    ctrl.cacheRoot.value.isEmpty ? '-' : ctrl.cacheRoot.value,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: const TextStyle(fontSize: 12),
                  )),
              onTap: () {
                Get.back();
                unawaited(_openCacheManageDialog());
              },
            ),
            ListTile(
              leading: const Icon(Icons.network_check),
              title: Text('external_media_proxy'.tr),
              subtitle: Obx(() => Text(
                    ctrl.proxySetting.value.isEmpty
                        ? 'external_media_proxy_auto'.tr
                        : ctrl.proxySetting.value,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: const TextStyle(fontSize: 12),
                  )),
              onTap: () {
                Get.back();
                unawaited(_editProxy());
              },
            ),
          ],
        ),
      ),
      backgroundColor: Theme.of(context).scaffoldBackgroundColor,
    );
  }

  // ---------- 分类标签下拉（标签页右侧） ----------

  /// 主界面标签页右侧的分类标签下拉：列出当前分区各源及其下的分类标签，
  /// 点击切换后按对应源/分类标签过滤展示解析内容。
  Widget _buildCategoryDropdown(ThemeData theme) {
    return Obx(() {
      final zone = ctrl.activeZone.value;
      final all = ctrl.tagSourcesOfZone(zone);
      final roots = all.where((s) => s.isRoot).toList();
      final entries = <_CategoryMenuEntry>[];
      for (final root in roots) {
        // 源本身可选（只看该源地址解析出的内容），其下的分类标签各自只看标签地址的内容
        entries.add(_CategoryMenuEntry(id: root.id, label: root.name));
        for (final c in all.where((s) => s.parentId == root.id)) {
          entries.add(_CategoryMenuEntry(id: c.id, label: c.name, child: true));
        }
      }
      String currentLabel = 'external_media_category_all'.tr;
      if (_sourceFilterId > 0) {
        final hit = ctrl.sources.where((s) => s.id == _sourceFilterId);
        if (hit.isNotEmpty) currentLabel = hit.first.name;
      }
      return PopupMenuButton<int>(
        tooltip: '',
        padding: EdgeInsets.zero,
        offset: const Offset(0, 8),
        color: theme.colorScheme.surface,
        onSelected: (id) {
          setState(() => _sourceFilterId = id);
          // 切换源/分类时回到顶部，避免沿用上个过滤的滚动位置
          if (_scroll.hasClients) _scroll.jumpTo(0);
          unawaited(() async {
            await ctrl.loadGrid(refresh: true, sourceId: id);
            await ctrl.autoRecoverIfEmpty(sourceFilterId: id);
            if (!mounted) return;
            // 短视频区切换源/分类后直接按新过滤重开刷流
            if (ctrl.activeZone.value == ExternalZone.short) {
              await _startShortFeed();
            }
          }());
        },
        itemBuilder: (context) => <PopupMenuEntry<int>>[
          PopupMenuItem<int>(
            value: 0,
            height: 40,
            child: Row(
              mainAxisSize: MainAxisSize.min,
              children: [
                Icon(
                  _sourceFilterId == 0 ? Icons.check : Icons.label_outline,
                  size: 16,
                ),
                const SizedBox(width: 8),
                Text('external_media_category_all'.tr),
              ],
            ),
          ),
          if (entries.isEmpty)
            PopupMenuItem<int>(
              value: -1,
              enabled: false,
              height: 36,
              child: Text(
                'external_media_category_none'.tr,
                style: TextStyle(fontSize: 12, color: theme.hintColor),
              ),
            ),
          if (entries.isNotEmpty) const PopupMenuDivider(height: 8),
          ...entries.map((e) => PopupMenuItem<int>(
                value: e.id,
                height: 40,
                child: Row(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    if (e.child) const SizedBox(width: 20),
                    Icon(
                      e.child
                          ? (_sourceFilterId == e.id
                              ? Icons.check
                              : Icons.label_outline)
                          : Icons.folder_outlined,
                      size: 16,
                      color: e.child ? null : theme.hintColor,
                    ),
                    const SizedBox(width: 8),
                    ConstrainedBox(
                      constraints: const BoxConstraints(maxWidth: 180),
                      child: Text(
                        e.label,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: e.child
                            ? null
                            : const TextStyle(fontWeight: FontWeight.w600),
                      ),
                    ),
                    if (_sourceFilterId == e.id && !e.child)
                      const Padding(
                        padding: EdgeInsets.only(left: 6),
                        child: Icon(Icons.check, size: 16),
                      ),
                  ],
                ),
              )),
        ],
        child: Container(
          padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 6),
          decoration: BoxDecoration(
            color: theme.colorScheme.surfaceContainerHighest.withValues(alpha: 0.6),
            borderRadius: BorderRadius.circular(16),
          ),
          child: Row(
            mainAxisSize: MainAxisSize.min,
            children: [
              const Icon(Icons.label_outline, size: 15),
              const SizedBox(width: 4),
              ConstrainedBox(
                constraints: const BoxConstraints(maxWidth: 88),
                child: Text(
                  currentLabel,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: const TextStyle(fontSize: 13),
                ),
              ),
              const Icon(Icons.arrow_drop_down, size: 20),
            ],
          ),
        ),
      );
    });
  }

  // ---------- 磁力搜索栏 ----------

  /// 磁力分区顶部的搜索栏：输入关键词 → 搜索（结果沉淀进磁力网格）+ 保存磁力站地址。
  Widget _buildMagnetSearchBar(ThemeData theme) {
    return Padding(
      padding: const EdgeInsets.fromLTRB(10, 8, 10, 6),
      child: Row(
        children: [
          Expanded(
            child: TextField(
              controller: _magnetSearchCtrl,
              textInputAction: TextInputAction.search,
              onSubmitted: (_) => unawaited(_magnetSearch()),
              decoration: InputDecoration(
                isDense: true,
                prefixIcon: const Icon(Icons.search, size: 18),
                hintText: 'magnet_search_hint'.tr,
                border: const OutlineInputBorder(),
              ),
            ),
          ),
          const SizedBox(width: 8),
          Obx(() => FilledButton.icon(
                onPressed: ctrl.magnetLoading.value ? null : _magnetSearch,
                icon: ctrl.magnetLoading.value
                    ? const SizedBox(
                        width: 16,
                        height: 16,
                        child: CircularProgressIndicator(strokeWidth: 2),
                      )
                    : const Icon(Icons.search, size: 18),
                label: Text('magnet_search_btn'.tr),
              )),
          const SizedBox(width: 6),
          IconButton(
            tooltip: 'magnet_source_hint'.tr,
            icon: const Icon(Icons.dns_outlined),
            onPressed: _editMagnetSource,
          ),
        ],
      ),
    );
  }

  Future<void> _magnetSearch() async {
    final kw = _magnetSearchCtrl.text.trim();
    if (kw.isEmpty) return;
    // 未设置磁力站地址时，先引导填写
    if (ctrl.magnetSource.value.trim().isEmpty) {
      await _editMagnetSource();
      if (!mounted || ctrl.magnetSource.value.trim().isEmpty) return;
    }
    FocusScope.of(context).unfocus();
    await ctrl.searchMagnets(kw);
    if (!mounted) return;
    if (ctrl.magnetEntries.isEmpty) {
      ToastUtil.show(ctrl.magnetError.value == 'magnet_source_missing'
          ? 'magnet_source_missing'.tr
          : 'magnet_no_result'.tr);
    }
  }

  Future<void> _editMagnetSource() async {
    final txtCtrl = TextEditingController(text: ctrl.magnetSource.value);
    final result = await showDialog<String>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: Text('external_media_zone_magnet'.tr),
        content: TextField(
          controller: txtCtrl,
          maxLines: 5,
          minLines: 3,
          keyboardType: TextInputType.multiline,
          decoration: InputDecoration(
            hintText: 'magnet_source_hint'.tr,
            helperText: 'magnet_source_multi_hint'.tr,
            helperMaxLines: 3,
            border: const OutlineInputBorder(),
          ),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(ctx).pop(''),
            child: Text('cancel'.tr),
          ),
          FilledButton(
            onPressed: () => Navigator.of(ctx).pop(txtCtrl.text.trim()),
            child: Text('save'.tr),
          ),
        ],
      ),
    );
    txtCtrl.dispose();
    if (result != null && result.isNotEmpty) {
      await ctrl.saveMagnetSource(result);
      if (mounted) ToastUtil.show('magnet_source_saved'.tr);
    }
  }

  // ---------- 无限滚动网格 ----------

  Widget _buildGrid() {
    return Obx(() {
      // 短视频区：不展示网格列表，直接进入全屏上下滑无限刷（对齐网站播放模式）
      if (ctrl.activeZone.value == ExternalZone.short) {
        return _buildShortFeedLanding();
      }
      if (ctrl.gridLoading.value && ctrl.gridItems.isEmpty) {
        return const Center(child: CircularProgressIndicator());
      }
      if (ctrl.gridItems.isEmpty) {
        final syncing = ctrl.syncingSources.value;
        return Center(
          child: Padding(
            padding: const EdgeInsets.all(32),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                if (syncing)
                  const SizedBox(
                    width: 32,
                    height: 32,
                    child: CircularProgressIndicator(strokeWidth: 3),
                  )
                else
                  Icon(Icons.link_off, size: 48, color: Theme.of(context).hintColor),
                const SizedBox(height: 12),
                Text(
                  syncing ? 'external_media_parsing'.tr : 'external_media_empty'.tr,
                  textAlign: TextAlign.center,
                ),
                const SizedBox(height: 8),
                Text(
                  syncing ? 'external_media_resyncing'.tr : 'external_media_hint'.tr,
                  textAlign: TextAlign.center,
                  style: TextStyle(color: Theme.of(context).hintColor, fontSize: 12),
                ),
                if (!syncing) ...[
                  const SizedBox(height: 14),
                  OutlinedButton.icon(
                    onPressed: () async {
                      if (ctrl.sources.isEmpty) {
                        await ctrl.loadSources();
                      }
                      if (!mounted) return;
                      final hasSource = ctrl.sources.any(
                        (s) => s.zone == ctrl.activeZone.value &&
                            (s.id == _sourceFilterId || s.parentId == _sourceFilterId || _sourceFilterId == 0),
                      );
                      if (!hasSource) {
                        _openSettingsSheet();
                        return;
                      }
                      final added = await ctrl.retrySync(sourceFilterId: _sourceFilterId);
                      if (!mounted) return;
                      ToastUtil.show(added > 0
                          ? 'external_media_source_saved'.trParams({'added': '$added'})
                          : 'external_media_sync_failed'.tr);
                    },
                    icon: const Icon(Icons.refresh, size: 16),
                    label: Text('external_media_resync'.tr),
                  ),
                ],
              ],
            ),
          ),
        );
      }
      final canBottomSync =
          ctrl.activeZone.value == ExternalZone.magnet || _sourceFilterId > 0;
      // 底部状态槽：本地还有更多或正在拉站点时显示转圈；停在底部且可继续拉时显示「加载更多」按钮
      final showFooter = ctrl.gridHasMore.value || _bottomSyncing || canBottomSync;
      final count = ctrl.gridItems.length + (showFooter ? 1 : 0);
      // 固定卡片尺寸：卡片宽高不随窗口/界面放大而放大，空间变大时只增加列数显示更多元素。
      return LayoutBuilder(
        builder: (context, constraints) {
          final available = (constraints.maxWidth - 16).clamp(1.0, double.infinity);
          return RefreshIndicator(
            onRefresh: () => _refreshGrid(forceSyncWhenEmpty: true),
            child: GridView.builder(
              controller: _scroll,
              padding: const EdgeInsets.fromLTRB(8, 8, 8, 80),
              gridDelegate: _fixedGridDelegate(
                availableWidth: available,
                cardWidth: 172,
                cardHeight: 238,
                spacing: 6,
              ),
              itemCount: count,
              itemBuilder: (context, index) {
                if (index >= ctrl.gridItems.length) {
                  return _gridFooter(canBottomSync);
                }
                return _gridCard(ctrl.gridItems[index], index);
              },
            ),
          );
        },
      );
    });
  }

  /// 固定尺寸卡片网格代理：按可用宽度计算能放几列，卡片保持固定宽高。
  /// 窗口/界面放大时列数变多、显示更多元素，而非把卡片整体等比放大。
  SliverGridDelegate _fixedGridDelegate({
    required double availableWidth,
    required double cardWidth,
    required double cardHeight,
    double spacing = 6,
  }) {
    final count = ((availableWidth + spacing) / (cardWidth + spacing))
        .floor()
        .clamp(1, 64);
    return SliverGridDelegateWithFixedCrossAxisCount(
      crossAxisCount: count,
      crossAxisSpacing: spacing,
      mainAxisSpacing: spacing,
      mainAxisExtent: cardHeight,
    );
  }

  /// 网格底部状态槽：加载中转圈 / 拉站点中转圈 / 可继续拉时的「加载更多」按钮（点了立即重试）
  Widget _gridFooter(bool canBottomSync) {
    if (ctrl.gridHasMore.value || _bottomSyncing) {
      return const Center(
        child: SizedBox(
          width: 22,
          height: 22,
          child: CircularProgressIndicator(strokeWidth: 2),
        ),
      );
    }
    if (!canBottomSync) return const SizedBox.shrink();
    return Center(
      child: TextButton.icon(
        onPressed: () => unawaited(_autoSyncAtBottom()),
        icon: const Icon(Icons.refresh, size: 16),
        label: Text('load_more'.tr),
        style: TextButton.styleFrom(
          padding: const EdgeInsets.symmetric(horizontal: 4),
          visualDensity: VisualDensity.compact,
        ),
      ),
    );
  }

  /// 短视频区落地页：无网格列表，自动进入（或点击继续）全屏无限刷。
  Widget _buildShortFeedLanding() {
    final opening = _shortFeedOpening || ctrl.gridLoading.value;
    return Center(
      child: Padding(
        padding: const EdgeInsets.all(32),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(Icons.smartphone_outlined, size: 56, color: Theme.of(context).hintColor),
            const SizedBox(height: 12),
            Text(
              'external_media_short_feed_hint'.tr,
              textAlign: TextAlign.center,
            ),
            const SizedBox(height: 16),
            FilledButton.icon(
              onPressed: opening ? null : () => unawaited(_startShortFeed()),
              icon: opening
                  ? const SizedBox(
                      width: 16,
                      height: 16,
                      child: CircularProgressIndicator(strokeWidth: 2),
                    )
                  : const Icon(Icons.play_arrow),
              label: Text(
                opening ? 'external_media_parsing'.tr : 'external_media_short_feed_start'.tr,
              ),
            ),
          ],
        ),
      ),
    );
  }

  /// 进入短视频无限刷：从当前分区 feed 拉首屏，播放器内续拉 loadMore 并响应横竖屏切换。
  Future<void> _startShortFeed({ExternalMediaItem? startItem}) async {
    if (_shortFeedOpening) return;
    setState(() => _shortFeedOpening = true);
    try {
      ExternalMediaItem? playable;
      if (startItem != null) {
        if (startItem.isVideo) {
          playable = startItem;
        } else if (startItem.isPage) {
          ToastUtil.show('external_media_parsing'.tr);
          final res = await ctrl.resolveItem(startItem);
          if (!mounted) return;
          if (res != null && res.isVideo) {
            final idx = ctrl.gridItems.indexWhere((e) => e.id == startItem.id);
            playable = idx >= 0
                ? ctrl.gridItems[idx]
                : startItem.copyWith(
                    mediaType: res.mediaType.isNotEmpty ? res.mediaType : 'video',
                    playUrl: res.playUrl,
                  );
          }
          if (playable == null) {
            ToastUtil.show('external_media_resolve_failed'.tr);
            return;
          }
        }
      }
      final playlist = await ctrl.prepareFeed(
        zone: ExternalZone.short,
        sourceId: _sourceFilterId,
        startItem: playable,
      );
      if (!mounted) return;
      if (playlist.isEmpty) {
        ToastUtil.show('video_feed_empty'.tr);
        return;
      }
      await AppRoutes.toVideoPlayer(
        playlist: playlist,
        initialIndex: 0,
        loadMore: ctrl.loadMore,
        onFeedOrientationChanged: ctrl.resetForOrientation,
        onFeedIndexChanged: ctrl.scheduleShortFeedPreload,
      );
    } catch (_) {
      if (mounted) ToastUtil.show('operation_failed'.tr);
    } finally {
      if (mounted) setState(() => _shortFeedOpening = false);
    }
  }

  Widget _gridCard(ExternalMediaItem item, int index) {
    final rawThumb = item.thumbUrl;
    final thumbUrl = rawThumb.isEmpty
        ? ''
        : _imgUrl(rawThumb, referer: item.isPage ? item.url : '');
    final thumb = thumbUrl.isNotEmpty
        ? Image.network(
            thumbUrl,
            fit: BoxFit.cover,
            errorBuilder: (_, _, _) => _thumbPlaceholder(item),
          )
        : _thumbPlaceholder(item);
    final downloading = _downloadingIds.contains(item.id);
    return ClipRRect(
      borderRadius: BorderRadius.circular(8),
      child: Stack(
        fit: StackFit.expand,
        children: [
          thumb,
          Container(
            decoration: const BoxDecoration(
              gradient: LinearGradient(
                begin: Alignment.topCenter,
                end: Alignment.bottomCenter,
                colors: [Colors.transparent, Color(0xAA000000)],
              ),
            ),
          ),
          // 整卡点击/长按层放在最下面，避免盖住下载按钮等交互元素
          Material(
            color: Colors.transparent,
            child: InkWell(
              onTap: () {
                if (item.isMagnet) {
                  unawaited(_magnetPlayOrDownload(item, play: true));
                } else if (item.isPage) {
                  unawaited(_openPageItem(item, index));
                } else if (item.isImage) {
                  _openGallery(item);
                } else {
                  unawaited(_playFromGrid(index));
                }
              },
              onLongPress: () => _showItemActions(item),
            ),
          ),
          Positioned(
            top: 4,
            left: 4,
            child: IgnorePointer(
              child: Row(
                mainAxisSize: MainAxisSize.min,
                children: [
                  if (item.isDownloaded)
                    const Icon(Icons.download_done, color: Colors.greenAccent, size: 18),
                  if (item.isDownloaded && item.isGallery) const SizedBox(width: 4),
                  if (item.isGallery)
                    Container(
                      padding: const EdgeInsets.symmetric(horizontal: 4, vertical: 1),
                      decoration: BoxDecoration(
                        color: const Color(0x99000000),
                        borderRadius: BorderRadius.circular(6),
                      ),
                      child: Row(
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          const Icon(Icons.photo_library_outlined, color: Colors.white, size: 11),
                          if (item.imageCount > 0) ...[
                            const SizedBox(width: 2),
                            Text(
                              'external_media_image_count'.trParams({'count': '${item.imageCount}'}),
                              style: const TextStyle(color: Colors.white, fontSize: 10),
                            ),
                          ],
                        ],
                      ),
                    ),
                ],
              ),
            ),
          ),
          Positioned(
            top: 4,
            right: 4,
            child: Row(
              mainAxisSize: MainAxisSize.min,
              children: [
                // 磁力总大小：解析到才显示，未解析到置空（不占位、不显示 0 B）
                if (item.isMagnet && item.fileSize > 0)
                  Container(
                    margin: const EdgeInsets.only(right: 4),
                    padding:
                        const EdgeInsets.symmetric(horizontal: 6, vertical: 3),
                    decoration: BoxDecoration(
                      color: const Color(0xAA000000),
                      borderRadius: BorderRadius.circular(10),
                    ),
                    child: Text(
                      ltFmtSizeGM(item.fileSize),
                      style: const TextStyle(color: Colors.white, fontSize: 10),
                    ),
                  ),
                // 磁力条目：右上角「详情」按钮，打开站点详情页图集
                if (item.isMagnet)
                  Material(
                    color: const Color(0xAA000000),
                    shape: const CircleBorder(),
                    child: InkWell(
                      customBorder: const CircleBorder(),
                      onTap: () => unawaited(_openMagnetDetail(item)),
                      child: const Padding(
                        padding: EdgeInsets.all(6),
                        child: Icon(Icons.info_outline, size: 16, color: Colors.white),
                      ),
                    ),
                  ),
                if (item.isMagnet && item.isFavorite) const SizedBox(width: 4),
                IgnorePointer(
                  child: item.isFavorite
                      ? const Icon(Icons.favorite, color: Colors.redAccent, size: 18)
                      : const SizedBox.shrink(),
                ),
              ],
            ),
          ),
          Positioned(
            left: 4,
            right: 4,
            bottom: 4,
            // 磁力条目：标题单独一行，下方一行依次为「下载直链」「复制并解析磁力」与主操作按钮
            // （主按钮放在最右侧，新按钮在其左边；窄卡片下也不挤压标题）。
            child: item.isMagnet
                ? Column(
                    mainAxisSize: MainAxisSize.min,
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: [
                      IgnorePointer(
                        child: Padding(
                          padding: const EdgeInsets.only(bottom: 4),
                          child: Text(
                            item.displayTitle,
                            maxLines: 2,
                            overflow: TextOverflow.ellipsis,
                            style: const TextStyle(color: Colors.white, fontSize: 11),
                          ),
                        ),
                      ),
                      Row(
                        mainAxisAlignment: MainAxisAlignment.end,
                        children: [
                          _magnetMiniButton(
                            icon: Icons.bolt,
                            tooltip: 'magnet_download_direct'.tr,
                            onTap: () => unawaited(_magnetDownloadDirect(item)),
                          ),
                          const SizedBox(width: 4),
                          _magnetMiniButton(
                            icon: Icons.content_copy,
                            tooltip: 'magnet_copy_parse'.tr,
                            onTap: () => unawaited(_magnetCopyAndParse(item)),
                          ),
                          const SizedBox(width: 4),
                          _cardMainButton(item, downloading),
                        ],
                      ),
                    ],
                  )
                : Row(
                    crossAxisAlignment: CrossAxisAlignment.end,
                    children: [
                      Expanded(
                        child: IgnorePointer(
                          child: Padding(
                            padding: const EdgeInsets.only(bottom: 4),
                            child: Text(
                              item.displayTitle,
                              maxLines: 2,
                              overflow: TextOverflow.ellipsis,
                              style: const TextStyle(color: Colors.white, fontSize: 11),
                            ),
                          ),
                        ),
                      ),
                      const SizedBox(width: 6),
                      _cardMainButton(item, downloading),
                    ],
                  ),
          ),
          if (item.isVideo)
            const IgnorePointer(
              child: Center(child: Icon(Icons.play_circle_outline, color: Colors.white70, size: 36)),
            ),
          if (item.isMagnet)
            const IgnorePointer(
              child: Center(child: Icon(Icons.play_circle_outline, color: Colors.white70, size: 36)),
            ),
          if (item.isPage && (item.zone == 'image' || item.imageCount > 0))
            const IgnorePointer(
              child: Center(child: Icon(Icons.collections_outlined, color: Colors.white70, size: 32)),
            ),
          if (item.isPage && item.zone != 'image' && item.imageCount == 0)
            const IgnorePointer(
              child: Center(child: Icon(Icons.play_circle_outline, color: Colors.white70, size: 36)),
            ),
        ],
      ),
    );
  }

  /// 确认下载：图集整包 / 视频 / 单图，弹窗说明将保存到下载目录的图集同名文件夹
  Future<bool> _confirmDownloadItem(ExternalMediaItem item) async {
    final title = item.displayTitle;
    final String content;
    if (item.isGallery) {
      if (item.imageCount > 0) {
        content = 'external_media_download_confirm_gallery_count'.trParams({
          'title': title,
          'count': '${item.imageCount}',
        });
      } else {
        content = 'external_media_download_confirm_gallery'.trParams({'title': title});
      }
    } else if (item.isVideo || item.isPage) {
      content = 'external_media_download_confirm_video'.trParams({'title': title});
    } else {
      content = 'external_media_download_confirm_image'.trParams({'title': title});
    }
    final ok = await DialogUtil.showConfirmDialog(
      title: 'external_media_download_confirm_title'.tr,
      content: content,
      confirmText: 'ok'.tr,
      cancelText: 'cancel'.tr,
    );
    return ok == true;
  }

  /// 下载整个图集 / 视频 / 图片到 NAS（后台任务 + 按钮转圈 + 完成提示）
  Future<void> _downloadItem(ExternalMediaItem item) async {
    if (item.isDownloaded) {
      ToastUtil.show('external_media_already_downloaded'.tr);
      return;
    }
    if (_downloadingIds.contains(item.id)) return;
    final confirmed = await _confirmDownloadItem(item);
    if (!confirmed || !mounted) return;
    if (_downloadingIds.contains(item.id)) return;
    setState(() => _downloadingIds.add(item.id));
    ToastUtil.show('external_media_downloading'.tr);
    try {
      final res = await ctrl.downloadOne(item);
      final ok = res['ok'] == true;
      if (!mounted) return;
      if (ok) {
        final count = (res['count'] is num) ? (res['count'] as num).toInt() : 0;
        if (item.isGallery && count > 1) {
          ToastUtil.show(
            'external_media_download_complete_count'.trParams({'count': '$count'}),
          );
        } else {
          ToastUtil.show('external_media_download_done'.tr);
        }
      } else {
        ToastUtil.show('external_media_download_failed'.tr);
      }
    } catch (_) {
      if (mounted) ToastUtil.show('external_media_download_failed'.tr);
    } finally {
      if (mounted) {
        setState(() => _downloadingIds.remove(item.id));
      }
    }
  }

  /// 卡片主操作按钮（右下角圆形）：磁力=磁力解析→选文件下载，其它=下载到 NAS
  Widget _cardMainButton(ExternalMediaItem item, bool downloading) {
    return Material(
      color: const Color(0xAA000000),
      shape: const CircleBorder(),
      child: InkWell(
        customBorder: const CircleBorder(),
        onTap: downloading
            ? null
            : () => unawaited(item.isMagnet
                ? _magnetPlayOrDownload(item, play: false)
                : _downloadItem(item)),
        child: Padding(
          padding: const EdgeInsets.all(8),
          child: downloading
              ? const SizedBox(
                  width: 22,
                  height: 22,
                  child: CircularProgressIndicator(
                    strokeWidth: 2.2,
                    color: Colors.white,
                  ),
                )
              : Icon(
                  item.isDownloaded
                      ? Icons.download_done
                      : Icons.download_for_offline_outlined,
                  size: 22,
                  color: item.isDownloaded ? Colors.greenAccent : Colors.white,
                ),
        ),
      ),
    );
  }

  /// 磁力卡片/列表行内小操作按钮（下载直链 / 复制并解析磁力）
  Widget _magnetMiniButton({
    required IconData icon,
    required String tooltip,
    required VoidCallback onTap,
  }) {
    return Tooltip(
      message: tooltip,
      child: Material(
        color: const Color(0xAA000000),
        shape: const CircleBorder(),
        child: InkWell(
          customBorder: const CircleBorder(),
          onTap: onTap,
          child: Padding(
            padding: const EdgeInsets.all(5),
            child: Icon(icon, size: 16, color: Colors.white),
          ),
        ),
      ),
    );
  }

  /// 下载直链：解析条目的 .torrent 直链 → 服务端按系统代理快速取种子（与浏览器同线路，
  /// 不依赖 aria2 直连）→ 注入 libtorrent → 弹出统一选文件面板（预选规则已勾好）→
  /// 用户点「开始下载」后才真正开始下载；单文件种子无需选择，直接开始。
  /// 每一步都有明确的消息提示；直链取不到或直取失败时回退普通磁力解析流程。
  Future<void> _magnetDownloadDirect(
    ExternalMediaItem item, {
    String magnet = '',
    String torrentUrl = '',
    String infohash = '',
  }) async {
    if (_magnetBusy) return;
    final m = magnet.isNotEmpty ? magnet : item.magnetLink;
    final ih = infohash.isNotEmpty ? infohash : item.infohash;
    var direct =
        torrentUrl.trim().isNotEmpty ? torrentUrl.trim() : item.torrentUrl.trim();
    if (m.isEmpty && direct.isEmpty) {
      ToastUtil.show('magnet_no_result'.tr);
      return;
    }
    _magnetBusy = true;
    try {
      if (direct.isEmpty) {
        ToastUtil.show('magnet_resolving_direct'.tr);
        direct = await ctrl.resolveMagnetDirect(item);
        if (!mounted) return;
      }
      if (direct.isNotEmpty) {
        ToastUtil.show('magnet_direct_downloading'.tr);
        final libCtrl = LibtorrentController.instance;
        final hash = await libCtrl.addSourceViaAria2(
          direct,
          infohash: ih.isNotEmpty ? ih : null,
        );
        if (!mounted) return;
        if (hash != null && hash.isNotEmpty) {
          final files = await libCtrl.loadFiles(hash, force: true);
          if (!mounted) return;
          if (files.length == 1) {
            // 单文件种子：无需选择文件，直接开始下载
            final started = await startTorrentDownloadNow(hash);
            if (!mounted) return;
            if (started) {
              ToastUtil.show('magnet_direct_started'.tr);
              return;
            }
          } else if (files.length > 1) {
            // 多文件种子：先提醒再弹出选文件面板（预选规则已勾好），
            // 用户点「开始下载」后才真正开始下载。
            ToastUtil.show('magnet_direct_fetched'.tr);
            final ok = await showLibtorrentFilesDialog(
              context: context,
              hash: hash,
              prepareMode: true,
              play: false,
            );
            if (!mounted) return;
            ToastUtil.show(
              (ok ? 'magnet_direct_started' : 'magnet_direct_kept').tr,
            );
            return;
          }
        }
      }
      if (!mounted) return;
      if (m.isEmpty) {
        ToastUtil.show('magnet_direct_fallback'.tr);
        return;
      }
      // 直链未取到 / 直取失败：回退普通磁力解析流程
      ToastUtil.show('magnet_direct_fallback'.tr);
      await prepareMagnetTask(
        context, m,
        play: false,
        torrentUrl: direct,
        infohash: ih,
      );
    } finally {
      _magnetBusy = false;
    }
  }

  /// 复制并解析磁力：复制 magnet 到剪贴板，同时立即解析（元数据 → 选文件界面）。
  Future<void> _magnetCopyAndParse(
    ExternalMediaItem item, {
    String magnet = '',
    String torrentUrl = '',
    String infohash = '',
  }) async {
    if (_magnetBusy) return;
    final m = magnet.isNotEmpty ? magnet : item.magnetLink;
    final direct =
        torrentUrl.trim().isNotEmpty ? torrentUrl.trim() : item.torrentUrl.trim();
    final ih = infohash.isNotEmpty ? infohash : item.infohash;
    final copyText = m.isNotEmpty ? m : direct;
    if (copyText.isEmpty) {
      ToastUtil.show('magnet_no_result'.tr);
      return;
    }
    try {
      await Clipboard.setData(ClipboardData(text: copyText));
    } catch (_) {}
    if (!mounted) return;
    ToastUtil.show('magnet_copied_resolving'.tr);
    if (m.isEmpty && direct.isEmpty) return;
    _magnetBusy = true;
    try {
      await prepareMagnetTask(
        context, m,
        play: false,
        torrentUrl: direct,
        infohash: ih,
      );
    } finally {
      _magnetBusy = false;
    }
  }

  /// 磁力条目：播放/下载都走「先选文件再下载」的边下边播流程。
  /// 行内没有 magnet 链接时（仅存了 infohash）先跳转解析；无磁力则提示。
  Future<void> _magnetPlayOrDownload(ExternalMediaItem item, {required bool play}) async {
    if (_magnetBusy) return;
    final magnet = item.magnetLink;
    // 只有 .torrent 直链、没有 magnet 字符串时也能走 aria2 直连，不要提前拦掉
    if (magnet.isEmpty && item.torrentUrl.isEmpty) {
      ToastUtil.show('magnet_no_result'.tr);
      return;
    }
    if (!mounted) return;
    _magnetBusy = true;
    try {
      // 带上详情页解析出的 .torrent 直链与 infohash，优先让 aria2 直连取元数据
      await prepareMagnetTask(
        context, magnet,
        play: play,
        torrentUrl: item.torrentUrl,
        infohash: item.infohash,
      );
    } finally {
      _magnetBusy = false;
    }
  }

  /// 磁力详情：打开站点详情页的图集图片 + 页内磁力链接（点图进入已有图集浏览器）。
  Future<void> _openMagnetDetail(ExternalMediaItem item) async {
    if (!mounted) return;
    unawaited(_showMagnetDetailSheet(item));
  }

  Future<void> _showMagnetDetailSheet(ExternalMediaItem item) async {
    final title = item.displayTitle;
    final referer = item.detailUrl.isNotEmpty ? item.detailUrl : item.originUrl;
    final detail = await ctrl.loadMagnetDetail(item);
    if (!mounted) return;

    Get.bottomSheet<void>(
      SafeArea(
        child: ConstrainedBox(
          constraints: BoxConstraints(maxHeight: MediaQuery.of(context).size.height * 0.86),
          child: Container(
            decoration: BoxDecoration(
              color: Theme.of(context).scaffoldBackgroundColor,
              borderRadius: const BorderRadius.vertical(top: Radius.circular(16)),
            ),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                Padding(
                  padding: const EdgeInsets.fromLTRB(16, 12, 8, 8),
                  child: Row(
                    children: [
                      const Icon(Icons.info_outline, size: 20),
                      const SizedBox(width: 8),
                      Expanded(
                        child: Text(
                          title,
                          maxLines: 2,
                          overflow: TextOverflow.ellipsis,
                          style: Theme.of(context).textTheme.titleMedium,
                        ),
                      ),
                      IconButton(
                        icon: const Icon(Icons.close),
                        onPressed: () => Get.back(),
                      ),
                    ],
                  ),
                ),
                const Divider(height: 1),
                Flexible(
                  child: SingleChildScrollView(
                    child: Column(
                      mainAxisSize: MainAxisSize.min,
                      crossAxisAlignment: CrossAxisAlignment.stretch,
                      children: [
                        if (detail.images.isEmpty)
                          Padding(
                            padding: const EdgeInsets.symmetric(vertical: 36),
                            child: Text(
                              'external_media_no_images'.tr,
                              textAlign: TextAlign.center,
                              style: TextStyle(color: Theme.of(context).hintColor),
                            ),
                          )
                        else
                          LayoutBuilder(
                            builder: (ctx, constraints) {
                              final avail = (constraints.maxWidth - 16)
                                  .clamp(1.0, double.infinity);
                              return GridView.builder(
                                padding: const EdgeInsets.all(8),
                                shrinkWrap: true,
                                physics: const NeverScrollableScrollPhysics(),
                                gridDelegate: _fixedGridDelegate(
                                  availableWidth: avail,
                                  cardWidth: 150,
                                  cardHeight: 188,
                                  spacing: 6,
                                ),
                                itemCount: detail.images.length,
                                itemBuilder: (ctx, i) {
                              final img = _imgUrl(detail.images[i], referer: referer);
                              return ClipRRect(
                                borderRadius: BorderRadius.circular(6),
                                child: Material(
                                  color: Colors.grey.shade800,
                                  child: InkWell(
                                    onTap: () {
                                      Get.back();
                                      _pushGallery(
                                        detail.images,
                                        detail.title.isNotEmpty ? detail.title : title,
                                        referer,
                                        itemId: item.id,
                                        initialIndex: i,
                                      );
                                    },
                                    child: Image.network(
                                      img,
                                      fit: BoxFit.cover,
                                      errorBuilder: (_, _, _) => const Icon(
                                        Icons.broken_image_outlined,
                                        color: Colors.white54,
                                      ),
                                    ),
                                  ),
                                ),
                              );
                            },
                              );
                            },
                          ),
                        // 页内磁力：图集对应的资源，可直接播放/下载
                        if (detail.magnets.isNotEmpty) ...[
                          const Divider(height: 1),
                          ListView.builder(
                            padding: const EdgeInsets.fromLTRB(8, 4, 8, 8),
                            shrinkWrap: true,
                            physics: const NeverScrollableScrollPhysics(),
                            itemCount: detail.magnets.length,
                            itemBuilder: (ctx, i) {
                              final e = detail.magnets[i];
                              final mag = e.magnet.isNotEmpty ? e.magnet : item.magnetLink;
                              return ListTile(
                                dense: true,
                                title: Text(
                                  e.title.isNotEmpty ? e.title : item.displayTitle,
                                  maxLines: 1,
                                  overflow: TextOverflow.ellipsis,
                                ),
                                subtitle: Text(
                                  e.size.isNotEmpty
                                      ? e.size
                                      : (e.infohash.isNotEmpty ? e.infohash : mag),
                                  maxLines: 1,
                                  overflow: TextOverflow.ellipsis,
                                ),
                                trailing: mag.isEmpty
                                    ? null
                                    : Row(
                                        mainAxisSize: MainAxisSize.min,
                                        children: [
                                          IconButton(
                                            tooltip: 'magnet_download_direct'.tr,
                                            icon: const Icon(Icons.bolt),
                                            onPressed: () async {
                                              if (Get.isBottomSheetOpen == true) Get.back();
                                              await Future<void>.delayed(
                                                  const Duration(milliseconds: 150));
                                              await _magnetDownloadDirect(
                                                item,
                                                magnet: mag,
                                                torrentUrl: e.torrentUrl,
                                                infohash: e.infohash,
                                              );
                                            },
                                          ),
                                          IconButton(
                                            tooltip: 'magnet_copy_parse'.tr,
                                            icon: const Icon(Icons.content_copy),
                                            onPressed: () async {
                                              if (Get.isBottomSheetOpen == true) Get.back();
                                              await Future<void>.delayed(
                                                  const Duration(milliseconds: 150));
                                              await _magnetCopyAndParse(
                                                item,
                                                magnet: mag,
                                                torrentUrl: e.torrentUrl,
                                                infohash: e.infohash,
                                              );
                                            },
                                          ),
                                          IconButton(
                                            tooltip: 'magnet_play'.tr,
                                            icon: const Icon(Icons.play_circle_outline),
                                            onPressed: () => unawaited(_detailMagnetAction(
                                              mag, play: true,
                                              torrentUrl: e.torrentUrl, infohash: e.infohash,
                                            )),
                                          ),
                                          IconButton(
                                            tooltip: 'magnet_download'.tr,
                                            icon: const Icon(Icons.download_outlined),
                                            onPressed: () => unawaited(_detailMagnetAction(
                                              mag, play: false,
                                              torrentUrl: e.torrentUrl, infohash: e.infohash,
                                            )),
                                          ),
                                        ],
                                      ),
                              );
                            },
                          ),
                        ],
                      ],
                    ),
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
      backgroundColor: Theme.of(context).scaffoldBackgroundColor,
      isScrollControlled: true,
    );
  }

  Future<void> _detailMagnetAction(
    String magnet, {
    required bool play,
    String torrentUrl = '',
    String infohash = '',
  }) async {
    if (!mounted || _magnetBusy || (magnet.isEmpty && torrentUrl.isEmpty)) return;
    _magnetBusy = true;
    try {
      // 详情底部面板是 GetX overlay：不先关掉会盖在随后打开的播放器之上，
      // 挡住返回/关闭按钮，表现为「播放器关不掉」。
      if (Get.isBottomSheetOpen == true) {
        Get.back();
        await Future<void>.delayed(const Duration(milliseconds: 150));
      }
      if (!mounted) return;
      // .torrent 直链 + infohash 一起传入：aria2 直连取元数据，跳过 DHT 慢解析
      await prepareMagnetTask(
        context, magnet,
        play: play,
        torrentUrl: torrentUrl,
        infohash: infohash,
      );
    } finally {
      _magnetBusy = false;
    }
  }

  Widget _thumbPlaceholder(ExternalMediaItem item) {
    return Container(
      color: Colors.grey.shade800,
      child: Icon(
        item.isImage ? Icons.image_outlined : Icons.movie_outlined,
        color: Colors.white54,
        size: 40,
      ),
    );
  }

  void _showItemActions(ExternalMediaItem item) {
    Get.bottomSheet(
      SafeArea(
        child: Wrap(
          children: [
            if (item.isGallery)
              ListTile(
                leading: const Icon(Icons.refresh),
                title: Text('external_media_reparse'.tr),
                onTap: () async {
                  Get.back();
                  if (item.isPage) {
                    final res = await ctrl.resolveItem(item, refresh: true);
                    if (res != null && res.isVideo) {
                      ToastUtil.show('external_media_video_resolved'.tr);
                    } else {
                      final n = res?.images.length ?? 0;
                      ToastUtil.show(n > 0
                          ? 'external_media_images_loaded'.trParams({'count': '$n'})
                          : 'external_media_no_images'.tr);
                    }
                  } else {
                    final res = await ctrl.loadItemImages(item, refresh: true);
                    final n = res?.images.length ?? 0;
                    ToastUtil.show(n > 0
                        ? 'external_media_images_loaded'.trParams({'count': '$n'})
                        : 'external_media_no_images'.tr);
                  }
                },
              ),
            ListTile(
              leading: const Icon(Icons.download_outlined),
              title: Text('external_media_download_one'.tr),
              onTap: () async {
                Get.back();
                await Future<void>.delayed(const Duration(milliseconds: 120));
                await _downloadItem(item);
              },
            ),
            ListTile(
              leading: Icon(item.isFavorite ? Icons.favorite : Icons.favorite_border),
              title: Text(item.isFavorite ? 'external_media_unfavorite'.tr : 'external_media_favorite'.tr),
              onTap: () async {
                Get.back();
                await ctrl.markItem(item, field: 'is_favorite', value: !item.isFavorite);
              },
            ),
            ListTile(
              leading: const Icon(Icons.delete_outline),
              title: Text('delete'.tr),
              onTap: () async { Get.back(); await _delete(item); },
            ),
          ],
        ),
      ),
      backgroundColor: Theme.of(context).scaffoldBackgroundColor,
    );
  }

  // ---------- 播放 / 图片浏览 ----------

  Future<void> _playFromGrid(int index) async {
    if (ctrl.activeZone.value == ExternalZone.short) {
      final item = (index >= 0 && index < ctrl.gridItems.length)
          ? ctrl.gridItems[index]
          : null;
      await _startShortFeed(startItem: item);
      return;
    }
    final playlist = await ctrl.playlistFromGrid(index);
    if (playlist.isEmpty) {
      ToastUtil.show('video_feed_empty'.tr);
      return;
    }
    // 预置刷流会话：滑到下一条继续从当前分区 feed 续拉，横竖屏切换重新拉匹配方向的条目
    ctrl.primeFeedSession(
      zone: ctrl.activeZone.value,
      sourceId: _sourceFilterId,
      excludeIds: playlist
          .map((e) => (e['externalId'] is num) ? (e['externalId'] as num).toInt() : 0)
          .where((e) => e > 0),
    );
    await AppRoutes.toVideoPlayer(
      playlist: playlist,
      initialIndex: 0,
      loadMore: ctrl.loadMore,
      onFeedOrientationChanged: ctrl.resetForOrientation,
    );
  }

  /// 点开网页条目：
  ///  - 图片区网页条目（图集）直接进入图片浏览（先展示封面，后台解析）；
  ///  - 短视频区进入无限刷流；
  ///  - 视频区网页条目先解析判断是视频还是图集（不能因为 isPage 同时是 isGallery 就当作图片查看）。
  Future<void> _openPageItem(ExternalMediaItem item, int index) async {
    if (item.zone == ExternalZone.image) {
      unawaited(_openGallery(item));
      return;
    }
    if (item.zone == ExternalZone.short) {
      await _startShortFeed(startItem: item);
      return;
    }
    ToastUtil.show('external_media_parsing'.tr);
    final res = await ctrl.resolveItem(item);
    if (!mounted) return;
    if (res == null) {
      ToastUtil.show('external_media_resolve_failed'.tr);
      return;
    }
    if (res.isVideo) {
      final idx = ctrl.gridItems.indexWhere((e) => e.id == item.id);
      await _playFromGrid(idx >= 0 ? idx : index);
      return;
    }
    await _openGallery(item);
  }

  List<Map<String, dynamic>> _buildGalleryItems(
    List<String> images,
    String title,
    String referer, {
    int itemId = 0,
  }) {
    final galleryItems = <Map<String, dynamic>>[];
    for (var i = 0; i < images.length; i++) {
      final raw = images[i];
      final proxied = _imgUrl(raw, referer: referer);
      final ext = raw.contains('.') ? raw.split('?').first.split('.').last : 'jpg';
      galleryItems.add(<String, dynamic>{
        'type': 'image',
        'path': proxied,
        'url': proxied,
        'originalUrl': raw,
        'index': i,
        'title': title,
        'referer': referer,
        'itemId': itemId,
        'name': '${title}_${i + 1}.$ext',
        'width': 0,
        'height': 0,
      });
    }
    return galleryItems;
  }

  void _pushGallery(
    List<String> images,
    String title,
    String referer, {
    int itemId = 0,
    int initialIndex = 0,
  }) {
    final galleryItems = _buildGalleryItems(images, title, referer, itemId: itemId);
    final start = initialIndex.clamp(0, galleryItems.length - 1);
    if (DeviceUtils.isDesktop && Get.isRegistered<PcHomeController>()) {
      Get.find<PcHomeController>().openImageViewer(
        galleryItems,
        start < 0 ? 0 : start,
        downloadHandler: _downloadGalleryImage,
      );
      return;
    }
    if (!Get.isRegistered<CustomGalleryController>()) {
      Get.put(CustomGalleryController());
    }
    final galleryCtrl = CustomGalleryController.instance;
    galleryCtrl.loadingHint.value = '';
    galleryCtrl.configure(downloadHandler: _downloadGalleryImage);
    galleryCtrl.isControlsVisible.value = true;
    galleryCtrl.galleryItems = galleryItems;
    galleryCtrl.galleryInitialIndex.value = start < 0 ? 0 : start;
    Get.to(() => const CustomGallery());
  }

  /// 图集浏览里点下载：把当前原图保存到 NAS 下载目录的图集同名文件夹，并给出开始/完成提示
  Future<void> _downloadGalleryImage(Map<String, dynamic> galleryItem, int index) async {
    final itemId = (galleryItem['itemId'] is num)
        ? (galleryItem['itemId'] as num).toInt()
        : int.tryParse('${galleryItem['itemId'] ?? ''}') ?? 0;
    final url = (galleryItem['originalUrl'] ?? '').toString().trim();
    final idx = (galleryItem['index'] is num)
        ? (galleryItem['index'] as num).toInt()
        : index;
    if (itemId <= 0 || !RegExp(r'^https?://', caseSensitive: false).hasMatch(url)) {
      ToastUtil.show('external_media_download_failed'.tr);
      return;
    }
    if (_galleryDownloadingUrls.contains(url)) return;
    _galleryDownloadingUrls.add(url);
    ToastUtil.show('external_media_downloading'.tr);
    try {
      final res = await ctrl.downloadItemImage(
        itemId: itemId,
        url: url,
        index: idx < 0 ? 0 : idx,
      );
      ToastUtil.show(res['ok'] == true
          ? 'external_media_download_done'.tr
          : 'external_media_download_failed'.tr);
    } catch (_) {
      ToastUtil.show('external_media_download_failed'.tr);
    } finally {
      _galleryDownloadingUrls.remove(url);
    }
  }

  static bool _sameImageList(List<String> a, List<String> b) {
    if (identical(a, b)) return true;
    if (a.length != b.length) return false;
    for (var i = 0; i < a.length; i++) {
      if (a[i] != b[i]) return false;
    }
    return true;
  }

  /// 把图集图片按顺序加入后台预加载队列（同一 URL 只加载一次），
  /// 由 [_pumpGalleryPreload] 限并发拉取到内存/磁盘缓存，用户翻到任意一张即显。
  void _preloadGalleryImages(List<String> images, String referer) {
    if (_galleryPreloadQueued.length > 4096) _galleryPreloadQueued.clear();
    for (final raw in images) {
      final proxied = _imgUrl(raw, referer: referer);
      if (proxied.isEmpty) continue;
      if (!_galleryPreloadQueued.add(proxied)) continue;
      _galleryPreloadQueue.add(proxied);
    }
    _pumpGalleryPreload();
  }

  void _pumpGalleryPreload() {
    while (_galleryPreloadActive < _galleryPreloadConcurrency &&
        _galleryPreloadQueue.isNotEmpty) {
      final url = _galleryPreloadQueue.removeAt(0);
      _galleryPreloadActive++;
      unawaited(() async {
        try {
          await CustomExtendedImage.preload(url);
        } finally {
          _galleryPreloadActive--;
          _pumpGalleryPreload();
        }
      }());
    }
  }

  /// 打开图集/图片：立即用已缓存列表或封面占位进入图片浏览器；
  /// 网页图集在后台渐进解析，每解析出一批图片就按顺序追加展示（边解析边看），
  /// 同时把全部图片按顺序加入后台预加载缓存，不等用户翻到才加载。
  Future<void> _openGallery(ExternalMediaItem item) async {
    final seq = ++_galleryLoadSeq;
    // 直链图片：本身就是唯一图片，立即展示
    if (item.isImage && !item.isPage) {
      _pushGallery(<String>[item.url], item.displayTitle, item.url, itemId: item.id);
      return;
    }
    final cached = ctrl.cachedItemImages(item.id);
    final cover = item.coverUrl.isNotEmpty ? item.coverUrl : item.thumbUrl;
    var title = (cached != null && cached.title.isNotEmpty)
        ? cached.title
        : item.displayTitle;
    var shown = <String>[];
    var galleryOpened = false;
    var parseGotImages = false;

    if (cached != null && cached.images.isNotEmpty) {
      shown = List<String>.from(cached.images);
      _pushGallery(shown, title, item.url, itemId: item.id);
      galleryOpened = true;
      _preloadGalleryImages(shown, item.url);
      if (cached.complete) return;
    } else if (cover.isNotEmpty) {
      // 先用封面占位立即进入图片浏览，真实图片列表在后台解析后陆续替换/追加
      shown = <String>[cover];
      _pushGallery(shown, title, item.url, itemId: item.id);
      galleryOpened = true;
    } else {
      // 没有封面可占位：先提示，解析出第一批图片后立即打开浏览
      ToastUtil.show('external_media_images_loading'.tr);
    }
    if (galleryOpened && Get.isRegistered<CustomGalleryController>()) {
      CustomGalleryController.instance.loadingHint.value =
          'external_media_images_loading'.tr;
    }

    void applyImages(List<String> images, String newTitle, {required bool parsing}) {
      if (images.isNotEmpty) {
        parseGotImages = true;
        if (!_sameImageList(shown, images)) {
          shown = List<String>.from(images);
          if (newTitle.isNotEmpty) title = newTitle;
          if (seq == _galleryLoadSeq) {
            if (galleryOpened) {
              if (Get.isRegistered<CustomGalleryController>()) {
                CustomGalleryController.instance.galleryItems =
                    _buildGalleryItems(shown, title, item.url, itemId: item.id);
              }
            } else {
              _pushGallery(shown, title, item.url, itemId: item.id);
              galleryOpened = true;
            }
          }
        } else if (newTitle.isNotEmpty) {
          title = newTitle;
        }
      }
      if (seq == _galleryLoadSeq && Get.isRegistered<CustomGalleryController>()) {
        CustomGalleryController.instance.loadingHint.value =
            parsing ? 'external_media_images_loading'.tr : '';
      }
    }

    final done = await ctrl.streamItemImages(
      item,
      onUpdate: (res) {
        // 每拿到一批新进度都把当前全部图片按顺序加入后台预加载（不依赖用户翻页）
        if (res.images.isNotEmpty) _preloadGalleryImages(res.images, item.url);
        applyImages(res.images, res.title, parsing: res.parsing);
      },
    );

    if (!mounted || seq != _galleryLoadSeq) return;
    if (done != null && done.images.isNotEmpty) {
      _preloadGalleryImages(done.images, item.url);
      applyImages(done.images, done.title, parsing: false);
    }
    if (Get.isRegistered<CustomGalleryController>()) {
      CustomGalleryController.instance.loadingHint.value = '';
    }

    if (parseGotImages) return;

    // 没解析到图：可能是误放到图片区的视频页，再统一解析一次判断
    final resolved = await ctrl.resolveItem(item);
    if (!mounted || seq != _galleryLoadSeq) return;
    if (resolved != null && resolved.isVideo) {
      if (Get.isRegistered<CustomGalleryController>()) {
        final galleryCtrl = CustomGalleryController.instance;
        galleryCtrl.loadingHint.value = '';
        galleryCtrl.closeGallery();
      }
      final idx = ctrl.gridItems.indexWhere((e) => e.id == item.id);
      if (idx >= 0) await _playFromGrid(idx);
      return;
    }
    if (resolved != null && resolved.images.isNotEmpty) {
      final t = resolved.title.isNotEmpty ? resolved.title : title;
      _preloadGalleryImages(resolved.images, item.url);
      applyImages(resolved.images, t, parsing: false);
      return;
    }
    if (mounted) ToastUtil.show('external_media_no_images'.tr);
  }

  // ---------- 源管理 ----------

  void _openSourcesDialog() {
    Get.dialog(
      AlertDialog(
        title: Row(
          children: [
            Expanded(child: Text('external_media_sources'.tr)),
            Obx(() => (ctrl.syncingSources.value || ctrl.savingSource.value)
                ? const SizedBox(
                    width: 16,
                    height: 16,
                    child: CircularProgressIndicator(strokeWidth: 2),
                  )
                : const SizedBox.shrink()),
          ],
        ),
        content: SizedBox(
          width: double.maxFinite,
          child: Obx(() {
            // 展示全部已添加的源（不限当前分区），旧添加的其它分区源也能在此修改/删除
            final roots = ctrl.sources.where((s) => s.isRoot).toList();
            if (ctrl.sourcesLoading.value) {
              return const Center(child: CircularProgressIndicator());
            }
            if (roots.isEmpty) {
              return Text('external_media_sources_empty'.tr);
            }
            return ListView(
              shrinkWrap: true,
              children: <Widget>[
                for (final s in roots) ...<Widget>[
                  ListTile(
                    contentPadding: const EdgeInsets.only(right: 4),
                    leading: Icon(
                      s.syncFailed ? Icons.error_outline : Icons.folder_outlined,
                      color: s.syncFailed ? Theme.of(context).colorScheme.error : null,
                    ),
                    title: Text(s.name),
                    subtitle: Text(
                      '${s.zone.toUpperCase()} · ${s.urls.length} URL'
                      '${s.syncFailed ? ' · ${'external_media_sync_failed_hint'.tr}' : ''}',
                      maxLines: 2,
                      overflow: TextOverflow.ellipsis,
                      style: s.syncFailed
                          ? TextStyle(color: Theme.of(context).colorScheme.error, fontSize: 12)
                          : null,
                    ),
                    trailing: Row(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        IconButton(
                          tooltip: 'external_media_resync'.tr,
                          icon: const Icon(Icons.refresh, size: 20),
                          onPressed: () => unawaited(_resyncSource(s.id)),
                        ),
                        IconButton(
                          icon: const Icon(Icons.delete_outline, size: 20),
                          onPressed: () => unawaited(_deleteSource(s.id)),
                        ),
                      ],
                    ),
                    onTap: () {
                      Get.back();
                      _openSourceEditor(source: s);
                    },
                  ),
                  // 源下的分类标签：代表该网站的一个分类页，点开主界面下拉按分类查看
                  for (final c in ctrl.categoriesOfSource(s.id))
                    ListTile(
                      dense: true,
                      contentPadding: const EdgeInsets.only(left: 32, right: 4),
                      leading: Icon(
                        c.syncFailed ? Icons.error_outline : Icons.label_outline,
                        size: 18,
                        color: c.syncFailed ? Theme.of(context).colorScheme.error : null,
                      ),
                      title: Text(c.name),
                      subtitle: Text(
                        c.urls.isNotEmpty ? c.urls.first : '${c.urls.length} URL',
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: c.syncFailed
                            ? TextStyle(color: Theme.of(context).colorScheme.error, fontSize: 11)
                            : const TextStyle(fontSize: 11),
                      ),
                      trailing: Row(
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          IconButton(
                            tooltip: 'external_media_resync'.tr,
                            icon: const Icon(Icons.refresh, size: 18),
                            onPressed: () => unawaited(_resyncSource(c.id)),
                          ),
                          IconButton(
                            icon: const Icon(Icons.delete_outline, size: 18),
                            onPressed: () => unawaited(_deleteSource(c.id)),
                          ),
                        ],
                      ),
                      onTap: () {
                        Get.back();
                        _openCategoryDialog(parent: s, category: c);
                      },
                    ),
                  Padding(
                    padding: const EdgeInsets.only(left: 24, right: 8),
                    child: Align(
                      alignment: Alignment.centerLeft,
                      child: TextButton.icon(
                        onPressed: () {
                          Get.back();
                          _openCategoryDialog(parent: s);
                        },
                        icon: const Icon(Icons.add, size: 16),
                        label: Text('external_media_category_add'.tr),
                      ),
                    ),
                  ),
                  const Divider(height: 1),
                ],
              ],
            );
          }),
        ),
        actions: [
          TextButton(onPressed: () => Get.back(), child: Text('close'.tr)),
          TextButton(
            onPressed: () => _openSourceEditor(),
            child: Text('external_media_add_source'.tr),
          ),
        ],
      ),
    );
  }

  Future<void> _resyncSource(int id) async {
    ToastUtil.show('external_media_parsing'.tr);
    final res = await ctrl.syncSource(id);
    if (!mounted) return;
    if (res['ok'] != true) {
      ToastUtil.show('operation_failed'.tr);
      return;
    }
    final total = (res['total'] is num) ? (res['total'] as num).toInt() : 0;
    final added = (res['added'] is num) ? (res['added'] as num).toInt() : 0;
    final err = (res['sync_error'] ?? '').toString();
    if (err.isNotEmpty && total == 0) {
      ToastUtil.show('external_media_sync_failed'.tr);
    } else if (total > 0) {
      ToastUtil.show('external_media_source_saved'.trParams({'added': '$added'}));
    } else {
      ToastUtil.show('external_media_sync_failed'.tr);
    }
  }

  /// 提交保存源/分类标签：弹窗已在点击保存时立即关闭，这里按提交顺序排队执行；
  /// 连续添加第二个/第三个时会自动排队，不会报错也不会重复创建。
  Future<void> _submitSourceSave({
    required int id,
    required String zone,
    required String name,
    required List<String> urls,
    int parentId = 0,
    required String successKey,
  }) async {
    final pos = ctrl.saveQueueCount.value + 1;
    ToastUtil.show(pos > 1
        ? 'external_media_saving_queued'.trParams({'pos': '$pos'})
        : 'external_media_saving_parsing'.tr);
    Map<String, dynamic> res;
    try {
      res = await ctrl.saveSource(
        id: id,
        zone: zone,
        name: name,
        urls: urls,
        parentId: parentId,
      );
    } catch (_) {
      res = {'ok': false, 'added': 0, 'total': 0, 'sync_error': 'exception'};
    }
    if (!mounted) return;
    final total = (res['total'] is num) ? (res['total'] as num).toInt() : 0;
    final err = (res['sync_error'] ?? '').toString();
    if (res['ok'] != true) {
      ToastUtil.show('operation_failed'.tr);
    } else if (res['syncing'] == true) {
      // 源已保存，解析在后台进行：内容会在网格里陆续显示
      ToastUtil.show('external_media_saved_parsing_bg'.tr);
    } else if (err.isNotEmpty && total == 0) {
      ToastUtil.show('external_media_sync_failed'.tr);
    } else {
      ToastUtil.show(
        successKey.trParams({'added': '${res['added'] ?? 0}'}),
      );
    }
  }

  void _openSourceEditor({ExternalSource? source}) {
    final defaultZone = source?.zone ??
        (ctrl.activeZone.value == ExternalZone.all ? 'video' : ctrl.activeZone.value);
    final nameCtrl = TextEditingController(text: source?.name ?? '');
    final urlCtrl = TextEditingController(text: source?.urls.join('\n') ?? '');
    final selectedZone = defaultZone.obs;

    Get.dialog(
      AlertDialog(
        title: Text(source == null ? 'external_media_add_source'.tr : 'external_media_edit_source'.tr),
        content: SizedBox(
          width: double.maxFinite,
          child: SingleChildScrollView(
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                Obx(() => Wrap(spacing: 6, runSpacing: 4, children: [
                  Text('external_media_zone'.tr),
                  const SizedBox(width: 6),
                  ...[['video', 'external_media_zone_video'],
                      ['short', 'external_media_zone_short'],
                      ['image', 'external_media_zone_image'],
                      ['magnet', 'external_media_zone_magnet']].map((z) => Padding(
                    padding: const EdgeInsets.only(right: 6),
                    child: ChoiceChip(
                      label: Text(z[1].tr),
                      selected: selectedZone.value == z[0],
                      onSelected: (_) => selectedZone.value = z[0],
                    ),
                  )),
                ])),
                const SizedBox(height: 10),
                TextField(
                  controller: nameCtrl,
                  decoration: InputDecoration(
                    labelText: 'external_media_source_name'.tr,
                    border: const OutlineInputBorder(),
                  ),
                ),
                const SizedBox(height: 10),
                TextField(
                  controller: urlCtrl,
                  maxLines: 6,
                  minLines: 3,
                  decoration: InputDecoration(
                    labelText: 'external_media_source_urls'.tr,
                    hintText: 'external_media_source_urls_hint'.tr,
                    helperText: 'external_media_sources_desc'.tr,
                    helperMaxLines: 2,
                    border: const OutlineInputBorder(),
                  ),
                ),
              ],
            ),
          ),
        ),
        actions: [
          TextButton(onPressed: () => Get.back(), child: Text('cancel'.tr)),
          TextButton(
            onPressed: () {
              final urls = urlCtrl.text.split(RegExp(r'\r?\n')).map((e) => e.trim()).where((e) => e.isNotEmpty).toList();
              final name = nameCtrl.text.trim();
              if (name.isEmpty) {
                ToastUtil.show('external_media_source_name_required'.tr);
                return;
              }
              if (urls.isEmpty) {
                ToastUtil.show('external_media_source_urls_required'.tr);
                return;
              }
              final editId = source?.id ?? 0;
              final zone = selectedZone.value;
              // 先关闭弹窗并立即给出反馈；连续添加会由控制器排队逐个保存解析
              Get.back();
              unawaited(_submitSourceSave(
                id: editId,
                zone: zone,
                name: name,
                urls: urls,
                successKey: 'external_media_source_saved',
              ));
            },
            child: Text('save'.tr),
          ),
        ],
      ),
    );
  }

  /// 分类标签加链接：在已有源下新建/编辑该网站的一个分类页（分类标签 = 子源），
  /// 入库后主界面标签页右侧下拉按「源 → 分类标签」切换查看。
  void _openCategoryDialog({ExternalSource? parent, ExternalSource? category}) {
    if (parent == null && category != null) {
      final matched = ctrl.sources.where((s) => s.id == category.parentId).toList();
      if (matched.isNotEmpty) parent = matched.first;
    }
    final parentSource = parent;
    final nameCtrl = TextEditingController(text: category?.name ?? '');
    final urlCtrl =
        TextEditingController(text: category?.urls.join('\n') ?? '');

    Get.dialog(
      AlertDialog(
        title: Text(category == null
            ? 'external_media_category_add'.tr
            : 'external_media_category_edit'.tr),
        content: SizedBox(
          width: double.maxFinite,
          child: SingleChildScrollView(
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                if (parentSource == null)
                  Text(
                    'external_media_category_need_source'.tr,
                    style: TextStyle(
                      fontSize: 12,
                      color: Theme.of(context).colorScheme.error,
                    ),
                  )
                else
                  Container(
                    padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 6),
                    decoration: BoxDecoration(
                      color: Theme.of(context)
                          .colorScheme
                          .surfaceContainerHighest
                          .withValues(alpha: 0.5),
                      borderRadius: BorderRadius.circular(8),
                    ),
                    child: Row(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        const Icon(Icons.folder_outlined, size: 16),
                        const SizedBox(width: 6),
                        Flexible(
                          child: Text(
                            '${'external_media_category_parent'.tr}: ${parentSource.name}',
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: const TextStyle(fontSize: 12),
                          ),
                        ),
                      ],
                    ),
                  ),
                const SizedBox(height: 10),
                TextField(
                  controller: nameCtrl,
                  decoration: InputDecoration(
                    labelText: 'external_media_category_name'.tr,
                    border: const OutlineInputBorder(),
                  ),
                ),
                const SizedBox(height: 10),
                TextField(
                  controller: urlCtrl,
                  maxLines: 6,
                  minLines: 3,
                  decoration: InputDecoration(
                    labelText: 'external_media_category_urls'.tr,
                    hintText: 'external_media_category_urls_hint'.tr,
                    border: const OutlineInputBorder(),
                  ),
                ),
              ],
            ),
          ),
        ),
        actions: [
          TextButton(onPressed: () => Get.back(), child: Text('cancel'.tr)),
          TextButton(
            onPressed: () {
              final urls = urlCtrl.text
                  .split(RegExp(r'\r?\n'))
                  .map((e) => e.trim())
                  .where((e) => e.isNotEmpty)
                  .toList();
              final name = nameCtrl.text.trim();
              if (name.isEmpty) {
                ToastUtil.show('external_media_category_name_required'.tr);
                return;
              }
              if (urls.isEmpty) {
                ToastUtil.show('external_media_category_urls_required'.tr);
                return;
              }
              if (parentSource == null) {
                ToastUtil.show('external_media_category_need_source'.tr);
                return;
              }
              final editId = category?.id ?? 0;
              final parentId = parentSource.id;
              final zone = parentSource.zone;
              Get.back();
              unawaited(_submitSourceSave(
                id: editId,
                zone: zone,
                name: name,
                urls: urls,
                parentId: parentId,
                successKey: 'external_media_category_saved_new',
              ));
            },
            child: Text('save'.tr),
          ),
        ],
      ),
    );
  }

  Future<void> _deleteSource(int id) async {
    final confirmed = await DialogUtil.showConfirmDialog(
      title: 'need_confirm'.tr,
      content: 'external_media_source_delete_confirm'.tr,
      confirmText: 'delete'.tr,
      cancelText: 'cancel'.tr,
    );
    if (confirmed != true) return;
    final ok = await ctrl.removeSource(id);
    if (ok && mounted) {
      final stillExists = ctrl.sources.any((s) => s.id == _sourceFilterId);
      if (_sourceFilterId == id || (_sourceFilterId > 0 && !stillExists)) {
        setState(() => _sourceFilterId = 0);
        unawaited(ctrl.loadGrid(refresh: true));
      }
    }
    ToastUtil.show(ok ? 'external_media_deleted'.tr : 'operation_failed'.tr);
  }

  // ---------- 下载喜爱 ----------

  void _startDownloadFavorites() {
    Get.dialog(
      Obx(() {
        final task = ctrl.downloadTask.value;
        return AlertDialog(
          title: Text('external_media_download_favorites'.tr),
          content: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text('${'external_media_download_root'.tr}:'),
              const SizedBox(height: 6),
              Text(ctrl.downloadRoot.value.isEmpty ? '-' : ctrl.downloadRoot.value,
                  style: const TextStyle(fontSize: 12)),
              const SizedBox(height: 12),
              if (task != null) ...[
                Text('${task.done}/${task.total} · ${task.status}'),
                const SizedBox(height: 6),
                LinearProgressIndicator(value: task.total > 0 ? task.done / task.total : null),
                const SizedBox(height: 6),
                Text(task.message, style: const TextStyle(fontSize: 11)),
              ] else
                Text('external_media_download_favorites_hint'.tr),
            ],
          ),
          actions: [
            TextButton(onPressed: () => Get.back(), child: Text('close'.tr)),
            TextButton(
              onPressed: () => unawaited(_editDownloadRoot()),
              child: Text('external_media_set_root'.tr),
            ),
            TextButton(
              onPressed: () async {
                final t = await ctrl.startDownloadFavorites();
                if (t == null || t.total == 0) {
                  ToastUtil.show('external_media_no_favorites'.tr);
                } else {
                  ToastUtil.show('external_media_download_started'.tr);
                }
              },
              child: Text('external_media_start'.tr),
            ),
          ],
        );
      }),
    );
  }

  Future<void> _editDownloadRoot() async {
    final picked = await showFolderPickerBottomSheet(
      context,
      multiSelect: false,
      allowFileSelect: false,
    );
    if (!mounted || picked == null || picked.isEmpty) return;
    final root = picked.first.trim();
    if (root.isEmpty) return;
    final saved = await ctrl.setDownloadRoot(root);
    if (!mounted) return;
    ToastUtil.show(saved ? 'external_media_root_saved'.tr : 'operation_failed'.tr);
  }

  static String _fmtBytes(num? n) {
    final v = (n ?? 0).toDouble();
    if (v < 1024) return '${v.toStringAsFixed(0)} B';
    if (v < 1024 * 1024) return '${(v / 1024).toStringAsFixed(1)} KB';
    if (v < 1024 * 1024 * 1024) return '${(v / 1024 / 1024).toStringAsFixed(1)} MB';
    return '${(v / 1024 / 1024 / 1024).toStringAsFixed(2)} GB';
  }

  /// 统一缓存管理：指定缓存根目录（选择模式）、查看各分区占用、按分区清理。
  /// 用户诉求：缓存放一个可指定路径的统一目录，分区独立（图片/视频/短视频/磁力），
  /// 方便直接清理，不强制限制大小（大了自己清）。
  Future<void> _openCacheManageDialog() async {
    await ctrl.loadCacheRoot();
    if (!mounted) return;
    const zoneLabels = <String, String>{
      'image': 'external_media_cache_zone_image',
      'video': 'external_media_cache_zone_video',
      'short': 'external_media_cache_zone_short',
      'magnet': 'external_media_cache_zone_magnet',
    };
    final clearing = ''.obs; // 空闲 ''；正在清理时为 'all' 或分区名
    final clearMsg = ''.obs;

    Future<void> runClear(String zone) async {
      if (clearing.value.isNotEmpty) return;
      clearing.value = zone.isEmpty ? 'all' : zone;
      clearMsg.value = '';
      try {
        final r = await ctrl.clearCache(zone: zone);
        if (r.isEmpty) {
          clearMsg.value = 'operation_failed'.tr;
        } else {
          final deleted = (r['deleted'] ?? 0) as num;
          final failed = (r['failed'] ?? 0) as num;
          final remaining = (r['remaining'] ?? 0) as num;
          if (failed == 0 && remaining == 0) {
            clearMsg.value = '${'external_media_cache_cleared'.tr} · $deleted';
          } else {
            clearMsg.value =
                '${'external_media_cache_cleared'.tr} $deleted · ${'external_media_cache_clear_partial'.tr} $remaining';
          }
        }
        ToastUtil.show(clearMsg.value);
      } finally {
        clearing.value = '';
      }
    }

    Get.dialog(
      Obx(() {
        final busy = clearing.value.isNotEmpty;
        return AlertDialog(
          title: Text('external_media_cache_manage'.tr),
          content: SingleChildScrollView(
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text('${'external_media_cache_root'.tr}:'),
                const SizedBox(height: 4),
                Text(
                  ctrl.cacheRoot.value.isEmpty ? '-' : ctrl.cacheRoot.value,
                  style: const TextStyle(fontSize: 12),
                ),
                const SizedBox(height: 8),
                Row(
                  children: [
                    OutlinedButton.icon(
                      onPressed: () async {
                        final picked = await showFolderPickerBottomSheet(
                          context,
                          multiSelect: false,
                          allowFileSelect: false,
                        );
                        if (picked == null || picked.isEmpty) return;
                        final root = picked.first.trim();
                        if (root.isEmpty) return;
                        final ok = await ctrl.setCacheRoot(root);
                        ToastUtil.show(ok
                            ? 'external_media_root_saved'.tr
                            : 'operation_failed'.tr);
                      },
                      icon: const Icon(Icons.folder_open, size: 16),
                      label: Text('external_media_set_root'.tr),
                    ),
                    const SizedBox(width: 8),
                    TextButton(
                      onPressed: () async {
                        final ok = await ctrl.setCacheRoot('');
                        ToastUtil.show(ok
                            ? 'external_media_root_saved'.tr
                            : 'operation_failed'.tr);
                      },
                      child: Text('external_media_cache_reset_default'.tr),
                    ),
                  ],
                ),
                const Divider(),
                ...zoneLabels.entries.map((e) {
                  final z = e.key;
                  final info = ctrl.cacheZones[z];
                  final bytes = (info?['bytes'] ?? 0) as num;
                  final files = (info?['files'] ?? 0) as num;
                  return Padding(
                    padding: const EdgeInsets.symmetric(vertical: 4),
                    child: Row(
                      children: [
                        Expanded(
                          child: Column(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: [
                              Text(e.value.tr,
                                  style: const TextStyle(fontSize: 13)),
                              Text(
                                '${_fmtBytes(bytes)} · $files ${'external_media_cache_files'.tr}',
                                style: const TextStyle(fontSize: 11, color: Colors.grey),
                              ),
                            ],
                          ),
                        ),
                        TextButton(
                          onPressed: busy ? null : () => runClear(z),
                          child: clearing.value == z
                              ? Row(
                                  mainAxisSize: MainAxisSize.min,
                                  children: [
                                    const SizedBox(
                                      width: 12,
                                      height: 12,
                                      child: CircularProgressIndicator(strokeWidth: 2),
                                    ),
                                    const SizedBox(width: 6),
                                    Text(
                                      'external_media_cache_clearing'.tr,
                                      style: const TextStyle(fontSize: 12),
                                    ),
                                  ],
                                )
                              : Text('external_media_cache_clear'.tr),
                        ),
                      ],
                    ),
                  );
                }),
                if (clearMsg.value.isNotEmpty) ...[
                  const SizedBox(height: 8),
                  Text(
                    clearMsg.value,
                    style: const TextStyle(fontSize: 12, color: Colors.grey),
                  ),
                ],
              ],
            ),
          ),
          actions: [
            TextButton(
              onPressed: busy ? null : () => runClear(''),
              child: clearing.value == 'all'
                  ? Row(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        const SizedBox(
                          width: 12,
                          height: 12,
                          child: CircularProgressIndicator(strokeWidth: 2),
                        ),
                        const SizedBox(width: 6),
                        Text(
                          'external_media_cache_clearing'.tr,
                          style: const TextStyle(fontSize: 12),
                        ),
                      ],
                    )
                  : Text('external_media_cache_clear_all'.tr),
            ),
            TextButton(onPressed: () => Get.back(), child: Text('close'.tr)),
          ],
        );
      }),
    );
  }

  /// 编辑外链代理地址：填 NAS 上代理监听地址（如 127.0.0.1:7890），空=自动检测；
  /// 支持一键测试「直连 vs 代理」连通性，便于定位解析失败原因。
  Future<void> _editProxy() async {
    final c = TextEditingController(text: ctrl.proxySetting.value);
    final testing = false.obs;
    final testResult = ''.obs;
    final resultColor = Colors.red.obs;
    Future<void> runTest() async {
      testing.value = true;
      testResult.value = '';
      final st = await ctrl.testProxy();
      final d = st['direct'] as Map<String, dynamic>? ?? const {};
      final p = st['proxy'] as Map<String, dynamic>? ?? const {};
      String line(String name, Map<String, dynamic> r) {
        if (r.isEmpty) return '$name: -';
        if (r['ok'] == true) return '$name: OK(${r['status']} ${r['ms']}ms)';
        return '$name: ${'external_media_proxy_test_fail'.tr}(${r['error'] ?? ''})';
      }
      final dOk = d['ok'] == true;
      final pOk = p['ok'] == true;
      testResult.value = '${line('Direct', d)}\n${line('Proxy', p)}';
      resultColor.value = (dOk || pOk) ? Colors.green : Colors.red;
      testing.value = false;
    }
    final ok = await Get.dialog<bool>(
      AlertDialog(
        title: Text('external_media_proxy'.tr),
        content: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            TextField(controller: c, decoration: InputDecoration(
              hintText: 'external_media_proxy_hint'.tr,
              border: const OutlineInputBorder())),
            const SizedBox(height: 6),
            Text('external_media_proxy_desc'.tr,
                style: const TextStyle(fontSize: 12)),
            if (ctrl.proxySystemDetected.value.isNotEmpty) ...[
              const SizedBox(height: 6),
              Text('external_media_proxy_detected'
                      .trParams({'proxy': ctrl.proxySystemDetected.value}),
                  style: const TextStyle(fontSize: 12, color: Colors.grey)),
            ],
            const SizedBox(height: 8),
            Obx(() => TextButton.icon(
                  onPressed: testing.value ? null : () => unawaited(runTest()),
                  icon: testing.value
                      ? const SizedBox(width: 14, height: 14,
                          child: CircularProgressIndicator(strokeWidth: 2))
                      : const Icon(Icons.network_ping, size: 18),
                  label: Text(testing.value
                      ? 'external_media_proxy_testing'.tr
                      : 'external_media_proxy_test'.tr),
                )),
            Obx(() => testResult.value.isEmpty
                ? const SizedBox.shrink()
                : Text(testResult.value,
                    style: TextStyle(fontSize: 12, color: resultColor.value))),
          ],
        ),
        actions: [
          TextButton(onPressed: () => Get.back(result: false), child: Text('cancel'.tr)),
          TextButton(onPressed: () => Get.back(result: true), child: Text('save'.tr)),
        ],
      ),
    );
    if (ok == true) {
      final saved = await ctrl.setProxy(c.text.trim());
      ToastUtil.show(saved ? 'external_media_proxy_saved'.tr : 'operation_failed'.tr);
    }
  }

  // ---------- 导入 / 删除 ----------

  void _openImportDialog() {
    _input.clear();
    final selectedZone = 'auto'.obs;
    unawaited(ctrl.loadLinks());
    Get.dialog(
      AlertDialog(
        title: Text('external_media_import_title'.tr),
        content: SizedBox(
          width: double.maxFinite,
          child: ConstrainedBox(
            constraints: const BoxConstraints(maxHeight: 480),
            child: SingleChildScrollView(
              child: Column(
                mainAxisSize: MainAxisSize.min,
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text('external_media_import_hint'.tr, style: const TextStyle(fontSize: 12)),
                  const SizedBox(height: 10),
                  Obx(() => Wrap(
                    spacing: 6,
                    runSpacing: 4,
                    children: [
                      _importZoneChip(selectedZone, 'auto', 'external_media_zone_auto'.tr),
                      _importZoneChip(selectedZone, 'image', 'external_media_zone_image'.tr),
                      _importZoneChip(selectedZone, 'video', 'external_media_zone_video'.tr),
                      _importZoneChip(selectedZone, 'short', 'external_media_zone_short'.tr),
                        _importZoneChip(selectedZone, 'magnet', 'external_media_zone_magnet'.tr),
                    ],
                  )),
                  const SizedBox(height: 10),
                  TextField(
                    controller: _input,
                    maxLines: 5,
                    minLines: 3,
                    decoration: InputDecoration(
                      hintText: 'external_media_import_placeholder'.tr,
                      border: const OutlineInputBorder(),
                    ),
                  ),
                  const SizedBox(height: 14),
                  Row(
                    children: [
                      Text('external_media_links_archive'.tr,
                          style: const TextStyle(fontSize: 13, fontWeight: FontWeight.w600)),
                      const SizedBox(width: 6),
                      Obx(() => Text('${ctrl.links.length}',
                          style: TextStyle(fontSize: 12, color: Theme.of(context).hintColor))),
                    ],
                  ),
                  const SizedBox(height: 4),
                  // 链接存档：打开添加就能看到之前添加过的链接，可修改/移除
                  Obx(() {
                    if (ctrl.linksLoading.value && ctrl.links.isEmpty) {
                      return const Padding(
                        padding: EdgeInsets.all(12),
                        child: Center(child: SizedBox(
                          width: 18, height: 18,
                          child: CircularProgressIndicator(strokeWidth: 2),
                        )),
                      );
                    }
                    if (ctrl.links.isEmpty) {
                      return Padding(
                        padding: const EdgeInsets.symmetric(vertical: 8),
                        child: Text('external_media_links_empty'.tr,
                            style: TextStyle(fontSize: 12, color: Theme.of(context).hintColor)),
                      );
                    }
                    return Column(
                      children: ctrl.links
                          .map((r) => ListTile(
                                dense: true,
                                contentPadding: const EdgeInsets.symmetric(horizontal: 4),
                                leading: Icon(_zoneIcon(r.zone), size: 18),
                                title: Text(
                                  r.displayTitle,
                                  maxLines: 1,
                                  overflow: TextOverflow.ellipsis,
                                  style: const TextStyle(fontSize: 13),
                                ),
                                subtitle: Text(
                                  r.url,
                                  maxLines: 2,
                                  overflow: TextOverflow.ellipsis,
                                  style: const TextStyle(fontSize: 11),
                                ),
                                trailing: Row(
                                  mainAxisSize: MainAxisSize.min,
                                  children: [
                                    IconButton(
                                      tooltip: 'external_media_link_edit'.tr,
                                      icon: const Icon(Icons.edit_outlined, size: 18),
                                      onPressed: () => _editLinkDialog(r),
                                    ),
                                    IconButton(
                                      tooltip: 'delete'.tr,
                                      icon: const Icon(Icons.delete_outline, size: 18),
                                      onPressed: () => unawaited(_deleteLink(r)),
                                    ),
                                  ],
                                ),
                              ))
                          .toList(),
                    );
                  }),
                ],
              ),
            ),
          ),
        ),
        actions: [
          TextButton(onPressed: () => Get.back(), child: Text('close'.tr)),
          Obx(() => TextButton(
            onPressed: ctrl.importing.value ? null : () => _doImport(selectedZone.value),
            child: ctrl.importing.value
                ? const SizedBox(width: 18, height: 18, child: CircularProgressIndicator(strokeWidth: 2))
                : Text('confirm'.tr),
          )),
        ],
      ),
    );
  }

  IconData _zoneIcon(String zone) {
    switch (zone) {
      case 'image':
        return Icons.image_outlined;
      case 'video':
        return Icons.movie_outlined;
      case 'short':
        return Icons.smartphone_outlined;
      case 'magnet':
        return Icons.travel_explore;
      default:
        return Icons.link;
    }
  }

  Widget _importZoneChip(RxString selectedZone, String value, String label) {
    return ChoiceChip(
      label: Text(label),
      selected: selectedZone.value == value,
      onSelected: (_) => selectedZone.value = value,
    );
  }

  Future<void> _doImport(String zone) async {
    final text = _input.text.trim();
    if (text.isEmpty) return;
    final selected = zone == 'auto' ? '' : zone;
    final result = await ctrl.importLinksFromText(text, zone: selected);
    if (!mounted) return;
    _input.clear();
    ToastUtil.show('external_media_import_result'.trParams({
      'added': '${result['added'] ?? 0}',
      'skipped': '${result['skipped'] ?? 0}',
    }));
  }

  /// 修改存档链接：更新 URL/名称/分区并重新解析，旧链接解析出的内容自动清理
  void _editLinkDialog(ExternalLinkRecord r) {
    final urlCtrl = TextEditingController(text: r.url);
    final nameCtrl = TextEditingController(text: r.name);
    final selectedZone = (r.zone.isEmpty ? 'auto' : r.zone).obs;
    final saving = false.obs;
    Get.dialog(
      AlertDialog(
        title: Text('external_media_link_edit'.tr),
        content: SizedBox(
          width: double.maxFinite,
          child: SingleChildScrollView(
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Obx(() => Wrap(
                      spacing: 6,
                      runSpacing: 4,
                      children: [
                        _importZoneChip(selectedZone, 'auto', 'external_media_zone_auto'.tr),
                        _importZoneChip(selectedZone, 'image', 'external_media_zone_image'.tr),
                        _importZoneChip(selectedZone, 'video', 'external_media_zone_video'.tr),
                        _importZoneChip(selectedZone, 'short', 'external_media_zone_short'.tr),
                        _importZoneChip(selectedZone, 'magnet', 'external_media_zone_magnet'.tr),
                      ],
                    )),
                const SizedBox(height: 10),
                TextField(
                  controller: nameCtrl,
                  decoration: InputDecoration(
                    labelText: 'external_media_link_name'.tr,
                    border: const OutlineInputBorder(),
                  ),
                ),
                const SizedBox(height: 10),
                TextField(
                  controller: urlCtrl,
                  maxLines: 3,
                  minLines: 2,
                  decoration: InputDecoration(
                    labelText: 'external_media_link_url'.tr,
                    border: const OutlineInputBorder(),
                  ),
                ),
              ],
            ),
          ),
        ),
        actions: [
          TextButton(
              onPressed: saving.value ? null : () => Get.back(),
              child: Text('cancel'.tr)),
          Obx(() => TextButton(
                onPressed: saving.value
                    ? null
                    : () async {
                        final url = urlCtrl.text.trim();
                        if (url.isEmpty) return;
                        saving.value = true;
                        Map<String, dynamic> res;
                        try {
                          res = await ctrl.saveLink(
                            id: r.id,
                            url: url,
                            zone: selectedZone.value == 'auto'
                                ? ''
                                : selectedZone.value,
                            name: nameCtrl.text.trim(),
                          );
                        } catch (_) {
                          res = {'ok': false, 'added': 0};
                        } finally {
                          saving.value = false;
                        }
                        if (!mounted) return;
                        Get.back();
                        if (res['ok'] == true) {
                          ToastUtil.show('external_media_link_saved'
                              .trParams({'added': '${res['added'] ?? 0}'}));
                        } else {
                          ToastUtil.show('operation_failed'.tr);
                        }
                      },
                child: saving.value
                    ? const SizedBox(
                        width: 16,
                        height: 16,
                        child: CircularProgressIndicator(strokeWidth: 2),
                      )
                    : Text('save'.tr),
              )),
        ],
      ),
    );
  }

  Future<void> _deleteLink(ExternalLinkRecord r) async {
    final confirmed = await DialogUtil.showConfirmDialog(
      title: 'need_confirm'.tr,
      content: 'external_media_link_delete_confirm'.tr,
      confirmText: 'delete'.tr,
      cancelText: 'cancel'.tr,
    );
    if (confirmed != true) return;
    final ok = await ctrl.removeLink(r.id);
    if (mounted) {
      ToastUtil.show(ok ? 'external_media_link_deleted'.tr : 'operation_failed'.tr);
    }
  }

  Future<void> _delete(ExternalMediaItem item) async {
    final confirmed = await DialogUtil.showConfirmDialog(
      title: 'need_confirm'.tr,
      content: 'external_media_delete_confirm'.tr,
      confirmText: 'delete'.tr,
      cancelText: 'cancel'.tr,
    );
    if (confirmed != true) return;
    final ok = await ctrl.removeItem(item.id);
    ToastUtil.show(ok ? 'external_media_deleted'.tr : 'operation_failed'.tr);
  }
}

/// 分类标签下拉菜单项（child 为缩进显示的源下分类标签）。
class _CategoryMenuEntry {
  final int id;
  final String label;
  final bool child;

  const _CategoryMenuEntry({
    required this.id,
    required this.label,
    this.child = false,
  });
}

/// 外链图集浏览：打开时按链接解析图片（网页 → 页面内图片；直链图片 → 单张），
/// 左右滑切换，双指缩放，右上角可重新解析。
class ExternalImageViewer extends StatefulWidget {
  final ExternalMediaItem item;
  const ExternalImageViewer({super.key, required this.item});

  @override
  State<ExternalImageViewer> createState() => _ExternalImageViewerState();
}

class _ExternalImageViewerState extends State<ExternalImageViewer> {
  final ExternalMediaController _ctrl = ExternalMediaController.instance;
  final List<String> _urls = <String>[];
  String _title = '';
  bool _loading = true;
  bool _failed = false;
  bool _started = false;
  int _index = 0;
  PageController _page = PageController();

  @override
  void initState() {
    super.initState();
    _title = widget.item.displayTitle;
    if (widget.item.isImage) {
      // 直链图片先立即展示，再异步探测是否有更多
      _urls.add(widget.item.url);
      _loading = false;
      _started = true;
    }
    unawaited(_load());
  }

  @override
  void dispose() {
    _page.dispose();
    super.dispose();
  }

  Future<void> _load({bool refresh = false}) async {
    if (mounted && refresh) {
      setState(() => _loading = _urls.isEmpty);
    }
    final res = await _ctrl.loadItemImages(widget.item, refresh: refresh);
    if (!mounted) return;
    final urls = res?.images ?? const <String>[];
    setState(() {
      _loading = false;
      if (res != null && res.title.isNotEmpty) _title = res.title;
      if (urls.isNotEmpty) {
        final changed = urls.length != _urls.length ||
            (_urls.isNotEmpty && urls.first != _urls.first);
        _urls
          ..clear()
          ..addAll(urls);
        if (!_started || changed) {
          _started = true;
          _index = 0;
          _page.dispose();
          _page = PageController(initialPage: 0);
        }
      }
      _failed = _urls.isEmpty;
    });
    if (refresh) {
      ToastUtil.show(urls.isNotEmpty
          ? 'external_media_images_loaded'.trParams({'count': '${urls.length}'})
          : 'external_media_no_images'.tr);
    }
  }

  String _proxyUrl(String url) =>
      ExternalMediaApiService.instance.imageProxyUrl(url, referer: widget.item.url);

  @override
  Widget build(BuildContext context) {
    final counter = _urls.isEmpty ? '' : '${_index + 1}/${_urls.length}';
    return Scaffold(
      backgroundColor: Colors.black,
      appBar: AppBar(
        backgroundColor: Colors.black,
        foregroundColor: Colors.white,
        title: Text(
          _title.isEmpty ? counter : (counter.isEmpty ? _title : '$counter · $_title'),
          maxLines: 1,
          overflow: TextOverflow.ellipsis,
          style: const TextStyle(fontSize: 15),
        ),
        leading: IconButton(
          icon: const Icon(Icons.close),
          onPressed: () => Get.back(),
        ),
        actions: [
          IconButton(
            icon: const Icon(Icons.refresh),
            tooltip: 'external_media_reparse'.tr,
            onPressed: () => unawaited(_load(refresh: true)),
          ),
        ],
      ),
      body: _loading
          ? Center(
              child: Column(
                mainAxisSize: MainAxisSize.min,
                children: [
                  const CircularProgressIndicator(color: Colors.white70),
                  const SizedBox(height: 12),
                  Text('external_media_images_loading'.tr,
                      style: const TextStyle(color: Colors.white70)),
                ],
              ),
            )
          : _failed
              ? Center(
                  child: Padding(
                    padding: const EdgeInsets.all(24),
                    child: Column(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        const Icon(Icons.image_not_supported_outlined,
                            color: Colors.white54, size: 48),
                        const SizedBox(height: 12),
                        Text('external_media_no_images'.tr,
                            textAlign: TextAlign.center,
                            style: const TextStyle(color: Colors.white70)),
                        const SizedBox(height: 16),
                        OutlinedButton.icon(
                          onPressed: () => unawaited(_load(refresh: true)),
                          icon: const Icon(Icons.refresh),
                          label: Text('external_media_reparse'.tr),
                        ),
                      ],
                    ),
                  ),
                )
              : PageView.builder(
                  controller: _page,
                  itemCount: _urls.length,
                  onPageChanged: (i) => setState(() => _index = i),
                  itemBuilder: (context, i) {
                    final url = _urls[i];
                    return InteractiveViewer(
                      maxScale: 5,
                      child: Center(
                        child: Image.network(
                          _proxyUrl(url),
                          fit: BoxFit.contain,
                          loadingBuilder: (context, child, progress) {
                            if (progress == null) return child;
                            return const Center(
                                child: CircularProgressIndicator(color: Colors.white70));
                          },
                          errorBuilder: (_, _, _) => Center(
                            child: Text('external_media_image_failed'.tr,
                                style: const TextStyle(color: Colors.white70)),
                          ),
                        ),
                      ),
                    );
                  },
                ),
    );
  }
}
