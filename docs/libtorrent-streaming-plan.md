# NasCabOS 接入 libtorrent-rasterbar 实现种子下载 + 边下边播

## 决策结论

**引擎选型：libtorrent-rasterbar 2.x（C++）独立 sidecar exe，Windows 优先。**

否决的方案：
- 现有 transmission：默认 `dht_enabled:false`，只靠 tracker 找 peer，无 DHT 基本无速度；且无 piece 优先级 / HTTP Range 流，做不到边下边播。
- anacrolix/torrent（Go）：能边下边播，但要引入 Go 工具链并交叉编译 6 个平台二进制，与现有技术栈（Node/Electron）割裂。
- tinytorrent（TS）：官方明确「故意不支持 Streaming and sequential download」，无 piece 优先级 API，边下边播只能应用层硬凑，体验无保证。
- `@weejewel/libtorrent` 等 Node 原生 addon：需要针对 Electron 37 用 `@electron/rebuild` 重编 ABI，且流式细粒度 API（`set_piece_deadline`/`read_piece`）未暴露，风险高。

libtorrent-rasterbar 是 qBittorrent/Deluge 的引擎，边下边播是**引擎级原生能力**：
- `set_piece_deadline(piece, deadline, alert_when_available)`：把即将播放的 piece 标为时间紧迫，优先从最快的 peer 请求；数据到位时发 `read_piece_alert`。
- `set_sequential_download(true)` / `set_sequential_range()`：顺序下载。
- `read_piece()` + `piece_finished_alert`：读取已下载并校验的 piece，可只服务已就绪字节区间。
- 官方自带 streaming 文档（`libtorrent.org/streaming.html`）与 `downloader.cpp` 参考实现。
- DHT / PEX / uTP / WebSeed / magnet 全支持，速度是 qBittorrent 级别。

## 接入形态

采用与现有 transmission **完全同构**的 sidecar 模式，不碰 Electron 原生 ABI：

```
用户贴 磁力/.torrent/外链
   │
   ▼
Flutter 种子下载内置 App
   │  /api/libtorrent/*  (JSON)
   ▼
Electron Server  ──IPC/msgHandler──▶  libtorrent worker  ──spawn──▶  nas_torrent.exe
                                                                        │
                                                          ┌─────────────┴─────────────┐
                                                          ▼                           ▼
                                              HTTP 控制 API (:port)        HTTP Range 流 (:port/stream/...)
                                                          │                           │
                                                     BT 网络 peers              Flutter video_player
```

`nas_torrent.exe` 是独立进程，内嵌：
1. libtorrent `session`（DHT/PEX/uTP/WebSeed/UPnP 全开，支持 resume 状态）
2. HTTP 控制服务（加任务、列表、状态、暂停/恢复、删除）
3. HTTP Range 流服务（边下边播）

因为 exe 是独立进程，Electron 用什么 Node 版本、是否 ABI 匹配都无关。

## 本机工具链（已验证）

- OS：Windows，`C:\Program Files (x86)\Microsoft Visual Studio\18\BuildTools`（VS2026 BuildTools 18.11）
- MSVC：`VC\Tools\MSVC\14.51.36231\bin\Hostx64\x64\cl.exe`
- Windows SDK：10.0.26100.0
- CMake：`Common7\IDE\CommonExtensions\Microsoft\CMake\CMake\bin\cmake.exe`
- Ninja：`Common7\IDE\CommonExtensions\Microsoft\CMake\Ninja\ninja.exe`
- git 2.55 / curl 8.22
- Node v22 / npm 10 / Electron 37.9

GitHub 直连被墙，vcpkg 从 `https://gitcode.com/gh_mirrors/vc/vcpkg.git` 镜像克隆到 `third_party/vcpkg`。

## 边下边播关键技术点

普通「顺序下载」不足以支撑流畅播放，原因是：
1. 视频容器元数据位置不同：MKV 的 Cues（seek 索引）在文件尾，MP4 的 moov 可能在头部或尾部。只下头会导致拖动进度条卡死。
2. libtorrent 默认 rarest-first，播放头那块可能最后才到。
3. 请求流水线要提前填满：请求 piece 与收到 piece 之间有 RTT，若只请求当前块，播放器会等。

