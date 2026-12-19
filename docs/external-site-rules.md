# 外链站点解析规则（配置驱动）

外链播放 App 的站点解析已统一为**一套声明式规则引擎**：包括原有内置嗅探在内的所有解析路径，
都是引擎里的一条规则。新增或修复一个站点的解析，多数情况下只需在
`electron_server/src/api/modules/video/external_media/externalSiteRules.config.js` 增加一条规则，
不必改动解析器核心代码。

## 相关文件

| 文件 | 作用 |
| --- | --- |
| `externalSiteRules.js` | 规则引擎：抽取器、策略、规则匹配与遍历执行 |
| `externalSiteRules.config.js` | 规则配置（1 条内置兜底 + 3 条已启用站点规则 + 4 个带注释模板） |
| `externalPageScraper.js` | `analyzeSitePage()` 作为引擎唯一入口；原嗅探逻辑作为 `builtinAnalyze` 注入引擎；`fetchRaw` 支持规则传入 `method/body/headers`（含 POST） |
| `test_site_rules.js` | 单元自测（抽取器 / 策略 / 匹配） |
| `test_site_rules_e2e.js` | 端到端自测（真实 HTTP 服务，验证请求头透传 / 分块 / 两阶段） |
| `test_default_parser_regression.js` | 回归自测（默认配置下原有 media/shua/listing 解析照常工作） |
| `test_rule_priority.js` | 优先级自测（站点规则覆盖兜底、禁用兜底后不再嗅探、规则失败后兜底接管） |
| `test_melonshort_rule.js` | `91porna-melonshort` 站点规则自测（JSON 分页接口连续播放 / 两阶段回退 / SSR 兜底 / Referer 透传） |
| `test_91porna_video_rule.js` | `91porna-video` 站点规则自测（首页/分类页列表卡片 / 详情页 POST 播放接口 / AV 详情 / 接口无数据回退） |
| `test_tiktoksex_rule.js` | `tiktoksex` 站点规则自测（HTML 分页 feed 沿 rel=next 翻页 / 跨页去重 / 图片页停止 / 详情页 / 媒体类型推断 / Referer 透传） |

## 执行流程（单一引擎）

```
fetchSite(url) → analyzeSitePage() → siteRules.resolve()
   遍历所有「适用」规则（priority 降序），逐条尝试 strategies，第一个出结果者生效：
     ├─ 站点规则（priority≥0，如 example.com）→ 声明式抽取解析
     └─ 内置兜底规则 __builtin_default__（priority:-1000, fallback:true）
          → builtin 策略 → builtinAnalyze()（原 parseShuaConfig/parseListing/parseVideo/fetchAlbum）
   全部无结果 → 返回 null → fetchSite 触发浏览器渲染重试
```

关键点：

- **内置嗅探也是一条规则**：`__builtin_default__`，`enabled:true` 时提供原有的全部默认解析能力，
  设为 `false` 即强制"只走配置规则、不嗅探"，调高 `priority` 可让它优先于站点规则。
- **站点规则覆盖兜底**：站点规则 priority 更高，命中并成功后兜底规则不再执行；
  站点规则无结果时兜底继续。
- 站点模板默认 `enabled:false`，现有站点行为完全不变。配置改动后重启服务端生效，
  或运行时调用 `externalPageScraper.reloadSiteRules()` 热加载。

## 规则结构

```js
{
  id: '唯一标识',
  name: '显示名称',
  enabled: true,
  priority: 10,              // 越大越优先
  fallback: false,           // true=兜底规则，无需 match 条件，对所有站点适用
  match: {                   // 命中条件（fallback 规则可省略）
    hosts: ['example.com', '*.example.com'],  // 域名（支持 *. 通配）
    pathPattern: '^/short/',                  // 路径正则（可选）
    urlPattern: '...',                        // 完整 URL 正则（可选）
  },
  fetch: {                   // 可选：请求参数
    headers: { Referer: 'https://example.com/' },  // 已支持透传到底层
    auth: { user: '', pass: '' },
    timeoutMs: 15000,
  },
  strategies: [ /* 见下 */ ],
}
```

