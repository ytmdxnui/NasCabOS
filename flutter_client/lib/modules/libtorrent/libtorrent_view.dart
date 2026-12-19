import 'package:flutter/material.dart';
import 'package:get/get.dart';

import 'controller/libtorrent_controller.dart';
import 'utils/lt_format.dart';
import 'utils/lt_nav.dart';
import 'utils/lt_prepare.dart';
import 'views/libtorrent_add_dialog.dart';
import 'views/libtorrent_task_actions.dart';
import 'views/libtorrent_task_tile.dart';

class LibtorrentView extends StatelessWidget {
  final bool appMode;
  const LibtorrentView({super.key, this.appMode = false});

  @override
  Widget build(BuildContext context) {
    final ctrl = LibtorrentController.instance;
    return LayoutBuilder(
      builder: (context, constraints) {
        final wide = constraints.maxWidth >= 900;
        return Scaffold(
          appBar: AppBar(
            title: Row(
              children: [
                const Icon(Icons.download_for_offline_outlined, size: 22),
                const SizedBox(width: 8),
                Flexible(
                  child: Text(
                    'app_libtorrent'.tr,
                    overflow: TextOverflow.ellipsis,
                  ),
                ),
              ],
            ),
            actions: [
              IconButton(
                tooltip: 'libtorrent_add'.tr,
                icon: const Icon(Icons.add_circle_outline),
                onPressed: ctrl.operating.value ? null : () => _showAdd(context),
              ),
              IconButton(
                tooltip: 'refresh'.tr,
                icon: const Icon(Icons.refresh),
                onPressed: () => ctrl.refreshAll(),
              ),
              PopupMenuButton<String>(
                tooltip: 'more'.tr,
                onSelected: (v) {
                  if (v == 'settings') {
                    _openSettings(context);
                  } else if (v == 'start') {
                    ctrl.startService();
                  } else if (v == 'stop') {
                    _confirmStop(ctrl);
                  } else if (v == 'about') {
                    _showAbout(context);
                  }
                },
                itemBuilder: (_) => [
                  PopupMenuItem(
                    value: 'settings',
                    child: Text('libtorrent_settings'.tr),
                  ),
                  PopupMenuItem(
                    value: 'start',
                    child: Text('libtorrent_start_service'.tr),
                  ),
                  PopupMenuItem(
                    value: 'stop',
                    child: Text('libtorrent_stop_service'.tr),
                  ),
                  PopupMenuItem(
                    value: 'about',
                    child: Text('libtorrent_about'.tr),
                  ),
                ],
              ),
              const SizedBox(width: 4),
            ],
          ),
          drawer: wide ? null : Drawer(child: SafeArea(child: _Sidebar(onNavigate: () {
            if (Navigator.of(context).canPop()) Navigator.of(context).pop();
          }))),
          floatingActionButton: wide
              ? null
              : FloatingActionButton(
                  onPressed: () => _showAdd(context),
                  tooltip: 'libtorrent_add'.tr,
                  child: const Icon(Icons.add),
                ),
          body: SafeArea(
            child: Row(
              children: [
                if (wide) const SizedBox(width: 220, child: _Sidebar()),
                if (wide) const VerticalDivider(width: 1),
                Expanded(
                  child: Column(
                    children: [
                      const _Toolbar(),
                      Expanded(child: _TaskArea(wide: wide)),
                      const _StatusBar(),
                    ],
                  ),
                ),
              ],
            ),
          ),
        );
      },
    );
  }

  void _showAdd(BuildContext context) {
    showDialog<String>(
      context: context,
      barrierDismissible: false,
      builder: (_) => const LibtorrentAddDialog(),
    ).then((hash) async {
      // 添加的是一条磁力：弹窗关闭后直接进入「先选文件再下载」流程（不立即下载）。
      if (hash != null && hash.isNotEmpty && context.mounted) {
        await prepareTaskByHash(context, hash, play: false);
      }
    });
  }

  /// 用 Navigator.push 而不是 Get.to：GetX 在 web 上会给匿名页面生成
  /// `#/minified:SI` 这类临时路由，刷新后无法还原，页面直接白屏。
  void _openSettings(BuildContext context) => openLibtorrentSettings(context);

  void _confirmStop(LibtorrentController ctrl) {
    Get.dialog(
      AlertDialog(
        title: Text('libtorrent_stop_service'.tr),
        content: Text('libtorrent_stop_confirm'.tr),
        actions: [
          TextButton(onPressed: () => Get.back(), child: Text('cancel'.tr)),
          TextButton(
            onPressed: () {
              Get.back();
              ctrl.stopService();
            },
            child: Text('confirm'.tr),
          ),
        ],
      ),
    );
  }

