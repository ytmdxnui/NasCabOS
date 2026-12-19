import 'dart:async';
import 'dart:math';
import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart';
import 'package:get/get.dart';
import 'package:path/path.dart' as path;
import 'package:shared_preferences/shared_preferences.dart';
import 'package:wakelock_plus/wakelock_plus.dart';
import 'package:flutter_fullscreen/flutter_fullscreen.dart';
import '../../../core/api/api_controller.dart';
import 'package:uuid/uuid.dart';
import '../../../utils/dialog_util.dart';
import '../../../utils/http_util.dart';
import '../../../utils/local_web_asset_server.dart';
import '../../../utils/toast_util.dart';
import '../../../utils/device_utils.dart';
import '../../../utils/user_agent_util.dart';
import '../../music/play_service/controller/music_play_service_controller.dart';
import '../../video/favorite/service/video_favorite_api_service.dart';
import '../../video/dislike/service/video_dislike_api_service.dart';
import '../../video/feed/service/video_feed_api_service.dart';
import '../../photo/timeline/service/photo_timeline_api_service.dart';
import '../cache/video_range_memory_cache.dart';
import '../settings/video_double_tap_setting.dart';
import '../playback/playback_engine.dart';
import '../playback/playback_engine_factory.dart';
import '../playback/playback_engine_type.dart';
import '../playback/playback_value.dart';
import 'platform/video_platform.dart';
import '../subtitle/webvtt_parser.dart';

part 'parts/controls.dart';
part 'parts/feed.dart';
part 'parts/mark.dart';
part 'parts/scrub.dart';
part 'parts/fit_mode.dart';
part 'parts/lifecycle.dart';
part 'parts/playback.dart';
part 'parts/polling.dart';
part 'parts/transcode.dart';
part 'parts/window.dart';
part 'parts/stream.dart';
part 'parts/stream_info.dart';
part 'parts/autosave.dart';
part 'parts/auto_skip.dart';
part 'parts/resume.dart';
part 'parts/preference.dart';
part 'parts/listener.dart';
part 'parts/engine_switch.dart';
part 'parts/web_subtitle.dart';

/// 视频播放器控制器
/// 负责管理视频播放状态、播放列表、窗口管理等
class PlayerController extends GetxController with WindowListener {
  /// 播放列表 (包含视频文件信息的Map)
  final List<Map<String, dynamic>> playlist = [];

  /// 当前播放索引
  final RxInt currentIndex = 0.obs;

  /// path是个url 从加密空间来的一般这个标记是true
  final RxBool isUrlSource = false.obs;

  /// 播放内核（FVP / Media3 等）；必须为 Rx，否则 Obx 不会在赋值后挂载 PlatformView。
  final Rxn<PlaybackEngine> playbackEngine = Rxn<PlaybackEngine>();

  /// 当前使用的播放内核类型；Android 可在设置中切换。
  final Rx<PlaybackEngineType> playbackEngineType =
      defaultPlaybackEngineType().obs;

  Completer<void>? _media3SurfaceReady;
  int? _media3WaitInitGeneration;

  /// 原画↔转码切换时禁止 Media3 热切换（HLS ↔ 直链需完整重建）
  bool _disallowEngineHotSwap = false;

  /// 从转码切回原画后，音轨/字幕在首帧播放后再应用，避免 FVP 黑屏
  bool _deferOriginalTracksUntilPlaying = false;

  /// 是否已初始化
  final RxBool isInitialized = false.obs;

  /// 是否应挂载 [PlaybackVideoSurface]。
  /// Media3 须先创建 PlatformView 才能完成 openUrl，不能等 [isInitialized] 为 true。
  /// FVP 同理：一旦引擎存在就挂载，由 surface 内部监听 controller 状态决定显示
  /// 画面还是转圈。否则初始化标记一旦卡住，画面组件根本不会创建，表现为
  /// 「有声音、有时间、没画面、一直转圈」。
  bool get shouldMountVideoSurface {
    final engine = playbackEngine.value;
    if (engine == null) return false;
    return true;
  }

  /// 是否正在播放
  final RxBool isPlaying = false.obs;

  /// 当前播放位置
  final Rx<Duration> position = Duration.zero.obs;

  /// 视频总时长
  final Rx<Duration> duration = Duration.zero.obs;

  /// 缓冲位置
  final Rx<Duration> buffered = Duration.zero.obs;

  /// 播放速度
  final RxDouble playbackSpeed = 1.0.obs;

  /// 音量
  final RxDouble volume = 1.0.obs;

  /// 是否全屏
  final RxBool isFullscreen = false.obs;

  final RxBool isLandscape = false.obs;

  final RxBool isLocked = false.obs;
  final RxBool showLockedIcon = false.obs;
  Timer? _lockIconTimer;

