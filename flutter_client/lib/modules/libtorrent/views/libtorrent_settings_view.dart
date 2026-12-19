import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:get/get.dart';

import '../../../utils/toast_util.dart';
import '../../files/views/folder_picker_dialog.dart';
import '../controller/libtorrent_controller.dart';

class _SettingSection {
  final String id;
  final IconData icon;
  final String titleKey;
  const _SettingSection(this.id, this.icon, this.titleKey);
}

const _sections = [
  _SettingSection('network', Icons.wifi_tethering, 'libtorrent_settings_network'),
  _SettingSection('download', Icons.download_outlined, 'libtorrent_settings_download'),
  _SettingSection('aria2', Icons.cloud_download_outlined, 'libtorrent_settings_aria2'),
  _SettingSection('ed2k', Icons.swap_vert_circle_outlined, 'libtorrent_settings_ed2k'),
  _SettingSection('disk', Icons.storage_outlined, 'libtorrent_settings_disk'),
  _SettingSection('interface', Icons.palette_outlined, 'libtorrent_settings_interface'),
  _SettingSection('automation', Icons.schedule_outlined, 'libtorrent_settings_automation'),
  _SettingSection('system', Icons.settings_suggest_outlined, 'libtorrent_settings_system'),
  _SettingSection('account', Icons.manage_accounts_outlined, 'libtorrent_settings_account'),
];

/// 种子下载设置：左侧分类菜单 + 右侧配置项。
class LibtorrentSettingsView extends StatefulWidget {
  const LibtorrentSettingsView({super.key});

  @override
  State<LibtorrentSettingsView> createState() => _LibtorrentSettingsViewState();
}

class _LibtorrentSettingsViewState extends State<LibtorrentSettingsView> {
  final ctrl = LibtorrentController.instance;
  final _dirCtrl = TextEditingController();
  final _portCtrl = TextEditingController();
  final _connCtrl = TextEditingController();
  final _peersPerTaskCtrl = TextEditingController();
  final _uploadsPerTaskCtrl = TextEditingController();
  final _downCtrl = TextEditingController();
  final _upCtrl = TextEditingController();
  final _activeDownCtrl = TextEditingController();
  final _activeSeedsCtrl = TextEditingController();
  final _activeLimitCtrl = TextEditingController();
  final _minFreeCtrl = TextEditingController();
  final _trashDaysCtrl = TextEditingController();
  final _hardlinkCtrl = TextEditingController();
  final _trackerCtrl = TextEditingController();
  // aria2 设置项
  final _aria2PathCtrl = TextEditingController();
  final _aria2MaxTasksCtrl = TextEditingController();
  final _aria2MinSeedsCtrl = TextEditingController();
  final _aria2MinSpeedCtrl = TextEditingController();
  final _aria2StallCtrl = TextEditingController();
  final _aria2MetaCtrl = TextEditingController();
  /// 下载代理（空=仅直连；非空=直连失败自动改走代理）
  final _downloadProxyCtrl = TextEditingController();
  // eD2K 设置项
  final _ed2kBinCtrl = TextEditingController();
  final _ed2kIncomingCtrl = TextEditingController();
  final _ed2kUpCtrl = TextEditingController();
  final _ed2kDownCtrl = TextEditingController();
  final _ed2kMaxSourcesCtrl = TextEditingController();
  final _ed2kMinFreeCtrl = TextEditingController();
  final _ed2kProxyHostCtrl = TextEditingController();
  final _ed2kProxyPortCtrl = TextEditingController();
  final _ed2kServerUrlCtrl = TextEditingController();
  final _ed2kServerHoursCtrl = TextEditingController();

  bool _loaded = false;
  bool _upnp = true;
  bool _natpmp = true;
  bool _dht = true;
  bool _lsd = true;
  bool _autoStart = true;
  bool _sequentialDefault = false;
  bool _notifyCompleted = true;
  bool _autoHardlink = false;
  bool _autoAddTrackers = false;
  int _encryption = 1;
  String _section = 'network';
  // aria2 开关
  bool _aria2Enabled = false;
  bool _aria2AutoOffload = true;
  // eD2K 开关
  bool _ed2kEnabled = false;
  bool _ed2kConnect = true;
  bool _ed2kKad = true;
  bool _ed2kProxyEnabled = true;
  String _ed2kProxyType = 'http';
  bool _ed2kServerAutoUpdate = true;
  List<String> _ed2kServerUrls = [];

  @override
  void initState() {
    super.initState();
    _init();
  }

