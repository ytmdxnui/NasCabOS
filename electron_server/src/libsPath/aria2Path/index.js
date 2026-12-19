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
var binaryName = platform === 'win' ? 'aria2c.exe' : 'aria2c';
var aria2Path = path.join(config.getRootPath(), 'libs', 'aria2', platform, arch, binaryName);
try {
  if (os.platform() !== 'win' && fs.existsSync(aria2Path)) {
    fs.chmodSync(aria2Path, 0o755);
  }
} catch (err) {}

/**
 * 解析实际使用的 aria2c 路径。settings 里的 aria2_path 非空时优先用它（允许用户自备二进制）。
 * @param {string} [overridePath]
 * @returns {{path:string, binaryDir:string, exists:boolean, source:'custom'|'bundled'}}
 */
function resolveAria2Binary(overridePath) {
  var custom = typeof overridePath === 'string' ? overridePath.trim() : '';
  if (custom) {
    var customResolved = path.resolve(custom);
    if (fs.existsSync(customResolved)) {
      return {
        path: customResolved,
        binaryDir: path.dirname(customResolved),
        exists: true,
        source: 'custom',
      };
    }
  }
  return {
    path: aria2Path,
    binaryDir: path.dirname(aria2Path),
    exists: fs.existsSync(aria2Path),
    source: 'bundled',
  };
}

module.exports = {
  path: aria2Path,
  binaryDir: path.dirname(aria2Path),
  exists: fs.existsSync(aria2Path),
  platform: platform,
  arch: arch,
  resolveAria2Binary: resolveAria2Binary,
};
