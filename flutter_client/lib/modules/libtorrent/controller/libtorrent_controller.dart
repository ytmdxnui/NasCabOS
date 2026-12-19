import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter/material.dart';
import 'package:get/get.dart';

import '../../../core/api/base_api_service.dart';
import '../../../core/routes/app_routes.dart';
import '../../../utils/toast_util.dart';
import '../service/libtorrent_api_service.dart';

enum LtStatusFilter { all, downloading, completed, seeding, paused, error, trash }

enum LtSort { addedDesc, addedAsc, name, speedDesc, progressDesc, sizeDesc, ratioDesc }

/// 任务所属引擎：BT 走 libtorrent；aria2 承载直链离线；eD2K 走 aMule。
/// 统一任务池把三者合并成一个列表，卡片/菜单按此分支渲染。
enum LtEngine { bt, aria2, ed2k }

LtEngine ltEngineOf(Map<String, dynamic> t) {
  switch ((t['_engine'] ?? 'bt').toString()) {
    case 'aria2':
      return LtEngine.aria2;
    case 'ed2k':
      return LtEngine.ed2k;
    default:
      return LtEngine.bt;
  }
}

/// 任务在各自引擎下的稳定 id：BT=infohash，aria2=gid，eD2K=hash。
String ltTaskId(Map<String, dynamic> t) {
  if (t['_id'] != null) return t['_id'].toString();
  switch (ltEngineOf(t)) {
    case LtEngine.bt:
      return (t['infohash'] ?? '').toString();
    case LtEngine.aria2:
      return (t['gid'] ?? '').toString();
    case LtEngine.ed2k:
      return (t['hash'] ?? '').toString();
  }
}

String ltTaskName(Map<String, dynamic> t) {
  final n = (t['name'] ?? '').toString().trim();
  return n.isNotEmpty ? n : ltTaskId(t);
}

bool ltTaskPaused(Map<String, dynamic> t) {
  switch (ltEngineOf(t)) {
    case LtEngine.bt:
      return t['paused'] == true;
    case LtEngine.aria2:
      return (t['status'] ?? '') == 'paused';
    case LtEngine.ed2k:
      final s = (t['status'] ?? '').toString();
      return s == 'paused' || s == 'stopped';
  }
}

bool ltTaskFinished(Map<String, dynamic> t) {
  switch (ltEngineOf(t)) {
    case LtEngine.bt:
      // awaiting_files = 元数据已到但用户还没选文件，不能算「已完成」。
      if (t['awaiting_files'] == true) return false;
      return t['finished'] == true ||
          t['state'] == 'seeding' ||
          t['seeding'] == true ||
          t['state'] == 'finished';
    case LtEngine.aria2:
      return (t['status'] ?? '') == 'complete';
    case LtEngine.ed2k:
      return (t['status'] ?? '') == 'completed';
  }
}

bool ltTaskSeeding(Map<String, dynamic> t) {
  if (ltEngineOf(t) != LtEngine.bt) return false;
  return t['state'] == 'seeding' ||
      (t['seeding'] == true && ltTaskFinished(t));
}

bool ltTaskError(Map<String, dynamic> t) {
  switch (ltEngineOf(t)) {
    case LtEngine.bt:
      return (t['error'] ?? '').toString().isNotEmpty;
    case LtEngine.aria2:
      return (t['status'] ?? '') == 'error';
    case LtEngine.ed2k:
      final s = (t['status'] ?? '').toString();
      return s == 'erroneous' || s == 'insufficient_disk';
  }
}

double ltTaskProgress(Map<String, dynamic> t) {
  final v = t['progress'];
  return (v is num) ? v.toDouble().clamp(0.0, 1.0) : 0.0;
}

double ltTaskDown(Map<String, dynamic> t) {
  final v = t['download_rate'];
  return (v is num) ? v.toDouble() : 0.0;
}

double ltTaskUp(Map<String, dynamic> t) {
  final v = t['upload_rate'];
  return (v is num) ? v.toDouble() : 0.0;
}

num ltTaskSize(Map<String, dynamic> t) {
  final v = t['total_size'];
  return (v is num) ? v : 0;
}

class LibtorrentController extends GetxController {
  static LibtorrentController get instance =>
      Get.isRegistered<LibtorrentController>()
          ? Get.find<LibtorrentController>()
          : Get.put(LibtorrentController());

  final _api = LibtorrentApiService.instance;

  final RxList<Map<String, dynamic>> torrents = <Map<String, dynamic>>[].obs;
  final RxList<Map<String, dynamic>> trash = <Map<String, dynamic>>[].obs;
  final RxList<Map<String, dynamic>> tags = <Map<String, dynamic>>[].obs;
  final RxMap<String, dynamic> stats = <String, dynamic>{}.obs;
  final RxMap<String, dynamic> portStatus = <String, dynamic>{}.obs;
  final RxMap<String, List<Map<String, dynamic>>> filesByHash =
      <String, List<Map<String, dynamic>>>{}.obs;
  final RxList<String> selectedHashes = <String>[].obs;
  final RxBool selectMode = false.obs;
  final RxBool loading = false.obs;
  final RxBool serviceRunning = false.obs;
  final RxBool operating = false.obs;
  final RxBool savingSettings = false.obs;
  final RxBool showingTrash = false.obs;
  final RxString errorText = ''.obs;
  final RxString searchQuery = ''.obs;
  final Rx<LtStatusFilter> statusFilter = LtStatusFilter.all.obs;
  final RxString selectedTag = ''.obs;
  final Rx<LtSort> sortBy = LtSort.addedDesc.obs;
  final RxInt viewMode = 0.obs; // 0 list / 1 grid
  final RxMap<String, dynamic> settings = <String, dynamic>{}.obs;
  final RxList<String> trackerCustom = <String>[].obs;
  final RxList<String> trackerDefaults = <String>[].obs;

  // ---------------- aria2 离线补源 ----------------
  final RxBool aria2Enabled = false.obs;
  final RxBool aria2Running = false.obs;
  final RxMap<String, dynamic> aria2Status = <String, dynamic>{}.obs;
  final RxList<Map<String, dynamic>> aria2Downloads =
      <Map<String, dynamic>>[].obs;
  /// 正在被 aria2 补源的 infohash 集合（用于任务列表打标记 / 菜单状态）。
  final RxSet<String> aria2OffloadedHashes = <String>{}.obs;
  final RxBool aria2Loading = false.obs;

