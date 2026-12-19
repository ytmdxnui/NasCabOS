import 'dart:async';

import 'package:flutter/foundation.dart' show kIsWeb;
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
import 'app_components/app_video_feed_tab_bar.dart';
import '../../../utils/toast_util.dart';

class PcVideoPlayerView extends StatefulWidget {
  final List<Map<String, dynamic>>? playlist;
  final int initialIndex;

  /// 随机刷在列表末尾续拉下一批；与移动端共用同一个回调
  final Future<List<Map<String, dynamic>>> Function()? loadMore;

  /// 多标签短视频模式：暂停时顶部显示的播放源标签
  final List<FeedTabItem>? feedTabs;
  final RxString? activeFeedTabId;
  final Future<List<Map<String, dynamic>>?> Function(String tagId)?
  onFeedTabTap;

  /// 横竖切换：重新拉取匹配方向分辨率的视频并从第一条重播（仅随机刷传入）
  final Future<List<Map<String, dynamic>>?> Function(bool landscape)?
  onFeedOrientationChanged;

  /// 切条/追加列表后的回调（当前索引 + 播放列表）
  final void Function(int index, List<Map<String, dynamic>> playlist)?
  onFeedIndexChanged;

  const PcVideoPlayerView({
    super.key,
    this.playlist,
    this.initialIndex = 0,
    this.loadMore,
    this.feedTabs,
    this.activeFeedTabId,
    this.onFeedTabTap,
    this.onFeedOrientationChanged,
    this.onFeedIndexChanged,
  });

  @override
  State<PcVideoPlayerView> createState() => _PcVideoPlayerViewState();
}

class _PcVideoPlayerViewState extends State<PcVideoPlayerView> {
  late final PlayerController controller;
  bool _isControllerCreated = false;

  /// 滚轮/方向键切片防抖，避免一次滚动跳过好几条
  int _lastSwitchMs = 0;

  List<FeedTabItem>? _feedTabs;
  RxString? _activeFeedTabId;
  Future<List<Map<String, dynamic>>?> Function(String tagId)? _onFeedTabTap;
  Future<List<Map<String, dynamic>>?> Function(bool landscape)?
  _onFeedOrientationChanged;
  void Function(int index, List<Map<String, dynamic>> playlist)?
  _onFeedIndexChanged;
  Future<List<Map<String, dynamic>>> Function()? _resolvedLoadMore;

  /// 方向切换刷新监听；dispose 时先取消，避免关闭播放器时误触发拉流
  Worker? _orientationWorker;
  bool _orientationRefreshing = false;
  bool _disposing = false;

  void _tryVerticalSwitch(bool toNext) {
    final now = DateTime.now().millisecondsSinceEpoch;
    if (_orientationRefreshing || now - _lastSwitchMs < 450) return;
    _lastSwitchMs = now;
    controller.handleVerticalSwipe(toNext: toNext);
  }

  @override
  void initState() {
    super.initState();
    _initController();
    // 只有随机刷才监听方向变化；普通影视播放不重新拉流。
    if (_onFeedOrientationChanged != null && _resolvedLoadMore != null) {
      _orientationWorker = ever<bool>(
        controller.isLandscape,
        _handleOrientationChanged,
      );
    }
  }

