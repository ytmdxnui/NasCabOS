'use strict';

/**
 * 回归测试：刷视频站「横屏/竖屏双分块 feed」支持。
 * 站点脚本同时声明 SHORT_TXT_BASE（竖屏 stxt）与 LAND_TXT_BASE（横屏 htxt）时，
 * parseShuaConfig/loadShuaEntries 必须同时解析两条 feed，并给每条打上方向与名义宽高，
 * 以支撑 getFeed 的横竖屏过滤。单一 feed 的普通站点行为保持不变（由 test_default_parser_regression 覆盖）。
 * 运行：node test_shua_dual_feed.js
 */
const http = require('http');
const assert = require('assert');
const scraper = require('./externalPageScraper');
const engine = require('./externalSiteRules');

engine.setRules(require('./externalSiteRules.config.js'));

let PORT = 0;
const page = () => '<html><head><script>' +
  'var SERVER_LIST = ["http://127.0.0.1:' + PORT + '/vod"];' +
  'var SHORT_TXT_BASE = "http://127.0.0.1:' + PORT + '/stxt/";' +
  'var LAND_TXT_BASE = "http://127.0.0.1:' + PORT + '/htxt/";' +
  '</script></head><body>刷视频首页</body></html>';

const makeServer = () => http.createServer((req, res) => {
  const url = req.url;
  const html = (b) => { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(b); };
  const txt = (b) => { res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end(b); };
  if (url === '/shua') return html(page());
  // 竖屏 feed：/videos/sp/...
  if (url === '/stxt/000001.txt') return txt('/videos/sp/000001/01.m3u8\n/videos/sp/000001/02.m3u8\n');
  if (url.indexOf('/stxt/') === 0) return txt('');
  // 横屏 feed：/videos/hp/...
  if (url === '/htxt/000001.txt') return txt('/videos/hp/000001/01.m3u8\n/videos/hp/000001/02.m3u8\n/videos/hp/000001/03.m3u8\n');
  if (url.indexOf('/htxt/') === 0) return txt('');
  html('<html><body>empty</body></html>');
});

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
    console.log('\n[双 feed] parseShuaConfig 同时解析两基址');
    const cfg = scraper.parseShuaConfig(page(), base + '/shua');
    check('shortTxtBase=stxt', cfg && cfg.shortTxtBase === base + '/stxt/', cfg && cfg.shortTxtBase);
    check('landTxtBase=htxt', cfg && cfg.landTxtBase === base + '/htxt/', cfg && cfg.landTxtBase);

    console.log('\n[双 feed] loadShuaEntries 合并两条 feed 并标注方向');
    const r = await scraper.fetchSite(base + '/shua', { _session: stubSession });
    check('kind=shua', r && r.kind === 'shua', JSON.stringify(r && { kind: r.kind }));
    check('共 5 条（竖2+横3）', r && r.entries && r.entries.length === 5, r && r.entries && r.entries.length);
    const portrait = (r.entries || []).filter(e => e.orientation === 'portrait');
    const landscape = (r.entries || []).filter(e => e.orientation === 'landscape');
    check('竖屏 2 条', portrait.length === 2, portrait.length);
    check('横屏 3 条', landscape.length === 3, landscape.length);
    check('竖屏条目 width<height', portrait.every(e => e.width < e.height), JSON.stringify(portrait.map(e => [e.width, e.height])));
    check('横屏条目 width>height', landscape.every(e => e.width > e.height), JSON.stringify(landscape.map(e => [e.width, e.height])));
    check('竖屏指向 sp 路径', portrait.every(e => e.url.indexOf('/videos/sp/') >= 0), JSON.stringify(portrait.map(e => e.url)));
    check('横屏指向 hp 路径', landscape.every(e => e.url.indexOf('/videos/hp/') >= 0), JSON.stringify(landscape.map(e => e.url)));

    console.log('\n[单 feed] 仅有 SHORT_TXT_BASE 时行为不变');
    const single = '<html><head><script>var SERVER_LIST = ["http://127.0.0.1:' + PORT + '/vod"];' +
      'var SHORT_TXT_BASE = "http://127.0.0.1:' + PORT + '/stxt/";</script></head><body>x</body></html>';
    const cfg2 = scraper.parseShuaConfig(single, base + '/shua');
    check('无 landTxtBase', cfg2 && !cfg2.landTxtBase, cfg2 && cfg2.landTxtBase);
    check('txtBase 回退到 short', cfg2 && cfg2.txtBase === base + '/stxt/', cfg2 && cfg2.txtBase);

    console.log('\n横竖双 feed 测试：' + passed + ' 项通过');
  } finally {
    server.close();
  }
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
