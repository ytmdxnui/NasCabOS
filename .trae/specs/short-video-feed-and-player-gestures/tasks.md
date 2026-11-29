# Tasks

- [x] Task 1: 服务端数据层（两张表 + dbUtil 注册 + 级联触发器）
  - [x] SubTask 1.1: 新增 `src/db/table/tableVideoDislike.js`（`video_dislike`：id / uid / index_id / create_time，唯一索引 `(uid, index_id)` + `uid` / `index_id` / `(uid, create_time)` 索引）
  - [x] SubTask 1.2: 新增 `src/db/table/tableVideoPlayStat.js`（`video_play_stat`：id / uid / index_id / play_count / last_play_at / create_time，唯一索引 `(uid, index_id)`）
  - [x] SubTask 1.3: `src/db/dbUtil.js` 按建表顺序注册两张新表（`tableVideoFavorite`、`tableVideoCollection` 之后，`tableVideoIndex` 之前）
  - [x] SubTask 1.4: `src/db/table/tableVideoIndex.js` 增加 `trg_video_index_delete_video_dislike` 与 `trg_video_index_delete_video_play_stat`（`AFTER DELETE ON video_index`）

- [x] Task 2: 服务端公共查询工具抽取
  - [x] SubTask 2.1: 新增 `src/api/modules/video/common/videoIndexQueryUtil.js`，导出 `applyVideoIndexPathPrefixFilter` / `normalizeListRow`
  - [x] SubTask 2.2: `videoListService.js` 改为引用抽出的工具，行为与原先一致（无回归）

- [x] Task 3: 服务端随机刷接口
  - [x] SubTask 3.1: 新增 `feed/videoFeedService.js`：`getFeed`（可见路径过滤 + 不喜爱排除 + `exclude_ids` 去重 + `coalesce(play_count,0) asc, random()` 排序 + `is_favorite` 回填；`excludeIds.length >= total` 时重置排除集合返回 `reset_excludes`）
  - [x] SubTask 3.2: `reportPlayed` 幂等累加（update → 未命中 insert → 唯一冲突重试 update）
  - [x] SubTask 3.3: 新增 `feed/videoFeedController.js` 并在 `videoRouter.js` 挂载 `POST /feed`、`POST /feed/played`

- [x] Task 4: 服务端不喜爱接口
  - [x] SubTask 4.1: 新增 `dislike/videoDislikeService.js`：`addDislike`（删除同用户收藏行 + `onConflict(uid,index_id).ignore()`）、`removeDislike`
  - [x] SubTask 4.2: `getStats`：按 `v.id` 分组、`countDistinct(uid)` 算不喜爱人数、`min_count` 过滤、`q` 关键字、播放次数 SUM、分页与 summary（条目数/总不喜爱数/去重用户数）
  - [x] SubTask 4.3: `batchDelete`：去重 indexIds → 存在性/受保护路径/删除权限校验 → 逐条 `fileService.deleteEntries`（单条失败只记 `failed`）→ 批量 `addFileLog` → 删除 `video_index` 行触发级联；返回 `deleted / skipped / failed`
  - [x] SubTask 4.4: 新增 `dislike/videoDislikeController.js` 并挂载 `/dislike/add`、`/dislike/remove`、`/dislike/stats`（requireAdmin）、`/dislike/batch_delete`（requireAdmin）

- [x] Task 5: 服务端列表与互斥逻辑
  - [x] SubTask 5.1: `videoListService.js` 增加 `listType === 'dislike'` 分支（join `video_dislike`）、`includeSeason` 纳入不喜爱、`favorite_time` 排序
  - [x] SubTask 5.2: 各列表分支统一输出 `is_disliked`
  - [x] SubTask 5.3: `videoFavoriteService.addFavorite` 删除同用户同索引的 `video_dislike` 行；新增 `getDislikedIndexIdSet`
  - [x] SubTask 5.4: `detailService.getTvPlayInfo` 在 is_file / bdmv-video_ts / 剧集列表三处回填 `indexId`
  - [x] SubTask 5.5: `common.PARAM_ERROR` 补进 13 个服务端语种，新增 `video.FEED_*` / `video.PLAYED_REPORT_FAILED` / `video.DISLIKE_*` 键

- [x] Task 6: Flutter 手势层与控件重构
  - [x] SubTask 6.1: 新增 `app_video_gesture_layer.dart`：`onScale*` 方向锁定（横 12vp / 纵 18vp）+ 双指缩放；`onTap` 暂停播放、`onDoubleTap` 喜爱、`onLongPress*` 2x
  - [x] SubTask 6.2: 删除中央播放按钮（`app_video_center_controls.dart`）与底栏暂停 / 上一个 / 下一个 / 横竖屏按钮（`app_video_player_bottom_bar.dart`）
  - [x] SubTask 6.3: 新增 `app_video_side_actions.dart` 右下角半透明图标组（喜爱/不喜爱/旋转，44×44，0.45/0.95 两级透明度，锁屏或无 indexId 隐藏）
  - [x] SubTask 6.4: 新增 `app_video_scrub_overlay.dart` 横向拖动预览浮层（等宽数字）
  - [x] SubTask 6.5: `app_video_player_page.dart` 调整 Stack 层级（手势层在原生画面之上、控制条之下）、`onSurfaceTap: null`、`Transform` 仅作用于画面、单点指示 `playStateIndicator` + `playStateIndicatorVisible` 淡出

