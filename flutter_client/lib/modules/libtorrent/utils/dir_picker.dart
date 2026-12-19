import 'package:flutter/foundation.dart';
import 'package:file_picker/file_picker.dart';

import 'dir_picker_stub.dart'
    if (dart.library.html) 'dir_picker_web.dart' as web_impl;

/// 选择下载目录：桌面/原生用系统目录选择器，Electron 内的 Web 页面走 electronAPI。
Future<String?> pickDirectoryPath() async {
  if (kIsWeb) {
    return web_impl.pickDirectoryPath();
  }
  try {
    return await FilePicker.platform.getDirectoryPath();
  } catch (_) {
    return null;
  }
}