  final RxBool isLooping = false.obs;

  final RxString loopMode = 'sequence'.obs;

  /// 控制栏是否显示
  final RxBool showControls = true.obs;

  /// 按住 Ctrl 加速播放中
  final RxBool isCtrlSpeedBoost = false.obs;

  /// Ctrl 加速前的速度，用于恢复
  double _speedBeforeCtrlBoost = 1.0;

  /// 恢复播放提示倒计时（0 表示不显示）
  final RxInt resumeTipCountdown = 0.obs;
  Timer? _resumeTipTimer;

  // ===== 随机刷（短视频式推送） =====

  /// 列表播到末尾时继续拉取更多视频；返回追加的条目。为空表示普通播放列表。
  Future<List<Map<String, dynamic>>> Function()? onLoadMore;

  /// 切条/追加列表后的回调（当前索引 + 当前播放列表），供外链短视频等按位置预取窗口使用
  void Function(int index, List<Map<String, dynamic>> playlist)?
  onFeedIndexChanged;

  /// 是否正在追加（避免连续上滑触发多次请求）
  bool isLoadingMore = false;

  /// 随机刷期间持有的本地代理引用（退出或非随机刷时释放）。
  bool _feedProxyRefHeld = false;

  /// 正在预取前缀的播放项（按 path|internalPath 去重，重复触发不会重复请求）。
  final Set<String> _feedPrefetchingKeys = <String>{};

  /// 随机刷流信息缓存：上下滑切条时免去等待 /api/videoPlayer/info 往返。
  final Map<String, Map<String, dynamic>> _streamInfoCache =
      <String, Map<String, dynamic>>{};
  final Map<String, Future<Map<String, dynamic>?>> _streamInfoInflight =
      <String, Future<Map<String, dynamic>?>>{};

  /// 本播放会话已上报过播放次数的 indexId
  final Set<int> _reportedPlayedIndexIds = <int>{};
  bool _playReportInFlight = false;

  /// 当前播放项累计实际播放时长（仅累加 isPlaying 的时段，暂停不计）
  Duration _playReportWatched = Duration.zero;

  /// 上一次播放态采样时间；暂停时置空，避免把暂停时长算进观看时长
  DateTime? _playReportLastTickAt;

  // ===== 喜爱 / 不喜爱（跟随当前播放项） =====

  final RxBool currentIsFavorite = false.obs;
  final RxBool currentIsDisliked = false.obs;
  final RxBool currentMarkBusy = false.obs;

  // ===== 手势交互状态 =====

  /// 横向拖动进度预览（null 表示未在拖动）
  final Rxn<Duration> scrubPreview = Rxn<Duration>();

  /// 拖动起点进度
  Duration scrubOrigin = Duration.zero;

  /// 是否正在拖动调进度
  bool get isScrubbing => scrubPreview.value != null;

  /// 画面适配模式：normal=正常(等比留黑边) / stretch=拉伸(等比放大铺满裁边) / fill=平铺(不保比例铺满)。
  /// 见 [PlayerFitMode]；拉伸/平铺仅对「视频方向 == 播放视口方向」生效。
  final RxString videoFitMode = 'normal'.obs;

  /// 最近一次已知的播放视口尺寸（用于 Media3 下发适配模式时判定方向匹配）。
  Size? lastFitViewport;

  /// 单点触发的播放/暂停状态提示（true=正在播放，false=已暂停）
  final RxnBool playStateIndicator = RxnBool();

  /// 提示是否可见：隐藏时保留最后一次状态，保证淡出动画有内容可绘制
  final RxBool playStateIndicatorVisible = false.obs;

  Timer? _playStateIndicatorTimer;

  /// 拖动中是否已判定为横向 seek
  bool scrubHorizontalLocked = false;

  /// 拖动中是否已判定为纵向切片
  bool scrubVerticalLocked = false;

  /// 本次上下滑的累计位移（逻辑像素），用于松手判定
  double scrubAccumDy = 0;

  /// 横向拖动累计位移（逻辑像素）
  double scrubAccumDxPx = 0;

  /// 手势起手点（本地坐标）
  Offset? scrubStartGlobalPosition;

  /// 时长未知时的固定速率映射标记
  bool scrubFixedRate = false;

  /// 隐藏控制栏的计时器
  Timer? _hideTimer;

  /// 自动保存计时器
  Timer? _autoSaveTimer;

  Timer? _transcodeSeekTimer;

  /// 转码流拖动后校验 seek 是否真的生效（不生效则补发，仍不生效退回重建）
  Timer? _transcodeSeekVerifyTimer;

  /// 随机刷里连续「无法播放」被跳过的条数；真正播起来后清零，用于兜底防止死循环
  int _feedSkipCount = 0;