  // ---------------- eD2K / Kad（aMule 引擎） ----------------
  final RxBool ed2kEnabled = false.obs;
  final RxBool ed2kRunning = false.obs;
  final RxMap<String, dynamic> ed2kStatus = <String, dynamic>{}.obs;
  final RxMap<String, dynamic> ed2kNetwork = <String, dynamic>{}.obs;
  final RxList<Map<String, dynamic>> ed2kDownloads = <Map<String, dynamic>>[].obs;
  final RxBool ed2kLoading = false.obs;
  final RxBool ed2kSearching = false.obs;
  final RxList<Map<String, dynamic>> ed2kSearchResults =
      <Map<String, dynamic>>[].obs;
  Timer? _ed2kPollTimer;
  Timer? _aria2PollTimer;

  Timer? _pollTimer;
  static const _pollInterval = Duration(seconds: 2);

  final Map<String, List<double>> _speedHistory = {};
  final Set<String> _finishedSeen = {};
  final Set<String> _errorSeen = {};
  /// 每个种子里「被点过播放」的文件 index。播放只下载这些文件：
  /// 点第一个只下第一个，后面点哪个就加哪个；要下全部请走「下载」或磁力管理器。
  final Map<String, Set<int>> _playedFileIndexes = {};
  bool _listInitialized = false;

  @override
  void onInit() {
    super.onInit();
    loadSettings();
    loadTags();
    refreshAll(showLoading: true);
    _pollTimer = Timer.periodic(_pollInterval, (_) => _pollStatus());
    // aria2 状态轮询频率低一些：它主要是开关状态 + 直链任务进度。
    _aria2PollTimer =
        Timer.periodic(const Duration(seconds: 4), (_) => _pollAria2());
    _pollAria2();
    // eD2K 也是低频轮询（P2P 进度变化相对慢）。
    _ed2kPollTimer =
        Timer.periodic(const Duration(seconds: 5), (_) => _pollEd2k());
    _pollEd2k();
  }

  @override
  void onClose() {
    _pollTimer?.cancel();
    _aria2PollTimer?.cancel();
    _ed2kPollTimer?.cancel();
    super.onClose();
  }

  // ---------------- settings ----------------

  Future<void> loadSettings() async {
    try {
      final res = await _api.getSettings();
      if (res.success && res.data is Map) {
        settings.assignAll(Map<String, dynamic>.from(res.data as Map));
      }
    } catch (_) {}
  }

  Future<bool> saveSettings(Map<String, dynamic> patch) async {
    savingSettings.value = true;
    try {
      final res = await _api.saveSettings(patch);
      if (res.success && res.data is Map) {
        final s = res.data!['settings'];
        if (s is Map) {
          settings.assignAll(Map<String, dynamic>.from(s));
        }
        ToastUtil.show('libtorrent_saved'.tr);
        await refreshAll();
        return true;
      }
      ToastUtil.show(res.message?.isNotEmpty == true
          ? res.message!
          : 'libtorrent_save_failed'.tr);
    } catch (e) {
      ToastUtil.show('${'libtorrent_save_failed'.tr}: $e');
    } finally {
      savingSettings.value = false;
    }
    return false;
  }

  // ---------------- data fetching ----------------

  Future<void> refreshAll({bool showLoading = false}) async {
    if (showLoading) loading.value = true;
    errorText.value = '';
    try {
      final st = await _api.getStatus();
      serviceRunning.value = _readBool(st.data, 'running');
      await Future.wait([_fetchList(), _fetchStats()]);
      if (showingTrash.value) await loadTrash();
    } catch (e) {
      errorText.value = e.toString();
    } finally {
      loading.value = false;
    }
  }

  Future<void> _fetchList() async {
    final list = await _api.listTorrents();
    if (!list.success) return;
    final data = list.data;
    List raw = const [];
    if (data is List) {
      raw = data;
    } else if (data is Map && data['torrents'] is List) {
      raw = data['torrents'] as List;
    }
    final next = raw
        .map((e) => Map<String, dynamic>.from(e as Map))
        .where((t) => t['infohash'] != null)
        .toList();
    final first = !_listInitialized;
    for (final t in next) {
      final hash = (t['infohash'] ?? '').toString();
      final down = (t['download_rate'] is num) ? (t['download_rate'] as num).toDouble() : 0.0;
      final hist = _speedHistory.putIfAbsent(hash, () => <double>[]);
      hist.add(down);
      if (hist.length > 150) hist.removeAt(0);

      final finished = _isFinished(t);
      if (finished) {
        if (!first && !_finishedSeen.contains(hash)) {
          _notify('libtorrent_notify_completed'.tr,
              _displayName(t), error: false);
        }
        _finishedSeen.add(hash);
      } else {
        _finishedSeen.remove(hash);
      }

      final err = (t['error'] ?? '').toString();
      if (err.isNotEmpty) {
        if (!first && !_errorSeen.contains(hash)) {
          _notify('libtorrent_notify_error'.tr, '${_displayName(t)}: $err',
              error: true);
        }
        _errorSeen.add(hash);
      } else {
        _errorSeen.remove(hash);
      }
    }
    _listInitialized = true;
    torrents.value = next;
    // prune selection of removed torrents
    final alive = next.map((t) => t['infohash'].toString()).toSet();
    selectedHashes.removeWhere((h) => !alive.contains(h));
  }

  Future<void> _fetchStats() async {
    final res = await _api.getStats();
    if (res.success && res.data is Map) {
      stats.assignAll(Map<String, dynamic>.from(res.data!));
    }
  }

  Future<void> _pollStatus() async {
    try {
      if (!serviceRunning.value) {
        final st = await _api.getStatus();
        final running = _readBool(st.data, 'running');
        serviceRunning.value = running;
        if (!running) return;
      }
      await Future.wait([_fetchList(), _fetchStats()]);
    } catch (_) {}
  }

  static bool _readBool(Map<String, dynamic>? data, String key) {
    if (data == null) return false;
    final v = data[key];
    if (v is bool) return v;
    if (v is Map) return _readBool(Map<String, dynamic>.from(v), key);
    return false;
  }

  static String _displayName(Map<String, dynamic> t) {
    final name = (t['name'] ?? '').toString().trim();
    return name.isNotEmpty ? name : (t['infohash'] ?? '').toString();
  }

  static bool _isFinished(Map<String, dynamic> t) {
    // awaiting_files = 元数据已到但用户还没选文件，libtorrent 会把它算成
    // "想下的都下完了"，这里必须排除，否则磁力一添加就归进"已完成"。
    if (t['awaiting_files'] == true) return false;
    return t['finished'] == true ||
        t['state'] == 'seeding' ||
        t['seeding'] == true ||
        t['state'] == 'finished';
  }

  static bool _isPaused(Map<String, dynamic> t) => t['paused'] == true;
  static bool _hasError(Map<String, dynamic> t) =>
      (t['error'] ?? '').toString().isNotEmpty;

  // ---------------- 统一任务池 ----------------

