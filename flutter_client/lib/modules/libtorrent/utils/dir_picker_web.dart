import 'dart:js_interop';
import 'dart:js_interop_unsafe';

import 'package:web/web.dart' as web;

Future<String?> pickDirectoryPath() async {
  final w = web.window as JSObject;
  if (!w.hasProperty('electronAPI'.toJS).toDart) return null;
  try {
    final api = w.getProperty<JSObject>('electronAPI'.toJS);
    if (!api.hasProperty('selectDirectories'.toJS).toDart) return null;
    final res = await api
        .callMethod<JSPromise<JSAny?>>('selectDirectories'.toJS)
        .toDart;
    if (res == null || res.isUndefinedOrNull) return null;
    final d = res.dartify();
    if (d is String && d.trim().isNotEmpty) return d;
    if (d is List && d.isNotEmpty) {
      final first = d.first?.toString() ?? '';
      return first.trim().isEmpty ? null : first;
    }
  } catch (_) {}
  return null;
}
