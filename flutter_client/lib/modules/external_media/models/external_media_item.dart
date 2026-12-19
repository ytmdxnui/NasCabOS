/// 外链媒体项：由服务端入库后返回，播放时 path 直接使用 http(s) 直链。
class ExternalMediaItem {
  final int id;
  final String url;
  final String name;
  final String mediaType; // video | hls | image | unknown
  final int duration;
  final int width;
  final int height;
  final String coverUrl;
  final bool isFavorite;
  final bool isDisliked;
  final int playCount;
  final int probeStatus;

  /// 阶段2：分区 / 源 / 标题 / 下载状态
  final String zone; // image | video | short
  final int sourceId;
  final String title;
  final int downloadStatus; // 0 未下载 1 下载中 2 完成 3 失败
  final String localPath;

  /// 网页图集解析出的图片数量（mediaType=page 时 > 0；直链图片为 1）
  final int imageCount;

  /// 网页解析出的可播放直链（视频/短视频页面：url 为网页地址，playUrl 为真实播放地址）
  final String playUrl;

  /// 磁力：mediaType='magnet' 时 url 即 magnet 链接，magnetUrl/infohash 为解析结果
  final String magnetUrl;
  final String infohash;

  /// 磁力详情页地址（点「详情」打开站点图集）；旧数据可能为空，可退回 originUrl 反查
  final String detailUrl;
  final String originUrl;

  /// 磁力解析出的总大小（字节）；0 表示未解析到，界面上置空不显示
  final int fileSize;

  /// 详情页解析出的 .torrent 直链（http/https/ftp）；aria2 直连下载元数据加速解析
  final String torrentUrl;

  const ExternalMediaItem({
    required this.id,
    required this.url,
    required this.name,
    required this.mediaType,
    required this.duration,
    required this.width,
    required this.height,
    required this.coverUrl,
    required this.isFavorite,
    required this.isDisliked,
    required this.playCount,
    required this.probeStatus,
    this.zone = 'video',
    this.sourceId = 0,
    this.title = '',
    this.downloadStatus = 0,
    this.localPath = '',
    this.imageCount = 0,
    this.playUrl = '',
    this.magnetUrl = '',
    this.infohash = '',
    this.detailUrl = '',
    this.originUrl = '',
    this.fileSize = 0,
    this.torrentUrl = '',
  });

  bool get isVideo => mediaType == 'video' || mediaType == 'hls';
  bool get isImage => mediaType == 'image';

  /// 磁力条目：播放/下载走边下边播（先选文件再下载）
  bool get isMagnet => mediaType == 'magnet';

  /// 该条目可用的 magnet 链接（优先 magnetUrl，退回 url）
  String get magnetLink =>
      magnetUrl.isNotEmpty ? magnetUrl : (url.startsWith('magnet:') ? url : '');

  /// 网页链接：解析出的图集（点击后打开页面内的图片）
  bool get isPage => mediaType == 'page';

  /// 可在图片浏览器中打开（直链图片或网页图集）
  bool get isGallery => isImage || isPage;

  /// 网格封面：优先 cover_url；图片/图集无 cover 时退回 url 本身
  String get thumbUrl {
    if (coverUrl.isNotEmpty) return coverUrl;
    if (isGallery) return url;
    return '';
  }

  bool get isDownloaded => downloadStatus == 2;

  /// 展示用标题：优先 title，其次 name，最后 url。
  String get displayTitle {
    if (title.isNotEmpty) return title;
    if (name.isNotEmpty) return name;
    return url;
  }

  ExternalMediaItem copyWith({
    String? coverUrl,
    String? title,
    String? mediaType,
    String? playUrl,
    bool? isFavorite,
    bool? isDisliked,
    int? playCount,
    int? imageCount,
    int? downloadStatus,
    String? localPath,
    String? torrentUrl,
  }) {
    return ExternalMediaItem(
      id: id,
      url: url,
      name: name,
      mediaType: mediaType ?? this.mediaType,
      duration: duration,
      width: width,
      height: height,
      coverUrl: coverUrl ?? this.coverUrl,
      isFavorite: isFavorite ?? this.isFavorite,
      isDisliked: isDisliked ?? this.isDisliked,
      playCount: playCount ?? this.playCount,
      probeStatus: probeStatus,
      zone: zone,
      sourceId: sourceId,
      title: title ?? this.title,
      downloadStatus: downloadStatus ?? this.downloadStatus,
      localPath: localPath ?? this.localPath,
      imageCount: imageCount ?? this.imageCount,
      playUrl: playUrl ?? this.playUrl,
      magnetUrl: magnetUrl,
      infohash: infohash,
      detailUrl: detailUrl,
      originUrl: originUrl,
      fileSize: fileSize,
      torrentUrl: torrentUrl ?? this.torrentUrl,
    );
  }