  void _showAbout(BuildContext context) {
    showDialog<void>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: Text('libtorrent_about'.tr),
        content: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text('libtorrent_about_desc'.tr),
            const SizedBox(height: 8),
            const Text('Engine: libtorrent-rasterbar 2.1',
                style: TextStyle(fontSize: 12)),
            const Text('Sidecar: nas_torrent.exe',
                style: TextStyle(fontSize: 12)),
          ],
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(ctx).pop(),
            child: Text('ok'.tr),
          ),
        ],
      ),
    );
  }
}

class _Sidebar extends StatelessWidget {
  final VoidCallback? onNavigate;
  const _Sidebar({this.onNavigate});

  @override
  Widget build(BuildContext context) {
    final ctrl = LibtorrentController.instance;
    final theme = Theme.of(context);
    return Material(
      color: theme.colorScheme.surfaceContainerLow,
      child: Column(
        children: [
          Expanded(
            child: Obx(() {
              return ListView(
                padding: const EdgeInsets.symmetric(vertical: 8),
                children: [
                  _navTile(
                    context,
                    icon: Icons.all_inbox_outlined,
                    label: 'libtorrent_filter_all'.tr,
                    count: ctrl.allTasks.length,
                    filter: LtStatusFilter.all,
                  ),
                  _navTile(
                    context,
                    icon: Icons.arrow_circle_down,
                    label: 'libtorrent_filter_downloading'.tr,
                    count: ctrl.countFor(LtStatusFilter.downloading),
                    filter: LtStatusFilter.downloading,
                  ),
                  _navTile(
                    context,
                    icon: Icons.check_circle_outline,
                    label: 'libtorrent_filter_completed'.tr,
                    count: ctrl.countFor(LtStatusFilter.completed),
                    filter: LtStatusFilter.completed,
                  ),
                  _navTile(
                    context,
                    icon: Icons.file_upload_outlined,
                    label: 'libtorrent_filter_seeding'.tr,
                    count: ctrl.countFor(LtStatusFilter.seeding),
                    filter: LtStatusFilter.seeding,
                  ),
                  _navTile(
                    context,
                    icon: Icons.pause_circle_outline,
                    label: 'libtorrent_filter_paused'.tr,
                    count: ctrl.countFor(LtStatusFilter.paused),
                    filter: LtStatusFilter.paused,
                  ),
                  _navTile(
                    context,
                    icon: Icons.error_outline,
                    label: 'libtorrent_filter_error'.tr,
                    count: ctrl.countFor(LtStatusFilter.error),
                    filter: LtStatusFilter.error,
                  ),
                  _navTile(
                    context,
                    icon: Icons.delete_outline,
                    label: 'libtorrent_trash'.tr,
                    count: ctrl.countFor(LtStatusFilter.trash),
                    filter: LtStatusFilter.trash,
                  ),
                  const Divider(height: 20),
                  Padding(
                    padding: const EdgeInsets.fromLTRB(16, 0, 4, 4),
                    child: Row(
                      children: [
                        Expanded(
                          child: Text(
                            'libtorrent_tags'.tr,
                            style: theme.textTheme.labelMedium?.copyWith(
                              color: theme.colorScheme.primary,
                              fontWeight: FontWeight.w600,
                            ),
                          ),
                        ),
                        IconButton(
                          visualDensity: VisualDensity.compact,
                          tooltip: 'libtorrent_new_tag'.tr,
                          icon: const Icon(Icons.add, size: 18),
                          onPressed: () => _createTag(context),
                        ),
                      ],
                    ),
                  ),
                  if (ctrl.tags.isEmpty)
                    Padding(
                      padding: const EdgeInsets.symmetric(
                          horizontal: 16, vertical: 4),
                      child: Text(
                        'libtorrent_no_tags'.tr,
                        style: theme.textTheme.bodySmall,
                      ),
                    )
                  else
                    ...ctrl.tags.map((tag) {
                      final name = (tag['name'] ?? '').toString();
                      final color = ctrl.tagColor(name);
                      final active = ctrl.selectedTag.value == name &&
                          ctrl.statusFilter.value != LtStatusFilter.trash;
                      return ListTile(
                        dense: true,
                        visualDensity: VisualDensity.compact,
                        contentPadding:
                            const EdgeInsets.only(left: 16, right: 4),
                        leading: Icon(Icons.label, size: 16, color: color),
                        title: Text(
                          name,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(
                            fontSize: 13,
                            fontWeight:
                                active ? FontWeight.w600 : FontWeight.normal,
                          ),
                        ),
                        trailing: Row(
                          mainAxisSize: MainAxisSize.min,
                          children: [
                            Text('${ctrl.countForTag(name)}',
                                style: theme.textTheme.bodySmall),
                            PopupMenuButton<String>(
                              padding: EdgeInsets.zero,
                              iconSize: 16,
                              onSelected: (v) {
                                if (v == 'rename') {
                                  _renameTag(context, name);
                                } else if (v == 'delete') {
                                  _deleteTag(context, name);
                                }
                              },
                              itemBuilder: (_) => [
                                PopupMenuItem(
                                  value: 'rename',
                                  child: Text('libtorrent_rename'.tr),
                                ),
                                PopupMenuItem(
                                  value: 'delete',
                                  child: Text('delete'.tr),
                                ),
                              ],
                            ),
                          ],
                        ),
                        selected: active,
                        onTap: () {
                          ctrl.selectedTag.value =
                              ctrl.selectedTag.value == name ? '' : name;
                          if (ctrl.statusFilter.value ==
                              LtStatusFilter.trash) {
                            ctrl.statusFilter.value = LtStatusFilter.all;
                          }
                          onNavigate?.call();
                        },
                      );
                    }),
                ],
              );
            }),
          ),
          const Divider(height: 1),
          _bottomTile(context, Icons.bar_chart_outlined,
              'libtorrent_stats_overview'.tr, () => _showStats(context)),
          // 离线补源池：只放 BT 任务借助 aria2 的补源任务。直链已并入主池，
          // eD2K 也已并入主池，这里不再单列它们的入口。
          _bottomTile(context, Icons.cloud_sync_outlined,
              'libtorrent_offload_pool'.tr, () {
            onNavigate?.call();
            openLibtorrentAria2(context);
          }),
          _bottomTile(context, Icons.settings_outlined,
              'libtorrent_settings'.tr, () {
            onNavigate?.call();
            openLibtorrentSettings(context);
          }),
          _bottomTile(context, Icons.info_outline, 'libtorrent_about'.tr, () {
            showDialog<void>(
              context: context,
              builder: (ctx) => AlertDialog(
                title: Text('libtorrent_about'.tr),
                content: Text('libtorrent_about_desc'.tr),
                actions: [
                  TextButton(
                    onPressed: () => Navigator.of(ctx).pop(),
                    child: Text('ok'.tr),
                  ),
                ],
              ),
            );
          }),
          const SizedBox(height: 4),
        ],
      ),
    );
  }

