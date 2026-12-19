/**
 * 图片 MIME 工具：图床经常把图片标成非标准 Content-Type
 * （如 binary/octet-stream、application/x-download、application/octetstream 等），
 * 单靠字符串白名单会把真实图片误判为「非图片」而丢弃。这里用图片魔数（magic bytes）
 * 探测真实类型，并统一纠正返回给浏览器的 Content-Type，避免浏览器把图片当文件下载。
 *
 * 零外部依赖，可独立单测。
 */

const crypto = require('crypto');

/** 是否是可接受为图片候选的 Content-Type（放宽版：各种 octet-stream 别名都算） */
function isImageContentType(ct) {
  const c = String(ct || '').toLowerCase().trim();
  if (!c) return true; // 无 Content-Type 时交给魔数判定
  if (c.startsWith('image/')) return true;
  // 各类二进制流别名：binary/octet-stream、application/octet-stream、
  // application/x-octet-stream、application/octetstream、application/binary、application/download 等
  if (/octet[-]?stream/.test(c)) return true;
  if (/application\/(x-)?(binary|download|force-download)/.test(c)) return true;
  return false;
}

/**
 * 用前若干字节探测图片真实 MIME。
 * @param {Buffer} buf
 * @returns {string|null} 如 image/png / image/jpeg / image/webp ...；非图片返回 null
 */
function sniffImageMime(buf) {
  if (!buf || buf.length < 8) return null;
  const b = buf;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 &&
      b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) return 'image/png';
  // JPEG: FF D8 FF
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  // GIF: GIF87a / GIF89a
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return 'image/gif';
  // WEBP: RIFF....WEBP
  if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 &&
      b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'image/webp';
  // BMP: BM
  if (b[0] === 0x42 && b[1] === 0x4d) return 'image/bmp';
  // AVIF / HEIC: ....ftyp + brand
  if (b.length >= 12 && b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70) {
    const brand = String.fromCharCode(b[8], b[9], b[10], b[11]);
    if (/^(avif|avis)$/i.test(brand)) return 'image/avif';
    if (/^(heic|heix|hevc|hevx|mif1|msf1)$/i.test(brand)) return 'image/heic';
  }
  // SVG (文本型，去掉 BOM/空白后判断)
  if (b.length >= 5) {
    const head = b.subarray(0, Math.min(b.length, 256)).toString('utf8').replace(/^\uFEFF/, '').trimStart();
    if (head.startsWith('<svg') || head.startsWith('<?xml')) return 'image/svg+xml';
  }
  return null;
}

/**
 * 部分站点（91porna 等 dx 系站点）的图床/封面地址返回的不是明文图片，而是 AES-128-CBC
 * 加密后的二进制（Content-Type 常为 binary/octet-stream）。站点前端 lazyload.js 用固定
 * key/iv 解密后转成 blob 再显示，所以直接加载/代理下来会是乱码裂图——表现上就像「没解析出封面」。
 * 这里在服务端用同一组 key/iv 尝试解密；只有解密结果确实是合法图片才采用。
 */
const ENCRYPTED_IMAGE_KEYS = [
  { key: Buffer.from('f5d965df75336270', 'utf8'), iv: Buffer.from('97b60394abc2fbe1', 'utf8') },
];

/** 尝试解密被加密的图片二进制；解密失败/结果不是图片返回 null */
function decryptEncryptedImage(buf) {
  if (!buf || buf.length < 32 || buf.length % 16 !== 0) return null;
  for (const { key, iv } of ENCRYPTED_IMAGE_KEYS) {
    try {
      const decipher = crypto.createDecipheriv('aes-128-cbc', key, iv);
      const out = Buffer.concat([decipher.update(buf), decipher.final()]);
      if (out.length > 8 && sniffImageMime(out)) return out;
    } catch (_) {}
  }
  return null;
}

/**
 * 规范化图片二进制：明文图片原样返回；非图片则尝试按站点密钥解密（解决加密封面裂图）。
 * 仍无法识别时返回原 buffer，保持原有兜底行为。
 */
function normalizeImageBuffer(buf) {
  if (!buf) return buf;
  if (sniffImageMime(buf)) return buf;
  return decryptEncryptedImage(buf) || buf;
}

/**
 * 计算最终返回给浏览器的 Content-Type：
 * 优先用魔数识别的真实类型；识别不出时，若原类型是非 image/* 的二进制流，
 * 兜底为 image/jpeg（让浏览器内联显示而不是当文件下载）。
 */
function normalizeImageContentType(buffer, contentType) {
  const sniffed = sniffImageMime(buffer);
  if (sniffed) return sniffed;
  const c = String(contentType || '').toLowerCase().trim();
  if (c.startsWith('image/')) return c;
  return 'image/jpeg';
}

module.exports = {
  isImageContentType,
  sniffImageMime,
  normalizeImageContentType,
  decryptEncryptedImage,
  normalizeImageBuffer,
};
