import 'dart:async';

import 'package:flutter/material.dart';
import 'package:get/get.dart';
import '../../../core/routes/app_routes.dart';
import '../../../utils/dialog_util.dart';
import '../../../utils/toast_util.dart';
import '../../video_player/views/app_components/video_double_tap_mode_switch.dart';
import '../controller/short_video_feed_controller.dart';
import '../models/short_video_tag.dart';
import 'short_video_tag_editor_view.dart';

/// 独立的内置 App：多标签短视频。
/// 标签顺序固定为：全部（不可更改）→ 喜爱（可在设置开启/关闭）→ 自定义标签；
/// 默认打开「全部」，播放时随机刷，暂停时顶部标签栏可滑动切换播放源。
class ShortVideoFeedAppView extends StatefulWidget {
  const ShortVideoFeedAppView({super.key});

  @override
  State<ShortVideoFeedAppView> createState() => _ShortVideoFeedAppViewState();
}

class _ShortVideoFeedAppViewState extends State<ShortVideoFeedAppView> {
  final ShortVideoFeedController ctrl = ShortVideoFeedController.instance;

  @override
  void initState() {
    super.initState();
    if (!ctrl.configLoaded.value && !ctrl.loadingTags.value) {
      unawaited(ctrl.loadTags());
    }
  }

  void _openHome() => AppRoutes.toHome();

  void _openExternalMedia() => AppRoutes.toExternalMedia();

  Future<void> _openEditor(ShortVideoTag? tag) async {
    await Get.to(() => ShortVideoTagEditorView(tag: tag));
  }

  Future<void> _toggleFavorite(bool value) async {
    final ok = await ctrl.setFavoriteEnabled(value);
    if (!mounted) return;
    if (!ok) {
      ToastUtil.show('operation_failed'.tr);
      return;
    }
    ToastUtil.show(
      value
          ? 'short_video_favorite_enabled'.tr
          : 'short_video_favorite_disabled'.tr,
    );
  }

  Future<void> _deleteTag(ShortVideoTag tag) async {
    final confirmed = await DialogUtil.showConfirmDialog(
      title: 'need_confirm'.tr,
      content: 'short_video_tag_delete_confirm'.trParams({'name': tag.name}),
      confirmText: 'delete'.tr,
      cancelText: 'cancel'.tr,
    );
    if (confirmed == true) {
      final ok = await ctrl.deleteTag(tag.id);
      if (!mounted) return;
      ToastUtil.show(
        ok ? 'short_video_tag_deleted'.tr : 'operation_failed'.tr,
      );
    }
  }

  Future<void> _startPlay(String tabId) async {
    final items = await ctrl.preparePlaylist(tabId, resetOrientation: true);
    if (items.isEmpty) {
      ToastUtil.show('video_feed_empty'.tr);
      return;
    }
    final tabs = ctrl.playerTabs;
    await AppRoutes.toVideoPlayer(
      playlist: items,
      initialIndex: 0,
      loadMore: ctrl.loadMore,
      feedTabs: tabs,
      activeFeedTabId: ctrl.activeTagId,
      onFeedTabTap: ctrl.onFeedTabTap,
      onFeedOrientationChanged: ctrl.resetForOrientation,
    );
    // 播放器返回后刷新配置，保证编辑过的标签与开关及时呈现
    unawaited(ctrl.loadTags());
  }

  Widget _iconBox(ThemeData theme, IconData icon, {Color? color}) {
    final tint = color ?? theme.colorScheme.primary;
    return Container(
      width: 44,
      height: 44,
      decoration: BoxDecoration(
        color: tint.withValues(alpha: 0.14),
        borderRadius: BorderRadius.circular(12),
      ),
      child: Icon(icon, color: tint, size: 26),
    );
  }

