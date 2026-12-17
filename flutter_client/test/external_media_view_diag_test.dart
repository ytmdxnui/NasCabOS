import 'package:NasCabOS/modules/external_media/view/external_media_app_view.dart';
import 'package:NasCabOS/core/api/api_controller.dart';
import 'package:NasCabOS/utils/cache_manager.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:get/get.dart';
import 'package:shared_preferences/shared_preferences.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  setUp(() async {
    SharedPreferences.setMockInitialValues({});
    await CacheManager().init();
    Get.testMode = true;
    Get.reset();
    Get.put(ApiController(), permanent: true);
  });

  testWidgets('外链页渲染出分区 Tab 与空态（非黑屏）', (tester) async {
    await tester.pumpWidget(
      GetMaterialApp(
        translations: _TestTranslations(),
        locale: const Locale('zh', 'CN'),
        fallbackLocale: const Locale('zh', 'CN'),
        home: const ExternalMediaAppView(),
      ),
    );
    await tester.pump(const Duration(milliseconds: 300));
    await tester.pump(const Duration(milliseconds: 300));

    expect(find.byType(Scaffold), findsWidgets, reason: '应有 Scaffold');
    expect(find.byType(TabBar), findsOneWidget, reason: '顶部应有分区标签栏');
    expect(find.byType(Tab), findsNWidgets(3), reason: '应有 视频/短视频/图片 三个标签');
    final loading = find.byType(CircularProgressIndicator).evaluate().isNotEmpty;
    final empty = find.byIcon(Icons.link_off).evaluate().isNotEmpty;
    expect(loading || empty, isTrue, reason: '应显示加载态或空态，而不是黑屏');
    expect(find.byIcon(Icons.settings_outlined), findsOneWidget, reason: '右上角应有设置按钮');
    expect(find.byType(FloatingActionButton), findsNothing, reason: '接入入口收进设置弹窗');

    // 设置弹窗应包含「添加链接」入口
    await tester.tap(find.byIcon(Icons.settings_outlined));
    await tester.pump(const Duration(milliseconds: 500));
    expect(find.byIcon(Icons.add_link), findsOneWidget, reason: '设置弹窗应有接入链接按钮');
    Get.back();
    await tester.pump(const Duration(milliseconds: 600));
  });
}

class _TestTranslations extends Translations {
  _TestTranslations();
  @override
  Map<String, Map<String, String>> get keys => {
        'zh_CN': {},
        'en_US': {},
      };
}
