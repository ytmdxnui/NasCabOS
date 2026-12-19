'use strict';

// 链接类型识别 + 自动路由。
//
// 目的：用户往「添加任务」里粘贴一堆链接时，不必自己区分协议。
//   - magnet:?xt=urn:btih:...            → BT（libtorrent）
//   - http(s)://.../xxx.torrent          → BT（libtorrent 自己去抓种子文件）
//   - http(s):// / ftp:// 普通文件直链    → 直链（aria2 服务端离线下载）
//   - data:...;base64（.torrent 字节）    → BT
//   - ed2k://|file|...|/                   → eD2K（aMule 引擎）
//
// 返回 { kind, url }：
//   kind = 'magnet' | 'torrent-url' | 'direct' | 'base64' | 'ed2k' | 'unknown'

const TORRENT_EXT_RE = /\.torrent(?:[?#].*)?$/i;
const MAGNET_RE = /^magnet:\?/i;
const HTTP_RE = /^https?:\/\//i;
const FTP_RE = /^ftp:\/\//i;
const SFTP_RE = /^sftp:\/\//i;
const ED2K_RE = /^ed2k:\/\//i;

// 迅雷专用链 thunder://<base64>，解码后形如 "AA<真实http/ftp地址>ZZ"。
function decodeThunder(s) {
  try {
    const b64 = s.replace(/^thunder:\/\//i, '');
    const decoded = Buffer.from(b64, 'base64').toString('utf8');
    const m = /^AA([\s\S]*)ZZ$/.exec(decoded);
    if (m && m[1]) return m[1].trim();
  } catch (_) {}
  return '';
}

function classifySource(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) return { kind: 'unknown', url: '' };

  // base64 的 .torrent（很长且不含 scheme）
  if (/^[A-Za-z0-9+/=\r\n]{200,}$/.test(s) && !s.includes('://')) {
    return { kind: 'base64', url: s.replace(/\s+/g, '') };
  }

  if (MAGNET_RE.test(s)) {
    return { kind: 'magnet', url: s };
  }

  if (ED2K_RE.test(s)) {
    return { kind: 'ed2k', url: s };
  }

  if (HTTP_RE.test(s) || FTP_RE.test(s) || SFTP_RE.test(s)) {
    if (TORRENT_EXT_RE.test(s)) return { kind: 'torrent-url', url: s };
    // 其它 http(s)/ftp 视为普通文件直链。
    return { kind: 'direct', url: s };
  }

  // 迅雷专用链：解码成真实直链后交给 aria2。
  if (/^thunder:\/\//i.test(s)) {
    const real = decodeThunder(s);
    if (real && (HTTP_RE.test(real) || FTP_RE.test(real))) {
      return { kind: 'direct', url: real, original: s };
    }
    return { kind: 'unknown', url: s };
  }

  return { kind: 'unknown', url: s };
}

// 是否应交给 libtorrent（BT 引擎）。
function isBitTorrent(kind) {
  return kind === 'magnet' || kind === 'torrent-url' || kind === 'base64';
}

// 是否应交给 aria2 直链下载。
function isDirectDownload(kind) {
  return kind === 'direct';
}

// 是否应交给 aMule（eD2K 引擎）。
function isEd2k(kind) {
  return kind === 'ed2k';
}

module.exports = { classifySource, isBitTorrent, isDirectDownload, isEd2k, decodeThunder };
