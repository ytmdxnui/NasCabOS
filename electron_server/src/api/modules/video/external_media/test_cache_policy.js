'use strict';

/**
 * 回归：外链缓存策略
 * 1) 普通视频区（video）只按播放请求边看边缓存，禁止后台预取整条视频；
 * 2) 短视频区（short）允许预取，单次窗口最多 10 条，且不做自动 LRU 删除；
 * 3) 预取完成后写入 .done 标记，再次预取直接跳过。
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nascab-cache-policy-'));
process.env.userDataFolder = tmpRoot;

const streamCache = require('./externalStreamCache');
const mediaCache = require('./externalMediaCache');
const {
  handleStreamProxy,
  preloadShortBatch,
} = require('./externalStreamProxy');

const hits = [];
let port = 0;

function upstreamUrl(p) {
  return `http://127.0.0.1:${port}${p}`;
}

function startUpstream() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      hits.push(u.pathname);
      if (u.pathname === '/short.m3u8') {
        const base = `http://127.0.0.1:${port}`;
        res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
        res.end(
          '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:10\n' +
            `#EXTINF:5,\n${base}/short_seg1.ts\n#EXTINF:5,\n${base}/short_seg2.ts\n` +
            `#EXTINF:5,\n${base}/short_seg3.ts\n#EXTINF:5,\n${base}/short_seg4.ts\n` +
            `#EXTINF:5,\n${base}/short_seg5.ts\n#EXT-X-ENDLIST\n`
        );
        return;
      }
      if (u.pathname === '/long.m3u8') {
        const base = `http://127.0.0.1:${port}`;
        res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
        res.end(
          '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:10\n' +
            `#EXTINF:5,\n${base}/long_seg1.ts\n#EXTINF:5,\n${base}/long_seg2.ts\n#EXT-X-ENDLIST\n`
        );
        return;
      }
      if (u.pathname.startsWith('/short_seg') || u.pathname.startsWith('/long_seg')) {
        res.writeHead(200, { 'Content-Type': 'video/mp2t' });
        res.end(Buffer.alloc(2048, 0x47));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('not found');
    });
    srv.listen(0, '127.0.0.1', () => {
      port = srv.address().port;
      resolve(srv);
    });
  });
}

function startProxy() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      req.query = Object.fromEntries(u.searchParams.entries());
      handleStreamProxy(req, res);
    });
    srv.listen(0, '127.0.0.1', () => resolve(srv));
  });
}

function getJson(url) {
  return new Promise((resolve, reject) => {
    http
      .get(url, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
      })
      .on('error', reject);
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function listFiles(dir, prefix) {
  try {
    return fs.readdirSync(dir).filter((n) => !prefix || n.startsWith(prefix));
  } catch (_) {
    return [];
  }
}

async function waitFor(fn, timeoutMs = 5000, stepMs = 50) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return true;
    await sleep(stepMs);
  }
  return false;
}

(async () => {
  const upstream = await startUpstream();
  const proxy = await startProxy();
  const proxyPort = proxy.address().port;

  try {
    // 1. 普通视频区（video）：请求播放列表带 cache=1，只缓存播放列表，不后台抓分片
    {
      const rawPlaylist = upstreamUrl('/long.m3u8');
      const url =
        `http://127.0.0.1:${proxyPort}/api/video/external_media/stream_proxy` +
        `?url=${encodeURIComponent(rawPlaylist)}&cache=1&zone=video`;
      const r = await getJson(url);
      assert.strictEqual(r.status, 200, 'video 播放列表应正常返回');
      assert.ok(/#EXTM3U/.test(r.body), '应返回重写后的 m3u8');
      await sleep(400);
      const segHits = hits.filter((p) => p.startsWith('/long_seg'));
      assert.strictEqual(segHits.length, 0, '普通视频区不得后台预取分片');
      const groupKey = streamCache.groupKeyFor(rawPlaylist, 'video');
      assert.ok(streamCache.hasPlaylistCache(groupKey, rawPlaylist), '播放列表本身应被缓存');
      assert.strictEqual(streamCache.hasSegmentCache(groupKey, upstreamUrl('/long_seg1.ts')), false, '未播放的分片不应落盘');
      assert.strictEqual(streamCache.isGroupComplete(groupKey), false, '不应标记整组完成');
    }

    // 2. 短视频区（short）：预取只拉播放列表 + 前 2 个起播分片，绝不后台拉完整部视频
    {
      const rawPlaylist = upstreamUrl('/short.m3u8');
      const res = preloadShortBatch([
        { url: rawPlaylist, ref: 'https://site.example.test/page/1' },
      ]);
      assert.strictEqual(res.queued, 1, '应接受短视频预取');
      const groupKey = streamCache.groupKeyFor(rawPlaylist, 'short');
      const ready = await waitFor(
        () =>
          streamCache.hasPlaylistCache(groupKey, rawPlaylist) &&
          streamCache.hasSegmentCache(groupKey, upstreamUrl('/short_seg2.ts')),
        6000
      );
      assert.ok(ready, '应预取播放列表与前 2 个分片');
      await sleep(300);
      assert.ok(streamCache.hasSegmentCache(groupKey, upstreamUrl('/short_seg1.ts')), '前 2 个分片之一应缓存');
      assert.strictEqual(
        streamCache.hasSegmentCache(groupKey, upstreamUrl('/short_seg3.ts')),
        false,
        '第 3 个及之后的分片不应后台预取'
      );
      assert.strictEqual(
        streamCache.hasSegmentCache(groupKey, upstreamUrl('/short_seg5.ts')),
        false,
        '未播放分片不应落盘'
      );
      assert.strictEqual(streamCache.isGroupComplete(groupKey), false, '轻量预取不应标记整组完成');
      const dir = mediaCache.zoneDir('short');
      const groupDir = path.join(dir, groupKey);
      const bins = listFiles(groupDir, 's_');
      assert.strictEqual(bins.length, 2, '只应落盘 2 个起播分片文件');
      const shortSegHits = hits.filter((p) => p.startsWith('/short_seg')).length;
      assert.strictEqual(shortSegHits, 2, '上游分片请求不应超过预取数量');

      // 前缀已就绪：再次预取直接跳过，不重复抓上游
      const again = preloadShortBatch([{ url: rawPlaylist }]);
      assert.strictEqual(again.queued, 0, '起播前缀已就绪的短视频不应重复入队');
      assert.strictEqual(again.skipped, 1, '应计入跳过');
      await sleep(200);
      assert.strictEqual(
        hits.filter((p) => p.startsWith('/short_seg')).length,
        shortSegHits,
        '已就绪短视频不应重新抓取分片'
      );

      // 真正播放（客户端请求后续分片）时才按需缓存
      const segUrl =
        `http://127.0.0.1:${proxyPort}/api/video/external_media/stream_proxy` +
        `?url=${encodeURIComponent(upstreamUrl('/short_seg3.ts'))}&cache=1&g=${encodeURIComponent(groupKey)}`;
      const playback = await getJson(segUrl);
      assert.strictEqual(playback.status, 200, '播放分片应正常返回');
      await waitFor(() => streamCache.hasSegmentCache(groupKey, upstreamUrl('/short_seg3.ts')), 3000);
      assert.ok(
        streamCache.hasSegmentCache(groupKey, upstreamUrl('/short_seg3.ts')),
        '播放请求到的分片才应写入缓存'
      );
      assert.strictEqual(
        streamCache.hasSegmentCache(groupKey, upstreamUrl('/short_seg4.ts')),
        false,
        '播放一个分片不应触发整组补齐'
      );
    }

    // 2b. 直链视频（mp4）不做整部后台预取
    {
      const rawMp4 = upstreamUrl('/direct.mp4');
      const res = preloadShortBatch([{ url: rawMp4 }]);
      assert.strictEqual(res.queued, 0, '直链视频不应整部后台预取');
      assert.strictEqual(res.skipped, 1, '直链视频应跳过');
    }

    // 3. 单次窗口最多 10 条
    {
      const items = [];
      for (let i = 0; i < 14; i++) {
        items.push({ url: upstreamUrl(`/missing_${i}.m3u8`) });
      }
      const res = preloadShortBatch(items);
      assert.strictEqual(res.queued + res.skipped, 10, '单次最多处理 10 条');
    }

    // 4. 不自动删除缓存：不再提供 pruneGroups / MAX_CACHED_VIDEOS
    assert.strictEqual(streamCache.pruneGroups, undefined, '不应再有自动淘汰函数');
    assert.strictEqual(streamCache.MAX_CACHED_VIDEOS, undefined, '不应再有最大缓存视频数限制');

    console.log('PASS cache policy: video no prefetch, short lightweight prefix, window<=10, no auto delete');
  } finally {
    await new Promise((r) => proxy.close(r));
    await new Promise((r) => upstream.close(r));
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (_) {}
  }
})().catch((e) => {
  console.error('FAIL', e && e.stack ? e.stack : e);
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (_) {}
  process.exit(1);
});