  /// 本条是否为随机刷长视频的随机起播：
  /// 为 true 时不套用上次观看进度、也不显示「已为您继续播放」提示。
  bool _isFeedRandomStart = false;

  /// 随机刷长视频起播取点用（避免同一会话内重复取到同一时间点）
  final Random _feedRandom = Random();

  /// 片尾自动切下一条的防重入标记
  bool _handlingCompletion = false;

  /// 每次真正切换播放项（上一条/下一条/指定位置/新播放列表）自增。
  /// 片尾自动推进的延时回调携带发起时的代次；若期间用户已手动划走，
  /// 代次变化即放弃本次自动推进，避免一次划动连跳多条。
  int _switchGeneration = 0;

  /// 正在切换视频：手势上滑/点下一条后同步置位，新源挂上监听后清除。
  /// 过渡期间旧内核仍可能上报上一条的「片尾」事件，一律忽略。
  bool _isSwitchingVideo = false;

  /// 切源超时兜底：极端情况下初始化失败/被取消时，避免封锁位永久卡住导致片尾不再推进
  Timer? _switchGuardTimer;
  Timer? _positionPollTimer;
  bool _isPollingPosition = false;
  bool _restoreMaximizedAfterExitFullscreen = false;

  /// 单曲循环时防止「片尾 → seek(0) + play → 未及时更新 position → 再次触发片尾」的无限 pause/start 循环
  bool _singleLoopCooldown = false;
  Timer? _singleLoopCooldownTimer;

  Worker? _autoSkipWorker;
  int _openSkipStartSeconds = 0;
  int _openSkipEndSeconds = 0;
  bool _didApplyResumeForCurrentSource = false;
  bool _skipIntroConsumed = false;
  bool _skipOutroConsumed = false;
  bool _skipOutroSuppressedByResume = false;

  /// 原始音轨列表 (Map)
  final List<Map<String, dynamic>> _rawAudioTracks = [];

  /// 原始视频流列表 (Map)
  final List<Map<String, dynamic>> _rawVideoTracks = [];
  List<Map<String, dynamic>> get rawVideoTracks => _rawVideoTracks;
  List<Map<String, dynamic>> get rawAudioTracks => _rawAudioTracks;
  List<Map<String, dynamic>> get rawSubtitleTracks => _rawSubtitleTracks;

  /// 音轨列表 (Display Names)
  final RxList<String> audioTracks = <String>[].obs;
  final RxString currentAudioTrack = ''.obs;

  /// 原始字幕列表 (Map)
  final List<Map<String, dynamic>> _rawSubtitleTracks = [];

  /// 字幕列表 (Display Names)
  final RxList<String> subtitleTracks = <String>[].obs;
  final RxString currentSubtitleTrack = ''.obs;

  // Client subtitle overlay (Web + 非 Web 转码；与播放引擎解耦)
  final RxList<SubtitleCue> webSubtitleCues = <SubtitleCue>[].obs;
  final RxString webActiveSubtitleText = ''.obs;
  String _webSubtitleCacheKey = '';
  bool _webSubtitleLoading = false;

  /// 当前播放ID (用于转码)
  String? _playId;

  /// 当前播放质量 (original, 480p_1m, 720p_2m, 1080p_5m, 4k_10m ...)
  final RxString currentQuality = 'original'.obs;

  /// 质量列表
  final List<String> qualityOptions = [
    'original',
    '4k_20m',
    '4k_15m',
    '4k_10m',
    '1080p_8m',
    '1080p_5m',
    '1080p_3m',
    '1080p_2m',
    '720p_3m',
    '720p_2m',
    '720p_1m',
    '480p_1m',
  ];

  static const Map<String, String> _qualityLabelShortMap = {
    '4k_20m': '4K 20M',
    '4k_15m': '4K 15M',
    '4k_10m': '4K 10M',
    '1080p_8m': '1080P 8M',
    '1080p_5m': '1080P 5M',
    '1080p_3m': '1080P 3M',
    '1080p_2m': '1080P 2M',
    '720p_3m': '720P 3M',
    '720p_2m': '720P 2M',
    '720p_1m': '720P 1M',
    '480p_1m': '480P 1M',
  };

  String qualityLabelShort(String quality) {
    if (quality == 'original') return 'player_quality_original'.tr;
    return _qualityLabelShortMap[quality] ?? 'player_quality'.tr;
  }

  Map<String, dynamic>? _pendingPreference;
  Duration? _pendingResumePosition;

  /// 首帧 URL 已带 `seek=`（转码），避免再发起一次客户端 seek。
  int? _resumeSeekBakedIntoUrlSeconds;
  int? _sourceDurationSeconds; // 视频源总时长
  int? _sourceFileSizeBytes; // 文件大小（字节），用于 P2P 中继下大文件默认转码
  int ignoreFindSub = 1;
  int _transcodeBaseSeconds = 0; // 转码基础秒数
  int? _pendingTranscodeSeekSeconds;

