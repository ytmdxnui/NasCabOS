import 'package:flutter/material.dart';
import 'package:get/get.dart';

import '../controller/libtorrent_controller.dart';
import '../utils/lt_format.dart';
import '../utils/lt_nav.dart';
import '../utils/lt_prepare.dart';
import 'libtorrent_task_actions.dart';

class LtStateStyle {
  final IconData icon;
  final Color color;
  final String label;
  const LtStateStyle(this.icon, this.color, this.label);
}

LtStateStyle ltTaskState(Map<String, dynamic> t) {
  final error = ltTaskError(t);
  final engine = ltEngineOf(t);
  if (engine != LtEngine.bt) {
    // 非 BT 引擎：用统一状态词汇（下载中/暂停/已完成/出错/等待中）。
    if (error) {
      final msg = (t['error'] ?? '').toString();
      return LtStateStyle(Icons.error_outline, Colors.red,
          msg.isNotEmpty ? msg : 'libtorrent_state_unknown'.tr);
    }
    if (ltTaskPaused(t)) {
      return LtStateStyle(Icons.pause_circle_filled, Colors.orange,
          'libtorrent_state_paused'.tr);
    }
    if (ltTaskFinished(t)) {
      return LtStateStyle(
          Icons.check_circle, Colors.green, 'libtorrent_state_finished'.tr);
    }
    if (engine == LtEngine.aria2) {
      final s = (t['status'] ?? '').toString();
      if (s == 'waiting') {
        return LtStateStyle(Icons.schedule, Colors.grey,
            'libtorrent_aria2_status_waiting'.tr);
      }
      return LtStateStyle(Icons.arrow_circle_down, Colors.blue,
          'libtorrent_state_downloading'.tr);
    }
    // eD2K
    final s = (t['status'] ?? '').toString();
    switch (s) {
      case 'waiting':
        return LtStateStyle(Icons.schedule, Colors.grey,
            'libtorrent_ed2k_status_waiting'.tr);
      case 'hashing':
        return LtStateStyle(Icons.fact_check_outlined, Colors.purple,
            'libtorrent_ed2k_status_hashing'.tr);
      case 'allocating':
        return LtStateStyle(Icons.fact_check_outlined, Colors.purple,
            'libtorrent_ed2k_status_allocating'.tr);
      case 'completing':
        return LtStateStyle(Icons.hourglass_bottom, Colors.teal,
            'libtorrent_ed2k_status_completing'.tr);
      default:
        return LtStateStyle(Icons.arrow_circle_down, Colors.blue,
            'libtorrent_state_downloading'.tr);
    }
  }

  if (error) {
    return LtStateStyle(Icons.error_outline, Colors.red,
        (t['error'] ?? '').toString());
  }
  if (t['paused'] == true) {
    return LtStateStyle(
        Icons.pause_circle_filled, Colors.orange, 'libtorrent_state_paused'.tr);
  }
  final state = (t['state'] ?? '').toString();
  switch (state) {
    case 'downloading_metadata':
      return LtStateStyle(Icons.travel_explore, Colors.cyan,
          'libtorrent_state_downloading_metadata'.tr);
    case 'awaiting_files':
      // 元数据已就绪、用户在选片界面还没勾任何文件：不能显示成"已完成"。
      return LtStateStyle(Icons.checklist_rtl, Colors.cyan,
          'libtorrent_state_awaiting_files'.tr);
    case 'downloading':
      return LtStateStyle(Icons.arrow_circle_down, Colors.blue,
          'libtorrent_state_downloading'.tr);
    case 'checking_files':
      return LtStateStyle(Icons.fact_check_outlined, Colors.purple,
          'libtorrent_state_checking_files'.tr);
    case 'checking_resume_data':
      return LtStateStyle(Icons.fact_check_outlined, Colors.purple,
          'libtorrent_state_checking_resume_data'.tr);
    case 'finished':
      return LtStateStyle(Icons.check_circle, Colors.green,
          'libtorrent_state_finished'.tr);
    case 'seeding':
      return LtStateStyle(Icons.file_upload, Colors.green,
          'libtorrent_state_seeding'.tr);
    default:
      if (t['finished'] == true) {
        return LtStateStyle(Icons.check_circle, Colors.green,
            'libtorrent_state_finished'.tr);
      }
      return LtStateStyle(Icons.help_outline, Colors.grey,
          'libtorrent_state_unknown'.tr);
  }
}

