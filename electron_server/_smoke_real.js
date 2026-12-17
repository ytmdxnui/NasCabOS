const http = require('http');

const BASE = process.argv[2] || 'http://127.0.0.1:6789';
const KU = 'https://www.ku6665.cc/r/';
const SHU = 'https://shuashipin1234567890!:shuashipin0987654321!@you.sp9633.top/shuashipin/';

function req(method, p, body, token) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const u = new URL(BASE + p);
    const r = http.request(
      {
        host: u.hostname,
        port: u.port,
        path: u.pathname + u.search,
        method,
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: 'Bearer ' + token } : {}),
          ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}),
        },
      },
      x => {
        let b = '';
        x.on('data', c => (b += c));
        x.on('end', () => {
          let j = null;
          try { j = JSON.parse(b); } catch (_) {}
          resolve({ status: x.statusCode, body: j || b });
        });
      }
    );
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}

let pass = 0;
let fail = 0;
function check(name, ok, detail) {
  if (ok) { pass++; console.log('PASS', name, detail || ''); }
  else { fail++; console.log('FAIL', name, detail || ''); }
}

(async () => {
  const login = await req('POST', '/api/auth/login', { username: 'admin', password: 'admin' });
  const token = login.body && login.body.data && (login.body.data.accessToken || login.body.data.token);
  check('login', login.status === 200 && !!token);
  if (!token) process.exit(1);

  // ---- 1) 图站：ku6665 列表导入（自动翻页拼接）----
  let t0 = Date.now();
  const impKu = await req('POST', '/api/video/external_media/import', { urls: [{ url: KU, zone: 'image' }] }, token);
  const kuData = impKu.body.data || {};
  console.log('  ku import ms=', Date.now() - t0, 'added=', kuData.added);
  check('ku listing import with auto-next-pages', impKu.status === 200 && kuData.added >= 100, 'added=' + kuData.added);

  // 找到 66218 相册条目
  let album = null;
  for (let off = 0; off < 400 && !album; off += 50) {
    const pg = await req('POST', '/api/video/external_media/list_paged', { offset: off, limit: 50, zone: 'image' }, token);
    const items = (pg.body.data && pg.body.data.items) || [];
    album = items.find(x => x.url === 'https://www.ku6665.cc/r/33/66218.html');
    if (!items.length) break;
  }
  check('ku album item has cover+title', !!album && !!album.cover_url && album.title.includes('羽生三未') && album.media_type === 'page',
    album ? JSON.stringify({ title: album.title, cover: album.cover_url, type: album.media_type }) : 'not found');

  // 点开相册：解析图集全部分页图片（33 张）
  t0 = Date.now();
  const resKu = album ? await req('POST', '/api/video/external_media/resolve', { id: album.id }, token) : { status: 0, body: {} };
  const rk = resKu.body.data || {};
  console.log('  ku resolve ms=', Date.now() - t0, 'kind=', rk.kind, 'images=', (rk.images || []).length);
  check('ku album resolve -> 33 images across pages', resKu.status === 200 && rk.kind === 'images' && (rk.images || []).length === 33 &&
    rk.images.every(u => u.startsWith('https://pic.ku6665.cc/')), JSON.stringify((rk.images || []).slice(0, 2)));
  const imgsCached = album ? await req('POST', '/api/video/external_media/images', { id: album.id }, token) : { status: 0, body: {} };
  check('ku images cached second call', imgsCached.status === 200 && (imgsCached.body.data.images || []).length === 33);

  // ---- 2) 短视频站：分块文本自动接入 ----
  t0 = Date.now();
  const impShu = await req('POST', '/api/video/external_media/import', { urls: [{ url: SHU, zone: 'short' }] }, token);
  const shuData = impShu.body.data || {};
  console.log('  shu import ms=', Date.now() - t0, 'added=', shuData.added);
  check('shu short-video site import', impShu.status === 200 && shuData.added >= 700, 'added=' + shuData.added);

  const pgShort = await req('POST', '/api/video/external_media/list_paged', { offset: 0, limit: 5, zone: 'short' }, token);
  const sItems = (pgShort.body.data && pgShort.body.data.items) || [];
  check('shu items hls with play url', sItems.length > 0 && sItems.every(x => (x.media_type === 'hls' || x.media_type === 'video') && /play\d?\.sp9633\.top\//.test(x.url)),
    JSON.stringify(sItems.slice(0, 1).map(x => ({ title: x.title, type: x.media_type, url: x.url.slice(0, 90) + '...' }))));

  const feed = await req('POST', '/api/video/external_media/feed', { limit: 10, zone: 'short' }, token);
  const fItems = (feed.body.data && feed.body.data.items) || [];
  check('short zone vertical feed returns items', feed.status === 200 && fItems.length > 0 && fItems.every(x => x.zone === 'short'),
    'feed items=' + fItems.length);

  // 下载一个短视频（验证带 Basic Auth 的 URL 能落盘）
  const dlItem = sItems[0];
  if (dlItem) {
    const dl = await req('POST', '/api/video/external_media/download/one', { id: dlItem.id }, token);
    const dd = dl.body.data || {};
    check('download shu video with basic auth', dl.status === 200 && dd.ok === true && dd.path && dd.path.endsWith('.m3u8'),
      JSON.stringify({ path: dd.path, count: dd.count }));
  }

  console.log(`RESULT pass=${pass} fail=${fail}`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('ERR', e); process.exit(1); });