  /// 统一任务池：BT + aria2 直链 + eD2K 合并为一个列表。
  /// 每个任务注入 `_engine`（bt/aria2/ed2k）与 `_id`（稳定 id），卡片/菜单按此分支。
  /// aria2 只纳入「直链下载」；BT 补源任务单独走离线补源池（aria2OffloadedHashes），不进主池。
  /// 未启用的引擎不贡献任务；同时把各引擎字段归一化（total_size/progress/download_rate），
  /// 卡片统一读取，非 BT 任务缺的字段留空。
  List<Map<String, dynamic>> get allTasks {
    final out = <Map<String, dynamic>>[];
    for (final t in torrents) {
      final m = Map<String, dynamic>.from(t);
      m['_engine'] = 'bt';
      m['_id'] = (t['infohash'] ?? '').toString();
      out.add(m);
    }
    if (aria2Enabled.value) {
      for (final d in aria2Downloads) {
        final m = Map<String, dynamic>.from(d);
        m['_engine'] = 'aria2';
        m['_id'] = (d['gid'] ?? '').toString();
        final total = (d['total'] is num) ? (d['total'] as num).toDouble() : 0.0;
        final completed =
            (d['completed'] is num) ? (d['completed'] as num).toDouble() : 0.0;
        m['total_size'] = total;
        m['progress'] = total > 0 ? (completed / total).clamp(0.0, 1.0) : 0.0;
        m['download_rate'] = d['speed'];
        // 通用操作（复制链接/复制保存路径/打开目录）复用 BT 的字段命名，
        // 让菜单/卡片对三种引擎一视同仁。aria2：url=原始直链，path=完整文件路径，
        // save_path=所在目录（优先取文件路径的目录，其次 tellStatus 的 dir）。
        final filePath = (d['path'] ?? '').toString();
        m['url'] = (d['url'] ?? '').toString();
        m['file_path'] = filePath;
        m['save_path'] = filePath.isNotEmpty
            ? _dirname(filePath)
            : (d['dir'] ?? '').toString();
        out.add(m);
      }
    }
    if (ed2kEnabled.value) {
      for (final d in ed2kDownloads) {
        final m = Map<String, dynamic>.from(d);
        m['_engine'] = 'ed2k';
        m['_id'] = (d['hash'] ?? '').toString();
        final pct =
            (d['percent'] is num) ? (d['percent'] as num).toDouble() : 0.0;
        m['progress'] = (pct / 100).clamp(0.0, 1.0);
        m['download_rate'] = d['speed'];
        m['total_size'] = d['size'];
        // 电驴：url=ed2k 链接，save_path=完成目录（aMule Incoming）。
        m['url'] = (d['ed2k_link'] ?? '').toString();
        m['save_path'] = ed2kIncomingDir;
        out.add(m);
      }
    }
    return out;
  }

  /// eD2K 完成目录：优先用设置里的 ed2k_incoming_dir，否则 aMule root_dir/Incoming。
  String get ed2kIncomingDir {
    final settings = ed2kStatus['settings'];
    final custom = settings is Map
        ? (settings['ed2k_incoming_dir'] ?? '').toString().trim()
        : '';
    if (custom.isNotEmpty) return custom;
    final st = ed2kStatus['status'];
    final root = st is Map ? (st['root_dir'] ?? '').toString() : '';
    if (root.isEmpty) return '';
    final sep = root.contains('\\') ? '\\' : '/';
    return '$root${root.endsWith(sep) ? '' : sep}Incoming';
  }

  static String _dirname(String p) {
    final s = p.replaceAll('\\', '/');
    final i = s.lastIndexOf('/');
    if (i <= 0) return p;
    // 还原为原始分隔符风格，Windows 路径用反斜杠。
    final dir = s.substring(0, i);
    return p.contains('\\') ? dir.replaceAll('/', '\\') : dir;
  }

  bool matchesFilter(Map<String, dynamic> t, LtStatusFilter f) {
    switch (f) {
      case LtStatusFilter.all:
        return true;
      case LtStatusFilter.downloading:
        return !ltTaskFinished(t) && !ltTaskPaused(t) && !ltTaskError(t);
      case LtStatusFilter.completed:
        return ltTaskFinished(t);
      case LtStatusFilter.seeding:
        return ltTaskSeeding(t);
      case LtStatusFilter.paused:
        return ltTaskPaused(t);
      case LtStatusFilter.error:
        return ltTaskError(t);
      case LtStatusFilter.trash:
        return false;
    }
  }

  int countFor(LtStatusFilter f) {
    if (f == LtStatusFilter.trash) {
      final n = stats['trash_count'];
      return n is num ? n.toInt() : trash.length;
    }
    return allTasks.where((t) => matchesFilter(t, f)).length;
  }

  int countForTag(String tag) {
    return allTasks
        .where((t) => ((t['tags'] as List?) ?? const []).contains(tag))
        .length;
  }

  /// 主任务池当前可见任务（已按筛选/标签/搜索过滤并排序）。
  List<Map<String, dynamic>> get visibleTorrents {
    final q = searchQuery.value.trim().toLowerCase();
    final tag = selectedTag.value;
    final list = allTasks.where((t) {
      if (!matchesFilter(t, statusFilter.value)) return false;
      if (tag.isNotEmpty) {
        final tags = (t['tags'] as List?) ?? const [];
        if (!tags.contains(tag)) return false;
      }
      if (q.isNotEmpty) {
        final name = (t['name'] ?? '').toString().toLowerCase();
        final id = ltTaskId(t).toLowerCase();
        if (!name.contains(q) && !id.contains(q)) return false;
      }
      return true;
    }).toList();

    double numOf(dynamic v) => v is num ? v.toDouble() : 0.0;

    list.sort((a, b) {
      switch (sortBy.value) {
        case LtSort.addedDesc:
          return numOf(b['added_at']).compareTo(numOf(a['added_at']));
        case LtSort.addedAsc:
          return numOf(a['added_at']).compareTo(numOf(b['added_at']));
        case LtSort.name:
          return ltTaskName(a)
              .toLowerCase()
              .compareTo(ltTaskName(b).toLowerCase());
        case LtSort.speedDesc:
          return numOf(b['download_rate']).compareTo(numOf(a['download_rate']));
        case LtSort.progressDesc:
          return numOf(b['progress']).compareTo(numOf(a['progress']));
        case LtSort.sizeDesc:
          return numOf(b['total_size']).compareTo(numOf(a['total_size']));
        case LtSort.ratioDesc:
          return numOf(b['ratio']).compareTo(numOf(a['ratio']));
      }
    });
    return list;
  }

  Map<String, dynamic>? findTorrent(String hash) {
    for (final t in torrents) {
      if (t['infohash'] == hash) return t;
    }
    return null;
  }

