'use strict';

/**
 * 91porna 91短视频（/melonshort）站点规则自测：本地 HTTP 模拟站点，验证真实配置里的规则
 *   - 视频详情页 → JSON 分页接口 /melonshort/list：带 entry_id 从当前视频开始，按 has_more 连续翻页
 *   - 跨页同一条视频（签名不同）按去查询串地址去重
 *   - 卡片列表页 → 接口无 id 也能连续拉取（从最新开始）
 *   - 接口不可用 → 回退到 SSR first_screen.list；列表页回退到 follow 两阶段
 *   - fetch.headers 的 Referer 透传到接口请求
 * 运行：node test_melonshort_rule.js
 */
const http = require('http');
const assert = require('assert');
const scraper = require('./externalPageScraper');
const engine = require('./externalSiteRules');
const config = require('./externalSiteRules.config.js');

const seen = [];
const bootstrap = (list) =>
  '<script id="ms-bootstrap" type="application/json">' +
  JSON.stringify({
    is_h5: false,
    tags: [],
    first_screen: { list, has_more: true, page: 1, page_size: 5, strategy: 'publish_time' },
    user_id: 0,
    user_state: { like_ids: [], favorite_ids: [], follow_ids: [] },
    cate_id: 0,
  }) +
  '</script>';

// 构造接口条目
const item = (id, key, host = 'cdn.test') => ({
  id,
  title: '视频' + id,
  desc: '',
  cover: `https://pic.test/${id}.jpg?auth_key=${key}`,
  video_url: `https://${host}/v${id}.m3u8?auth_key=${key}&v=3`,
});

const server = http.createServer((req, res) => {
  seen.push({ url: req.url, referer: req.headers.referer });
  const sendHtml = (body) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(body);
  };
  const sendJson = (obj) => {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(obj));
  };
  const u = new URL(req.url, 'http://127.0.0.1');

  if (u.pathname === '/melonshort') {
    return sendHtml(
      '<html><body><div class="video-grid">' +
        '<article class="video-card" data-id="101"><a class="video-card-link" href="/melonshort/video/101" title="视频A"><img data-src="https://pic.test/a.jpg"></a></article>' +
        '<article class="video-card" data-id="102"><a class="video-card-link" href="/melonshort/video/102" title="视频B"><img data-src="https://pic.test/b.jpg"></a></article>' +
        '</div><script>var tpl = \'<a class="video-card-link" href="\' + esc(v.detail_url) + \'">\';</script></body></html>'
    );
  }
  if (u.pathname === '/melonshort/video/101') {
    return sendHtml(bootstrap([item(101, 1), item(201, 1)]));
  }
  if (u.pathname === '/melonshort/video/102') {
    return sendHtml(bootstrap([item(102, 2), item(201, 2)]));
  }
  // JSON 分页接口
  if (u.pathname === '/melonshort/list') {
    const page = Number(u.searchParams.get('page') || '1');
    const entry = u.searchParams.get('entry_id') || '';
    if (!entry) {
      // 落地页（无 id）：只有一页
      return sendJson({ code: 200, msg: 'ok', data: { list: [item(201, 7), item(202, 7)], has_more: false, page, page_size: 5 } });
    }
    if (page === 1) {
      return sendJson({ code: 200, msg: 'ok', data: { list: [item(101, 1), item(102, 1)], has_more: true, page, page_size: 5 } });
    }
    // 第 2 页：重复给出 101（签名不同，应被去重）+ 新增 103，随后 has_more=false
    return sendJson({ code: 200, msg: 'ok', data: { list: [item(101, 999), item(103, 1)], has_more: false, page, page_size: 5 } });
  }
  // 故意失败的接口（用于验证回退）
  if (u.pathname === '/apifail') {
    res.writeHead(500, { 'Content-Type': 'text/plain' });
    return res.end('fail');
  }
  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('not found');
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

// 用真实配置规则，把域名换成测试服务器；可选改坏 api 模板以便测回退
function useRule({ breakApi = false } = {}) {
  const rule = JSON.parse(JSON.stringify(config.find((r) => r.id === '91porna-melonshort')));
  assert(rule, '配置里应存在 91porna-melonshort 规则');
  rule.match.hosts = ['127.0.0.1'];
  if (breakApi) {
    rule.strategies[0].api.urlTemplate = '/apifail?page={n}&cate_id=0{idParam}';
  }
  engine.setRules([rule]);
}

