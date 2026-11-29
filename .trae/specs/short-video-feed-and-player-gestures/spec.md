# 短视频式随机刷 + 喜爱/不喜爱 + 安卓播放器手势重构 Spec

## Why
影音模块当前是「列表 → 点开播放」的传统形态，缺少短视频式的连续消费能力；播放端控制条把中央暂停、上一个/下一个按钮摆在画面上，既挤占画面又与「全屏手势」的操作直觉冲突。本次把消费形态改为「随机刷」（上滑下一部、下滑上一部、末尾自动续拉），把喜爱/不喜爱提升为可快速标记的动作，并对安卓播放器的手势层做一次整体重构：中央按钮全部下线，交互统一收敛到手势 + 右下角半透明图标组。

## Goals
1. 服务端新增 `video_dislike` / `video_play_stat` 两张表与级联触发器，提供随机刷取流、播放次数上报、不喜爱增删与管理端统计/批量删除接口。
2. Flutter 移动端播放器重构手势层：单点暂停/播放、双击喜爱、长按 2x、上下滑切片、横滑调进度、双指缩放、图标组旋转屏幕。
3. 影音首页提供「随机刷」入口，播放器到达列表末尾时自动向服务端续拉，连续滑动 20+ 条不重复。
4. 影音设置页新增 admin 专属「不喜爱管理」Tab，支持按最少不喜爱人数过滤、分页、多选批量删除（含回收站/刮削文件选项）。
5. 服务端 13 语种、客户端 13 语种 i18n 补齐。

## What Changes

### 服务端（electron_server）
- **ADDED** `src/db/table/tableVideoDislike.js`：`video_dislike`（id / uid / index_id / create_time），唯一索引 `(uid, index_id)`，并在 `uid`、`index_id`、`(uid, create_time)` 上建索引（`(uid, create_time)` 对应不喜爱列表的默认按时间倒序）。
- **ADDED** `src/db/table/tableVideoPlayStat.js`：`video_play_stat`（id / uid / index_id / play_count / last_play_at / create_time），唯一索引 `(uid, index_id)`。
- **MODIFIED** `src/db/dbUtil.js`：注册 `tableVideoDislike`、`tableVideoPlayStat`（位于 `tableVideoFavorite`、`tableVideoCollection` 之后，`tableVideoIndex` 之前，确保建表顺序满足外键/触发器依赖）。
- **MODIFIED** `src/db/table/tableVideoIndex.js`：`createTriggers` 增加 `trg_video_index_delete_video_dislike` 与 `trg_video_index_delete_video_play_stat`（`AFTER DELETE ON video_index`），索引行删除时级联清理。
- **ADDED** `src/api/modules/video/common/videoIndexQueryUtil.js`：抽出 `applyVideoIndexPathPrefixFilter` 与 `normalizeListRow`，供列表、随机刷、不喜爱统计复用，避免三处路径过滤逻辑漂移。
- **ADDED** `src/api/modules/video/feed/{videoFeedService.js, videoFeedController.js}`：`getFeed` 按 `play_count ASC, random()` 排序、排除 `exclude_ids` 与本人已不喜爱项；`reportPlayed` 采用「先 update，未命中再 insert，冲突则重试 update」的幂等累加。
- **ADDED** `src/api/modules/video/dislike/{videoDislikeService.js, videoDislikeController.js}`：不喜爱增删（与喜爱互斥）、管理端聚合统计（`countDistinct(uid)`、`min_count` 过滤、播放次数汇总、路径前缀过滤）、批量删除（存在性/受保护/权限校验 → 删文件 → 删索引行触发级联）。
- **MODIFIED** `src/api/modules/video/videoRouter.js`：新增 `/feed`、`/feed/played`、`/dislike/add`、`/dislike/remove`、`/dislike/stats`（requireAdmin）、`/dislike/batch_delete`（requireAdmin）6 条路由。
- **MODIFIED** `src/api/modules/video/list/videoListService.js`：新增 `listType === 'dislike'` 分支；`includeSeason` 纳入不喜爱；各分支统一输出 `is_disliked`。
- **MODIFIED** `src/api/modules/video/favorite/videoFavoriteService.js`：`addFavorite` 时删除同用户同索引的 `video_dislike` 行（互斥）；新增 `getDislikedIndexIdSet`。
- **MODIFIED** `src/api/modules/video/detail/detailService.js`：`getTvPlayInfo` 在 is_file / bdmv-video_ts / 剧集列表三处回填 `indexId`，保证播放端能定位索引行。
- **MODIFIED** `electron_server/language/*.json`（13 个）：新增 `video.FEED_*`、`video.PLAYED_REPORT_FAILED`、`video.DISLIKE_*`，以及 `common.PARAM_ERROR`（新增参数校验分支依赖）。

