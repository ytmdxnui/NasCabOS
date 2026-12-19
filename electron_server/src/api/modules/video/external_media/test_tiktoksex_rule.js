'use strict';

/**
 * tiktoksex（tiktoksex.net）竖屏短视频规则自测：本地 HTTP 模拟站点，验证真实配置里的规则
 *   - 首页竖滑 feed：每页若干 <div class="swiper-slide swiper-video-slide"> 卡片，
 *     卡片内 item 属性 meta：作者 name / 标题 name / thumbnailUrl / contentUrl（m3u8 或 mp4 直链）
 *   - shua.pages：先取当前页，再沿 <link rel="next"> 逐页抓取合并；跨页同一视频（查询串不同）去重
 *   - 相对 next 链接按当前页转绝对；连续 stopEmpty 页没有视频即停
 *   - 当前页本身就是图片帖：直接返回 null（不继续翻页），交给兜底嗅探
 *   - 单视频详情页（无 next）只取当前页（当前视频 + 推荐）
 *   - mediaType 按直链后缀推断（.m3u8 → hls，.mp4 → video）；标题/封面 HTML 实体解码
 *   - pages.max 限制翻页数；fetch.headers 的 Referer 透传到翻页请求；hosts 匹配
 * 运行：node test_tiktoksex_rule.js
 */
const http = require('http');
const assert = require('assert');
const scraper = require('./externalPageScraper');
const engine = require('./externalSiteRules');
const config = require('./externalSiteRules.config.js');

const seen = [];

// 一张竖滑视频卡片（结构与真实站点一致：作者 name 在前，视频标题 name 在后，各字段是 itemprop meta）
const slide = (id, title, url, cover, author = 'tiktoker007') =>
  `<div class="swiper-slide swiper-video-slide" data-id="${id}" itemprop="itemListElement" itemscope itemtype="https://schema.org/VideoObject">\n` +
  `\t<span itemprop="author" itemscope itemtype="https://schema.org/Person"><meta itemprop="name" content="${author}" /><link itemprop="url" href="https://tiktoksex.net/${author}/" /></span>` +
  `<meta itemprop="name" content="${title}" /><meta itemprop="description" content="${title}" />` +
  `<meta itemprop="thumbnailUrl" content="${cover}" /><meta itemprop="contentUrl" content="${url}" />` +
  `<meta itemprop="uploadDate" content="2026-12-12T17:10:27+08:00" />\n` +
  `\t<div class="slide-bg video"></div><video-js id="video-1-${id}" data-postid="${id}"></video-js>\n</div>\n`;

// 图片帖卡片：没有 swiper-video-slide 类，也没有 contentUrl
const imageSlide = (id) =>
  `<div class="swiper-slide" data-id="${id}" >\n\t<div class="slide-bg image"></div>\n` +
  `\t<img class="content-img" src="https://tiktoksex.net/wp-content/uploads/2025/12/p${id}.jpg">\n</div>\n`;

const page = (slides, next = '', prev = '') =>
  `<html><head><title>TikTok成人版</title>` +
  (prev ? `<link rel="prev" href="${prev}" />` : '') +
  (next ? `<link rel="next" href="${next}" />` : '') +
  `</head><body><main><div class="swiper"><div class="swiper-wrapper" itemscope itemtype="https://schema.org/ItemList">\n` +
  slides.join('') +
  `</div></div></main></body></html>`;

const u = (n, ext = 'm3u8', k = 1) => `https://cdn.test/v${n}.${ext}?k=${k}`;
const c = (n) => `https://pic.test/v${n}.jpg`;