  Widget _navTile(
    BuildContext context, {
    required IconData icon,
    required String label,
    required int count,
    required LtStatusFilter filter,
  }) {
    final ctrl = LibtorrentController.instance;
    final active = ctrl.statusFilter.value == filter &&
        (filter == LtStatusFilter.trash || ctrl.selectedTag.value.isEmpty);
    return ListTile(
      dense: true,
      visualDensity: VisualDensity.compact,
      contentPadding: const EdgeInsets.only(left: 16, right: 12),
      leading: Icon(icon, size: 18),
      title: Text(
        label,
        maxLines: 1,
        overflow: TextOverflow.ellipsis,
        style: TextStyle(
          fontSize: 13,
          fontWeight: active ? FontWeight.w600 : FontWeight.normal,
        ),
      ),
      trailing: count > 0
          ? Container(
              padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 1),
              decoration: BoxDecoration(
                color: Theme.of(context).colorScheme.surfaceContainerHighest,
                borderRadius: BorderRadius.circular(8),
              ),
              child: Text('$count', style: const TextStyle(fontSize: 11)),
            )
          : null,
      selected: active,
      onTap: () {
        ctrl.statusFilter.value = filter;
        if (filter != LtStatusFilter.trash) ctrl.selectedTag.value = '';
        if (filter == LtStatusFilter.trash) ctrl.loadTrash();
        ctrl.clearSelection();
        onNavigate?.call();
      },
    );
  }

  Widget _bottomTile(
      BuildContext context, IconData icon, String label, VoidCallback onTap) {
    return ListTile(
      dense: true,
      visualDensity: VisualDensity.compact,
      contentPadding: const EdgeInsets.only(left: 16, right: 12),
      leading: Icon(icon, size: 18),
      title: Text(label, style: const TextStyle(fontSize: 13)),
      onTap: onTap,
    );
  }

  Future<void> _createTag(BuildContext context) async {
    final ctrl = LibtorrentController.instance;
    final tc = TextEditingController();
    final name = await showDialog<String>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: Text('libtorrent_new_tag'.tr),
        content: TextField(
          controller: tc,
          autofocus: true,
          maxLength: 40,
          decoration: const InputDecoration(border: OutlineInputBorder()),
          onSubmitted: (v) => Navigator.of(ctx).pop(v.trim()),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(ctx).pop(),
            child: Text('cancel'.tr),
          ),
          TextButton(
            onPressed: () => Navigator.of(ctx).pop(tc.text.trim()),
            child: Text('libtorrent_save'.tr),
          ),
        ],
      ),
    );
    if (name == null || name.isEmpty) return;
    await ctrl.createTag(name);
  }

  Future<void> _renameTag(BuildContext context, String oldName) async {
    final ctrl = LibtorrentController.instance;
    final tc = TextEditingController(text: oldName);
    final name = await showDialog<String>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: Text('libtorrent_rename'.tr),
        content: TextField(
          controller: tc,
          autofocus: true,
          maxLength: 40,
          decoration: const InputDecoration(border: OutlineInputBorder()),
          onSubmitted: (v) => Navigator.of(ctx).pop(v.trim()),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(ctx).pop(),
            child: Text('cancel'.tr),
          ),
          TextButton(
            onPressed: () => Navigator.of(ctx).pop(tc.text.trim()),
            child: Text('libtorrent_save'.tr),
          ),
        ],
      ),
    );
    if (name == null || name.isEmpty || name == oldName) return;
    await ctrl.renameTag(oldName, name);
  }

  Future<void> _deleteTag(BuildContext context, String name) async {
    final ctrl = LibtorrentController.instance;
    final ok = await ltConfirmDialog(
      context,
      title: 'libtorrent_delete_tag'.tr,
      content: 'libtorrent_delete_tag_confirm'.tr,
      confirmText: 'delete'.tr,
      danger: true,
    );
    if (ok) await ctrl.deleteTag(name);
  }

  void _showStats(BuildContext context) {
    final ctrl = LibtorrentController.instance;
    showDialog<void>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: Text('libtorrent_stats_overview'.tr),
        content: Obx(() {
          final s = ctrl.stats;
          final rows = <List<String>>[
            [
              'libtorrent_stats_current_speed'.tr,
              '↓ ${ltFmtSpeed((s['download_rate'] as num?)?.toDouble() ?? 0)}  ↑ ${ltFmtSpeed((s['upload_rate'] as num?)?.toDouble() ?? 0)}'
            ],
            ['libtorrent_stats_downloaded', ltFmtSize((s['total_download'] as num?) ?? 0)],
            ['libtorrent_stats_uploaded', ltFmtSize((s['total_upload'] as num?) ?? 0)],
            ['libtorrent_dht_nodes', '${s['dht_nodes'] ?? 0}'],
            ['libtorrent_peers', '${s['num_peers'] ?? 0}'],
            ['libtorrent_incoming_conn', '${s['incoming_connections'] ?? 0}'],
            ['libtorrent_listen_port', '${s['listen_port'] ?? '--'}'],
          ];
          return SingleChildScrollView(
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: rows
                  .map((r) => Padding(
                        padding: const EdgeInsets.symmetric(vertical: 4),
                        child: Row(
                          children: [
                            Expanded(
                              child: Text(r[0],
                                  style: const TextStyle(fontSize: 13)),
                            ),
                            Text(r[1],
                                style: const TextStyle(
                                    fontSize: 13, fontWeight: FontWeight.w500)),
                          ],
                        ),
                      ))
                  .toList(),
            ),
          );
        }),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(ctx).pop(),
            child: Text('ok'.tr),
          ),
        ],
      ),
    );
  }
}