## 抽取器（extractor）

所有「从哪取什么」字段都用它描述。字符串简写等价于 `{ type:'regex', pattern:字符串 }`。

| type | 说明 | 关键字段 |
| --- | --- | --- |
| `regex` | 第一个匹配 | `pattern` `flags` `group` |
| `regexAll` | 全部匹配 → 数组 | `pattern` `group` `limit` |
| `meta` | `<meta name/property=... content>` | `name` |
| `attr` | 匹配标签的属性 | `tagPattern` `attr` `all` |
| `json` | 抓 JSON 字面量后取字段；省略 `jsonPattern` 时把整段文本当 JSON 解析（如接口响应） | `jsonPattern` `path`（点分） |
| `http` | 请求接口后再抽取（**异步**）：先用抽取器组合出 `url`，以 `method/body/headers` 请求，响应文本交给 `then` 子抽取器 | `url` `method` `headers` `body` `then` `timeoutMs` |
| `const` | 常量 | `value` |
| `first` | 取第一个非空 | `of: [抽取器...]` |
| `join` | 拼接多个结果 | `of` `sep` |

任意抽取器可加 `transform`（数组，按顺序执行）：

- 通用：`url`（相对转绝对）、`text`（去标签）、`decode`（HTML 实体）、`unescapeJs`、`trim`、`int`、`lower`、`upper`、`basename`、`prefix`、`suffix`、`replace`
- 数组专用：`dedupe`、`compact`、`filterVideo`、`filterImage`、`join`

## 策略（strategy）

| type | 产出 | 字段 |
| --- | --- | --- |
| `media` | `kind:'media'` 单视频 | `playUrl` `mediaType` `title` `cover` `images` |
| `shua` | `kind:'shua'` 连续播放列表 | `api:{urlTemplate,...}` 或 `entries:{block,url,title,cover}` 或 `sequence:{...}` 或 `pages:{max,stopEmpty,next,entries}` |
| `list` | `kind:'listing'` 列表页 | `items:{block,url,title,cover}` `title` `listingType` |
| `gallery` | `kind:'page'` 图集 | `images` `title` `cover` |
| `follow` | 两阶段解析 | `urls` `limit` `then`（子策略） `merge` |
| `builtin` | 调用内置嗅探逻辑 | 无（由解析器注入 `builtinAnalyze`） |

**两阶段解析（follow）** 解决「落地页本身没有直链，要点开里面某条才能拿到连续播放列表」的场景：
先从落地页用 `urls` 抽出入口链接，抓取入口页后对其执行 `then` 子策略并合并结果。

**分块序列（sequence）** 解决「分块文本 + 多播放源」的连续播放站：
`urlTemplate` 中的 `{n}` 按 `pad` 补零（如 `000001`），`servers` 用于拼接行内相对路径，
连续 `emptyStop` 个分块为空即停止。

**接口请求（http 抽取器）** 解决「静态 HTML 里没有播放地址，需要再调站点 JSON 接口」的场景：
`url` 可用 `regex`（配 `prefix`/`suffix` 转换拼出接口地址）或 `join` 组合；`then` 常用
`{ type:'json', path:'data.streams.main' }` 直接按路径取接口返回字段。引擎内部所有抽取器调用均为异步，
`test_site_rules.js` 中直接调用 `rules.extractValue(...)` 需要 `await`。

**JSON 分页接口（api）** 解决「SSR 首屏只给少量条目、真正连续播放靠 XHR 接口翻页」的站（如 91porna `/melonshort`）：
`urlTemplate` 的 `{n}` 为页码（`start` 起）、`{idParam}` 在入口 URL 含 id 时展开为 `&entry_id=<id>`、`{id}` 为原始 id；
`listPath` 定位记录数组、`hasMorePath` 为 false/0 时停止；对单条记录用 `url/title/cover/mediaType` 抽取器取值
（`{ type:'json', path:'video_url' }` 直接按字段取，或用 `regex` 在原始 JSON 文本上匹配），跨页按去查询串地址去重。

