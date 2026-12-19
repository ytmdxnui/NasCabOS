import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:get/get.dart';

import '../../../utils/toast_util.dart';
import '../controller/libtorrent_controller.dart';
import '../utils/lt_format.dart';
import '../utils/lt_nav.dart';
import '../utils/lt_prepare.dart';
import '../utils/open_folder.dart';

List<PopupMenuEntry<String>> ltTaskMenuItems(Map<String, dynamic> t) {
  final ctrl = LibtorrentController.instance;
  final engine = ltEngineOf(t);
  final paused = ltTaskPaused(t);

  // 非 BT 任务（aria2 直链 / eD2K）：
  // 「暂停/恢复、信息、复制链接、复制保存路径、打开目录、删除」这些是通用操作，
  // 三种引擎都适用；BT 专属能力（选文件/标签/补源/顺序/回收站）才不展示。
  if (engine != LtEngine.bt) {
    final url = (t['url'] ?? '').toString().trim();
    final savePath = (t['save_path'] ?? '').toString().trim();
    return [
      PopupMenuItem(
        value: paused ? 'resume' : 'pause',
        child: Row(children: [
          Icon(paused ? Icons.play_arrow : Icons.pause, size: 18),
          const SizedBox(width: 8),
          Text(paused ? 'task_resume'.tr : 'pause'.tr),
        ]),
      ),
      PopupMenuItem(
        value: 'info',
        child: Row(children: [
          const Icon(Icons.info_outline, size: 18),
          const SizedBox(width: 8),
          Text('libtorrent_task_info'.tr),
        ]),
      ),
      if (url.isNotEmpty)
        PopupMenuItem(
          value: 'copy_link',
          child: Row(children: [
            const Icon(Icons.link, size: 18),
            const SizedBox(width: 8),
            Text('libtorrent_copy_link'.tr),
          ]),
        ),
      if (savePath.isNotEmpty)
        PopupMenuItem(
          value: 'copy_path',
          child: Row(children: [
            const Icon(Icons.content_copy, size: 18),
            const SizedBox(width: 8),
            Text('libtorrent_copy_path'.tr),
          ]),
        ),
      if (savePath.isNotEmpty)
        PopupMenuItem(
          value: 'open_folder',
          child: Row(children: [
            const Icon(Icons.drive_file_move_outline, size: 18),
            const SizedBox(width: 8),
            Text('libtorrent_open_folder'.tr),
          ]),
        ),
      const PopupMenuDivider(),
      PopupMenuItem(
        value: 'remove',
        child: Row(children: [
          Icon(Icons.delete_outline, size: 18, color: Colors.red.shade400),
          const SizedBox(width: 8),
          Text('delete'.tr,
              style: TextStyle(color: Colors.red.shade400)),
        ]),
      ),
    ];
  }

  final sequential = t['sequential'] == true;
  final hash = (t['infohash'] ?? '').toString();
  final offloaded = ctrl.isAria2Offloaded(hash);
  final aria2Enabled = ctrl.aria2Enabled.value;
  return [
    PopupMenuItem(
      value: paused ? 'resume' : 'pause',
      child: Row(children: [
        Icon(paused ? Icons.play_arrow : Icons.pause, size: 18),
        const SizedBox(width: 8),
        Text(paused ? 'task_resume'.tr : 'pause'.tr),
      ]),
    ),
    PopupMenuItem(
      value: 'details',
      child: Row(children: [
        const Icon(Icons.info_outline, size: 18),
        const SizedBox(width: 8),
        Text('libtorrent_details'.tr),
      ]),
    ),
    PopupMenuItem(
      value: 'files',
      child: Row(children: [
        const Icon(Icons.folder_open_outlined, size: 18),
        const SizedBox(width: 8),
        Text('libtorrent_files'.tr),
      ]),
    ),
    const PopupMenuDivider(),
    PopupMenuItem(
      value: 'copy_magnet',
      child: Row(children: [
        const Icon(Icons.link, size: 18),
        const SizedBox(width: 8),
        Text('libtorrent_copy_magnet'.tr),
      ]),
    ),
    PopupMenuItem(
      value: 'copy_hash',
      child: Row(children: [
        const Icon(Icons.tag, size: 18),
        const SizedBox(width: 8),
        Text('libtorrent_copy_hash'.tr),
      ]),
    ),
    PopupMenuItem(
      value: 'copy_path',
      child: Row(children: [
        const Icon(Icons.content_copy, size: 18),
        const SizedBox(width: 8),
        Text('libtorrent_copy_path'.tr),
      ]),
    ),
    PopupMenuItem(
      value: 'open_folder',
      child: Row(children: [
        const Icon(Icons.drive_file_move_outline, size: 18),
        const SizedBox(width: 8),
        Text('libtorrent_open_folder'.tr),
      ]),
    ),
    const PopupMenuDivider(),
    PopupMenuItem(
      value: 'tags',
      child: Row(children: [
        const Icon(Icons.label_outline, size: 18),
        const SizedBox(width: 8),
        Text('libtorrent_edit_tags'.tr),
      ]),
    ),
    PopupMenuItem(
      value: 'reannounce',
      child: Row(children: [
        const Icon(Icons.refresh, size: 18),
        const SizedBox(width: 8),
        Text('libtorrent_reannounce'.tr),
      ]),
    ),
    PopupMenuItem(
      value: sequential ? 'sequential_off' : 'sequential_on',
      child: Row(children: [
        const Icon(Icons.format_list_numbered, size: 18),
        const SizedBox(width: 8),
        Text(sequential
            ? 'libtorrent_sequential_off'.tr
            : 'libtorrent_sequential_on'.tr),
      ]),
    ),
    if (aria2Enabled)
      PopupMenuItem(
        value: offloaded ? 'aria2_cancel' : 'aria2_offload',
        child: Row(children: [
          Icon(
            offloaded ? Icons.cloud_off_outlined : Icons.cloud_sync_outlined,
            size: 18,
            color: Colors.teal,
          ),
          const SizedBox(width: 8),
          Text(offloaded
              ? 'libtorrent_aria2_offload_cancel'.tr
              : 'libtorrent_aria2_offload'.tr),
        ]),
      ),
    const PopupMenuDivider(),
    PopupMenuItem(
      value: 'trash',
      child: Row(children: [
        const Icon(Icons.delete_outline, size: 18),
        const SizedBox(width: 8),
        Text('libtorrent_move_to_trash'.tr),
      ]),
    ),
    PopupMenuItem(
      value: 'delete_files',
      child: Row(children: [
        Icon(Icons.delete_forever, size: 18, color: Colors.red.shade400),
        const SizedBox(width: 8),
        Text(
          'libtorrent_remove_with_files'.tr,
          style: TextStyle(color: Colors.red.shade400),
        ),
      ]),
    ),
  ];
}

