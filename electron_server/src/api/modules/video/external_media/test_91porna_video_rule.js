'use strict';

/**
 * 91porna 视频区（91porna-video）站点规则自测：本地 HTTP 模拟站点，验证真实配置里的规则
 *   - 首页 / 分类页 → list 策略产出详情页条目（detail / avdetail 两种卡片），忽略导航 li 与脚本模板
 *   - 详情页 → http 抽取器 POST /api/videos/<data-video>/playback，从 JSON data.streams.main 取 m3u8
 *   - 接口请求的 method / Content-Type / body / Referer 正确；接口无数据或无 data-video 时返回 null
 * 运行：node test_91porna_video_rule.js
 */
const http = require('http');
const assert = require('assert');
const scraper = require('./externalPageScraper');
const engine = require('./externalSiteRules');
const config = require('./externalSiteRules.config.js');

const seen = [];
const send = (res, body, ct) => {
  res.writeHead(200, { 'Content-Type': ct || 'text/html; charset=utf-8' });
  res.end(body);
};

const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    const u = new URL(req.url, 'http://127.0.0.1');
    seen.push({
      method: req.method,
      path: u.pathname + u.search,
      body,
      referer: req.headers.referer,
      contentType: req.headers['content-type'],
    });

    if (req.method === 'POST' && /^\/api\/videos\/\d+\/playback$/.test(u.pathname)) {
      const id = u.pathname.split('/')[3];
      if (id === '101') {
        // 用 \u0026 形式模拟真实接口返回（JSON 里的 & 转义）
        return send(
          res,
          '{"status":1,"data":{"manifest_method":"GET","streams":{"hevc":"","main":"https://cdn.test/v101.m3u8?auth_key=1\\u0026v=3"}}}',
          'application/json; charset=utf-8'
        );
      }
      if (id === '202') {
        return send(
          res,
          JSON.stringify({ status: 1, data: { streams: { hevc: '', main: 'https://cdn.test/v202.m3u8?auth_key=2&v=3' } } }),
          'application/json; charset=utf-8'
        );
      }
      // 无播放数据
      return send(res, JSON.stringify({ status: 0, data: { streams: { main: '' } } }), 'application/json; charset=utf-8');
    }

    if (u.pathname === '/') {
      return send(
        res,
        '<html><head><meta property="og:title" content="91porna 首页"><title>首页标题</title></head><body>' +
          '<ul class="nav"><li><a href="/comic/index/video?category=play"><img src="/logo.png" alt="导航"></a></li></ul>' +
          '<ul class="video-items">' +
          '<li><div class="video-item"><a class="flex" href="/comic/index/detail?video_key=101">' +
          '<div class="poster"><img src="/loading.svg" data-src="https://pic.test/a.jpg?auth_key=1" alt="视频A &amp; 标题"/></div></a>' +
          '<a href="/comic/index/detail?video_key=101"><h3>视频A &amp; 标题</h3></a></div></li>' +
          '<li><div class="video-item"><a class="flex" href="/comic/index/avdetail?video_key=avKey1">' +
          '<div class="poster"><img src="/loading.svg" data-src="https://pic.test/b.jpg?auth_key=2" alt="视频B"/></div></a>' +
          '<a href="/comic/index/avdetail?video_key=avKey1"><h2>视频B</h2></a></div></li>' +
          '</ul>' +
          '<script>var tpl = \'<li><div class="video-item"><a href="\' + v.url + \'"><img alt="x" data-src="y"></a></div></li>\';</script>' +
          '</body></html>'
      );
    }
    if (u.pathname === '/comic/index/video') {
      return send(
        res,
        '<html><head><title>分类页</title></head><body><ul>' +
          '<li><div class="video-item"><a href="/comic/index/detail?video_key=101">' +
          '<img data-src="https://pic.test/a.jpg?auth_key=1" alt="视频A &amp; 标题"></a></div></li>' +
          '</ul></body></html>'
      );
    }
    if (u.pathname === '/comic/index/detail') {
      if (u.searchParams.get('video_key') === 'noapi') {
        return send(res, '<html><body><div id="mse" data-video="999" data-video_title="无接口数据"></div></body></html>');
      }
      return send(
        res,
        '<html><head><meta property="og:image" content="https://pic.test/a.jpg?auth_key=1"><title>详情页后备标题</title></head><body>' +
          '<div id="mse"\n     data-video="101"\n     data-video_title="视频A &amp; 标题"></div>' +
          '</body></html>'
      );
    }
    if (u.pathname === '/comic/index/avdetail') {
      return send(
        res,
        '<html><head><title>AV详情页</title></head><body>' +
          '<div id="mse" data-video="202" data-video_title="AV 视频B"></div>' +
          '</body></html>'
      );
    }
    if (u.pathname === '/novels/x') {
      return send(res, '<html><body><li><div class="video-item"><a href="/comic/index/detail?video_key=101"><img data-src="https://pic.test/a.jpg" alt="x"></a></div></li></body></html>');
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('not found');
  });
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
  const base = 'http://127.0.0.1:' + server.address().port;

  // 用真实配置规则：只把域名/接口前缀换成测试服务器
  const rule = JSON.parse(JSON.stringify(config.find((r) => r.id === '91porna-video')));
  assert(rule, '配置里应存在 91porna-video 规则');
  rule.match.hosts = ['127.0.0.1'];
  const mediaSt = rule.strategies.find((s) => s.type === 'media');
  mediaSt.playUrl.url.prefix = base + '/api/videos/';
  engine.setRules([rule]);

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
  const resolve = async (path) => {
    const url = base + path;
    const html = await helpers.fetchText(url);
    return engine.resolve({ html, base: url, url, opts: {}, page: { html, finalUrl: url } }, helpers);
  };

  console.log('\n[91porna-video] 首页 / 分类页 → 详情页条目列表');
  const rHome = await resolve('/');
  ok('首页产出 listing（listingType=video）', () => {
    assert(rHome);
    assert.strictEqual(rHome.kind, 'listing');
    assert.strictEqual(rHome.listingType, 'video');
    assert.strictEqual(rHome.title, '91porna 首页');
  });
  ok('两张卡片：detail + avdetail，标题/封面正确，导航与脚本模板不入列', () => {
    assert.strictEqual(rHome.entries.length, 2);
    assert.deepStrictEqual(rHome.entries.map((e) => e.url), [
      base + '/comic/index/detail?video_key=101',
      base + '/comic/index/avdetail?video_key=avKey1',
    ]);
    assert.deepStrictEqual(rHome.entries.map((e) => e.title), ['视频A & 标题', '视频B']);
    assert.strictEqual(rHome.entries[0].cover, 'https://pic.test/a.jpg?auth_key=1');
  });
  const rCat = await resolve('/comic/index/video?category=play');
  ok('分类页同样产出列表', () => {
    assert.strictEqual(rCat.kind, 'listing');
    assert.strictEqual(rCat.entries.length, 1);
    assert.strictEqual(rCat.entries[0].url, base + '/comic/index/detail?video_key=101');
  });

  console.log('\n[91porna-video] 详情页 → POST playback 接口取 m3u8');
  const before = seen.length;
  const rDetail = await resolve('/comic/index/detail?video_key=101');
  ok('详情页产出 media（playUrl 来自接口 JSON data.streams.main）', () => {
    assert(rDetail);
    assert.strictEqual(rDetail.kind, 'media');
    assert.strictEqual(rDetail.mediaType, 'hls');
    assert.strictEqual(rDetail.playUrl, 'https://cdn.test/v101.m3u8?auth_key=1&v=3');
  });
  ok('标题取 data-video_title 并解码；封面取 og:image', () => {
    assert.strictEqual(rDetail.title, '视频A & 标题');
    assert.strictEqual(rDetail.cover, 'https://pic.test/a.jpg?auth_key=1');
  });
  ok('接口请求为 POST JSON，body={}，带 Referer', () => {
    const reqs = seen.slice(before).filter((s) => s.path === '/api/videos/101/playback');
    assert.strictEqual(reqs.length, 1);
    assert.strictEqual(reqs[0].method, 'POST');
    assert.strictEqual(reqs[0].body, '{}');
    assert(/application\/json/i.test(reqs[0].contentType || ''));
    assert.strictEqual(reqs[0].referer, 'https://91porna.com/');
  });

  const rAv = await resolve('/comic/index/avdetail?video_key=avKey1');
  ok('AV 详情页同样可用（video id 取 data-video）', () => {
    assert(rAv && rAv.kind === 'media');
    assert.strictEqual(rAv.playUrl, 'https://cdn.test/v202.m3u8?auth_key=2&v=3');
    assert.strictEqual(rAv.title, 'AV 视频B');
  });

  const rNoApi = await resolve('/comic/index/detail?video_key=noapi');
  ok('接口无播放数据时返回 null（不产生坏结果）', () => {
    assert.strictEqual(rNoApi, null);
  });

  const before2 = seen.length;
  const rOther = await resolve('/novels/x');
  ok('非视频路径不命中规则、不请求播放接口', () => {
    assert.strictEqual(rOther, null);
    assert.strictEqual(seen.slice(before2).filter((s) => /\/playback$/.test(s.path)).length, 0);
  });

  server.close();
  console.log('\n91porna 视频区规则自测通过：' + passed + ' 项');
}

main().catch((e) => {
  console.error(e);
  server.close();
  process.exitCode = 1;
});