**HTML 分页 feed（pages）** 解决「页面本身就是连续播放 feed，但每页只有几条、要沿下一页链接翻页」的站
（如 tiktoksex 竖屏 feed：每页 5 条 + `<link rel="next" href="/page/2/">`）：
`shua.pages` 先抽当前页，再沿页面里的下一页链接逐页抓取合并，条目抽取沿用 `entries`（也可写在 `pages.entries`）。
`max` 限制最多抓多少页（含当前页，默认 10，上限 50）；`next` 可自定义下一页链接抽取器，默认取
`<link rel="next" href="...">`（属性顺序不限，相对地址按当前页转绝对）；`stopEmpty`（默认 2）为连续多少个
「没有新条目」的页就停止（翻到纯图片帖等）；跨页按去查询串 URL 去重；**当前页本身没有条目时直接返回空，不继续翻页**。

## 已启用的站点规则

### `91porna-melonshort`（91porna 91短视频）

- 匹配：`91porna.com` / `*.91porna.com`，路径 `^/melonshort(?:/|$)`（含 `/melonshort`、`/melonshort/2`、`/melonshort/<分类>`、`/melonshort/video/<id>`）。
- 站点结构：
  - `/melonshort`、`/melonshort/<分类>`、`/melonshort/2` 等是卡片网格，卡片形如
    `<a class="video-card-link" href="/melonshort/video/40760" title="...">`，页面本身没有播放直链；
  - 打开某个视频页 `/melonshort/video/<id>` 后是竖屏滑动 feed。页面 SSR 的 `<script id="ms-bootstrap" type="application/json">`
    里 `first_screen.list` 只带首屏 5~6 条（`has_more` 仍为 true），字段含 `id / title / cover / video_url`（`video_url` 即带签名的 `.m3u8`）；
  - **站点真正的连续数据源是 JSON 分页接口** `GET /melonshort/list?page=N&cate_id=0[&entry_id=<id>]`，返回
    `{ data: { list:[{id,title,cover,video_url,...}], has_more, page } }`；带 `entry_id` 时第 1 页首条即该视频（feed 从当前视频开始）。
- 规则策略（按顺序尝试）：
  1. `shua` + `api`（JSON 分页接口，首选）：按 `max:20` 页连续请求 `/melonshort/list`，`has_more=false` 即停；
     视频页 URL 里有 id 时用 `{idParam}` 自动带上 `&entry_id=<id>`，让 feed 从当前视频开始；跨页同一视频（签名不同）按去查询串地址去重。
     实测单个视频页可拉 195 条连续短视频，落地页同样可拉到上百条；
  2. `follow`（两阶段，回退）：接口不可用时，从卡片页正则抽取真实 `video-card-link` 的视频页链接（排除页面脚本里的模板字符串），
     逐个抓取视频页后只取 `first_screen.list` 首条（当前视频）再合并，避免各页推荐位重复视频带不同签名 URL 造成重复条目；
  3. `shua`（SSR 兜底）：接口彻底不可用时，直接取当前视频页 SSR（ms-bootstrap）里的视频对象（当前 + 推荐）。
  导入后产出 `kind:'shua'`，条目落入短视频分区并带预解析 `playUrl`（hls）。

> `api` 策略说明：`shua.api` 支持 `urlTemplate`（`{n}` 页码、`{idParam}`→有 id 时展开 `&entry_id=<id>`、`{id}` 原始 id）、
> `idPattern`、`start/max`、`listPath`、`hasMorePath`、`stopOnEmpty`，以及针对单条记录的 `url/title/cover/mediaType` 抽取器
> （可用 `{ type:'json', path:'video_url' }` 直接按字段取值，也可用 `regex` 在原始 JSON 文本上匹配）。