class LtTagChip extends StatelessWidget {
  final String name;
  final bool small;
  const LtTagChip({super.key, required this.name, this.small = false});

  @override
  Widget build(BuildContext context) {
    final ctrl = LibtorrentController.instance;
    final color = ctrl.tagColor(name);
    return Container(
      padding: EdgeInsets.symmetric(
        horizontal: small ? 5 : 7,
        vertical: small ? 1 : 2,
      ),
      decoration: BoxDecoration(
        color: color.withOpacity(0.16),
        borderRadius: BorderRadius.circular(6),
        border: Border.all(color: color.withOpacity(0.5), width: 0.6),
      ),
      child: Text(
        name,
        style: TextStyle(
          fontSize: small ? 10 : 11,
          color: color,
          fontWeight: FontWeight.w500,
        ),
      ),
    );
  }
}

/// 引擎徽标：BT / 直链 / 电驴，让用户一眼看出任务走的是哪个底层引擎。
class LtEngineChip extends StatelessWidget {
  final LtEngine engine;
  const LtEngineChip({super.key, required this.engine});

  @override
  Widget build(BuildContext context) {
    late final IconData icon;
    late final String label;
    late final Color color;
    switch (engine) {
      case LtEngine.bt:
        icon = Icons.download_outlined;
        label = 'libtorrent_engine_bt'.tr;
        color = Colors.blue;
        break;
      case LtEngine.aria2:
        icon = Icons.cloud_download_outlined;
        label = 'libtorrent_engine_direct'.tr;
        color = Colors.teal;
        break;
      case LtEngine.ed2k:
        icon = Icons.swap_vert_circle_outlined;
        label = 'libtorrent_engine_ed2k'.tr;
        color = Colors.purple;
        break;
    }
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 5, vertical: 1),
      decoration: BoxDecoration(
        color: color.withOpacity(0.13),
        borderRadius: BorderRadius.circular(6),
        border: Border.all(color: color.withOpacity(0.45), width: 0.6),
      ),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          Icon(icon, size: 11, color: color),
          const SizedBox(width: 2),
          Text(
            label,
            style: TextStyle(
                fontSize: 10,
                color: color,
                fontWeight: FontWeight.w500),
          ),
        ],
      ),
    );
  }
}

/// 任务卡片（列表 / 卡片视图通用）。支持 BT / aria2 / eD2K 三种引擎，
/// 非 BT 任务缺失的字段（peers/ratio/上传/eta）留空，不做假数据。
class LibtorrentTaskTile extends StatelessWidget {
  final Map<String, dynamic> torrent;
  final bool grid;
  final bool selectionMode;
  final bool selected;
  final VoidCallback? onOpen;
  final VoidCallback? onToggleSelect;

  const LibtorrentTaskTile({
    super.key,
    required this.torrent,
    this.grid = false,
    this.selectionMode = false,
    this.selected = false,
    this.onOpen,
    this.onToggleSelect,
  });

