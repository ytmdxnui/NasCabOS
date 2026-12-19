import 'dart:async';

import 'package:flutter/material.dart';
import 'package:get/get.dart';

import '../../../utils/toast_util.dart';
import '../controller/libtorrent_controller.dart';
import '../utils/lt_format.dart';

const _videoExts = [
  'mp4', 'mkv', 'avi', 'mov', 'wmv', 'flv', 'ts', 'm2ts', 'webm',
  'rmvb', 'rm', 'm4v', 'mpg', 'mpeg', '3gp', 'm3u8',
];
const _imageExts = [
  'jpg', 'jpeg', 'png', 'gif', 'bmp', 'webp', 'heic', 'heif',
  'tif', 'tiff', 'avif', 'jxl', 'raw', 'cr2', 'nef', 'arw', 'dng',
];
const _audioExts = [
  'mp3', 'flac', 'aac', 'wav', 'm4a', 'ogg', 'opus', 'wma',
  'ape', 'alac', 'dts', 'ac3', 'eac3', 'mka', 'aiff',
];

String _extOf(String p) {
  final dot = p.lastIndexOf('.');
  if (dot < 0) return '';
  return p.substring(dot + 1).toLowerCase();
}

bool _isVideoPath(String p) => _videoExts.contains(_extOf(p));
bool _isImagePath(String p) => _imageExts.contains(_extOf(p));
bool _isAudioPath(String p) => _audioExts.contains(_extOf(p));

/// 垃圾文件扩展名：说明/网址/校验文件/广告等，磁力包里常见但用户不需要下载。
const _junkExts = [
  'txt', 'nfo', 'url', 'lnk', 'htm', 'html', 'sfv', 'md5', 'md', 'mht',
  'diz', 'log', 'ini', 'cfg', 'torrent',
];
/// 路径 / 文件名里出现这些关键词，基本是广告/网址/说明文件。
final _junkNameRe = RegExp(
  r'(广告|网址|更多|说明|必看|请先读|下载说明|推广|公众号|交流群|readme|read me|广告位|网址导航)',
  caseSensitive: false,
);

/// 是否属于垃圾文件（小文本 / 网址 / 广告 / 校验文件等）。
bool _isJunkFile(String path, num size) {
  final ext = _extOf(path);
  if (_junkExts.contains(ext)) return true;
  final name = path.split(RegExp(r'[\\/]')).last;
  if (_junkNameRe.hasMatch(name)) return true;
  return false;
}

/// 是否为「有效媒体」：视频/图片/音频，且满足大小阈值（默认不小于 1MiB，
/// 避免把封面小图、图标之类也当作要下载的正片）。
bool _isEffectiveMedia(String path, num size, int minBytes) {
  if (_isJunkFile(path, size)) return false;
  if (!_isVideoPath(path) && !_isImagePath(path) && !_isAudioPath(path)) return false;
  return size >= minBytes;
}

/// 准备态预选阈值：最小单元文件夹内容超过 200MB 才默认勾选。
const _preselectFolderMinBytes = 200 * 1024 * 1024;

/// 顶部四类快捷框选。仅改变本地选择状态，真正的写入要按「应用」。
enum _BulkKind { video, image, audio, all }

/// 一个待下载文件。
class _FileNode {
  final String name;
  final String path;
  final int index;
  final num size;
  final num downloaded;
  const _FileNode({
    required this.name,
    required this.path,
    required this.index,
    required this.size,
    required this.downloaded,
  });
}

/// 目录节点。展开状态由面板按路径持有（见 `_collapsedPaths`），
/// 这样每次重建树都不会把用户的展开/缩回操作丢掉。
class _DirNode {
  final String name;
  final String path;
  final List<_DirNode> dirs = [];
  final List<_FileNode> files = [];
  bool expanded = true;

  _DirNode({required this.name, required this.path});

  bool get isRoot => path.isEmpty;

  /// 该目录下（含子目录）所有文件，用于目录级框选与三态判定。
  List<_FileNode> collectFiles() {
    final out = <_FileNode>[...files];
    for (final d in dirs) {
      out.addAll(d.collectFiles());
    }
    return out;
  }
}

/// 扁平化后的一行（目录或文件），供 ListView 渲染。
class _Row {
  final _DirNode? dir;
  final _FileNode? file;
  final int depth;
  const _Row.dir(this.dir, this.depth) : file = null;
  const _Row.file(this.file, this.depth) : dir = null;
}

