import 'dart:async';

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
import 'app_components/app_video_feed_tab_bar.dart';
import '../../../utils/device_utils.dart';
import '../../../utils/toast_util.dart';

class AppVideoPlayerPage extends StatefulWidget {
  final List<Map<String, dynamic>>? playlist;
  final int initialIndex;
  final Future<List<Map<String, dynamic>>> Function()? loadMore;

  /// 多标签短视频模式：暂停时顶部显示的播放源标签
  final List<FeedTabItem>? feedTabs;
  final RxString? activeFeedTabId;

  /// 点击标签：返回该标签的新播放列表（null 表示该标签下没有可播视频）。
  /// 页面会用与上下滑一致的滑出/滑入动画完成切源。
  final Future<List<Map<String, dynamic>>?> Function(String tagId)?
  onFeedTabTap;

  /// 横竖切换：重新拉取匹配方向分辨率的视频并从第一条重播（仅随机刷传入）
  final Future<List<Map<String, dynamic>>?> Function(bool landscape)?
  onFeedOrientationChanged;

  /// 切条/追加列表后的回调（当前索引 + 播放列表）
  final void Function(int index, List<Map<String, dynamic>> playlist)?
  onFeedIndexChanged;

  const AppVideoPlayerPage({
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
  State<AppVideoPlayerPage> createState() => _AppVideoPlayerPageState();
}

class _AppVideoPlayerPageState extends State<AppVideoPlayerPage>
    with SingleTickerProviderStateMixin {
  late final PlayerController controller;
  bool _isControllerCreated = false;
  bool _handlingBack = false;

  /// 上下滑跟手位移（逻辑像素），只驱动 Transform，不重建播放器内核。
  final ValueNotifier<double> _verticalDragOffset = ValueNotifier<double>(0);

  /// 松手后的滑出/滑入动画；切源发生在两段动画之间。
  late final AnimationController _switchSlideController = AnimationController(
    vsync: this,
    duration: const Duration(milliseconds: 240),
  );

  bool _switchAnimating = false;

  /// 本次上下划已经触发过预取的目标索引，避免拖动过程中重复触发。
  int? _dragPrefetchTarget;

  /// 桌面/网页端上一条/下一条的防抖时间戳（毫秒），滚轮连发时不至于一次跳过好几条
  int _lastSwitchMs = 0;

  /// 多标签短视频模式的可选标签栏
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

  /// 桌面端没有手势层，用方向键/滚轮模拟移动端的上下滑切片
  void _tryVerticalSwitch(bool toNext) {
    final now = DateTime.now().millisecondsSinceEpoch;
    if (_switchAnimating ||
        _orientationRefreshing ||
        now - _lastSwitchMs < 450) {
      return;
    }
    _lastSwitchMs = now;
    unawaited(_animateVerticalSwitch(toNext: toNext));
  }

  @override
  void initState() {
    super.initState();
    _initController();
    // 只有随机刷才传 onFeedOrientationChanged；普通影视播放不监听方向变化。
    if (_onFeedOrientationChanged != null && _resolvedLoadMore != null) {
      _orientationWorker = ever<bool>(
        controller.isLandscape,
        _handleOrientationChanged,
      );
    }
  }

  /// 横竖切换按钮：画面照常旋转，同时重新拉一批匹配分辨率的视频并从第一条重播。
  void _handleOrientationChanged(bool landscape) {
    if (_disposing ||
        _handlingBack ||
        _switchAnimating ||
        _orientationRefreshing) {
      return;
    }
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
        await _replacePlaylistWithAnimation(items);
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

    // 多标签短视频：标签栏数据可从构造参数或路由参数传入
    _feedTabs = widget.feedTabs;
    if (_feedTabs == null && args?['feedTabs'] is List) {
      final raw = args!['feedTabs'] as List;
      _feedTabs = raw.whereType<FeedTabItem>().toList(growable: false);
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
    _switchSlideController.dispose();
    _verticalDragOffset.dispose();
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

  /// 暂停时展示的多标签短视频标签栏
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
        top: MediaQuery.of(context).padding.top + kToolbarHeight + 2,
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
              onTap: (id) {
                if (_switchAnimating) return;
                unawaited(_switchFeedTab(id));
              },
            ),
          ),
        ),
      );
    });
  }

  Widget _buildPlayerStack(BuildContext context) {
    final isMobile = DeviceUtils.isMobile;
    final playerStack = Stack(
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
        Positioned.fill(
          child: AppVideoGestureLayer(
            desktop: !isMobile,
            enabled: !_switchAnimating,
            onVerticalDragUpdate: _onVerticalDragUpdate,
            onVerticalDragCancel: _onVerticalDragCancel,
            onVerticalCommit: (toNext) =>
                _animateVerticalSwitch(toNext: toNext),
          ),
        ),
        const AppVideoPlayerTopBar(),
        // 多标签短视频：暂停时顶部显示标签，点击切换播放源
        _buildFeedTabBar(context),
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
    // 跟手位移只做 Transform，不重建原生播放视图（重建会导致黑屏/卡顿）。
    return ValueListenableBuilder<double>(
      valueListenable: _verticalDragOffset,
      builder: (context, dy, child) {
        // 始终返回同一层 Transform：若在 dy==0 时直接返回 child，widget 树结构
        // 变化会让整个播放栈（含原生播放画面/手势层）被卸载重挂，造成跟手第一下
        // 手势中断、切换后黑屏。
        return Transform.translate(offset: Offset(0, dy), child: child);
      },
      child: playerStack,
    );
  }

  /// 拖拽越界时加阻尼，手感接近抖音的「拉不动」反馈。
  double _rubberBand(double dy) {
    if (!mounted) return dy;
    final height = MediaQuery.sizeOf(context).height;
    final softLimit = height * 0.35;
    final abs = dy.abs();
    if (abs <= softLimit) return dy;
    final damped = softLimit + (abs - softLimit) * 0.35;
    final capped = (damped.clamp(0.0, height * 0.8) as num).toDouble();
    return dy.isNegative ? -capped : capped;
  }

  void _onVerticalDragUpdate(double dy) {
    if (_switchAnimating || _orientationRefreshing) return;
    // 手指刚拖动就开始预热目标条目（流信息 + 前缀字节），
    // 而不是松手滑完才开始加载，切过去时无需等黑屏加载。
    final target = controller.currentIndex.value + (dy < 0 ? 1 : -1);
    if (_dragPrefetchTarget != target) {
      _dragPrefetchTarget = target;
      unawaited(controller.prefetchFeedDirection(toNext: dy < 0));
    }
    _verticalDragOffset.value = _rubberBand(dy);
  }

  void _onVerticalDragCancel() {
    _dragPrefetchTarget = null;
    if (_switchAnimating || _verticalDragOffset.value == 0) return;
    unawaited(_animateOffsetTo(0, curve: Curves.easeOut));
  }

  /// 把画面从当前位置平滑移到 [target]；动画期间不触碰播放器内核。
  Future<void> _animateOffsetTo(double target, {required Curve curve}) async {
    final from = _verticalDragOffset.value;
    if ((from - target).abs() < 1) {
      _verticalDragOffset.value = target;
      return;
    }
    final animation = Tween<double>(
      begin: from,
      end: target,
    ).animate(CurvedAnimation(parent: _switchSlideController, curve: curve));
    void update() => _verticalDragOffset.value = animation.value;
    _switchSlideController.addListener(update);
    try {
      await _switchSlideController.forward(from: 0);
    } catch (_) {
      // 动画被 dispose 打断时保持最后的位移即可，不阻塞切源流程。
    } finally {
      _switchSlideController.removeListener(update);
      if (mounted) _verticalDragOffset.value = target;
    }
  }

  /// 切换播放源标签：先向业务侧取新列表，再用与上下滑一致的动画切源。
  Future<void> _switchFeedTab(String tagId) async {
    final onTap = _onFeedTabTap;
    if (onTap == null || _switchAnimating || !mounted) return;
    final items = await onTap(tagId);
    if (items == null || items.isEmpty) {
      if (mounted) ToastUtil.show('video_feed_empty'.tr);
      return;
    }
    await _replacePlaylistWithAnimation(items);
  }

  /// 滑出旧画面 → 换成新列表 → 新画面从反方向滑入；
  /// 新列表始终从第 0 条开始，用于换标签和横竖切换重播。
  Future<void> _replacePlaylistWithAnimation(
    List<Map<String, dynamic>> items,
  ) async {
    if (!mounted || items.isEmpty) return;
    _switchAnimating = true;
    setState(() {});
    final height = MediaQuery.sizeOf(context).height;
    final loadMore = _resolvedLoadMore;
    try {
      // 旧画面滑出（向上）
      await _animateOffsetTo(-height, curve: Curves.easeOut);
      if (!mounted) return;
      // 替换播放列表；loadMore 仍指向当前业务侧的随机刷会话
      await controller.openPlaylist(
        items: items,
        initialIndex: 0,
        loadMore: loadMore,
      );
      if (!mounted) return;
      // 新画面从下方滑入
      _verticalDragOffset.value = height;
      await _animateOffsetTo(0, curve: Curves.easeOut);
    } finally {
      if (mounted) {
        _verticalDragOffset.value = 0;
        _switchAnimating = false;
        setState(() {});
      }
    }
  }

  /// 抖音式切条：旧画面滑出 → 切源 → 新画面从反方向滑入。
  /// 真正的播放器切换发生在画面离开视口的瞬间，用户看不到硬切。
  Future<void> _animateVerticalSwitch({required bool toNext}) async {
    if (_switchAnimating || _orientationRefreshing || !mounted) return;
    _switchAnimating = true;
    setState(() {});
    final height = MediaQuery.sizeOf(context).height;
    final direction = toNext ? -1.0 : 1.0;
    try {
      _dragPrefetchTarget = null;
      // Media3 可热换源时，松手即开始切源（与滑出动画并行），
      // 滑出结束时新流已基本就绪，滑入不再黑屏等待。
      Future<void>? earlySwitch;
      if (controller.canHotSwapFeedSwitch) {
        earlySwitch = controller.handleVerticalSwipe(toNext: toNext);
      }
      await _animateOffsetTo(direction * height, curve: Curves.easeOut);
      if (!mounted) return;
      await (earlySwitch ?? controller.handleVerticalSwipe(toNext: toNext));
      if (!mounted) return;
      // 无动画地把画面放到反方向屏外，再滑回中间，形成连续滚动感。
      _verticalDragOffset.value = -direction * height;
      await _animateOffsetTo(0, curve: Curves.easeOut);
    } finally {
      _dragPrefetchTarget = null;
      if (mounted) {
        _verticalDragOffset.value = 0;
        _switchAnimating = false;
        setState(() {});
      }
    }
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
            ? Stack(
                fit: StackFit.expand,
                children: [_buildPlayerStack(context)],
              )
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
                    } else if (event.logicalKey == LogicalKeyboardKey.arrowUp) {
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
