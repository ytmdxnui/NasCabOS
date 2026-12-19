import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:get/get.dart';

import '../../../utils/toast_util.dart';
import '../controller/libtorrent_controller.dart';
import '../utils/lt_format.dart';
import '../utils/open_folder.dart';
import 'libtorrent_files_sheet.dart';
import 'libtorrent_task_actions.dart';
import 'libtorrent_task_tile.dart';

class LibtorrentDetailView extends StatefulWidget {
  final String hash;
  const LibtorrentDetailView({super.key, required this.hash});

  @override
  State<LibtorrentDetailView> createState() => _LibtorrentDetailViewState();
}

class _LibtorrentDetailViewState extends State<LibtorrentDetailView> {
  final ctrl = LibtorrentController.instance;

  @override
  Widget build(BuildContext context) {
    return DefaultTabController(
      length: 5,
      child: Scaffold(
        appBar: AppBar(
          title: Obx(() {
            final t = ctrl.findTorrent(widget.hash);
            final name = (t?['name'] ?? '').toString().trim();
            return Text(
              name.isNotEmpty ? name : widget.hash,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
            );
          }),
          bottom: TabBar(
            isScrollable: true,
            tabAlignment: TabAlignment.start,
            tabs: [
              Tab(text: 'libtorrent_tab_overview'.tr),
              Tab(text: 'libtorrent_tab_files'.tr),
              Tab(text: 'libtorrent_tab_peers'.tr),
              Tab(text: 'libtorrent_tab_stats'.tr),
              Tab(text: 'libtorrent_tab_diagnostics'.tr),
            ],
          ),
        ),
        body: TabBarView(
          children: [
            _OverviewTab(hash: widget.hash),
            LibtorrentFilesPanel(hash: widget.hash, embedded: true),
            _ConnectionsTab(hash: widget.hash),
            _StatsTab(hash: widget.hash),
            _DiagnosticsTab(hash: widget.hash),
          ],
        ),
      ),
    );
  }
}

String _fmtDateTime(dynamic raw) {
  if (raw is! num || raw <= 0) return '--';
  final ms = raw > 100000000000 ? raw.toInt() : raw.toInt() * 1000;
  final dt = DateTime.fromMillisecondsSinceEpoch(ms);
  String two(int n) => n.toString().padLeft(2, '0');
  return '${dt.year}-${two(dt.month)}-${two(dt.day)} ${two(dt.hour)}:${two(dt.minute)}';
}

String _fmtDuration(dynamic raw) {
  if (raw is! num || raw <= 0) return '--';
  return ltFmtEta(raw).replaceAll(RegExp(r'^--$'), '--');
}

class _OverviewTab extends StatelessWidget {
  final String hash;
  const _OverviewTab({required this.hash});

