import 'package:NasCabOS/core/api/api_controller.dart';
import 'package:NasCabOS/modules/auth/views/admin_create/admin_create_controller.dart';
import 'package:NasCabOS/utils/cache_manager.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:get/get.dart';
import 'package:shared_preferences/shared_preferences.dart';

/// 回归测试：创建管理员页在「无账号 / 无选中服务器 / AuthApiService 未注册」
/// 时不得因 late final 未初始化而崩溃（否则整页空白）。
void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  setUp(() async {
    SharedPreferences.setMockInitialValues({});
    await CacheManager().init();
    Get.testMode = true;
    Get.reset();
  });

  test('创建管理员控制器：无服务器上下文时表单仍可初始化', () async {
    // 仅注册 ApiController（模拟 main 启动），故意不注册 AuthApiService、
    // 不注册 ServerListController、不传 Get.arguments —— 复现用户"空白"场景。
    Get.put(ApiController(), permanent: true);

    final c = AdminCreateController();
    Get.put(c);

    // onInit 任一异常都会导致这些 late final 从未赋值 -> 页面空白
    expect(c.usernameController, isNotNull);
    expect(c.passwordController, isNotNull);
    expect(c.securityQuestionController, isNotNull);
    expect(c.securityAnswerController, isNotNull);
    expect(c.formKey, isNotNull);
    // 兜底 serverInfo 必须存在且 baseUrl 有效
    expect(c.serverInfo.serverUrl, isNotEmpty);
  });

  test('创建管理员控制器：表单监听写入 obs 正常', () async {
    Get.put(ApiController(), permanent: true);
    final c = AdminCreateController();
    Get.put(c);

    c.usernameController.text = 'admin001';
    c.passwordController.text = 'secret123';
    expect(c.username.value, 'admin001');
    expect(c.password.value, 'secret123');
  });
}