class _Toolbar extends StatelessWidget {
  const _Toolbar();

  @override
  Widget build(BuildContext context) {
    final ctrl = LibtorrentController.instance;
    final theme = Theme.of(context);
    return Obx(() {
      final selecting =
          ctrl.selectMode.value || ctrl.selectedHashes.isNotEmpty;
      return Container(
        padding: const EdgeInsets.fromLTRB(12, 8, 12, 6),
        child: Column(
          children: [
            Wrap(
              spacing: 8,
              runSpacing: 6,
              crossAxisAlignment: WrapCrossAlignment.center,
              children: [
                SizedBox(
                  width: 240,
                  height: 36,
                  child: TextField(
                    onChanged: (v) => ctrl.searchQuery.value = v,
                    decoration: InputDecoration(
                      prefixIcon: const Icon(Icons.search, size: 18),
                      hintText: 'libtorrent_search_hint'.tr,
                      isDense: true,
                      contentPadding:
                          const EdgeInsets.symmetric(horizontal: 8, vertical: 8),
                      border: OutlineInputBorder(
                        borderRadius: BorderRadius.circular(8),
                      ),
                    ),
                  ),
                ),
                _sortMenu(context, ctrl),
                IconButton(
                  tooltip: ctrl.viewMode.value == 0
                      ? 'libtorrent_view_grid'.tr
                      : 'libtorrent_view_list'.tr,
                  visualDensity: VisualDensity.compact,
                  icon: Icon(ctrl.viewMode.value == 0
                      ? Icons.grid_view
                      : Icons.view_list),
                  onPressed: () => ctrl.viewMode.value =
                      ctrl.viewMode.value == 0 ? 1 : 0,
                ),
                IconButton(
                  tooltip: selecting
                      ? 'libtorrent_cancel_select'.tr
                      : 'libtorrent_select_mode'.tr,
                  visualDensity: VisualDensity.compact,
                  icon: Icon(
                    Icons.checklist,
                    color: selecting ? theme.colorScheme.primary : null,
                  ),
                  onPressed: ctrl.toggleSelectMode,
                ),
                IconButton(
                  tooltip: 'libtorrent_pause_all'.tr,
                  visualDensity: VisualDensity.compact,
                  icon: const Icon(Icons.pause_circle_outline),
                  onPressed: ctrl.pauseAll,
                ),
                IconButton(
                  tooltip: 'libtorrent_resume_all'.tr,
                  visualDensity: VisualDensity.compact,
                  icon: const Icon(Icons.play_circle_outline),
                  onPressed: ctrl.resumeAll,
                ),
              ],
            ),
            if (selecting)
              Padding(
                padding: const EdgeInsets.only(top: 6),
                child: Row(
                  children: [
                    Text(
                      '${'libtorrent_selected_n'.tr}: ${ctrl.selectedHashes.length}',
                      style: theme.textTheme.bodySmall,
                    ),
                    const Spacer(),
                    TextButton(
                      onPressed: ctrl.batchResume,
                      child: Text('task_resume'.tr),
                    ),
                    TextButton(
                      onPressed: ctrl.batchPause,
                      child: Text('pause'.tr),
                    ),
                    TextButton(
                      onPressed: ctrl.batchTrash,
                      child: Text('libtorrent_move_to_trash'.tr),
                    ),
                  ],
                ),
              ),
          ],
        ),
      );
    });
  }