  @override
  Widget build(BuildContext context) {
    final ctrl = LibtorrentController.instance;
    return Obx(() {
      final t = ctrl.findTorrent(hash);
      if (t == null) {
        return Center(child: Text('libtorrent_task_not_found'.tr));
      }
      final theme = Theme.of(context);
      final state = ltTaskState(t);
      final progress =
          (t['progress'] is num) ? (t['progress'] as num).toDouble() : 0.0;
      final down = (t['download_rate'] is num)
          ? (t['download_rate'] as num).toDouble()
          : 0.0;
      final up = (t['upload_rate'] is num)
          ? (t['upload_rate'] as num).toDouble()
          : 0.0;
      final totalSize = (t['total_size'] is num) ? (t['total_size'] as num) : 0;
      final hasMeta = t['has_metadata'] == true;
      // 有元数据但还没选任何文件：进度不可用（分母为 0），不能显示成 100%。
      final awaitingFiles = t['awaiting_files'] == true;
      final paused = t['paused'] == true;
      final history = ctrl.historyFor(hash);
      final tags = ((t['tags'] as List?) ?? const []).cast<String>();

      return RefreshIndicator(
        onRefresh: () => ctrl.refreshAll(),
        child: ListView(
          padding: const EdgeInsets.fromLTRB(16, 12, 16, 32),
          children: [
            Row(
              children: [
                Icon(state.icon, color: state.color, size: 30),
                const SizedBox(width: 8),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        state.label,
                        style: TextStyle(
                          color: state.color,
                          fontWeight: FontWeight.w600,
                        ),
                      ),
                      if (tags.isNotEmpty) ...[
                        const SizedBox(height: 4),
                        Wrap(
                          spacing: 6,
                          runSpacing: 4,
                          children:
                              tags.map((e) => LtTagChip(name: e)).toList(),
                        ),
                      ],
                    ],
                  ),
                ),
                IconButton(
                  tooltip: paused ? 'task_resume'.tr : 'pause'.tr,
                  icon: Icon(paused ? Icons.play_arrow : Icons.pause),
                  onPressed: () => ctrl.togglePause(hash),
                ),
                PopupMenuButton<String>(
                  tooltip: 'more'.tr,
                  itemBuilder: (_) => ltTaskMenuItems(t),
                  onSelected: (v) => ltHandleTaskMenu(context, v, t),
                ),
              ],
            ),
            const SizedBox(height: 12),
            ClipRRect(
              borderRadius: BorderRadius.circular(6),
              child: LinearProgressIndicator(
                value: (hasMeta && !awaitingFiles || paused)
                    ? progress.clamp(0.0, 1.0)
                    : null,
                minHeight: 12,
                color: state.color,
                backgroundColor: state.color.withOpacity(0.15),
              ),
            ),
            const SizedBox(height: 8),
            Row(
              children: [
                Text(
                  hasMeta && !awaitingFiles
                      ? '${(progress * 100).toStringAsFixed(2)}%'
                      : '--',
                  style: const TextStyle(
                      fontSize: 20, fontWeight: FontWeight.w700),
                ),
                const Spacer(),
                Text(
                  totalSize > 0 ? ltFmtSize(totalSize) : '',
                  style: theme.textTheme.bodyMedium,
                ),
              ],
            ),
            const SizedBox(height: 4),
            Row(
              children: [
                Icon(Icons.arrow_downward,
                    size: 14, color: theme.colorScheme.primary),
                const SizedBox(width: 3),
                Text(ltFmtSpeed(down), style: const TextStyle(fontSize: 13)),
                const SizedBox(width: 14),
                Icon(Icons.arrow_upward,
                    size: 14, color: theme.colorScheme.tertiary),
                const SizedBox(width: 3),
                Text(ltFmtSpeed(up), style: const TextStyle(fontSize: 13)),
                const SizedBox(width: 14),
                Icon(Icons.schedule, size: 14, color: theme.colorScheme.onSurfaceVariant),
                const SizedBox(width: 3),
                Text(ltFmtEta(t['eta']), style: const TextStyle(fontSize: 13)),
              ],
            ),
            const SizedBox(height: 12),
            Card(
              margin: EdgeInsets.zero,
              child: Padding(
                padding: const EdgeInsets.fromLTRB(12, 10, 12, 8),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      'libtorrent_speed_chart'.tr,
                      style: theme.textTheme.labelMedium,
                    ),
                    const SizedBox(height: 6),
                    SizedBox(
                      height: 90,
                      width: double.infinity,
                      child: CustomPaint(
                        painter: _SparklinePainter(
                          values: history,
                          color: theme.colorScheme.primary,
                        ),
                      ),
                    ),
                    Align(
                      alignment: Alignment.centerRight,
                      child: Text(
                        'libtorrent_recent_minutes'.tr,
                        style: theme.textTheme.bodySmall?.copyWith(fontSize: 10),
                      ),
                    ),
                  ],
                ),
              ),
            ),
            const SizedBox(height: 12),
            Wrap(
              spacing: 8,
              runSpacing: 8,
              children: [
                OutlinedButton.icon(
                  onPressed: () => openLibtorrentFolder(
                      (t['save_path'] ?? '').toString()),
                  icon: const Icon(Icons.folder_open_outlined, size: 18),
                  label: Text('libtorrent_open_folder'.tr),
                ),
                OutlinedButton.icon(
                  onPressed: () async {
                    await Clipboard.setData(
                        ClipboardData(text: (t['infohash'] ?? '').toString()));
                    ToastUtil.show('libtorrent_copied'.tr);
                  },
                  icon: const Icon(Icons.tag, size: 18),
                  label: Text('libtorrent_copy_hash'.tr),
                ),
                OutlinedButton.icon(
                  onPressed: () => ltEditTaskTags(context, hash),
                  icon: const Icon(Icons.label_outline, size: 18),
                  label: Text('libtorrent_edit_tags'.tr),
                ),
                OutlinedButton.icon(
                  onPressed: () => ctrl.reannounce(hash),
                  icon: const Icon(Icons.refresh, size: 18),
                  label: Text('libtorrent_reannounce'.tr),
                ),
                OutlinedButton.icon(
                  onPressed: () => ctrl.setSequential(
                      hash, !(t['sequential'] == true)),
                  icon: const Icon(Icons.format_list_numbered, size: 18),
                  label: Text(t['sequential'] == true
                      ? 'libtorrent_sequential_off'.tr
                      : 'libtorrent_sequential_on'.tr),
                ),
              ],
            ),
            const SizedBox(height: 12),
            Card(
              margin: EdgeInsets.zero,
              child: Padding(
                padding: const EdgeInsets.symmetric(vertical: 4),
                child: Column(
                  children: [
                    _InfoRow(
                      label: 'libtorrent_info_hash',
                      value: (t['infohash'] ?? '').toString(),
                      mono: true,
                    ),
                    _InfoRow(
                      label: 'libtorrent_save_dir',
                      value: (t['save_path'] ?? '').toString(),
                    ),
                    _InfoRow(
                      label: 'libtorrent_added_at',
                      value: _fmtDateTime(t['added_at'] ?? t['added_time']),
                    ),
                    _InfoRow(
                      label: 'libtorrent_stats_downloaded',
                      value: ltFmtSize((t['downloaded'] as num?) ?? 0),
                    ),
                    _InfoRow(
                      label: 'libtorrent_stats_uploaded',
                      value: ltFmtSize((t['uploaded'] as num?) ?? 0),
                    ),
                    _InfoRow(
                      label: 'libtorrent_ratio',
                      value: ltFmtRatio(t['ratio']),
                    ),
                    _InfoRow(
                      label: 'libtorrent_peers_seeds',
                      value:
                          '${t['num_connections'] ?? t['num_peers'] ?? 0} / ${t['num_seeds'] ?? 0}',
                    ),
                    _InfoRow(
                      label: 'libtorrent_active_time',
                      value: _fmtDuration(t['active_time']),
                    ),
                  ],
                ),
              ),
            ),
          ],
        ),
      );
    });
  }
}

