import 'dart:io';

import 'package:path/path.dart' as p;
import 'package:path_provider/path_provider.dart';

import 'cache_manager.dart';

/// 下载目录设置（本地保存位置）。
///
/// 桌面端沿用「下载确认对话框」每次选择；移动端没有该对话框，
/// 旧版写死到应用文档目录，且部分机型该目录不可用导致点击下载无反应。
/// 这里提供统一的读写入口：设置页可让用户选择目录，未设置回退默认。
class DownloadDirUtil {
  static const String prefKey = 'mobile_download_directory';

  /// 用户设置的目录（未设置为空串）
  static String get configured {
    try {
      return CacheManager().getString(prefKey) ?? '';
    } catch (_) {
      return '';
    }
  }

  static Future<void> save(String dir) async {
    await CacheManager().setString(prefKey, dir.trim());
  }

  static Future<void> clear() async {
    await CacheManager().remove(prefKey);
  }

  /// 默认目录：应用文档目录下的 NasCabDownload
  static Future<String> defaultDir() async {
    final appDir = await getApplicationDocumentsDirectory();
    return p.join(appDir.path, 'NasCabDownload');
  }

  /// 移动端实际使用的下载目录：优先用户设置，回退默认。
  /// 目录不存在时尝试创建；创建失败则由调用方按无权限处理。
  static Future<String> resolveMobileDir() async {
    final custom = configured;
    if (custom.isNotEmpty) return custom;
    return defaultDir();
  }

  /// 供设置页展示：未设置时显示默认目录
  static Future<String> displayDir() async {
    final custom = configured;
    if (custom.isNotEmpty) return custom;
    try {
      return await defaultDir();
    } catch (_) {
      return '';
    }
  }

  /// 校验目录是否可写（尝试创建并写入探针文件）
  static Future<bool> ensureWritable(String dir) async {
    if (dir.trim().isEmpty) return false;
    try {
      final d = Directory(dir);
      if (!await d.exists()) await d.create(recursive: true);
      final probe = File(p.join(dir, '.nascab_perm_check'));
      await probe.writeAsString('');
      if (await probe.exists()) await probe.delete();
      return true;
    } catch (_) {
      return false;
    }
  }
}
