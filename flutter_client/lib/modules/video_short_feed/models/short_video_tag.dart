/// 多标签短视频：一个标签下可配置多个文件夹，播放时按标签切换播放源。
class ShortVideoTag {
  final String id;
  final String name;
  final List<String> folders;

  const ShortVideoTag({
    required this.id,
    required this.name,
    required this.folders,
  });

  factory ShortVideoTag.fromJson(Map<String, dynamic> json) {
    final rawFolders = json['folders'];
    final folders = <String>[];
    if (rawFolders is List) {
      for (final f in rawFolders) {
        final p = f?.toString().trim() ?? '';
        if (p.isNotEmpty && !folders.contains(p)) folders.add(p);
      }
    }
    return ShortVideoTag(
      id: (json['id'] ?? '').toString(),
      name: (json['name'] ?? '').toString(),
      folders: folders,
    );
  }

  Map<String, dynamic> toJson() => <String, dynamic>{
    'id': id,
    'name': name,
    'folders': folders,
  };

  ShortVideoTag copyWith({String? id, String? name, List<String>? folders}) {
    return ShortVideoTag(
      id: id ?? this.id,
      name: name ?? this.name,
      folders: folders ?? this.folders,
    );
  }
}

/// 多标签短视频的完整配置：
/// 自定义标签列表 + 是否开启内置的「喜爱」标签（「全部」恒定存在，不在此存储）。
class ShortVideoTagConfig {
  final List<ShortVideoTag> tags;
  final bool favoriteEnabled;

  const ShortVideoTagConfig({
    required this.tags,
    required this.favoriteEnabled,
  });
}

/// 内置标签 id：不写入用户配置，固定排在自定义标签之前。
class ShortVideoTabs {
  static const String all = '__all__';
  static const String favorite = '__favorite__';
}
