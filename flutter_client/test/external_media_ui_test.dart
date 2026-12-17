import 'package:NasCabOS/modules/external_media/controller/external_media_controller.dart';
import 'package:NasCabOS/modules/external_media/models/external_media_item.dart';
import 'package:flutter_test/flutter_test.dart';

/// 外链 App 的 UI 数据链路测试（无 GUI、无网络）。
/// 覆盖：分区切换、类型/图文判定、JSON 解析容错、播放项转换、图包/源序列化。
void main() {
  group('ExternalZone 分区定义', () {
    test('四区齐全且 allZones 不含 all', () {
      expect(ExternalZone.image, 'image');
      expect(ExternalZone.video, 'video');
      expect(ExternalZone.short, 'short');
      expect(ExternalZone.all, 'all');
      expect(ExternalZone.allZones, [ExternalZone.video, ExternalZone.short, ExternalZone.image]);
      expect(ExternalZone.allZones.contains(ExternalZone.all), isFalse);
    });
  });

  group('ExternalMediaItem.fromJson 解析', () {
    test('完整字段正确映射', () {
      final item = ExternalMediaItem.fromJson({
        'id': 12,
        'url': 'https://example.com/v.mp4',
        'name': '视频A',
        'media_type': 'video',
        'duration': 128,
        'width': 1920,
        'height': 1080,
        'cover_url': 'https://example.com/c.jpg',
        'is_favorite': true,
        'is_disliked': false,
        'play_count': 3,
        'probe_status': 1,
        'zone': 'video',
        'source_id': 7,
        'title': '专辑X',
        'download_status': 2,
        'local_path': '/nas/video/专辑X/v.mp4',
      });
      expect(item.id, 12);
      expect(item.url, 'https://example.com/v.mp4');
      expect(item.mediaType, 'video');
      expect(item.isVideo, isTrue);
      expect(item.isImage, isFalse);
      expect(item.isFavorite, isTrue);
      expect(item.zone, 'video');
      expect(item.sourceId, 7);
      expect(item.title, '专辑X');
      expect(item.downloadStatus, 2);
      expect(item.localPath, '/nas/video/专辑X/v.mp4');
      expect(item.width, 1920);
      expect(item.height, 1080);
      // 1920x1080：宽 > 高，横屏（分区/推送据此判定）
      expect(item.width > item.height, isTrue);
    });

    test('缺省字段用默认值，不抛异常', () {
      final item = ExternalMediaItem.fromJson({'url': 'https://x/a.jpg'});
      expect(item.id, 0);
      expect(item.mediaType, 'unknown');
      expect(item.isFavorite, isFalse);
      expect(item.zone, 'video');
      expect(item.title, '');
      expect(item.downloadStatus, 0);
    });

    test('字符串数字与 num 都能转 int', () {
      final item = ExternalMediaItem.fromJson({
        'id': '42',
        'width': 1080.9,
        'play_count': '5',
      });
      expect(item.id, 42);
      expect(item.width, 1080);
      expect(item.playCount, 5);
    });

    test('图片类型与竖屏判定', () {
      final img = ExternalMediaItem.fromJson({
        'media_type': 'image',
        'width': 1080,
        'height': 1920,
      });
      expect(img.isImage, isTrue);
      expect(img.isVideo, isFalse);
      expect(img.width > img.height, isFalse);
    });
  });

  group('toPlayItem 播放项转换', () {
    test('直链作为 path、indexId=0 跳过本地统计、携带外链标记', () {
      final item = ExternalMediaItem.fromJson({
        'id': 99,
        'url': 'https://cdn.example.com/a.mp4',
        'title': '专辑Y',
        'name': '备用名',
        'duration': 60,
        'width': 1080,
        'height': 1920,
        'is_favorite': true,
      });
      final play = item.toPlayItem();
      expect(play['path'], 'https://cdn.example.com/a.mp4');
      // title 优先于 name 作为展示名
      expect(play['name'], '专辑Y');
      expect(play['indexId'], 0);
      expect(play['isExternal'], isTrue);
      expect(play['externalId'], 99);
      expect(play['isFavorite'], isTrue);
      expect(play['durationSeconds'], 60);
      expect(play['width'], 1080);
      expect(play['height'], 1920);
    });

    test('无 title 时回退到 name', () {
      final item = ExternalMediaItem.fromJson({
        'url': 'https://x/b.mp4',
        'name': '仅名称',
      });
      expect(item.toPlayItem()['name'], '仅名称');
    });
  });

  group('ExternalSource 源序列化', () {
    test('fromJson 过滤空 URL 并映射字段，toJson 往返一致', () {
      final s = ExternalSource.fromJson({
        'id': 3,
        'zone': 'image',
        'name': '图包1',
        'urls': ['https://x/1.jpg', '', 'https://x/2.jpg'],
        'enabled': true,
        'sort_order': 5,
      });
      expect(s.id, 3);
      expect(s.zone, 'image');
      expect(s.name, '图包1');
      expect(s.urls, ['https://x/1.jpg', 'https://x/2.jpg']);
      expect(s.enabled, isTrue);
      expect(s.sortOrder, 5);

      final round = ExternalSource.fromJson(s.toJson());
      expect(round.urls, s.urls);
      expect(round.zone, s.zone);
      expect(round.name, s.name);
    });

    test('urls 非列表时安全降级为空', () {
      final s = ExternalSource.fromJson({'urls': 'not-a-list'});
      expect(s.urls, isEmpty);
    });
  });
}