class _InfoRow extends StatelessWidget {
  final String label;
  final String value;
  final bool mono;
  const _InfoRow({required this.label, required this.value, this.mono = false});

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 7),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          SizedBox(
            width: 110,
            child: Text(
              label.tr,
              style: theme.textTheme.bodySmall,
            ),
          ),
          Expanded(
            child: SelectableText(
              value.isEmpty ? '--' : value,
              style: TextStyle(
                fontSize: 12.5,
                fontFamily: mono ? 'monospace' : null,
              ),
            ),
          ),
        ],
      ),
    );
  }
}

class _SparklinePainter extends CustomPainter {
  final List<double> values;
  final Color color;
  _SparklinePainter({required this.values, required this.color});

  @override
  void paint(Canvas canvas, Size size) {
    final gridPaint = Paint()
      ..color = color.withOpacity(0.15)
      ..strokeWidth = 1;
    for (var i = 1; i <= 3; i++) {
      final y = size.height * i / 4;
      canvas.drawLine(Offset(0, y), Offset(size.width, y), gridPaint);
    }
    if (values.length < 2) {
      final textPainter = TextPainter(
        text: const TextSpan(
          text: '--',
          style: TextStyle(fontSize: 11, color: Colors.grey),
        ),
        textDirection: TextDirection.ltr,
      )..layout();
      textPainter.paint(
        canvas,
        Offset((size.width - textPainter.width) / 2,
            (size.height - textPainter.height) / 2),
      );
      return;
    }
    var maxV = 1.0;
    for (final v in values) {
      if (v > maxV) maxV = v;
    }
    final path = Path();
    final fill = Path();
    final step = size.width / (values.length - 1);
    for (var i = 0; i < values.length; i++) {
      final x = step * i;
      final y = size.height - (values[i] / maxV) * (size.height - 4) - 2;
      if (i == 0) {
        path.moveTo(x, y);
        fill.moveTo(x, size.height);
        fill.lineTo(x, y);
      } else {
        path.lineTo(x, y);
        fill.lineTo(x, y);
      }
    }
    fill.lineTo(size.width, size.height);
    fill.close();
    canvas.drawPath(
      fill,
      Paint()..color = color.withOpacity(0.12),
    );
    canvas.drawPath(
      path,
      Paint()
        ..color = color
        ..strokeWidth = 1.8
        ..style = PaintingStyle.stroke
        ..strokeJoin = StrokeJoin.round,
    );
  }

