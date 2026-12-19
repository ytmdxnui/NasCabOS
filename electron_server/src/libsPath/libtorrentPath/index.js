var os = require('os');
var path = require('path');
const config = require('../../config/config');
var fs = require('fs');

var platform = os.platform();
if (platform == 'darwin') platform = 'mac';
else if (platform == 'win32') platform = 'win';

if (platform !== 'linux' && platform !== 'mac' && platform !== 'win' && platform !== 'browser') {
  console.error('Unsupported platform.', platform);
  process.exit(1);
}

var arch = os.arch();
var binaryName = platform === 'win' ? 'nas_torrent.exe' : 'nas_torrent';
var libtorrentPath = path.join(config.getRootPath(), 'libs', 'libtorrent', platform, arch, binaryName);
try {
  if (os.platform() === 'linux' && fs.existsSync(libtorrentPath)) {
    fs.chmodSync(libtorrentPath, 0o755);
  }
} catch (err) {}

module.exports = { path: libtorrentPath, binaryDir: path.dirname(libtorrentPath), exists: fs.existsSync(libtorrentPath) };