Future<void> ltShowTaskContextMenu(
    BuildContext context, Map<String, dynamic> t, Offset globalPos) async {
  final overlay =
      Overlay.of(context).context.findRenderObject() as RenderBox?;
  if (overlay == null) return;
  final local = overlay.globalToLocal(globalPos);
  final action = await showMenu<String>(
    context: context,
    position: RelativeRect.fromRect(
      Rect.fromLTWH(local.dx, local.dy, 0, 0),
      Offset.zero & overlay.size,
    ),
    items: ltTaskMenuItems(t),
  );
  if (action != null && context.mounted) {
    await ltHandleTaskMenu(context, action, t);
  }
}

Future<void> ltHandleTaskMenu(
    BuildContext context, String action, Map<String, dynamic> t) async {
  final ctrl = LibtorrentController.instance;
  final engine = ltEngineOf(t);

  // 非 BT 任务：暂停/恢复/信息/复制链接/复制路径/打开目录 走通用逻辑，
  // 删除走统一分发，不碰 BT 专属分支。
  if (engine != LtEngine.bt) {
    switch (action) {
      case 'pause':
      case 'resume':
        await ctrl.toggleTaskPause(t);
        break;
      case 'info':
        await _showGenericTaskInfo(context, t);
        break;
      case 'copy_link':
        await Clipboard.setData(
            ClipboardData(text: (t['url'] ?? '').toString()));
        ToastUtil.show('libtorrent_copied'.tr);
        break;
      case 'copy_path':
        await Clipboard.setData(
            ClipboardData(text: (t['save_path'] ?? '').toString()));
        ToastUtil.show('libtorrent_copied'.tr);
        break;
      case 'open_folder':
        openLibtorrentFolder((t['save_path'] ?? '').toString());
        break;
      case 'remove':
        final ok = await ltConfirmDialog(
          context,
          title: 'delete'.tr,
          content: 'libtorrent_aria2_remove_confirm'.tr,
          confirmText: 'delete'.tr,
          danger: true,
        );
        if (ok) await ctrl.removeTask(t);
        break;
    }
    return;
  }

  final hash = (t['infohash'] ?? '').toString();
  if (hash.isEmpty) return;
  switch (action) {
    case 'pause':
      await ctrl.pause(hash);
      break;
    case 'resume':
      await ctrl.resume(hash);
      break;
    case 'details':
      await openLibtorrentDetail(context, hash);
      break;
    case 'files':
      // 统一走同一个选文件对话框（与磁力「先选文件再下载」一致），
      // 不再使用底部弹层，避免位置过低/关不掉的问题。
      await showLibtorrentFilesDialog(
        context: context,
        hash: hash,
        name: (t['name'] ?? '').toString(),
      );
      break;
    case 'copy_magnet':
      final src = (t['source'] ?? '').toString();
      final text = src.isNotEmpty ? src : 'magnet:?xt=urn:btih:$hash';
      await Clipboard.setData(ClipboardData(text: text));
      ToastUtil.show('libtorrent_copied'.tr);
      break;
    case 'copy_hash':
      await Clipboard.setData(ClipboardData(text: hash));
      ToastUtil.show('libtorrent_copied'.tr);
      break;
    case 'copy_path':
      await Clipboard.setData(
          ClipboardData(text: (t['save_path'] ?? '').toString()));
      ToastUtil.show('libtorrent_copied'.tr);
      break;
    case 'open_folder':
      openLibtorrentFolder((t['save_path'] ?? '').toString());
      break;
    case 'tags':
      await ltEditTaskTags(context, hash);
      break;
    case 'reannounce':
      await ctrl.reannounce(hash);
      break;
    case 'sequential_on':
      await ctrl.setSequential(hash, true);
      break;
    case 'sequential_off':
      await ctrl.setSequential(hash, false);
      break;
    case 'aria2_offload':
      {
        final src = (t['source'] ?? '').toString();
        final magnet = src.startsWith('magnet:') ? src : null;
        await ctrl.aria2Offload(hash, magnet: magnet);
      }
      break;
    case 'aria2_cancel':
      await ctrl.aria2Cancel(hash);
      break;
    case 'trash':
      final ok = await ltConfirmDialog(
        context,
        title: 'libtorrent_move_to_trash'.tr,
        content: 'libtorrent_move_to_trash_confirm'.tr,
        confirmText: 'confirm'.tr,
      );
      if (ok) await ctrl.remove(hash, toTrash: true);
      break;
    case 'delete_files':
      final ok = await ltConfirmDialog(
        context,
        title: 'delete'.tr,
        content: 'libtorrent_remove_with_files_confirm'.tr,
        confirmText: 'delete'.tr,
        danger: true,
      );
      if (ok) await ctrl.remove(hash, deleteFiles: true);
      break;
  }
}

