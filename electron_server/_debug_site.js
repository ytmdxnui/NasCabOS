// 外链解析诊断工具（验证通用解析/渲染兜底用）
// 用法: electron _debug_site.js "<url>" [--pages=2] [--entries=30] [--album] [--quiet]
const scraper = require('./src/api/modules/video/external_media/externalPageScraper');

(async () => {
  const args = process.argv.slice(2);
  const url = args.find((a) => !a.startsWith('--'));
  const opt = {};
  for (const a of args) {
    const m = a.match(/^--(\w+)=(-?\d+)$/);
    if (m) opt[m[1]] = Number(m[2]);
  }
  if (!url) {
    console.log('用法: electron _debug_site.js "<url>" [--pages=2] [--entries=30] [--album]');
    process.exit(1);
  }
  const t0 = Date.now();
  let r;
  if (args.includes('--album')) {
    r = await scraper.fetchAlbum(url, { maxPages: opt.pages || 3 });
    console.log('elapsed', Date.now() - t0, 'ms');
    if (!r) return console.log('album: null');
    console.log('album title:', r.title, '| pages:', r.pages, '| images:', r.images.length, '| cover:', r.cover);
    console.log('sample images:', r.images.slice(0, 5));
  } else {
    r = await scraper.fetchSite(url, { maxPages: opt.pages || 10, maxEntries: opt.entries || 200 });
    console.log('elapsed', Date.now() - t0, 'ms');
    if (!r) return console.log('result: null');
    console.log('kind:', r.kind, '| error:', r.error || '', '| title:', r.title || '');
    if (r.entries) {
      console.log('pages:', r.pages, '| listingType:', r.listingType || '', '| entries:', r.entries.length);
      const coverSet = new Set(r.entries.map((e) => e.cover));
      console.log('unique covers:', coverSet.size);
      r.entries.slice(0, opt.samples || 6).forEach((e, i) => console.log(`  [${i}]`, e.title, '|', e.url, '|', e.cover));
    }
    if (r.images) {
      console.log('images:', r.images.length, '| cover:', r.cover || '');
      console.log('sample images:', r.images.slice(0, 5));
    }
    if (r.playUrl) console.log('playUrl:', r.playUrl, '| mediaType:', r.mediaType);
  }
  setTimeout(() => process.exit(0), 200);
})().catch((e) => {
  console.error('DEBUG ERROR', e);
  process.exit(1);
});
