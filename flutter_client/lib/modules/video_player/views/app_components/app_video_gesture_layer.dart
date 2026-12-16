import 'dart:async';

import 'package:flutter/material.dart';
import 'package:get/get.dart';
import '../../controllers/video_player_controller.dart';

/// 手势层：横拖调进度 / 上下拖切片 /（移动端）单点暂停、长按 2x；
/// 双击按全局「双击行为」设置标记喜爱或不喜爱（全平台、任意视频播放可用）。
///
/// 覆盖在原生播放画面之上、控制条之下，确保 Media3 PlatformView 不会吞掉手势。
/// 桌面与网页端也挂载同一层（[desktop] = true），这样左右拖动快进快退、
/// 上下拖动切换视频与移动端完全一致；区别只在单击语义与双指/长按不适用。
/// 双指缩放已移除：平台视图（Media3/WebView）包 Flutter Transform 会黑屏/卡死。
class AppVideoGestureLayer extends StatefulWidget {
  /// 桌面/网页端模式：单击显隐控制条（沿用桌面习惯）；
  /// 长按加速仅移动端启用，双击标记在所有平台均可用。
  final bool desktop;

  /// 切换动画进行中：暂时屏蔽新手势，避免一次划动连跳多条。
  final bool enabled;

  /// 纵向拖动跟手：回调累计位移（正=下滑，负=上滑）。
  final ValueChanged<double>? onVerticalDragUpdate;

  /// 纵向位移不足：让页面把画面弹回原位。
  final VoidCallback? onVerticalDragCancel;

  /// 纵向切视频：由页面播放滑出/滑入动画，动画到中点才真正切源。
  final Future<void> Function(bool toNext)? onVerticalCommit;

  const AppVideoGestureLayer({
    super.key,
    this.desktop = false,
    this.enabled = true,
    this.onVerticalDragUpdate,
    this.onVerticalDragCancel,
    this.onVerticalCommit,
  });

  @override
  State<AppVideoGestureLayer> createState() => _AppVideoGestureLayerState();
}

class _AppVideoGestureLayerState extends State<AppVideoGestureLayer> {
  static const double _horizontalThreshold = 12.0;
  static const double _verticalThreshold = 18.0;
  static const double _verticalCommitRatio = 0.12;

  PlayerController get controller => Get.find<PlayerController>();

  bool _verticalIntent = false;
  bool _verticalCommitted = false;
  bool _multiPointerBlocked = false;
  bool _seekBlocked = false;

