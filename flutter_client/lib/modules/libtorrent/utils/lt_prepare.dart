import 'dart:async';

import 'package:flutter/material.dart';
import 'package:get/get.dart';

import '../../../utils/toast_util.dart';
import '../controller/libtorrent_controller.dart';
import '../views/libtorrent_files_sheet.dart';

/// 正在进行的磁力准备标记：同一来源/任务只允许存在一个解析流程，
/// 防止快速连点连续弹出多个「正在解析元数据」/选文件界面。
final Set<String> _preparingMagnets = {};
final Set<String> _preparingHashes = {};

/// 磁力「先选文件再下载」的统一流程。
///
/// 边下边播/磁力列表点「播放」「下载」都走这里：
///   1) 点击立刻弹「正在获取元数据…」进度框（可取消），不再“点了很久没反应”：
///      - 优先 aria2 直取元数据（.torrent 直链 > 磁力 bt-metadata-only）；
///      - aria2 未启用/失败则静默回退 metadata_only 添加走 DHT；
///      - 拿到 hash 后轮询文件列表直到元数据就绪；
///   2) 弹出选文件面板（prepareMode：自动预选 >200MB 最小单元文件夹内的媒体）；
///   3) 用户点「开始下载」→ 只下载，不打开播放器；点文件行的播放按钮 →
///      立刻关掉弹层、只下载该文件并打开播放器（缓冲在播放器内等待）。
///
/// 职责分离：下载弹层只管下载，播放只管播放；要下全部请用「全选 + 开始下载」
/// 或到磁力管理器添加。返回 true 表示用户确认开始下载，false/取消则不动。
Future<bool> prepareMagnetTask(
  BuildContext context,
  String magnet, {
  required bool play,
  String? saveDir,

  /// 详情页解析出的 .torrent 直链（http/https/ftp）。有它时 aria2 走直连下载，最快。
  String? torrentUrl,

  /// 已知 infohash：供 aria2 直链种子校验、避免错配。
  String? infohash,
}) async {
  final m = magnet.trim();
  final torrent = (torrentUrl ?? '').trim();
  final ih = (infohash ?? '').trim();
  if (m.isEmpty && torrent.isEmpty) return false;

  // 防重复：同一来源正在解析/选文件时忽略后续点击（含快速连点）。
  final key = ih.isNotEmpty ? ih : (torrent.isNotEmpty ? torrent : m);
  if (_preparingMagnets.contains(key)) return false;
  _preparingMagnets.add(key);
  try {
    if (!context.mounted) return false;
    final res = await showDialog<Map<String, dynamic>>(
      context: context,
      barrierDismissible: false,
      builder: (_) => _MagnetResolveDialog(
        magnet: m,
        torrentUrl: torrent,
        infohash: ih,
        saveDir: saveDir,
      ),
    );
    if (res == null || res['cancelled'] == true) return false;
    if (res['timeout'] == true) {
      if (context.mounted) {
        ToastUtil.show('magnet_fetching_metadata_timeout'.tr);
      }
      return false;
    }
    final hash = (res['hash'] ?? '').toString();
    if (hash.isEmpty) return false;
    if (!context.mounted) return false;
    return await prepareTaskByHash(context, hash, play: play);
  } finally {
    _preparingMagnets.remove(key);
  }
}

