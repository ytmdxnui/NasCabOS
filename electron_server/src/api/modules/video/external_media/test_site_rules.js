'use strict';

/**
 * 站点规则引擎自测（node 直接运行，不依赖网络 / 测试框架）
 *   node test_site_rules.js
 */
const assert = require('assert');
const rules = require('./externalSiteRules');

const H = {
  decodeEntities: (s) => String(s || '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'"),
  cleanText: (s) => String(s || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim(),
  unescapeJsUrl: (s) => String(s || '').replace(/\\\//g, '/').replace(/\\u0026/g, '&'),
  normalizeImageUrl: (s) => s,
  fetchText: async (url) => {
    const map = {
      'https://cdn.test/txt/000001.txt': 'a/1.m3u8\nb/2.mp4\n# comment\n',
      'https://cdn.test/txt/000002.txt': '',
      'https://site.test/v/100': '<video src="https://cdn.test/v/100/master.m3u8"></video><title>第100集</title>',
      'https://cdn.test/channel/1': '<div>channel page</div>',
    };
    return map[url] || '';
  },
};

const BASE = 'https://site.test/watch/1';
const ctx = (html, url = BASE) => ({ html, base: url, url, opts: {} });
let passed = 0;
async function check(name, fn) {
  try {
    await fn();
    passed++;
    console.log('  ✓ ' + name);
  } catch (e) {
    console.error('  ✗ ' + name + ' -> ' + e.message);
    process.exitCode = 1;
  }
}

async function main() {
  console.log('\n[1] 抽取器');
  const html = '<meta property="og:title" content="测试视频 &amp; 标题"><title>后备标题</title>' +
    '<video poster="/p.jpg" src="/v/movie.mp4"></video>' +
    '<script>window.__DATA__={"video":{"url":"https://cdn.test/x.m3u8","name":"JSON标题"}};</script>' +
    '<a class="play" href="/v/100">A</a><a class="play" href="/v/200">B</a>';

  await check('regex 单个 + 实体解码', async () => {
    const v = await rules.extractValue(
      { type: 'meta', name: 'og:title', transform: 'decode' },
      ctx(html), H
    );
    assert.strictEqual(v, '测试视频 & 标题');
  });

  await check('first 取第一个非空', async () => {
    const v = await rules.extractValue(
      { type: 'first', of: [{ type: 'meta', name: 'og:image' }, { type: 'regex', pattern: '<title>([^<]+)', group: 1 }] },
      ctx(html), H
    );
    assert.strictEqual(v, '后备标题');
  });

  await check('attr 取 video[src] 并转绝对', async () => {
    const v = await rules.extractValue(
      { type: 'attr', tagPattern: '<video\\b[^>]*>', attr: 'src', transform: ['url'] },
      ctx(html), H
    );
    assert.strictEqual(v, 'https://site.test/v/movie.mp4');
  });

  await check('json 按路径取值', async () => {
    const v = await rules.extractValue(
      { type: 'json', jsonPattern: 'window\\.__DATA__\\s*=\\s*(\\{[\\s\\S]*?\\});', path: 'video.url' },
      ctx(html), H
    );
    assert.strictEqual(v, 'https://cdn.test/x.m3u8');
  });

  await check('regexAll + dedupe', async () => {
    const v = await rules.extractValue(
      { type: 'regexAll', pattern: 'class="play" href="([^"]+)"', group: 1, transform: ['url', 'dedupe'] },
      ctx(html), H
    );
    assert.deepStrictEqual(v, ['https://site.test/v/100', 'https://site.test/v/200']);
  });

  await check('basename 抽取', async () => {
    const v = await rules.extractValue(
      { type: 'regex', pattern: 'src="([^"]+\\.mp4)"', group: 1, transform: ['basename'] },
      ctx(html), H
    );
    assert.strictEqual(v, 'movie.mp4');
  });

  console.log('\n[2] 策略');
  let r = await rules.applyStrategy(
    {
      type: 'media',
      playUrl: { type: 'attr', tagPattern: '<video\\b[^>]*>', attr: 'src', transform: ['url'] },
      title: { type: 'meta', name: 'og:title', transform: ['decode'] },
    },
    ctx(html), H
  );
  await check('media: 产出可播地址与类型', () => {
    assert.strictEqual(r.kind, 'media');
    assert.strictEqual(r.playUrl, 'https://site.test/v/movie.mp4');
    assert.strictEqual(r.mediaType, 'video');
    assert.strictEqual(r.title, '测试视频 & 标题');
  });

  console.log('\n[3] 规则匹配 + 分块文本连续播放');
  rules.setRules([
    {
      id: 'test-shua',
      name: '测试分块站',
      enabled: true,
      priority: 10,
      match: { hosts: ['site.test'], pathPattern: '^/watch/' },
      strategies: [
        {
          type: 'shua',
          sequence: {
            urlTemplate: 'https://cdn.test/txt/{n}.txt',
            pad: 6,
            start: 1,
            max: 3,
            emptyStop: 1,
            servers: ['https://cdn.test/vod'],
          },
        },
      ],
    },
  ]);

  await check('matchRule 命中 host+path', () => {
    const m = rules.matchRule('https://site.test/watch/1');
    assert(m && m.id === 'test-shua');
  });

  await check('matchRule 路径不符不命中', () => {
    assert.strictEqual(rules.matchRule('https://site.test/other'), null);
  });

  r = await rules.tryResolve(ctx('<html></html>'), H);
  await check('tryResolve → shua 连续播放列表', () => {
    assert.strictEqual(r.kind, 'shua');
    assert.strictEqual(r.entries.length, 2);
    assert.strictEqual(r.entries[0].url, 'https://cdn.test/vod/a/1.m3u8');
    assert.strictEqual(r.entries[0].mediaType, 'hls');
    assert.strictEqual(r.entries[1].url, 'https://cdn.test/vod/b/2.mp4');
  });

  console.log('\n[4] 两阶段解析 follow');
  rules.setRules([
    {
      id: 'test-follow',
      name: '测试两阶段',
      enabled: true,
      priority: 10,
      match: { hosts: ['site.test'], pathPattern: '^/channel/' },
      strategies: [
        {
          type: 'follow',
          urls: { type: 'regexAll', pattern: 'class="play" href="([^"]+)"', group: 1, transform: ['url'] },
          limit: 1,
          then: {
            type: 'media',
            playUrl: { type: 'attr', tagPattern: '<video\\b[^>]*>', attr: 'src', transform: ['url'] },
            title: { type: 'regex', pattern: '<title>([^<]+)', group: 1 },
          },
        },
      ],
    },
  ]);
  r = await rules.tryResolve(ctx('<a class="play" href="/v/100">A</a>', 'https://site.test/channel/1'), H);
  await check('follow → 抓取入口页拿到播放地址', () => {
    assert.strictEqual(r.kind, 'media');
    assert.strictEqual(r.playUrl, 'https://cdn.test/v/100/master.m3u8');
    assert.strictEqual(r.title, '第100集');
  });

  console.log('\n[5] 未命中规则返回 null（触发回退）');
  rules.setRules([]);
  r = await rules.tryResolve(ctx('<html></html>'), H);
  await check('无规则时返回 null', () => {
    assert.strictEqual(r, null);
  });

  console.log('\n全部通过：' + passed + ' 项');
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
