String ltFmtSize(num bytes) {
  if (bytes <= 0) return '0 B';
  if (bytes < 1024) return '${bytes.toStringAsFixed(0)} B';
  if (bytes < 1024 * 1024) return '${(bytes / 1024).toStringAsFixed(1)} KB';
  if (bytes < 1024 * 1024 * 1024) {
    return '${(bytes / 1024 / 1024).toStringAsFixed(1)} MB';
  }
  if (bytes < 1024 * 1024 * 1024 * 1024) {
    return '${(bytes / 1024 / 1024 / 1024).toStringAsFixed(2)} GB';
  }
  return '${(bytes / 1024 / 1024 / 1024 / 1024).toStringAsFixed(2)} TB';
}

/// 只以 G / M 为单位显示体积（磁力角标用），不会出现 B / KB。
String ltFmtSizeGM(num bytes) {
  if (bytes <= 0) return '';
  if (bytes >= 1024 * 1024 * 1024) {
    final g = bytes / (1024 * 1024 * 1024);
    return '${g.toStringAsFixed(g >= 100 ? 0 : 1)}G';
  }
  final m = bytes / (1024 * 1024);
  return '${m.toStringAsFixed(m >= 100 ? 0 : 1)}M';
}

String ltFmtSpeed(double bps) {
  if (bps <= 0) return '0 B/s';
  return '${ltFmtSize(bps)}/s';
}

String ltFmtEta(dynamic raw) {
  if (raw is! num || raw < 0) return '--';
  final sec = raw.toInt();
  if (sec == 0) return '0s';
  if (sec < 60) return '${sec}s';
  if (sec < 3600) {
    return '${sec ~/ 60}m ${(sec % 60).toString().padLeft(2, '0')}s';
  }
  if (sec < 86400) {
    final h = sec ~/ 3600;
    final m = (sec % 3600) ~/ 60;
    return '${h}h ${m.toString().padLeft(2, '0')}m';
  }
  final d = sec ~/ 86400;
  final h = (sec % 86400) ~/ 3600;
  return '${d}d ${h}h';
}

String ltFmtRatio(dynamic raw) {
  if (raw is! num) return '0.00';
  return raw.toDouble().toStringAsFixed(2);
}