### `91porna-video`（91porna 91视频 / 视频区）

- 匹配：`91porna.com` / `*.91porna.com`，路径 `^(?:/$|/comic/index/(?:detail|avdetail|video|search|av)(?:/|$))`
  （首页、分类列表 `/comic/index/video?category=...`、搜索、AV 分类 `/comic/index/av`、详情 `detail` / `avdetail`）。
- 站点结构：
  - 首页与分类/搜索页是视频卡片网格：`<li><div class="video-item"><a href="/comic/index/detail?video_key=<id>">…<img data-src=封面 alt=标题>…</div></li>`；
    AV 卡片链接为 `/comic/index/avdetail?video_key=<字母数字id>`；卡片 `alt` 即标题，`data-src` 即封面。
  - 详情页静态 HTML 里没有 m3u8（播放器由 JS 初始化），但页面 `<div id="mse" data-video="<数字id>" data-video_title="标题">`
    带数字视频 id；播放地址通过 **`POST https://91porna.com/api/videos/<id>/playback`**（JSON body `{}`，带 `Referer`）取得：
    `{ status:1, data:{ streams:{ main:"https://...m3u8?...", hevc:"" } } }`，`data.streams.main` 即带签名 m3u8 直链。
- 规则策略（按顺序尝试）：
  1. `media`（详情页）：`playUrl` 用 `http` 抽取器——`regex` 捕获 `data-video` 并 `prefix/suffix` 拼出接口地址 → `POST` → `then` 用
     `{ type:'json', path:'data.streams.main' }` 取直链（`hevc` 兜底）；标题取 `data-video_title`，封面取 `og:image`；
  2. `list`（首页/分类/搜索/AV 分类）：`block` 匹配 `<li><div class="video-item">…</li>`，产出 `kind:'listing'`、`listingType:'video'`，
     条目为详情页 URL（点击条目时由策略 1 解析出 playUrl 并回写缓存）。首页实测 68 条，分类页约 20~35 条。
  上游导入 `https://91porna.com/` 到视频区即得到详情页条目列表，点开即可播放；实测解析首页约 0.5s、详情页（含接口请求）约 1s。
  注意：站点接口返回的 m3u8 带时效签名 `auth_key`，过期后需重新解析。
  **封面加密**：站点图床（`pic.hfdqcn.cn` 等）的封面返回的是 AES-128-CBC 加密二进制（Content-Type 为
  `binary/octet-stream`），前端由 `lazyload.js` 用固定 key/iv 解密显示；服务端 `image_proxy` 现在会对非图片
  响应用同组 key/iv 尝试解密（`imageMime.normalizeImageBuffer`，`test_image_mime.js` 覆盖），解密通过后再下发并
  纠正 MIME；旧缓存里的乱码封面会因魔数校验不过被当作未命中自动刷新。

### `tiktoksex`（tiktoksex.net 竖屏短视频）

- 匹配：`tiktoksex.net` / `*.tiktoksex.net`（不限路径；非视频页本规则抽不到条目会返回空，交回兜底嗅探）。
- 站点结构（实测）：
  - 首页 `/`、`/vids/`、`/page/N/` 是 WordPress 搭的 TikTok 风格整屏竖滑 feed：**每页 5 条视频**，翻页由
    `<link rel="next" href="https://tiktoksex.net/page/N/">` 给出；更早的历史页（约第 14 页起）是纯图片帖。
  - 每条视频是一张 schema.org `VideoObject` 卡片：
    `<div class="swiper-slide swiper-video-slide" ...>` 内 `<span itemprop="author">` 里第 1 个
    `<meta itemprop="name">` 是作者、第 2 个 `<meta itemprop="name">` 是视频标题，另有
    `<meta itemprop="thumbnailUrl" content="封面">` 和
    `<meta itemprop="contentUrl" content="https://...m3u8 | .mp4">` —— **contentUrl 就是直接可播的直链**
    （m3u8 与 mp4 混用，实测均无需 Referer 即可播放）。
  - 单视频详情页 `/<分类>/<标题>/`（如 `/mvyw/美女谁不喜欢？/`）一页含当前视频 + 5 条推荐，没有 next 链接。
