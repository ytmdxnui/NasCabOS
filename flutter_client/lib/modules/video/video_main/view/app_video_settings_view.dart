import 'package:NasCabOS/core/theme/custom_colors.dart';
import 'package:NasCabOS/core/user/current_user_controller.dart';
import 'package:NasCabOS/modules/video/dislike/view/video_dislike_manage_view.dart';
import 'package:NasCabOS/modules/video/other_setting/view/video_other_settings_view.dart';
import 'package:NasCabOS/modules/video/source_setting/view/video_source_settings_view.dart';
import 'package:flutter/material.dart';
import 'package:get/get.dart';

class AppVideoSettingsView extends StatelessWidget {
  const AppVideoSettingsView({super.key});

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final customColors = theme.extension<CustomColors>();
    final showDislikeTab = CurrentUserController.instance.isAdmin;
    final tabCount = showDislikeTab ? 3 : 2;

    return DefaultTabController(
      length: tabCount,
      child: ColoredBox(
        color: customColors?.mainContentBgColor ?? theme.colorScheme.surface,
        child: Column(
          children: [
            SafeArea(
              bottom: false,
              child: Padding(
                padding: const EdgeInsets.fromLTRB(16, 8, 16, 0),
                child: TabBar(
                  isScrollable: showDislikeTab,
                  dividerColor: Colors.transparent,
                  labelStyle: theme.textTheme.titleSmall?.copyWith(
                    fontWeight: FontWeight.w700,
                  ),
                  tabs: [
                    Tab(text: 'settings_source'.tr),
                    Tab(text: 'video_other_settings_title'.tr),
                    if (showDislikeTab)
                      Tab(text: 'video_dislike_manage_title'.tr),
                  ],
                ),
              ),
            ),
            Expanded(
              child: TabBarView(
                children: [
                  const KeyedSubtree(
                    key: ValueKey('app_video_settings_source'),
                    child: VideoSourceSettingsView(),
                  ),
                  const KeyedSubtree(
                    key: ValueKey('app_video_settings_other'),
                    child: VideoOtherSettingsView(),
                  ),
                  if (showDislikeTab)
                    const KeyedSubtree(
                      key: ValueKey('app_video_settings_dislike'),
                      child: VideoDislikeManageView(),
                    ),
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }
}