  List<double> historyFor(String hash) =>
      List<double>.unmodifiable(_speedHistory[hash] ?? const <double>[]);

  Color tagColor(String name) {
    for (final t in tags) {
      if (t['name'] == name) {
        final hex = (t['color'] ?? '').toString().replaceAll('#', '');
        if (hex.length == 6) {
          final v = int.tryParse('FF$hex', radix: 16);
          if (v != null) return Color(v);
        }
      }
    }
    const palette = [
      Color(0xFF4CAF50),
      Color(0xFF2196F3),
      Color(0xFFFF9800),
      Color(0xFF9C27B0),
      Color(0xFFE91E63),
      Color(0xFF00BCD4),
    ];
    return palette[name.hashCode.abs() % palette.length];
  }

  // ---------------- totals ----------------

  double get totalDownloadRate {
    var sum = 0.0;
    for (final t in allTasks) {
      sum += ltTaskDown(t);
    }
    return sum;
  }

  double get totalUploadRate {
    var sum = 0.0;
    for (final t in allTasks) {
      sum += ltTaskUp(t);
    }
    return sum;
  }

  // ---------------- notifications ----------------

  void _notify(String title, String message, {bool error = false}) {
    if (settings['notify_completed'] == false && !error) return;
    if (Get.key.currentContext == null) return;
    try {
      Get.rawSnackbar(
        titleText: Text(
          title,
          style: TextStyle(
            fontWeight: FontWeight.w600,
            color: error ? Colors.white : null,
          ),
        ),
        messageText: Text(
          message,
          maxLines: 2,
          overflow: TextOverflow.ellipsis,
          style: TextStyle(
            fontSize: 12,
            color: error ? Colors.white70 : null,
          ),
        ),
        snackPosition: SnackPosition.TOP,
        margin: const EdgeInsets.all(12),
        borderRadius: 10,
        maxWidth: 420,
        duration: const Duration(seconds: 4),
        backgroundColor: error ? Colors.red.shade700 : Colors.transparent,
        icon: Icon(
          error ? Icons.error_outline : Icons.check_circle_outline,
          color: error ? Colors.white : Colors.green,
        ),
        isDismissible: true,
      );
    } catch (_) {}
  }

  // ---------------- service ----------------

  Future<void> startService() async {
    operating.value = true;
    try {
      final res = await _api.startService();
      if (res.success && res.data?['ok'] == true) {
        ToastUtil.show('libtorrent_started'.tr);
        await refreshAll();
      } else {
        ToastUtil.show('libtorrent_start_failed'.tr);
      }
    } catch (e) {
      ToastUtil.show('$e');
    } finally {
      operating.value = false;
    }
  }

  Future<void> stopService() async {
    operating.value = true;
    try {
      final res = await _api.stopService();
      if (res.success) {
        ToastUtil.show('libtorrent_stopped'.tr);
        await refreshAll();
      }
    } catch (e) {
      ToastUtil.show('$e');
    } finally {
      operating.value = false;
    }
  }

  // ---------------- adding ----------------

  Future<Map<String, dynamic>?> addSource(
    String source, {
    bool paused = false,
    bool sequential = false,
    String? saveDir,
    List<String> tags = const [],
    bool metadataOnly = false,
  }) async {
    final s = source.trim();
    if (s.isEmpty) return null;
    operating.value = true;
    try {
      final res = await _api.addByUrl(
        s,
        paused: paused,
        sequential: sequential,
        saveDir: saveDir,
        tags: tags,
        metadataOnly: metadataOnly,
      );
      return _handleAddResult(res);
    } catch (e) {
      ToastUtil.show('libtorrent_add_failed'.tr + ': $e');
      return null;
    } finally {
      operating.value = false;
    }
  }

  /// aria2 直取元数据（磁力 bt-metadata-only / .torrent 直链）→ 注入 libtorrent。
  /// 返回 infohash；aria2 未启用/直取失败时返回 null，由调用方回退 DHT 慢路径。
  /// 内部不弹 toast，避免失败时误报「添加失败」。
  Future<String?> addSourceViaAria2(
    String url, {
    String? infohash,
    String? saveDir,
  }) async {
    try {
      final res = await _api.aria2TorrentAdd(
        url,
        infohash: infohash,
        saveDir: saveDir,
        metadataOnly: true,
      );
      final data = res.data;
      if (res.success && data != null && data['ok'] == true) {
        final h = (data['infohash'] ?? '').toString();
        if (h.isNotEmpty) {
          unawaited(refreshAll());
          return h;
        }
      }
    } catch (_) {}
    return null;
  }

  Future<Map<String, dynamic>?> addSources(
    List<String> sources, {
    bool paused = false,
    bool sequential = false,
    String? saveDir,
    List<String> tags = const [],
    bool metadataOnly = false,
  }) async {
    final list = sources
        .map((e) => e.trim())
        .where((e) => e.isNotEmpty)
        .toList();
    if (list.isEmpty) return null;
    operating.value = true;
    try {
      final res = await _api.addSources(
        list,
        paused: paused,
        sequential: sequential,
        saveDir: saveDir,
        tags: tags,
        metadataOnly: metadataOnly,
      );
      final data = res.data;
      if (res.success && data != null) {
        final added = data['added'] ?? 0;
        final failed = data['failed'] ?? 0;
        if (list.length == 1 && added == 1) {
          ToastUtil.show('libtorrent_added'.tr);
        } else {
          ToastUtil.show('${'libtorrent_batch_result'.tr}: +$added / -$failed');
        }
        // 只补一次轻量列表拉取（本地接口，通常几毫秒），保证弹窗关闭时列表里已经有新任务；
        // 统计等重数据放后台，避免引擎冷启动时把弹窗卡住十几秒。
        try {
          await _fetchList();
          serviceRunning.value = true;
        } catch (_) {}
        unawaited(_fetchStats());
        return data;
      }
      final msg = (res.message?.isNotEmpty == true) ? res.message! : '';
      ToastUtil.show('libtorrent_add_failed'.tr + (msg.isNotEmpty ? ': $msg' : ''));
      return null;
    } catch (e) {
      ToastUtil.show('libtorrent_add_failed'.tr + ': $e');
      return null;
    } finally {
      operating.value = false;
    }
  }

  Future<Map<String, dynamic>?> addTorrentBytes(
    Uint8List bytes, {
    bool paused = false,
    bool sequential = false,
    String? saveDir,
    List<String> tags = const [],
    bool metadataOnly = false,
  }) async {
    operating.value = true;
    try {
      final res = await _api.addByBase64(
        base64Encode(bytes),
        paused: paused,
        sequential: sequential,
        saveDir: saveDir,
        tags: tags,
        metadataOnly: metadataOnly,
      );
      return _handleAddResult(res);
    } catch (e) {
      ToastUtil.show('libtorrent_add_failed'.tr + ': $e');
      return null;
    } finally {
      operating.value = false;
    }
  }