  Widget _sortMenu(BuildContext context, LibtorrentController ctrl) {
    String labelOf(LtSort s) {
      switch (s) {
        case LtSort.addedDesc:
          return 'libtorrent_sort_added_desc'.tr;
        case LtSort.addedAsc:
          return 'libtorrent_sort_added_asc'.tr;
        case LtSort.name:
          return 'libtorrent_sort_name'.tr;
        case LtSort.speedDesc:
          return 'libtorrent_sort_speed'.tr;
        case LtSort.progressDesc:
          return 'libtorrent_sort_progress'.tr;
        case LtSort.sizeDesc:
          return 'libtorrent_sort_size'.tr;
        case LtSort.ratioDesc:
          return 'libtorrent_sort_ratio'.tr;
      }
    }

    return PopupMenuButton<LtSort>(
      tooltip: 'libtorrent_sort'.tr,
      initialValue: ctrl.sortBy.value,
      onSelected: (v) => ctrl.sortBy.value = v,
      itemBuilder: (_) => LtSort.values
          .map((s) => PopupMenuItem(
                value: s,
                child: Text(labelOf(s)),
              ))
          .toList(),
      child: Container(
        height: 36,
        padding: const EdgeInsets.symmetric(horizontal: 10),
        decoration: BoxDecoration(
          border: Border.all(color: Theme.of(context).dividerColor),
          borderRadius: BorderRadius.circular(8),
        ),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            const Icon(Icons.sort, size: 16),
            const SizedBox(width: 4),
            Text(labelOf(ctrl.sortBy.value),
                style: const TextStyle(fontSize: 12)),
            const Icon(Icons.arrow_drop_down, size: 18),
          ],
        ),
      ),
    );
  }
}

class _TaskArea extends StatelessWidget {
  final bool wide;
  const _TaskArea({required this.wide});