  @override
  bool shouldRepaint(covariant _SparklinePainter oldDelegate) =>
      oldDelegate.values != values || oldDelegate.color != color;
}

class _ConnectionsTab extends StatefulWidget {
  final String hash;
  const _ConnectionsTab({required this.hash});

  @override
  State<_ConnectionsTab> createState() => _ConnectionsTabState();
}

class _ConnectionsTabState extends State<_ConnectionsTab> {
  final ctrl = LibtorrentController.instance;
  List<Map<String, dynamic>> _trackers = [];
  List<Map<String, dynamic>> _peers = [];
  bool _loading = true;
  Timer? _timer;

  @override
  void initState() {
    super.initState();
    _load();
    _timer = Timer.periodic(const Duration(seconds: 5), (_) => _load(silent: true));
  }

  @override
  void dispose() {
    _timer?.cancel();
    super.dispose();
  }

  Future<void> _load({bool silent = false}) async {
    final trackers = await ctrl.loadTrackers(widget.hash);
    final peers = await ctrl.loadPeers(widget.hash);
    if (!mounted) return;
    peers.sort((a, b) {
      final av = (a['download_rate'] is num) ? (a['download_rate'] as num) : 0;
      final bv = (b['download_rate'] is num) ? (b['download_rate'] as num) : 0;
      return bv.compareTo(av);
    });
    setState(() {
      _trackers = trackers;
      _peers = peers;
      _loading = false;
    });
  }

