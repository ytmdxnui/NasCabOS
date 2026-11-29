import 'package:flutter/material.dart';
import 'package:get/get.dart';
import '../../../../utils/device_utils.dart';
import '../../../../utils/dialog_util.dart';
import '../../../../utils/toast_util.dart';
import '../../controllers/video_player_controller.dart';
import '../components/video_info_drawer.dart';

class AppVideoPlayerTopBar extends GetView<PlayerController> {
  const AppVideoPlayerTopBar({super.key});

  @override
  Widget build(BuildContext context) {
    return Obx(
      () {
        // 移动端：标题栏跟随底部操作栏的显隐（暂停时显示、播放 3 秒后隐藏），
        // 两者同步出现和消失；桌面端仍只看 showControls。
        final visible = DeviceUtils.isMobile
            ? (controller.showControls.value || !controller.isPlaying.value)
            : controller.showControls.value;
        // 隐藏时禁止命中，避免透明按钮挡住画面手势
        return IgnorePointer(
          ignoring: !visible,
          child: AnimatedOpacity(
            opacity: visible ? 1.0 : 0.0,
            duration: const Duration(milliseconds: 300),
            // Positioned.fill + topCenter：标题栏始终锚定视口顶部，
            // 拉伸(stretch)/平铺(fill) 铺满或裁切画面时都不会被顶出/裁掉。
            child: Align(
              alignment: Alignment.topCenter,
              child: Container(
                width: double.infinity,
                height: kToolbarHeight + MediaQuery.of(context).padding.top,
                padding: EdgeInsets.only(top: MediaQuery.of(context).padding.top),
                decoration: const BoxDecoration(
                  // 加深顶部渐变，保证亮色画面下拉黑/标题仍清晰可见
                  gradient: LinearGradient(
                    begin: Alignment.topCenter,
                    end: Alignment.bottomCenter,
                    colors: [Color(0xE6000000), Color(0x66000000), Colors.transparent],
                    stops: [0.0, 0.6, 1.0],
                  ),
                ),
                child: Row(
                  children: [
                    IconButton(
                      icon: const Icon(Icons.arrow_back_ios, color: Colors.white),
                      onPressed: () async {
                        await controller.prepareExitIfLandscape();
                        Get.back();
                      },
                    ),
                    Expanded(
                      child: Obx(() {
                        if (controller.playlist.isEmpty) return const Text('');
                        final item =
                            controller.playlist[controller.currentIndex.value];
                        return Text(
                          item['name'] ?? '',
                          style: const TextStyle(
                            color: Colors.white,
                            fontSize: 18,
                            shadows: [
                              Shadow(offset: Offset(0, 1), blurRadius: 4, color: Colors.black87),
                            ],
                          ),
                          overflow: TextOverflow.ellipsis,
                        );
                      }),
                    ),
                    // 拉黑：把当前目录下所有视频设为不喜爱（图标，不用文字按钮）
                    if (!controller.isUrlSource.value && controller.currentIndexId > 0)
                      Obx(() {
                        final busy = controller.currentMarkBusy.value;
                        return IconButton(
                          icon: const Icon(Icons.block_outlined, color: Colors.white),
                          tooltip: 'player_block_directory'.tr,
                          onPressed: busy ? null : () => _confirmBlockDirectory(context),
                        );
                      }),
                    if (!DeviceUtils.isMobile)
                      IconButton(
                        icon: const Icon(Icons.help_outline, color: Colors.white),
                        tooltip: 'help'.tr,
                        onPressed: () {
                          Get.dialog(
                            AlertDialog(
                              title: Text('player_shortcuts_title'.tr),
                              content: Text('player_shortcuts_content'.tr),
                              actions: [
                                TextButton(
                                  onPressed: () => Get.back(),
                                  child: Text('ok'.tr),
                                ),
                              ],
                            ),
                          );
                        },
                      ),
                    if (!controller.isUrlSource.value)
                      IconButton(
                        icon: const Icon(Icons.info_outline, color: Colors.white),
                        onPressed: () {
                          if (controller.playlist.isNotEmpty) {
                            final item =
                                controller.playlist[controller.currentIndex.value];
                            final path = item['path'];
                            if (path != null) {
                              Get.bottomSheet(
                                VideoInfoDrawer(
                                  filePath: path.toString(),
                                  playerController: controller,
                                ),
                                isScrollControlled: true,
                                backgroundColor: Colors.transparent,
                              );
                            }
                          }
                        },
                      ),
                  ],
                ),
              ),
            ),
          ),
        );
      },
    );
  }

  Future<void> _confirmBlockDirectory(BuildContext context) async {
    final ok = await DialogUtil.showConfirmDialog(
      title: 'player_block_directory'.tr,
      content: 'player_block_directory_confirm'.tr,
    );
    if (ok != true) return;
    final marked = await controller.blockCurrentDirectory();
    if (marked == null || marked <= 0) {
      ToastUtil.show('player_mark_failed'.tr);
      return;
    }
    ToastUtil.show('player_block_directory_result'.trParams({'count': marked.toString()}));
  }
}
