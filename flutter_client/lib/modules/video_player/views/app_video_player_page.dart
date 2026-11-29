import 'package:flutter/material.dart';
import 'package:flutter/gestures.dart';
import 'package:flutter/services.dart';
import 'package:get/get.dart';
import '../controllers/video_player_controller.dart';
import '../playback/playback_video_surface.dart';
import 'components/web_subtitle_overlay.dart';
import 'app_components/app_video_gesture_layer.dart';
import 'app_components/app_video_player_top_bar.dart';
import 'app_components/app_video_player_bottom_bar.dart';
import 'app_components/app_video_center_controls.dart';
import 'app_components/app_video_scrub_overlay.dart';
import 'app_components/app_video_side_actions.dart';
import '../../../utils/device_utils.dart';

class AppVideoPlayerPage extends StatefulWidget {
  final List<Map<String, dynamic>>? playlist;
  final int initialIndex;
  final Future<List<Map<String, dynamic>>> Function()? loadMore;

  const AppVideoPlayerPage({
    super.key,
    this.playlist,
    this.initialIndex = 0,
    this.loadMore,
  });

  @override
  State<AppVideoPlayerPage> createState() => _AppVideoPlayerPageState();
}

class _AppVideoPlayerPageState extends State<AppVideoPlayerPage> {
  late final PlayerController controller;
  bool _isControllerCreated = false;
  bool _handlingBack = false;

  /// 桌面/网页端上一条/下一条的防抖时间戳（毫秒），滚轮连发时不至于一次跳过好几条
  int _lastSwitchMs = 0;

  /// 桌面端没有手势层，用方向键/滚轮模拟移动端的上下滑切片
  void _tryVerticalSwitch(bool toNext) {
    final now = DateTime.now().millisecondsSinceEpoch;
    if (now - _lastSwitchMs < 450) return;
    _lastSwitchMs = now;
    controller.handleVerticalSwipe(toNext: toNext);
  }

  @override
  void initState() {
    super.initState();
    _initController();
  }

  void _initController() {
    if (Get.isRegistered<PlayerController>()) {
      Get.delete<PlayerController>(force: true);
    }
    controller = PlayerController();
    Get.put(controller);
    _isControllerCreated = true;

    final args = Get.arguments as Map<String, dynamic>?;
    final playlist =
        widget.playlist ?? args?['playlist'] as List<Map<String, dynamic>>?;
    final initialIndex = widget.playlist != null
        ? widget.initialIndex
        : (args?['initialIndex'] as int?) ?? 0;
    if (args != null) {
      final raw = args['ignoreFindSub'];
      final parsed = raw == null ? null : int.tryParse(raw.toString());
      controller.ignoreFindSub = (parsed == 0) ? 0 : 1;
    } else {
      controller.ignoreFindSub = 1;
    }

    int? maxRetryFromArgs;
    if (args != null) {
      final raw = args['maxRetryCount'] ?? args['maxReloadRetries'];
      if (raw != null) {
        final parsed = int.tryParse(raw.toString());
        if (parsed != null && parsed >= 0) {
          maxRetryFromArgs = parsed;
        }
      }
    }

    final loadMoreFromArgs = args?['loadMore'];
    final loadMore = widget.loadMore ??
        (loadMoreFromArgs is Future<List<Map<String, dynamic>>> Function()
            ? loadMoreFromArgs
            : null);

    if (playlist != null && playlist.isNotEmpty) {
      controller.openPlaylist(
        items: playlist,
        initialIndex: initialIndex,
        maxRetryCount: maxRetryFromArgs,
        loadMore: loadMore,
      );
    }
  }

  @override
  void dispose() {
    if (_isControllerCreated && Get.isRegistered<PlayerController>()) {
      controller.setCtrlSpeedBoost(false);
      Get.delete<PlayerController>(force: true);
    }
    super.dispose();
  }

  Future<bool> _onWillPop() async {
    if (!DeviceUtils.isMobile) return true;
    if (_handlingBack) return false;
    if (!controller.isLandscape.value) return true;
    _handlingBack = true;
    await controller.prepareExitIfLandscape();
    _handlingBack = false;
    Get.back();
    return false;
  }

  Widget _buildVideoSurface(PlayerController ctrl) {
    return Obx(() {
      final engine = ctrl.playbackEngine.value;
      if (engine == null || !ctrl.shouldMountVideoSurface) {
        return const Center(child: CircularProgressIndicator());
      }
      final videoSurface = PlaybackVideoSurface(
        engine: engine,
        onNativeViewCreated: ctrl.onMedia3SurfaceReady,
        // 点击由手势层统一处理，避免双触发
        onSurfaceTap: null,
        // 画面适配模式（正常/拉伸/平铺），底栏右下角按钮循环切换
        videoFitMode: ctrl.videoFitMode,
      );
      // 注意：画面不得包任何会反复重建的包装（旧版双指缩放的 Obx+Transform
      // 曾因闭包自捕获引发 widget 树自环 → 灰屏卡死；平台视图缩放本身也会
      // 破坏合成黑屏），双指缩放功能已整体移除，画面直接参与 Stack 布局。
      return Stack(
        fit: StackFit.expand,
        children: [
          videoSurface,
          if (!ctrl.isInitialized.value)
            const Center(child: CircularProgressIndicator()),
        ],
      );
    });
  }