- 规则策略：单条 `shua` + `pages`（`max:20`、`stopEmpty:2`），`entries` 用 `regexAll` 截取每个竖滑卡片到其 `contentUrl`，
  标题取卡片内第 2 个 `itemprop="name"`；不写 `mediaType`，由引擎按直链后缀推断（`.m3u8` → `hls`，`.mp4` → `video`）。
  - 导入首页：沿 `rel=next` 从第 1 页翻到第 13 页，再遇到 2 个纯图片页停止，实测得到 **65 条**去重视频（约 10s，65 个封面各不相同）；
  - 导入 `/page/5/`：从第 5 页起翻到第 13 页，实测 45 条；
  - 导入详情页：仅取当前页（当前视频 + 5 条推荐），实测 6 条、约 0.6s；
  - 导入图片页 `/page/14/`：当前页无视频卡片，规则立即返回空，由内置兜底按图集解析（不影响图片区）。

## 验证

```bash
cd electron_server
node src/api/modules/video/external_media/test_site_rules.js              # 单元 12 项
node src/api/modules/video/external_media/test_site_rules_e2e.js          # E2E 4 项
node src/api/modules/video/external_media/test_default_parser_regression.js  # 默认解析回归 10 项
node src/api/modules/video/external_media/test_rule_priority.js           # 优先级 7 项
node src/api/modules/video/external_media/test_melonshort_rule.js         # 91porna 规则 7 项
node src/api/modules/video/external_media/test_91porna_video_rule.js      # 91porna 视频区规则 9 项
node src/api/modules/video/external_media/test_tiktoksex_rule.js          # tiktoksex 规则 10 项
node src/api/modules/video/external_media/test_shua_dual_feed.js          # 刷视频站横竖双 feed 12 项
```

## 附：刷视频站「横屏/竖屏双分块 feed」（内置嗅探 `parseShuaConfig` / `loadShuaEntries`）

部分刷视频站（如 `you.sp9633.top/shuashipin/`：页面脚本同时声明 `SHORT_TXT_BASE` 竖屏 stxt 与
`LAND_TXT_BASE` 横屏 htxt，播放界面带独立的横屏/竖屏切换）需要按方向拉取两条独立的视频池：

- `parseShuaConfig` 同时解析 `shortTxtBase` / `landTxtBase`（`txtBase` 仍回退为竖屏优先，保持兼容）；
- 仅当**两条 feed 同时存在**（dualFeed）时，`loadShuaEntries` 才分别探测并合并两条分块文本，给条目标注
  `orientation`（portrait/landscape）与名义宽高（720×1280 / 1280×720，每条 feed 独立上限 1500 条，合计 3000 条）；
  单 feed 站点完全维持原行为（不标注方向、宽高留 0，交给 ffprobe 回填）；
- 导入时把名义宽高写入 `width/height`（老数据宽高为 0 时也会补上）；`getFeed` 的横竖屏过滤
  （`orientation=landscape|portrait`）即可精准命中对应视频池：播放器横竖切换时 Flutter
  `resetForOrientation` 调 feed 接口，切到哪一方向就返回该方向的视频；
- 源地址需带站点 Basic Auth 凭据（如 `https://user:pass@you.sp9633.top/shuashipin/`）；
  实测该站 3000 条（竖屏 1500 / 横屏 1500）约 4~6 秒入库，横/竖 feed 均只返回对应方向条目；
  未标注方向的其他源仍走原「分辨率匹配 + 不足补足」逻辑，不受影响。