  @override
  Widget build(BuildContext context) {
    final size = MediaQuery.sizeOf(context);
    return IgnorePointer(
      ignoring: !widget.enabled,
      child: GestureDetector(
        behavior: HitTestBehavior.opaque,
        onTap: () {
          if (widget.desktop) {
            // 桌面端单击用于显隐控制条；播放/暂停交给空格、滚轮下方的图标或双击区域外的控件
            controller.handlePlayerTap();
            return;
          }
          if (controller.isLocked.value) {
            controller.handlePlayerTap();
            return;
          }
          controller.togglePlayWithIndicator();
        },
        onDoubleTap: () {
          if (controller.isLocked.value) return;
          if (!controller.canMarkCurrent) return;
          // 按全局设置执行「双击喜爱」或「双击不喜爱」，不限随机刷
          unawaited(controller.handleDoubleTapMark());
        },
        onLongPressStart: widget.desktop
            ? null
            : (details) {
                if (controller.isLocked.value) return;
                controller.setCtrlSpeedBoost(true);
              },
        onLongPressEnd: widget.desktop
            ? null
            : (_) {
                controller.setCtrlSpeedBoost(false);
              },
        onLongPressCancel: widget.desktop
            ? null
            : () {
                controller.setCtrlSpeedBoost(false);
              },
        onScaleStart: (details) {
          _verticalIntent = false;
          _verticalCommitted = false;
          _multiPointerBlocked = false;
          _seekBlocked = false;
          controller.scrubStartGlobalPosition = details.localFocalPoint;
          controller.scrubAccumDxPx = 0;
          controller.scrubAccumDy = 0;
          controller.scrubHorizontalLocked = false;
          controller.scrubVerticalLocked = false;
        },
        onScaleUpdate: (details) {
          if (controller.isLocked.value) return;

          if (details.pointerCount >= 2) {
            // 双指缩放功能已移除（平台视图缩放会黑屏/卡死）：双指手势直接屏蔽，
            // 终止进行中的拖动 seek 并忽略后续事件，直到全部手指抬起。
            if (controller.isScrubbing) controller.endScrub(apply: false);
            _multiPointerBlocked = true;
            return;
          }

          if (_multiPointerBlocked) return;

          final dx = details.focalPointDelta.dx;
          final dy = details.focalPointDelta.dy;
          if (dx == 0 && dy == 0) return;

          controller.scrubAccumDxPx += dx;
          controller.scrubAccumDy += dy;

          if (!_seekBlocked &&
              !controller.scrubHorizontalLocked &&
              !controller.scrubVerticalLocked) {
            if (controller.scrubAccumDxPx.abs() >= _horizontalThreshold &&
                controller.scrubAccumDxPx.abs() >
                    controller.scrubAccumDy.abs()) {
              if (!controller.beginScrub()) {
                // 仅锁定等极端情况会走到这里：静默放弃本次手势，
                // 不再弹「时间未知」打断观看，浮窗也不显示
                controller.scrubHorizontalLocked = false;
                _seekBlocked = true;
                return;
              }
              // 必须在 beginScrub 成功之后再置位，顺序反了会被内部复位（曾导致拖动只出浮层不跳）
              controller.scrubHorizontalLocked = true;
            } else if (controller.scrubAccumDy.abs() >= _verticalThreshold &&
                controller.scrubAccumDy.abs() >
                    controller.scrubAccumDxPx.abs()) {
              // 纵向切片：跟手位移交给页面做滑动画面，松手按位移判定
              _verticalIntent = true;
            }
          }

          if (_verticalIntent && !_verticalCommitted) {
            widget.onVerticalDragUpdate?.call(controller.scrubAccumDy);
          }

          if (controller.scrubHorizontalLocked) {
            controller.updateScrub(
              deltaWidth: controller.scrubAccumDxPx,
              screenWidth: size.width,
            );
          }
        },
        onScaleEnd: (details) {
          final wasBlocked = _multiPointerBlocked;
          final accumDy = controller.scrubAccumDy;
          final hadVerticalIntent = _verticalIntent;
          _multiPointerBlocked = false;

          if (!wasBlocked && controller.scrubHorizontalLocked) {
            controller.endScrub(apply: true);
            _resetGestureAccumulators();
            return;
          }
          if (controller.isScrubbing) {
            controller.endScrub(apply: false);
          }

          if (!wasBlocked && hadVerticalIntent) {
            final threshold = size.height * _verticalCommitRatio;
            if (accumDy.abs() >= threshold) {
              _verticalCommitted = true;
              final toNext = accumDy < 0;
              // handleVerticalSwipe 内部会重置 scrub 状态，这里补回锁定标记防止重复切片
              _resetGestureAccumulators(keepVerticalLock: true);
              final commit = widget.onVerticalCommit;
              if (commit != null) {
                unawaited(commit(toNext));
              } else {
                unawaited(controller.handleVerticalSwipe(toNext: toNext));
              }
              return;
            }
            widget.onVerticalDragCancel?.call();
          }
          _resetGestureAccumulators(keepVerticalLock: _verticalCommitted);
        },
        child: const SizedBox.expand(),
      ),
    );
  }

  /// 清空本次手势的累计位移；纵向切片刚触发时保留锁定标记，避免同一次手势重复切片
  void _resetGestureAccumulators({bool keepVerticalLock = false}) {
    controller.scrubVerticalLocked = keepVerticalLock;
    controller.scrubAccumDxPx = 0;
    controller.scrubAccumDy = 0;
  }

  void _toast(String key) {
    try {
      Get.snackbar('tip'.tr, key.tr, colorText: Colors.white);
    } catch (_) {}
  }
}
