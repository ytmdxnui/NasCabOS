import 'package:get/get.dart';
import '../service/video_dislike_admin_api_service.dart';

/// 「不喜爱管理」页控制器：列表、分页、过滤、多选、批量删除
class VideoDislikeManageController extends GetxController {
  final RxBool loading = false.obs;
  final RxList<VideoDislikeStatsItem> items = <VideoDislikeStatsItem>[].obs;
  final RxBool isMultiSelectMode = false.obs;
  final RxSet<int> selectedItems = <int>{}.obs;

  /// 选择集变更版本号：列表项是在 itemBuilder 里读 selectedItems 的，
  /// 那个时机不在 Obx 的依赖收集范围内，必须靠这个版本号驱动重建，
  /// 否则勾选框/高亮不会跟着变。
  final RxInt selectionVersion = 0.obs;
  final RxInt page = 1.obs;
  final RxInt totalPages = 1.obs;
  final RxInt minCount = 1.obs;
  final RxBool recycle = false.obs;
  final RxBool deleteScrapeFiles = true.obs;

  final RxInt summaryItems = 0.obs;
  final RxInt summaryDislikes = 0.obs;
  final RxInt summaryUsers = 0.obs;

  static const int pageSize = 20;

  @override
  void onInit() {
    super.onInit();
    refresh();
  }

  Future<void> refresh({bool showLoading = false}) async {
    page.value = 1;
    await fetchPage(1, showLoading: showLoading);
  }

  Future<void> fetchPage(int targetPage, {bool showLoading = false}) async {
    if (loading.value) return;
    loading.value = true;
    try {
      final data = await VideoDislikeAdminApiService.instance.getStats(
        page: targetPage,
        pageSize: pageSize,
        minCount: minCount.value,
      );
      if (data == null) return;
      items.assignAll(data.items);
      page.value = data.page <= 0 ? targetPage : data.page;
      totalPages.value = data.totalPages <= 0 ? 1 : data.totalPages;
      summaryItems.value = data.summaryItems;
      summaryDislikes.value = data.summaryDislikes;
      summaryUsers.value = data.summaryUsers;
      // 分页切换后清理不在当前页的选中项
      selectedItems.removeWhere((id) => !items.any((e) => e.indexId == id));
      _bumpSelection();
    } finally {
      loading.value = false;
    }
  }

  Future<void> nextPage() async {
    if (page.value >= totalPages.value) return;
    await fetchPage(page.value + 1);
  }

  Future<void> prevPage() async {
    if (page.value <= 1) return;
    await fetchPage(page.value - 1);
  }

  void setMinCount(int value) {
    final next = value < 1 ? 1 : value;
    if (minCount.value == next) return;
    minCount.value = next;
    refresh();
  }

  void toggleSelection(int indexId) {
    if (indexId <= 0) return;
    if (selectedItems.contains(indexId)) {
      selectedItems.remove(indexId);
    } else {
      selectedItems.add(indexId);
    }
    if (selectedItems.isEmpty) isMultiSelectMode.value = false;
    _bumpSelection();
  }

  void enterSelectionMode(int indexId) {
    isMultiSelectMode.value = true;
    if (indexId > 0) selectedItems.add(indexId);
    _bumpSelection();
  }

  void exitSelectionMode() {
    isMultiSelectMode.value = false;
    selectedItems.clear();
    _bumpSelection();
  }

  /// 全选 / 取消全选本页（再次点击同一按钮时清空本页选中）
  void selectAllOnPage() {
    final pageIds = items
        .map((e) => e.indexId)
        .where((id) => id > 0)
        .toList(growable: false);
    final allSelected =
        pageIds.isNotEmpty && pageIds.every(selectedItems.contains);
    if (allSelected) {
      selectedItems.removeAll(pageIds);
      if (selectedItems.isEmpty) isMultiSelectMode.value = false;
    } else {
      selectedItems.addAll(pageIds);
      if (selectedItems.isNotEmpty) isMultiSelectMode.value = true;
    }
    _bumpSelection();
  }

  void _bumpSelection() {
    selectionVersion.value++;
  }

  /// 批量删除选中项；返回结果（null 表示失败）
  Future<VideoDislikeDeleteResult?> deleteSelected() async {
    final ids = selectedItems.toList(growable: false);
    if (ids.isEmpty) return null;
    if (loading.value) return null;
    loading.value = true;
    VideoDislikeDeleteResult? result;
    try {
      result = await VideoDislikeAdminApiService.instance.batchDelete(
        indexIds: ids,
        recycle: recycle.value,
        deleteScrapeFiles: deleteScrapeFiles.value,
      );
    } finally {
      // 必须先释放 loading 再刷新：fetchPage 开头会因 loading=true 直接返回，
      // 否则删除成功后列表不重建，看起来就是「全选删除点了没反应」。
      loading.value = false;
    }
    if (result == null) return null;
    exitSelectionMode();
    await fetchPage(page.value);
    return result;
  }

  /// 一键清空全部不喜爱视频（不受当前页 20 条限制）。
  /// 服务端按当前 minCount 过滤条件取全量 index_id，逐条做权限校验后删除。
  Future<VideoDislikeDeleteResult?> clearAll() async {
    if (loading.value) return null;
    loading.value = true;
    VideoDislikeDeleteResult? result;
    try {
      result = await VideoDislikeAdminApiService.instance.clearAll(
        minCount: minCount.value,
        recycle: recycle.value,
        deleteScrapeFiles: deleteScrapeFiles.value,
      );
    } finally {
      loading.value = false;
    }
    if (result == null) return null;
    exitSelectionMode();
    await refresh();
    return result;
  }
}
