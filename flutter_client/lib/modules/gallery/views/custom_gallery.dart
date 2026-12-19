import 'package:NasCabOS/utils/device_utils.dart';
import 'package:flutter/material.dart';
import 'package:get/get.dart';
import 'package:extended_image/extended_image.dart';
import '../../base/components/custom_extended_image.dart';
import '../../base/components/custom_divider.dart';
import '../../base/components/custom_icon_button.dart';
import '../controllers/custom_gallery_controller.dart';
import 'components/gallery_navigation_arrow.dart';
import 'components/gallery_top_controls.dart';
import 'components/gallery_file_name.dart';
import 'components/gallery_info_panel.dart';
import 'live_photo_inline_player.dart';
import 'panorama_gallery_page.dart';

class CustomGallery extends StatefulWidget {
  const CustomGallery({super.key});

  @override
  State<CustomGallery> createState() => _CustomGalleryState();
}

class _CustomGalleryState extends State<CustomGallery>
    with SingleTickerProviderStateMixin {
  /// 纵向位移超过屏高该比例才切图（与视频上下滑切片的提交阈值一致）。
  static const double _verticalSwitchHeightRatio = 0.12;

  /// 图片放大超过该比例后，纵向拖动视为平移图片，不再切图。
  static const double _zoomedScaleThreshold = 1.01;

  /// 纵向跟手需要超过该位移才判定为切图意图，避免轻触抖动。
  static const double _verticalIntentThreshold = 12.0;

  /// 滑出 / 滑入单段动画时长（与视频上下滑切换一致）。
  static const Duration _switchSlideDuration = Duration(milliseconds: 240);

  /// 上下滑切图需要读取当前图片的缩放状态，缩放后纵向拖动用于平移图片。
  final GlobalKey<ExtendedImageGesturePageViewState> _pageViewKey =
      GlobalKey<ExtendedImageGesturePageViewState>();

  /// 上下滑跟手位移（逻辑像素），只驱动 Transform，不重建图片页。
  final ValueNotifier<double> _verticalOffset = ValueNotifier<double>(0);

  /// 松手后的滑出/滑入动画；切图发生在两段动画之间。
  late final AnimationController _switchSlideController = AnimationController(
    vsync: this,
    duration: _switchSlideDuration,
  );
  bool _switchAnimating = false;

  /// 当前按在屏幕上的指针；用原始指针事件观察纵向位移，
  /// 不参与手势竞技场，避免与 PageView 横滑、图片双指缩放抢手势。
  final Set<int> _activePointers = <int>{};
  int? _verticalPointerId;
  double _verticalDragDy = 0;
  double _verticalDragDx = 0;
  bool _verticalBlocked = false;

  /// 本次拖动已判定为纵向跟手（画面跟随移动）。
  bool _verticalLocked = false;

  /// 本次拖动已判定为横向翻页，不再做纵向切图。
  bool _horizontalLocked = false;

  double _currentPageZoom() {
    final state = _pageViewKey.currentState?.extendedImageGestureState;
    return state?.gestureDetails?.totalScale ?? 1.0;
  }

  void _handlePointerDown(PointerDownEvent event) {
    if (_activePointers.isEmpty) {
      _verticalBlocked = false;
    }
    _activePointers.add(event.pointer);
    if (_activePointers.length > 1) {
      // 多指操作 = 缩放/旋转，本次不切图
      _verticalBlocked = true;
      _verticalPointerId = null;
      return;
    }
    if (_switchAnimating || _currentPageZoom() > _zoomedScaleThreshold) {
      // 动画切换中，或放大状态下的纵向拖动是平移图片
      _verticalBlocked = true;
      _verticalPointerId = null;
      return;
    }
    _verticalPointerId = event.pointer;
    _verticalDragDy = 0;
    _verticalDragDx = 0;
    _verticalLocked = false;
    _horizontalLocked = false;
  }

  void _handlePointerMove(PointerMoveEvent event) {
    if (event.pointer != _verticalPointerId) {
      return;
    }
    _verticalDragDy += event.delta.dy;
    _verticalDragDx += event.delta.dx;
    if (_verticalBlocked || _switchAnimating) {
      return;
    }
    if (!_verticalLocked && !_horizontalLocked) {
      final absDy = _verticalDragDy.abs();
      final absDx = _verticalDragDx.abs();
      if (absDy >= _verticalIntentThreshold && absDy > absDx) {
        _verticalLocked = true;
      } else if (absDx >= _verticalIntentThreshold && absDx >= absDy) {
        // 横向拖动交给 PageView 翻页，不产生纵向位移
        _horizontalLocked = true;
        return;
      } else {
        return;
      }
    }
    if (_verticalLocked) {
      _verticalOffset.value = _rubberBand(_verticalDragDy);
    }
  }

  void _handlePointerUp(PointerUpEvent event) {
    final wasTracked = event.pointer == _verticalPointerId;
    final blocked = _verticalBlocked;
    final locked = _verticalLocked;
    final dy = _verticalDragDy;
    final dx = _verticalDragDx;
    _resetPointerIfAllUp(event.pointer);
    if (!wasTracked || blocked) {
      return;
    }
    if (_currentPageZoom() > _zoomedScaleThreshold) {
      _restoreOffset();
      return;
    }
    if (!locked) {
      // 未形成纵向拖动意图（轻微抖动 / 横向翻页），直接复位
      _restoreOffset();
      return;
    }
    _switchImageByVerticalSwipe(dy, dx);
  }

  void _handlePointerCancel(PointerCancelEvent event) {
    _resetPointerIfAllUp(event.pointer);
    _restoreOffset();
  }

  void _resetPointerIfAllUp(int pointer) {
    _activePointers.remove(pointer);
    if (_activePointers.isNotEmpty) {
      return;
    }
    _verticalPointerId = null;
    _verticalBlocked = false;
    _verticalDragDy = 0;
    _verticalDragDx = 0;
    _verticalLocked = false;
    _horizontalLocked = false;
  }

  /// 拖拽越界时加阻尼，手感接近视频刷的「拉不动」反馈。
  double _rubberBand(double dy) {
    if (!mounted) return dy;
    final height = MediaQuery.sizeOf(context).height;
    final softLimit = height * 0.35;
    final abs = dy.abs();
    if (abs <= softLimit) return dy;
    final damped = softLimit + (abs - softLimit) * 0.35;
    final capped = damped.clamp(0.0, height * 0.8).toDouble();
    return dy.isNegative ? -capped : capped;
  }

  /// 把画面从当前位置平滑移到 [target]；动画期间不触碰图片内容。
  Future<void> _animateOffsetTo(double target, {required Curve curve}) async {
    if (!mounted) return;
    final from = _verticalOffset.value;
    if ((from - target).abs() < 0.5) {
      _verticalOffset.value = target;
      return;
    }
    final animation = Tween<double>(
      begin: from,
      end: target,
    ).animate(CurvedAnimation(parent: _switchSlideController, curve: curve));
    void update() => _verticalOffset.value = animation.value;
    _switchSlideController.addListener(update);
    try {
      await _switchSlideController.forward(from: 0);
    } catch (_) {
      // 动画被 dispose 打断时保持最后的位移即可
    } finally {
      _switchSlideController.removeListener(update);
      if (mounted) _verticalOffset.value = target;
    }
  }

  /// 未提交切图时把画面弹回原位。
  void _restoreOffset() {
    if (_switchAnimating) return;
    if (_verticalOffset.value == 0) return;
    Future<void>.microtask(() async {
      if (!mounted || _switchAnimating) return;
      await _animateOffsetTo(0, curve: Curves.easeOut);
    });
  }

  /// 上下滑切图：跟手滑出 → 在画面离开视口时切图 → 从反方向滑入。
  Future<void> _switchImageByVerticalSwipe(double dy, double dx) async {
    if (_switchAnimating || !mounted) {
      return;
    }
    final height = MediaQuery.sizeOf(context).height;
    final threshold = height * _verticalSwitchHeightRatio;
    var canSwitch = false;
    if (dy.abs() >= threshold && dy.abs() > dx.abs()) {
      if (Get.isRegistered<CustomGalleryController>()) {
        final ctrl = Get.find<CustomGalleryController>();
        final items = ctrl.galleryItems;
        final page = ctrl.pageController.hasClients
            ? ctrl.pageController.page?.round() ?? ctrl.currentIndex.value
            : ctrl.currentIndex.value;
        final target = dy < 0 ? page + 1 : page - 1;
        canSwitch = target >= 0 && target < items.length;
      }
    }
    if (!canSwitch) {
      await _animateOffsetTo(0, curve: Curves.easeOut);
      return;
    }

    _switchAnimating = true;
    // 上滑（dy < 0，下一张）画面向上移出；下滑（上一张）画面向下移出。
    final direction = dy < 0 ? -1.0 : 1.0;
    try {
      await _animateOffsetTo(direction * height, curve: Curves.easeOut);
      if (!mounted) return;
      if (!Get.isRegistered<CustomGalleryController>()) return;
      final ctrl = Get.find<CustomGalleryController>();
      if (direction < 0) {
        ctrl.nextImage();
      } else {
        ctrl.previousImage();
      }
      // 切图瞬间把新画面放到反方向屏外，再滑回中间，形成连续滚动感。
      _verticalOffset.value = -direction * height;
      await _animateOffsetTo(0, curve: Curves.easeOut);
    } finally {
      if (mounted) {
        _verticalOffset.value = 0;
      }
      _switchAnimating = false;
    }
  }

  @override
  void initState() {
    super.initState();
    if (!Get.isRegistered<CustomGalleryController>()) {
      Get.put(CustomGalleryController());
    }
  }

  @override
  void dispose() {
    _switchSlideController.dispose();
    _verticalOffset.dispose();
    Future.microtask(() {
      if (Get.isRegistered<CustomGalleryController>()) {
        Get.delete<CustomGalleryController>(force: true);
      }
    });
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return GetBuilder<CustomGalleryController>(
      builder: (ctrl) {
        return Obx(() {
          final items = ctrl.galleryItems;
          if (items.isEmpty) {
            return Center(child: Text('gallery_no_images'.tr));
          }

          final currentIndex = ctrl.currentIndex.value;
          final currentItem = items[currentIndex];
          final fileName = currentItem['name'] ?? '';
          final liveVideoUrl = ctrl.getLiveVideoUrlForItem(currentItem);
          final isLivePhoto = liveVideoUrl != null;
          ctrl.ensurePanoramaCandidate(currentIndex);
          final panoramaUrl = ctrl.getPanoramaImageUrlForItem(currentItem);
          final showPanoramaButton =
              panoramaUrl != null && ctrl.isPanoramaCandidate(currentIndex);

          final isMobile = DeviceUtils.isPhone(context);
          final showInfo = ctrl.isInfoPanelVisible.value;
          final showSidePanel = showInfo && !isMobile;

          void openInfoBottomSheet() {
            ctrl.fetchCurrentImageInfo(force: true);
            showModalBottomSheet<void>(
              context: context,
              isScrollControlled: true,
              backgroundColor: Colors.transparent,
              builder: (sheetContext) => DraggableScrollableSheet(
                initialChildSize: 0.6,
                minChildSize: 0.3,
                maxChildSize: 0.95,
                expand: false,
                builder: (_, scrollController) => Container(
                  decoration: BoxDecoration(
                    color: Colors.black.withValues(alpha: 0.95),
                    borderRadius: const BorderRadius.vertical(
                      top: Radius.circular(16),
                    ),
                  ),
                  child: GalleryInfoPanel(
                    controller: ctrl,
                    onClose: () => Navigator.pop(sheetContext),
                  ),
                ),
              ),
            );
          }

          return Row(
            children: [
              AnimatedContainer(
                duration: const Duration(milliseconds: 200),
                curve: Curves.easeOut,
                width: showSidePanel ? 300 : 0,
                child: showSidePanel
                    ? GalleryInfoPanel(controller: ctrl)
                    : const SizedBox(),
              ),
              if (showSidePanel)
                SizedBox(
                  width: 1,
                  height: double.infinity,
                  child: RotatedBox(
                    quarterTurns: 1,
                    child: CustomDivider(
                      height: 1,
                      thickness: 1,
                      color: Theme.of(context).dividerColor,
                    ),
                  ),
                ),
              Expanded(
                child: LayoutBuilder(
                  builder: (context, constraints) {
                    return Stack(
                      children: [
                        Container(color: Colors.black),
                        Positioned.fill(
                          child: Listener(
                            behavior: HitTestBehavior.translucent,
                            onPointerDown: _handlePointerDown,
                            onPointerMove: _handlePointerMove,
                            onPointerUp: _handlePointerUp,
                            onPointerCancel: _handlePointerCancel,
                            child: ValueListenableBuilder<double>(
                              valueListenable: _verticalOffset,
                              builder: (context, dy, child) {
                                // 必须始终保留同一层 Transform：若在 dy==0 时直接返回
                                // child，widget 树结构会变化，导致 PageView 被卸载重挂，
                                // 页号回退到 initialPage（表现为上下滑始终同一张图）。
                                return Transform.translate(
                                  offset: Offset(0, dy),
                                  child: child,
                                );
                              },
                              child: GestureDetector(
                                behavior: HitTestBehavior.deferToChild,
                                onTapUp: (details) {
                                  if (_switchAnimating) return;
                                  // 触控设备仅保留点击中间区域切换控制栏，左右区域不切换图片（仅滑动切换）
                                  if (isMobile) {
                                    ctrl.toggleControls();
                                    return;
                                  }
                                  final screenWidth = constraints.maxWidth;
                                  final tapX = details.localPosition.dx;

                                  if (tapX < screenWidth * 0.3) {
                                    ctrl.previousImage();
                                  } else if (tapX > screenWidth * 0.7) {
                                    ctrl.nextImage();
                                  } else {
                                    ctrl.toggleControls();
                                  }
                                },
                                child: ExtendedImageGesturePageView.builder(
                                  key: _pageViewKey,
                                  controller: ctrl.pageController,
                                  itemCount: items.length,
                                  itemBuilder: (context, index) {
                                    final item = items[index];
                                    final itemLiveVideoUrl = ctrl
                                        .getLiveVideoUrlForItem(item);
                                    final itemIsLivePhoto =
                                        itemLiveVideoUrl != null;

                                    return Obx(() {
                                      final rotation = ctrl.getRotation(index);
                                      Widget imageWidget = RotatedBox(
                                        quarterTurns: rotation,
                                        child: CustomExtendedImage(
                                          imageUrl: item['url'] ?? '',
                                          placeholderUrl:
                                              item['thumbUrl']?.toString(),
                                          fit: BoxFit.contain,
                                          mode: ExtendedImageMode.gesture,
                                          initGestureConfigHandler: (state) {
                                            return GestureConfig(
                                              minScale: 0.5,
                                              maxScale: 10.0,
                                              animationMinScale: 0.5,
                                              animationMaxScale: 10,
                                              initialScale: ctrl.getScale(index),
                                              inPageView: true,
                                            );
                                          },
                                          onDoubleTap:
                                              (
                                                ExtendedImageGestureState state,
                                              ) {
                                                ctrl.handleDoubleTapScale(
                                                  index,
                                                  state,
                                                );
                                              },
                                        ),
                                      );

                                      // Live Photo：页内播放（视频覆盖在当前图片上，可继续滑动切换）
                                      if (itemIsLivePhoto &&
                                          ctrl.livePlayingIndex.value ==
                                              index) {
                                        return Stack(
                                          fit: StackFit.expand,
                                          children: [
                                            imageWidget,
                                            LivePhotoInlinePlayer(
                                              videoUrl: itemLiveVideoUrl,
                                              fallbackVideoUrl: ctrl
                                                  .getLiveVideoFallbackUrlForItem(
                                                    item,
                                                  ),
                                              onClose: ctrl.stopLivePlayback,
                                            ),
                                          ],
                                        );
                                      }

                                      // Live Photo：长按播放（手机端按住播放 / PC 端鼠标按住播放）
                                      if (itemIsLivePhoto) {
                                        return GestureDetector(
                                          onLongPressStart: (_) {
                                            if (ctrl.isLivePhotoPlaying) return;
                                            ctrl.startLivePlayback(index);
                                          },
                                          child: imageWidget,
                                        );
                                      }
                                      return imageWidget;
                                    });
                                  },
                                ),
                              ),
                            ),
                          ),
                        ),
                        Obx(() {
                          if (!ctrl.isControlsVisible.value) {
                            return const SizedBox();
                          }

                          return Stack(
                            children: [
                              GalleryTopControls(
                                onInfoPressed: isMobile
                                    ? openInfoBottomSheet
                                    : null,
                              ),
                              GalleryFileName(
                                fileName: fileName,
                                isLivePhoto: isLivePhoto,
                                showPanoramaButton: showPanoramaButton,
                                onLiveTap: liveVideoUrl != null
                                    ? () =>
                                          ctrl.startLivePlayback(currentIndex)
                                    : null,
                                onPanoramaTap: panoramaUrl != null
                                    ? () => Navigator.of(context).push(
                                        PageRouteBuilder<void>(
                                          pageBuilder:
                                              (
                                                _,
                                                animation,
                                                secondaryAnimation,
                                              ) => PanoramaGalleryPage(
                                                imageUrl: panoramaUrl,
                                              ),
                                          transitionDuration: Duration.zero,
                                          reverseTransitionDuration:
                                              Duration.zero,
                                        ),
                                      )
                                    : null,
                              ),
                              if (!isMobile)
                                const GalleryNavigationArrow(isLeft: true),
                              if (!isMobile)
                                const GalleryNavigationArrow(isLeft: false),
                            ],
                          );
                        }),
                        // 触控设备：左上角常驻关闭按钮（置于最上层确保可点击）
                        if (isMobile)
                          Positioned(
                            left: 0,
                            top: 0,
                            child: SafeArea(
                              child: Padding(
                                padding: const EdgeInsets.only(
                                  top: 24,
                                  left: 12,
                                ),
                                child: CustomIconButton(
                                  icon: Icons.close,
                                  onPressed: () {
                                    if (Navigator.of(context).canPop()) {
                                      Navigator.of(context).pop();
                                    } else {
                                      ctrl.closeGallery();
                                    }
                                  },
                                  iconColor: Colors.white,
                                  iconSize: 24,
                                  buttonSize: 44,
                                  tooltip: 'close'.tr,
                                ),
                              ),
                            ),
                          ),
                        // 非阻塞加载提示：后台仍在解析更多图片时显示，不挡住当前浏览
                        Obx(() {
                          final hint = ctrl.loadingHint.value;
                          if (hint.isEmpty) return const SizedBox.shrink();
                          return Positioned(
                            top: MediaQuery.paddingOf(context).top + 72,
                            left: 16,
                            right: 16,
                            child: IgnorePointer(
                              child: Center(
                                child: Container(
                                  padding: const EdgeInsets.symmetric(
                                    horizontal: 12,
                                    vertical: 6,
                                  ),
                                  decoration: BoxDecoration(
                                    color: Colors.black.withValues(alpha: 0.6),
                                    borderRadius: BorderRadius.circular(18),
                                  ),
                                  child: Row(
                                    mainAxisSize: MainAxisSize.min,
                                    children: [
                                      const SizedBox(
                                        width: 12,
                                        height: 12,
                                        child: CircularProgressIndicator(
                                          strokeWidth: 2,
                                          color: Colors.white70,
                                        ),
                                      ),
                                      const SizedBox(width: 8),
                                      Flexible(
                                        child: Text(
                                          hint,
                                          maxLines: 1,
                                          overflow: TextOverflow.ellipsis,
                                          style: const TextStyle(
                                            color: Colors.white,
                                            fontSize: 12,
                                            decoration: TextDecoration.none,
                                          ),
                                        ),
                                      ),
                                    ],
                                  ),
                                ),
                              ),
                            ),
                          );
                        }),
                      ],
                    );
                  },
                ),
              ),
            ],
          );
        });
      },
    );
  }
}
