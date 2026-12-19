'use strict';

/**
 * 外链站点解析规则配置
 * ==================================================================
 * 新增或修复一个站点的解析，只需要在这里加一条规则对象，无需改动解析器核心代码。
 * 文件由 externalSiteRules.js 加载；保存后重启服务端生效（或调用 setRules 热更新）。
 *
 * ------------------------------------------------------------------
 * 一、规则顶层结构
 * {
 *   id:       '唯一标识',
 *   name:     '显示名称',
 *   enabled:  true,               // false = 停用
 *   priority: 10,                 // 数字越大越优先；多条规则都匹配时取最高优先级
 *   match: {                      // 命中条件（至少填一种，否则规则不会自动触发）
 *     hosts:       ['example.com', '*.example.com'],  // 域名（支持 *. 通配二级）
 *     pathPattern: '^/short/',                        // 可选：路径正则
 *     urlPattern:  '...',                             // 可选：完整 URL 正则
 *   },
 *   fetch: {                      // 可选：该规则抓取时附加的请求参数
 *     headers: { Referer: 'https://example.com/' },
 *     auth: { user: '', pass: '' },   // Basic Auth
 *     timeoutMs: 15000,
 *   },
 *   strategies: [ strategy, ... ]   // 按顺序尝试，第一个出结果的生效
 * }
 *
 * ------------------------------------------------------------------
 * 二、抽取器（extractor）—— 所有「从哪里取什么」字段都用它描述
 * 简写：字符串 = { type:'regex', pattern:字符串 }
 *
 *   { type:'regex',    pattern:'...', flags:'i', group:1 }       取第一个匹配（group 为捕获组号）
 *   { type:'regexAll', pattern:'...', flags:'gi', group:1, limit:200 }  取全部匹配 → 数组
 *   { type:'meta',     name:'og:title' }                        取 <meta name/property=... content>
 *   { type:'attr',     tagPattern:'<video\\b[^>]*>', attr:'src' } 取匹配标签的属性
 *   { type:'json',     jsonPattern:'window.__DATA__\\s*=\\s*(\\{[\\s\\S]*?\\});', path:'video.url' }  取 JSON 字段
 *                      （省略 jsonPattern 时把整段文本当 JSON 解析，如接口响应）
 *   { type:'http',     url:抽取器, method:'POST', headers:{...}, body:'{}', then:抽取器 }  请求后再抽取
 *                      用 url 抽取器组合出地址（如 regex+prefix/suffix 或 join），GET/POST 后把响应文本交给 then（如 json）
 *   { type:'const',    value:'hls' }                            常量
 *   { type:'first',    of:[ 抽取器1, 抽取器2 ] }                 取第一个非空
 *   { type:'join',     of:[...], sep:'/' }                      拼接多个抽取结果
 *
 *   任意抽取器都可加 transform（数组，按顺序执行）：
 *     'url' 相对转绝对(基于页面 base) | 'text' 去标签 | 'decode' HTML 实体解码
 *     'unescapeJs' | 'trim' | 'int' | 'lower' | 'upper' | 'basename'
 *     'prefix'(配 spec.prefix) | 'suffix'(配 spec.suffix) | 'replace'(配 from/to)
 *     数组专用：'dedupe' | 'compact' | 'filterVideo' | 'filterImage' | 'join'
 *
 * ------------------------------------------------------------------
 * 三、策略（strategy）—— 决定「解析成什么」
 *   { type:'media',   ... }  单个可播视频 → kind:'media'
 *       playUrl(必填) / mediaType / title / cover / images
 *
 *   { type:'shua',    ... }  多条可连续播放视频 → kind:'shua'
 *       entries:{ block(数组抽取器), url, title, cover, mediaType }
 *       或 sequence:{ urlTemplate:'.../{n}.txt', servers:[...], lineUrl, ... } 分块文本
 *       或 api:{ urlTemplate:'/list?page={n}', listPath:'data.list', hasMorePath:'data.has_more', url, title, cover } JSON 分页接口
 *       或 pages:{ max, stopEmpty, next, entries } HTML 分页 feed（沿 <link rel="next"> 逐页抓取合并）
 *
 *   { type:'list',    ... }  列表页条目 → kind:'listing'
 *       items:{ block, url, title, cover } / title / listingType / pagination
 *
 *   { type:'gallery', ... }  图片图集 → kind:'page'
 *       images / title / cover
 *
 *   { type:'follow',  ... }  两阶段解析（关键能力）
 *       urls(入口链接抽取器) / limit / then(对入口页执行的子策略) / merge
 *       场景：落地页本身没有直链，要点开里面某条才能拿到连续播放列表。
 *
 * ------------------------------------------------------------------
 * 四、规则列表
 *    · __builtin_default__        内置通用嗅探兜底（启用）
 *    · 91porna-melonshort         91porna 91短视频（启用，JSON 分页接口连续播放 + 两阶段兜底）
 *    · 91porna-video              91porna 视频区（启用，首页/分类列表 → 详情页；详情页 POST 接口取 m3u8）
 *    · tiktoksex                  tiktoksex 竖屏短视频（启用，HTML 分页 feed 沿 rel=next 逐页连续播放）
 *    · template-*                 四个模板示例，默认停用（enabled:false）
 *    复制模板、改成目标站点的真实域名与正则、设 enabled:true 即可生效。
 * ==================================================================
 */
