import 'dart:async';

import 'package:flutter/material.dart';
import 'package:get/get.dart';
import '../../settings/video_double_tap_setting.dart';

/// 全局「双击行为」切换：双击喜爱 / 双击不喜爱。
///
/// 影视库首页与多标签短视频 App 共用同一组件，读写同一个全局设置，
/// 任一位置修改后另一处（以及播放器双击行为）立即同步。
class VideoDoubleTapModeSwitch extends StatefulWidget {
  /// 是否显示标题与说明（列表/卡片中默认显示）
  final bool showTitle;

  /// 紧凑模式：用于卡片内嵌行，不占太多纵向空间
  final bool compact;

  const VideoDoubleTapModeSwitch({
    super.key,
    this.showTitle = true,
    this.compact = false,
  });

  @override
  State<VideoDoubleTapModeSwitch> createState() =>
      _VideoDoubleTapModeSwitchState();
}

class _VideoDoubleTapModeSwitchState extends State<VideoDoubleTapModeSwitch> {
  final VideoDoubleTapSetting _setting = VideoDoubleTapSetting.instance;

  @override
  void initState() {
    super.initState();
    unawaited(_setting.ensureLoaded());
  }

  Widget _option({
    required ThemeData theme,
    required VideoDoubleTapAction value,
    required IconData icon,
    required String labelKey,
    required bool selected,
  }) {
    final primary = theme.colorScheme.primary;
    return Expanded(
      child: InkWell(
        borderRadius: BorderRadius.circular(12),
        onTap: () => unawaited(_setting.setAction(value)),
        child: AnimatedContainer(
          duration: const Duration(milliseconds: 160),
          curve: Curves.easeOut,
          height: widget.compact ? 34 : 38,
          padding: const EdgeInsets.symmetric(horizontal: 10),
          decoration: BoxDecoration(
            color: selected
                ? primary.withValues(alpha: 0.16)
                : theme.colorScheme.onSurface.withValues(alpha: 0.06),
            borderRadius: BorderRadius.circular(12),
            border: Border.all(
              color: selected
                  ? primary.withValues(alpha: 0.65)
                  : theme.colorScheme.onSurface.withValues(alpha: 0.10),
              width: selected ? 1.4 : 1,
            ),
          ),
          child: Row(
            mainAxisAlignment: MainAxisAlignment.center,
            children: [
              Icon(
                icon,
                size: widget.compact ? 16 : 18,
                color: selected
                    ? primary
                    : theme.colorScheme.onSurface.withValues(alpha: 0.65),
              ),
              const SizedBox(width: 6),
              Flexible(
                child: Text(
                  labelKey.tr,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: theme.textTheme.labelMedium?.copyWith(
                    color: selected
                        ? primary
                        : theme.colorScheme.onSurface.withValues(alpha: 0.78),
                    fontWeight: selected ? FontWeight.w700 : FontWeight.w500,
                  ),
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Obx(() {
      final current = _setting.action.value;
      return Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        mainAxisSize: MainAxisSize.min,
        children: [
          if (widget.showTitle)
            Row(
              children: [
                Icon(
                  Icons.touch_app_outlined,
                  size: 18,
                  color: theme.colorScheme.primary,
                ),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    'video_double_tap_mode'.tr,
                    style: theme.textTheme.titleSmall?.copyWith(
                      fontWeight: FontWeight.w700,
                    ),
                  ),
                ),
              ],
            ),
          if (widget.showTitle) const SizedBox(height: 4),
          if (widget.showTitle && !widget.compact)
            Padding(
              padding: const EdgeInsets.only(bottom: 8),
              child: Text(
                'video_double_tap_mode_desc'.tr,
                style: theme.textTheme.bodySmall?.copyWith(
                  color: theme.colorScheme.onSurface.withValues(alpha: 0.62),
                ),
              ),
            ),
          Row(
            children: [
              _option(
                theme: theme,
                value: VideoDoubleTapAction.favorite,
                icon: Icons.favorite_rounded,
                labelKey: 'video_double_tap_favorite',
                selected: current == VideoDoubleTapAction.favorite,
              ),
              const SizedBox(width: 8),
              _option(
                theme: theme,
                value: VideoDoubleTapAction.dislike,
                icon: Icons.thumb_down_alt_rounded,
                labelKey: 'video_double_tap_dislike',
                selected: current == VideoDoubleTapAction.dislike,
              ),
            ],
          ),
        ],
      );
    });
  }
}