  @override
  Widget build(BuildContext context) {
    final ctrl = LibtorrentController.instance;
    return Obx(() {
      if (ctrl.statusFilter.value == LtStatusFilter.trash) {
        return _TrashList();
      }
      final items = ctrl.visibleTorrents;
      if (ctrl.loading.value && ctrl.allTasks.isEmpty) {
        return const Center(child: CircularProgressIndicator());
      }
      if (items.isEmpty) {
        return RefreshIndicator(
          onRefresh: () => ctrl.refreshAll(),
          child: ListView(
            children: [
              SizedBox(height: MediaQuery.of(context).size.height * 0.16),
              Icon(Icons.download_outlined,
                  size: 56, color: Theme.of(context).disabledColor),
              const SizedBox(height: 12),
              Center(child: Text('libtorrent_empty'.tr)),
              const SizedBox(height: 6),
              Center(
                child: Padding(
                  padding: const EdgeInsets.symmetric(horizontal: 24),
                  child: Text(
                    ctrl.searchQuery.value.isNotEmpty ||
                            ctrl.selectedTag.value.isNotEmpty ||
                            ctrl.statusFilter.value != LtStatusFilter.all
                        ? 'libtorrent_no_match'.tr
                        : 'libtorrent_empty_hint'.tr,
                    style: Theme.of(context).textTheme.bodySmall,
                    textAlign: TextAlign.center,
                  ),
                ),
              ),
            ],
          ),
        );
      }
      final selecting =
          ctrl.selectMode.value || ctrl.selectedHashes.isNotEmpty;
      if (ctrl.viewMode.value == 1) {
        return RefreshIndicator(
          onRefresh: () => ctrl.refreshAll(),
          child: LayoutBuilder(builder: (context, constraints) {
            final count = constraints.maxWidth > 1100
                ? 3
                : constraints.maxWidth > 640
                    ? 2
                    : 1;
            return GridView.builder(
              padding: const EdgeInsets.fromLTRB(12, 4, 12, 96),
              gridDelegate: SliverGridDelegateWithFixedCrossAxisCount(
                crossAxisCount: count,
                mainAxisSpacing: 8,
                crossAxisSpacing: 8,
                mainAxisExtent: 176,
              ),
              itemCount: items.length,
              itemBuilder: (_, i) {
                final t = items[i];
                final hash = (t['infohash'] ?? '').toString();
                return LibtorrentTaskTile(
                  torrent: t,
                  grid: true,
                  selectionMode: selecting,
                  selected: ctrl.isSelected(hash),
                  onToggleSelect: () => ctrl.toggleSelect(hash),
                );
              },
            );
          }),
        );
      }
      return RefreshIndicator(
        onRefresh: () => ctrl.refreshAll(),
        child: ListView.builder(
          padding: const EdgeInsets.only(top: 4, bottom: 96),
          itemCount: items.length,
          itemBuilder: (_, i) {
            final t = items[i];
            final hash = (t['infohash'] ?? '').toString();
            return LibtorrentTaskTile(
              torrent: t,
              selectionMode: selecting,
              selected: ctrl.isSelected(hash),
              onToggleSelect: () => ctrl.toggleSelect(hash),
            );
          },
        ),
      );
    });
  }
}

class _TrashList extends StatelessWidget {
  @override
  Widget build(BuildContext context) {
    final ctrl = LibtorrentController.instance;
    final theme = Theme.of(context);
    return Obx(() {
      final list = ctrl.trash;
      if (list.isEmpty) {
        return Center(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              Icon(Icons.delete_outline, size: 48, color: theme.disabledColor),
              const SizedBox(height: 8),
              Text('libtorrent_trash_empty'.tr),
            ],
          ),
        );
      }
      return RefreshIndicator(
        onRefresh: () async {
          await ctrl.loadTrash();
          await ctrl.refreshAll();
        },
        child: ListView(
          padding: const EdgeInsets.fromLTRB(12, 8, 12, 96),
          children: [
            Row(
              children: [
                Expanded(
                  child: Text(
                    'libtorrent_trash_hint'.tr,
                    style: theme.textTheme.bodySmall,
                  ),
                ),
                TextButton.icon(
                  onPressed: () => _confirmEmpty(context, ctrl),
                  icon: const Icon(Icons.delete_sweep_outlined, size: 18),
                  label: Text('libtorrent_empty_trash'.tr),
                ),
              ],
            ),
            ...list.map((t) {
              final name = (t['name'] ?? '').toString().trim();
              final hash = (t['hash'] ?? '').toString();
              return Card(
                margin: const EdgeInsets.symmetric(vertical: 4),
                child: ListTile(
                  leading: const Icon(Icons.delete_outline),
                  title: Text(
                    name.isNotEmpty ? name : hash,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                  ),
                  subtitle: Text(
                    '${hash.substring(0, hash.length > 12 ? 12 : hash.length)}…',
                    style: theme.textTheme.bodySmall,
                  ),
                  trailing: Wrap(
                    spacing: 4,
                    children: [
                      TextButton(
                        onPressed: () => ctrl.restoreFromTrash(hash),
                        child: Text('libtorrent_restore'.tr),
                      ),
                      IconButton(
                        tooltip: 'delete'.tr,
                        icon: const Icon(Icons.close, size: 18),
                        onPressed: () => ctrl.removeTrashRecord(hash),
                      ),
                    ],
                  ),
                ),
              );
            }),
            if (list.any((t) => (t['source'] ?? '').toString().isEmpty))
              Padding(
                padding: const EdgeInsets.only(top: 8),
                child: Text(
                  'libtorrent_restore_no_source_hint'.tr,
                  style: theme.textTheme.bodySmall,
                ),
              ),
          ],
        ),
      );
    });
  }

  Future<void> _confirmEmpty(
      BuildContext context, LibtorrentController ctrl) async {
    final ok = await ltConfirmDialog(
      context,
      title: 'libtorrent_empty_trash'.tr,
      content: 'libtorrent_empty_trash_confirm'.tr,
      confirmText: 'confirm'.tr,
      danger: true,
    );
    if (ok) await ctrl.emptyTrash();
  }
}

