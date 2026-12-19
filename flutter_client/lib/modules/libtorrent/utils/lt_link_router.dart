/// 链接类型识别 —— 与服务端 libtorrentLinkRouter.js 保持一致的判定口径。
///
/// 用途：添加任务弹窗里粘贴多条链接时，前端预先分类并给用户看「N 条 BT / M 条直链」，
/// 让「自动路由」是可见的，而不是悄悄分流。真正的路由在后端 add 接口里完成，
/// 这里只做展示与计数（未知类型会原样提交，由后端判定）。
enum LtLinkKind { magnet, torrentUrl, direct, base64, ed2k, unknown }

class LtClassifiedLink {
  final String raw;
  final String url;
  final LtLinkKind kind;
  const LtClassifiedLink(this.raw, this.url, this.kind);

  bool get isBitTorrent =>
      kind == LtLinkKind.magnet ||
      kind == LtLinkKind.torrentUrl ||
      kind == LtLinkKind.base64;

  bool get isDirect => kind == LtLinkKind.direct;

  bool get isEd2k => kind == LtLinkKind.ed2k;
}

final _magnetRe = RegExp(r'^magnet:\?', caseSensitive: false);
final _httpRe = RegExp(r'^https?://', caseSensitive: false);
final _ftpRe = RegExp(r'^ftp://', caseSensitive: false);
final _sftpRe = RegExp(r'^sftp://', caseSensitive: false);
final _ed2kRe = RegExp(r'^ed2k://', caseSensitive: false);
final _torrentExtRe = RegExp(r'\.torrent(?:[?#].*)?$', caseSensitive: false);
final _base64Re = RegExp(r'^[A-Za-z0-9+/=\r\n]{200,}$');
final _thunderRe = RegExp(r'^thunder://', caseSensitive: false);

LtClassifiedLink classifyLink(String raw) {
  final s = raw.trim();
  if (s.isEmpty) return LtClassifiedLink(raw, '', LtLinkKind.unknown);

  if (!s.contains('://') && _base64Re.hasMatch(s)) {
    return LtClassifiedLink(raw, s.replaceAll(RegExp(r'\s+'), ''),
        LtLinkKind.base64);
  }
  if (_magnetRe.hasMatch(s)) {
    return LtClassifiedLink(raw, s, LtLinkKind.magnet);
  }
  if (_ed2kRe.hasMatch(s)) {
    return LtClassifiedLink(raw, s, LtLinkKind.ed2k);
  }
  if (_httpRe.hasMatch(s) || _ftpRe.hasMatch(s) || _sftpRe.hasMatch(s)) {
    if (_torrentExtRe.hasMatch(s)) {
      return LtClassifiedLink(raw, s, LtLinkKind.torrentUrl);
    }
    return LtClassifiedLink(raw, s, LtLinkKind.direct);
  }
  // 迅雷专用链：后端会解码成真实直链交给 aria2，这里同样归为直链。
  if (_thunderRe.hasMatch(s)) {
    return LtClassifiedLink(raw, s, LtLinkKind.direct);
  }
  return LtClassifiedLink(raw, s, LtLinkKind.unknown);
}

/// 批量分类一行一条的源文本。
List<LtClassifiedLink> classifyLinks(String text) {
  return text
      .split(RegExp(r'[\r\n]+'))
      .map((e) => e.trim())
      .where((e) => e.isNotEmpty)
      .map(classifyLink)
      .toList();
}