  factory ExternalMediaItem.fromJson(Map<String, dynamic> json) {
    return ExternalMediaItem(
      id: _asInt(json['id']),
      url: (json['url'] ?? '').toString(),
      name: (json['name'] ?? '').toString(),
      mediaType: (json['media_type'] ?? 'unknown').toString(),
      duration: _asInt(json['duration']),
      width: _asInt(json['width']),
      height: _asInt(json['height']),
      coverUrl: (json['cover_url'] ?? '').toString(),
      isFavorite: json['is_favorite'] == true,
      isDisliked: json['is_disliked'] == true,
      playCount: _asInt(json['play_count']),
      probeStatus: _asInt(json['probe_status']),
      zone: (json['zone'] ?? 'video').toString(),
      sourceId: _asInt(json['source_id']),
      title: (json['title'] ?? '').toString(),
      downloadStatus: _asInt(json['download_status']),
      localPath: (json['local_path'] ?? '').toString(),
      imageCount: _asInt(json['image_count']),
      playUrl: (json['play_url'] ?? '').toString(),
      magnetUrl: (json['magnet_url'] ?? '').toString(),
      infohash: (json['infohash'] ?? '').toString(),
      detailUrl: (json['detail_url'] ?? '').toString(),
      originUrl: (json['origin_url'] ?? '').toString(),
      fileSize: _asInt(json['file_size']),
      torrentUrl: (json['torrent_url'] ?? '').toString(),
    );
  }

  /// 转成播放器可识别的播放列表项。
  /// indexId 传 0：播放器据此视为非影音库来源，跳过本地统计与标记。
  Map<String, dynamic> toPlayItem() {
    return <String, dynamic>{
      'path': playUrl.isNotEmpty ? playUrl : url,
      'name': displayTitle,
      'indexId': 0,
      'isFavorite': isFavorite,
      'isDisliked': isDisliked,
      'playCount': playCount,
      'durationSeconds': duration,
      'width': width,
      'height': height,
      'isExternal': true,
      'externalId': id,
    };
  }

  static int _asInt(dynamic raw) {
    if (raw is int) return raw;
    if (raw is num) return raw.toInt();
    return int.tryParse(raw?.toString() ?? '') ?? 0;
  }
}

/// 外链"源"：某个分区下的一个命名 URL 集合（= 一个图包/一个视频专辑）。
class ExternalSource {
  final int id;
  final String zone;
  final String name;
  final List<String> urls;
  final bool enabled;
  final int sortOrder;

  /// 0=源（标签加源）；>0=该源下的分类标签 id
  final int parentId;

  /// 最近一次同步结果：0=未同步 1=成功 2=失败/无内容
  final int syncStatus;
  final String syncError;
  final String lastSyncAt;

  /// 随机翻页范围：最大页数（0=未探测，服务端用默认估计值）
  final int pageMax;

  /// 1=站点分页条明确给出总页数（确定性，范围内随机）；0=浮动估计（会自动外扩/缩小）
  final int pageCertain;

  const ExternalSource({
    required this.id,
    required this.zone,
    required this.name,
    required this.urls,
    this.enabled = true,
    this.sortOrder = 0,
    this.parentId = 0,
    this.syncStatus = 0,
    this.syncError = '',
    this.lastSyncAt = '',
    this.pageMax = 0,
    this.pageCertain = 0,
  });

  /// 是否为顶层源
  bool get isRoot => parentId == 0;

  /// 最近一次解析是否失败（用于提示与自动重试）
  bool get syncFailed => syncStatus == 2;

  factory ExternalSource.fromJson(Map<String, dynamic> json) {
    final raw = json['urls'];
    final urls = <String>[];
    if (raw is List) {
      for (final e in raw) {
        final s = e?.toString() ?? '';
        if (s.isNotEmpty) urls.add(s);
      }
    }
    return ExternalSource(
      id: (json['id'] is num) ? (json['id'] as num).toInt() : 0,
      zone: (json['zone'] ?? 'video').toString(),
      name: (json['name'] ?? '').toString(),
      urls: urls,
      enabled: json['enabled'] == true,
      sortOrder: (json['sort_order'] is num) ? (json['sort_order'] as num).toInt() : 0,
      parentId: (json['parent_id'] is num) ? (json['parent_id'] as num).toInt() : 0,
      syncStatus: (json['sync_status'] is num) ? (json['sync_status'] as num).toInt() : 0,
      syncError: (json['sync_error'] ?? '').toString(),
      lastSyncAt: (json['last_sync_at'] ?? '').toString(),
      pageMax: (json['page_max'] is num) ? (json['page_max'] as num).toInt() : 0,
      pageCertain: (json['page_certain'] is num) ? (json['page_certain'] as num).toInt() : 0,
    );
  }

  Map<String, dynamic> toJson() => <String, dynamic>{
        'id': id,
        'parent_id': parentId,
        'zone': zone,
        'name': name,
        'urls': urls,
        'enabled': enabled,
        'sort_order': sortOrder,
      };
}

/// 链接存档记录：通过「添加网址」录入的每一条链接（可查看、修改、移除）。
class ExternalLinkRecord {
  final int id;
  final String zone;
  final String name;
  final String url;

  const ExternalLinkRecord({
    required this.id,
    required this.zone,
    required this.name,
    required this.url,
  });

  String get displayTitle => name.isNotEmpty ? name : url;

  factory ExternalLinkRecord.fromJson(Map<String, dynamic> json) {
    return ExternalLinkRecord(
      id: (json['id'] is num) ? (json['id'] as num).toInt() : 0,
      zone: (json['zone'] ?? '').toString(),
      name: (json['name'] ?? '').toString(),
      url: (json['url'] ?? '').toString(),
    );
  }
}
