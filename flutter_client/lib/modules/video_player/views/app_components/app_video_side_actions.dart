import 'package:flutter/material.dart';
import 'package:get/get.dart';
import '../../../external_media/controller/external_media_controller.dart';
import '../../../external_media/service/external_media_api_service.dart';
import '../../../transfer/controllers/download_controller.dart';
import '../../../../utils/toast_util.dart';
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
      final showMark = ctrl.canMarkCurrent;

      // 短视频/随机刷模式：提供下载当前视频入口
      Map<String, dynamic>? downloadItem;
      if (ctrl.onLoadMore != null && ctrl.playlist.isNotEmpty) {
        final idx = ctrl.currentIndex.value;
        if (idx >= 0 && idx < ctrl.playlist.length) {
          downloadItem = ctrl.playlist[idx];
        }
      }
      final downloadPath = (downloadItem?['path'] ?? '').toString().trim();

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
                if (downloadPath.isNotEmpty && downloadItem != null) ...[
                  _downloadAction(downloadItem, downloadPath),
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

  /// 下载按钮：订阅控制器里的实时任务，下载中转圈 + 显示已下载大小/进度，
  /// 下载中再次点击也会给出当前进度提示，避免「点了没反应」。
  Widget _downloadAction(Map<String, dynamic> item, String path) {
    final extCtrl = ExternalMediaController.instance;
    final externalId = int.tryParse('${item['externalId'] ?? ''}') ?? 0;
    final isExternal = item['isExternal'] == true ||
        externalId > 0 ||
        path.contains('/api/video/external_media/stream_proxy');
    return Obx(() {
      // 显式订阅下载状态变化（开始/字节进度/完成/失败）
      extCtrl.activeDownloadTick.value;
      final task = isExternal && externalId > 0
          ? extCtrl.activeDownloadTasks[externalId]
          : null;
      final running = isExternal &&
          externalId > 0 &&
          (extCtrl.isDownloadingById(externalId) ||
              (task != null && !task.isDone));
      final progressLabel = _downloadProgressLabel(task);
      final justFinished = !running && task != null && task.isDone;
      final finishedOk = justFinished && task.ok;
      final tooltip = justFinished
          ? (task.ok
              ? 'external_media_download_done'.tr
              : 'external_media_download_failed'.tr)
          : (running && progressLabel.isNotEmpty
              ? '${'download'.tr} $progressLabel'
              : 'download'.tr);
      return Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          _actionButton(
            icon: justFinished
                ? (finishedOk
                    ? Icons.download_done
                    : Icons.error_outline)
                : Icons.download_rounded,
            child: running
                ? const SizedBox(
                    width: 26,
                    height: 26,
                    child: CircularProgressIndicator(
                      strokeWidth: 2.4,
                      color: Colors.white,
                    ),
                  )
                : null,
            color: justFinished
                ? (finishedOk ? Colors.greenAccent : Colors.redAccent)
                : Colors.white,
            tooltip: tooltip,
            onTap: () => _downloadVideo(item, path),
          ),
          if (running)
            Padding(
              padding: const EdgeInsets.only(top: 2),
              child: SizedBox(
                width: 52,
                child: Text(
                  progressLabel.isNotEmpty
                      ? progressLabel
                      : 'external_media_downloading'.tr,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  textAlign: TextAlign.center,
                  style: const TextStyle(color: Colors.white, fontSize: 9),
                ),
              ),
            ),
        ],
      );
    });
  }

  String _downloadProgressLabel(DownloadTask? task) {
    if (task == null) return '';
    if (task.bytes > 0) {
      final mb = task.bytes / (1024 * 1024);
      return mb >= 10 ? '${mb.toStringAsFixed(0)}MB' : '${mb.toStringAsFixed(1)}MB';
    }
    if (task.total > 1) return '${task.done}/${task.total}';
    final msg = task.message.trim();
    if (msg.isNotEmpty && msg.length <= 14) return msg;
    return 'external_media_downloading'.tr;
  }

  Future<void> _downloadVideo(Map<String, dynamic> item, String path) async {
    final externalId = int.tryParse('${item['externalId'] ?? ''}') ?? 0;
    final isExternal = item['isExternal'] == true ||
        externalId > 0 ||
        path.contains('/api/video/external_media/stream_proxy');
    if (isExternal) {
      // 外链短视频：走外链接口的服务端下载任务（HLS 经 ffmpeg 解密转 mp4 落盘到 NAS），
      // 不能交给浏览器打开流代理地址/下载管理器，否则只会打开新页面而不会真正下载。
      if (externalId <= 0) {
        ToastUtil.show('external_media_download_failed'.tr);
        return;
      }
      final extCtrl = ExternalMediaController.instance;
      if (extCtrl.isDownloadingById(externalId)) {
        final task = extCtrl.activeDownloadTasks[externalId];
        final label = _downloadProgressLabel(task);
        ToastUtil.show(label.isNotEmpty
            ? '${'external_media_downloading'.tr} $label'
            : 'external_media_downloading'.tr);
        return;
      }
      ToastUtil.show('external_media_downloading'.tr);
      try {
        final res = await extCtrl.downloadExternalById(externalId);
        if (res['busy'] == true) {
          ToastUtil.show('external_media_downloading'.tr);
          return;
        }
        if (res['ok'] == true) {
          ToastUtil.show('external_media_download_done'.tr);
        } else {
          var msg = (res['message'] ?? '').toString().trim();
          if (msg.length > 120) msg = msg.substring(0, 120);
          ToastUtil.show(msg.isNotEmpty && msg != 'null'
              ? '${'external_media_download_failed'.tr}: $msg'
              : 'external_media_download_failed'.tr);
        }
      } catch (_) {
        ToastUtil.show('external_media_download_failed'.tr);
      }
      return;
    }
    if (path.isEmpty) return;
    if (!Get.isRegistered<DownloadController>()) {
      Get.put(DownloadController(), permanent: true);
    }
    await Get.find<DownloadController>().handleDownload([path]);
  }

  Widget _actionButton({
    IconData? icon,
    Widget? child,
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
        icon: child ?? Icon(icon, color: color),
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
