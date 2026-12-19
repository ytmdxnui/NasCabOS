'use strict';

/**
 * 回归：图片资源抓取遇到 binary/octet-stream 时，必须走服务端 net.fetch 并返回图片，
 * 不能再把图片地址交给隐藏浏览器窗口渲染（Chromium 会弹「另存为」把图片下到客户端）。
 */
const assert = require('assert');
const { createRenderCore } = require('./externalPageRenderCore');

const JPEG = Buffer.from(
  '/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwcJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAQAAAAAAAAAAAAAAAAAAAAn/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFAEBAAAAAAAAAAAAAAAAAAAAAP/aAAwDAQACEQMRAD8AmAA//9k=',
  'base64',
);

function makeElectron(contentType, status = 200, body = JPEG) {
  let browserWindowCount = 0;
  const loaded = [];
  const res = {
    status,
    headers: { get: (k) => (String(k).toLowerCase() === 'content-type' ? contentType : '') },
    arrayBuffer: async () => Uint8Array.from(body),
  };
  const electron = {
    net: { fetch: async () => res },
    session: { defaultSession: { setProxy: async () => {} } },
    BrowserWindow: class {
      constructor() {
        browserWindowCount += 1;
        this.webContents = {
          setAudioMuted() {},
          setWindowOpenHandler() {},
          on() {},
          stop() {},
          loadURL(url) { loaded.push(String(url)); return Promise.resolve(); },
          executeJavaScript() { return Promise.resolve(''); },
        };
      }
      isDestroyed() { return false; }
      destroy() {}
    },
  };
  return { electron, count: () => browserWindowCount, loaded };
}

(async () => {
  // binary/octet-stream 真 JPEG：直接返回图片，绝不渲染图片地址
  {
    const { electron, count } = makeElectron('binary/octet-stream');
    const core = createRenderCore(electron);
    const out = await core.fetchResource('https://pic.example.test/a.jpg?auth_key=123', {
      proxy: '',
      referer: 'https://site.example.test/page/1',
      timeoutMs: 3000,
    });
    assert.strictEqual(out.ok, true, 'octet-stream 图片应被识别为图片');
    assert.strictEqual(out.contentType, 'image/jpeg', 'Content-Type 应按魔数纠正');
    assert.strictEqual(count(), 0, '不能创建浏览器窗口渲染图片地址');
    core.close();
  }

  // application/octet-stream 同样按图片处理
  {
    const { electron, count } = makeElectron('application/octet-stream');
    const core = createRenderCore(electron);
    const out = await core.fetchResource('https://pic.example.test/b.webp', {
      proxy: '', referer: 'https://site.example.test/', timeoutMs: 3000,
    });
    assert.strictEqual(out.ok, true);
    assert.strictEqual(count(), 0);
    core.close();
  }

  // 非图片响应仍失败：若需要渲染兜底，也只能渲染来源页而非图片地址
  {
    const { electron, loaded } = makeElectron('text/html', 200, Buffer.from('<html>not an image</html>'));
    const core = createRenderCore(electron);
    const out = await core.fetchResource('https://pic.example.test/c.jpg', {
      proxy: '', referer: 'https://site.example.test/page/2', timeoutMs: 1000,
    });
    assert.strictEqual(out.ok, false, 'HTML 不是图片');
    assert.ok(loaded.length > 0, '校验兜底应渲染来源页');
    assert.ok(
      loaded.every((u) => u === 'https://site.example.test/page/2' || u === 'https://pic.example.test/'),
      `渲染目标不能是图片地址（实际 ${loaded.join(', ')}）`,
    );
    core.close();
  }

  console.log('test_image_fetch_no_browser_download: 3 passed');
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