/// 对一个「已添加（metadata_only）」的磁力任务执行：等元数据 → 选文件 → 开始下载
/// （play=true 时再打开边下边播）。供磁力列表和「边下边播手动添加磁力」共用。
Future<bool> prepareTaskByHash(
  BuildContext context,
  String hash, {
  required bool play,
}) async {
  final ctrl = LibtorrentController.instance;
  if (hash.isEmpty) return false;
  if (_preparingHashes.contains(hash)) return false;
  _preparingHashes.add(hash);
  try {
    // 1) 先尝试直接读文件列表：aria2/上传添加的文件列表可能已就绪，
    //    不必先弹「正在获取元数据…」再闪一下。
    var files = await ctrl.loadFiles(hash, force: true);
    if (files.isEmpty) {
      if (!context.mounted) return false;
      // 2) 磁力：等元数据（后台轮询），弹窗可取消；取消时暂停该任务，
      //    避免后台继续加载卡住界面。
      final res = await showDialog<Map<String, dynamic>>(
        context: context,
        barrierDismissible: false,
        builder: (_) => _MagnetResolveDialog(hash: hash),
      );
      if (res == null || res['cancelled'] == true) return false;
      if (res['timeout'] == true) {
        if (context.mounted) {
          ToastUtil.show('magnet_fetching_metadata_timeout'.tr);
        }
        return false;
      }
      files = await ctrl.loadFiles(hash, force: true);
      if (files.isEmpty) return false;
    }
    if (!context.mounted) return false;

    // 单文件种子：无需选择，直接把该文件设为下载并开始。
    // （"仅单文件可以不用选择直接下载"——多文件才需要弹选文件界面。）
    if (files.length == 1) {
      if (play) {
        // playFile 自己负责「只下这个文件 + 恢复任务 + 立刻打开播放器」。
        await ctrl.playFile(hash, files.first);
      } else {
        await ctrl.setFilePriorities(hash, const [4]);
        await ctrl.resume(hash);
      }
      return true;
    }

    // 3) 多文件：选文件面板 + 4) 应用回调
    return await _showSelectionDialog(context, ctrl, hash, play: play);
  } finally {
    _preparingHashes.remove(hash);
  }
}

/// 直链直下：种子（.torrent）已由服务端注入 libtorrent 后，按「准备下载」同一套
/// 预选规则设好文件优先级并立即恢复任务，不弹「正在获取元数据」/选文件面板，
/// 点按钮即真正开始下载。返回 true 表示已应用优先级并恢复任务。
Future<bool> startTorrentDownloadNow(String hash) async {
  final h = hash.trim();
  if (h.isEmpty) return false;
  final ctrl = LibtorrentController.instance;
  final files = await ctrl.loadFiles(h, force: true);
  if (files.isEmpty) return false;
  final priorities = buildPreparePriorities(files);
  final ok = await ctrl.setFilePriorities(h, priorities);
  if (!ok) return false;
  await ctrl.resume(h);
  return true;
}

Future<bool> _showSelectionDialog(
  BuildContext context,
  LibtorrentController ctrl,
  String hash, {
  required bool play,
}) async {
  return showLibtorrentFilesDialog(
    context: context,
    hash: hash,
    prepareMode: true,
    play: play,
  );
}

