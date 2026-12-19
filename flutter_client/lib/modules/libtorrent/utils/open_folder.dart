import 'package:get/get.dart';

import '../../../core/routes/app_routes.dart';
import '../../../utils/device_utils.dart';
import '../../home/views/pc_home_controller.dart';

/// 打开任务保存目录：桌面端走 PC 文件管理器，其他端跳到文件页。
void openLibtorrentFolder(String targetPath) {
  final target = targetPath.trim();
  if (target.isEmpty) return;
  try {
    if (DeviceUtils.isDesktop && Get.isRegistered<PcHomeController>()) {
      PcHomeController.instance.openFolderAt(target);
      return;
    }
  } catch (_) {}
  AppRoutes.toFiles(initialPath: target);
}