/// 计算「准备下载」态的默认文件优先级（纯函数）。
///
/// 供不弹选文件面板的入口复用（如磁力列表「下载直链」拿到种子后直接开始下载），
/// 规则与 [LibtorrentFilesPanel] 的 prepareMode 预选完全一致：
///  - 内容（含子目录）超过 200MB 的文件夹达标，只勾它「本层直接包含」的有效媒体；
///  - 全都不达标时退回内容最大的最小单元文件夹；
///  - 若结果一个文件都没勾中（种子内没有可识别媒体等），回退为全部文件（优先级 4），
///    保证「直接下载」一定有内容可下。
/// 返回与 [files] 等长的优先级列表（4=下载，0=跳过）。
List<int> buildPreparePriorities(
  List<Map<String, dynamic>> files, {
  int minMediaBytes = 1024 * 1024,
}) {
  double sumBytes(Iterable<_FileNode> fs) =>
      fs.fold<num>(0, (a, f) => a + f.size).toDouble();

  // 1) 按路径重建目录树
  final root = _DirNode(name: '', path: '');
  for (final f in files) {
    final raw = (f['path'] ?? '').toString();
    final parts =
        raw.split(RegExp(r'[\\/]')).where((e) => e.isNotEmpty).toList();
    if (parts.isEmpty) continue;
    var cur = root;
    for (var i = 0; i < parts.length - 1; i++) {
      final seg = parts[i];
      final childPath = cur.isRoot ? seg : '${cur.path}/$seg';
      _DirNode? next;
      for (final d in cur.dirs) {
        if (d.name == seg) {
          next = d;
          break;
        }
      }
      if (next == null) {
        next = _DirNode(name: seg, path: childPath);
        cur.dirs.add(next);
      }
      cur = next;
    }
    cur.files.add(_FileNode(
      name: parts.last,
      path: raw,
      index: (f['index'] as num?)?.toInt() ?? -1,
      size: (f['size'] is num) ? (f['size'] as num) : 0,
      downloaded: (f['downloaded'] is num) ? (f['downloaded'] as num) : 0,
    ));
  }

  // 2) 找出所有「最小单元文件夹」
  final units = <_DirNode>[];
  void collectUnits(_DirNode d) {
    if (d.dirs.isEmpty) {
      if (d.files.isNotEmpty) units.add(d);
      return;
    }
    final direct = sumBytes(d.files);
    var maxChild = 0.0;
    for (final c in d.dirs) {
      final s = sumBytes(c.collectFiles());
      if (s > maxChild) maxChild = s;
    }
    if (direct > 0 && direct >= maxChild) {
      units.add(d);
      return;
    }
    for (final c in d.dirs) {
      collectUnits(c);
    }
  }

  collectUnits(root);

  _DirNode? largest;
  var largestBytes = -1.0;
  for (final u in units) {
    final b = sumBytes(u.isRoot ? u.files : u.collectFiles());
    if (b > largestBytes) {
      largest = u;
      largestBytes = b;
    }
  }

  // 3) 逐层判定：超过阈值的目录达标，全不达标时退回最大的最小单元目录
  final allDirs = <_DirNode>[];
  void collectAll(_DirNode d) {
    allDirs.add(d);
    for (final c in d.dirs) {
      collectAll(c);
    }
  }

  collectAll(root);
  final qualified = <_DirNode>[];
  for (final d in allDirs) {
    final total = d.isRoot ? sumBytes(d.files) : sumBytes(d.collectFiles());
    if (total > _preselectFolderMinBytes) qualified.add(d);
  }
  if (qualified.isEmpty && largest != null) qualified.add(largest);

  // 4) 只勾达标目录「本层直接包含」的有效媒体
  final selectedIdx = <int>{
    for (final d in qualified)
      for (final f in d.files)
        if (_isEffectiveMedia(f.path, f.size, minMediaBytes)) f.index,
  };

  final out = List<int>.filled(files.length, 0);
  var picked = 0;
  for (var i = 0; i < files.length; i++) {
    final rawIdx = files[i]['index'];
    final idx = (rawIdx is num) ? rawIdx.toInt() : i;
    if (selectedIdx.contains(idx)) {
      out[i] = 4;
      picked++;
    }
  }
  if (picked == 0) return List<int>.filled(files.length, 4);
  return out;
}