  Widget _buildPlayerStack(BuildContext context) {
    final isMobile = DeviceUtils.isMobile;
    return Stack(
      alignment: Alignment.center,
      children: [
        Positioned.fill(child: _buildVideoSurface(controller)),
        Positioned.fill(
          child: Obx(
            () => WebSubtitleOverlay(
              text: controller.webActiveSubtitleText.value,
              bottomPadding: controller.transcodeSubtitleBottomPadding(context),
            ),
          ),
        ),
        // 手势层须位于原生画面之上、控制条之下；桌面/网页端同样挂载，
        // 以便用鼠标左右拖动快进快退、上下拖动切换视频
        Positioned.fill(child: AppVideoGestureLayer(desktop: !isMobile)),
        const AppVideoPlayerTopBar(),
        const AppVideoCenterControls(),
        const AppVideoPlayerBottomBar(),
        const Positioned.fill(child: AppVideoScrubOverlay()),
        const AppVideoSideActions(),
        // 单点播放/暂停状态指示（600ms 淡出）
        Obx(() {
          final playing = controller.playStateIndicator.value ?? false;
          final visible =
              controller.playStateIndicatorVisible.value &&
              controller.playStateIndicator.value != null;
          return IgnorePointer(
            child: AnimatedOpacity(
              opacity: visible ? 1.0 : 0.0,
              duration: const Duration(milliseconds: 200),
              child: Center(
                child: Container(
                  decoration: BoxDecoration(
                    color: Colors.black45,
                    shape: BoxShape.circle,
                    border: Border.all(color: Colors.white70, width: 2),
                  ),
                  padding: const EdgeInsets.all(12),
                  child: Icon(
                    playing ? Icons.play_arrow : Icons.pause,
                    color: Colors.white,
                    size: 44,
                  ),
                ),
              ),
            ),
          );
        }),
        Obx(() {
          if (!controller.isCtrlSpeedBoost.value) {
            return const SizedBox.shrink();
          }
          return Positioned(
            top: MediaQuery.of(context).padding.top + 12,
            left: 0,
            right: 0,
            child: Center(
              child: Material(
                color: Colors.black54,
                borderRadius: BorderRadius.circular(8),
                child: Padding(
                  padding: const EdgeInsets.symmetric(
                    horizontal: 16,
                    vertical: 10,
                  ),
                  child: Text(
                    'player_speed_boost_tip'.tr,
                    style: const TextStyle(color: Colors.white, fontSize: 14),
                  ),
                ),
              ),
            ),
          );
        }),
      ],
    );
  }

  @override
  Widget build(BuildContext context) {
    // 记录当前播放视口尺寸：拉伸/平铺的方向匹配与 Media3 模式下发都要用它
    controller.lastFitViewport = MediaQuery.sizeOf(context);
    return WillPopScope(
      onWillPop: _onWillPop,
      child: Scaffold(
        backgroundColor: Colors.black,
        body: DeviceUtils.isMobile
            ? Stack(fit: StackFit.expand, children: [_buildPlayerStack(context)])
            : KeyboardListener(
                focusNode: FocusNode(),
                autofocus: true,
                onKeyEvent: (event) {
                  if (event is KeyDownEvent) {
                    if (event.logicalKey == LogicalKeyboardKey.arrowLeft) {
                      controller.rewind(seconds: 10);
                    } else if (event.logicalKey ==
                        LogicalKeyboardKey.arrowRight) {
                      controller.fastForward(seconds: 30);
                    } else if (event.logicalKey ==
                        LogicalKeyboardKey.arrowDown) {
                      // 与移动端上滑一致：下一条
                      _tryVerticalSwitch(true);
                    } else if (event.logicalKey ==
                        LogicalKeyboardKey.arrowUp) {
                      // 与移动端下滑一致：上一条
                      _tryVerticalSwitch(false);
                    } else if (event.logicalKey == LogicalKeyboardKey.space) {
                      controller.togglePlay();
                    } else if (event.logicalKey ==
                            LogicalKeyboardKey.controlLeft ||
                        event.logicalKey == LogicalKeyboardKey.controlRight) {
                      controller.setCtrlSpeedBoost(true);
                    }
                  } else if (event is KeyUpEvent) {
                    if (event.logicalKey == LogicalKeyboardKey.controlLeft ||
                        event.logicalKey == LogicalKeyboardKey.controlRight) {
                      controller.setCtrlSpeedBoost(false);
                    }
                  }
                },
                child: Listener(
                  onPointerSignal: (event) {
                    if (event is PointerScrollEvent) {
                      final dy = event.scrollDelta.dy;
                      if (dy.abs() < 1) return;
                      // 滚轮下滚=下一条，上滚=上一条，与方向键同语义
                      _tryVerticalSwitch(dy > 0);
                    }
                  },
                  child: GestureDetector(
                    onTap: controller.handlePlayerTap,
                    child: _buildPlayerStack(context),
                  ),
                ),
              ),
      ),
    );
  }
}