  /// 横竖切换按钮：画面方向照常切换，同时重新拉一批匹配分辨率的视频并从头播放。
  void _handleOrientationChanged(bool landscape) {
    if (_disposing || _orientationRefreshing) return;
    final onChange = _onFeedOrientationChanged;
    if (onChange == null || _resolvedLoadMore == null) return;
    _orientationRefreshing = true;
    unawaited(() async {
      try {
        final items = await onChange(landscape);
        if (!mounted) return;
        if (items == null || items.isEmpty) {
          ToastUtil.show('video_feed_empty'.tr);
          return;
        }
        await controller.openPlaylist(
          items: items,
          initialIndex: 0,
          loadMore: _resolvedLoadMore,
        );
      } finally {
        _orientationRefreshing = false;
      }
    }());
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
    final loadMore =
        widget.loadMore ??
        (loadMoreFromArgs is Future<List<Map<String, dynamic>>> Function()
            ? loadMoreFromArgs
            : null);
    _resolvedLoadMore = loadMore;

    _feedTabs = widget.feedTabs;
    if (_feedTabs == null && args?['feedTabs'] is List) {
      _feedTabs = (args!['feedTabs'] as List).whereType<FeedTabItem>().toList(
        growable: false,
      );
    }
    _activeFeedTabId = widget.activeFeedTabId;
    if (_activeFeedTabId == null && args?['activeFeedTabId'] is RxString) {
      _activeFeedTabId = args!['activeFeedTabId'] as RxString;
    }
    _onFeedTabTap = widget.onFeedTabTap;
    if (_onFeedTabTap == null &&
        args?['onFeedTabTap']
            is Future<List<Map<String, dynamic>>?> Function(String)) {
      _onFeedTabTap =
          args!['onFeedTabTap']
              as Future<List<Map<String, dynamic>>?> Function(String);
    }
    _onFeedOrientationChanged = widget.onFeedOrientationChanged;
    if (_onFeedOrientationChanged == null &&
        args?['onFeedOrientationChanged']
            is Future<List<Map<String, dynamic>>?> Function(bool)) {
      _onFeedOrientationChanged =
          args!['onFeedOrientationChanged']
              as Future<List<Map<String, dynamic>>?> Function(bool);
    }
    _onFeedIndexChanged = widget.onFeedIndexChanged;
    if (_onFeedIndexChanged == null &&
        args?['onFeedIndexChanged']
            is void Function(int, List<Map<String, dynamic>>)) {
      _onFeedIndexChanged =
          args!['onFeedIndexChanged']
              as void Function(int, List<Map<String, dynamic>>);
    }
    controller.onFeedIndexChanged = _onFeedIndexChanged;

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
    _disposing = true;
    _orientationWorker?.dispose();
    _orientationWorker = null;
    if (_isControllerCreated && Get.isRegistered<PlayerController>()) {
      Get.delete<PlayerController>(force: true);
    }
    super.dispose();
  }

  void _closePlayer() {
    Get.back();
  }

  /// 切换播放源标签（桌面端沿用直接切源，与上下条一致）
  Future<void> _switchFeedTab(String tagId) async {
    final onTap = _onFeedTabTap;
    if (onTap == null) return;
    final items = await onTap(tagId);
    if (items == null || items.isEmpty) {
      if (mounted) ToastUtil.show('video_feed_empty'.tr);
      return;
    }
    if (!mounted) return;
    await controller.openPlaylist(
      items: items,
      initialIndex: 0,
      loadMore: _resolvedLoadMore,
    );
  }

  Widget _buildFeedTabBar(BuildContext context) {
    final tabs = _feedTabs;
    final activeId = _activeFeedTabId;
    final onTap = _onFeedTabTap;
    if (tabs == null || tabs.isEmpty || activeId == null || onTap == null) {
      return const SizedBox.shrink();
    }
    return Obx(() {
      // 仅暂停时显示在画面上方；播放中完全隐藏、不占用画面也不拦截手势
      final visible = !controller.isPlaying.value;
      return Positioned(
        top: 4,
        left: 0,
        right: 0,
        child: IgnorePointer(
          ignoring: !visible,
          child: AnimatedOpacity(
            opacity: visible ? 1.0 : 0.0,
            duration: const Duration(milliseconds: 200),
            child: AppVideoFeedTabBar(
              tabs: tabs,
              activeTabId: activeId,
              onTap: (id) => unawaited(_switchFeedTab(id)),
            ),
          ),
        ),
      );
    });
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
                              onNativeViewCreated:
                                  controller.onMedia3SurfaceReady,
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
                        // Web：平台视图元素被 Web 端 CSS 强制铺满整屏，再叠加引擎的
                        // 平移矩阵，套 AspectRatio 只会把画面整体推到右侧（全屏时最明显）。
                        // 这里直接铺满，由 <video> 的 object-fit: contain 自动居中。
                        if (kIsWeb) return surface;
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
                _buildFeedTabBar(context),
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
