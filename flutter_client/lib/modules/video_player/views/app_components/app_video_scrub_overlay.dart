import 'dart:ui' show FontFeature;

import 'package:flutter/material.dart';
import 'package:get/get.dart';
import '../../controllers/video_player_controller.dart';

/// 横向拖动调进度时的中央预览浮层（跟随控制器状态，不再依赖页面 State）
class AppVideoScrubOverlay extends StatelessWidget {
  const AppVideoScrubOverlay({super.key});

  @override
  Widget build(BuildContext context) {
    return Obx(() {
      final ctrl = Get.find<PlayerController>();
      final preview = ctrl.scrubPreview.value;
      if (preview == null) return const SizedBox.shrink();

      final total = ctrl.effectiveDuration;
      final totalMs = total.inMilliseconds;
      final progress = totalMs > 0
          ? (preview.inMilliseconds / totalMs).clamp(0.0, 1.0)
          : 0.0;
      final forward = preview >= ctrl.scrubOrigin;

      return IgnorePointer(
        child: Center(
          child: Container(
            constraints: const BoxConstraints(maxWidth: 320),
            margin: const EdgeInsets.symmetric(horizontal: 24),
            padding: const EdgeInsets.symmetric(horizontal: 22, vertical: 18),
            decoration: BoxDecoration(
              color: const Color(0xCC0D0D0D),
              borderRadius: BorderRadius.circular(16),
              border: Border.all(color: Colors.white.withValues(alpha: 0.12)),
              boxShadow: [
                BoxShadow(
                  color: Colors.black.withValues(alpha: 0.45),
                  blurRadius: 28,
                  offset: const Offset(0, 12),
                ),
              ],
            ),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                Row(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Icon(
                      forward
                          ? Icons.fast_forward_rounded
                          : Icons.fast_rewind_rounded,
                      color: Colors.white.withValues(alpha: 0.85),
                      size: 26,
                    ),
                    const SizedBox(width: 14),
                    Flexible(
                      child: Text(
                        '${_formatDuration(preview)} / ${_formatDuration(total)}',
                        maxLines: 1,
                        overflow: TextOverflow.fade,
                        softWrap: false,
                        style: const TextStyle(
                          color: Colors.white,
                          fontSize: 17,
                          fontWeight: FontWeight.w600,
                          height: 1.2,
                          fontFeatures: [FontFeature.tabularFigures()],
                        ),
                      ),
                    ),
                  ],
                ),
                const SizedBox(height: 14),
                ClipRRect(
                  borderRadius: BorderRadius.circular(3),
                  child: SizedBox(
                    height: 4,
                    width: double.infinity,
                    child: Stack(
                      fit: StackFit.expand,
                      children: [
                        ColoredBox(color: Colors.white.withValues(alpha: 0.18)),
                        FractionallySizedBox(
                          widthFactor: progress,
                          heightFactor: 1,
                          alignment: Alignment.centerLeft,
                          child: const ColoredBox(color: Color(0xFF448AFF)),
                        ),
                      ],
                    ),
                  ),
                ),
              ],
            ),
          ),
        ),
      );
    });
  }

  String _formatDuration(Duration d) {
    String twoDigits(int n) => n.toString().padLeft(2, '0');
    final twoDigitMinutes = twoDigits(d.inMinutes.remainder(60));
    final twoDigitSeconds = twoDigits(d.inSeconds.remainder(60));
    return '${twoDigits(d.inHours)}:$twoDigitMinutes:$twoDigitSeconds';
  }
}
