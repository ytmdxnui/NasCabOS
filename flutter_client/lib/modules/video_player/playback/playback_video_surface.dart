import 'dart:io';
import 'dart:math' as math;

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:get/get.dart' show Obx, RxString;
import 'package:video_player/video_player.dart';

import '../controllers/platform/video_platform.dart';
import 'playback_engine.dart';
import 'playback_engine_type.dart';

/// 根据当前 [PlaybackEngine] 类型渲染 FVP 画面或 Android Media3 PlatformView。
class PlaybackVideoSurface extends StatefulWidget {
  const PlaybackVideoSurface({
    super.key,
    required this.engine,
    this.onNativeViewCreated,
    this.onSurfaceTap,
    this.fitMode = 'normal',
    this.videoFitMode,
  });

  final PlaybackEngine? engine;

  /// Media3：PlatformView 创建后回调，用于完成原生侧 open。
  final Future<void> Function(int viewId)? onNativeViewCreated;

  /// 点击画面（Media3 PlatformView 会吞掉外层 GestureDetector，需单独处理）。
  final VoidCallback? onSurfaceTap;

  /// 画面适配模式（静态值）：normal=等比留黑边 / stretch=等比放大铺满裁边 /
  /// fill=不保比例铺满。stretch/fill 仅对「视频方向 == 播放视口方向」生效，
  /// 不同向自动回退为 normal。
  final String fitMode;

  /// 画面适配模式的响应式来源；提供时模式变化会即时重排（优先于 [fitMode]）。
  final RxString? videoFitMode;

  @override
  State<PlaybackVideoSurface> createState() => _PlaybackVideoSurfaceState();
}

class _PlaybackVideoSurfaceState extends State<PlaybackVideoSurface> {
  static const String _viewType = 'nascab_media3_player';

  int? _lastVideoKey;
  String? _lastWebObjectFit;

  @override
  Widget build(BuildContext context) {
    final engine = widget.engine;
    if (engine == null) {
      return const SizedBox.shrink();
    }

    if (engine.type == PlaybackEngineType.fvp) {
      final vc = engine.fvpVideoController;
      if (vc == null) return const SizedBox.shrink();
      // 必须监听播放器状态：首帧时 controller 可能还没 initialize 完成，
      // 只读一次 value 会永远停在转圈上（视频其实已经在后台出声）。
      return ValueListenableBuilder<VideoPlayerValue>(
        valueListenable: vc,
        builder: (context, value, _) {
          if (!value.isInitialized) {
            return const Center(child: CircularProgressIndicator());
          }
          final viewport = MediaQuery.sizeOf(context);
          final video = VideoPlayer(vc, key: ValueKey(identityHashCode(vc)));
          final fitListenable = widget.videoFitMode;
          if (fitListenable != null) {
            // GetX Obx：模式变化即时重排（ValueListenableBuilder 的闭包
            // 只在 value 变化时重跑，暂停态下切模式会不生效）。
            return Obx(
              () => _buildFvpVideo(
                vc,
                value,
                video,
                fitListenable.value,
                viewport,
              ),
            );
          }
          return _buildFvpVideo(vc, value, video, widget.fitMode, viewport);
        },
      );
    }

    if (!kIsWeb && Platform.isAndroid) {
      // Media3：画面适配由原生 PlayerView.resizeMode 实现（controller 侧下发）。
      return SizedBox.expand(
        child: Stack(
          fit: StackFit.expand,
          children: [
            AndroidView(
              viewType: _viewType,
              creationParams: <String, dynamic>{},
              creationParamsCodec: const StandardMessageCodec(),
              onPlatformViewCreated: (id) async {
                await engine.attachNativeView(id);
                await widget.onNativeViewCreated?.call(id);
              },
            ),
            if (widget.onSurfaceTap != null)
              Positioned.fill(
                child: GestureDetector(
                  behavior: HitTestBehavior.translucent,
                  onTap: widget.onSurfaceTap,
                ),
              ),
          ],
        ),
      );
    }

    return const SizedBox.shrink();
  }

  Widget _buildFvpVideo(
    VideoPlayerController vc,
    VideoPlayerValue value,
    Widget video,
    String fitMode,
    Size viewport,
  ) {
    final ar = value.aspectRatio;
    final safeAr = (ar > 0 && ar.isFinite) ? ar : (16 / 9);

    // Web 上是 HtmlElementView（真实 video 元素），平台视图槽位始终铺满
    // 视口（sizing CSS 强制 100%），三种模式全部通过 object-fit 实现。
    if (kIsWeb) {
      final videoKey = identityHashCode(vc);
      final fit = _effectiveWebObjectFit(fitMode, safeAr, viewport);
      if (videoKey != _lastVideoKey || fit != _lastWebObjectFit) {
        _lastVideoKey = videoKey;
        _lastWebObjectFit = fit;
        applyWebVideoObjectFit(vc, fit);
      }
      return SizedBox.expand(child: video);
    }

    switch (fitMode) {
      case 'stretch':
      case 'fill':
        final videoPortrait = safeAr < 1.0;
        final viewportPortrait = viewport.height >= viewport.width;
        // 方向不匹配：拉伸/平铺保持正常等比显示，避免过度裁切/变形。
        if (videoPortrait != viewportPortrait) break;

        if (fitMode == 'stretch') {
          // 等比放大铺满：槽位放大到 cover 尺寸，超出视口部分裁掉。
          final w = math.max(viewport.width, viewport.height * safeAr);
          final h = math.max(viewport.height, viewport.width / safeAr);
          return ClipRect(
            child: Center(
              child: SizedBox(width: w, height: h, child: video),
            ),
          );
        }
        // fill：不保比例，直接铺满整个视口（Texture 会拉伸到槽位尺寸）。
        return ClipRect(child: SizedBox.expand(child: video));
    }

    // 正常（或不同向回退）：等比缩放居中留黑边。
    return Center(
      child: AspectRatio(aspectRatio: safeAr, child: video),
    );
  }

  /// Web 端 object-fit 取值：normal=contain；stretch/fill 仅在视频方向与
  /// 视口方向一致时生效（cover / fill），不同向回退 contain。
  String _effectiveWebObjectFit(String mode, double aspectRatio, Size viewport) {
    if (mode != 'stretch' && mode != 'fill') return 'contain';
    final videoPortrait = aspectRatio < 1.0;
    final viewportPortrait = viewport.height >= viewport.width;
    if (videoPortrait != viewportPortrait) return 'contain';
    return mode == 'stretch' ? 'cover' : 'fill';
  }
}