/// 文件面板：按文件夹层级勾选下载、设置优先级（跳过/低/正常/高）、播放视频。
/// [embedded] 为 true 时用于任务详情页标签内，不带底部弹层外壳。
///
/// [prepareMode]：磁力「准备下载」态。首屏所有文件夹缩回，只展开「数据量最大的
/// 最小单元文件夹」（一路下潜到叶子目录，连同祖先链）；默认全不选（0）。预选按
/// 文件夹逐层独立判断：内容超过 200MB 的文件夹达标，只勾它「本层直接包含」的
/// 媒体资源（视频/图片/音频），不进入子文件夹；子文件夹也要自己达标才会勾自己
/// 那层的媒体；文本/说明/网址等杂项一律不勾。全都不达标时退回勾选内容最大的
/// 最小单元文件夹（同样只取本层）。主按钮变为「开始下载」，应用成功后回调
/// [onApplied] 由外层决定是否关闭弹层/开始播放，而不是自动 Get.back。
/// 展开/勾选只做一次初始化，之后尊重用户的手动操作。
class LibtorrentFilesPanel extends StatefulWidget {
  final String hash;
  final String name;
  final bool embedded;
  final bool prepareMode;
  final bool preselectMedia;
  final int minMediaBytes;
  final void Function(List<int> selectedIndexes)? onApplied;
  /// 点文件右侧播放按钮时的回调：外层对话框可先关掉自己再打开播放器，
  /// 避免「对话框还没退、播放器已压栈」导致播放器关不掉/叠两层。
  /// 不传则直接走 controller.playFile（详情页内嵌时用）。
  final Future<void> Function(String hash, Map<String, dynamic> file)? onPlayFile;
  const LibtorrentFilesPanel({
    super.key,
    required this.hash,
    this.name = '',
    this.embedded = false,
    this.prepareMode = false,
    this.preselectMedia = false,
    this.minMediaBytes = 1024 * 1024,
    this.onApplied,
    this.onPlayFile,
  });

  @override
  State<LibtorrentFilesPanel> createState() => _LibtorrentFilesPanelState();
}

class _LibtorrentFilesPanelState extends State<LibtorrentFilesPanel> {
  final ctrl = LibtorrentController.instance;
  List<Map<String, dynamic>> _files = [];
  final Map<int, int> _priorities = {};
  List<_Row> _rows = [];
  /// 折叠的目录路径集合。树每次都会重建，所以展开状态必须按路径记住，
  /// 否则勾选一次文件就会把用户刚展开的目录全部弹回去。
  final Set<String> _collapsedPaths = {};
  bool _loading = true;
  bool _initialized = false;
  bool _initialExpansionApplied = false;
  bool _saving = false;
  Timer? _timer;

  @override
  void initState() {
    super.initState();
    _loadOnce();
    _timer = Timer.periodic(const Duration(seconds: 2), (_) {
      if (_files.isEmpty) _loadOnce(silent: true);
    });
  }

  @override
  void dispose() {
    _timer?.cancel();
    super.dispose();
  }