- [x] Task 7: Flutter 控制器手势/播放逻辑
  - [x] SubTask 7.1: `parts/scrub.dart`：`effectiveDuration`、`beginScrub()` 返回 bool、未知时长固定速率降级、`endScrub`、`handleVerticalSwipe`、`playNextWithFeedAppend`、`playPrevWithBoundaryTip`、`setVideoZoom`(1~4x 边界收敛)、`resetVideoZoom`
  - [x] SubTask 7.2: `parts/feed.dart`：`currentIndexId`、`_resetPlayReportState`、`_samplePlayReport` / `_maybeReportPlayed`（按真实播放时长累计，≥3s、每会话每条一次，暂停不计时）、`_appendMoreFromFeed`
  - [x] SubTask 7.3: `parts/mark.dart`：喜爱/不喜爱乐观更新 + 失败回滚 + 写回列表项；`togglePlayWithIndicator` 600ms 淡出
  - [x] SubTask 7.4: `parts/listener.dart`：失败链改为 FVP 优先 → 转码兜底；位置更新后触发播放上报
  - [x] SubTask 7.5: `parts/controls.dart`：`seekTo` 使用 `effectiveDuration`；转码期 seek 去抖 120ms + 900ms ±2s 漂移补 seek
  - [x] SubTask 7.6: `parts/playback.dart`：切源时重置 scrub 与单点指示状态

- [x] Task 8: Flutter 随机刷前端链路
  - [x] SubTask 8.1: 新增 `video/feed/service/video_feed_api_service.dart`（`getFeed` / `reportPlayed`，`VideoFeedPage(items, hasMore, resetExcludes, failed)`，`_toPlayItem` 输出 `indexId/isFavorite/isDisliked/playCount`）
  - [x] SubTask 8.2: 新增 `video/feed/controller/video_feed_controller.dart`（会话 `_excludeIds`、`loadFirstPage` / `loadMore` / `preparePlaylist`，`resetExcludes` 处理）
  - [x] SubTask 8.3: 新增 `video/feed/view/video_feed_entry_card.dart` 并插入 `app_video_home_page.dart`
  - [x] SubTask 8.4: `core/routes/app_routes.dart` 的 `toVideoPlayer` 增加 `loadMore` 并透传至 `AppVideoPlayerPage`

- [x] Task 9: Flutter 管理端不喜爱页
  - [x] SubTask 9.1: 新增 `video/dislike/service/video_dislike_api_service.dart`（add/remove）
  - [x] SubTask 9.2: 新增 `video/dislike/service/video_dislike_admin_api_service.dart`（getStats / batchDelete + 模型解析，含 `pagination` / `summary`）
  - [x] SubTask 9.3: 新增 `video/dislike/controller/video_dislike_manage_controller.dart`（分页、minCount、多选、`deleteSelected`、翻页后清理跨页选中）
  - [x] SubTask 9.4: 新增 `video/dislike/view/video_dislike_manage_view.dart`（汇总卡、min_count 步进、全选、回收站/刮削文件选项、翻页、批量删除确认）
  - [x] SubTask 9.5: `app_video_settings_view.dart` 仅 admin 显示第 3 Tab「不喜爱管理」，TabBar 改 `isScrollable`

- [x] Task 10: 解码路由与 i18n
  - [x] SubTask 10.1: `video_platform_io.dart` 的 `androidMedia3LegacyContainerExtensions` 纳入 `avi/wmv/asf/mpg/mpeg/rm/rmvb/flv/f4v`，走 FVP
  - [x] SubTask 10.2: 客户端 13 语种补齐 `video_feed_*`、`player_like/dislike/undislike/mark_failed/seek_unsupported`、`video_dislike_*` 等键
  - [x] SubTask 10.3: 修正键插入过程中产生的行尾异常（`\r\n\r` / `\r\n\n`）

- [x] Task 11: 校验与文档
  - [x] SubTask 11.1: `npx prettier --check` 校验新增/修改的 7 个服务端文件与 13 个 `language/*.json`（仓库既有文件原本即不符合 prettier 配置，不在本次范围）
  - [x] SubTask 11.2: 交叉校验：服务端代码引用的 15 个消息键在 13 个语种中均存在；客户端代码引用的全部 `.tr` 键在 13 个语言文件中均存在
  - [x] SubTask 11.3: 确认播放器组件中 `pause` / `play_arrow` / `skip_previous` / `skip_next` 已无残留
  - [x] SubTask 11.4: 新建 `.trae/specs/short-video-feed-and-player-gestures/{spec.md,tasks.md,checklist.md}`

# Task Dependencies
- Task 3、4 依赖 Task 1（表与触发器）与 Task 2（公共查询工具）
- Task 5 依赖 Task 1（触发器）与 Task 4（`video_dislike` 表语义）
- Task 7 依赖 Task 6（手势层产出的控制器状态约定）
- Task 8 依赖 Task 3（feed 接口）与 Task 7（`onLoadMore` / 播放上报 / `currentIndexId`）
- Task 9 依赖 Task 4（stats / batch_delete 接口）与 Task 5.4（indexId 回填）
- Task 10 依赖 Task 6~9 完成后统一补齐键
- Task 11 依赖 Task 1~10 全部完成

# 未执行项（环境限制）
- `flutter analyze` / `dart format`：本机未安装 Flutter / Dart SDK，无法运行，改为静态审阅 + 交叉引用校验。
