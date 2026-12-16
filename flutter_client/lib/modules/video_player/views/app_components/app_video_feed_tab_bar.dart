import 'package:flutter/material.dart';
import 'package:get/get.dart';

/// 短视频播放源标签（暂停时显示在播放器顶部，点击可切换播放源）
class FeedTabItem {
  final String id;
  final String label;

  const FeedTabItem({required this.id, required this.label});
}

/// 暂停时显示在播放器顶部的标签栏。
/// 标签由外部（多标签短视频 App）提供，播放器只负责展示与回调。
class AppVideoFeedTabBar extends StatelessWidget {
  final List<FeedTabItem> tabs;
  final RxString activeTabId;
  final ValueChanged<String> onTap;

  const AppVideoFeedTabBar({
    super.key,
    required this.tabs,
    required this.activeTabId,
    required this.onTap,
  });

  @override
  Widget build(BuildContext context) {
    if (tabs.isEmpty) return const SizedBox.shrink();
    final theme = Theme.of(context);
    return Obx(() {
      return SingleChildScrollView(
        scrollDirection: Axis.horizontal,
        padding: const EdgeInsets.symmetric(horizontal: 16),
        child: Row(
          children: [
            for (final tab in tabs)
              Padding(
                padding: const EdgeInsets.only(right: 8),
                child: _tabChip(
                  theme: theme,
                  tab: tab,
                  selected: tab.id == activeTabId.value,
                ),
              ),
          ],
        ),
      );
    });
  }

  Widget _tabChip({
    required ThemeData theme,
    required FeedTabItem tab,
    required bool selected,
  }) {
    return Material(
      color: Colors.transparent,
      child: InkWell(
        borderRadius: BorderRadius.circular(18),
        onTap: () => onTap(tab.id),
        child: AnimatedContainer(
          duration: const Duration(milliseconds: 180),
          padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 7),
          decoration: BoxDecoration(
            color: selected
                ? theme.colorScheme.primary
                : Colors.black.withValues(alpha: 0.45),
            borderRadius: BorderRadius.circular(18),
            border: Border.all(
              color: selected
                  ? theme.colorScheme.primary
                  : Colors.white.withValues(alpha: 0.35),
              width: 1,
            ),
          ),
          child: Text(
            tab.label,
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: TextStyle(
              color: selected
                  ? Colors.white
                  : Colors.white.withValues(alpha: 0.9),
              fontSize: 13,
              fontWeight: selected ? FontWeight.w700 : FontWeight.w500,
              shadows: const [
                Shadow(
                  offset: Offset(0, 1),
                  blurRadius: 3,
                  color: Colors.black87,
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}
