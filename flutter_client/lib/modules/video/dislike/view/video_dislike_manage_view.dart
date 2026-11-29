import 'package:flutter/material.dart';
import 'package:get/get.dart';
import '../../../../utils/dialog_util.dart';
import '../../../../utils/toast_util.dart';
import '../../../base/components/custom_extended_image.dart';
import '../../../base/components/custom_glass_card.dart';
import '../../../base/components/custom_no_data.dart';
import '../controller/video_dislike_manage_controller.dart';
import '../service/video_dislike_admin_api_service.dart';

/// 影音设置「不喜爱管理」Tab（仅 admin 可达）
class VideoDislikeManageView extends StatelessWidget {
  const VideoDislikeManageView({super.key});

  @override
  Widget build(BuildContext context) {
    return GetBuilder<VideoDislikeManageController>(
      init: VideoDislikeManageController(),
      builder: (ctrl) {
        final theme = Theme.of(context);
        return Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            _Header(ctrl: ctrl, theme: theme),
            _Toolbar(ctrl: ctrl, theme: theme),
            Expanded(child: _buildBody(context, ctrl, theme)),
          ],
        );
      },
    );
  }

  Widget _buildBody(
    BuildContext context,
    VideoDislikeManageController ctrl,
    ThemeData theme,
  ) {
    return Obx(() {
      // 订阅选择版本号：itemBuilder 里的 selectedItems.contains 不在 Obx 依赖收集范围内，
      // 不读这个值的话勾选/高亮永远不会刷新
      ctrl.selectionVersion.value;
      if (ctrl.loading.value && ctrl.items.isEmpty) {
        return const Center(child: CircularProgressIndicator());
      }
      if (ctrl.items.isEmpty) {
        return Center(child: CustomNoData(text: 'no_data'.tr));
      }
      return ListView.separated(
        padding: const EdgeInsets.fromLTRB(16, 4, 16, 96),
        itemCount: ctrl.items.length,
        separatorBuilder: (_, __) => const SizedBox(height: 8),
        itemBuilder: (context, index) {
          final item = ctrl.items[index];
          final selected = ctrl.selectedItems.contains(item.indexId);
          return CustomGlassCard(
            padding: const EdgeInsets.all(10),
            borderRadius: 12,
            border: selected
                ? Border.all(color: theme.colorScheme.primary, width: 1.5)
                : null,
            onTap: () {
              if (ctrl.isMultiSelectMode.value) {
                ctrl.toggleSelection(item.indexId);
              } else {
                ctrl.enterSelectionMode(item.indexId);
              }
            },
            child: Row(
              children: [
                ClipRRect(
                  borderRadius: BorderRadius.circular(6),
                  child: SizedBox(
                    width: 54,
                    height: 78,
                    child: item.posterUrl.isNotEmpty
                        ? CustomExtendedImage(
                            imageUrl: item.posterUrl,
                            fit: BoxFit.cover,
                            borderRadius: 6,
                            showLoading: false,
                            errorBuilder: (_, __, ___) => _placeholder(theme),
                          )
                        : _placeholder(theme),
                  ),
                ),
                const SizedBox(width: 12),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        item.name,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: theme.textTheme.titleSmall?.copyWith(
                          fontWeight: FontWeight.w600,
                        ),
                      ),
                      const SizedBox(height: 4),
                      Text(
                        item.path,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: theme.textTheme.bodySmall?.copyWith(
                          color: theme.colorScheme.onSurface.withValues(
                            alpha: 0.6,
                          ),
                        ),
                      ),
                      const SizedBox(height: 6),
                      Wrap(
                        spacing: 12,
                        children: [
                          Text(
                            '${'video_dislike_count'.tr}: ${item.dislikeCount}',
                            style: theme.textTheme.bodySmall?.copyWith(
                              color: Colors.orangeAccent,
                            ),
                          ),
                          Text(
                            '${'video_dislike_plays'.tr}: ${item.playCount}',
                            style: theme.textTheme.bodySmall,
                          ),
                        ],
                      ),
                    ],
                  ),
                ),
                if (ctrl.isMultiSelectMode.value)
                  Checkbox(
                    value: selected,
                    onChanged: (_) => ctrl.toggleSelection(item.indexId),
                  ),
              ],
            ),
          );
        },
      );
    });
  }

  Widget _placeholder(ThemeData theme) {
    return ColoredBox(
      color: theme.colorScheme.surfaceContainerHighest,
      child: Icon(
        Icons.movie_outlined,
        color: theme.colorScheme.onSurface.withValues(alpha: 0.4),
      ),
    );
  }
}

class _Header extends StatelessWidget {
  final VideoDislikeManageController ctrl;
  final ThemeData theme;

  const _Header({required this.ctrl, required this.theme});

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.fromLTRB(16, 12, 16, 6),
      child: Row(
        children: [
          Expanded(
            child: Text(
              'video_dislike_manage_title'.tr,
              style: theme.textTheme.titleMedium,
            ),
          ),
          IconButton(
            tooltip: 'refresh'.tr,
            onPressed: ctrl.loading.value ? null : () => ctrl.refresh(),
            icon: const Icon(Icons.refresh),
          ),
        ],
      ),
    );
  }
}

class _Toolbar extends StatelessWidget {
  final VideoDislikeManageController ctrl;
  final ThemeData theme;

  const _Toolbar({required this.ctrl, required this.theme});