  Map<String, dynamic>? _handleAddResult(ApiResponse<Map<String, dynamic>> res) {
    final data = res.data;
    if (res.success && data != null && data['ok'] == true) {
      ToastUtil.show('libtorrent_added'.tr);
      refreshAll();
      return data;
    }
    final err = data != null ? (data['error'] ?? '') : '';
    final msg = (res.message != null && res.message!.isNotEmpty)
        ? res.message!
        : '$err';
    ToastUtil.show('libtorrent_add_failed'.tr +
        (msg.isNotEmpty && msg != 'null' ? ': $msg' : ''));
    return null;
  }

  // ---------------- per-task actions ----------------

  Future<bool> pause(String hash) async {
    final res = await _api.pause(hash);
    final ok = res.success;
    if (ok) await refreshAll();
    return ok;
  }

  Future<bool> resume(String hash) async {
    final res = await _api.resume(hash);
    final ok = res.success;
    if (ok) await refreshAll();
    return ok;
  }

  Future<void> togglePause(String hash) async {
    final t = findTorrent(hash);
    if (t == null) return;
    if (_isPaused(t)) {
      await resume(hash);
    } else {
      await pause(hash);
    }
  }

  /// 统一任务卡片上的暂停/恢复：按引擎分发到对应接口。
  Future<void> toggleTaskPause(Map<String, dynamic> t) async {
    final paused = ltTaskPaused(t);
    switch (ltEngineOf(t)) {
      case LtEngine.bt:
        await togglePause((t['infohash'] ?? '').toString());
        break;
      case LtEngine.aria2:
        await aria2DownloadAction(
            (t['gid'] ?? '').toString(), paused ? 'resume' : 'pause');
        break;
      case LtEngine.ed2k:
        await ed2kDownloadAction(
            (t['hash'] ?? '').toString(), paused ? 'resume' : 'pause');
        break;
    }
  }

  Future<void> pauseAll() async {
    final res = await _api.pauseAll();
    if (res.success) {
      ToastUtil.show('libtorrent_paused_all'.tr);
      await refreshAll();
    }
  }

  Future<void> resumeAll() async {
    final res = await _api.resumeAll();
    if (res.success) {
      ToastUtil.show('libtorrent_resumed_all'.tr);
      await refreshAll();
    }
  }

  Future<void> remove(
    String hash, {
    bool deleteFiles = false,
    bool toTrash = false,
  }) async {
    if (toTrash) {
      final res = await _api.trash(hash);
      if (res.success) {
        filesByHash.remove(hash);
        _speedHistory.remove(hash);
        torrents.removeWhere((t) => t['infohash'] == hash);
        selectedHashes.remove(hash);
        ToastUtil.show('libtorrent_moved_to_trash'.tr);
        await refreshAll();
        if (showingTrash.value) await loadTrash();
      }
      return;
    }
    final res = await _api.remove(hash, deleteFiles: deleteFiles);
    if (res.success) {
      filesByHash.remove(hash);
      _speedHistory.remove(hash);
      selectedHashes.remove(hash);
      await refreshAll();
    }
  }

  Future<void> setSequential(String hash, bool sequential) async {
    final res = await _api.setSequential(hash, sequential);
    if (res.success && res.data?['ok'] == true) {
      ToastUtil.show(sequential
          ? 'libtorrent_sequential_on'.tr
          : 'libtorrent_sequential_off'.tr);
      await refreshAll();
    }
  }

  Future<void> reannounce(String hash) async {
    final res = await _api.trackerAction(hash: hash, action: 'reannounce');
    if (res.success && res.data?['ok'] == true) {
      ToastUtil.show('libtorrent_reannounced'.tr);
    }
  }

  // ---------------- tags ----------------

  Future<void> loadTags() async {
    try {
      final res = await _api.getTags();
      final data = res.data;
      if (data is List) {
        tags.value = data.map((e) => Map<String, dynamic>.from(e as Map)).toList();
      }
    } catch (_) {}
  }

  Future<void> setTaskTags(String hash, List<String> nextTags) async {
    final res = await _api.updateTaskMeta(hash, tags: nextTags);
    if (res.success) {
      final idx = torrents.indexWhere((t) => t['infohash'] == hash);
      if (idx >= 0) {
        final copy = Map<String, dynamic>.from(torrents[idx]);
        copy['tags'] = nextTags;
        torrents[idx] = copy;
      }
      await loadTags();
    }
  }

  Future<bool> createTag(String name) async {
    final res = await _api.tagAction(action: 'add', name: name.trim());
    if (res.success) {
      await loadTags();
      return true;
    }
    ToastUtil.show('libtorrent_save_failed'.tr);
    return false;
  }

  Future<void> renameTag(String oldName, String newName) async {
    final res = await _api.tagAction(action: 'rename', name: oldName, newName: newName.trim());
    if (res.success) {
      await loadTags();
      if (selectedTag.value == oldName) selectedTag.value = newName.trim();
      await refreshAll();
    }
  }

  Future<void> deleteTag(String name) async {
    final res = await _api.tagAction(action: 'delete', name: name);
    if (res.success) {
      if (selectedTag.value == name) selectedTag.value = '';
      await loadTags();
      await refreshAll();
    }
  }

  // ---------------- tracker list ----------------

  Future<void> loadTrackerList() async {
    try {
      final res = await _api.getTrackerList();
      final data = res.data;
      if (data != null) {
        trackerCustom.value =
            ((data['custom_trackers'] as List?) ?? const [])
                .map((e) => e.toString())
                .toList();
        trackerDefaults.value =
            ((data['defaults'] as List?) ?? const [])
                .map((e) => e.toString())
                .toList();
      }
    } catch (_) {}
  }

  Future<bool> trackerListAction(String action, {String? url}) async {
    final res = await _api.trackerListAction(action: action, url: url);
    if (!res.success) {
      ToastUtil.show('libtorrent_save_failed'.tr);
      return false;
    }
    final data = res.data;
    if (data != null) {
      trackerCustom.value = ((data['custom_trackers'] as List?) ?? const [])
          .map((e) => e.toString())
          .toList();
    }
    return true;
  }

  Future<void> applyTrackersToAll() async {
    final res = await _api.applyTrackers();
    if (!res.success) {
      ToastUtil.show('libtorrent_save_failed'.tr);
      return;
    }
    final d = res.data ?? const {};

    ToastUtil.show('libtorrent_tracker_applied'.trParams({
      'tasks': '${d['torrents'] ?? 0}',
      'trackers': '${d['trackers'] ?? 0}',
    }));
  }