  Future<void> _addTracker() async {
    final tc = TextEditingController();
    final url = await showDialog<String>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: Text('libtorrent_add_tracker'.tr),
        content: TextField(
          controller: tc,
          autofocus: true,
          decoration: const InputDecoration(
            hintText: 'udp://tracker.example.com:1337/announce',
            border: OutlineInputBorder(),
          ),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(ctx).pop(),
            child: Text('cancel'.tr),
          ),
          TextButton(
            onPressed: () => Navigator.of(ctx).pop(tc.text.trim()),
            child: Text('add'.tr),
          ),
        ],
      ),
    );
    if (url != null && url.isNotEmpty) {
      final ok = await ctrl.addTracker(widget.hash, url);
      if (ok) await _load();
    }
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    if (_loading) return const Center(child: CircularProgressIndicator());
    return RefreshIndicator(
      onRefresh: () => _load(),
      child: ListView(
        padding: const EdgeInsets.fromLTRB(12, 8, 12, 24),
        children: [
          Row(
            children: [
              Text('libtorrent_trackers'.tr,
                  style: theme.textTheme.titleSmall),
              const SizedBox(width: 6),
              Text('${_trackers.length}', style: theme.textTheme.bodySmall),
              const Spacer(),
              TextButton.icon(
                onPressed: () =>
                    ctrl.reannounce(widget.hash).then((_) => _load()),
                icon: const Icon(Icons.refresh, size: 16),
                label: Text('libtorrent_reannounce'.tr),
              ),
              TextButton.icon(
                onPressed: _addTracker,
                icon: const Icon(Icons.add, size: 16),
                label: Text('libtorrent_add_tracker'.tr),
              ),
            ],
          ),
          if (_trackers.isEmpty)
            Padding(
              padding: const EdgeInsets.all(8),
              child: Text('libtorrent_no_trackers'.tr,
                  style: theme.textTheme.bodySmall),
            )
          else
            ..._trackers.map((tr) => _trackerTile(tr, theme)),
          const SizedBox(height: 12),
          Row(
            children: [
              Text('libtorrent_peer_list'.tr,
                  style: theme.textTheme.titleSmall),
              const SizedBox(width: 6),
              Text('${_peers.length}', style: theme.textTheme.bodySmall),
              const Spacer(),
              Text('libtorrent_peers_seeds'.tr,
                  style: theme.textTheme.bodySmall),
            ],
          ),
          if (_peers.isEmpty)
            Padding(
              padding: const EdgeInsets.all(8),
              child: Text('libtorrent_no_peers'.tr,
                  style: theme.textTheme.bodySmall),
            )
          else
            ..._peers.map((p) => _peerTile(p, theme)),
        ],
      ),
    );
  }

  Widget _trackerTile(Map<String, dynamic> tr, ThemeData theme) {
    final url = (tr['url'] ?? '').toString();
    final verified = tr['verified'] == true;
    final fails = tr['fails'] ?? 0;
    final seeds = tr['seeds'];
    final leech = tr['leechers'];
    final message = (tr['message'] ?? '').toString();
    final ok = verified || (fails is num && fails == 0 && message.isEmpty);
    return Card(
      margin: const EdgeInsets.symmetric(vertical: 3),
      child: ListTile(
        dense: true,
        leading: Icon(
          ok ? Icons.check_circle_outline : Icons.error_outline,
          color: ok ? Colors.green : Colors.orange,
          size: 20,
        ),
        title: Text(url, style: const TextStyle(fontSize: 12.5)),
        subtitle: Text(
          [
            if (seeds is num && seeds >= 0) 'S:$seeds',
            if (leech is num && leech >= 0) 'L:$leech',
            if (fails is num && fails > 0) 'fails:$fails',
            if (message.isNotEmpty) message,
          ].join(' · '),
          maxLines: 2,
          overflow: TextOverflow.ellipsis,
          style: theme.textTheme.bodySmall,
        ),
        trailing: IconButton(
          tooltip: 'delete'.tr,
          icon: const Icon(Icons.close, size: 18),
          onPressed: () async {
            await ctrl.removeTracker(widget.hash, url);
            await _load(silent: true);
          },
        ),
      ),
    );
  }

  Widget _peerTile(Map<String, dynamic> p, ThemeData theme) {
    final ip = (p['ip'] ?? '').toString();
    final client = (p['client'] ?? '').toString();
    final down = (p['download_rate'] is num)
        ? (p['download_rate'] as num).toDouble()
        : 0.0;
    final up = (p['upload_rate'] is num)
        ? (p['upload_rate'] as num).toDouble()
        : 0.0;
    final progress = (p['progress'] is num)
        ? (p['progress'] as num).toDouble()
        : 0.0;
    final seed = p['seed'] == true;
    final incoming = p['incoming'] == true;
    final utp = p['utp'] == true;
    return Card(
      margin: const EdgeInsets.symmetric(vertical: 2),
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
        child: Row(
          children: [
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Row(
                    children: [
                      Text(ip, style: const TextStyle(fontSize: 12.5)),
                      const SizedBox(width: 6),
                      if (seed)
                        _miniTag('libtorrent_seed'.tr, Colors.green),
                      if (incoming)
                        _miniTag('libtorrent_incoming'.tr, Colors.blue),
                      _miniTag(utp ? 'uTP' : 'TCP',
                          utp ? Colors.teal : Colors.grey),
                    ],
                  ),
                  const SizedBox(height: 2),
                  Text(
                    client.isEmpty ? '--' : client,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: theme.textTheme.bodySmall?.copyWith(fontSize: 11),
                  ),
                ],
              ),
            ),
            Column(
              crossAxisAlignment: CrossAxisAlignment.end,
              children: [
                Text('↓ ${ltFmtSpeed(down)}  ↑ ${ltFmtSpeed(up)}',
                    style: const TextStyle(fontSize: 11.5)),
                const SizedBox(height: 2),
                Text('${(progress * 100).toStringAsFixed(1)}%',
                    style: theme.textTheme.bodySmall?.copyWith(fontSize: 11)),
              ],
            ),
          ],
        ),
      ),
    );
  }

  Widget _miniTag(String text, Color color) {
    return Container(
      margin: const EdgeInsets.only(right: 4),
      padding: const EdgeInsets.symmetric(horizontal: 4, vertical: 1),
      decoration: BoxDecoration(
        color: color.withOpacity(0.15),
        borderRadius: BorderRadius.circular(4),
      ),
      child: Text(text,
          style: TextStyle(fontSize: 9.5, color: color, fontWeight: FontWeight.w500)),
    );
  }
}

