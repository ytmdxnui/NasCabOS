import 'package:NasCabOS/modules/video_player/playback/playback_engine_factory.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:video_player/video_player.dart';

/// 播放链路 URL 解析测试：外链视频/短视频进入播放器后，
/// 播放器需要正确识别 http(s) 直链与 HLS(m3u8) 格式。
void main() {
  group('formatHintFromUrl 格式嗅探', () {
    test('m3u8 直链识别为 HLS', () {
      expect(formatHintFromUrl('https://cdn.example.com/live/index.m3u8'), VideoFormat.hls);
      expect(formatHintFromUrl('HTTPS://CDN/X.M3U8?token=1'), VideoFormat.hls);
    });

    test('转码/HLS 接口路径识别为 HLS', () {
      expect(
        formatHintFromUrl('http://127.0.0.1:6789/api/videoPlayer/transcode?id=1'),
        VideoFormat.hls,
      );
      expect(
        formatHintFromUrl('http://127.0.0.1:6789/api/videoPlayer/hls/abc'),
        VideoFormat.hls,
      );
    });

    test('mp4/webm 等直链返回 null（交回播放器自动嗅探）', () {
      expect(formatHintFromUrl('https://cdn.example.com/a.mp4'), isNull);
      expect(formatHintFromUrl('https://cdn.example.com/b.webm'), isNull);
      expect(formatHintFromUrl('https://cdn.example.com/pic.jpg'), isNull);
    });
  });
}