/// 非 BT 任务的通用「信息」弹窗：展示引擎、名称、大小、进度、速度、来源/链接、保存目录。
Future<void> _showGenericTaskInfo(
    BuildContext context, Map<String, dynamic> t) async {
  final engine = ltEngineOf(t);
  final engineLabel = engine == LtEngine.aria2
      ? 'libtorrent_engine_direct'.tr
      : 'libtorrent_engine_ed2k'.tr;
  final rows = <List<String>>[
    ['libtorrent_task_info_engine'.tr, engineLabel],
    ['libtorrent_task_info_name'.tr, ltTaskName(t)],
    [
      'libtorrent_task_info_size'.tr,
      ltTaskSize(t) > 0 ? ltFmtSize(ltTaskSize(t)) : '--'
    ],
    [
      'libtorrent_task_info_progress'.tr,
      '${(ltTaskProgress(t) * 100).toStringAsFixed(1)}%'
    ],
    ['libtorrent_task_info_speed'.tr, ltFmtSpeed(ltTaskDown(t))],
  ];
  if (engine == LtEngine.ed2k && t['sources'] is Map) {
    final src = t['sources'] as Map;
    final total = (src['total'] as num?)?.toInt() ?? 0;
    final complete = (src['complete'] as num?)?.toInt() ?? 0;
    rows.add([
      'libtorrent_ed2k_sources'.tr,
      '$total / ${'libtorrent_task_info_complete'.tr} $complete'
    ]);
  }
  final url = (t['url'] ?? '').toString().trim();
  if (url.isNotEmpty) rows.add(['libtorrent_task_info_link'.tr, url]);
  final savePath = (t['save_path'] ?? '').toString().trim();
  if (savePath.isNotEmpty) {
    rows.add(['libtorrent_task_info_save_path'.tr, savePath]);
  }
  if (!context.mounted) return;
  await showDialog<void>(
    context: context,
    builder: (ctx) => AlertDialog(
      title: Text('libtorrent_task_info'.tr),
      content: SizedBox(
        width: 460,
        child: SingleChildScrollView(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: rows
                .map((r) => Padding(
                      padding: const EdgeInsets.symmetric(vertical: 4),
                      child: Row(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          SizedBox(
                            width: 96,
                            child: Text(r[0],
                                style: const TextStyle(
                                    fontWeight: FontWeight.w600)),
                          ),
                          Expanded(
                            child: SelectableText(r[1],
                                style: const TextStyle(fontSize: 13)),
                          ),
                        ],
                      ),
                    ))
                .toList(),
          ),
        ),
      ),
      actions: [
        TextButton(
          onPressed: () => Navigator.of(ctx).pop(),
          child: Text('confirm'.tr),
        ),
      ],
    ),
  );
}