class _StatsTab extends StatelessWidget {
  final String hash;
  const _StatsTab({required this.hash});

  @override
  Widget build(BuildContext context) {
    final ctrl = LibtorrentController.instance;
    return Obx(() {
      final t = ctrl.findTorrent(hash);
      if (t == null) {
        return Center(child: Text('libtorrent_task_not_found'.tr));
      }
      final downloaded = (t['downloaded'] as num?) ?? 0;
      final uploaded = (t['uploaded'] as num?) ?? 0;
      final down = (t['download_rate'] as num?) ?? 0;
      final up = (t['upload_rate'] as num?) ?? 0;
      return ListView(
        padding: const EdgeInsets.fromLTRB(16, 12, 16, 24),
        children: [
          Card(
            margin: EdgeInsets.zero,
            child: Padding(
              padding: const EdgeInsets.symmetric(vertical: 4),
              child: Column(
                children: [
                  _InfoRow(
                    label: 'libtorrent_stats_downloaded',
                    value: ltFmtSize(downloaded),
                  ),
                  _InfoRow(
                    label: 'libtorrent_stats_uploaded',
                    value: ltFmtSize(uploaded),
                  ),
                  _InfoRow(
                    label: 'libtorrent_stats_current_speed',
                    value: '↓ ${ltFmtSpeed(down.toDouble())}  ↑ ${ltFmtSpeed(up.toDouble())}',
                  ),
                  _InfoRow(
                    label: 'libtorrent_ratio',
                    value: ltFmtRatio(t['ratio']),
                  ),
                  _InfoRow(
                    label: 'libtorrent_peers_seeds',
                    value:
                        '${t['num_connections'] ?? t['num_peers'] ?? 0} / ${t['num_seeds'] ?? 0}',
                  ),
                  _InfoRow(
                    label: 'libtorrent_active_time',
                    value: _fmtDuration(t['active_time']),
                  ),
                  _InfoRow(
                    label: 'libtorrent_state_label',
                    value: ltTaskState(t).label,
                  ),
                ],
              ),
            ),
          ),
          const SizedBox(height: 10),
          Text(
            'libtorrent_stats_note'.tr,
            style: Theme.of(context).textTheme.bodySmall,
          ),
        ],
      );
    });
  }
}

class _DiagnosticsTab extends StatefulWidget {
  final String hash;
  const _DiagnosticsTab({required this.hash});

  @override
  State<_DiagnosticsTab> createState() => _DiagnosticsTabState();
}

class _DiagnosticsTabState extends State<_DiagnosticsTab> {
  final ctrl = LibtorrentController.instance;
  bool _checking = false;

  Future<void> _runCheck() async {
    setState(() => _checking = true);
    await ctrl.runPortCheck();
    if (mounted) setState(() => _checking = false);
  }

  String _portStatusLabel(String s) {
    switch (s) {
      case 'open':
        return 'libtorrent_port_open'.tr;
      case 'mapped':
        return 'libtorrent_port_mapped'.tr;
      case 'closed':
        return 'libtorrent_port_closed'.tr;
      default:
        return 'libtorrent_port_unknown'.tr;
    }
  }

  Color _portColor(String s) {
    if (s == 'open' || s == 'mapped') return Colors.green;
    if (s == 'closed') return Colors.red;
    return Colors.orange;
  }