  Future<void> _init() async {
    await ctrl.loadSettings();
    if (!mounted) return;
    final s = ctrl.settings;
    _dirCtrl.text = (s['save_dir'] ?? '').toString();
    _portCtrl.text = (s['peer_port'] ?? 51413).toString();
    _connCtrl.text = (s['connections_limit'] ?? 200).toString();
    _peersPerTaskCtrl.text = (s['max_peers_per_torrent'] ?? 100).toString();
    _uploadsPerTaskCtrl.text = (s['max_uploads_per_torrent'] ?? 20).toString();
    _downCtrl.text =
        (((s['download_rate_limit'] ?? 0) as num) / 1024).round().toString();
    _upCtrl.text =
        (((s['upload_rate_limit'] ?? 0) as num) / 1024).round().toString();
    _activeDownCtrl.text = (s['active_downloads'] ?? 5).toString();
    _activeSeedsCtrl.text = (s['active_seeds'] ?? 5).toString();
    _activeLimitCtrl.text = (s['active_limit'] ?? 8).toString();
    _upnp = s['enable_upnp'] != false;
    _natpmp = s['enable_natpmp'] != false;
    _dht = s['enable_dht'] != false;
    _lsd = s['enable_lsd'] != false;
    _autoStart = s['auto_start'] != false;
    _sequentialDefault = s['sequential_default'] == true;
    _notifyCompleted = s['notify_completed'] != false;
    _autoHardlink = s['auto_hardlink'] == true;
    _autoAddTrackers = s['auto_add_trackers'] == true;
    _minFreeCtrl.text = (s['min_free_space_gb'] ?? 0).toString();
    _trashDaysCtrl.text = (s['trash_retention_days'] ?? 0).toString();
    _hardlinkCtrl.text = (s['hardlink_dir'] ?? '').toString();
    // aria2
    _aria2Enabled = s['aria2_enabled'] == true;
    _aria2AutoOffload = s['aria2_auto_offload'] != false;
    _aria2PathCtrl.text = (s['aria2_path'] ?? '').toString();
    _aria2MaxTasksCtrl.text = (s['aria2_max_tasks'] ?? 3).toString();
    _aria2MinSeedsCtrl.text = (s['aria2_min_seeds'] ?? 10).toString();
    _aria2MinSpeedCtrl.text = (s['aria2_min_speed_kbps'] ?? 100).toString();
    _aria2StallCtrl.text = (s['aria2_stall_minutes'] ?? 5).toString();
    _aria2MetaCtrl.text = (s['aria2_meta_timeout_sec'] ?? 15).toString();
    _downloadProxyCtrl.text = (s['download_proxy'] ?? '').toString();
    // eD2K
    _ed2kEnabled = s['ed2k_enabled'] == true;
    _ed2kConnect = s['ed2k_connect_ed2k'] != false;
    _ed2kKad = s['ed2k_kad_enabled'] != false;
    _ed2kProxyEnabled = s['ed2k_proxy_enabled'] != false;
    final pt = (s['ed2k_proxy_type'] ?? 'http').toString();
    _ed2kProxyType =
        ['http', 'socks5', 'socks4', 'socks4a'].contains(pt) ? pt : 'http';
    _ed2kBinCtrl.text = (s['ed2k_bin_dir'] ?? '').toString();
    _ed2kIncomingCtrl.text = (s['ed2k_incoming_dir'] ?? '').toString();
    _ed2kUpCtrl.text = (s['ed2k_max_upload_kbps'] ?? 0).toString();
    _ed2kDownCtrl.text = (s['ed2k_max_download_kbps'] ?? 0).toString();
    _ed2kMaxSourcesCtrl.text = (s['ed2k_max_sources'] ?? 300).toString();
    _ed2kMinFreeCtrl.text = (s['ed2k_min_free_mb'] ?? 100).toString();
    _ed2kProxyHostCtrl.text = (s['ed2k_proxy_host'] ?? '127.0.0.1').toString();
    _ed2kProxyPortCtrl.text = (s['ed2k_proxy_port'] ?? 65532).toString();
    _ed2kServerAutoUpdate = s['ed2k_server_auto_update'] != false;
    final rawUrls = s['ed2k_server_met_urls'];
    _ed2kServerUrls = rawUrls is List
        ? rawUrls.map((e) => e.toString()).where((e) => e.isNotEmpty).toList()
        : <String>[];
    _ed2kServerHoursCtrl.text = (s['ed2k_server_update_hours'] ?? 24).toString();
    await ctrl.loadTrackerList();
    if (_ed2kEnabled) ctrl.refreshEd2kServerCount();
    _encryption = (s['encryption'] is num)
        ? (s['encryption'] as num).toInt().clamp(0, 2)
        : 1;
    setState(() => _loaded = true);
  }

  @override
  void dispose() {
    _dirCtrl.dispose();
    _portCtrl.dispose();
    _connCtrl.dispose();
    _peersPerTaskCtrl.dispose();
    _uploadsPerTaskCtrl.dispose();
    _downCtrl.dispose();
    _upCtrl.dispose();
    _activeDownCtrl.dispose();
    _activeSeedsCtrl.dispose();
    _activeLimitCtrl.dispose();
    _minFreeCtrl.dispose();
    _trashDaysCtrl.dispose();
    _hardlinkCtrl.dispose();
    _trackerCtrl.dispose();
    _aria2PathCtrl.dispose();
    _aria2MaxTasksCtrl.dispose();
    _aria2MinSeedsCtrl.dispose();
    _aria2MinSpeedCtrl.dispose();
    _aria2StallCtrl.dispose();
    _aria2MetaCtrl.dispose();
    _downloadProxyCtrl.dispose();
    _ed2kBinCtrl.dispose();
    _ed2kIncomingCtrl.dispose();
    _ed2kUpCtrl.dispose();
    _ed2kDownCtrl.dispose();
    _ed2kMaxSourcesCtrl.dispose();
    _ed2kMinFreeCtrl.dispose();
    _ed2kProxyHostCtrl.dispose();
    _ed2kProxyPortCtrl.dispose();
    _ed2kServerUrlCtrl.dispose();
    _ed2kServerHoursCtrl.dispose();
    super.dispose();
  }

  int _parse(TextEditingController c, int def, {int min = 0, int max = 1000000000}) {
    final n = int.tryParse(c.text.trim());
    if (n == null) return def;
    return n.clamp(min, max);
  }

  /// 端口状态原始值是 open/mapped/closed/unknown，直接显示英文对用户不友好。
  String _portStatusLabel(String status) {
    switch (status) {
      case 'open':
        return 'libtorrent_port_open'.tr;
      case 'mapped':
        return 'libtorrent_port_mapped'.tr;
      case 'closed':
        return 'libtorrent_port_closed'.tr;
      case 'unknown':
        return 'libtorrent_port_unknown'.tr;
      default:
        return status;
    }
  }

  String _natTypeLabel(String nat) {
    switch (nat) {
      case 'open':
        return 'libtorrent_nat_open'.tr;
      case 'cone':
        return 'libtorrent_nat_cone'.tr;
      case 'symmetric':
        return 'libtorrent_nat_symmetric'.tr;
      case 'blocked':
        return 'libtorrent_nat_blocked'.tr;
      case 'probing':
        return 'libtorrent_nat_probing'.tr;
      default:
        return nat.isEmpty ? '-' : nat;
    }
  }