  Future<void> _loadOnce({bool silent = false}) async {
    try {
      final files = await ctrl.loadFiles(widget.hash, force: true);
      if (!mounted) return;
      if (files.isNotEmpty && !_initialized) {
        _priorities.clear();

        // 首屏：算出所有「最小单元文件夹」，找出数据量最大的那个只用于
        // 展开（连同祖先链）；预选则勾选所有内容超过 200MB 的单元，
        // 没有超过阈值的才回退勾选最大的单元。只做一次初始化。
        _files = files;
        final root = _buildTree();
        final units = <_DirNode>[];
        _collectUnitDirs(root, units);
        _DirNode? largest;
        var largestBytes = -1.0;
        for (final u in units) {
          final b = _unitBytes(u);
          if (b > largestBytes) {
            largest = u;
            largestBytes = b;
          }
        }
        if (!_initialExpansionApplied) {
          _applyInitialExpansion(root, largest);
          _initialExpansionApplied = true;
        }
        // 预选：整棵树的文件夹各自独立判断——内容 > 200MB 的文件夹达标注定；
        // 每个达标文件夹只勾它「本层直接包含」的媒体资源，不进入子文件夹；
        // 子文件夹要勾自己那层，也必须自己 > 200MB，不达标就不勾。
        // 没有任何文件夹达标时，退回勾选内容最大的最小单元文件夹（同样只取本层）。
        final allDirs = <_DirNode>[];
        _collectDirNodes(root, allDirs);
        final qualified = <_DirNode>[];
        for (final d in allDirs) {
          final total = d.isRoot ? _sumBytes(d.files) : _sumBytes(d.collectFiles());
          if (total > _preselectFolderMinBytes) qualified.add(d);
        }
        if (qualified.isEmpty && largest != null) qualified.add(largest);
        final preselectIndexes = <int>{
          for (final d in qualified) ...d.files.map((f) => f.index),
        };

        for (final f in files) {
          final idx = f['index'];
          if (idx is! int) continue;
          if (widget.prepareMode) {
            // 准备态：默认全不选；仅预选 >200MB 文件夹「本层直接包含」的
            // 媒体资源（视频/图片/音频且达到大小阈值），文本/说明/网址等
            // 杂项与子文件夹内容一律不勾。
            final path = (f['path'] ?? '').toString();
            final size = (f['size'] is num) ? (f['size'] as num) : 0;
            final select = widget.preselectMedia &&
                preselectIndexes.contains(idx) &&
                _isEffectiveMedia(path, size, widget.minMediaBytes);
            _priorities[idx] = select ? 4 : 0;
          } else {
            final prio = f['priority'];
            _priorities[idx] = (prio is num) ? prio.toInt() : 4;
          }
        }
        _initialized = true;
        _timer?.cancel();
      }
      setState(() {
        _files = files;
        _loading = false;
        _rebuildRows();
      });
    } catch (_) {
      if (!mounted) return;
      if (!silent) setState(() => _loading = false);
    }
  }

  // ---------------- tree ----------------

  /// 每次结构或展开状态变化后重建渲染行。目录统计依赖当前 _priorities，
  /// 所以勾选后也要重建，三态和计数才会跟着变。
  void _rebuildRows() {
    final root = _buildTree();
    final rows = <_Row>[];
    void walk(_DirNode d, int depth) {
      for (final child in d.dirs) {
        rows.add(_Row.dir(child, depth));
        if (child.expanded) walk(child, depth + 1);
      }
      for (final f in d.files) {
        rows.add(_Row.file(f, depth));
      }
    }

    walk(root, 0);
    _rows = rows;
  }

  _DirNode _buildTree() {
    final root = _DirNode(name: '', path: '');
    for (final f in _files) {
      final raw = (f['path'] ?? '').toString();
      final parts = raw
          .split(RegExp(r'[\\/]'))
          .where((e) => e.isNotEmpty)
          .toList();
      if (parts.isEmpty) continue;
      var cur = root;
      for (var i = 0; i < parts.length - 1; i++) {
        final seg = parts[i];
        final childPath = cur.isRoot ? seg : '${cur.path}/$seg';
        _DirNode? next;
        for (final d in cur.dirs) {
          if (d.name == seg) {
            next = d;
            break;
          }
        }
        if (next == null) {
          next = _DirNode(name: seg, path: childPath);
          next.expanded = !_collapsedPaths.contains(childPath);
          cur.dirs.add(next);
        }
        cur = next;
      }
      cur.files.add(_FileNode(
        name: parts.last,
        path: raw,
        index: (f['index'] as num?)?.toInt() ?? -1,
        size: (f['size'] is num) ? (f['size'] as num) : 0,
        downloaded: (f['downloaded'] is num) ? (f['downloaded'] as num) : 0,
      ));
    }
    return root;
  }

  /// 收集所有「最小单元文件夹」候选：
  /// - 没有子目录的叶子目录（含自有文件）；
  /// - 某层自身带直接文件、且直接文件字节数不小于最大子目录（典型如
  ///   电影.mkv 与 Subs/ 同级的单文件种子），该层本身就是最小单元；
  /// - 根节点（扁平种子，文件全在根）也视为一个单元。
  void _collectUnitDirs(_DirNode d, List<_DirNode> out) {
    if (d.dirs.isEmpty) {
      if (d.files.isNotEmpty) out.add(d);
      return;
    }
    final directBytes = _sumBytes(d.files);
    var maxChild = 0.0;
    for (final c in d.dirs) {
      final s = _sumBytes(c.collectFiles());
      if (s > maxChild) maxChild = s;
    }
    if (directBytes > 0 && directBytes >= maxChild) {
      out.add(d);
      return;
    }
    for (final c in d.dirs) {
      _collectUnitDirs(c, out);
    }
  }