Future<bool> ltConfirmDialog(
  BuildContext context, {
  required String title,
  required String content,
  String? confirmText,
  bool danger = false,
}) async {
  final res = await showDialog<bool>(
    context: context,
    builder: (ctx) => AlertDialog(
      title: Text(title),
      content: Text(content),
      actions: [
        TextButton(
          onPressed: () => Navigator.of(ctx).pop(false),
          child: Text('cancel'.tr),
        ),
        TextButton(
          onPressed: () => Navigator.of(ctx).pop(true),
          style: danger
              ? TextButton.styleFrom(foregroundColor: Colors.red.shade400)
              : null,
          child: Text(confirmText ?? 'confirm'.tr),
        ),
      ],
    ),
  );
  return res == true;
}

Future<void> ltEditTaskTags(BuildContext context, String hash) async {
  final ctrl = LibtorrentController.instance;
  await ctrl.loadTags();
  final t = ctrl.findTorrent(hash);
  final current = List<String>.from((t?['tags'] as List?) ?? const []);
  if (!context.mounted) return;
  final result = await showDialog<List<String>>(
    context: context,
    builder: (_) => _TagEditDialog(hash: hash, initial: current),
  );
  if (result != null) {
    await ctrl.setTaskTags(hash, result);
  }
}

class _TagEditDialog extends StatefulWidget {
  final String hash;
  final List<String> initial;
  const _TagEditDialog({required this.hash, required this.initial});

  @override
  State<_TagEditDialog> createState() => _TagEditDialogState();
}

class _TagEditDialogState extends State<_TagEditDialog> {
  final ctrl = LibtorrentController.instance;
  final _newCtrl = TextEditingController();
  late Set<String> _selected;

  @override
  void initState() {
    super.initState();
    _selected = widget.initial.toSet();
  }

  @override
  void dispose() {
    _newCtrl.dispose();
    super.dispose();
  }

  Future<void> _addNew() async {
    final name = _newCtrl.text.trim();
    if (name.isEmpty) return;
    await ctrl.createTag(name);
    setState(() {
      _selected.add(name);
      _newCtrl.clear();
    });
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return AlertDialog(
      title: Text('libtorrent_edit_tags'.tr),
      content: SizedBox(
        width: 360,
        child: SingleChildScrollView(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Obx(() {
                final allTags = ctrl.tags;
                if (allTags.isEmpty) {
                  return Padding(
                    padding: const EdgeInsets.symmetric(vertical: 8),
                    child: Text(
                      'libtorrent_no_tags'.tr,
                      style: theme.textTheme.bodySmall,
                    ),
                  );
                }
                return Wrap(
                  spacing: 8,
                  runSpacing: 6,
                  children: allTags.map((tag) {
                    final name = (tag['name'] ?? '').toString();
                    final color = ctrl.tagColor(name);
                    final selected = _selected.contains(name);
                    return FilterChip(
                      label: Text(name),
                      selected: selected,
                      selectedColor: color.withOpacity(0.25),
                      checkmarkColor: color,
                      avatar: CircleAvatar(backgroundColor: color, radius: 5),
                      onSelected: (v) {
                        setState(() {
                          if (v) {
                            _selected.add(name);
                          } else {
                            _selected.remove(name);
                          }
                        });
                      },
                    );
                  }).toList(),
                );
              }),
              const SizedBox(height: 12),
              Row(
                children: [
                  Expanded(
                    child: TextField(
                      controller: _newCtrl,
                      decoration: InputDecoration(
                        labelText: 'libtorrent_new_tag'.tr,
                        border: const OutlineInputBorder(),
                        isDense: true,
                      ),
                      onSubmitted: (_) => _addNew(),
                    ),
                  ),
                  const SizedBox(width: 8),
                  IconButton(
                    tooltip: 'add'.tr,
                    icon: const Icon(Icons.add_circle_outline),
                    onPressed: _addNew,
                  ),
                ],
              ),
            ],
          ),
        ),
      ),
      actions: [
        TextButton(
          onPressed: () => Navigator.of(context).pop(),
          child: Text('cancel'.tr),
        ),
        TextButton(
          onPressed: () => Navigator.of(context).pop(_selected.toList()),
          child: Text('libtorrent_save'.tr),
        ),
      ],
    );
  }
}
