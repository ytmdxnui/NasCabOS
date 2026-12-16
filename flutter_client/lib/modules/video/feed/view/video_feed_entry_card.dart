import 'package:flutter/material.dart';
import 'package:get/get.dart';
import '../../../../core/routes/app_routes.dart';
import '../../../../utils/toast_util.dart';
import '../../../base/components/custom_glass_card.dart';
import '../../../video_player/views/app_components/video_double_tap_mode_switch.dart';
import '../controller/video_feed_controller.dart';

/// 影音首页「随机刷」入口卡片（移动端）
class VideoFeedEntryCard extends StatelessWidget {
  const VideoFeedEntryCard({super.key});

  Future<void> _open(BuildContext context, VideoFeedController ctrl) async {
    final items = await ctrl.preparePlaylist();
    if (items.isEmpty) {
      ToastUtil.show('video_feed_empty'.tr);
      return;
    }
    await AppRoutes.toVideoPlayer(
      playlist: items,
      initialIndex: 0,
      loadMore: ctrl.loadMore,
      onFeedOrientationChanged: ctrl.resetForOrientation,
    );
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final ctrl = Get.isRegistered<VideoFeedController>()
        ? Get.find<VideoFeedController>()
        : Get.put(VideoFeedController());

    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Padding(
          padding: const EdgeInsets.fromLTRB(16, 10, 16, 4),
          child: CustomGlassCard(
            padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 14),
            borderRadius: 14,
            onTap: () => _open(context, ctrl),
            child: Row(
              children: [
                Container(
                  width: 40,
                  height: 40,
                  decoration: BoxDecoration(
                    color: theme.colorScheme.primary.withValues(alpha: 0.14),
                    borderRadius: BorderRadius.circular(12),
                  ),
                  child: Icon(
                    Icons.play_circle_fill_rounded,
                    color: theme.colorScheme.primary,
                    size: 24,
                  ),
                ),
                const SizedBox(width: 12),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        'video_feed_title'.tr,
                        style: theme.textTheme.titleSmall?.copyWith(
                          fontWeight: FontWeight.w700,
                        ),
                      ),
                      const SizedBox(height: 2),
                      Text(
                        'video_feed_entry_desc'.tr,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: theme.textTheme.bodySmall?.copyWith(
                          color: theme.colorScheme.onSurface.withValues(
                            alpha: 0.65,
                          ),
                        ),
                      ),
                    ],
                  ),
                ),
                Obx(() {
                  if (ctrl.loading.value) {
                    return const SizedBox(
                      width: 18,
                      height: 18,
                      child: CircularProgressIndicator(strokeWidth: 2),
                    );
                  }
                  return Icon(
                    Icons.chevron_right,
                    color: theme.colorScheme.onSurface.withValues(alpha: 0.5),
                  );
                }),
              ],
            ),
          ),
        ),
        // 全局双击行为设置：与多标签短视频 App 中的开关共用同一份存储
        Padding(
          padding: const EdgeInsets.fromLTRB(16, 4, 16, 4),
          child: CustomGlassCard(
            padding: const EdgeInsets.fromLTRB(14, 10, 14, 12),
            borderRadius: 14,
            child: const VideoDoubleTapModeSwitch(compact: true),
          ),
        ),
      ],
    );
  }
}