  /// 单元自身的内容字节数（根节点只算直接文件，不算子孙）。
  double _unitBytes(_DirNode u) =>
      _sumBytes(u.isRoot ? u.files : u.collectFiles());

  /// 收集整棵树的全部目录（含根节点），用于逐层判定文件夹是否达到勾选阈值。
  void _collectDirNodes(_DirNode d, List<_DirNode> out) {
    out.add(d);
    for (final c in d.dirs) {
      _collectDirNodes(c, out);
    }
  }

  double _sumBytes(List<_FileNode> files) =>
      files.fold<num>(0, (a, f) => a + f.size).toDouble();

  /// 打开选择树时的初始展开状态：所有目录缩回，仅「数据量最大的那个
  /// 子文件夹」展开（连同它的祖先，保证它可见），其余全部缩回。
  void _applyInitialExpansion(_DirNode root, _DirNode? largest) {
    final all = <_DirNode>[];
    void collect(_DirNode d) {
      for (final c in d.dirs) {
        all.add(c);
        collect(c);
      }
    }
    collect(root);
    if (all.isEmpty) return;

    final keep = <String>{};
    if (largest != null) {
      final byPath = {for (final d in all) d.path: d};
      var cur = largest;
      while (true) {
        keep.add(cur.path);
        final i = cur.path.lastIndexOf('/');
        if (i < 0) break;
        final parent = byPath[cur.path.substring(0, i)];
        if (parent == null) break;
        cur = parent;
      }
    }
    _collapsedPaths
      ..clear()
      ..addAll(all.map((d) => d.path).where((p) => !keep.contains(p)));
  }

  // ---------------- selection ----------------

  bool _isSelected(_FileNode f) => (_priorities[f.index] ?? 0) > 0;

  int _selectedCount(Iterable<_FileNode> files) {
    var n = 0;
    for (final f in files) {
      if (_isSelected(f)) n++;
    }
    return n;
  }

  void _setAll(Iterable<_FileNode> files, bool selected) {
    for (final f in files) {
      if (f.index < 0) continue;
      _priorities[f.index] = selected ? 4 : 0;
    }
  }

  /// 目录三态：全选 true / 全不选 false / 部分 null。
  bool? _dirValue(_DirNode d) {
    final files = d.collectFiles();
    if (files.isEmpty) return false;
    final n = _selectedCount(files);
    if (n == 0) return false;
    if (n == files.length) return true;
    return null;
  }

  /// 顶部四类框选：整类已全选就整类取消，否则整类选上。
  /// 只改本地状态，不动服务端，方便随后手动去掉个别文件。
  void _bulkToggle(_BulkKind kind) {
    final files = _allFiles();
    final matched = <_FileNode>[];
    for (final f in files) {
      switch (kind) {
        case _BulkKind.video:
          if (_isVideoPath(f.path)) matched.add(f);
          break;
        case _BulkKind.image:
          if (_isImagePath(f.path)) matched.add(f);
          break;
        case _BulkKind.audio:
          if (_isAudioPath(f.path)) matched.add(f);
          break;
        case _BulkKind.all:
          matched.add(f);
          break;
      }
    }
    if (matched.isEmpty) {
      ToastUtil.show('libtorrent_bulk_none'.tr);
      return;
    }
    final allSelected = _selectedCount(matched) == matched.length;
    setState(() {
      _setAll(matched, !allSelected);
      _rebuildRows();
    });
  }

  /// 准备态快捷：一键全选「有效媒体」（视频/图片/音频且达到大小阈值），
  /// 同时把说明/网址/广告等垃圾文件保持为不选。
  void _selectEffectiveMedia() {
    final files = _allFiles();
    if (files.isEmpty) return;
    setState(() {
      for (final f in files) {
        if (f.index < 0) continue;
        _priorities[f.index] =
            _isEffectiveMedia(f.path, f.size, widget.minMediaBytes) ? 4 : 0;
      }
      _rebuildRows();
    });
  }

  /// 全量文件（含被折叠起来的）。选择状态按 index 记录，所以重建树不影响它。
  List<_FileNode> _allFiles() => _buildTree().collectFiles();