const server = http.createServer((req, res) => {
  seen.push({ url: req.url, referer: req.headers.referer });
  const sendHtml = (body) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(body);
  };
  const p = new URL(req.url, 'http://127.0.0.1').pathname;

  if (p === '/') {
    // 第 1 页 5 条；标题含 HTML 实体，验证 decode；next 用相对地址
    return sendHtml(
      page(
        [
          slide(1, '视频A &amp; 特辑', u(1), c(1)),
          slide(2, '视频二', u(2), c(2)),
          slide(3, '视频三', u(3), c(3)),
          slide(4, '视频四', u(4), c(4)),
          slide(5, '视频五', u(5), c(5)),
        ],
        '/page/2/'
      )
    );
  }
  if (p === '/page/2/') {
    // 第 2 页：v5 重复（签名不同应按去参数去重）+ v6(mp4) + v7(封面含 &amp;)
    return sendHtml(
      page(
        [
          slide(5, '视频五', u(5, 'm3u8', 2), c(5)),
          slide(6, '视频六', u(6, 'mp4'), c(6)),
          slide(7, '视频七', u(7), `https://pic.test/v7.jpg?a=1&amp;b=2`),
        ],
        '/page/3/',
        '/'
      )
    );
  }
  if (p === '/page/3/') {
    // 第 3、4 页是纯图片帖：连续 2 页无视频 → 停止
    return sendHtml(page([imageSlide(901), imageSlide(902)], '/page/4/', '/page/2/'));
  }
  if (p === '/page/4/') {
    return sendHtml(page([imageSlide(903)]));
  }
  if (p === '/mvyw/post-1/') {
    // 单视频详情页：当前视频 + 推荐，无 next
    return sendHtml(page([slide(1, '视频A &amp; 特辑', u(1), c(1)), slide(8, '推荐八', u(8), c(8)), slide(9, '推荐九', u(9), c(9))]));
  }
  if (p === '/images-only/') {
    // 入口本身就是图片帖（还带 next，用来验证不会继续翻页）
    return sendHtml(page([imageSlide(911)], '/page/2/'));
  }
  res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end('<html><body>not found</body></html>');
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

// 用真实配置规则，把域名换成测试服务器；可覆盖 pages 参数
function useRule({ pages } = {}) {
  const rule = JSON.parse(JSON.stringify(config.find((r) => r.id === 'tiktoksex')));
  assert(rule, '配置里应存在 tiktoksex 规则');
  rule.match.hosts = ['127.0.0.1'];
  if (pages) Object.assign(rule.strategies[0].pages, pages);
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
  const resolveAt = async (path) => {
    const url = base + path;
    const html = await helpers.fetchText(url);
    return engine.resolve({ html, base: url, url, opts: {}, page: { html, finalUrl: url } }, helpers);
  };

  console.log('\n[1] 首页分页 feed：沿 rel=next 逐页抓取合并');
  seen.length = 0;
  useRule();
  const r1 = await resolveAt('/');
  ok('产出 shua 连续播放列表，跨页去重后共 7 条', () => {
    assert(r1, '应解析出结果');
    assert.strictEqual(r1.kind, 'shua');
    assert.strictEqual(r1.title, 'tiktoksex');
    assert.deepStrictEqual(
      r1.entries.map((e) => e.url),
      [u(1), u(2), u(3), u(4), u(5), u(6, 'mp4'), u(7)]
    );
  });
  ok('mediaType 按直链后缀推断（m3u8 → hls，mp4 → video）', () => {
    assert.strictEqual(r1.entries[0].mediaType, 'hls');
    assert.strictEqual(r1.entries[5].mediaType, 'video');
  });
  ok('标题取卡片内第 2 个 itemprop=name（作者不参与），并解码 HTML 实体', () => {
    assert.deepStrictEqual(r1.entries.map((e) => e.title), [
      '视频A & 特辑',
      '视频二',
      '视频三',
      '视频四',
      '视频五',
      '视频六',
      '视频七',
    ]);
    assert(r1.entries.every((e) => e.title !== 'tiktoker007'));
  });
  ok('封面取 thumbnailUrl 且解码 &amp;', () => {
    assert.strictEqual(r1.entries[0].cover, c(1));
    assert.strictEqual(r1.entries[6].cover, 'https://pic.test/v7.jpg?a=1&b=2');
  });
  ok('相对 next 链接按当前页解析，逐页请求到第 3/4 页（图片帖后停止）', () => {
    const got = seen.map((s) => s.url);
    assert(got.includes('/page/2/'), '应请求第 2 页');
    assert(got.includes('/page/3/'), '应请求第 3 页');
    assert(got.includes('/page/4/'), '连续第 2 个空页（第 4 页）后停止');
  });
  ok('翻页请求带规则配置的 Referer', () => {
    const pageCalls = seen.filter((s) => s.url.startsWith('/page/'));
    assert(pageCalls.length >= 2);
    assert(pageCalls.every((s) => s.referer === 'https://tiktoksex.net/'));
  });

  console.log('\n[2] 单视频详情页（无 next）只取当前页');
  seen.length = 0;
  useRule();
  const r2 = await resolveAt('/mvyw/post-1/');
  ok('当前视频 + 推荐共 3 条，且不额外发请求', () => {
    assert(r2);
    assert.strictEqual(r2.kind, 'shua');
    assert.deepStrictEqual(r2.entries.map((e) => e.url), [u(1), u(8), u(9)]);
    assert.deepStrictEqual(r2.entries.map((e) => e.title), ['视频A & 特辑', '推荐八', '推荐九']);
    assert.strictEqual(seen.length, 1);
  });

  console.log('\n[3] 入口本身是图片帖 → 不翻页、返回 null（交给兜底）');
  seen.length = 0;
  useRule();
  const r3 = await resolveAt('/images-only/');
  ok('当前页无视频卡片时返回 null 且不请求 next', () => {
    assert.strictEqual(r3, null);
    assert.strictEqual(seen.length, 1);
  });

  console.log('\n[4] pages.max 限制翻页数');
  seen.length = 0;
  useRule({ pages: { max: 1 } });
  const r4 = await resolveAt('/');
  ok('max=1 时只取当前页 5 条，不请求第 2 页', () => {
    assert(r4);
    assert.strictEqual(r4.entries.length, 5);
    assert(!seen.some((s) => s.url === '/page/2/'));
  });

  console.log('\n[5] 规则匹配');
  engine.setRules(config);
  ok('匹配 tiktoksex.net 及其子域，其他域名不命中（只剩内置兜底）', () => {
    const m1 = engine.matchRule('https://tiktoksex.net/');
    const m2 = engine.matchRule('https://www.tiktoksex.net/page/2/');
    const m3 = engine.matchRule('https://other.example/');
    assert(m1 && m1.id === 'tiktoksex');
    assert(m2 && m2.id === 'tiktoksex');
    assert(!m3 || m3.id === '__builtin_default__');
  });

  server.close();
  console.log('\ntiktoksex 规则自测通过：' + passed + ' 项');
}

main().catch((e) => {
  console.error(e);
  server.close();
  process.exitCode = 1;
});