class _StatusBar extends StatelessWidget {
  const _StatusBar();

  /// NAT 类型直接说明可达性：公网直连/锥型对做种最有利，对称型基本无法被动连通。
  /// 值来自服务端 STUN 探测（single stable mapping 判锥型，多映射判对称型）。
  String _natLabel(dynamic raw) {
    final s = (raw ?? '').toString().toLowerCase();
    if (s.isEmpty || s == 'unknown') return 'NAT --';
    if (s == 'probing') return 'NAT ${'libtorrent_nat_probing'.tr}';
    if (s.contains('blocked')) return 'NAT ${'libtorrent_nat_blocked'.tr}';
    if (s.contains('symmetric')) return 'NAT ${'libtorrent_nat_symmetric'.tr}';
    if (s.contains('open')) return 'NAT ${'libtorrent_nat_open'.tr}';
    if (s.contains('cone') || s.contains('full') || s.contains('restricted')) {
      return 'NAT ${'libtorrent_nat_cone'.tr}';
    }
    return 'NAT $s';
  }

  @override
  Widget build(BuildContext context) {
    final ctrl = LibtorrentController.instance;
    final theme = Theme.of(context);
    return Obx(() {
      final active = ctrl.countFor(LtStatusFilter.downloading);
      final seeding = ctrl.countFor(LtStatusFilter.seeding);
      final stats = ctrl.stats;
      final portStatus = (stats['port_status'] ?? 'unknown').toString();
      final natType = (stats['nat_type'] ?? 'unknown').toString();
      final natReachable = stats['nat_reachable'] == true;
      Color portColor = Colors.orange;
      String portLabel = 'libtorrent_port_unknown'.tr;
      if (portStatus == 'open' || natReachable) {
        portColor = Colors.green;
        portLabel = portStatus == 'open'
            ? 'libtorrent_port_open'.tr
            : 'libtorrent_port_mapped'.tr;
      } else if (portStatus == 'closed' || natType == 'symmetric' || natType == 'blocked') {
        portColor = Colors.red;
        portLabel = portStatus == 'closed'
            ? 'libtorrent_port_closed'.tr
            : 'libtorrent_port_mapped'.tr;
      } else if (portStatus == 'mapped') {
        portColor = Colors.orange;
        portLabel = 'libtorrent_port_mapped'.tr;
      }
      return Container(
        height: 34,
        padding: const EdgeInsets.symmetric(horizontal: 12),
        decoration: BoxDecoration(
          color: theme.colorScheme.surfaceContainerHighest.withOpacity(0.45),
          border: Border(
            top: BorderSide(color: theme.dividerColor.withOpacity(0.5)),
          ),
        ),
        child: SingleChildScrollView(
          scrollDirection: Axis.horizontal,
          child: Row(
            children: [
              Icon(
                ctrl.serviceRunning.value
                    ? Icons.circle
                    : Icons.circle_outlined,
                size: 10,
                color: ctrl.serviceRunning.value
                    ? Colors.green
                    : theme.colorScheme.error,
              ),
              const SizedBox(width: 4),
              Text(
                ctrl.serviceRunning.value
                    ? 'libtorrent_running'.tr
                    : 'libtorrent_stopped'.tr,
                style: const TextStyle(fontSize: 11.5),
              ),
              const SizedBox(width: 12),
              Icon(Icons.arrow_downward,
                  size: 11, color: theme.colorScheme.primary),
              const SizedBox(width: 2),
              Text(
                ltFmtSpeed(ctrl.totalDownloadRate),
                style: TextStyle(
                  fontSize: 11.5,
                  fontWeight: FontWeight.w600,
                  color: theme.colorScheme.primary,
                ),
              ),
              const SizedBox(width: 10),
              Icon(Icons.arrow_upward,
                  size: 11, color: theme.colorScheme.tertiary),
              const SizedBox(width: 2),
              Text(
                ltFmtSpeed(ctrl.totalUploadRate),
                style: TextStyle(
                  fontSize: 11.5,
                  fontWeight: FontWeight.w600,
                  color: theme.colorScheme.tertiary,
                ),
              ),
              const SizedBox(width: 10),
              Text('${'libtorrent_active'.tr} $active',
                  style: const TextStyle(fontSize: 11.5)),
              const SizedBox(width: 10),
              Text('${'libtorrent_seeding_count'.tr} $seeding',
                  style: const TextStyle(fontSize: 11.5)),
              const SizedBox(width: 10),
              Text('DHT ${stats['dht_nodes'] ?? 0}',
                  style: const TextStyle(fontSize: 11.5)),
              const SizedBox(width: 12),
              InkWell(
                onTap: () => _showPortDialog(context, ctrl),
                child: Row(
                  children: [
                    Container(
                      width: 8,
                      height: 8,
                      decoration: BoxDecoration(
                        color: portColor,
                        shape: BoxShape.circle,
                      ),
                    ),
                    const SizedBox(width: 4),
                    Text(portLabel, style: const TextStyle(fontSize: 11.5)),
                    const SizedBox(width: 6),
                    Text(
                      _natLabel(stats['nat_type']),
                      style: TextStyle(
                        fontSize: 11.5,
                        color: theme.colorScheme.onSurfaceVariant,
                      ),
                    ),
                  ],
                ),
              ),
            ],
          ),
        ),
      );
    });
  }

