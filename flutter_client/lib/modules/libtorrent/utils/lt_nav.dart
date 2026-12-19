import 'package:flutter/material.dart';

import '../views/libtorrent_aria2_view.dart';
import '../views/libtorrent_detail_view.dart';
import '../views/libtorrent_settings_view.dart';

/// 统一用 Navigator.push 打开二级页面。
///
/// 不能用 `Get.to(() => ...)`：GetX 在 web 上会给没有注册名字的页面生成
/// `#/minified:SI` 这种临时 hash 路由，用户刷新（或前端路由重建）时无法还原，
/// 直接白屏。MaterialPageRoute 不进 URL，符合本仓库其它模块（notes/photo/docker）
/// 的做法。

Future<void> openLibtorrentSettings(BuildContext context) {
  return Navigator.of(context).push(
    MaterialPageRoute<void>(builder: (_) => const LibtorrentSettingsView()),
  );
}

Future<void> openLibtorrentDetail(BuildContext context, String hash) {
  return Navigator.of(context).push(
    MaterialPageRoute<void>(builder: (_) => LibtorrentDetailView(hash: hash)),
  );
}

/// 离线补源池（仅 BT 任务的 aria2 补源）。直链与 eD2K 已并入主任务池，
/// 不再单列独立页面。
Future<void> openLibtorrentAria2(BuildContext context) {
  return Navigator.of(context).push(
    MaterialPageRoute<void>(builder: (_) => const LibtorrentAria2View()),
  );
}
