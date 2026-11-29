import 'package:flutter/material.dart';
import 'package:get/get.dart';
import '../../controllers/video_player_controller.dart';

/// 右侧常驻透明图标组：喜爱 / 不喜爱 / 横竖屏
///
/// 布局参考抖音短视频：竖排靠右、垂直方向居中略偏下，
/// 图标更大、整体半透明，弱化对画面的遮挡。
class AppVideoSideActions extends StatelessWidget {
  const AppVideoSideActions({super.key});

  @override
  Widget build(BuildContext context) {
    return Obx(() {
      final ctrl = Get.find<PlayerController>();
      if (ctrl.isLocked.value) return const SizedBox.shrink();

      // 控制条显示时略清晰、隐藏时更淡；整体比原来更透明
      final opacity = ctrl.showControls.value ? 0.72 : 0.3;
      final showMark = !ctrl.isUrlSource.value && ctrl.currentIndexId > 0;

      return Align(
        // 抖音式右侧操作栏：靠右、垂直居中略偏下（不再贴底压住进度条）
        alignment: const Alignment(1.0, 0.15),
        child: Padding(
          padding: const EdgeInsets.only(right: 10),
          child: AnimatedOpacity(
            opacity: opacity,
            duration: const Duration(milliseconds: 250),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                if (showMark) ...[
                  _actionButton(
                    icon: ctrl.currentIsFavorite.value
                        ? Icons.favorite
                        : Icons.favorite_border,
                    color: ctrl.currentIsFavorite.value
                        ? Colors.redAccent
                        : Colors.white,
                    tooltip: ctrl.currentIsFavorite.value
                        ? 'player_unlike'.tr
                        : 'player_like'.tr,
                    onTap: ctrl.toggleFavoriteCurrent,
                  ),
                  const SizedBox(height: 2),
                  _actionButton(
                    icon: ctrl.currentIsDisliked.value
                        ? Icons.thumb_down_alt
                        : Icons.thumb_down_alt_outlined,
                    color: ctrl.currentIsDisliked.value
                        ? Colors.orangeAccent
                        : Colors.white,
                    tooltip: ctrl.currentIsDisliked.value
                        ? 'player_undislike'.tr
                        : 'player_dislike'.tr,
                    onTap: ctrl.toggleDislikeCurrent,
                  ),
                  const SizedBox(height: 2),
                ],
                // 移动端=旋转屏幕；桌面/网页端=切换全屏（见 toggleOrientation）
                _actionButton(
                  icon: ctrl.isLandscape.value
                      ? Icons.screen_lock_rotation
                      : Icons.screen_rotation,
                  color: Colors.white,
                  tooltip: 'player_rotate_screen'.tr,
                  onTap: ctrl.toggleOrientation,
                ),
              ],
            ),
          ),
        ),
      );
    });
  }

  Widget _actionButton({
    required IconData icon,
    required Color color,
    required String tooltip,
    required dynamic onTap,
  }) {
    return SizedBox(
      width: 52,
      height: 52,
      child: IconButton(
        iconSize: 32,
        tooltip: tooltip,
        padding: EdgeInsets.zero,
        icon: Icon(icon, color: color),
        onPressed: () {
          final result = onTap();
          if (result is Future) {
            result.catchError((_) {});
          }
        },
      ),
    );
  }
}
