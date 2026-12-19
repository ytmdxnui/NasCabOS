const assert = require('assert');
const im = require('./imageMime');

let pass = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { console.error('  ✗ ' + name + ': ' + e.message); process.exitCode = 1; }
}

console.log('=== isImageContentType 白名单 ===');
t('image/png 通过', () => assert.strictEqual(im.isImageContentType('image/png'), true));
t('image/jpeg 通过', () => assert.strictEqual(im.isImageContentType('image/jpeg'), true));
t('application/octet-stream 通过', () => assert.strictEqual(im.isImageContentType('application/octet-stream'), true));
t('binary/octet-stream 通过(本次根因)', () => assert.strictEqual(im.isImageContentType('binary/octet-stream'), true));
t('application/octetstream 通过', () => assert.strictEqual(im.isImageContentType('application/octetstream'), true));
t('application/x-download 通过', () => assert.strictEqual(im.isImageContentType('application/x-download'), true));
t('text/html 拒绝', () => assert.strictEqual(im.isImageContentType('text/html'), false));
t('application/json 拒绝', () => assert.strictEqual(im.isImageContentType('application/json'), false));
t('空类型交给魔数判定(通过)', () => assert.strictEqual(im.isImageContentType(''), true));

console.log('=== sniffImageMime 魔数探测 ===');
t('PNG 魔数', () => assert.strictEqual(im.sniffImageMime(Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a,0,0,0,0])), 'image/png'));
t('JPEG 魔数', () => assert.strictEqual(im.sniffImageMime(Buffer.from([0xff,0xd8,0xff,0xe0,0,0,0,0])), 'image/jpeg'));
t('GIF 魔数', () => assert.strictEqual(im.sniffImageMime(Buffer.from('GIF89a....')), 'image/gif'));
t('WEBP 魔数', () => {
  const b = Buffer.alloc(12);
  b.write('RIFF', 0); b.write('WEBP', 8);
  assert.strictEqual(im.sniffImageMime(b), 'image/webp');
});
t('BMP 魔数', () => assert.strictEqual(im.sniffImageMime(Buffer.from('BM......')), 'image/bmp'));
t('非图片返回 null', () => assert.strictEqual(im.sniffImageMime(Buffer.from('<html>...')), null));
t('太短返回 null', () => assert.strictEqual(im.sniffImageMime(Buffer.from([1,2,3])), null));

console.log('=== normalizeImageContentType 类型纠正 ===');
t('binary/octet-stream + PNG数据 → image/png', () => {
  const png = Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a,0,0,0,0]);
  assert.strictEqual(im.normalizeImageContentType(png, 'binary/octet-stream'), 'image/png');
});
t('binary/octet-stream + JPEG数据 → image/jpeg', () => {
  const jpg = Buffer.from([0xff,0xd8,0xff,0xe0,0,0,0,0]);
  assert.strictEqual(im.normalizeImageContentType(jpg, 'binary/octet-stream'), 'image/jpeg');
});
t('无法识别 + 二进制流 → 兜底 image/jpeg(内联显示)', () => {
  assert.strictEqual(im.normalizeImageContentType(Buffer.from('randombytes...'), 'binary/octet-stream'), 'image/jpeg');
});
t('image/webp 原类型保留', () => {
  assert.strictEqual(im.normalizeImageContentType(Buffer.from('randombytes...'), 'image/webp'), 'image/webp');
});

console.log('=== 加密图床解密（91porna 等 dx 系站点封面） ===');
const crypto = require('crypto');
function encryptForTest(plain) {
  const key = Buffer.from('f5d965df75336270', 'utf8');
  const iv = Buffer.from('97b60394abc2fbe1', 'utf8');
  const c = crypto.createCipheriv('aes-128-cbc', key, iv);
  return Buffer.concat([c.update(plain), c.final()]);
}
t('加密 JPEG → 解密还原为明文 JPEG', () => {
  const jpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 7)]);
  const enc = encryptForTest(jpg);
  assert.strictEqual(im.sniffImageMime(enc), null); // 密文识别不出图片
  assert.strictEqual(im.decryptEncryptedImage(enc).toString('hex'), jpg.toString('hex'));
});
t('normalizeImageBuffer 解密加密图并纠正 MIME', () => {
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 1)]);
  const enc = encryptForTest(png);
  const out = im.normalizeImageBuffer(enc);
  assert.strictEqual(im.normalizeImageContentType(out, 'binary/octet-stream'), 'image/png');
});
t('明文图片原样返回（不解密）', () => {
  const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
  assert.strictEqual(im.normalizeImageBuffer(jpg), jpg);
});
t('非图片且解密失败 → 返回原 buffer（不崩溃）', () => {
  const junk = Buffer.alloc(48, 0x41);
  assert.strictEqual(im.decryptEncryptedImage(junk), null);
  assert.strictEqual(im.normalizeImageBuffer(junk), junk);
});
t('长度非 16 倍数 / 过短直接跳过', () => {
  assert.strictEqual(im.decryptEncryptedImage(Buffer.alloc(33, 1)), null);
  assert.strictEqual(im.decryptEncryptedImage(Buffer.alloc(8, 1)), null);
  assert.strictEqual(im.decryptEncryptedImage(null), null);
});

console.log('\n通过 ' + pass + ' 项');