  /// 端口检测返回的 advice 是给用户看的建议，必须翻译成可读文案。
  String _adviceLabel(String advice) {
    switch (advice) {
      case 'reachable':
        return 'libtorrent_nat_advice_reachable'.tr;
      case 'symmetric_need_relay':
        return 'libtorrent_nat_advice_symmetric'.tr;
      case 'stun_blocked':
        return 'libtorrent_nat_advice_blocked'.tr;
      case 'port_map_required':
        return 'libtorrent_nat_advice_port_map'.tr;
      default:
        return '';
    }
  }

  Future<void> _pickDir() async {
    final picked = await showFolderPickerBottomSheet(
      context,
      multiSelect: false,
      allowFileSelect: false,
    );
    if (!mounted || picked == null || picked.isEmpty) return;
    final path = picked.first.trim();
    if (path.isEmpty) return;
    setState(() => _dirCtrl.text = path);
  }

  Future<void> _pickHardlinkDir() async {
    final picked = await showFolderPickerBottomSheet(
      context,
      multiSelect: false,
      allowFileSelect: false,
    );
    if (!mounted || picked == null || picked.isEmpty) return;
    final path = picked.first.trim();
    if (path.isEmpty) return;
    setState(() => _hardlinkCtrl.text = path);
  }

  Future<void> _addTracker() async {
    final url = _trackerCtrl.text.trim();
    if (url.isEmpty) return;
    final ok = await ctrl.trackerListAction('add', url: url);
    if (ok && mounted) _trackerCtrl.clear();
  }

  Future<void> _applyTrackers() async {
    await ctrl.applyTrackersToAll();
  }

  void _addEd2kServerUrl() {
    final url = _ed2kServerUrlCtrl.text.trim();
    if (url.isEmpty) return;
    if (!RegExp(r'^https?://', caseSensitive: false).hasMatch(url)) {
      ToastUtil.show('libtorrent_ed2k_server_invalid'.tr);
      return;
    }
    setState(() {
      if (!_ed2kServerUrls.any(
          (e) => e.toLowerCase() == url.toLowerCase())) {
        _ed2kServerUrls.add(url);
      }
      _ed2kServerUrlCtrl.clear();
    });
  }

  Future<void> _updateEd2kServers() async {
    final urls = List<String>.from(_ed2kServerUrls);
    if (urls.isEmpty) {
      ToastUtil.show('libtorrent_ed2k_server_empty'.tr);
      return;
    }
    // 先保存当前编辑，确保后端使用最新 URL（尤其用户刚加了一条还没保存）
    await _save();
    await ctrl.ed2kUpdateServers(urls);
  }

  Future<void> _save() async {
    final dir = _dirCtrl.text.trim();
    if (dir.isEmpty) {
      ToastUtil.show('libtorrent_dir_not_set'.tr);
      return;
    }
    final patch = <String, dynamic>{
      'save_dir': dir,
      'peer_port': _parse(_portCtrl, 51413, min: 1, max: 65535),
      'connections_limit': _parse(_connCtrl, 200, min: 1, max: 100000),
      'max_peers_per_torrent': _parse(_peersPerTaskCtrl, 100, min: 4, max: 1000),
      'max_uploads_per_torrent':
          _parse(_uploadsPerTaskCtrl, 20, min: 1, max: 100),
      'download_rate_limit': _parse(_downCtrl, 0, max: 1000000) * 1024,
      'upload_rate_limit': _parse(_upCtrl, 0, max: 1000000) * 1024,
      'active_downloads': _parse(_activeDownCtrl, 5, min: 1, max: 100),
      'active_seeds': _parse(_activeSeedsCtrl, 5, min: 1, max: 100),
      'active_limit': _parse(_activeLimitCtrl, 8, min: 1, max: 200),
      'enable_upnp': _upnp,
      'enable_natpmp': _natpmp,
      'enable_dht': _dht,
      'enable_lsd': _lsd,
      'encryption': _encryption,
      'auto_start': _autoStart,
      'sequential_default': _sequentialDefault,
      'notify_completed': _notifyCompleted,
      'min_free_space_gb': _parse(_minFreeCtrl, 0, max: 1000000),
      'trash_retention_days': _parse(_trashDaysCtrl, 0, max: 3650),
      'auto_hardlink': _autoHardlink,
      'hardlink_dir': _hardlinkCtrl.text.trim(),
      'auto_add_trackers': _autoAddTrackers,
      // aria2
      'aria2_enabled': _aria2Enabled,
      'aria2_auto_offload': _aria2AutoOffload,
      'aria2_path': _aria2PathCtrl.text.trim(),
      'aria2_max_tasks': _parse(_aria2MaxTasksCtrl, 3, min: 1, max: 20),
      'aria2_min_seeds': _parse(_aria2MinSeedsCtrl, 10, max: 1000),
      'aria2_min_speed_kbps': _parse(_aria2MinSpeedCtrl, 100, max: 1000000),
      'aria2_stall_minutes': _parse(_aria2StallCtrl, 5, min: 1, max: 1440),
      'aria2_meta_timeout_sec': _parse(_aria2MetaCtrl, 15, min: 3, max: 600),
      'download_proxy': _downloadProxyCtrl.text.trim(),
      // eD2K
      'ed2k_enabled': _ed2kEnabled,
      'ed2k_connect_ed2k': _ed2kConnect,
      'ed2k_kad_enabled': _ed2kKad,
      'ed2k_proxy_enabled': _ed2kProxyEnabled,
      'ed2k_proxy_type': _ed2kProxyType,
      'ed2k_bin_dir': _ed2kBinCtrl.text.trim(),
      'ed2k_incoming_dir': _ed2kIncomingCtrl.text.trim(),
      'ed2k_max_upload_kbps': _parse(_ed2kUpCtrl, 0, max: 10000000),
      'ed2k_max_download_kbps': _parse(_ed2kDownCtrl, 0, max: 10000000),
      'ed2k_max_sources': _parse(_ed2kMaxSourcesCtrl, 300, max: 100000),
      'ed2k_min_free_mb': _parse(_ed2kMinFreeCtrl, 100, max: 10000000),
      'ed2k_proxy_host': _ed2kProxyHostCtrl.text.trim(),
      'ed2k_proxy_port': _parse(_ed2kProxyPortCtrl, 65532, min: 1, max: 65535),
      'ed2k_server_met_urls': _ed2kServerUrls,
      'ed2k_server_auto_update': _ed2kServerAutoUpdate,
      'ed2k_server_update_hours': _parse(_ed2kServerHoursCtrl, 24, min: 1, max: 720),
    };
    await ctrl.saveSettings(patch);
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Scaffold(
      appBar: AppBar(
        title: Text('libtorrent_settings'.tr),
        actions: [
          Obx(
            () => TextButton(
              onPressed: ctrl.savingSettings.value ? null : _save,
              child: Text('libtorrent_save'.tr),
            ),
          ),
        ],
      ),
      body: !_loaded
          ? const Center(child: CircularProgressIndicator())
          : LayoutBuilder(builder: (context, constraints) {
              final wide = constraints.maxWidth >= 720;
              return Row(
                children: [
                  if (wide) ...[
                    SizedBox(
                      width: 200,
                      child: Material(
                        color: theme.colorScheme.surfaceContainerLow,
                        child: ListView(
                          padding: const EdgeInsets.symmetric(vertical: 8),
                          children: _sections
                              .map((s) => _sideItem(s, theme))
                              .toList(),
                        ),
                      ),
                    ),
                    const VerticalDivider(width: 1),
                  ],
                  Expanded(
                    child: Column(
                      children: [
                        if (!wide)
                          SizedBox(
                            height: 48,
                            child: ListView.separated(
                              scrollDirection: Axis.horizontal,
                              padding: const EdgeInsets.symmetric(
                                  horizontal: 12, vertical: 6),
                              itemCount: _sections.length,
                              separatorBuilder: (_, __) =>
                                  const SizedBox(width: 6),
                              itemBuilder: (_, i) {
                                final s = _sections[i];
                                return ChoiceChip(
                                  avatar: Icon(s.icon, size: 16),
                                  label: Text(s.titleKey.tr),
                                  selected: _section == s.id,
                                  onSelected: (_) =>
                                      setState(() => _section = s.id),
                                );
                              },
                            ),
                          ),
                        Expanded(
                          child: ListView(
                            padding: const EdgeInsets.fromLTRB(16, 12, 16, 100),
                            children: _buildSection(theme),
                          ),
                        ),
                      ],
                    ),
                  ),
                ],
              );
            }),
      floatingActionButton: FloatingActionButton.extended(
        onPressed: _save,
        icon: const Icon(Icons.save_outlined),
        label: Text('libtorrent_save'.tr),
      ),
    );
  }