  /// 内置标签卡片（全部 / 喜爱）：固定不可编辑、不可删除
  Widget _buildBuiltInCard(
    ThemeData theme, {
    required String tabId,
    required IconData icon,
    required String titleKey,
    required String descKey,
    Color? iconColor,
  }) {
    return Card(
      margin: const EdgeInsets.only(bottom: 12),
      child: InkWell(
        borderRadius: BorderRadius.circular(12),
        onTap: () => _startPlay(tabId),
        child: Padding(
          padding: const EdgeInsets.fromLTRB(16, 14, 16, 14),
          child: Row(
            children: [
              _iconBox(theme, icon, color: iconColor),
              const SizedBox(width: 14),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      titleKey.tr,
                      style: theme.textTheme.titleMedium?.copyWith(
                        fontWeight: FontWeight.w700,
                      ),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                    ),
                    const SizedBox(height: 4),
                    Text(
                      descKey.tr,
                      style: theme.textTheme.bodySmall?.copyWith(
                        color: theme.colorScheme.onSurface.withValues(
                          alpha: 0.65,
                        ),
                      ),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                    ),
                  ],
                ),
              ),
              Icon(
                Icons.lock_outline,
                size: 18,
                color: theme.colorScheme.onSurface.withValues(alpha: 0.35),
              ),
            ],
          ),
        ),
      ),
    );
  }

  Widget _buildCustomTagCard(ThemeData theme, ShortVideoTag tag) {
    return Card(
      margin: const EdgeInsets.only(bottom: 12),
      child: InkWell(
        borderRadius: BorderRadius.circular(12),
        onTap: () => _startPlay(tag.id),
        child: Padding(
          padding: const EdgeInsets.fromLTRB(16, 14, 8, 14),
          child: Row(
            children: [
              _iconBox(theme, Icons.play_arrow_rounded),
              const SizedBox(width: 14),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      tag.name,
                      style: theme.textTheme.titleMedium?.copyWith(
                        fontWeight: FontWeight.w700,
                      ),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                    ),
                    const SizedBox(height: 4),
                    Text(
                      'short_video_tag_folder_count'.trParams({
                        'count': tag.folders.length.toString(),
                      }),
                      style: theme.textTheme.bodySmall?.copyWith(
                        color: theme.colorScheme.onSurface.withValues(
                          alpha: 0.65,
                        ),
                      ),
                    ),
                  ],
                ),
              ),
              IconButton(
                icon: const Icon(Icons.edit_outlined),
                tooltip: 'short_video_tag_edit'.tr,
                onPressed: () => _openEditor(tag),
              ),
              IconButton(
                icon: const Icon(Icons.delete_outline),
                tooltip: 'delete'.tr,
                onPressed: () => _deleteTag(tag),
              ),
            ],
          ),
        ),
      ),
    );
  }

  Widget _buildDoubleTapModeSwitch(ThemeData theme) {
    return Card(
      margin: const EdgeInsets.only(bottom: 12),
      child: Padding(
        padding: const EdgeInsets.fromLTRB(16, 12, 16, 14),
        child: const VideoDoubleTapModeSwitch(),
      ),
    );
  }

  Widget _buildFavoriteSwitch(ThemeData theme) {
    return Card(
      margin: const EdgeInsets.only(bottom: 12),
      child: SwitchListTile(
        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(12)),
        secondary: Icon(
          Icons.favorite_rounded,
          color: theme.colorScheme.primary,
        ),
        title: Text(
          'short_video_favorite_enable'.tr,
          style: theme.textTheme.titleSmall?.copyWith(
            fontWeight: FontWeight.w700,
          ),
        ),
        subtitle: Text(
          'short_video_favorite_enable_desc'.tr,
          style: theme.textTheme.bodySmall?.copyWith(
            color: theme.colorScheme.onSurface.withValues(alpha: 0.65),
          ),
        ),
        value: ctrl.favoriteEnabled.value,
        onChanged: (v) => unawaited(_toggleFavorite(v)),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Scaffold(
      appBar: AppBar(
        title: Text('short_video_app_title'.tr),
        leading: IconButton(
          icon: const Icon(Icons.home_outlined),
          tooltip: 'home'.tr,
          onPressed: _openHome,
        ),
        actions: [
          IconButton(
            icon: const Icon(Icons.link),
            tooltip: 'external_media_title'.tr,
            onPressed: _openExternalMedia,
          ),
          IconButton(
            icon: const Icon(Icons.refresh),
            tooltip: 'refresh'.tr,
            onPressed: () => ctrl.loadTags(),
          ),
        ],
      ),
      floatingActionButton: FloatingActionButton(
        onPressed: () => _openEditor(null),
        tooltip: 'short_video_tag_add'.tr,
        child: const Icon(Icons.add),
      ),
      body: Obx(() {
        if (!ctrl.configLoaded.value) {
          return const Center(child: CircularProgressIndicator());
        }
        return ListView(
          padding: const EdgeInsets.fromLTRB(12, 12, 12, 88),
          children: [
            // 双击行为设置：与影视库中的开关全局同步
            _buildDoubleTapModeSwitch(theme),
            _buildFavoriteSwitch(theme),
            _buildBuiltInCard(
              theme,
              tabId: ShortVideoTabs.all,
              icon: Icons.play_circle_fill_rounded,
              titleKey: 'short_video_tab_all',
              descKey: 'short_video_tab_all_desc',
            ),
            if (ctrl.favoriteEnabled.value)
              _buildBuiltInCard(
                theme,
                tabId: ShortVideoTabs.favorite,
                icon: Icons.favorite_rounded,
                titleKey: 'short_video_tab_favorite',
                descKey: 'short_video_tab_favorite_desc',
                iconColor: Colors.pinkAccent,
              ),
            for (final tag in ctrl.tags) _buildCustomTagCard(theme, tag),
            if (ctrl.tags.isEmpty)
              Padding(
                padding: const EdgeInsets.symmetric(
                  horizontal: 8,
                  vertical: 20,
                ),
                child: Text(
                  'short_video_custom_tags_empty'.tr,
                  textAlign: TextAlign.center,
                  style: theme.textTheme.bodySmall?.copyWith(
                    color: theme.colorScheme.onSurface.withValues(alpha: 0.6),
                  ),
                ),
              ),
          ],
        );
      }),
    );
  }
}
