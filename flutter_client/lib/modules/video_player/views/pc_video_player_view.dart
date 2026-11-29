import 'package:flutter/material.dart';
import 'package:flutter/gestures.dart';
import 'package:flutter/services.dart';
import 'package:get/get.dart';
import '../controllers/video_player_controller.dart';
import '../playback/playback_video_surface.dart';
import 'components/web_subtitle_overlay.dart';
import 'app_components/app_video_gesture_layer.dart';
import 'app_components/app_video_scrub_overlay.dart';
import 'app_components/app_video_side_actions.dart';
import 'pc_components/pc_video_player_top_bar.dart';
import 'pc_components/pc_video_player_bottom_bar.dart';

class PcVideoPlayerView extends StatefulWidget {
  final List<Map<String, dynamic>>? playlist;
  final int initialIndex;

  /// 随机刷在列表末尾续拉下一批；与移动端共用同一个回调
  final Future<List<Map<String, dynamic>>> Function()? loadMore;

  const PcVideoPlayerView({
    super.key,
    this.playlist,
    this.initialIndex = 0,
    this.loadMore,
  });

  @override
  State<PcVideoPlayerView> createState() => _PcVideoPlayerViewState();
}

class _PcVideoPlayerViewState extends State<PcVideoPlayerView> {
  late final PlayerController controller;
  bool _isControllerCreated = false;

  /// 滚轮/方向键切片防抖，避免一次滚动跳过好几条
  int _lastSwitchMs = 0;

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
    // 桌面端默认「横屏」= 画面铺满播放器区域；点按钮才切到 9:16 竖框
    controller.isLandscape.value = true;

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
      Get.delete<PlayerController>(force: true);
    }
    super.dispose();
  }

  void _closePlayer() {
    Get.back();
  }

  @override
  Widget build(BuildContext context) {
    // 记录当前播放视口尺寸：拉伸/平铺方向匹配与模式下发都要用它
    controller.lastFitViewport = MediaQuery.sizeOf(context);
    return KeyboardListener(
      focusNode: FocusNode(),
      autofocus: true,
      onKeyEvent: (event) {
        if (event is KeyDownEvent) {
          if (event.logicalKey == LogicalKeyboardKey.arrowLeft) {
            controller.rewind(seconds: 10);
          } else if (event.logicalKey == LogicalKeyboardKey.arrowRight) {
            controller.fastForward(seconds: 30);
          } else if (event.logicalKey == LogicalKeyboardKey.arrowDown) {
            // 与移动端上滑一致：下一条（随机刷会自动续拉）
            _tryVerticalSwitch(true);
          } else if (event.logicalKey == LogicalKeyboardKey.arrowUp) {
            // 与移动端下滑一致：上一条
            _tryVerticalSwitch(false);
          } else if (event.logicalKey == LogicalKeyboardKey.space) {
            controller.togglePlay();
          } else if (event.logicalKey == LogicalKeyboardKey.escape) {
            // 全屏时先退出全屏，再按一次才关闭播放器
            if (controller.isFullscreen.value) {
              controller.exitFullscreen();
            } else {
              _closePlayer();
            }
          } else if (event.logicalKey == LogicalKeyboardKey.controlLeft ||
              event.logicalKey == LogicalKeyboardKey.controlRight) {
            controller.setCtrlSpeedBoost(true);
          } else if (event.logicalKey == LogicalKeyboardKey.minus ||
              event.logicalKey == LogicalKeyboardKey.numpadSubtract) {
            controller.decreaseVolume();
          } else if (event.logicalKey == LogicalKeyboardKey.equal ||
              event.logicalKey == LogicalKeyboardKey.add ||
              event.logicalKey == LogicalKeyboardKey.numpadAdd) {
            controller.increaseVolume();
          }
        } else if (event is KeyUpEvent) {
          if (event.logicalKey == LogicalKeyboardKey.controlLeft ||
              event.logicalKey == LogicalKeyboardKey.controlRight) {
            controller.setCtrlSpeedBoost(false);
          }
        }
      },
      child: Scaffold(
        backgroundColor: Colors.black,
        body: MouseRegion(
          onHover: (_) => controller.onMouseHover(),
          child: Listener(
            // 滚轮下滚=下一条，上滚=上一条
            onPointerSignal: (event) {
              if (event is PointerScrollEvent) {
                final dy = event.scrollDelta.dy;
                if (dy.abs() < 1) return;
                _tryVerticalSwitch(dy > 0);
              }
            },
            child: Stack(
            children: [
              Positioned.fill(
                child: Obx(() {
                  final engine = controller.playbackEngine.value;
                  if (engine == null || !controller.shouldMountVideoSurface) {
                    return const Center(child: CircularProgressIndicator());
                  }
                  return Builder(
                    builder: (_) {
                      final surface = Stack(
                        fit: StackFit.expand,
                        children: [
                          PlaybackVideoSurface(
                            engine: engine,
                            onNativeViewCreated: controller.onMedia3SurfaceReady,
                            onSurfaceTap: controller.handlePlayerTap,
                            // 画面适配模式（正常/拉伸/平铺），底栏按钮循环切换
                            videoFitMode: controller.videoFitMode,
                          ),
                          if (!controller.isInitialized.value)
                            const Center(child: CircularProgressIndicator()),
                        ],
                      );
                      // 横屏（默认）=铺满；竖屏=收进 9:16 居中竖框，方向真的变了
                      if (controller.isLandscape.value) return surface;
                      return ColoredBox(
                        color: Colors.black,
                        child: Center(
                          child: AspectRatio(
                            aspectRatio: 9 / 16,
                            child: surface,
                          ),
                        ),
                      );
                    },
                  );
                }),
              ),
              Positioned.fill(
                child: Obx(
                  () => WebSubtitleOverlay(
                    text: controller.webActiveSubtitleText.value,
                  ),
                ),
              ),
              // 手势层：鼠标左右拖动快进快退、上下拖动切换视频
              Positioned.fill(child: AppVideoGestureLayer(desktop: true)),
              const PcVideoPlayerTopBar(),
              const PcVideoPlayerBottomBar(),
              const Positioned.fill(child: AppVideoScrubOverlay()),
              const Positioned.fill(child: AppVideoSideActions()),
              Obx(() {
                if (!controller.isCtrlSpeedBoost.value) {
                  return const SizedBox.shrink();
                }
                return Positioned(
                  top: 42,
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
                          style: const TextStyle(
                            color: Colors.white,
                            fontSize: 14,
                          ),
                        ),
                      ),
                    ),
                  ),
                );
              }),
            ],
            ),
          ),
        ),
      ),
    );
  }
}