  Widget _sideItem(_SettingSection s, ThemeData theme) {
    final active = _section == s.id;
    return ListTile(
      dense: true,
      selected: active,
      leading: Icon(s.icon, size: 18),
      title: Text(
        s.titleKey.tr,
        style: TextStyle(
          fontSize: 13,
          fontWeight: active ? FontWeight.w600 : FontWeight.normal,
        ),
      ),
      onTap: () => setState(() => _section = s.id),
    );
  }

  List<Widget> _buildSection(ThemeData theme) {
    switch (_section) {
      case 'network':
        return _networkSection(theme);
      case 'download':
        return _downloadSection(theme);
      case 'aria2':
        return _aria2Section(theme);
      case 'ed2k':
        return _ed2kSection(theme);
      case 'disk':
        return _diskSection(theme);
      case 'interface':
        return _interfaceSection(theme);
      case 'automation':
        return _comingSoonSection(
            theme, 'libtorrent_settings_automation', 'libtorrent_automation_note');
      case 'system':
        return _systemSection(theme);
      case 'account':
        return _comingSoonSection(
            theme, 'libtorrent_settings_account', 'libtorrent_account_note');
      default:
        return const [];
    }
  }

  Widget _card({required List<Widget> children, EdgeInsets? padding}) {
    return Card(
      margin: const EdgeInsets.only(bottom: 12),
      child: Padding(
        padding: padding ?? const EdgeInsets.all(12),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: children,
        ),
      ),
    );
  }

  Widget _title(ThemeData theme, String key) {
    return Padding(
      padding: const EdgeInsets.only(bottom: 6),
      child: Text(
        key.tr,
        style: theme.textTheme.labelLarge?.copyWith(
          color: theme.colorScheme.primary,
          fontWeight: FontWeight.w600,
        ),
      ),
    );
  }

  Widget _hint(ThemeData theme, String key) {
    return Padding(
      padding: const EdgeInsets.only(top: 4),
      child: Text(key.tr, style: theme.textTheme.bodySmall),
    );
  }

  Widget _numField(
    TextEditingController c, {
    required String label,
    String? suffix,
    String? helper,
  }) {
    return Padding(
      padding: const EdgeInsets.only(bottom: 10),
      child: TextField(
        controller: c,
        keyboardType: TextInputType.number,
        inputFormatters: [FilteringTextInputFormatter.digitsOnly],
        decoration: InputDecoration(
          labelText: label,
          suffixText: suffix,
          helperText: helper,
          helperMaxLines: 2,
          border: const OutlineInputBorder(),
          isDense: true,
        ),
      ),
    );
  }

  Widget _switchRow(
    String titleKey,
    String hintKey,
    bool value,
    ValueChanged<bool> onChanged,
  ) {
    return SwitchListTile(
      dense: true,
      contentPadding: EdgeInsets.zero,
      title: Text(titleKey.tr),
      subtitle: hintKey.isEmpty ? null : Text(hintKey.tr),
      value: value,
      onChanged: onChanged,
    );
  }

  List<Widget> _networkSection(ThemeData theme) {
    return [
      _card(children: [
        _title(theme, 'libtorrent_listen_section'),
        _numField(
          _portCtrl,
          label: 'libtorrent_listen_port'.tr,
          helper: 'libtorrent_listen_port_hint'.tr,
        ),
        _switchRow('libtorrent_upnp', '', _upnp,
            (v) => setState(() => _upnp = v)),
        _switchRow('libtorrent_natpmp', '', _natpmp,
            (v) => setState(() => _natpmp = v)),
        const SizedBox(height: 4),
        Obx(() {
          final ps = ctrl.portStatus;
          final status = (ps['port_status'] ?? '').toString();
          return Row(
            children: [
              Expanded(
                child: Text(
                  status.isEmpty
                      ? 'libtorrent_port_not_checked'.tr
                      : '${'libtorrent_port_status'.tr}: ${_portStatusLabel(status)} · ${'libtorrent_nat_type'.tr}: ${_natTypeLabel((ps['nat_type'] ?? '').toString())}',
                  style: theme.textTheme.bodySmall,
                ),
              ),
              OutlinedButton.icon(
                onPressed: () async {
                  final res = await ctrl.runPortCheck();
                  if (!mounted) return;
                  if (res != null) {
                    ToastUtil.show(
                        '${'libtorrent_port_status'.tr}: ${_portStatusLabel((res['port_status'] ?? '').toString())}'
                        '${res['advice'] is String && (res['advice'] as String).isNotEmpty ? ' · ${_adviceLabel(res['advice'] as String)}' : ''}');
                  }
                },
                icon: const Icon(Icons.network_check, size: 16),
                label: Text('libtorrent_port_check'.tr),
              ),
            ],
          );
        }),
        _hint(theme, 'libtorrent_port_hint'),
      ]),
      _card(children: [
        _title(theme, 'libtorrent_limits'),
        _numField(_downCtrl, label: 'libtorrent_limit_download'.tr, suffix: 'KB/s'),
        _numField(_upCtrl, label: 'libtorrent_limit_upload'.tr, suffix: 'KB/s'),
        _numField(
          _connCtrl,
          label: 'libtorrent_max_connections'.tr,
          helper: 'libtorrent_max_connections_hint'.tr,
        ),
        _numField(
          _peersPerTaskCtrl,
          label: 'libtorrent_max_peers_per_task'.tr,
          helper: 'libtorrent_max_peers_per_task_hint'.tr,
        ),
        _numField(
          _uploadsPerTaskCtrl,
          label: 'libtorrent_max_uploads_per_task'.tr,
        ),
      ]),
      _card(children: [
        _title(theme, 'libtorrent_protocol'),
        _switchRow('libtorrent_dht', 'libtorrent_dht_hint', _dht,
            (v) => setState(() => _dht = v)),
        _switchRow('libtorrent_lsd', 'libtorrent_lsd_hint', _lsd,
            (v) => setState(() => _lsd = v)),
        const SizedBox(height: 4),
        Text('libtorrent_encryption'.tr,
            style: theme.textTheme.bodyMedium),
        const SizedBox(height: 6),
        SegmentedButton<int>(
          segments: [
            ButtonSegment(
                value: 0, label: Text('libtorrent_enc_disabled'.tr)),
            ButtonSegment(value: 1, label: Text('libtorrent_enc_auto'.tr)),
            ButtonSegment(value: 2, label: Text('libtorrent_enc_forced'.tr)),
          ],
          selected: {_encryption},
          onSelectionChanged: (s) => setState(() => _encryption = s.first),
        ),
        _hint(theme, 'libtorrent_encryption_hint'),
      ]),
      _card(children: [
        _title(theme, 'libtorrent_tracker_list_title'),
        Row(
          children: [
            Expanded(
              child: TextField(
                controller: _trackerCtrl,
                decoration: InputDecoration(
                  hintText: 'udp://tracker.example.org:6969/announce',
                  border: const OutlineInputBorder(),
                  isDense: true,
                ),
              ),
            ),
            const SizedBox(width: 8),
            OutlinedButton(
              onPressed: _addTracker,
              child: Text('add'.tr),
            ),
          ],
        ),
        const SizedBox(height: 8),
        Obx(() {
          final list = ctrl.trackerCustom;
          if (list.isEmpty) {
            return Text('libtorrent_tracker_list_empty'.tr,
                style: theme.textTheme.bodySmall);
          }
          return Column(
            children: [
              for (final url in list)
                Row(
                  children: [
                    Expanded(
                      child: Text(
                        url,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: const TextStyle(fontSize: 12.5),
                      ),
                    ),
                    IconButton(
                      visualDensity: VisualDensity.compact,
                      icon: const Icon(Icons.close, size: 16),
                      onPressed: () => ctrl.trackerListAction('remove', url: url),
                    ),
                  ],
                ),
            ],
          );
        }),
        const SizedBox(height: 4),
        Wrap(
          spacing: 8,
          children: [
            OutlinedButton(
              onPressed: () => ctrl.trackerListAction('reset'),
              child: Text('libtorrent_tracker_restore_defaults'.tr),
            ),
            OutlinedButton(
              onPressed: _applyTrackers,
              child: Text('libtorrent_tracker_apply_all'.tr),
            ),
          ],
        ),
        _switchRow(
          'libtorrent_auto_add_trackers',
          'libtorrent_auto_add_trackers_hint',
          _autoAddTrackers,
          (v) => setState(() => _autoAddTrackers = v),
        ),
        _hint(theme, 'libtorrent_tracker_list_hint'),
      ]),
    ];
  }

  List<Widget> _downloadSection(ThemeData theme) {
    return [
      _card(children: [
        _title(theme, 'libtorrent_download_dir'),
        Row(
          children: [
            Expanded(
              child: Text(
                _dirCtrl.text.isEmpty ? 'libtorrent_dir_not_set'.tr : _dirCtrl.text,
                maxLines: 2,
                overflow: TextOverflow.ellipsis,
                style: const TextStyle(fontSize: 13),
              ),
            ),
            const SizedBox(width: 8),
            OutlinedButton.icon(
              onPressed: _pickDir,
              icon: const Icon(Icons.folder_open, size: 18),
              label: Text('libtorrent_select_dir'.tr),
            ),
          ],
        ),
        _hint(theme, 'libtorrent_save_dir_hint'),
      ]),
      _card(children: [
        _title(theme, 'libtorrent_default_behavior'),
        _switchRow('libtorrent_auto_start', 'libtorrent_auto_start_hint',
            _autoStart, (v) => setState(() => _autoStart = v)),
        _switchRow('libtorrent_sequential', 'libtorrent_sequential_hint',
            _sequentialDefault, (v) => setState(() => _sequentialDefault = v)),
      ]),
      _card(children: [
        _title(theme, 'libtorrent_task_scheduling'),
        _numField(
          _activeDownCtrl,
          label: 'libtorrent_max_active_downloads'.tr,
          helper: 'libtorrent_max_active_downloads_hint'.tr,
        ),
        _numField(_activeSeedsCtrl, label: 'libtorrent_max_active_seeds'.tr),
        _numField(_activeLimitCtrl, label: 'libtorrent_max_active_total'.tr),
        _hint(theme, 'libtorrent_scheduling_hint'),
      ]),
    ];
  }

  List<Widget> _aria2Section(ThemeData theme) {
    return [
      _card(children: [
        _title(theme, 'libtorrent_aria2_title'),
        Text('libtorrent_aria2_desc'.tr, style: theme.textTheme.bodySmall),
        const SizedBox(height: 8),
        _switchRow(
          'libtorrent_aria2_enable',
          'libtorrent_aria2_enable_hint',
          _aria2Enabled,
          (v) => setState(() => _aria2Enabled = v),
        ),
        Obx(() {
          final running = ctrl.aria2Running.value;
          final rpcPort = (ctrl.aria2Status['status'] is Map)
              ? ((ctrl.aria2Status['status'] as Map)['rpc_port'] ?? '--')
              : '--';
          return Row(
            children: [
              Icon(
                running ? Icons.circle : Icons.circle_outlined,
                size: 10,
                color: running ? Colors.green : theme.colorScheme.outline,
              ),
              const SizedBox(width: 6),
              Expanded(
                child: Text(
                  running
                      ? '${'libtorrent_aria2_running'.tr} · RPC $rpcPort'
                      : 'libtorrent_aria2_stopped'.tr,
                  style: theme.textTheme.bodySmall,
                ),
              ),
            ],
          );
        }),
      ]),
      _card(children: [
        _title(theme, 'libtorrent_download_proxy'),
        Text('libtorrent_download_proxy_hint'.tr, style: theme.textTheme.bodySmall),
        const SizedBox(height: 8),
        TextField(
          controller: _downloadProxyCtrl,
          decoration: InputDecoration(
            hintText: 'http://127.0.0.1:7890',
            helperText: 'libtorrent_download_proxy_help'.tr,
            helperMaxLines: 2,
            border: const OutlineInputBorder(),
            isDense: true,
            prefixIcon: const Icon(Icons.vpn_lock_outlined, size: 18),
          ),
        ),
      ]),
      _card(children: [
        _title(theme, 'libtorrent_aria2_engine'),
        TextField(
          controller: _aria2PathCtrl,
          decoration: InputDecoration(
            labelText: 'libtorrent_aria2_path'.tr,
            hintText: '留空使用内置 aria2c',
            helperText: 'libtorrent_aria2_path_hint'.tr,
            helperMaxLines: 2,
            border: const OutlineInputBorder(),
            isDense: true,
          ),
        ),
        const SizedBox(height: 10),
        _numField(
          _aria2MaxTasksCtrl,
          label: 'libtorrent_aria2_max_tasks'.tr,
          helper: 'libtorrent_aria2_max_tasks_hint'.tr,
        ),
        _switchRow(
          'libtorrent_aria2_auto_offload',
          'libtorrent_aria2_auto_offload_hint',
          _aria2AutoOffload,
          (v) => setState(() => _aria2AutoOffload = v),
        ),
      ]),
      _card(children: [
        _title(theme, 'libtorrent_aria2_trigger'),
        Text('libtorrent_aria2_trigger_hint'.tr,
            style: theme.textTheme.bodySmall),
        const SizedBox(height: 8),
        _numField(
          _aria2MetaCtrl,
          label: 'libtorrent_aria2_meta_timeout'.tr,
          suffix: 's',
        ),
        _numField(
          _aria2MinSeedsCtrl,
          label: 'libtorrent_aria2_min_seeds'.tr,
        ),
        _numField(
          _aria2MinSpeedCtrl,
          label: 'libtorrent_aria2_min_speed'.tr,
          suffix: 'KB/s',
        ),
        _numField(
          _aria2StallCtrl,
          label: 'libtorrent_aria2_stall'.tr,
          suffix: 'min',
        ),
      ]),
    ];
  }

  List<Widget> _ed2kSection(ThemeData theme) {
    return [
      _card(children: [
        _title(theme, 'libtorrent_ed2k_title'),
        Text('libtorrent_ed2k_desc'.tr, style: theme.textTheme.bodySmall),
        const SizedBox(height: 8),
        _switchRow(
          'libtorrent_ed2k_enable',
          'libtorrent_ed2k_enable_hint',
          _ed2kEnabled,
          (v) => setState(() => _ed2kEnabled = v),
        ),
        Obx(() {
          final running = ctrl.ed2kRunning.value;
          final net = ctrl.ed2kNetwork['ed2k'];
          final state =
              (net is Map ? (net['state'] ?? '') : '').toString();
          return Row(
            children: [
              Icon(
                running ? Icons.circle : Icons.circle_outlined,
                size: 10,
                color: running ? Colors.green : theme.colorScheme.outline,
              ),
              const SizedBox(width: 6),
              Expanded(
                child: Text(
                  running
                      ? '${'libtorrent_ed2k_running'.tr} · ${state.isEmpty ? '-' : state}'
                      : 'libtorrent_ed2k_stopped'.tr,
                  style: theme.textTheme.bodySmall,
                ),
              ),
            ],
          );
        }),
      ]),
      _card(children: [
        _title(theme, 'libtorrent_ed2k_network_title'),
        _switchRow(
          'libtorrent_ed2k_connect',
          'libtorrent_ed2k_connect_hint',
          _ed2kConnect,
          (v) => setState(() => _ed2kConnect = v),
        ),
        _switchRow(
          'libtorrent_ed2k_kad',
          'libtorrent_ed2k_kad_hint',
          _ed2kKad,
          (v) => setState(() => _ed2kKad = v),
        ),
      ]),
      _card(children: [
        _title(theme, 'libtorrent_ed2k_proxy_title'),
        _switchRow(
          'libtorrent_ed2k_proxy_enable',
          'libtorrent_ed2k_proxy_enable_hint',
          _ed2kProxyEnabled,
          (v) => setState(() => _ed2kProxyEnabled = v),
        ),
        const SizedBox(height: 6),
        DropdownButtonFormField<String>(
          value: _ed2kProxyType,
          decoration: InputDecoration(
            labelText: 'libtorrent_ed2k_proxy_type'.tr,
            border: const OutlineInputBorder(),
            isDense: true,
          ),
          items: const [
            DropdownMenuItem(value: 'http', child: Text('HTTP')),
            DropdownMenuItem(value: 'socks5', child: Text('SOCKS5')),
            DropdownMenuItem(value: 'socks4', child: Text('SOCKS4')),
            DropdownMenuItem(value: 'socks4a', child: Text('SOCKS4a')),
          ],
          onChanged: (v) =>
              setState(() => _ed2kProxyType = v ?? 'http'),
        ),
        const SizedBox(height: 10),
        Row(
          children: [
            Expanded(
              child: TextField(
                controller: _ed2kProxyHostCtrl,
                decoration: InputDecoration(
                  labelText: 'libtorrent_ed2k_proxy_host'.tr,
                  border: const OutlineInputBorder(),
                  isDense: true,
                ),
              ),
            ),
            const SizedBox(width: 8),
            SizedBox(
              width: 120,
              child: TextField(
                controller: _ed2kProxyPortCtrl,
                keyboardType: TextInputType.number,
                decoration: InputDecoration(
                  labelText: 'libtorrent_ed2k_proxy_port'.tr,
                  border: const OutlineInputBorder(),
                  isDense: true,
                ),
              ),
            ),
          ],
        ),
      ]),
      _card(children: [
        _title(theme, 'libtorrent_ed2k_engine'),
        TextField(
          controller: _ed2kBinCtrl,
          decoration: InputDecoration(
            labelText: 'libtorrent_ed2k_bin'.tr,
            hintText: '留空使用内置 aMule',
            helperText: 'libtorrent_ed2k_bin_hint'.tr,
            helperMaxLines: 2,
            border: const OutlineInputBorder(),
            isDense: true,
          ),
        ),
        const SizedBox(height: 10),
        TextField(
          controller: _ed2kIncomingCtrl,
          decoration: InputDecoration(
            labelText: 'libtorrent_ed2k_incoming'.tr,
            hintText: '留空使用默认完成目录',
            helperText: 'libtorrent_ed2k_incoming_hint'.tr,
            helperMaxLines: 2,
            border: const OutlineInputBorder(),
            isDense: true,
          ),
        ),
      ]),
      _card(children: [
        _title(theme, 'libtorrent_ed2k_limit_title'),
        _numField(_ed2kDownCtrl,
            label: 'libtorrent_ed2k_max_down'.tr, suffix: 'KB/s'),
        _numField(_ed2kUpCtrl,
            label: 'libtorrent_ed2k_max_up'.tr, suffix: 'KB/s'),
        _numField(_ed2kMaxSourcesCtrl,
            label: 'libtorrent_ed2k_max_sources'.tr),
        _numField(_ed2kMinFreeCtrl,
            label: 'libtorrent_ed2k_min_free'.tr, suffix: 'MB'),
      ]),
      _card(children: [
        _title(theme, 'libtorrent_ed2k_server_title'),
        Text('libtorrent_ed2k_server_desc'.tr, style: theme.textTheme.bodySmall),
        const SizedBox(height: 8),
        Row(
          children: [
            Expanded(
              child: TextField(
                controller: _ed2kServerUrlCtrl,
                decoration: InputDecoration(
                  hintText: 'https://shortypower.org/server.met',
                  border: const OutlineInputBorder(),
                  isDense: true,
                ),
                onSubmitted: (_) => _addEd2kServerUrl(),
              ),
            ),
            const SizedBox(width: 8),
            OutlinedButton(
              onPressed: _addEd2kServerUrl,
              child: Text('add'.tr),
            ),
          ],
        ),
        const SizedBox(height: 8),
        if (_ed2kServerUrls.isEmpty)
          Text('libtorrent_ed2k_server_empty'.tr,
              style: theme.textTheme.bodySmall)
        else
          Column(
            children: [
              for (final url in _ed2kServerUrls)
                Row(
                  children: [
                    Expanded(
                      child: Text(
                        url,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: const TextStyle(fontSize: 12.5),
                      ),
                    ),
                    IconButton(
                      visualDensity: VisualDensity.compact,
                      icon: const Icon(Icons.close, size: 16),
                      onPressed: () => setState(
                          () => _ed2kServerUrls.remove(url)),
                    ),
                  ],
                ),
            ],
          ),
        const SizedBox(height: 6),
        _switchRow(
          'libtorrent_ed2k_server_auto',
          'libtorrent_ed2k_server_auto_hint',
          _ed2kServerAutoUpdate,
          (v) => setState(() => _ed2kServerAutoUpdate = v),
        ),
        SizedBox(
          width: 200,
          child: TextField(
            controller: _ed2kServerHoursCtrl,
            keyboardType: TextInputType.number,
            decoration: InputDecoration(
              labelText: 'libtorrent_ed2k_server_hours'.tr,
              suffixText: 'h',
              border: const OutlineInputBorder(),
              isDense: true,
            ),
          ),
        ),
        const SizedBox(height: 8),
        Wrap(
          spacing: 8,
          runSpacing: 8,
          crossAxisAlignment: WrapCrossAlignment.center,
          children: [
            Obx(() {
              final busy = ctrl.ed2kServerUpdating.value;
              return OutlinedButton.icon(
                onPressed: busy ? null : _updateEd2kServers,
                icon: busy
                    ? const SizedBox(
                        width: 14,
                        height: 14,
                        child: CircularProgressIndicator(strokeWidth: 2))
                    : const Icon(Icons.refresh, size: 16),
                label: Text('libtorrent_ed2k_server_update_now'.tr),
              );
            }),
            OutlinedButton.icon(
              onPressed: () => ctrl.ed2kKadBootstrap(),
              icon: const Icon(Icons.hub_outlined, size: 16),
              label: Text('libtorrent_ed2k_kad_bootstrap'.tr),
            ),
            Obx(() => Text(
                  '${'libtorrent_ed2k_server_count'.tr}: ${ctrl.ed2kServerCount.value}',
                  style: theme.textTheme.bodySmall,
                )),
          ],
        ),
        _hint(theme, 'libtorrent_ed2k_server_hint'),
      ]),
    ];
  }

  List<Widget> _diskSection(ThemeData theme) {
    return [
      _card(children: [
        _title(theme, 'libtorrent_storage_engine_title'),
        Text('libtorrent_storage_engine_note'.tr,
            style: theme.textTheme.bodyMedium),
        const SizedBox(height: 8),
        Text('libtorrent_storage_disk_tip'.tr,
            style: theme.textTheme.bodySmall),
      ]),
      _card(children: [
        _title(theme, 'libtorrent_download_dir'),
        Row(
          children: [
            Expanded(
              child: Text(
                _dirCtrl.text.isEmpty ? 'libtorrent_dir_not_set'.tr : _dirCtrl.text,
                maxLines: 2,
                overflow: TextOverflow.ellipsis,
                style: const TextStyle(fontSize: 13),
              ),
            ),
            const SizedBox(width: 8),
            OutlinedButton.icon(
              onPressed: _pickDir,
              icon: const Icon(Icons.folder_open, size: 18),
              label: Text('libtorrent_select_dir'.tr),
            ),
          ],
        ),
        _hint(theme, 'libtorrent_save_dir_hint'),
      ]),
      _card(children: [
        _title(theme, 'libtorrent_space_guard'),
        _numField(
          _minFreeCtrl,
          label: 'libtorrent_min_free_space'.tr,
          suffix: 'GB',
          helper: 'libtorrent_min_free_space_hint'.tr,
        ),
        _numField(
          _trashDaysCtrl,
          label: 'libtorrent_trash_retention'.tr,
          helper: 'libtorrent_trash_retention_hint'.tr,
        ),
      ]),
      _card(children: [
        _title(theme, 'libtorrent_hardlink_title'),
        _switchRow(
          'libtorrent_auto_hardlink',
          'libtorrent_auto_hardlink_hint',
          _autoHardlink,
          (v) => setState(() => _autoHardlink = v),
        ),
        Row(
          children: [
            Expanded(
              child: Text(
                _hardlinkCtrl.text.isEmpty
                    ? 'libtorrent_dir_not_set'.tr
                    : _hardlinkCtrl.text,
                maxLines: 2,
                overflow: TextOverflow.ellipsis,
                style: const TextStyle(fontSize: 13),
              ),
            ),
            const SizedBox(width: 8),
            OutlinedButton.icon(
              onPressed: _pickHardlinkDir,
              icon: const Icon(Icons.folder_open, size: 18),
              label: Text('libtorrent_select_dir'.tr),
            ),
          ],
        ),
        _hint(theme, 'libtorrent_hardlink_hint'),
      ]),
    ];
  }

  List<Widget> _interfaceSection(ThemeData theme) {
    return [
      _card(children: [
        _title(theme, 'libtorrent_notifications'),
        _switchRow(
          'libtorrent_notify_completed',
          'libtorrent_notify_completed_hint',
          _notifyCompleted,
          (v) => setState(() => _notifyCompleted = v),
        ),
        _hint(theme, 'libtorrent_notify_note'),
      ]),
      _card(children: [
        _title(theme, 'libtorrent_appearance'),
        Text('libtorrent_appearance_note'.tr,
            style: theme.textTheme.bodySmall),
      ]),
    ];
  }

  List<Widget> _systemSection(ThemeData theme) {
    return [
      _card(children: [
        _title(theme, 'libtorrent_runtime_title'),
        Obx(() {
          final s = ctrl.stats;
          return Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(
                '${'libtorrent_running'.tr}: ${ctrl.serviceRunning.value ? 'libtorrent_running'.tr : 'libtorrent_stopped'.tr}',
                style: theme.textTheme.bodySmall,
              ),
              Text(
                '${'libtorrent_listen_port'.tr}: ${ctrl.settings['peer_port'] ?? '--'} · DHT ${s['dht_nodes'] ?? 0}',
                style: theme.textTheme.bodySmall,
              ),
            ],
          );
        }),
        const SizedBox(height: 8),
        Row(
          children: [
            OutlinedButton.icon(
              onPressed: () => ctrl.startService(),
              icon: const Icon(Icons.play_arrow, size: 16),
              label: Text('libtorrent_start'.tr),
            ),
            const SizedBox(width: 8),
            OutlinedButton.icon(
              onPressed: () => ctrl.stopService(),
              icon: const Icon(Icons.stop, size: 16),
              label: Text('libtorrent_stop_service'.tr),
            ),
          ],
        ),
        _hint(theme, 'libtorrent_system_note'),
      ]),
      _card(children: [
        _title(theme, 'libtorrent_log_title'),
        Text('libtorrent_log_note'.tr, style: theme.textTheme.bodySmall),
      ]),
    ];
  }

  List<Widget> _comingSoonSection(ThemeData theme, String titleKey, String noteKey) {
    return [
      _card(children: [
        _title(theme, titleKey),
        Text(noteKey.tr, style: theme.textTheme.bodySmall),
      ]),
    ];
  }
}
