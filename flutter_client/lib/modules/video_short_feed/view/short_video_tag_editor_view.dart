import 'package:flutter/material.dart';
import 'package:get/get.dart';
import '../../files/views/folder_picker_dialog.dart';
import '../../../utils/toast_util.dart';
import '../controller/short_video_feed_controller.dart';
import '../models/short_video_tag.dart';

/// 标签编辑页：设置标签名称 + 为该标签添加多个文件夹（一个标签多个播放源目录）
class ShortVideoTagEditorView extends StatefulWidget {
  final ShortVideoTag? tag;

  const ShortVideoTagEditorView({super.key, this.tag});

  @override
  State<ShortVideoTagEditorView> createState() =>
      _ShortVideoTagEditorViewState();
}

class _ShortVideoTagEditorViewState extends State<ShortVideoTagEditorView> {
  final TextEditingController _nameController = TextEditingController();
  final List<String> _folders = <String>[];
  bool _saving = false;

  ShortVideoFeedController get ctrl => ShortVideoFeedController.instance;

  @override
  void initState() {
    super.initState();
    final tag = widget.tag;
    if (tag != null) {
      _nameController.text = tag.name;
      _folders.addAll(tag.folders);
    }
  }

  @override
  void dispose() {
    _nameController.dispose();
    super.dispose();
  }

  Future<void> _pickFolders() async {
    final picked = await showFolderPickerBottomSheet(
      context,
      multiSelect: true,
      allowFileSelect: false,
    );
    if (picked == null || picked.isEmpty) return;
    setState(() {
      for (final p in picked) {
        final trimmed = p.trim();
        if (trimmed.isNotEmpty && !_folders.contains(trimmed)) {
          _folders.add(trimmed);
        }
      }
    });
  }

  Future<void> _submit() async {
    final name = _nameController.text.trim();
    if (name.isEmpty) {
      ToastUtil.show('short_video_tag_name_required'.tr);
      return;
    }
    if (_folders.isEmpty) {
      ToastUtil.show('short_video_tag_folder_required'.tr);
      return;
    }
    if (ctrl.isTagNameTaken(name, excludeId: widget.tag?.id)) {
      ToastUtil.show('short_video_tag_name_duplicate'.tr);
      return;
    }
    if (_saving) return;
    setState(() => _saving = true);
    try {
      final tag = widget.tag;
      final ok = tag == null
          ? await ctrl.addTag(name, _folders)
          : await ctrl.updateTag(tag.id, name: name, folders: _folders);
      if (!mounted) return;
      if (ok) {
        // 必须先关闭页面再提示：GetX 的 Get.back() 在 Snackbar 打开时只会关闭
        // Snackbar 而不会退出页面，导致页面停留并被重复点击保存。
        Navigator.of(context).pop(true);
        ToastUtil.show('short_video_tag_saved'.tr);
      } else {
        ToastUtil.show('operation_failed'.tr);
      }
    } catch (_) {
      if (mounted) {
        ToastUtil.show('operation_failed'.tr);
      }
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Scaffold(
      appBar: AppBar(
        title: Text(
          widget.tag == null
              ? 'short_video_tag_add'.tr
              : 'short_video_tag_edit'.tr,
        ),
      ),
      body: SafeArea(
        child: ListView(
          padding: const EdgeInsets.fromLTRB(16, 16, 16, 32),
          children: [
            TextField(
              controller: _nameController,
              decoration: InputDecoration(
                labelText: 'short_video_tag_name'.tr,
                hintText: 'short_video_tag_name_hint'.tr,
                border: const OutlineInputBorder(),
              ),
              maxLength: 60,
            ),
            const SizedBox(height: 20),
            Row(
              children: [
                Expanded(
                  child: Text(
                    'short_video_tag_folders'.tr,
                    style: theme.textTheme.titleMedium,
                  ),
                ),
                TextButton.icon(
                  onPressed: _pickFolders,
                  icon: const Icon(Icons.folder_open),
                  label: Text('short_video_tag_pick_folder'.tr),
                ),
              ],
            ),
            const SizedBox(height: 6),
            Text(
              'short_video_tag_folder_hint'.tr,
              style: theme.textTheme.bodySmall?.copyWith(
                color: theme.colorScheme.onSurface.withValues(alpha: 0.65),
              ),
            ),
            const SizedBox(height: 10),
            if (_folders.isEmpty)
              Padding(
                padding: const EdgeInsets.symmetric(vertical: 24),
                child: Center(
                  child: Text(
                    'short_video_tag_folder_empty'.tr,
                    style: theme.textTheme.bodyMedium?.copyWith(
                      color: theme.colorScheme.onSurfaceVariant,
                    ),
                  ),
                ),
              )
            else
              for (final folder in _folders)
                Card(
                  child: ListTile(
                    leading: const Icon(Icons.folder_outlined),
                    title: Text(folder, maxLines: 2),
                    trailing: IconButton(
                      icon: const Icon(Icons.close),
                      tooltip: 'delete'.tr,
                      onPressed: () => setState(() => _folders.remove(folder)),
                    ),
                  ),
                ),
          ],
        ),
      ),
      bottomNavigationBar: SafeArea(
        child: Padding(
          padding: const EdgeInsets.fromLTRB(16, 8, 16, 8),
          child: ElevatedButton(
            onPressed: _saving ? null : _submit,
            child: _saving
                ? const SizedBox(
                    height: 20,
                    width: 20,
                    child: CircularProgressIndicator(strokeWidth: 2),
                  )
                : Text('save'.tr),
          ),
        ),
      ),
    );
  }
}