  @override
  Widget build(BuildContext context) {
    final ctrl = LibtorrentController.instance;
    final theme = Theme.of(context);
    final t = torrent;
    final engine = ltEngineOf(t);
    final isBt = engine == LtEngine.bt;
    final hash = (t['infohash'] ?? '').toString();
    final displayName = ltTaskName(t);
    final progress = ltTaskProgress(t);
    final down = ltTaskDown(t);
    final up = ltTaskUp(t);
    final totalSize = ltTaskSize(t);
    final paused = ltTaskPaused(t);
    final hasMeta = isBt ? (t['has_metadata'] == true) : true;
    // 元数据到了但一个文件都没选（磁力"先选文件再下载"流程的中间态）：
    // 进度无从谈起，按未开始显示，否则会像"已完成"。
    final awaitingFiles = isBt && (t['awaiting_files'] == true);
    final state = ltTaskState(t);
    final tags = ((t['tags'] as List?) ?? const []).cast<String>();
    final peers = t['num_peers'];
    final ratio = t['ratio'];
    // eD2K：aMule 返回的源统计 {total, complete, transferring, a4af}，
    // 统一任务池里要显示「有多少源」，否则电驴任务看起来没有节点信息。
    final ed2kSources = (t['sources'] is Map)
        ? ((t['sources'] as Map)['total'] as num?)
        : null;
    final isStreaming = state.label == 'libtorrent_state_downloading_metadata'.tr;
    final barValue = (hasMeta && !awaitingFiles || paused)
        ? progress.clamp(0.0, 1.0)
        : null;
    // 仅 BT 任务支持多选/批量操作；aria2/eD2K 不进选择体系。
    final canSelect = isBt;
    final selectable = selectionMode && canSelect;

    final open = onOpen ??
        () {
          if (!isBt) return;
          // 「待选择文件」的 BT 任务：点卡片直接进统一选文件界面（先选再下），
          // 其余 BT 任务进详情页。
          if (awaitingFiles) {
            showLibtorrentFilesDialog(
              context: context,
              hash: hash,
              name: displayName,
              prepareMode: true,
            );
          } else {
            openLibtorrentDetail(context, hash);
          }
        };
    final toggle = onToggleSelect ?? () {
      if (isBt) ctrl.toggleSelect(hash);
    };

    return Card(
      margin: grid
          ? EdgeInsets.zero
          : const EdgeInsets.symmetric(horizontal: 12, vertical: 5),
      child: InkWell(
        borderRadius: BorderRadius.circular(12),
        onTap: selectable ? toggle : open,
        onLongPress: (!selectionMode && canSelect) ? toggle : null,
        onSecondaryTapDown: (details) =>
            ltShowTaskContextMenu(context, t, details.globalPosition),
        child: Padding(
          padding: EdgeInsets.fromLTRB(selectable ? 2 : 12, 10, 6, 10),
          child: Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              if (selectable)
                Checkbox(
                  value: selected,
                  onChanged: (_) => toggle(),
                  visualDensity: VisualDensity.compact,
                )
              else
                Padding(
                  padding: const EdgeInsets.only(top: 2, right: 6),
                  child: Icon(state.icon, color: state.color, size: 28),
                ),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Row(
                      children: [
                        Expanded(
                          child: Text(
                            displayName,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: const TextStyle(
                              fontWeight: FontWeight.w600,
                              fontSize: 14.5,
                            ),
                          ),
                        ),
                        if (!grid) ...[
                          const SizedBox(width: 6),
                          IconButton(
                            visualDensity: VisualDensity.compact,
                            padding: EdgeInsets.zero,
                            constraints: const BoxConstraints(
                                minWidth: 32, minHeight: 32),
                            tooltip:
                                paused ? 'task_resume'.tr : 'pause'.tr,
                            icon: Icon(
                              paused
                                  ? Icons.play_arrow
                                  : Icons.pause_circle_outline,
                              size: 22,
                            ),
                            onPressed: () async {
                              if (isBt) {
                                await ctrl.togglePause(hash);
                              } else {
                                await ctrl.toggleTaskPause(t);
                              }
                            },
                          ),
                          PopupMenuButton<String>(
                            tooltip: 'more'.tr,
                            padding: EdgeInsets.zero,
                            iconSize: 20,
                            itemBuilder: (_) => ltTaskMenuItems(t),
                            onSelected: (v) =>
                                ltHandleTaskMenu(context, v, t),
                          ),
                        ],
                      ],
                    ),
                    const SizedBox(height: 2),
                    Row(
                      children: [
                        Icon(state.icon, size: 13, color: state.color),
                        const SizedBox(width: 4),
                        Flexible(
                          child: Text(
                            state.label,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: TextStyle(
                              fontSize: 11.5,
                              color: state.color,
                              fontWeight: FontWeight.w500,
                            ),
                          ),
                        ),
                        const SizedBox(width: 8),
                        Text(
                          (hasMeta && !awaitingFiles) || !isBt
                              ? '${(progress * 100).toStringAsFixed(1)}%'
                              : '--',
                          style: const TextStyle(
                            fontSize: 12,
                            fontWeight: FontWeight.w600,
                          ),
                        ),
                        if (totalSize > 0) ...[
                          const SizedBox(width: 8),
                          Flexible(
                            child: Text(
                              ltFmtSize(totalSize),
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: theme.textTheme.bodySmall
                                  ?.copyWith(fontSize: 11.5),
                            ),
                          ),
                        ],
                      ],
                    ),
                    const SizedBox(height: 6),
                    ClipRRect(
                      borderRadius: BorderRadius.circular(4),
                      child: LinearProgressIndicator(
                        value: barValue,
                        minHeight: 6,
                        color: state.color,
                        backgroundColor: state.color.withOpacity(0.15),
                      ),
                    ),
                    const SizedBox(height: 6),
                    Wrap(
                      spacing: 10,
                      runSpacing: 2,
                      crossAxisAlignment: WrapCrossAlignment.center,
                      children: [
                        LtEngineChip(engine: engine),
                        _metric(Icons.arrow_downward, ltFmtSpeed(down),
                            theme.colorScheme.primary),
                        // 上传/做种相关的字段仅 BT 有，其它引擎留空不展示。
                        if (isBt)
                          _metric(Icons.arrow_upward, ltFmtSpeed(up),
                              theme.colorScheme.tertiary),
                        if (isBt &&
                            (isStreaming ||
                                (t['eta'] is num && (t['eta'] as num) >= 0)))
                          _metric(Icons.schedule, ltFmtEta(t['eta']),
                              theme.colorScheme.onSurfaceVariant),
                        // eD2K：显示「来源」数量（aMule 的源统计 total），
                        // 让用户在统一任务池里也能看到电驴任务的节点/源信息。
                        if (engine == LtEngine.ed2k &&
                            ed2kSources != null)
                          _metric(
                              Icons.people_outline,
                              '${'libtorrent_ed2k_sources'.tr} ${ed2kSources.toInt()}',
                              theme.colorScheme.onSurfaceVariant),
                        if (isBt)
                          _metric(
                              Icons.timeline,
                              'libtorrent_ratio'.tr +
                                  ' ' +
                                  ltFmtRatio(ratio),
                              theme.colorScheme.onSurfaceVariant),
                        if (isBt && peers != null)
                          _metric(Icons.people_outline, '$peers',
                              theme.colorScheme.onSurfaceVariant),
                        if (tags.isNotEmpty)
                          ...tags.map((e) => LtTagChip(name: e, small: true)),
                        if (isBt && ctrl.isAria2Offloaded(hash))
                          Builder(builder: (_) {
                            // 补源实时速度：aria2 为该 BT 任务额外拉取的速度，
                            // 从 aria2Status.status.tasks[].speed 读取（每轮 poll 刷新）。
                            final off =
                                ctrl.aria2OffloadInfo(hash);
                            final offSpeed = (off != null &&
                                    off['speed'] is num)
                                ? (off['speed'] as num).toDouble()
                                : 0.0;
                            return Container(
                              padding: const EdgeInsets.symmetric(
                                  horizontal: 5, vertical: 1),
                              decoration: BoxDecoration(
                                color: Colors.teal.withOpacity(0.14),
                                borderRadius: BorderRadius.circular(6),
                                border: Border.all(
                                    color: Colors.teal.withOpacity(0.45),
                                    width: 0.6),
                              ),
                              child: Row(
                                mainAxisSize: MainAxisSize.min,
                                children: [
                                  const Icon(Icons.cloud_sync_outlined,
                                      size: 11, color: Colors.teal),
                                  const SizedBox(width: 2),
                                  Text(
                                    offSpeed > 0
                                        ? 'aria2 ${ltFmtSpeed(offSpeed)}'
                                        : 'aria2',
                                    style: TextStyle(
                                        fontSize: 10,
                                        color: Colors.teal.shade700,
                                        fontWeight: FontWeight.w500),
                                  ),
                                ],
                              ),
                            );
                          }),
                      ],
                    ),
                  ],
                ),
              ),
              if (grid)
                PopupMenuButton<String>(
                  tooltip: 'more'.tr,
                  padding: EdgeInsets.zero,
                  iconSize: 20,
                  itemBuilder: (_) => ltTaskMenuItems(t),
                  onSelected: (v) => ltHandleTaskMenu(context, v, t),
                ),
            ],
          ),
        ),
      ),
    );
  }

  Widget _metric(IconData icon, String text, Color? color) {
    return Row(
      mainAxisSize: MainAxisSize.min,
      children: [
        Icon(icon, size: 12, color: color),
        const SizedBox(width: 2),
        Text(text, style: const TextStyle(fontSize: 11.5)),
      ],
    );
  }
}