  final String defaultTranscodeQuality = '1080p_3m'; // 默认转码质量
  int maxReloadRetries = 2; // 最大重试次数
  int _reloadRetryCount = 0; // 当前重试次数
  bool _isRecoveringFromError = false; // 是否正在从错误中恢复
  bool _isPlaybackErrorDialogOpen = false; // 是否正在显示播放出错对话框
  bool _autoSwitchedToFvp = false; // 原画失败后是否已临时切到 FVP 内核

  /// 静默黑屏检测：起播后有视频轨但迟迟未渲染首帧的起始时刻。
  /// Media3 黑屏（视频轨解不出但音频正常）不会触发 onPlayerError，只能靠超时判定。
  DateTime? _blackScreenSince;
  bool _blackScreenRecoveryStarted = false; // 本次黑屏是否已发起切核/跳过，避免重复

  /// 临时切到 FVP 之前的内核类型（通常 Media3）。
  /// 切到下一条视频时据此恢复，保证「原画播不了才用 FVP，新视频回到 Media3」。
  PlaybackEngineType? _engineTypeBeforeFvp;
  late final _PlayerFullScreenRelay _fullScreenRelay = _PlayerFullScreenRelay(
    onChanged: _onFullScreenChanged,
  );

  String? _pendingInitKey;
  int _initGeneration = 0;
  bool _isClosingPlayer = false;
  static const MethodChannel _macosAudioOutputChannel = MethodChannel(
    'nascab.macos.audio_output',
  );

  @override
  void onInit() {
    super.onInit();
    _onControllerInit();
  }

  @override
  void onClose() {
    _onControllerClose();
    super.onClose();
  }

  void _onFullScreenChanged(bool enabled, SystemUiMode? systemUiMode) {
    if (isClosed) return;
    isFullscreen.value = enabled;
  }

  void _notifyFeedIndexChanged() {
    final cb = onFeedIndexChanged;
    if (cb == null || playlist.isEmpty) return;
    final idx = currentIndex.value.clamp(0, playlist.length - 1);
    try {
      cb(idx, playlist);
    } catch (_) {}
  }

  Future<void> openPlaylist({
    required List<Map<String, dynamic>> items,
    int initialIndex = 0,
    int? maxRetryCount,
    Future<List<Map<String, dynamic>>> Function()? loadMore,
  }) async {
    if (isClosed) return;
    final list = items.toList(growable: false);
    playlist
      ..clear()
      ..addAll(list);
    onLoadMore = loadMore;
    isLoadingMore = false;

    // 随机刷启用多会话缓存（最多 10 个视频），并占用本地代理引用；
    // 普通播放恢复旧行为：切源即清掉上一条缓存。
    final isFeed = loadMore != null;
    if (!kIsWeb && isFeed && !_feedProxyRefHeld) {
      await LocalWebAssetServer.instance.acquireForVideo();
      _feedProxyRefHeld = true;
    }
    VideoRangeCacheManager.instance.keepMultipleSessions = isFeed;
    if (!isFeed) {
      VideoRangeCacheManager.instance.clear();
      if (_feedProxyRefHeld) {
        unawaited(LocalWebAssetServer.instance.releaseForVideo());
        _feedProxyRefHeld = false;
      }
    }

    _reportedPlayedIndexIds.clear();
    _playReportInFlight = false;
    _streamInfoCache.clear();
    if (maxRetryCount != null && maxRetryCount >= 0) {
      maxReloadRetries = maxRetryCount;
    }
    final idx = list.isEmpty
        ? 0
        : initialIndex.clamp(0, max(0, list.length - 1)).toInt();
    // 新播放列表也是一次切换：递增代次并封锁片尾判定，等新源就绪再放开。
    _beginVideoSwitch();
    currentIndex.value = idx;
    syncCurrentMarkState();
    _notifyFeedIndexChanged();
    _resetPlayReportState();
    _reloadRetryCount = 0;
    _isRecoveringFromError = false;
    _isPlaybackErrorDialogOpen = false;
    _autoSwitchedToFvp = false;
    _isClosingPlayer = false;
    final initKey = _pendingInitKey;
    if (initKey != null && initKey.isNotEmpty) {
      cancelVideoControllerInit(initKey);
      _pendingInitKey = null;
    }
    if (playlist.isEmpty) {
      _finishVideoSwitch();
      return;
    }
    await loadPlaybackEnginePreference();
    await _initializePlayer(keepPosition: false);
    if (isFeed && playlist.isNotEmpty) {
      unawaited(_prefetchFeedPrefixes());
    }
  }
}