  void _setExpandedAll(bool expanded) {
    void walk(_DirNode d) {
      for (final c in d.dirs) {
        if (expanded) {
          _collapsedPaths.remove(c.path);
        } else {
          _collapsedPaths.add(c.path);
        }
        walk(c);
      }
    }

    setState(() {
      walk(_buildTree());
      _rebuildRows();
    });
  }

  Future<void> _apply() async {
    if (_saving) return;
    if (_files.isEmpty) {
      // 元数据还没就绪时点「开始下载」不能静默无反应，给出明确提示。
      ToastUtil.show('libtorrent_waiting_metadata'.tr);
      return;
    }
    setState(() => _saving = true);
    try {
      // 准备态下未显式设置的位默认 0（不下载），避免异常 index 的文件被误下。
      final list = List<int>.filled(_files.length, widget.prepareMode ? 0 : 4);
      for (var i = 0; i < _files.length; i++) {
        final idx = _files[i]['index'];
        if (idx is int) list[i] = _priorities[idx] ?? (widget.prepareMode ? 0 : 4);
      }
      final ok = await ctrl.setFilePriorities(widget.hash, list);
      if (!mounted) return;
      if (!ok) {
        ToastUtil.show('libtorrent_save_failed'.tr);
        return;
      }
      final files = await ctrl.loadFiles(widget.hash, force: true);
      if (!mounted) return;
      setState(() {
        _files = files;
        for (final f in files) {
          final idx = f['index'];
          final p = f['priority'];
          if (idx is int && p is num) _priorities[idx] = p.toInt();
        }
        _rebuildRows();
      });
      final selected = _priorities.values.where((v) => v > 0).length;
      ToastUtil.show('libtorrent_files_applied'.trParams({
        'selected': '$selected',
        'total': '${_files.length}',
      }));
      final selectedIndexes = <int>[
        for (final f in _files)
          if (f['index'] is int && (_priorities[f['index']] ?? 0) > 0)
            f['index'] as int,
      ];
      if (widget.onApplied != null) {
        widget.onApplied!(selectedIndexes);
      }
      // 准备态由外层回调决定关闭/开始播放，这里不自动收起；
      // 普通弹层模式下应用完直接收起，给出明确反馈；详情页内嵌时不能弹走页面。
      if (!widget.embedded && !widget.prepareMode) Get.back();
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  /// 点播放 = 只让这个文件进入下载并立刻打开播放器。
  /// 绝不再走「_apply → onApplied → 自动播放」那条链：否则下载按钮也会
  /// 顺带打开播放器，且两个 playFile 并发造成播放器叠加/关不掉。
  Future<void> _play(_FileNode f) async {
    if (f.index < 0) return;
    final t = ctrl.findTorrent(widget.hash);
    final copy = <String, dynamic>{
      'index': f.index,
      'path': f.path,
      'priority': 4,
      'size': f.size,
      if (t != null) 'infohash': t['infohash'],
    };
    if (!widget.embedded) Get.back();
    final handler = widget.onPlayFile ?? ctrl.playFile;
    await handler(widget.hash, copy);
  }

  // ---------------- build ----------------

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final content = Column(
      children: [
        if (_files.isNotEmpty) _bulkBar(theme),
        Expanded(
          child: _loading
              ? const Center(child: CircularProgressIndicator())
              : _files.isEmpty
                  ? _waitingMetadata(theme)
                  : RefreshIndicator(
                      onRefresh: () => _loadOnce(),
                      child: ListView.builder(
                        itemCount: _rows.length,
                        itemBuilder: (_, i) => _rowTile(_rows[i], theme),
                      ),
                    ),
        ),
        if (_files.isNotEmpty)
          Padding(
            padding: const EdgeInsets.only(top: 6),
            child: SizedBox(
              width: double.infinity,
              child: FilledButton.icon(
                onPressed: _saving ? null : _apply,
                icon: _saving
                    ? const SizedBox(
                        width: 16,
                        height: 16,
                        child: CircularProgressIndicator(strokeWidth: 2),
                      )
                    : const Icon(Icons.check),
                label: Text(widget.prepareMode
                    ? 'libtorrent_prepare_start'.tr
                    : 'libtorrent_apply_files'.tr),
              ),
            ),
          ),
      ],
    );
    if (widget.embedded) {
      return Padding(
        padding: const EdgeInsets.fromLTRB(12, 8, 12, 8),
        child: content,
      );
    }
    return content;
  }

  /// 顶部：四类快捷框选 + 展开/收起 + 已选计数。
  Widget _bulkBar(ThemeData theme) {
    final all = _allFiles();
    final selected = _selectedCount(all);
    Widget chip(_BulkKind kind, String labelKey, IconData icon, bool active) {
      return FilterChip(
        avatar: Icon(icon, size: 16),
        label: Text(labelKey.tr, style: const TextStyle(fontSize: 12)),
        selected: active,
        visualDensity: VisualDensity.compact,
        onSelected: (_) => _bulkToggle(kind),
      );
    }

    bool fully(_BulkKind kind) {
      final matched = <_FileNode>[];
      for (final f in all) {
        switch (kind) {
          case _BulkKind.video:
            if (_isVideoPath(f.path)) matched.add(f);
            break;
          case _BulkKind.image:
            if (_isImagePath(f.path)) matched.add(f);
            break;
          case _BulkKind.audio:
            if (_isAudioPath(f.path)) matched.add(f);
            break;
          case _BulkKind.all:
            matched.add(f);
            break;
        }
      }
      return matched.isNotEmpty && _selectedCount(matched) == matched.length;
    }

    return Padding(
      padding: const EdgeInsets.only(bottom: 2),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Wrap(
            spacing: 6,
            runSpacing: 2,
            crossAxisAlignment: WrapCrossAlignment.center,
            children: [
              chip(_BulkKind.video, 'libtorrent_bulk_video', Icons.movie_outlined,
                  fully(_BulkKind.video)),
              chip(_BulkKind.image, 'libtorrent_bulk_image', Icons.image_outlined,
                  fully(_BulkKind.image)),
              chip(_BulkKind.audio, 'libtorrent_bulk_audio',
                  Icons.music_note_outlined, fully(_BulkKind.audio)),
              chip(_BulkKind.all, 'libtorrent_select_all', Icons.select_all,
                  fully(_BulkKind.all)),
              if (widget.prepareMode)
                FilterChip(
                  avatar: const Icon(Icons.auto_awesome, size: 16),
                  label: Text('libtorrent_select_media'.tr,
                      style: const TextStyle(fontSize: 12)),
                  selected: false,
                  visualDensity: VisualDensity.compact,
                  onSelected: (_) => _selectEffectiveMedia(),
                ),
            ],
          ),
          Row(
            children: [
              TextButton.icon(
                onPressed: () => _setExpandedAll(true),
                icon: const Icon(Icons.unfold_more, size: 16),
                label: Text('libtorrent_expand_all'.tr,
                    style: const TextStyle(fontSize: 12)),
              ),
              TextButton.icon(
                onPressed: () => _setExpandedAll(false),
                icon: const Icon(Icons.unfold_less, size: 16),
                label: Text('libtorrent_collapse_all'.tr,
                    style: const TextStyle(fontSize: 12)),
              ),
              const Spacer(),
              Text('$selected/${all.length}',
                  style: theme.textTheme.bodySmall),
            ],
          ),
        ],
      ),
    );
  }

  Widget _waitingMetadata(ThemeData theme) {
    return Center(
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 24),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            const CircularProgressIndicator(),
            const SizedBox(height: 16),
            Text(
              'libtorrent_waiting_metadata'.tr,
              textAlign: TextAlign.center,
              style: const TextStyle(fontWeight: FontWeight.w500),
            ),
            const SizedBox(height: 6),
            Text(
              'libtorrent_metadata_hint'.tr,
              textAlign: TextAlign.center,
              style: theme.textTheme.bodySmall,
            ),
          ],
        ),
      ),
    );
  }

  Widget _rowTile(_Row row, ThemeData theme) {
    if (row.dir != null) return _dirTile(row.dir!, row.depth, theme);
    return _fileTile(row.file!, row.depth, theme);
  }

  /// 目录行：chevron 展开缩回，勾选框三态选中整个子树，缩进体现层级。
  Widget _dirTile(_DirNode d, int depth, ThemeData theme) {
    final value = _dirValue(d);
    final files = d.collectFiles();
    final selected = _selectedCount(files);
    final totalSize = files.fold<num>(0, (a, f) => a + f.size);
    return InkWell(
      onTap: () => setState(() {
        if (d.expanded) {
          _collapsedPaths.add(d.path);
        } else {
          _collapsedPaths.remove(d.path);
        }
        _rebuildRows();
      }),
      child: Padding(
        padding: EdgeInsets.only(left: 2.0 + depth * 14, top: 2, bottom: 2),
        child: Row(
          children: [
            Icon(
              d.expanded ? Icons.expand_more : Icons.chevron_right,
              size: 18,
              color: theme.colorScheme.onSurfaceVariant,
            ),
            Checkbox(
              value: value,
              tristate: true,
              visualDensity: VisualDensity.compact,
              onChanged: (_) => setState(() {
                _setAll(files, value != true);
                _rebuildRows();
              }),
            ),
            Icon(
              d.expanded ? Icons.folder_open : Icons.folder,
              size: 16,
              color: theme.colorScheme.primary,
            ),
            const SizedBox(width: 6),
            Expanded(
              child: Text(
                d.name,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: TextStyle(
                  fontSize: 13,
                  fontWeight: FontWeight.w600,
                  color: value == false
                      ? theme.colorScheme.onSurfaceVariant
                      : theme.colorScheme.onSurface,
                ),
              ),
            ),
            Text(
              '$selected/${files.length} · ${ltFmtSize(totalSize)}',
              style: theme.textTheme.bodySmall?.copyWith(fontSize: 10.5),
            ),
            const SizedBox(width: 4),
          ],
        ),
      ),
    );
  }

  Widget _fileTile(_FileNode f, int depth, ThemeData theme) {
    final percent = f.size > 0 ? (f.downloaded / f.size).clamp(0.0, 1.0) : 0.0;
    final isVideo = _isVideoPath(f.path);
    final prio = f.index >= 0 ? (_priorities[f.index] ?? 4) : 0;
    final checked = prio > 0;

    return Padding(
      // 文件比同级目录再多缩进一层，层级一眼能看出来。
      padding: EdgeInsets.only(left: 2.0 + depth * 14 + 22, top: 1, bottom: 1),
      child: Row(
        children: [
          SizedBox(
            width: 34,
            child: Checkbox(
              value: checked,
              visualDensity: VisualDensity.compact,
              onChanged: f.index < 0
                  ? null
                  : (v) => setState(() {
                        _priorities[f.index] = (v == true) ? 4 : 0;
                        _rebuildRows();
                      }),
            ),
          ),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  f.name,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(
                    fontSize: 12.5,
                    color: checked
                        ? theme.colorScheme.onSurface
                        : theme.colorScheme.onSurfaceVariant,
                  ),
                ),
                const SizedBox(height: 2),
                Row(
                  children: [
                    Expanded(
                      child: ClipRRect(
                        borderRadius: BorderRadius.circular(2),
                        child: LinearProgressIndicator(
                          value: percent,
                          minHeight: 2.5,
                        ),
                      ),
                    ),
                    const SizedBox(width: 6),
                    Text(
                      '${ltFmtSize(f.downloaded)} / ${ltFmtSize(f.size)}',
                      style: theme.textTheme.bodySmall?.copyWith(fontSize: 10),
                    ),
                  ],
                ),
              ],
            ),
          ),
          const SizedBox(width: 4),
          DropdownButton<int>(
            value: [0, 1, 4, 7].contains(prio) ? prio : 4,
            underline: const SizedBox.shrink(),
            isDense: true,
            style: TextStyle(fontSize: 11.5, color: theme.colorScheme.onSurface),
            items: const [0, 1, 4, 7]
                .map((v) => DropdownMenuItem(
                      value: v,
                      child: Text(v == 0
                          ? 'libtorrent_priority_skip'.tr
                          : v == 1
                              ? 'libtorrent_priority_low'.tr
                              : v == 7
                                  ? 'libtorrent_priority_high'.tr
                                  : 'libtorrent_priority_normal'.tr),
                    ))
                .toList(),
            onChanged: f.index < 0
                ? null
                : (v) => setState(() {
                      if (v != null) _priorities[f.index] = v;
                      _rebuildRows();
                    }),
          ),
          if (isVideo)
            IconButton(
              icon: const Icon(Icons.play_circle_outline, size: 18),
              tooltip: 'libtorrent_play'.tr,
              visualDensity: VisualDensity.compact,
              onPressed: () => _play(f),
            )
          else
            const SizedBox(width: 4),
        ],
      ),
    );
  }
}
