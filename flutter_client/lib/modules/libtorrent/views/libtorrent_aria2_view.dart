import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:get/get.dart';

import '../../../utils/toast_util.dart';
import '../controller/libtorrent_controller.dart';
import '../utils/lt_format.dart';

/// 离线补源池：只展示「BT 任务借助 aria2 补源」的任务。
///
/// 直链下载（http/https/ftp）已并入主任务池，这里不再重复展示；
/// 本页仅作为 BT 冷门任务的 aria2 补源视图。数据来自 controller 的
/// aria2 状态轮询（`aria2OffloadedHashes`），无需在此重复拉取。
class LibtorrentAria2View extends StatefulWidget {
  const LibtorrentAria2View({super.key});

  @override
  State<LibtorrentAria2View> createState() => _LibtorrentAria2ViewState();
}

class _LibtorrentAria2ViewState extends State<LibtorrentAria2View> {
  final ctrl = LibtorrentController.instance;

  @override
  void initState() {
    super.initState();
    ctrl.refreshAria2();
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Scaffold(
      appBar: AppBar(
        title: Text('libtorrent_offload_pool'.tr),
        actions: [
          IconButton(
            tooltip: 'refresh'.tr,
            icon: const Icon(Icons.refresh),
            onPressed: () => ctrl.refreshAria2(),
          ),
        ],
      ),
      body: Obx(() {
        if (!ctrl.aria2Enabled.value) {
          return _empty(
            theme,
            Icons.cloud_off,
            'libtorrent_aria2_disabled_title'.tr,
            'libtorrent_aria2_disabled_hint'.tr,
          );
        }
        final offloaded = ctrl.aria2OffloadedHashes.toList();
        if (offloaded.isEmpty) {
          if (ctrl.aria2Loading.value) {
            return const Center(child: CircularProgressIndicator());
          }
          return _empty(
            theme,
            Icons.cloud_sync_outlined,
            'libtorrent_offload_empty'.tr,
            'libtorrent_offload_empty_hint'.tr,
          );
        }
        return RefreshIndicator(
          onRefresh: () => ctrl.refreshAria2(),
          child: ListView(
            padding: const EdgeInsets.fromLTRB(12, 8, 12, 24),
            children: [
              ...offloaded.map((h) => _offloadTile(theme, h)),
            ],
          ),
        );
      }),
    );
  }

  Widget _offloadTile(ThemeData theme, String hash) {
    final t = ctrl.findTorrent(hash);
    final name = (t?['name'] ?? '').toString().trim();
    final progress = (t?['progress'] is num)
        ? (t!['progress'] as num).toDouble().clamp(0.0, 1.0)
        : 0.0;
    // aria2 补源的实时速度（每轮 poll 刷新到 status.tasks[].speed）。
    final info = ctrl.aria2OffloadInfo(hash);
    final offloadSpeed =
        (info != null && info['speed'] is num) ? (info['speed'] as num) : 0;
    return Card(
      margin: const EdgeInsets.symmetric(vertical: 4),
      child: ListTile(
        dense: true,
        leading: const Icon(Icons.cloud_sync_outlined,
            size: 20, color: Colors.teal),
        title: Text(
          name.isNotEmpty ? name : hash,
          maxLines: 1,
          overflow: TextOverflow.ellipsis,
          style: const TextStyle(fontSize: 13.5),
        ),
        subtitle: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            const SizedBox(height: 4),
            ClipRRect(
              borderRadius: BorderRadius.circular(3),
              child: LinearProgressIndicator(
                value: progress,
                minHeight: 4,
                backgroundColor: theme.colorScheme.surfaceContainerHighest,
              ),
            ),
            const SizedBox(height: 4),
            Row(
              children: [
                const Icon(Icons.arrow_downward, size: 12, color: Colors.teal),
                const SizedBox(width: 2),
                Text(
                  ltFmtSpeed(offloadSpeed.toDouble()),
                  style: TextStyle(
                    fontSize: 11.5,
                    color: Colors.teal.shade700,
                    fontWeight: FontWeight.w600,
                  ),
                ),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    '${'libtorrent_aria2_offload_sub'.tr} · ${hash.substring(0, hash.length > 12 ? 12 : hash.length)}…',
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: theme.textTheme.bodySmall,
                  ),
                ),
              ],
            ),
          ],
        ),
        trailing: TextButton(
          onPressed: () => ctrl.aria2Cancel(hash),
          child: Text('libtorrent_aria2_offload_cancel'.tr),
        ),
      ),
    );
  }

  Widget _empty(
      ThemeData theme, IconData icon, String title, String hint) {
    return Center(
      child: Padding(
        padding: const EdgeInsets.all(32),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(icon, size: 56, color: theme.disabledColor),
            const SizedBox(height: 12),
            Text(title, style: theme.textTheme.titleMedium),
            const SizedBox(height: 6),
            Text(hint,
                textAlign: TextAlign.center,
                style: theme.textTheme.bodySmall),
          ],
        ),
      ),
    );
  }
}

/// 复制到剪贴板的小工具（供面板/菜单复用）。
Future<void> ltCopyText(String text) async {
  await Clipboard.setData(ClipboardData(text: text));
  ToastUtil.show('libtorrent_copied'.tr);
}