  @override
  Widget build(BuildContext context) {
    return Obx(() {
      ctrl.selectionVersion.value;
      final selectedCount = ctrl.selectedItems.length;
      return Padding(
        padding: const EdgeInsets.fromLTRB(16, 0, 16, 8),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            // 汇总：总条数 / 总不喜爱数 / 去重用户数
            CustomGlassCard(
              padding: const EdgeInsets.symmetric(
                horizontal: 12,
                vertical: 10,
              ),
              borderRadius: 12,
              child: Text(
                'video_dislike_summary'.trParams({
                  'items': ctrl.summaryItems.value.toString(),
                  'dislikes': ctrl.summaryDislikes.value.toString(),
                  'users': ctrl.summaryUsers.value.toString(),
                }),
                style: theme.textTheme.bodySmall,
              ),
            ),
            const SizedBox(height: 8),
            Row(
              children: [
                Expanded(
                  child: OutlinedButton(
                    onPressed: ctrl.loading.value
                        ? null
                        : () => ctrl.setMinCount(ctrl.minCount.value - 1),
                    child: const Icon(Icons.remove, size: 18),
                  ),
                ),
                const SizedBox(width: 8),
                Expanded(
                  flex: 2,
                  child: Center(
                    child: Text(
                      '${'video_dislike_min_count'.tr}: ${ctrl.minCount.value}',
                      style: theme.textTheme.bodySmall,
                    ),
                  ),
                ),
                const SizedBox(width: 8),
                Expanded(
                  child: OutlinedButton(
                    onPressed: ctrl.loading.value
                        ? null
                        : () => ctrl.setMinCount(ctrl.minCount.value + 1),
                    child: const Icon(Icons.add, size: 18),
                  ),
                ),
                const SizedBox(width: 8),
                Expanded(
                  flex: 2,
                  child: OutlinedButton(
                    onPressed: ctrl.items.isEmpty ? null : ctrl.selectAllOnPage,
                    child: Text('timeline_select_all'.tr),
                  ),
                ),
              ],
            ),
            const SizedBox(height: 8),
            Row(
              children: [
                Expanded(
                  child: CheckboxListTile(
                    dense: true,
                    contentPadding: EdgeInsets.zero,
                    value: ctrl.recycle.value,
                    onChanged: (v) => ctrl.recycle.value = v == true,
                    title: Text(
                      'recycle_bin'.tr,
                      style: theme.textTheme.bodySmall,
                    ),
                  ),
                ),
                Expanded(
                  child: CheckboxListTile(
                    dense: true,
                    contentPadding: EdgeInsets.zero,
                    value: ctrl.deleteScrapeFiles.value,
                    onChanged: (v) => ctrl.deleteScrapeFiles.value = v == true,
                    title: Text(
                      'video_delete_with_scrape_files'.tr,
                      style: theme.textTheme.bodySmall,
                    ),
                  ),
                ),
              ],
            ),
            const SizedBox(height: 4),
            Row(
              children: [
                Text(
                  '${ctrl.page.value} / ${ctrl.totalPages.value}',
                  style: theme.textTheme.bodySmall,
                ),
                const Spacer(),
                IconButton(
                  onPressed: ctrl.loading.value ? null : ctrl.prevPage,
                  icon: const Icon(Icons.chevron_left),
                ),
                IconButton(
                  onPressed: ctrl.loading.value ? null : ctrl.nextPage,
                  icon: const Icon(Icons.chevron_right),
                ),
                // 一键清空：服务端取全部不喜爱条目，不受当前页 20 条限制
                OutlinedButton(
                  onPressed: ctrl.loading.value
                      ? null
                      : () => _confirmClearAll(context, ctrl),
                  child: Text('video_dislike_clear_all'.tr),
                ),
                const SizedBox(width: 8),
                FilledButton(
                  onPressed: selectedCount == 0 || ctrl.loading.value
                      ? null
                      : () => _confirmDelete(context, ctrl),
                  child: Text(
                    '${'video_dislike_delete_selected'.tr} ($selectedCount)',
                  ),
                ),
              ],
            ),
          ],
        ),
      );
    });
  }

  Future<void> _confirmDelete(
    BuildContext context,
    VideoDislikeManageController ctrl,
  ) async {
    final ok = await DialogUtil.showConfirmDialog(
      title: 'video_dislike_delete_selected'.tr,
      content: 'video_dislike_delete_confirm'.tr,
    );
    if (ok != true) return;

    final result = await ctrl.deleteSelected();
    if (result == null) {
      ToastUtil.show('operation_failed'.tr);
      return;
    }
    ToastUtil.show(_resultText(result));
  }

  String _resultText(VideoDislikeDeleteResult result) {
    return 'video_dislike_delete_result'.trParams({
      'deleted': result.deleted.toString(),
      'skipped': result.skipped.length.toString(),
      'failed': result.failed.length.toString(),
    });
  }

  Future<void> _confirmClearAll(
    BuildContext context,
    VideoDislikeManageController ctrl,
  ) async {
    final ok = await DialogUtil.showConfirmDialog(
      title: 'video_dislike_clear_all'.tr,
      content: 'video_dislike_clear_all_confirm'.trParams({
        'items': ctrl.summaryItems.value.toString(),
      }),
    );
    if (ok != true) return;

    final result = await ctrl.clearAll();
    if (result == null) {
      ToastUtil.show('operation_failed'.tr);
      return;
    }
    ToastUtil.show(_resultText(result));
  }
}
