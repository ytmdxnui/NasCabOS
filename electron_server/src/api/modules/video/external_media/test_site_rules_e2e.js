'use strict';

/**
 * 站点规则引擎端到端测试：起本地 HTTP 服务，验证真实网络链路
 *   - fetch.headers（Referer / Cookie）透传到底层请求
 *   - sequence 分块文本连续播放
 *   - follow 两阶段解析（落地页 → 入口页）
 * 运行：node test_site_rules_e2e.js
 */
const http = require('http');
const assert = require('assert');
const scraper = require('./externalPageScraper');
const engine = require('./externalSiteRules');

const seenHeaders = [];
const server = http.createServer((req, res) => {
  seenHeaders.push({ url: req.url, referer: req.headers.referer, cookie: req.headers.cookie });
  const send = (body, ct = 'text/html; charset=utf-8') => {
    res.writeHead(200, { 'Content-Type': ct });
    res.end(body);
  };
  if (req.url === '/channel/1') {
    return send('<html><a class="play" href="/v/100">点开</a></html>');
  }
  if (req.url === '/v/100') {
    return send('<html><video src="/vod/master.m3u8"></video><title>第100集</title></html>');
  }
  if (req.url === '/txt/000001.txt') {
    return send('a/1.m3u8\nb/2.mp4\n# comment\n', 'text/plain');
  }
  if (req.url === '/txt/000002.txt') {
    return send('', 'text/plain');
  }
  send('', 'text/plain');
});

const helpers = {
  fetchText: async (url, fetchOpts = {}) => {
    const res = await scraper.fetchRaw(url, Object.assign({ timeoutMs: 5000 }, fetchOpts));
    return res && res.body ? scraper.decodeBody(res) : '';
  },
  decodeEntities: scraper.decodeEntities,
  cleanText: scraper.cleanText,
  normalizeImageUrl: scraper.normalizeImageUrl,
};

async function main() {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const base = 'http://127.0.0.1:' + port;
  let passed = 0;
  const ok = (name, fn) => {
    try { fn(); passed++; console.log('  ✓ ' + name); }
    catch (e) { console.error('  ✗ ' + name + ' -> ' + e.message); process.exitCode = 1; }
  };

  console.log('\n[E2E] 分块文本 + 自定义请求头');
  engine.setRules([
    {
      id: 'e2e-shua',
      enabled: true,
      priority: 10,
      match: { hosts: ['127.0.0.1'], pathPattern: '^/watch/' },
      strategies: [{
        type: 'shua',
        sequence: {
          urlTemplate: base + '/txt/{n}.txt',
          pad: 6,
          start: 1,
          max: 3,
          emptyStop: 1,
          servers: [base + '/vod'],
          fetch: { headers: { Referer: base + '/', Cookie: 'sid=abc' } },
        },
      }],
    },
  ]);
  let r = await engine.tryResolve(
    { html: '<html></html>', base: base + '/watch/1', url: base + '/watch/1', opts: {} },
    helpers
  );
  ok('产出连续播放列表', () => {
    assert.strictEqual(r.kind, 'shua');
    assert.strictEqual(r.entries.length, 2);
    assert.strictEqual(r.entries[0].url, base + '/vod/a/1.m3u8');
    assert.strictEqual(r.entries[1].url, base + '/vod/b/2.mp4');
  });
  ok('Referer / Cookie 透传到分块请求', () => {
    const txt = seenHeaders.filter((h) => h.url.indexOf('/txt/') === 0);
    assert(txt.length >= 2, '应至少请求两个分块');
    assert.strictEqual(txt[0].referer, base + '/');
    assert.strictEqual(txt[0].cookie, 'sid=abc');
  });

  console.log('\n[E2E] 两阶段解析');
  engine.setRules([
    {
      id: 'e2e-follow',
      enabled: true,
      priority: 10,
      match: { hosts: ['127.0.0.1'], pathPattern: '^/channel/' },
      strategies: [{
        type: 'follow',
        urls: { type: 'regexAll', pattern: 'class="play" href="([^"]+)"', group: 1, transform: ['url'] },
        limit: 1,
        then: {
          type: 'media',
          playUrl: { type: 'attr', tagPattern: '<video\\b[^>]*>', attr: 'src', transform: ['url'] },
          title: { type: 'regex', pattern: '<title>([^<]+)', group: 1 },
        },
      }],
    },
  ]);
  r = await engine.tryResolve(
    { html: '<html><a class="play" href="/v/100">点开</a></html>', base: base + '/channel/1', url: base + '/channel/1', opts: {} },
    helpers
  );
  ok('follow 拿到入口页播放地址', () => {
    assert.strictEqual(r.kind, 'media');
    assert.strictEqual(r.playUrl, base + '/vod/master.m3u8');
    assert.strictEqual(r.title, '第100集');
  });
  ok('入口页 /v/100 被真实请求', () => {
    assert(seenHeaders.some((h) => h.url === '/v/100'));
  });

  server.close();
  console.log('\nE2E 通过：' + passed + ' 项');
}

main().catch((e) => {
  console.error(e);
  server.close();
  process.exitCode = 1;
});