  Future<void> _showPortDialog(
      BuildContext context, LibtorrentController ctrl) async {
    // force: an explicit user-triggered check must not reuse a cached verdict.
    final res = await ctrl.runPortCheck(force: true);
    if (!context.mounted) return;
    final theme = Theme.of(context);
    final level = (res?['level'] ?? 'unknown').toString();
    final natType = (res?['nat_type'] ?? 'unknown').toString();
    final natReachable = res?['nat_reachable'] == true;
    final advice = (res?['advice'] ?? 'none').toString();
    final color = (level == 'ok' || natReachable)
        ? Colors.green
        : (level == 'error' || natType == 'symmetric' || natType == 'blocked')
            ? Colors.red
            : Colors.orange;
    final mapped = (res?['nat_mapped'] as List?) ?? const [];
    showDialog<void>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: Row(
          children: [
            Icon(Icons.circle, color: color, size: 14),
            const SizedBox(width: 8),
            Text('libtorrent_port_check'.tr),
          ],
        ),
        content: SingleChildScrollView(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text((res?['port_status'] ?? 'unknown').toString(),
                  style: TextStyle(color: color, fontWeight: FontWeight.w600)),
              const SizedBox(height: 8),
              Text('${'libtorrent_listen_port'.tr}: ${res?['listen_port'] ?? '--'}',
                  style: const TextStyle(fontSize: 13)),
              Text('${'libtorrent_nat_type'.tr}: ${_natLabel(natType)}',
                  style: const TextStyle(fontSize: 13)),
              Text(
                '${'libtorrent_nat_reachable'.tr}: '
                '${natReachable ? 'libtorrent_nat_yes'.tr : 'libtorrent_nat_no'.tr}',
                style: TextStyle(fontSize: 13, color: color),
              ),
              if (res?['nat_port_preserved'] == false)
                Text('libtorrent_nat_port_rewritten'.tr,
                    style: theme.textTheme.bodySmall),
              if (mapped.isNotEmpty) ...[
                const SizedBox(height: 6),
                Text('libtorrent_nat_mapped'.tr,
                    style: theme.textTheme.labelSmall),
                for (final m in mapped)
                  Text(
                    '  ${(m as Map)['ip']}:${m['port']}',
                    style: const TextStyle(fontSize: 11.5),
                  ),
              ],
              const SizedBox(height: 6),
              Text(
                  '${'libtorrent_incoming_conn'.tr}: ${res?['incoming_connections'] ?? 0}',
                  style: const TextStyle(fontSize: 13)),
              Text('${'libtorrent_dht_nodes'.tr}: ${res?['dht_nodes'] ?? 0}',
                  style: const TextStyle(fontSize: 13)),
              const SizedBox(height: 10),
              Text(_adviceText(advice), style: theme.textTheme.bodySmall),
            ],
          ),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(ctx).pop(),
            child: Text('ok'.tr),
          ),
        ],
      ),
    );
  }

  /// 把服务端给出的判定翻成可执行建议，而不是只丢一串状态值。
  String _adviceText(String advice) {
    switch (advice) {
      case 'reachable':
        return 'libtorrent_nat_advice_reachable'.tr;
      case 'symmetric_need_relay':
        return 'libtorrent_nat_advice_symmetric'.tr;
      case 'stun_blocked':
        return 'libtorrent_nat_advice_blocked'.tr;
      case 'port_map_required':
        return 'libtorrent_nat_advice_port_map'.tr;
      default:
        return 'libtorrent_port_hint'.tr;
    }
  }
}