  // ---------------- trash ----------------

  Future<void> loadTrash() async {
    try {
      final res = await _api.listTrash();
      final data = res.data;
      if (data is List) {
        trash.value = data.map((e) => Map<String, dynamic>.from(e as Map)).toList();
      }
    } catch (_) {}
  }

  Future<void> restoreFromTrash(String hash) async {
    final res = await _api.restoreTrash(hash);
    if (res.success) {
      ToastUtil.show('libtorrent_restored'.tr);
      await loadTrash();
      await refreshAll();
    } else {
      final msg = res.message ?? '';
      ToastUtil.show(msg.contains('no_source')
          ? 'libtorrent_restore_no_source'.tr
          : 'libtorrent_restore_failed'.tr);
      await loadTrash();
    }
  }

  Future<void> removeTrashRecord(String hash) async {
    final res = await _api.removeTrash(hash);
    if (res.success) {
      trash.removeWhere((t) => t['hash'] == hash);
      await loadTrash();
      await _fetchStats();
    }
  }

  Future<void> emptyTrash() async {
    final res = await _api.emptyTrash();
    if (res.success) {
      trash.clear();
      ToastUtil.show('libtorrent_trash_emptied'.tr);
      await refreshAll();
    }
  }

  // ---------------- batch selection ----------------

  bool isSelected(String hash) => selectedHashes.contains(hash);

  void toggleSelect(String hash) {
    if (selectedHashes.contains(hash)) {
      selectedHashes.remove(hash);
    } else {
      selectedHashes.add(hash);
    }
  }

  void clearSelection() {
    selectedHashes.clear();
    selectMode.value = false;
  }

  void toggleSelectMode() {
    if (selectMode.value) {
      clearSelection();
    } else {
      selectMode.value = true;
    }
  }

  Future<void> batchPause() async {
    for (final h in selectedHashes.toList()) {
      await _api.pause(h);
    }
    clearSelection();
    await refreshAll();
  }

  Future<void> batchResume() async {
    for (final h in selectedHashes.toList()) {
      await _api.resume(h);
    }
    clearSelection();
    await refreshAll();
  }

  Future<void> batchTrash() async {
    for (final h in selectedHashes.toList()) {
      await _api.trash(h);
      torrents.removeWhere((t) => t['infohash'] == h);
    }
    clearSelection();
    ToastUtil.show('libtorrent_moved_to_trash'.tr);
    await refreshAll();
  }

  // ---------------- files & streaming ----------------

  Future<List<Map<String, dynamic>>> loadFiles(String hash,
      {bool force = false}) async {
    if (!force && filesByHash.containsKey(hash)) {
      return filesByHash[hash]!;
    }
    final res = await _api.getFiles(hash);
    var result = <Map<String, dynamic>>[];
    final data = res.data;
    final raw = data is Map ? data['files'] : (data is List ? data : null);
    if (raw is List) {
      result = raw.map((e) => Map<String, dynamic>.from(e as Map)).toList();
    }
    filesByHash[hash] = result;
    return result;
  }

  Future<bool> setSelectedFiles(String hash, List<int> selected) async {
    final res = await _api.setPriorities(hash, selected);
    final ok = res.success && res.data is Map && res.data!['ok'] == true;
    if (ok) {
      ToastUtil.show('libtorrent_files_applied'.tr);
      await loadFiles(hash, force: true);
      await refreshAll();
    } else {
      ToastUtil.show('libtorrent_save_failed'.tr);
    }
    return ok;
  }

  Future<bool> setFilePriorities(String hash, List<int> priorities) async {
    final res = await _api.setFilePriorities(hash, priorities);
    final ok = res.success && res.data is Map && res.data!['ok'] == true;
    if (ok) {
      ToastUtil.show('libtorrent_files_applied'.tr);
      await loadFiles(hash, force: true);
      await refreshAll();
    } else {
      ToastUtil.show('libtorrent_save_failed'.tr);
    }
    return ok;
  }

  // ---------------- trackers / peers / diagnostics ----------------

  Future<List<Map<String, dynamic>>> loadTrackers(String hash) async {
    try {
      final res = await _api.getTrackers(hash);
      final data = res.data;
      final raw = data is Map ? data['trackers'] : (data is List ? data : null);
      if (raw is List) {
        return raw.map((e) => Map<String, dynamic>.from(e as Map)).toList();
      }
    } catch (_) {}
    return [];
  }

  Future<bool> addTracker(String hash, String url) async {
    final res = await _api.trackerAction(hash: hash, action: 'add', url: url.trim());
    final ok = res.success && res.data is Map && res.data!['ok'] == true;
    if (ok) ToastUtil.show('libtorrent_tracker_added'.tr);
    return ok;
  }

  Future<bool> removeTracker(String hash, String url) async {
    final res = await _api.trackerAction(hash: hash, action: 'remove', url: url);
    return res.success && res.data is Map && res.data!['ok'] == true;
  }

  Future<List<Map<String, dynamic>>> loadPeers(String hash) async {
    try {
      final res = await _api.getPeers(hash);
      final data = res.data;
      final raw = data is Map ? data['peers'] : (data is List ? data : null);
      if (raw is List) {
        return raw.map((e) => Map<String, dynamic>.from(e as Map)).toList();
      }
    } catch (_) {}
    return [];
  }

  Future<Map<String, dynamic>?> runPortCheck({bool force = false}) async {
    try {
      final res = await _api.portCheck(force: force);
      if (res.success && res.data is Map) {
        portStatus.assignAll(Map<String, dynamic>.from(res.data!));
        return Map<String, dynamic>.from(res.data!);
      }
    } catch (_) {}
    return null;
  }

  // ---------------- aria2 离线补源 / 直链下载 ----------------

  Future<void> _pollAria2() async {
    try {
      await refreshAria2Status();
      if (aria2Enabled.value) await loadAria2Downloads();
    } catch (_) {}
  }

  Future<void> refreshAria2Status() async {
    try {
      final res = await _api.getAria2Status();
      if (res.success && res.data is Map) {
        final d = Map<String, dynamic>.from(res.data as Map);
        aria2Enabled.value = d['enabled'] == true;
        aria2Running.value = d['running'] == true;
        aria2Status.assignAll(d);
        final st = d['status'];
        if (st is Map && st['tasks'] is List) {
          final hashes = (st['tasks'] as List)
              .map((e) => (e is Map ? (e['infohash'] ?? '').toString() : ''))
              .where((h) => h.isNotEmpty)
              .toSet();
          aria2OffloadedHashes.assignAll(hashes);
        }
      }
    } catch (_) {}
  }

