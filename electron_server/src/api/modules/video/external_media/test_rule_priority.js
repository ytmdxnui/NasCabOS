'use strict';

/**
 * 验证「统一引擎」的优先级与可配置性：
 *   1. 站点规则（priority 高）胜出内置兜底规则（priority 低）
 *   2. 禁用站点规则后，内置兜底规则接管（解析原样可用）
 *   3. 禁用内置兜底规则后，内置嗅探不再执行（强制只走配置规则）
 *   4. 站点规则无结果时，内置兜底规则继续工作
 * 运行：node test_rule_priority.js
 */
const http = require('http');
const assert = require('assert');
const scraper = require('./externalPageScraper');
const engine = require('./externalSiteRules');

let PORT = 0;
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  // 页面同时可被内置嗅探识别（video 直链），也可被站点规则识别（自定义标题）
  if (req.url === '/both') {
    return res.end('<html><head><meta property="og:title" content="内置嗅探标题"></head>' +
      '<body><video src="/vod/builtin.mp4"></video></body></html>');
  }
  res.end('<html></html>');
});

const stubSession = { render: async () => ({ ok: false }), close: () => {} };

async function main() {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  PORT = server.address().port;
  const base = 'http://127.0.0.1:' + PORT;
  let passed = 0;
  const check = (name, cond, detail) => {
    if (cond) { passed++; console.log('  ✓ ' + name); }
    else { console.error('  ✗ ' + name + '  ' + (detail || '')); process.exitCode = 1; }
  };
  const resetRules = () => engine.setRules(require('./externalSiteRules.config.js'));

  const siteRule = {
    id: 'site-high',
    name: '高优先级站点规则',
    enabled: true,
    priority: 100,
    match: { hosts: ['127.0.0.1'] },
    strategies: [{
      type: 'media',
      playUrl: { type: 'const', value: base + '/vod/from-rule.m3u8' },
      title: { type: 'const', value: '站点规则标题' },
    }],
  };

  try {
    console.log('\n[1] 站点规则胜过内置兜底');
    resetRules();
    engine.registerRule(Object.assign({}, siteRule));
    let r = await scraper.fetchSite(base + '/both', { _session: stubSession });
    check('使用站点规则的 playUrl', r && r.playUrl === base + '/vod/from-rule.m3u8', r && r.playUrl);
    check('标记来源规则 id', r && r._ruleId === 'site-high', r && r._ruleId);
    check('mediaType=hls', r && r.mediaType === 'hls', r && r.mediaType);

    console.log('\n[2] 禁用站点规则 → 内置兜底接管');
    resetRules();
    engine.registerRule(Object.assign({}, siteRule, { enabled: false }));
    r = await scraper.fetchSite(base + '/both', { _session: stubSession });
    check('回退到内置嗅探的 playUrl', r && r.playUrl === base + '/vod/builtin.mp4', r && r.playUrl);
    check('标题来自内置 meta 嗅探', r && r.title === '内置嗅探标题', r && r.title);

    console.log('\n[3] 禁用内置兜底 → 内置嗅探不再执行');
    resetRules();
    engine.registerRule(Object.assign({}, siteRule, { enabled: false }));
    // 把兜底规则也禁用
    const noFallback = engine.getRules().map((x) => (x.fallback ? Object.assign({}, x, { enabled: false }) : x));
    engine.setRules(noFallback);
    r = await scraper.fetchSite(base + '/both', { _session: stubSession });
    check('无规则命中 → kind=none（不再嗅探）', r && r.kind === 'none', JSON.stringify(r));

    console.log('\n[4] 站点规则无结果 → 内置兜底继续');
    resetRules();
    engine.registerRule({
      id: 'site-noresult', enabled: true, priority: 100,
      match: { hosts: ['127.0.0.1'] },
      // playUrl 抽取器匹配不到任何内容 → 该策略返回 null
      strategies: [{ type: 'media', playUrl: { type: 'regex', pattern: 'NEVER_MATCH_XXX' } }],
    });
    r = await scraper.fetchSite(base + '/both', { _session: stubSession });
    check('站点规则失败后兜底到内置嗅探', r && r.playUrl === base + '/vod/builtin.mp4', r && r.playUrl);

    console.log('\n统一引擎优先级验证：' + passed + ' 项通过');
  } finally {
    server.close();
    resetRules(); // 还原默认配置，避免影响其它测试进程
  }
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