  @override
  Widget build(BuildContext context) {
    return Obx(() {
      final ctrl = LibtorrentController.instance;
      final t = ctrl.findTorrent(widget.hash);
      final ps = ctrl.portStatus;
      final status = (ps['port_status'] ?? 'unknown').toString();
      final color = _portColor(status);
      final theme = Theme.of(context);
      return ListView(
        padding: const EdgeInsets.fromLTRB(16, 12, 16, 24),
        children: [
          Card(
            margin: EdgeInsets.zero,
            child: Padding(
              padding: const EdgeInsets.all(12),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Row(
                    children: [
                      Icon(Icons.circle, color: color, size: 12),
                      const SizedBox(width: 6),
                      Text(
                        _portStatusLabel(status),
                        style: TextStyle(color: color, fontWeight: FontWeight.w600),
                      ),
                      const Spacer(),
                      TextButton.icon(
                        onPressed: _checking ? null : _runCheck,
                        icon: _checking
                            ? const SizedBox(
                                width: 14,
                                height: 14,
                                child: CircularProgressIndicator(strokeWidth: 2),
                              )
                            : const Icon(Icons.network_check, size: 16),
                        label: Text('libtorrent_port_check'.tr),
                      ),
                    ],
                  ),
                  const SizedBox(height: 6),
                  _diagLine('libtorrent_listen_port', '${ps['listen_port'] ?? '--'}'),
                  _diagLine('libtorrent_nat_type',
                      (ps['nat_type'] ?? 'unknown').toString()),
                  _diagLine('libtorrent_incoming_conn',
                      '${ps['incoming_connections'] ?? 0}'),
                  _diagLine('libtorrent_dht_nodes',
                      '${ctrl.stats['dht_nodes'] ?? ps['dht_nodes'] ?? 0}'),
                  const SizedBox(height: 6),
                  Text(
                    'libtorrent_port_hint'.tr,
                    style: theme.textTheme.bodySmall,
                  ),
                ],
              ),
            ),
          ),
          const SizedBox(height: 12),
          Card(
            margin: EdgeInsets.zero,
            child: Padding(
              padding: const EdgeInsets.all(12),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text('libtorrent_error_log'.tr,
                      style: theme.textTheme.titleSmall),
                  const SizedBox(height: 6),
                  Text(
                    (t?['error'] ?? '').toString().isNotEmpty
                        ? (t!['error']).toString()
                        : 'libtorrent_no_error'.tr,
                    style: TextStyle(
                      fontSize: 12,
                      color: (t?['error'] ?? '').toString().isNotEmpty
                          ? Colors.red
                          : theme.textTheme.bodySmall?.color,
                    ),
                  ),
                  const SizedBox(height: 10),
                  Text('libtorrent_piece_map'.tr,
                      style: theme.textTheme.titleSmall),
                  const SizedBox(height: 6),
                  _FileDistributionBar(hash: widget.hash),
                  const SizedBox(height: 4),
                  Text(
                    'libtorrent_piece_map_hint'.tr,
                    style: theme.textTheme.bodySmall,
                  ),
                ],
              ),
            ),
          ),
        ],
      );
    });
  }

  Widget _diagLine(String label, String value) {
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 2),
      child: Row(
        children: [
          Expanded(
            child: Text(label.tr,
                style: const TextStyle(fontSize: 12.5)),
          ),
          Text(value, style: const TextStyle(fontSize: 12.5)),
        ],
      ),
    );
  }
}

class _FileDistributionBar extends StatelessWidget {
  final String hash;
  const _FileDistributionBar({required this.hash});

  @override
  Widget build(BuildContext context) {
    final ctrl = LibtorrentController.instance;
    return Obx(() {
      final t = ctrl.findTorrent(hash);
      final progress = (t?['progress'] is num)
          ? (t!['progress'] as num).toDouble()
          : 0.0;
      final awaitingFiles = t?['awaiting_files'] == true;
      final color = t != null ? ltTaskState(t).color : Colors.grey;
      return ClipRRect(
        borderRadius: BorderRadius.circular(4),
        child: LinearProgressIndicator(
          value: awaitingFiles ? null : progress.clamp(0.0, 1.0),
          minHeight: 10,
          color: color,
        ),
      );
    });
  }
}