  Future<void> loadAria2Downloads() async {
    try {
      final res = await _api.listAria2Downloads();
      final data = res.data;
      if (data is Map && data['downloads'] is List) {
        aria2Downloads.value = (data['downloads'] as List)
            .map((e) => Map<String, dynamic>.from(e as Map))
            .toList();
      } else if (data is List) {
        aria2Downloads.value = data
            .map((e) => Map<String, dynamic>.from(e as Map))
            .toList();
      }
    } catch (_) {}
  }

  Future<void> refreshAria2() async {
    aria2Loading.value = true;
    try {
      await refreshAria2Status();
      await loadAria2Downloads();
    } finally {
      aria2Loading.value = false;
    }
  }

  bool isAria2Offloaded(String hash) => aria2OffloadedHashes.contains(hash);

  /// 某 BT 补源任务的 aria2 实时快照（速度/进度），用于在补源池/任务卡展示。
  /// 数据来自 aria2Status 轮询返回的 status.tasks（含 speed/total/completed）。
  Map<String, dynamic>? aria2OffloadInfo(String hash) {
    final st = aria2Status['status'];
    if (st is Map && st['tasks'] is List) {
      for (final e in (st['tasks'] as List)) {
        if (e is Map && (e['infohash'] ?? '').toString() == hash) {
          return Map<String, dynamic>.from(e);
        }
      }
    }
    return null;
  }

  /// 统一任务卡片的「删除」：按引擎分发；BT 走回收站，aria2/eD2K 直接移除任务。
  Future<void> removeTask(Map<String, dynamic> t) async {
    switch (ltEngineOf(t)) {
      case LtEngine.bt:
        await remove((t['infohash'] ?? '').toString(), toTrash: true);
        break;
      case LtEngine.aria2:
        await aria2DownloadAction((t['gid'] ?? '').toString(), 'remove');
        break;
      case LtEngine.ed2k:
        await ed2kDownloadAction((t['hash'] ?? '').toString(), 'remove');
        break;
    }
  }

  /// 手动把某任务交给 aria2 补源。
  Future<bool> aria2Offload(String hash, {String? magnet}) async {
    final res = await _api.aria2Offload(hash, magnet: magnet);
    final ok = res.success && res.data is Map && res.data!['ok'] == true;
    if (ok) {
      aria2OffloadedHashes.add(hash);
      ToastUtil.show('libtorrent_aria2_offload_started'.tr);
      await refreshAria2Status();
    } else {
      final err = (res.data is Map ? res.data!['error'] : null) ?? res.message;
      ToastUtil.show(err != null && '$err'.isNotEmpty
          ? '${'libtorrent_aria2_offload_failed'.tr}: $err'
          : 'libtorrent_aria2_offload_failed'.tr);
    }
    return ok;
  }

  Future<bool> aria2Cancel(String hash) async {
    final res = await _api.aria2Cancel(hash);
    final ok = res.success && res.data is Map && res.data!['ok'] == true;
    if (ok) {
      aria2OffloadedHashes.remove(hash);
      ToastUtil.show('libtorrent_aria2_offload_cancelled'.tr);
      await refreshAria2Status();
    }
    return ok;
  }

  /// 服务端直链下载（http/https/ftp）。返回 null 表示失败。
  Future<Map<String, dynamic>?> addAria2Download(String url,
      {String? dir, String? filename}) async {
    final u = url.trim();
    if (u.isEmpty) return null;
    final res = await _api.addAria2Download(u, dir: dir, filename: filename);
    final ok = res.success && res.data is Map && res.data!['ok'] == true;
    if (ok) {
      await loadAria2Downloads();
      return Map<String, dynamic>.from(res.data!);
    }
    final err = (res.data is Map ? res.data!['error'] : null) ?? res.message;
    ToastUtil.show(err != null && '$err'.isNotEmpty
        ? '${'libtorrent_aria2_download_failed'.tr}: $err'
        : 'libtorrent_aria2_download_failed'.tr);
    return null;
  }

  Future<void> aria2DownloadAction(String gid, String action) async {
    await _api.aria2DownloadAction(gid, action);
    await loadAria2Downloads();
  }

  // ---------------- eD2K / Kad（aMule 引擎） ----------------

  Future<void> _pollEd2k() async {
    try {
      await refreshEd2kStatus();
      if (ed2kEnabled.value) await loadEd2kDownloads();
    } catch (_) {}
  }

  Future<void> refreshEd2kStatus() async {
    try {
      final res = await _api.getEd2kStatus();
      if (res.success && res.data is Map) {
        final d = Map<String, dynamic>.from(res.data as Map);
        ed2kEnabled.value = d['enabled'] == true;
        ed2kRunning.value = d['running'] == true;
        ed2kStatus.assignAll(d);
        final net = d['network'];
        if (net is Map) {
          ed2kNetwork.assignAll(Map<String, dynamic>.from(net));
        }
      }
    } catch (_) {}
  }

  Future<void> loadEd2kDownloads() async {
    try {
      final res = await _api.listEd2kDownloads();
      final data = res.data;
      if (data is Map && data['downloads'] is List) {
        ed2kDownloads.value = (data['downloads'] as List)
            .map((e) => Map<String, dynamic>.from(e as Map))
            .toList();
      }
    } catch (_) {}
  }

  Future<void> refreshEd2k() async {
    ed2kLoading.value = true;
    try {
      await refreshEd2kStatus();
      await loadEd2kDownloads();
    } finally {
      ed2kLoading.value = false;
    }
  }

  /// 添加 eD2K 链接。返回成功条数。
  Future<int> addEd2kDownloads(List<String> links) async {
    final clean = links.map((e) => e.trim()).where((e) => e.isNotEmpty).toList();
    if (clean.isEmpty) return 0;
    final res = await _api.addEd2kDownload(clean);
    final ok = res.success && res.data is Map && res.data!['ok'] == true;
    if (ok) {
      await loadEd2kDownloads();
      final results = res.data!['results'];
      if (results is List) {
        return results.where((e) => e is Map && e['ok'] == true).length;
      }
      return clean.length;
    }
    final err = (res.data is Map ? res.data!['error'] : null) ?? res.message;
    ToastUtil.show(err != null && '$err'.isNotEmpty
        ? '${'libtorrent_ed2k_add_failed'.tr}: $err'
        : 'libtorrent_ed2k_add_failed'.tr);
    return 0;
  }

  Future<void> ed2kDownloadAction(String hash, String action) async {
    await _api.ed2kDownloadAction(hash, action);
    await loadEd2kDownloads();
  }