/// 统一「选取文件」对话框。磁力准备下载、任务菜单「文件」都走这里，
/// 保证全应用只有一套选文件 UI。
///
/// 相对旧的实现做了几点修复：
///  - 整体上移（`insetPadding` 顶部留白很小，对话框贴上部展开），不再被底部
///    遮挡导致「应用/开始下载」按钮点不到；
///  - `barrierDismissible: true`，点遮罩即可关闭，不再只能按 ESC；
///  - 关闭按钮/取消一律 `pop`，且 `onApplied` 用 try/finally 保证即使
///    resume 抛错也一定会关闭，避免"确认点了没反应"；
///  - 「开始下载」不再自动打开播放器；播放由文件行的播放按钮触发，且先
///    关闭本弹层再进播放器，杜绝播放器叠加/关不掉。
///
/// [play] 仅保留为调用方语义提示，对话框本身不再据此自动播放。
Future<bool> showLibtorrentFilesDialog({
  required BuildContext context,
  required String hash,
  String name = '',
  bool prepareMode = false,
  bool play = false,
}) async {
  final ctrl = LibtorrentController.instance;
  final result = await showDialog<bool>(
    context: context,
    barrierDismissible: true,
    builder: (ctx) {
      final theme = Theme.of(ctx);
      // 贴着上部展开：顶部只留很小白白，底部留出安全距离，
      // 保证按钮永远落在可点区域。
      final media = MediaQuery.of(ctx);
      final maxH = media.size.height - media.padding.top - 24;
      return Padding(
        padding: EdgeInsets.only(
          left: 12,
          right: 12,
          top: media.padding.top + 8,
          bottom: 24,
        ),
        child: Align(
          alignment: Alignment.topCenter,
          child: ConstrainedBox(
            constraints: BoxConstraints(maxWidth: 620, maxHeight: maxH),
            child: Material(
              color: theme.colorScheme.surface,
              elevation: 8,
              borderRadius: BorderRadius.circular(16),
              clipBehavior: Clip.antiAlias,
              child: Column(
                mainAxisSize: MainAxisSize.min,
                children: [
                  Padding(
                    padding: const EdgeInsets.fromLTRB(16, 12, 8, 4),
                    child: Row(
                      children: [
                        const Icon(Icons.checklist, size: 20),
                        const SizedBox(width: 8),
                        Expanded(
                          child: Text(
                            name.isNotEmpty ? name : 'libtorrent_select_files_title'.tr,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: theme.textTheme.titleMedium
                                ?.copyWith(fontWeight: FontWeight.w600),
                          ),
                        ),
                        IconButton(
                          icon: const Icon(Icons.close),
                          tooltip: 'cancel'.tr,
                          onPressed: () {
                            final nav = Navigator.of(ctx, rootNavigator: true);
                            if (nav.canPop()) nav.pop(false);
                          },
                        ),
                      ],
                    ),
                  ),
                  const Divider(height: 1),
                  Flexible(
                    child: Padding(
                      padding: const EdgeInsets.fromLTRB(8, 4, 8, 8),
                      child: LibtorrentFilesPanel(
                        hash: hash,
                        embedded: true,
                        prepareMode: prepareMode,
                        preselectMedia: true,
                        onApplied: (selectedIdx) async {
                          // 用根导航器：避免嵌套 Navigator（web 路由）下弹错层导致
                          // 「点确认没反应 / 关闭不了」，只能按 ESC。
                          final nav = Navigator.of(ctx, rootNavigator: true);
                          try {
                            if (prepareMode) {
                              // 「开始下载」只负责下载：resume 解除 default_dont_download
                              // 并恢复队列管理，下哪些文件由面板里已设的优先级决定。
                              // 绝不在这里顺带打开播放器——播放只由文件行的播放按钮触发，
                              // 否则「点下载→突然跳播放器」「两个播放器叠加关不掉」。
                              await ctrl.resume(hash);
                            }
                          } catch (_) {
                            // 忽略异常，保证下面一定关闭弹窗（不吞掉"没反应"）。
                          } finally {
                            // 无论上面是否发生异常，都保证对话框关闭，
                            // 否则用户会觉得「确认没反应」，只能按 ESC。
                            if (nav.canPop()) nav.pop(true);
                          }
                        },
                        onPlayFile: (playHash, file) async {
                          // 先关掉选文件弹层，再打开播放器：避免播放器压在弹层之上，
                          // 返回键先回到弹层、表现为「播放器关不掉」。
                          final nav = Navigator.of(ctx, rootNavigator: true);
                          if (nav.canPop()) nav.pop(false);
                          await ctrl.playFile(playHash, file);
                        },
                      ),
                    ),
                  ),
                ],
              ),
            ),
          ),
        ),
      );
    },
  );
  return result == true;
}

/// 元数据解析进度框（统一入口）：展示「正在获取元数据… 已等待 Ns」，可取消。
///
/// - [hash] 非空：任务已添加，只轮询该任务文件列表等元数据就绪；
/// - [hash] 为空：先 aria2 直取元数据（.torrent 直链 > 磁力 bt-metadata-only），
///   失败/未启用再静默回退 metadata_only 添加走 DHT，然后轮询文件列表。
/// 取消时暂停已创建的任务；5 分钟仍未就绪按超时处理。
class _MagnetResolveDialog extends StatefulWidget {
  final String hash;
  final String magnet;
  final String torrentUrl;
  final String infohash;
  final String? saveDir;
  const _MagnetResolveDialog({
    this.hash = '',
    this.magnet = '',
    this.torrentUrl = '',
    this.infohash = '',
    this.saveDir,
  });

  @override
  State<_MagnetResolveDialog> createState() => _MagnetResolveDialogState();
}

class _MagnetResolveDialogState extends State<_MagnetResolveDialog> {
  /// 用户点「取消」后立即停止轮询，避免无限加载卡住界面。
  bool _cancelled = false;
  bool _closed = false;
  int _elapsed = 0;
  String _hash = '';
  Timer? _ticker;

