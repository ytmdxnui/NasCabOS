'use strict';

/**
 * 回归测试：新规则引擎架构下，原有「内置默认解析」是否照常工作。
 * 用真实本地 HTTP 服务 + 默认规则配置（站点模板停用、内置兜底启用），验证：
 *   1. 单视频详情页 → parseVideo → kind:'media'
 *   2. 刷视频站点（SERVER_LIST + SHORT_TXT_BASE）→ parseShuaConfig/loadShuaEntries → kind:'shua'
 *   3. 列表页（封面+标题卡片）→ parseListing → kind:'listing'
 * 运行：node test_default_parser_regression.js
 */
const http = require('http');
const assert = require('assert');
const scraper = require('./externalPageScraper');
const engine = require('./externalSiteRules');

// 加载默认配置（站点模板均停用 + 1 条内置兜底规则）。
// 新架构下「原有默认解析」= 兜底规则调用内置嗅探，故用默认配置验证它照常工作。
engine.setRules(require('./externalSiteRules.config.js'));

let PORT = 0;
const makeServer = () => http.createServer((req, res) => {
  const url = req.url;
  const html = (body) => { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(body); };
  const txt = (body) => { res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end(body); };

  if (url === '/video-detail') {
    return html('<html><head><meta property="og:title" content="默认视频"></head><body>' +
      '<video src="/vod/movie.mp4" poster="/cover.jpg"></video></body></html>');
  }
  if (url === '/shua') {
    return html('<html><head><script>' +
      'var SERVER_LIST = ["http://127.0.0.1:' + PORT + '/vod"];' +
      'var SHORT_TXT_BASE = "http://127.0.0.1:' + PORT + '/txt/";' +
      '</script></head><body>刷视频首页</body></html>');
  }
  if (url.indexOf('/txt/') === 0) {
    return txt(url === '/txt/000001.txt' ? 'clipA/1.m3u8\nclipB/2.mp4\n' : '');
  }
  if (url.indexOf('/detail/') === 0) {
    return html('<html><body><video src="/vod/' + url.split('/').pop() + '.mp4"></video></body></html>');
  }
  if (url === '/listing') {
    let cards = '';
    for (let i = 1; i <= 4; i++) {
      cards += '<a href="/detail/' + i + '"><img src="/cover' + i + '.jpg" alt="标题' + i + '"></a>';
    }
    return html('<html><head><title>列表</title></head><body>' + cards + '</body></html>');
  }
  html('<html><body>empty</body></html>');
});

// 纯 Node 环境没有 Electron 渲染会话；传 stub 让静态抓取成功时无需渲染
const stubSession = { render: async () => ({ ok: false }), close: () => {} };

async function main() {
  const server = makeServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  PORT = server.address().port;
  const base = 'http://127.0.0.1:' + PORT;
  let passed = 0;
  const check = (name, cond, detail) => {
    if (cond) { passed++; console.log('  ✓ ' + name); }
    else { console.error('  ✗ ' + name + '  ' + (detail || '')); process.exitCode = 1; }
  };

  try {
    console.log('\n[1] 单视频详情 → 内置 parseVideo');
    let r = await scraper.fetchSite(base + '/video-detail', { _session: stubSession });
    check('kind=media', r && r.kind === 'media', JSON.stringify(r));
    check('playUrl 正确（相对转绝对）', r && r.playUrl === base + '/vod/movie.mp4', r && r.playUrl);
    check('mediaType=video', r && r.mediaType === 'video', r && r.mediaType);
    check('标题取自 meta', r && r.title === '默认视频', r && r.title);

    console.log('\n[2] 刷视频站点 → 内置 parseShuaConfig / loadShuaEntries');
    r = await scraper.fetchSite(base + '/shua', { _session: stubSession });
    check('kind=shua', r && r.kind === 'shua', JSON.stringify(r && { kind: r.kind, n: r.entries && r.entries.length }));
    check('解析出 2 条连续播放', r && r.entries && r.entries.length === 2, r && r.entries && r.entries.length);
    check('首条为 m3u8/hls', r && r.entries && r.entries[0].url.indexOf('clipA/1.m3u8') >= 0 && r.entries[0].mediaType === 'hls',
      r && r.entries && JSON.stringify(r.entries[0]));

    console.log('\n[3] 列表页 → 内置 parseListing');
    r = await scraper.fetchSite(base + '/listing', { _session: stubSession });
    check('kind=listing', r && r.kind === 'listing', JSON.stringify(r && { kind: r.kind, n: r.entries && r.entries.length }));
    check('解析出 4 个条目', r && r.entries && r.entries.length === 4, r && r.entries && r.entries.length);
    check('封面为绝对地址', r && r.entries && r.entries[0].cover.indexOf('http') === 0, r && r.entries && r.entries[0].cover);

    console.log('\n原有默认解析回归：' + passed + ' 项通过');
  } finally {
    server.close();
  }
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
