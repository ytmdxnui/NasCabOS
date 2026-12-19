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

var daemonName = platform === 'win' ? 'amuled.exe' : 'amuled';
var apiName = platform === 'win' ? 'amuleapi.exe' : 'amuleapi';

// aMule 是「一整个 bin 目录」而不是单文件：amuled/amuleapi 依赖同目录的
// wx/boost/crypto 等 DLL，所以按目录解析，不能只取 exe 路径。
var amuleRoot = path.join(config.getRootPath(), 'libs', 'amule', platform, arch);
var daemonPath = path.join(amuleRoot, daemonName);
var apiPath = path.join(amuleRoot, apiName);

// 允许用户在设置里指定一个自定义 bin 目录（指向包含 amuled.exe 的目录）。
function resolveAmuleBin(overrideDir) {
  var custom = typeof overrideDir === 'string' ? overrideDir.trim() : '';
  if (custom) {
    var dir = path.resolve(custom);
    var p = path.join(dir, daemonName);
    if (fs.existsSync(p)) {
      return { dir: dir, daemonPath: p, apiPath: path.join(dir, apiName), exists: true, source: 'custom' };
    }
  }
  return {
    dir: amuleRoot,
    daemonPath: daemonPath,
    apiPath: apiPath,
    exists: fs.existsSync(daemonPath),
    source: 'bundled',
  };
}

try {
  if (platform !== 'win') {
    for (var f of [daemonPath, apiPath]) {
      if (fs.existsSync(f)) fs.chmodSync(f, 0o755);
    }
  }
} catch (err) {}

module.exports = {
  dir: amuleRoot,
  daemonPath: daemonPath,
  apiPath: apiPath,
  exists: fs.existsSync(daemonPath),
  platform: platform,
  arch: arch,
  resolveAmuleBin: resolveAmuleBin,
};