const RULES = [
  // ★ 内置兜底规则：把「原有通用嗅探逻辑」作为一条规则纳入统一引擎。
  //   - fallback:true 表示无需 match 条件，对所有站点适用；
  //   - priority:-1000 最低，因此任何站点专属规则（priority≥0）都会先被尝试；
  //   - 策略 type:'builtin' 由解析器注入内置嗅探函数执行。
  //   禁用它（enabled:false）即可强制「只走配置规则、不嗅探」；调高 priority 可让它优先。
  {
    id: '__builtin_default__',
    name: '内置通用嗅探（兜底）',
    enabled: true,
    fallback: true,
    priority: -1000,
    strategies: [{ type: 'builtin' }],
  },

  // 91porna 短视频频道（https://91porna.com/melonshort）
  // 落地页/分类页/分页只是卡片网格（a.video-card-link → /melonshort/video/<id>），没有直链；
  // 点开某个视频页后是竖屏滑动 feed，站点用 JSON 接口 /melonshort/list?page=N&cate_id=0 逐页取数据：
  //   { data: { list:[{id,title,cover,video_url,...}], has_more, page } }
  // SSR 的 <script id="ms-bootstrap"> first_screen.list 只给首屏 5~6 条（has_more 仍为 true），
  // 想看更多必须继续翻 /melonshort/list，所以「连续播放」必须以该 JSON 分页接口为准：
  //   · 直接导入某个视频页 /melonshort/video/<id>：策略 1 打 JSON 接口并带 entry_id=<id>，
  //     让 feed 从该视频开始（首条即当前视频），随后按 has_more 连续翻页；
  //   · 导入 /melonshort、/melonshort/2、/melonshort/amateur 等卡片列表页：
  //     策略 1 从落地页无 id，接口请求可用（list 从最新一条开始）；若接口无结果，
  //     策略 2 两阶段解析——抽出卡片视频页链接逐个抓取后取各页 SSR 首条（当前视频）合并去重。
  {
    id: '91porna-melonshort',
    name: '91porna 91短视频（JSON 分页接口连续播放）',
    enabled: true,
    priority: 20,
    match: {
      hosts: ['91porna.com', '*.91porna.com'],
      pathPattern: '^/melonshort(?:/|$)',
    },
    fetch: {
      headers: { Referer: 'https://91porna.com/melonshort' },
    },
    strategies: [
      {
        type: 'shua',
        title: { type: 'const', value: '91短视频' },
        api: {
          // {n} 页码；{idParam}：视频详情页有 id 时展开为 &entry_id=<id>，落地页/列表页为空串
          urlTemplate: '/melonshort/list?page={n}&cate_id=0{idParam}',
          idPattern: '/melonshort/video/(\\d+)',
          start: 1,
          max: 20,
          listPath: 'data.list',
          hasMorePath: 'data.has_more',
          // 单条 JSON 对象（已 JSON.parse，用 json 抽取器按字段取值）
          url: { type: 'json', path: 'video_url', transform: ['unescapeJs', 'decode', 'trim'] },
          title: { type: 'json', path: 'title', transform: ['decode', 'trim'] },
          cover: { type: 'json', path: 'cover', transform: ['decode', 'trim'] },
          mediaType: { type: 'const', value: 'hls' },
        },
      },
      {
        type: 'follow',
        // 卡片链接：<a class="video-card-link" href="/melonshort/video/40760" title="...">
        urls: {
          type: 'regexAll',
          pattern: '<a[^>]*class="video-card-link"[^>]*href="(/melonshort/video/\\d+)"',
          group: 1,
          transform: ['url', 'dedupe'],
        },
        limit: 20,
        merge: 'auto',
        then: {
          type: 'shua',
          title: { type: 'const', value: '91短视频' },
          entries: {
            // 只取 first_screen.list 的第一条（即该视频页对应的当前视频）：
            // 其余 5 条是推荐位，会在多个视频页重复出现且每次签名 URL（auth_key）不同，
            // 按 URL 去重去不掉，全取会让同一视频在短视频流里重复多次。
            block: {
              type: 'regexAll',
              pattern: '"first_screen"\\s*:\\s*\\{\\s*"list"\\s*:\\s*\\[\\s*\\{"id":\\d+,"title":"(?:\\\\.|[^"\\\\])*"[\\s\\S]*?"video_url":"(?:\\\\.|[^"\\\\])*"',
              flags: 'g',
            },
            url: {
              type: 'regex',
              pattern: '"video_url":"((?:\\\\.|[^"\\\\])*)"',
              group: 1,
              transform: ['unescapeJs', 'decode', 'trim'],
            },
            title: {
              type: 'regex',
              pattern: '"title":"((?:\\\\.|[^"\\\\])*)"',
              group: 1,
              transform: ['unescapeJs', 'decode', 'trim'],
            },
            cover: {
              type: 'regex',
              pattern: '"cover":"((?:\\\\.|[^"\\\\])*)"',
              group: 1,
              transform: ['decode', 'trim'],
            },
            mediaType: { type: 'const', value: 'hls' },
          },
        },
      },
      {
        type: 'shua',
        // 兜底：JSON 接口不可用时，直接取当前视频页 SSR（ms-bootstrap）里的视频对象（当前 + 推荐）。
        title: { type: 'const', value: '91短视频' },
        entries: {
          // 逐个匹配 {"id":..,"title":"..",..."video_url":".."} 对象；tags 里没有 title+video_url，不会误命中。
          block: {
            type: 'regexAll',
            pattern: '\\{"id":\\d+,"title":"(?:\\\\.|[^"\\\\])*"[\\s\\S]*?"video_url":"(?:\\\\.|[^"\\\\])*"',
            flags: 'g',
          },
          url: {
            type: 'regex',
            pattern: '"video_url":"((?:\\\\.|[^"\\\\])*)"',
            group: 1,
            transform: ['unescapeJs', 'decode', 'trim'],
          },
          title: {
            type: 'regex',
            pattern: '"title":"((?:\\\\.|[^"\\\\])*)"',
            group: 1,
            transform: ['unescapeJs', 'decode', 'trim'],
          },
          cover: {
            type: 'regex',
            pattern: '"cover":"((?:\\\\.|[^"\\\\])*)"',
            group: 1,
            transform: ['decode', 'trim'],
          },
          mediaType: { type: 'const', value: 'hls' },
        },
      },
    ],
  },

  // 91porna 视频区（https://91porna.com/ 及 91视频 分类/搜索/详情）
  //   · 首页 / 、分类列表 /comic/index/video?category=...、搜索 /comic/index/search：
  //     条目是卡片网格 <li><div class="video-item"> … <a href="/comic/index/detail?video_key=..."> 或
  //     /comic/index/avdetail?video_key=...，用 list 策略产出「详情页条目列表」（listingType:'video'），
  //     点开条目时再由解析器走本规则第 1 条策略拿到播放直链；
  //   · 详情页 /comic/index/detail?video_key=...（以及 /comic/index/avdetail?...）：
  //     页面静态 HTML 没有 m3u8，播放地址需 POST 站点接口
  //     /api/videos/<data-video>/playback（请求体 {}）→ JSON 的 data.streams.main 即带签名 m3u8 直链。
  //     用 http 抽取器（支持 POST）完成「定位 video id → 请求接口 → 解析 JSON 取直链」。
  {
    id: '91porna-video',
    name: '91porna 91视频（首页/分类列表 → 详情页；详情页接口取 m3u8）',
    enabled: true,
    priority: 15,
    match: {
      hosts: ['91porna.com', '*.91porna.com'],
      // 首页 /、视频分类 /comic/index/video、搜索 /comic/index/search、AV 分类 /comic/index/av（含 /2 分页）、
      // 以及详情 /comic/index/detail、/comic/index/avdetail
      pathPattern: '^(?:/$|/comic/index/(?:detail|avdetail|video|search|av)(?:/|$))',
    },
    fetch: {
      headers: { Referer: 'https://91porna.com/' },
    },
    strategies: [
      {
        type: 'media',
        playUrl: {
          type: 'http',
          // 用单条 regex 同时完成「取 video id + 拼接口地址」：无 data-video 时返回 null，不会发出无效请求
          url: {
            type: 'regex',
            pattern: 'data-video="(\\d+)"',
            group: 1,
            prefix: 'https://91porna.com/api/videos/',
            suffix: '/playback',
            transform: ['prefix', 'suffix'],
          },
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            Referer: 'https://91porna.com/',
          },
          body: '{}',
          // 响应：{ status:1, data:{ streams:{ main:"https://...m3u8?...", hevc:"" } } }
          then: {
            type: 'first',
            of: [
              { type: 'json', path: 'data.streams.main' },
              { type: 'json', path: 'data.streams.hevc' },
            ],
          },
          transform: ['trim'],
        },
        mediaType: { type: 'const', value: 'hls' },
        title: {
          type: 'first',
          of: [
            { type: 'attr', tagPattern: '<div[^>]*id="mse"[^>]*>', attr: 'data-video_title' },
            { type: 'regex', pattern: '"title":"((?:\\\\.|[^"\\\\])*)"', group: 1, transform: ['unescapeJs'] },
            { type: 'meta', name: 'og:title' },
            { type: 'regex', pattern: '<title>([^<]+)</title>', group: 1 },
          ],
          transform: ['decode', 'trim'],
        },
        cover: {
          type: 'first',
          of: [
            { type: 'meta', name: 'og:image' },
            { type: 'regex', pattern: '"poster":"((?:\\\\.|[^"\\\\])*)"', group: 1, transform: ['unescapeJs'] },
          ],
          transform: ['decode', 'trim'],
        },
      },
      {
        type: 'list',
        title: {
          type: 'first',
          of: [
            { type: 'meta', name: 'og:title' },
            { type: 'regex', pattern: '<title>([^<]+)</title>', group: 1 },
          ],
          transform: ['decode', 'trim'],
        },
        listingType: 'video',
        items: {
          // 视频卡片：<li><div class="video-item"> … poster img(data-src + alt=标题) … 详情链接 </li>
          block: { type: 'regexAll', pattern: '<li[^>]*>\\s*<div class="video-item">[\\s\\S]*?</li>' },
          url: {
            type: 'regex',
            pattern: 'href="(/comic/index/(?:detail|avdetail)\\?video_key=[^"]+)"',
            group: 1,
            transform: ['decode', 'url'],
          },
          title: { type: 'regex', pattern: 'alt="([^"]+)"', group: 1, transform: ['decode', 'trim'] },
          cover: { type: 'regex', pattern: 'data-src="([^"]+)"', group: 1, transform: ['decode', 'url'] },
        },
      },
    ],
  },

  // tiktoksex（https://tiktoksex.net/）TikTok 风格竖屏短视频
  //   · 首页 /、/vids/、/page/N/ 是整屏竖滑 feed：每页 5 条视频（更早的历史页是图片帖），
  //     每条视频是一张 schema.org VideoObject 卡片：
  //       <div class="swiper-slide swiper-video-slide" ...>
  //         <span itemprop="author"><meta itemprop="name" content="作者"></span>
  //         <meta itemprop="name" content="标题">                    ← 卡片内第 2 个 itemprop="name"
  //         <meta itemprop="thumbnailUrl" content="封面">
  //         <meta itemprop="contentUrl" content="https://.../xxx.m3u8 | .mp4">  ← 直接可播直链（m3u8 与 mp4 混用）
  //     翻页由 <link rel="next" href="https://tiktoksex.net/page/N/"> 给出（每页 5 条）；
  //   · 单视频详情页 /<分类>/<标题>/ 一页含当前视频 + 5 条推荐（无 next，只取当前页）。
  // 规则：shua.pages —— 先抽当前页卡片，再沿 rel=next 逐页抓取合并、按去查询串地址去重；
  //       连续 2 页没有视频（翻到纯图片帖）或没有下一页时停止。
  {
    id: 'tiktoksex',
    name: 'tiktoksex 竖屏短视频（HTML 分页 feed 连续播放）',
    enabled: true,
    priority: 20,
    match: {
      hosts: ['tiktoksex.net', '*.tiktoksex.net'],
    },
    fetch: {
      headers: { Referer: 'https://tiktoksex.net/' },
    },
    strategies: [
      {
        type: 'shua',
        title: { type: 'const', value: 'tiktoksex' },
        pages: {
          max: 20, // 最多翻 20 页（含当前页）
          stopEmpty: 2, // 连续 2 页没抽到视频（翻到纯图片帖）即停
        },
        entries: {
          // 每条视频一张竖滑卡片：从卡片开头非贪婪截到它的 contentUrl（一块一条）
          block: {
            type: 'regexAll',
            pattern: '<div class="swiper-slide swiper-video-slide"[\\s\\S]*?<meta itemprop="contentUrl" content="[^"]*"',
            flags: 'g',
          },
          url: {
            type: 'regex',
            pattern: '<meta itemprop="contentUrl" content="([^"]+)"',
            group: 1,
            transform: ['decode', 'trim'],
          },
          // 卡片内第 1 个 itemprop="name" 是作者，第 2 个才是视频标题
          title: {
            type: 'regex',
            pattern: '<meta itemprop="name" content="[^"]*"[^>]*>[\\s\\S]*?<meta itemprop="name" content="([^"]*)"',
            group: 1,
            transform: ['decode', 'trim'],
          },
          cover: {
            type: 'regex',
            pattern: '<meta itemprop="thumbnailUrl" content="([^"]+)"',
            group: 1,
            transform: ['decode', 'trim'],
          },
          // 不写 mediaType：按直链后缀自动识别（.m3u8 → hls，.mp4 → video）
        },
      },
    ],
  },

  // 模板 A：分块文本 + 多播放源 的连续播放站（对应历史 parseShuaConfig/loadShuaEntries 场景）
  {
    id: 'template-shua-sequence',
    name: '【模板】分块文本连续播放站',
    enabled: false,
    priority: 10,
    match: {
      hosts: ['example-shua.com'],
      pathPattern: '^/short/',
    },
    fetch: {
      headers: { Referer: 'https://example-shua.com/' },
    },
    strategies: [
      {
        type: 'shua',
        title: { type: 'meta', name: 'og:title' },
        // 从页面脚本里读出分块文本基址（示例：window.TXT_BASE = 'https://cdn.example-shua.com/txt/'）
        sequence: {
          urlTemplate: 'https://cdn.example-shua.com/txt/{n}.txt', // {n} 会按 pad 补零，如 000001
          pad: 6,
          start: 1,
          max: 8,
          emptyStop: 3,
          servers: ['https://cdn.example-shua.com/vod'], // 行内是相对路径时拼到该源
          allowAnyExt: false,
          // 可选：若分块文本每行是「路径|标题」这类格式，用抽取器拆解
          lineUrl: { type: 'regex', pattern: '^([^|\\s]+)', group: 1 },
          lineTitle: { type: 'regex', pattern: '\\|\\s*(.+)$', group: 1 },
        },
      },
    ],
  },

  // 模板 B：落地页 → 点开某条 → 才能拿到连续播放列表（两阶段解析）
  {
    id: 'template-follow-playlist',
    name: '【模板】两阶段解析（落地页→视频页）',
    enabled: false,
    priority: 10,
    match: {
      hosts: ['example-video.com'],
      pathPattern: '^/channel/',
    },
    strategies: [
      {
        type: 'follow',
        // 第一步：从落地页抽出入口视频页链接（如 <a class="play" href="/v/123">）
        urls: {
          type: 'regexAll',
          pattern: '<a[^>]*class="[^"]*play[^"]*"[^>]*href="([^"]+)"',
          group: 1,
          transform: ['url', 'dedupe'],
        },
        limit: 1,
        merge: 'auto',
        // 第二步：对入口页执行 —— 直接从页面脚本里取 m3u8/mp4 播放列表
        then: {
          type: 'shua',
          entries: {
            block: {
              type: 'regexAll',
              pattern: '<li\\b[^>]*class="[^"]*episode[^"]*"[^>]*>[\\s\\S]*?</li>',
              flags: 'gi',
            },
            url: { type: 'regex', pattern: 'data-url="([^"]+)"', group: 1, transform: ['unescapeJs', 'url'] },
            title: { type: 'regex', pattern: 'data-title="([^"]+)"', group: 1, transform: ['decode', 'trim'] },
            mediaType: { type: 'const', value: 'hls' },
          },
        },
      },
      // 兜底：若落地页本身就有直链，直接用 media 策略
      {
        type: 'media',
        playUrl: { type: 'attr', tagPattern: '<video\\b[^>]*>', attr: 'src', transform: ['url'] },
        title: { type: 'meta', name: 'og:title' },
      },
    ],
  },

  // 模板 C：普通列表页（封面 + 标题的条目网格）
  {
    id: 'template-listing',
    name: '【模板】封面标题列表页',
    enabled: false,
    priority: 5,
    match: {
      hosts: ['*.example-list.com'],
    },
    strategies: [
      {
        type: 'list',
        title: { type: 'meta', name: 'og:title' },
        listingType: 'video',
        items: {
          block: {
            type: 'regexAll',
            pattern: '<a\\b[^>]*href="([^"]+)"[^>]*>[\\s\\S]*?<img[^>]*>[\\s\\S]*?</a>',
            flags: 'gi',
          },
          url: { type: 'regex', pattern: 'href="([^"]+)"', group: 1, transform: ['url'] },
          title: { type: 'regex', pattern: 'alt="([^"]+)"', group: 1, transform: ['decode', 'trim'] },
          cover: { type: 'regex', pattern: 'data-src="([^"]+)"', group: 1, transform: ['url'] },
        },
      },
    ],
  },

  // 模板 D：单视频详情页（og:video / JSON-LD / 内联脚本）
  {
    id: 'template-media-detail',
    name: '【模板】单视频详情页',
    enabled: false,
    priority: 5,
    match: {
      hosts: ['example-detail.com'],
      pathPattern: '^/watch',
    },
    strategies: [
      {
        type: 'media',
        playUrl: {
          type: 'first',
          of: [
            { type: 'meta', name: 'og:video:secure_url' },
            { type: 'meta', name: 'og:video' },
            { type: 'json', jsonPattern: '"contentUrl"\\s*:\\s*"([^"]+\\.m3u8[^"]*)"', path: '' },
            { type: 'regex', pattern: 'https?:\\/\\/[^"\\s]+\\.m3u8[^"\\s]*', transform: ['unescapeJs'] },
          ],
          transform: ['unescapeJs', 'url'],
        },
        title: { type: 'first', of: [{ type: 'meta', name: 'og:title' }, { type: 'regex', pattern: '<title>([^<]+)</title>', group: 1 }], transform: ['decode', 'trim'] },
        cover: { type: 'meta', name: 'og:image', transform: ['url'] },
      },
    ],
  },
];

module.exports = RULES;