### Flutter 移动端（flutter_client）
- **ADDED** `lib/modules/video_player/views/app_components/app_video_gesture_layer.dart`：单一 `GestureDetector` 用 `onScale*` 做方向锁定 + 双指缩放，配合 `onTap` / `onDoubleTap` / `onLongPress*`；方向锁定失败（未初始化）时回弹并提示，时长未知时退化为固定速率映射并显式提示，不静默。
- **ADDED** `app_video_side_actions.dart`：右下角半透明图标组（喜爱/不喜爱/旋转屏幕），44×44 触控区，未激活 0.45 / 激活 0.95 透明度，锁屏或无 indexId 时隐藏。
- **ADDED** `app_video_scrub_overlay.dart`：横向拖动时中央时间/进度预览浮层（等宽数字，跟随控制器状态，不再依赖页面 State）。
- **MODIFIED** `app_video_center_controls.dart`：删除中央播放按钮，仅保留锁屏按钮。
- **MODIFIED** `app_video_player_bottom_bar.dart`：删除暂停 / skip_previous / skip_next / 横竖屏切换按钮，保留进度条、时间、倍速、清晰度、字幕/音轨（横屏）、更多菜单。
- **MODIFIED** `views/app_video_player_page.dart`：Stack 顺序调整为「画面 → 字幕 → 手势层 → 控制条 → 拖动浮层 → 右下角图标组」；`PlaybackVideoSurface(onSurfaceTap: null)` 避免与手势层双触发；`Transform` 缩放只作用于画面；单点播放/暂停指示改为 `playStateIndicator` + `playStateIndicatorVisible` 两段式以支持淡出。
- **MODIFIED** `controllers/video_player_controller.dart` 及各 `parts/*.dart`：
  - `parts/scrub.dart`：`effectiveDuration`、`beginScrub()` 返回 bool、`updateScrub` 固定速率降级、`endScrub`、`handleVerticalSwipe`、`playNextWithFeedAppend`、`playPrevWithBoundaryTip`、`setVideoZoom`（1~4x，偏移按视口收敛）、`resetVideoZoom`。
  - `parts/feed.dart`：`currentIndexId`、`_resetPlayReportState`、`_maybeReportPlayed`（≥3s 且每会话每条最多一次）、`_appendMoreFromFeed`。
  - `parts/listener.dart`：失败链改为「FVP 优先 → 转码兜底」（`_autoSwitchedToFvp` → `_autoSwitchedToTranscode`），并在位置更新后触发 `_maybeReportPlayed()`。
  - `parts/controls.dart`：`seekTo` 使用 `effectiveDuration`（时长未知时不再被钳到 0）；转码期 seek 去抖 120ms 并在 900ms ±2s 漂移后补一次。
  - `parts/mark.dart`：`toggleFavoriteCurrent` / `toggleDislikeCurrent` 乐观更新 + 失败回滚 + 写回列表项；`togglePlayWithIndicator` 600ms 淡出。
- **ADDED** `lib/modules/video/feed/{service,controller,view}`：随机刷 API（`VideoFeedPage` 含 `items/hasMore/resetExcludes/failed`）、控制器（`_excludeIds` 会话去重、`loadFirstPage/loadMore`）、首页入口卡片。
- **MODIFIED** `lib/modules/video/home/view/app_video_home_page.dart`：插入 `VideoFeedEntryCard`。
- **MODIFIED** `lib/core/routes/app_routes.dart`：`toVideoPlayer` 增加 `loadMore` 回调并透传到 `AppVideoPlayerPage`。
- **ADDED** `lib/modules/video/dislike/{service/video_dislike_api_service.dart, service/video_dislike_admin_api_service.dart, controller/video_dislike_manage_controller.dart, view/video_dislike_manage_view.dart}`：不喜爱增删服务、管理端统计/批量删除服务与页面。
- **MODIFIED** `lib/modules/video/video_main/view/app_video_settings_view.dart`：admin 显示第 3 个 Tab「不喜爱管理」（非 admin 保持 2 Tab，TabBar `isScrollable`）。
- **MODIFIED** `lib/modules/video_player/controllers/platform/video_platform_io.dart`：`androidMedia3LegacyContainerExtensions` 纳入 `avi/wmv/asf/mpg/mpeg/rm/rmvb/flv/f4v`，这些容器走 FVP 解码。
- **MODIFIED** `lib/core/languages/*.dart`（13 个）：补齐 `video_feed_*`、`player_like/dislike/undislike/mark_failed/seek_unsupported`、`video_dislike_*` 等键，并修正键插入时产生的行尾异常。

