const http = require('http');
const fs = require('fs');
const path = require('path');

const BASE = process.argv[2] || 'http://127.0.0.1:6789';
const SITE = process.argv[3] || 'http://127.0.0.1:6790';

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
  const token =
    login.body && login.body.data && (login.body.data.accessToken || login.body.data.token);
  check('login', login.status === 200 && !!token);
  if (!token) process.exit(1);

  // 清理历史测试数据
  const old = await req('POST', '/api/video/external_media/list_paged', { offset: 0, limit: 50, zone: '' }, token);
  for (const it of (old.body.data && old.body.data.items) || []) {
    if (it.url.startsWith(SITE)) {
      await req('POST', '/api/video/external_media/remove', { id: it.id }, token);
    }
  }

  // 1) 导入站点列表页（2 页：4 + 2 = 6 个图集条目）
  const t0 = Date.now();
  const imp = await req('POST', '/api/video/external_media/import', { urls: [{ url: SITE + '/', zone: 'image' }] }, token);
  const impData = imp.body.data || {};
  check('import listing -> expanded', imp.status === 200 && impData.added === 6, JSON.stringify({ added: impData.added, ms: Date.now() - t0 }));

  // 2) 列表项仅含封面+标题（page，未解析详情图）
  const paged = await req('POST', '/api/video/external_media/list_paged', { offset: 0, limit: 20, zone: 'image' }, token);
  const items = (paged.body.data && paged.body.data.items) || [];
  const listingItems = items.filter(x => x.url.startsWith(SITE + '/album/'));
  const withCover = listingItems.filter(x => x.cover_url && x.title);
  check('listing items have cover+title', listingItems.length === 6 && withCover.length === 6,
    JSON.stringify(listingItems.slice(0, 2).map(x => ({ url: x.url, title: x.title, cover: x.cover_url, type: x.media_type, count: x.image_count }))));
  check('listing items lazy (no images yet)', listingItems.every(x => x.media_type === 'page' && x.image_count === 0));

  // 3) 点开条目 -> 解析详情页图片（4 张，排除 logo）
  const target = listingItems[0];
  const imgs = await req('POST', '/api/video/external_media/images', { id: target.id }, token);
  const imgsData = imgs.body.data || {};
  const detailImgs = imgsData.images || [];
  check('images endpoint parses detail page', imgs.status === 200 && detailImgs.length === 4 && detailImgs.every(u => /\/img\/a\d+_\d+\.jpg$/.test(u)),
    JSON.stringify(detailImgs));

  // 4) 下载该图集到 NAS 目录（4 张）
  const dl = await req('POST', '/api/video/external_media/download/one', { id: target.id }, token);
  const dlData = dl.body.data || {};
  const files = dlData.path && fs.existsSync(dlData.path) ? fs.readdirSync(dlData.path) : [];
  check('download page gallery pack', dl.status === 200 && dlData.ok === true && dlData.count === 4 && files.length === 4,
    JSON.stringify({ path: dlData.path, count: dlData.count, files }));

  // 5) 直链图片
  const imp2 = await req('POST', '/api/video/external_media/import', { urls: [{ url: SITE + '/img/direct.jpg' }] }, token);
  const d2 = imp2.body.data || {};
  const added = (d2.items || [])[0] || {};
  check('direct image import', imp2.status === 200 && d2.added === 1 && added.media_type === 'image' && added.zone === 'image',
    JSON.stringify({ added: d2.added, item: added }));
  const imgs2 = await req('POST', '/api/video/external_media/images', { id: added.id }, token);
  check('direct image images endpoint', imgs2.status === 200 && (imgs2.body.data.images || []).length === 1);

  // 6) 重新解析（refresh）
  const re = await req('POST', '/api/video/external_media/images', { id: target.id, refresh: true }, token);
  check('images refresh', re.status === 200 && (re.body.data.images || []).length === 4);

  // 7) 视频站点：列表页自动翻页（3+2=5 条），点开自动解析播放直链
  const vimp = await req('POST', '/api/video/external_media/import', { urls: [{ url: SITE + '/video-list', zone: 'video' }] }, token);
  const vd = vimp.body.data || {};
  check('video listing import auto next page', vimp.status === 200 && vd.added === 5, JSON.stringify({ added: vd.added }));
  const vp = await req('POST', '/api/video/external_media/list_paged', { offset: 0, limit: 20, zone: 'video' }, token);
  const vitems = ((vp.body.data && vp.body.data.items) || []).filter(x => x.url.startsWith(SITE + '/video/'));
  check('video listing items lazy', vitems.length === 5 && vitems.every(x => x.media_type === 'page' && x.cover_url && x.title),
    JSON.stringify(vitems.slice(0, 2).map(x => ({ url: x.url, title: x.title, t: x.media_type }))));

  const vtarget = vitems[0];
  const rv = await req('POST', '/api/video/external_media/resolve', { id: vtarget.id }, token);
  const rvd = rv.body.data || {};
  check('resolve video page -> play url', rv.status === 200 && rvd.kind === 'video' && /\/media\/v\d+\.m3u8$/.test(rvd.play_url || '') && rvd.media_type === 'hls',
    JSON.stringify({ kind: rvd.kind, play: rvd.play_url, type: rvd.media_type, title: rvd.title }));

  // 回写后再查列表
  const vp2 = await req('POST', '/api/video/external_media/list_paged', { offset: 0, limit: 20, zone: 'video' }, token);
  const updated = ((vp2.body.data && vp2.body.data.items) || []).find(x => x.id === vtarget.id);
  check('resolved video persisted', !!updated && updated.media_type === 'hls' && !!updated.play_url);

  // 视频下载到 NAS（使用 play_url 落盘）
  const vdl = await req('POST', '/api/video/external_media/download/one', { id: vtarget.id }, token);
  const vdld = vdl.body.data || {};
  check('download resolved video', vdl.status === 200 && vdld.ok === true && vdld.path && /\.m3u8$/.test(vdld.path),
    JSON.stringify({ path: vdld.path, count: vdld.count }));

  // 8) 视频详情页直接导入（非列表）
  const vimp2 = await req('POST', '/api/video/external_media/import', { urls: [{ url: SITE + '/video/9', zone: 'short' }] }, token);
  const vd2 = vimp2.body.data || {};
  const vitem = (vd2.items || [])[0] || {};
  check('direct video page import', vimp2.status === 200 && vd2.added === 1 && vitem.media_type === 'hls' && !!vitem.play_url,
    JSON.stringify({ added: vd2.added, type: vitem.media_type, play: vitem.play_url }));

  // 清理生成的媒体项（下载文件保留在测试目录，可手动清）
  const all = await req('POST', '/api/video/external_media/list_paged', { offset: 0, limit: 50, zone: '' }, token);
  for (const it of (all.body.data && all.body.data.items) || []) {
    if (it.url.startsWith(SITE)) {
      await req('POST', '/api/video/external_media/remove', { id: it.id }, token);
    }
  }
  console.log(`RESULT pass=${pass} fail=${fail}`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('ERR', e); process.exit(1); });