策略（sidecar 内实现）：
- 播放开始时，对目标文件的前若干 piece（如首 8~16MB）调 `set_piece_deadline(piece, now+deadline, alert_when_available)`，其中 deadline 按播放码率估算（如 30~60 秒缓冲）。
- 维护一个「优先窗口」（播放头 + 预读几十 MB）：进入窗口的 piece 设 deadline，离开的 reset。
- 文件尾部的 piece（MKV cues）也预取一部分，保证 seek 可用。
- HTTP Range 请求到达时：
  - 若区间已下载并校验：直接从稀疏文件的对应 offset 读取返回。
  - 若未就绪：设置对应 piece 的 deadline 并等待 `read_piece_alert` / 轮询 piece 状态，数据到位后再返回（带背压），不返回错误的零字节。
- 分批 deadline 而非全设，避免把请求流水线打乱导致整体速度下降（libtorrent 官方 streaming 文档的建议）。

## HTTP 接口设计（sidecar）

基础：`http://127.0.0.1:<port>`，port 由 Electron 动态分配并传入。

控制 API：
| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/add` | body: `{source, save_path, select_files?, paused?}`，source 为 magnet/.torrent base64/http(s) 链接；返回 `{infohash, name, files}` |
| GET | `/api/list` | 所有任务简要状态 |
| GET | `/api/status?hash=` | 单任务详情：progress/rates/peers/pieces/state/error |
| POST | `/api/pause` `/api/resume` | body: `{hash}` |
| POST | `/api/remove` | body: `{hash, delete_files}` |
| GET | `/api/stream/:hash/:index` | HTTP Range 流，支持 `Range: bytes=a-b`，边下边播 |

外链处理：http(s) 直链由 Electron 现有 `downloadUrlToFile` 下载成 .torrent 或直接作为媒体源；磁力链交给 libtorrent 的 `add_magnet_uri`。`magnet:?...&so=` 文件选择由 libtorrent 原生支持。

## 文件清单

### 新增：sidecar（C++）
- `electron_server/native/libtorrent_sidecar/CMakeLists.txt`
- `electron_server/native/libtorrent_sidecar/src/main.cpp`
- `electron_server/native/libtorrent_sidecar/src/session.cpp/.hpp`
- `electron_server/native/libtorrent_sidecar/src/http_server.cpp/.hpp`
- `electron_server/native/libtorrent_sidecar/src/stream.cpp/.hpp`
- `electron_server/native/libtorrent_sidecar/vcpkg.json`
- `electron_server/native/libtorrent_sidecar/build-win.bat`（一键编译，产物拷到 libs/libtorrent/win/x64/）
- 产物：`electron_server/libs/libtorrent/win/x64/nas_torrent.exe` + 依赖 DLL

### 修改：Electron Server
- `src/workers/libtorrent/`（仿 transmission worker：进程管理、IPC、portfinder、端口占用清理）
- `src/msgHandler/libtorrent.js`（start/stop/status 消息处理）
- `src/msgHandler/expressDispatcher.js`（注册 libtorrent handlers）
- `src/libsPath/libtorrentPath/index.js`（二进制路径解析，仿 transmissionPath）
- `src/api/modules/libtorrent/`（router/controller/service，代理 sidecar HTTP API 给 Flutter）
- `src/api/app.js`（挂载 router）
- `package.json`（build.extraFiles 加 `libs/libtorrent/${os}/${arch}/`）

### 新增/修改：Flutter
- `lib/modules/libtorrent/`（service/controller/view/models，内置 App）
- `lib/core/routes/app_routes.dart`（注册路由）
- `lib/core/languages/*.dart`（14 种语言键，至少 zh_cn/en_us）
- 播放器入口：复用现有 `video_player` 播放 `http://host:port/api/stream/{hash}/{index}` URL

## 落地顺序

1. ✅ 验证工具链（MSVC/SDK/CMake/Ninja/git 全部就绪）
2. 🔄 bootstrap vcpkg + 安装 libtorrent-rasterbar 2.x（进行中）
3. ⬜ 写 sidecar C++ 代码并本地编译出 exe
4. ⬜ 冒烟测试：磁力链下Big Buck Bunny，验证速度 + Range 流边下边播
5. ⬜ Electron worker / API / 打包接入
6. ⬜ Flutter 内置 App
7. ⬜ 端到端联调

## 合规说明

本功能仅提供 BitTorrent 协议的下载与播放技术能力，不内置任何资源搜索、索引或分发。用户自行提供磁力链/.torrent/直链，与现有 transmission 功能的定位一致。