## Impact
- Affected specs: `.trae/specs/fix-video-home-blank-and-movie-crash`（HarmonyOS 侧，本次不涉及）。
- Affected code: 见上「What Changes」。不涉及 `tv_android`、`tv_apple`、`harmony_client`、PC 播放器、Electron 控制面板（`src/ui`）。
- 数据兼容：两张新表由既有的建表流程幂等创建，无需迁移脚本；触发器用 `sqlite_master` 判存在后创建，重复启动安全。
- 无 BREAKING API 变更（仅新增路由与响应字段）。

## ADDED Requirements

### Requirement: 随机刷去重与续拉
`getFeed` SHALL 在给定 `exclude_ids` 下返回不重复的视频；当排除集合覆盖了全部可推送项（`excludeIds.length >= total`）时，SHALL 重置排除集合并返回 `reset_excludes = true`。客户端 SHALL 在收到 `reset_excludes` 时清空本地会话排除集合。

#### Scenario: 连续上滑 20 条以上
- **WHEN** 用户从首页入口进入随机刷并连续上滑超过一页（20 条）
- **THEN** 播放器在列表末尾自动向服务端追加下一批，已播放过的视频在同一会话内不重复出现，直到候选集耗尽后重新开始

#### Scenario: 候选集耗尽
- **WHEN** 服务端返回 `reset_excludes = true`
- **THEN** 客户端清空 `_excludeIds` 并继续追加，不出现空白

### Requirement: 播放次数上报
客户端 SHALL 在单条视频连续播放达到 3 秒后上报一次播放次数，且同一会话内同一条目最多上报一次；上报失败 SHALL 静默，不影响播放。服务端 `reportPlayed` SHALL 幂等累加 `video_play_stat.play_count`。

#### Scenario: 快速划过不计数
- **WHEN** 用户在某条视频上停留不足 3 秒即切换到下一条
- **THEN** 该条不产生 `video_play_stat` 记录

### Requirement: 喜爱与不喜爱互斥
用户对同一索引添加喜爱时 SHALL 删除其不喜爱记录；添加不喜爱时 SHALL 删除其喜爱记录。播放器 UI SHALL 立即反映互斥结果（乐观更新），接口失败 SHALL 回滚到原状态并提示。

#### Scenario: 双击喜爱已不喜爱的视频
- **WHEN** 当前视频处于不喜爱状态，用户双击画面
- **THEN** 该视频变为喜爱状态、不喜爱图标熄灭，服务端 `video_dislike` 行被删除

### Requirement: 手势层不与原生画面争抢
移动端播放页 SHALL 由 `AppVideoGestureLayer` 统一处理点击/双击/长按/拖动/缩放，`PlaybackVideoSurface` 的 `onSurfaceTap` SHALL 为 null；手势层位于原生画面之上、控制条之下。

#### Scenario: Media3 PlatformView 覆盖画面
- **WHEN** 安卓使用 Media3 PlatformView 渲染画面
- **THEN** 单点、双击、长按、上下滑、横滑、双指缩放手势均能被手势层接收，不被原生视图吞掉

### Requirement: 横滑调进度对未知时长可降级
时长未知（原生上报 0 且源信息无时长）时，横滑 SHALL 退化为固定速率映射（100vp ≈ 10s）并显式提示，SHALL NOT 静默失效或把位置钳到 0。

#### Scenario: 老片源无时长信息
- **WHEN** 用户横滑一部时长未知的视频
- **THEN** 进度按固定速率变化，中央浮层显示预览时间，并提示该视频无法精确拖动

### Requirement: 管理端不喜爱统计与批量删除
`/api/video/dislike/stats` SHALL 按 `index_id` 聚合去重用户数（`countDistinct(uid)`），支持 `min_count` 过滤、`q` 关键字、分页，并返回汇总（条目数/总不喜爱数/去重用户数）与每条目的总播放次数。`/api/video/dislike/batch_delete` SHALL 逐条校验存在性、受保护路径与删除权限，成功项删除文件（可选回收站/刮削文件）并删除 `video_index` 行以触发级联清理。

#### Scenario: 批量删除不喜爱视频
- **WHEN** 管理员在「不喜爱管理」选中若干条目并确认删除
- **THEN** 有权限且非受保护的条目其文件与索引行被删除，`video_dislike`/`video_play_stat`/`video_favorite` 由触发器级联清理；无权限或受保护条目计入 `skipped` 并在结果中提示

## REMOVED Requirements

### Requirement: 播放器中央暂停与上一个/下一个按钮
移除播放器中央播放/暂停按钮、底栏暂停按钮、`skip_previous` / `skip_next` 按钮。切片改由上下滑手势与剧集列表完成。

#### Scenario: 打开播放器
- **WHEN** 用户打开任意视频
- **THEN** 画面中央不再出现播放/暂停按钮，底栏不再出现暂停与上一个/下一个按钮
