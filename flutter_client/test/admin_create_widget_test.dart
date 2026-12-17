import 'package:NasCabOS/modules/auth/views/admin_create/admin_create_view.dart';
import 'package:NasCabOS/modules/auth/views/admin_create/admin_create_controller.dart';
import 'package:NasCabOS/core/api/api_controller.dart';
import 'package:NasCabOS/utils/cache_manager.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:get/get.dart';
import 'package:shared_preferences/shared_preferences.dart';

/// 真正渲染「创建管理员」页面，验证不再是空白：表单字段与按钮必须出现在屏幕上。
void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  setUp(() async {
    SharedPreferences.setMockInitialValues({});
    await CacheManager().init();
    Get.testMode = true;
    Get.reset();
    Get.put(ApiController(), permanent: true);
  });

  testWidgets('创建管理员页渲染出表单与按钮（非空白）', (tester) async {
    await tester.pumpWidget(
      GetMaterialApp(
        // 最小 Translations：缺失 key 时原样返回，避免依赖真实 LanguageService
        translations: _TestTranslations(),
        locale: const Locale('zh', 'CN'),
        fallbackLocale: const Locale('zh', 'CN'),
        home: const Scaffold(body: AdminCreateView()),
      ),
    );
    await tester.pumpAndSettle();

    // 三个输入框（用户名/密码/密保答案）+ 下拉 + 提交按钮
    expect(find.byType(TextFormField), findsNWidgets(3),
        reason: '应渲染出用户名/密码/密保答案三个输入框');
    // DropdownButtonFormField<String> 是泛型，用下拉箭头图标判定存在
    expect(find.byIcon(Icons.arrow_drop_down), findsWidgets,
        reason: '应渲染出密保问题下拉框');
    expect(find.byType(ElevatedButton), findsWidgets,
        reason: '应渲染出提交按钮');

    // 控制器应已正确注册且表单控制器已初始化
    expect(Get.isRegistered<AdminCreateController>(), isTrue);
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
