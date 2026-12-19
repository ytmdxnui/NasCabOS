import 'dart:typed_data';

import 'package:file_picker/file_picker.dart';
import 'package:flutter/material.dart';
import 'package:get/get.dart';

import '../../../utils/toast_util.dart';
import '../../files/views/folder_picker_dialog.dart';
import '../controller/libtorrent_controller.dart';
import '../utils/lt_link_router.dart';

class _PickedTorrent {
  final String name;
  final Uint8List bytes;
  _PickedTorrent(this.name, this.bytes);
}

/// 添加任务弹窗：批量磁力/直链、多个 .torrent 文件、保存目录、自动开始、顺序下载、标签。
class LibtorrentAddDialog extends StatefulWidget {
  const LibtorrentAddDialog({super.key});

  @override
  State<LibtorrentAddDialog> createState() => _LibtorrentAddDialogState();
}

class _LibtorrentAddDialogState extends State<LibtorrentAddDialog> {
  final ctrl = LibtorrentController.instance;
  final _sourcesCtrl = TextEditingController();
  final List<_PickedTorrent> _files = [];
  final Set<String> _tags = {};
  late String _saveDir;
  bool _autoStart = true;
  bool _sequential = false;
  bool _submitting = false;
  /// 提交结果提示。Toast/Get.snackbar 会被 Dialog 的遮罩盖住看不见，
  /// 所以弹窗内单独显示一行状态，用户点「添加」后立刻能看到反应。
  String _status = '';
  bool _statusIsError = false;

  @override
  void initState() {
    super.initState();
    _saveDir = (ctrl.settings['save_dir'] ?? '').toString();
    _autoStart = ctrl.settings['auto_start'] != false;
    _sequential = ctrl.settings['sequential_default'] == true;
    ctrl.loadTags();
  }

  @override
  void dispose() {
    _sourcesCtrl.dispose();
    super.dispose();
  }

  Future<void> _pickTorrents() async {
    try {
      final res = await FilePicker.platform.pickFiles(
        type: FileType.custom,
        allowedExtensions: ['torrent'],
        allowMultiple: true,
        withData: true,
      );
      if (res == null || res.files.isEmpty) return;
      setState(() {
        for (final f in res.files) {
          final bytes = f.bytes;
          if (bytes != null) {
            _files.add(_PickedTorrent(f.name, bytes));
          }
        }
      });
    } catch (e) {
      ToastUtil.show('libtorrent_pick_error'.tr);
    }
  }

  Future<void> _pickDir() async {
    final picked = await showFolderPickerBottomSheet(
      context,
      multiSelect: false,
      allowFileSelect: false,
    );
    if (!mounted || picked == null || picked.isEmpty) return;
    final path = picked.first.trim();
    if (path.isEmpty) return;
    setState(() => _saveDir = path);
  }

  List<String> _parseSources() {
    return _sourcesCtrl.text
        .split(RegExp(r'[\r\n]+'))
        .map((e) => e.trim())
        .where((e) => e.isNotEmpty)
        .toList();
  }

  List<LtClassifiedLink> get _classified => classifyLinks(_sourcesCtrl.text);

  int get _btCount => _classified.where((e) => e.isBitTorrent).length;
  int get _directCount => _classified.where((e) => e.isDirect).length;
  int get _ed2kCount => _classified.where((e) => e.isEd2k).length;
  int get _unknownCount => _classified.where((e) => e.kind == LtLinkKind.unknown).length;
  int get _sourceCount => _classified.length;

  /// 链接自动识别摘要：把「会自动路由到哪个引擎」直接展示出来。
  Widget _linkSummary(ThemeData theme) {
    final chips = <Widget>[];
    if (_btCount > 0) {
      chips.add(_kindChip(theme, Icons.download_outlined, Colors.blue,
          '${'libtorrent_link_bt'.tr} $_btCount'));
    }
    if (_directCount > 0) {
      chips.add(_kindChip(theme, Icons.cloud_download_outlined, Colors.teal,
          '${'libtorrent_link_direct'.tr} $_directCount'));
    }
    if (_ed2kCount > 0) {
      chips.add(_kindChip(theme, Icons.swap_vert_circle_outlined,
          Colors.purple, '${'libtorrent_link_ed2k'.tr} $_ed2kCount'));
    }
    if (_unknownCount > 0) {
      chips.add(_kindChip(theme, Icons.help_outline, Colors.orange,
          '${'libtorrent_link_unknown'.tr} $_unknownCount'));
    }
    return Row(
      children: [
        Expanded(
          child: Wrap(
            spacing: 6,
            runSpacing: 4,
            crossAxisAlignment: WrapCrossAlignment.center,
            children: chips,
          ),
        ),
      ],
    );
  }

