const http = require('http');
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);
const PORT = Number(process.argv[2] || 6790);
function page(title, body) {
  return (
    '<!doctype html><html><head><meta charset="utf-8"><title>' + title + '</title>' +
    '<meta property="og:image" content="/img/cover.jpg"></head><body>' + body + '</body></html>'
  );
}
function listing(n, next, start) {
  const s = start || 1;
  let body = '<h1>图集列表</h1><div class="list">';
  for (let i = s; i < s + n; i++) {
    body += '<a href="/album/' + i + '" title="相册 ' + i + '"><img data-src="/img/thumb_' + i + '.jpg" alt="相册 ' + i + '"></a>';
  }
  body += '</div><a href="/">首页</a><a href="/login">登录</a>';
  if (next) body += '<a href="' + next + '">下一页</a>';
  return page('测试图站', body);
}
function album(id) {
  let body = '<h1>相册 ' + id + '</h1>';
  for (let i = 1; i <= 4; i++) {
    body += '<img src="/img/a' + id + '_' + i + '.jpg" width="800" height="600">';
  }
  body += '<img src="/static/logo.png"><a href="/">返回</a>';
  return page('相册 ' + id, body);
}
http
  .createServer((req, res) => {
    const u = req.url.split('?')[0];
    if (u === '/' || u === '/list') {
    const p = new URL(req.url, 'http://x').searchParams.get('page') || '1';
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(p === '1' ? listing(4, '/?page=2') : listing(2, '', 5));
    }
    const m = u.match(/^\/album\/(\d+)$/);
    if (m) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(album(m[1]));
    }
    // 视频列表页（带自动下一页）
    if (u === '/video-list') {
      const p = new URL(req.url, 'http://x').searchParams.get('page') || '1';
      const count = p === '1' ? 3 : 2;
      const start = p === '1' ? 1 : 4;
      let body = '<h1>视频列表</h1><div class="list">';
      for (let i = start; i < start + count; i++) {
        body +=
          '<a href="/video/' + i + '" title="视频 ' + i + '"><img data-src="/img/vthumb_' + i + '.jpg" alt="视频 ' + i + '"></a>';
      }
      body += '</div>';
      if (p === '1') body += '<a href="/video-list?page=2">下一页</a>';
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(page('测试视频站', body));
    }
    // 视频详情页：给出 m3u8 / mp4 播放地址
    const vm = u.match(/^\/video\/(\d+)$/);
    if (vm) {
      const id = vm[1];
      const body =
        '<h1>视频 ' + id + '</h1>' +
        '<meta property="og:video" content="/media/v' + id + '.m3u8">' +
        '<video poster="/img/vthumb_' + id + '.jpg" controls><source src="/media/v' + id + '.mp4" type="video/mp4"></video>' +
        '<script>var player={"contentUrl":"https:\\/\\/cdn.example.com\\/v' + id + '.mp4"};</script>' +
        '<img src="/img/vthumb_' + id + '.jpg" width="640" height="360">';
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(page('视频 ' + id, body));
    }
    if (u.startsWith('/media/')) {
      res.writeHead(200, { 'Content-Type': 'video/mp4' });
      return res.end(Buffer.from('FAKEVIDEO' + u));
    }
    if (u.startsWith('/img/') || u.startsWith('/static/')) {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      return res.end(PNG);
    }
    res.writeHead(404);
    res.end('nf');
  })
  .listen(PORT, '127.0.0.1', () => console.log('mock site on', PORT));