  /// 元数据由 DHT/tracker 找 peer 后从 peer 取回：冷门种子可能要等 1~2 分钟，
  /// 这里给足 5 分钟，避免刚连上 peer 就超时失败。
  static const _timeout = Duration(seconds: 300);

  @override
  void initState() {
    super.initState();
    _hash = widget.hash.trim();
    _ticker = Timer.periodic(const Duration(seconds: 1), (_) {
      if (!mounted) return;
      setState(() => _elapsed++);
    });
    _run();
  }

  @override
  void dispose() {
    _ticker?.cancel();
    super.dispose();
  }

  void _pop(Map<String, dynamic> result) {
    if (_closed) return;
    _closed = true;
    _ticker?.cancel();
    if (mounted) Navigator.of(context).pop(result);
  }

  void _pauseHash(String h) {
    if (h.isEmpty) return;
    // 取消后把已创建的任务暂停，避免后台继续空转；失败忽略。
    unawaited(
      LibtorrentController.instance.pause(h).catchError((_) => false),
    );
  }

  void _cancel() {
    if (_closed) return;
    _cancelled = true;
    _pauseHash(_hash);
    _pop(<String, dynamic>{'cancelled': true});
  }

  Future<void> _run() async {
    final ctrl = LibtorrentController.instance;
    final deadline = DateTime.now().add(_timeout);
    try {
      var hash = _hash;
      if (hash.isEmpty) {
        // 1) aria2 直取元数据（最快）：.torrent 直链直连下载 > 磁力 bt-metadata-only。
        //    不依赖 aria2Enabled 缓存标志：服务端未启用会快速报错，这里静默回退。
        final ariaSource =
            widget.torrentUrl.isNotEmpty ? widget.torrentUrl : widget.magnet;
        if (ariaSource.isNotEmpty) {
          final h = await ctrl.addSourceViaAria2(
            ariaSource,
            infohash: widget.infohash.isNotEmpty ? widget.infohash : null,
            saveDir: widget.saveDir,
          );
          if (_cancelled || _closed) {
            _pauseHash(h ?? '');
            return;
          }
          if (h != null && h.isNotEmpty) {
            hash = h;
            _hash = h;
          }
        }
        // 2) aria2 未接入/失败：回退原「metadata_only 添加 + DHT 取元数据」。
        if (hash.isEmpty && widget.magnet.isNotEmpty) {
          final addRes = await ctrl.addSource(
            widget.magnet,
            metadataOnly: true,
            saveDir: widget.saveDir,
          );
          final h = (addRes != null ? (addRes['infohash'] ?? '') : '').toString();
          if (_cancelled || _closed) {
            _pauseHash(h);
            return;
          }
          if (h.isNotEmpty) {
            hash = h;
            _hash = h;
          }
        }
        if (hash.isEmpty) {
          // 两条链路都没拿到任务（addSource 内部已提示）；不再重复提示。
          _pop(<String, dynamic>{'error': 'no_hash'});
          return;
        }
      }

      // 3) 轮询文件列表直到元数据就绪：300ms 一次，尽快弹出选文件界面。
      while (mounted && !_cancelled && !_closed) {
        final files = await ctrl.loadFiles(hash, force: true);
        if (!mounted || _cancelled || _closed) return;
        if (files.isNotEmpty) {
          _pop(<String, dynamic>{'hash': hash});
          return;
        }
        if (DateTime.now().isAfter(deadline)) {
          _pop(<String, dynamic>{'timeout': true});
          return;
        }
        await Future<void>.delayed(const Duration(milliseconds: 300));
      }
    } catch (_) {
      _pop(<String, dynamic>{'error': 'failed'});
    }
  }

  @override
  Widget build(BuildContext context) {
    final base = 'magnet_fetching_metadata'.tr;
    return AlertDialog(
      content: Row(
        children: [
          const SizedBox(
            width: 22,
            height: 22,
            child: CircularProgressIndicator(strokeWidth: 2.4),
          ),
          const SizedBox(width: 16),
          Expanded(
            child: Text(
              _elapsed > 0 ? '$base ${_elapsed}s' : base,
              style: Theme.of(context).textTheme.bodyMedium,
            ),
          ),
        ],
      ),
      actions: [
        TextButton(onPressed: _cancel, child: Text('cancel'.tr)),
      ],
    );
  }
}
