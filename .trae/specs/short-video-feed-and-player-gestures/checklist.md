# Checklist

## 数据层
- [x] `tableVideoDislike.js` 存在，`video_dislike` 含 `id / uid / index_id / create_time`，唯一索引 `(uid, index_id)`
- [x] `tableVideoPlayStat.js` 存在，`video_play_stat` 含 `play_count`（默认 0）与可空 `last_play_at`
- [x] `dbUtil.js` 已注册两张新表，且顺序在 `tableVideoIndex` 之前
- [x] `tableVideoIndex.js` 含 `trg_video_index_delete_video_dislike` 与 `trg_video_index_delete_video_play_stat`，且建触发器前用 `sqlite_master` 判存在

## 服务端接口
- [x] `videoRouter.js` 挂载 `/feed`、`/feed/played`、`/dislike/add`、`/dislike/remove`、`/dislike/stats`、`/dislike/batch_delete`
- [x] `/dislike/stats` 与 `/dislike/batch_delete` 挂 `requireAdmin`，全部路由挂 `authenticateJWT`
- [x] `getFeed` 排除本人已不喜爱项与 `exclude_ids`，排序为 `coalesce(play_count,0) asc, random()`
- [x] `getFeed` 在排除集合覆盖全部候选项时返回 `reset_excludes = true`
- [x] `reportPlayed` 在唯一键冲突时可重试并最终累加成功（update → insert → update）
- [x] `addDislike` 删除同用户收藏行；`addFavorite` 删除同用户不喜爱行（互斥成立）
- [x] `getStats` 用 `countDistinct(uid)` 统计不喜爱人数，支持 `min_count` / `q` / 分页，返回 `pagination` 与 `summary`
- [x] `getStats` 的 `play_count` 来自 `video_play_stat` 的 SUM
- [x] `batchDelete` 逐条校验存在性 / `FileUtil.isProtectedPath` / `hasPermission(delete)`，分别计入 `skipped`
- [x] `batchDelete` 逐条删除文件（单条失败只计入 `failed`，不牵连其余条目），批量 `addFileLog` 后删 `video_index` 行触发级联
- [x] `batchDelete` 文件已不存在时仍清理索引行（计入 `deleted`）
- [x] `listType === 'dislike'` 分支存在，`includeSeason` 纳入不喜爱，各分支输出 `is_disliked`
- [x] `getTvPlayInfo` 在 is_file / bdmv-video_ts / 剧集列表三处均回填 `indexId`
- [x] 服务端代码引用的 15 个消息键在 13 个 `language/*.json` 中全部存在（含 `common.PARAM_ERROR`）

## Flutter 播放器
- [x] `AppVideoCenterControls` 无中央播放/暂停按钮，仅保留锁屏
- [x] `AppVideoPlayerBottomBar` 无 `pause` / `skip_previous` / `skip_next` / `screen_rotation`
- [x] `AppVideoSideActions` 含喜爱 / 不喜爱 / 旋转三枚图标，44×44，`showControls` 时 0.95、隐藏时 0.45
- [x] 锁屏或 `isUrlSource` / `currentIndexId <= 0` 时标记图标不显示
- [x] `AppVideoGestureLayer` 位于原生画面之上、控制条之下（`app_video_player_page.dart` Stack 顺序）
- [x] `PlaybackVideoSurface` 的 `onSurfaceTap` 为 `null`，与手势层不双触发
- [x] 单点：暂停/播放并显示 600ms 淡出指示（`playStateIndicator` + `playStateIndicatorVisible`）
- [x] 双击：切换喜爱（`toggleFavoriteCurrent`），锁屏时忽略，`currentIndexId <= 0` 时忽略
- [x] 长按：`setCtrlSpeedBoost(true)`，松手/取消均复位
- [x] 上下滑：位移超过屏高 12% 触发切片；上滑下一部、下滑上一部，边界有提示
- [x] 横滑：锁定后 `beginScrub` → `updateScrub` → `endScrub(apply: true)`
- [x] 时长未知时横滑退化为固定速率（100vp≈10s）并提示，不静默失效
- [x] 双指缩放钳制在 1.0~4.0，偏移按视口边界收敛，缩放仅作用于画面（`Transform` 不含字幕与控制条）
- [x] 旋转图标调用 `toggleOrientation`（`parts/window.dart`）

## Flutter 随机刷与喜爱/不喜爱
- [x] `VideoFeedApiService.getFeed` 传 `limit` / `exclude_ids`，解析 `has_more` / `reset_excludes` / `failed`
- [x] 播放项携带 `indexId`、`isFavorite`、`isDisliked`、`playCount`
- [x] `VideoFeedController` 维护会话 `_excludeIds`，收到 `reset_excludes` 时清空
- [x] 首页入口卡片已插入 `app_video_home_page.dart`，空列表时提示不跳转
- [x] `AppRoutes.toVideoPlayer` 透传 `loadMore`，`AppVideoPlayerPage` 最终写入 `controller.onLoadMore`
- [x] 播放到达列表末尾时 `playNextWithFeedAppend` 追加下一页；无更多时提示 `video_feed_end`
- [x] 播放上报按**真实播放时长**累计（暂停/缓冲不计），达到 3s 后 `_reportedPlayedIndexIds` 保证每会话每条最多一次，失败静默
- [x] 切换播放项时 `_resetPlayReportState` 重置累计时长与采样基准点

## 管理端与 i18n
- [x] 「不喜爱管理」仅在 `CurrentUserController.instance.isAdmin` 为真时作为第 3 个 Tab 出现
- [x] 页面支持 min_count 步进、全选当前页、翻页、回收站与删除刮削文件选项
- [x] 批量删除前有确认弹窗，结果以 `deleted / skipped / failed` 数量提示
- [x] 翻页后清理不在当前页的选中项
- [x] 客户端 13 个语言文件包含全部 `.tr` 引用键
- [x] `player_seek_unsupported` / `video_feed_end` / `video_feed_first` 等新增键在 13 语种中齐备

## 静态校验
- [x] `npx prettier --check` 通过：7 个新增/修改服务端 JS 文件 + 13 个 `language/*.json`
- [x] 服务端 i18n 交叉校验脚本：0 个文件缺键
- [x] 客户端 i18n 交叉校验脚本：0 个文件缺键
- [ ] `flutter analyze`：本机无 Flutter / Dart SDK，未执行
- [ ] 真机验证：连续上滑 20+ 条不重复、双击喜爱与不喜爱互斥、横滑调进度、双指缩放、管理端统计与批量删除（需实机 / 实库）

## 不在本次范围
- `tv_android`、`tv_apple`、`harmony_client`、PC 播放器、Electron 控制面板（`src/ui`）未改动
- 仓库既有未格式化文件未批量重排（仅保证本次新增/修改文件符合 prettier 配置）