  Widget _kindChip(
      ThemeData theme, IconData icon, Color color, String label) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 3),
      decoration: BoxDecoration(
        color: color.withOpacity(0.12),
        borderRadius: BorderRadius.circular(8),
        border: Border.all(color: color.withOpacity(0.35)),
      ),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          Icon(icon, size: 13, color: color),
          const SizedBox(width: 4),
          Text(label,
              style: TextStyle(fontSize: 11.5, color: color)),
        ],
      ),
    );
  }

  Future<void> _submit() async {
    if (_submitting) return;
    final links = _classified;
    if (links.isEmpty && _files.isEmpty) {
      setState(() {
        _status = 'libtorrent_invalid_source'.tr;
        _statusIsError = true;
      });
      return;
    }
    final directLinks = links.where((e) => e.isDirect).toList();
    final ed2kLinks = links.where((e) => e.isEd2k).toList();
    final btLinks = links
        .where((e) => !e.isDirect && !e.isEd2k)
        .toList();
    if (ed2kLinks.isNotEmpty && !ctrl.ed2kEnabled.value) {
      setState(() {
        _status = 'libtorrent_ed2k_disabled_hint'.tr;
        _statusIsError = true;
      });
      return;
    }
    if (directLinks.isNotEmpty && !ctrl.aria2Enabled.value) {
      setState(() {
        _status = 'libtorrent_aria2_disabled_hint'.tr;
        _statusIsError = true;
      });
      return;
    }
    setState(() {
      _submitting = true;
      _status = 'libtorrent_adding'.tr;
      _statusIsError = false;
    });
    try {
      final tags = _tags.toList();
      var added = 0;
      var failed = 0;
      // 收集本次添加成功的 BT 任务 hash（磁力 + .torrent），用于添加后直接进入
      // 「先选文件再下载」流程——单文件种子会自动跳过选择直接下载。
      final btHashes = <String>[];
      // 1) 直链 → aria2 服务端离线下载。
      for (final link in directLinks) {
        final res = await ctrl.addAria2Download(link.url, dir: _saveDir);
        if (res != null) {
          added++;
        } else {
          failed++;
        }
      }
      // 2) BT（磁力 / .torrent 链接 / base64）→ libtorrent。
      // 2a) aria2 直取元数据优先：纯 magnet 靠 DHT 解析慢且冷门种子常常解析不出来，
      //     aria2 用内置 tracker 列表 + bt-metadata-only 直取种子再注入，显著更快。
      //     只处理 magnet / .torrent URL（有明确可比对的源）；base64 本身就是种子，
      //     直接走原有 addByBase64 即可。失败的源保留，回退到下面的批量 addSources。
      final btSources = <String>[];
      for (final e in btLinks) {
        final isAriaCandidate =
            e.kind == LtLinkKind.magnet || e.kind == LtLinkKind.torrentUrl;
        if (isAriaCandidate && ctrl.aria2Enabled.value) {
          final h = await ctrl.addSourceViaAria2(e.url, saveDir: _saveDir);
          if (h != null && h.isNotEmpty) {
            btHashes.add(h);
            added++;
            continue;
          }
        }
        btSources.add(e.url);
      }
      if (btSources.isNotEmpty) {
        // BT 一律「只取元数据」添加：不立即下载，先让用户选好文件后再下。
        final res = await ctrl.addSources(
          btSources,
          paused: !_autoStart,
          sequential: _sequential,
          saveDir: _saveDir,
          tags: tags,
          metadataOnly: true,
        );
        added += (res?['added'] is num) ? (res!['added'] as num).toInt() : 0;
        failed += (res?['failed'] is num) ? (res!['failed'] as num).toInt() : 0;
        final results = res?['results'];
        if (results is List) {
          for (final r in results) {
            if (r is Map && r['ok'] == true) {
              final ih = (r['infohash'] ?? '').toString();
              if (ih.isNotEmpty) btHashes.add(ih);
            }
          }
        }
      }
      // 2.5) eD2K → aMule。
      if (ed2kLinks.isNotEmpty) {
        final ed2kSources = ed2kLinks.map((e) => e.url).toList();
        final n = await ctrl.addEd2kDownloads(ed2kSources);
        added += n;
        failed += (ed2kSources.length - n);
      }
      // 2.6) .torrent 文件 → 同样「只取元数据」添加，纳入先选文件再下载流程。
      for (final f in _files) {
        final res = await ctrl.addTorrentBytes(
          f.bytes,
          paused: !_autoStart,
          sequential: _sequential,
          saveDir: _saveDir,
          tags: tags,
          metadataOnly: true,
        );
        if (res != null && res['ok'] == true) {
          added++;
          final ih = (res['infohash'] ?? '').toString();
          if (ih.isNotEmpty) btHashes.add(ih);
        } else {
          failed++;
        }
      }
      if (!mounted) return;
      if (failed > 0) {
        // 有失败就留在弹窗里把结果显示清楚，直接关掉用户只会看到“没反应”。
        setState(() {
          _status = '${'libtorrent_batch_result'.tr}: +$added / -$failed';
          _statusIsError = true;
        });
        return;
      }
      final singleHash =
          (btHashes.length == 1 && _autoStart) ? btHashes.first : '';
      // 返回：只有一个 BT 任务且开启了「自动开始」时回传其 hash，交给调用方在
      // 弹窗关闭后进入「选文件再下载」（单文件种子会自动跳过选择直接下载）。
      // 关闭自动开始 / 多个 BT 任务时返回空串——任务先作为「待选择文件」进入
      // 任务池，由用户从任务池逐个确选，避免绕过用户意图自动开下。
      if (btHashes.length > 1 && mounted) {
        ToastUtil.show('libtorrent_magnets_need_select'.tr);
      }
      Navigator.of(context).pop(singleHash);
    } finally {
      if (mounted) setState(() => _submitting = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final maxH = MediaQuery.of(context).size.height * 0.85;
    return Dialog(
      insetPadding: const EdgeInsets.all(16),
      child: ConstrainedBox(
        constraints: BoxConstraints(maxWidth: 580, maxHeight: maxH),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Padding(
              padding: const EdgeInsets.fromLTRB(20, 16, 12, 4),
              child: Row(
                children: [
                  const Icon(Icons.add_circle_outline, size: 22),
                  const SizedBox(width: 8),
                  Expanded(
                    child: Text(
                      'libtorrent_add'.tr,
                      style: theme.textTheme.titleMedium
                          ?.copyWith(fontWeight: FontWeight.w600),
                    ),
                  ),
                  IconButton(
                    icon: const Icon(Icons.close),
                    onPressed: _submitting
                        ? null
                        : () => Navigator.of(context).pop(''),
                  ),
                ],
              ),
            ),
            Flexible(
              child: SingleChildScrollView(
                padding: const EdgeInsets.fromLTRB(20, 4, 20, 8),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    TextField(
                      controller: _sourcesCtrl,
                      minLines: 3,
                      maxLines: 6,
                      onChanged: (_) => setState(() {}),
                      decoration: InputDecoration(
                        labelText: 'libtorrent_batch_source_hint'.tr,
                        hintText:
                            'magnet:?xt=urn:btih:...\nhttps://example.com/file.mp4\n每行一条，可批量粘贴',
                        border: const OutlineInputBorder(),
                        alignLabelWithHint: true,
                      ),
                    ),
                    const SizedBox(height: 6),
                    Text(
                      'libtorrent_source_note'.tr,
                      style: theme.textTheme.bodySmall,
                    ),
                    if (_sourceCount > 0) ...[
                      const SizedBox(height: 8),
                      _linkSummary(theme),
                    ],
                    const SizedBox(height: 10),
                    Row(
                      children: [
                        OutlinedButton.icon(
                          onPressed: _submitting ? null : _pickTorrents,
                          icon: const Icon(Icons.upload_file_outlined, size: 18),
                          label: Text('libtorrent_choose_torrent'.tr),
                        ),
                        const SizedBox(width: 8),
                        if (_files.isNotEmpty)
                          Text(
                            '${_files.length}',
                            style: theme.textTheme.bodySmall,
                          ),
                      ],
                    ),
                    if (_files.isNotEmpty) ...[
                      const SizedBox(height: 6),
                      Wrap(
                        spacing: 6,
                        runSpacing: 4,
                        children: [
                          for (var i = 0; i < _files.length; i++)
                            InputChip(
                              label: Text(
                                _files[i].name,
                                overflow: TextOverflow.ellipsis,
                              ),
                              onDeleted: _submitting
                                  ? null
                                  : () => setState(() => _files.removeAt(i)),
                            ),
                        ],
                      ),
                    ],
                    const SizedBox(height: 12),
                    Text('libtorrent_download_dir'.tr,
                        style: theme.textTheme.labelMedium),
                    const SizedBox(height: 4),
                    Row(
                      children: [
                        Expanded(
                          child: Text(
                            _saveDir.isEmpty
                                ? 'libtorrent_dir_not_set'.tr
                                : _saveDir,
                            maxLines: 2,
                            overflow: TextOverflow.ellipsis,
                            style: const TextStyle(fontSize: 12.5),
                          ),
                        ),
                        const SizedBox(width: 8),
                        OutlinedButton.icon(
                          onPressed: _submitting ? null : _pickDir,
                          icon: const Icon(Icons.folder_open, size: 16),
                          label: Text('libtorrent_select_dir'.tr),
                        ),
                      ],
                    ),
                    const SizedBox(height: 8),
                    if (_directCount == 0 || _btCount > 0 || _files.isNotEmpty) ...[
                      SwitchListTile(
                        dense: true,
                        contentPadding: EdgeInsets.zero,
                        title: Text('libtorrent_auto_start'.tr),
                        subtitle: Text(
                          'libtorrent_auto_start_hint'.tr,
                          style: theme.textTheme.bodySmall,
                        ),
                        value: _autoStart,
                        onChanged: _submitting
                            ? null
                            : (v) => setState(() => _autoStart = v),
                      ),
                      SwitchListTile(
                        dense: true,
                        contentPadding: EdgeInsets.zero,
                        title: Text('libtorrent_sequential'.tr),
                        subtitle: Text(
                          'libtorrent_sequential_hint'.tr,
                          style: theme.textTheme.bodySmall,
                        ),
                        value: _sequential,
                        onChanged: _submitting
                            ? null
                            : (v) => setState(() => _sequential = v),
                      ),
                    ] else
                      Padding(
                        padding: const EdgeInsets.only(bottom: 8),
                        child: Row(
                          children: [
                            const Icon(Icons.cloud_download_outlined,
                                size: 15, color: Colors.teal),
                            const SizedBox(width: 6),
                            Expanded(
                              child: Text(
                                'libtorrent_direct_via_aria2_hint'.tr,
                                style: theme.textTheme.bodySmall,
                              ),
                            ),
                          ],
                        ),
                      ),
                    const SizedBox(height: 4),
                    Text('libtorrent_tags'.tr,
                        style: theme.textTheme.labelMedium),
                    const SizedBox(height: 4),
                    Obx(() {
                      final all = ctrl.tags;
                      if (all.isEmpty) {
                        return Text(
                          'libtorrent_no_tags'.tr,
                          style: theme.textTheme.bodySmall,
                        );
                      }
                      return Wrap(
                        spacing: 6,
                        runSpacing: 4,
                        children: all.map((tag) {
                          final name = (tag['name'] ?? '').toString();
                          final color = ctrl.tagColor(name);
                          return FilterChip(
                            label: Text(name),
                            selected: _tags.contains(name),
                            selectedColor: color.withOpacity(0.22),
                            checkmarkColor: color,
                            avatar: CircleAvatar(
                              backgroundColor: color,
                              radius: 4,
                            ),
                            onSelected: _submitting
                                ? null
                                : (v) => setState(() {
                                      if (v) {
                                        _tags.add(name);
                                      } else {
                                        _tags.remove(name);
                                      }
                                    }),
                          );
                        }).toList(),
                      );
                    }),
                  ],
                ),
              ),
            ),
            const Divider(height: 1),
            if (_status.isNotEmpty)
              Padding(
                padding: const EdgeInsets.fromLTRB(16, 8, 16, 0),
                child: Row(
                  children: [
                    if (_submitting)
                      const SizedBox(
                        width: 14,
                        height: 14,
                        child: CircularProgressIndicator(strokeWidth: 2),
                      )
                    else
                      Icon(
                        _statusIsError
                            ? Icons.error_outline
                            : Icons.check_circle_outline,
                        size: 16,
                        color: _statusIsError
                            ? theme.colorScheme.error
                            : Colors.green,
                      ),
                    const SizedBox(width: 8),
                    Expanded(
                      child: Text(
                        _status,
                        style: theme.textTheme.bodySmall?.copyWith(
                          color: _statusIsError
                              ? theme.colorScheme.error
                              : theme.colorScheme.onSurface,
                        ),
                      ),
                    ),
                  ],
                ),
              ),
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 8, 16, 12),
              child: Row(
                mainAxisAlignment: MainAxisAlignment.end,
                children: [
                  TextButton(
                    onPressed: _submitting
                        ? null
                        : () => Navigator.of(context).pop(''),
                    child: Text('cancel'.tr),
                  ),
                  const SizedBox(width: 8),
                  FilledButton.icon(
                    onPressed: _submitting ? null : _submit,
                    icon: _submitting
                        ? const SizedBox(
                            width: 16,
                            height: 16,
                            child: CircularProgressIndicator(strokeWidth: 2),
                          )
                        : const Icon(Icons.download_outlined, size: 18),
                    label: Text('add'.tr),
                  ),
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }
}
