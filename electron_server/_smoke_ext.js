// 测试端（6789）外链功能冒烟脚本：
// 登录 admin -> getApps 校验 external_media -> 源管理 -> 分页/分区/按源过滤 -> 喜爱 -> 下载根目录
// 用法：ELECTRON_RUN_AS_NODE=1 ./node_modules/electron/dist/electron.exe _smoke_ext.js [baseUrl]
const http = require('http');

const base = process.argv[2] || 'http://127.0.0.1:6789';
const u = new URL(base);

function req(method, path, body, token) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = 'Bearer ' + token;
    if (data) headers['Content-Length'] = Buffer.byteLength(data);
    const r = http.request(
      { host: u.hostname, port: u.port, path, method, headers },
      (x) => {
        let b = '';
        x.on('data', (c) => (b += c));
        x.on('end', () => {
          let j = null;
          try {
            j = JSON.parse(b);
          } catch (_) {}
          resolve({ status: x.statusCode, body: j == null ? b : j });
        });
      }
    );
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}

const results = [];
function check(name, ok, extra) {
  results.push({ name, ok });
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (extra ? ' | ' + extra : ''));
}

(async () => {
  // 1) 登录
  const login = await req('POST', '/api/auth/login', { username: 'admin', password: 'admin' });
  const d = login.body && login.body.data ? login.body.data : login.body;
  const token = d && (d.accessToken || d.token || (d.tokens && d.tokens.accessToken));
  check('POST /api/auth/login admin', login.status === 200 && !!token, 'status=' + login.status);
  if (!token) {
    console.log('NO TOKEN, abort');
    process.exit(1);
  }

  // 2) 内置 app 列表包含 external_media
  const apps = await req('GET', '/api/apps/getApps', null, token);
  const all = (apps.body && apps.body.data && apps.body.data.all_app) || [];
  check('getApps 包含 external_media', apps.status === 200 && all.includes('external_media'), 'apps=' + all.join(','));

  // 3) 未带 token 401
  const noAuth = await req('POST', '/api/video/external_media/list_paged', { offset: 0, limit: 10 });
  check('未鉴权 401', noAuth.status === 401, 'status=' + noAuth.status);

  // 4) 源列表（顺带触发懒建表）
  const list0 = await req('POST', '/api/video/external_media/source/list', {}, token);
  check('source/list', list0.status === 200, JSON.stringify(list0.body).slice(0, 160));

  // 5) 新建源（video 区）+ 同步入库
  const tag = 'smoke_' + Date.now();
  const saved = await req(
    'POST',
    '/api/video/external_media/source/save',
    {
      id: 0,
      zone: 'video',
      name: tag,
      urls: [
        'https://example.com/demo1.mp4',
        'https://example.com/demo2.mp4',
        'https://example.com/demo3.mp4',
      ],
      enabled: true,
    },
    token
  );
  const sdata = (saved.body && saved.body.data) || {};
  const sourceId = Number((sdata.source && sdata.source.id) || 0);
  check('source/save', saved.status === 200 && !!sourceId, 'sourceId=' + sourceId + ' added=' + (sdata.added != null ? sdata.added : '?'));

  // 6) 分页（zone=video, sourceId 过滤）
  const paged = await req(
    'POST',
    '/api/video/external_media/list_paged',
    { offset: 0, limit: 20, zone: 'video', source_id: sourceId },
    token
  );
  const pd = (paged.body && paged.body.data) || {};
  check('list_paged 按源过滤', paged.status === 200 && Array.isArray(pd.items) && pd.items.length >= 3, 'items=' + (pd.items ? pd.items.length : 0) + ' has_more=' + pd.has_more + ' total=' + pd.total);

  // 7) 喜爱标记 + 喜爱列表
  const firstId = pd.items && pd.items[0] && pd.items[0].id;
  const mark = await req('POST', '/api/video/external_media/mark', { id: firstId, field: 'is_favorite', value: true }, token);
  check('mark is_favorite', mark.status === 200, 'id=' + firstId);
  const favs = await req('POST', '/api/video/external_media/favorites', { offset: 0, limit: 20 }, token);
  const fd = (favs.body && favs.body.data) || {};
  check('favorites 含刚标记项', favs.status === 200 && Array.isArray(fd.items) && fd.items.some((x) => x.id === firstId), 'items=' + (fd.items ? fd.items.length : 0));

  // 8) 下载根目录读取
  const root = await req('POST', '/api/video/external_media/download/root/get', {}, token);
  check('download/root/get', root.status === 200, JSON.stringify(root.body).slice(0, 160));

  // 9) 清理：删除冒烟生成的媒体项与源，避免污染后续功能测试
  for (const it of pd.items || []) {
    await req('POST', '/api/video/external_media/remove', { id: it.id }, token);
  }
  const del = await req('POST', '/api/video/external_media/source/remove', { id: sourceId }, token);
  check('source/remove', del.status === 200 && !!(del.body && del.body.data && del.body.data.success), JSON.stringify(del.body).slice(0, 120));

  const failed = results.filter((r) => !r.ok).length;
  console.log('\n==== ' + (results.length - failed) + '/' + results.length + ' passed ====');
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error('SMOKE ERROR', e);
  process.exit(2);
});