async function main() {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + server.address().port;

  let passed = 0;
  const ok = (name, fn) => {
    try {
      fn();
      passed++;
      console.log('  ✓ ' + name);
    } catch (e) {
      console.error('  ✗ ' + name + ' -> ' + e.message);
      process.exitCode = 1;
    }
  };
  const resolveAt = async (url) => {
    const html = await helpers.fetchText(url);
    return engine.resolve(
      { html, base: url, url, opts: {}, page: { html, finalUrl: url } },
      helpers
    );
  };

  console.log('\n[1] 视频详情页 → JSON 分页接口连续播放');
  useRule();
  const r1 = await resolveAt(base + '/melonshort/video/101');
  ok('产出 shua 连续播放列表', () => {
    assert(r1, '应解析出结果');
    assert.strictEqual(r1.kind, 'shua');
    assert.strictEqual(r1.title, '91短视频');
  });
  ok('带 entry_id 从当前视频开始，按 has_more 翻页，跨页签名重复项被去重', () => {
    // page1: 101,102 ; page2: 101(dup,去重),103 → 期望 [101,102,103]
    assert.deepStrictEqual(r1.entries.map((e) => e.url), [
      'https://cdn.test/v101.m3u8?auth_key=1&v=3',
      'https://cdn.test/v102.m3u8?auth_key=1&v=3',
      'https://cdn.test/v103.m3u8?auth_key=1&v=3',
    ]);
    assert.deepStrictEqual(r1.entries.map((e) => e.title), ['视频101', '视频102', '视频103']);
    assert.strictEqual(r1.entries[0].mediaType, 'hls');
    assert.strictEqual(r1.entries[0].cover, 'https://pic.test/101.jpg?auth_key=1');
  });
  ok('接口请求带 entry_id 与 Referer', () => {
    const listCalls = seen.filter((s) => s.url.startsWith('/melonshort/list'));
    assert(listCalls.length >= 1);
    assert(listCalls.some((s) => /[?&]entry_id=101(&|$)/.test(s.url)));
    assert(listCalls.every((s) => s.referer === 'https://91porna.com/melonshort'));
  });

  console.log('\n[2] 卡片列表页 → 接口（无 id）从最新开始');
  useRule();
  const r2 = await resolveAt(base + '/melonshort');
  ok('列表页也能通过接口产出 shua 列表', () => {
    assert(r2);
    assert.strictEqual(r2.kind, 'shua');
    assert.deepStrictEqual(r2.entries.map((e) => e.url), [
      'https://cdn.test/v201.m3u8?auth_key=7&v=3',
      'https://cdn.test/v202.m3u8?auth_key=7&v=3',
    ]);
  });

  console.log('\n[3] 接口不可用 → 回退');
  useRule({ breakApi: true });
  const r3 = await resolveAt(base + '/melonshort/video/101');
  ok('视频页回退到 SSR first_screen.list（当前 + 推荐）', () => {
    assert(r3);
    assert.strictEqual(r3.kind, 'shua');
    assert.deepStrictEqual(r3.entries.map((e) => e.url), [
      'https://cdn.test/v101.m3u8?auth_key=1&v=3',
      'https://cdn.test/v201.m3u8?auth_key=1&v=3',
    ]);
  });
  const r3b = await resolveAt(base + '/melonshort');
  ok('列表页回退到 follow 两阶段（每卡片取当前视频）', () => {
    assert(r3b);
    assert.strictEqual(r3b.kind, 'shua');
    assert.deepStrictEqual(r3b.entries.map((e) => e.url), [
      'https://cdn.test/v101.m3u8?auth_key=1&v=3',
      'https://cdn.test/v102.m3u8?auth_key=2&v=3',
    ]);
  });

  console.log('\n[4] 非目标路径不命中规则');
  useRule();
  const other = await engine.resolve(
    { html: '<html></html>', base: base + '/other', url: base + '/other', opts: {} },
    helpers
  );
  ok('/other 无规则命中返回 null', () => assert.strictEqual(other, null));

  server.close();
  console.log('\n91porna 规则自测通过：' + passed + ' 项');
}

main().catch((e) => {
  console.error(e);
  server.close();
  process.exitCode = 1;
});