  Future<void> ed2kNetworkAction(String action, String network) async {
    final res = await _api.ed2kNetwork(action, network);
    if (res.success) {
      await refreshEd2kStatus();
    } else {
      final err = (res.data is Map ? res.data!['error'] : null) ?? res.message;
      ToastUtil.show(err != null && '$err'.isNotEmpty
          ? '${'libtorrent_ed2k_network_failed'.tr}: $err'
          : 'libtorrent_ed2k_network_failed'.tr);
    }
  }

  /// server.met 源列表里的「立即更新」：依次尝试各 URL，命中一个即成功。
  final RxBool ed2kServerUpdating = false.obs;
  final RxInt ed2kServerCount = 0.obs;

  Future<bool> ed2kUpdateServers(List<String> urls) async {
    final list = urls.map((e) => e.trim()).where((e) => e.isNotEmpty).toList();
    if (list.isEmpty) return false;
    ed2kServerUpdating.value = true;
    try {
      var ok = false;
      for (final url in list) {
        final res = await _api.ed2kServersUpdate(url);
        if (res.success) {
          ok = true;
          break; // aMule 拿到一份有效 server.met 即可
        }
      }
      if (!ok) {
        ToastUtil.show('libtorrent_ed2k_server_update_failed'.tr);
        return false;
      }
      // 异步导入，稍等再拉一次服务器数量
      for (var i = 0; i < 6; i++) {
        await Future<void>.delayed(const Duration(seconds: 3));
        final n = await _ed2kFetchServerCount();
        if (n > ed2kServerCount.value) break;
      }
      ToastUtil.show('libtorrent_ed2k_server_updated'.tr);
      return true;
    } finally {
      ed2kServerUpdating.value = false;
    }
  }

  Future<int> _ed2kFetchServerCount() async {
    final res = await _api.listEd2kServers();
    if (res.success && res.data is Map) {
      final t = (res.data!['total'] as num?)?.toInt() ??
          ((res.data!['servers'] is List)
              ? (res.data!['servers'] as List).length
              : 0);
      ed2kServerCount.value = t;
      return t;
    }
    return ed2kServerCount.value;
  }

  Future<void> refreshEd2kServerCount() => _ed2kFetchServerCount();

  Future<void> ed2kKadBootstrap() async {
    final res = await _api.ed2kKadBootstrap();
    ToastUtil.show(res.success
        ? 'libtorrent_ed2k_kad_bootstrap_started'.tr
        : 'libtorrent_ed2k_kad_bootstrap_failed'.tr);
  }

  Future<void> ed2kSearch(String query, {String type = 'global'}) async {
    final q = query.trim();
    if (q.isEmpty) return;
    ed2kSearching.value = true;
    ed2kSearchResults.clear();
    try {
      final res = await _api.ed2kSearch(q, type: type);
      final ok = res.success && res.data is Map && res.data!['ok'] == true;
      if (!ok) return;
      final search = res.data!['search'];
      final sid = search is Map ? search['search_id'] : null;
      if (sid == null) return;
      // 轮询结果，最多 ~20s。
      for (var i = 0; i < 10; i++) {
        await Future<void>.delayed(const Duration(seconds: 2));
        final r2 = await _api.ed2kSearchResults(sid);
        final ok2 = r2.success && r2.data is Map && r2.data!['ok'] == true;
        if (!ok2) continue;
        final payload = r2.data!['results'];
        if (payload is Map && payload['results'] is List) {
          ed2kSearchResults.value = (payload['results'] as List)
              .map((e) => Map<String, dynamic>.from(e as Map))
              .toList();
        }
        final prog = payload is Map ? payload['progress'] : null;
        final state = prog is Map ? prog['state'] : null;
        if (state == 'finished' || ed2kSearchResults.isNotEmpty && i >= 3) break;
      }
    } finally {
      ed2kSearching.value = false;
    }
  }

  /// 把一条搜索结果（ed2k 链接）加入下载。
  Future<void> ed2kDownloadSearchResult(Map<String, dynamic> result) async {
    final link = result['ed2k_link'];
    final hash = result['hash'];
    final name = result['name'];
    final size = result['size_bytes'];
    final uri = (link is String && link.isNotEmpty)
        ? link
        : 'ed2k://|file|${Uri.encodeComponent((name ?? '').toString())}|${size ?? 0}|$hash|/';
    final n = await addEd2kDownloads([uri]);
    if (n > 0) ToastUtil.show('libtorrent_ed2k_added'.tr);
  }

  /// 打开视频文件边下边播。
  ///
  /// 与「下载」职责彻底分开：
  ///  - 播放只负责「点哪个下哪个」：本次点击的文件，连同该种子此前点过播放的
  ///    文件设为下载，其余文件一律跳过（setPriorities 会把未列出的文件置 0）。
  ///    后续再点别的只是增量添加；想下载全部请走「下载」按钮或磁力管理器。
  ///  - 立刻打开播放器，缓冲交给播放器和流接口的背压等待。旧实现会在后台
  ///    阻塞最多 20s 等首包，用户以为「点了没反应」，随后又突然弹播放器，
  ///    甚至和「下载」回调叠加打开两个播放器导致关不掉。
  Future<void> playFile(String hash, Map<String, dynamic> file) async {
    final index = file['index'];
    if (index is! int) return;
    final name =
        (file['path'] as String?)?.split(RegExp(r'[\\/]')).last ?? 'video';

    // 记住点过播放的文件：后续点别的只做增量，不替换之前已建立的播放任务。
    final played = _playedFileIndexes.putIfAbsent(hash, () => <int>{});
    played.add(index);

    // 只下载点过播放的文件，其它文件停止（跳过）。
    try {
      await _api.setPriorities(hash, played.toList());
      await loadFiles(hash, force: true);
    } catch (_) {}
    // 边下边播要按播放头顺序拿数据：恢复任务 + 顺序下载。
    // 不依赖本地列表缓存（可能未刷新），直接对 sidecar 发指令更可靠。
    try {
      await _api.resume(hash);
    } catch (_) {}
    try {
      await _api.setSequential(hash, true);
    } catch (_) {}
    // 让 sidecar 把该文件首段提到高优先级，但不在此等待缓冲：
    // 等待发生在播放器/流接口里，保证「点击即打开播放器」不再被延后。
    unawaited(_api.preparePlayback(hash, index).then((_) {}, onError: (_) {}));
    unawaited(refreshAll());

    final url = _api.streamUrl(hash, index);
    await AppRoutes.toVideoPlayer(
      playlist: [
        {'path': url, 'url': url, 'name': name, 'filename': name},
      ],
      initialIndex: 0,
    );
  }

  /// 该种子被点过播放的文件数量（选文件面板/任务卡可据此提示「仅下载已播放的 N 个」）。
  int playedFileCount(String hash) => _playedFileIndexes[hash]?.length ?? 0;
}
