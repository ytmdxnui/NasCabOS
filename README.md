# NasCab OS · Personal Media & Short Video Edition

> [简体中文](README.cn.md) | **English**

This repository is based on the upstream [nascab/NasCabOS](https://github.com/nascab/NasCabOS). It keeps all original capabilities (photos, videos, music, books, files, sharing, downloads, Docker, remote terminal, etc.) and adds a set of personally developed features focused on personal media and short-video playback. **This is the Personal Media & Short Video Edition, not an official NasCab release.**

> The repository is public. Downloads and feedback are welcome.

## Download & Install (Two Apps)

Release page: [GitHub Releases](https://github.com/ytmdxnui/NasCabOS/releases/tag/v1.2.13-android1.2.16)

| App | Version | Size | MD5 | Download |
| --- | --- | --- | --- | --- |
| Windows Server Installer (x64, built-in Web client) | 1.2.13 | 303,742,539 bytes | `b668a4f01fbf1f4cc8f4aaa1fc7af111` | [Download exe](https://github.com/ytmdxnui/NasCabOS/releases/download/v1.2.13-android1.2.16/NasCabOSServer-Setup-1.2.13-win-x64.exe) |
| Android Client APK (armv7 + arm64) | 1.2.16+36 | 192,530,884 bytes | `9ecf972fd33efe297b78ac4abd0013e7` | [Download APK](https://github.com/ytmdxnui/NasCabOS/releases/download/v1.2.13-android1.2.16/NasCabOS-Android-1.2.16.apk) |

**How to use**

1. Install and start the **Windows Server** first and complete the setup wizard. The latest Web client is bundled inside the server; open `http://<NAS-IP>:<port>/` in a browser.
2. Install the **Android Client APK** on an Android device and connect it to the same server.
3. The Windows installer uses the unsigned configuration, so Windows may warn about an unknown publisher; the APK is signed with the project's own keystore.

## Featured Enhancements

The Personal Media & Short Video Edition focuses on personal media, player and short-video enhancements.

### 0. External Media App (upgraded in this release: magnet zone / site rule engine / unified cache)

A built-in "External Media" app that plays videos, short videos and browses photo galleries and magnet resources from external websites, all inside NasCab:

![External Media app - image zone](docs/external_media_gallery.png)

- **Four zones**: video, short-video, image and magnet; add any external site URL as a source, and the parser auto-detects listing pages / video detail pages / photo albums / magnet listing pages and follows site pagination automatically.
- **Magnet zone**: magnet sites are parsed for magnet links with title/cover/size; an info sheet shows the site's detail images and magnet links, and items can go straight into playback/download flows.
- **Config-driven site rule engine**: new `externalSiteRules` engine with `externalSiteRules.config.js` lets each site declare extractors (regex/meta/attr/json/http requests/pagination/block text) and strategies (media/shua/list/gallery/follow), while unmatched sites keep using the generic heuristic parser.
- **Dual-orientation video pools**: for sites declaring both portrait and landscape block-text feeds, both pools are imported with orientation and nominal dimensions (720×1280 / 1280×720); switching player orientation fetches the matching pool, while single-feed sites and all other sources keep the original random-feed logic.
- **Smart video playback**: HLS streams are played through a local stream proxy that strips SSAI injected ad segments (prefixed/interstitial ads), auto-selects the fastest route (system proxy vs direct) per host with 6-second failover, and rewrites playlists so standard players can consume them.
- **Image compatibility**: AVIF/HEIC images are transcoded to JPEG by the server (sharp, mozjpeg) on the fly for viewing, with a disk cache; downloaded galleries are converted to JPEG during download as well; encrypted image hosts (AES-128-CBC etc.) are decrypted and validated server-side, and the renderer no longer opens raw image URLs (avoiding "save as" dialogs).
- **Unified cache & policy**: image/video/short-video/magnet caches share one root directory split by zone; settings show per-zone usage with per-zone cleanup; videos are not prefetched, short videos only cache the playlist plus the first 2 startup segments, magnet detail files are cached for 24h, and old caches are never auto-deleted.
- **Link archive**: every "add URL" is stored in the link archive (editable/deletable, manageable by zone); on startup legacy items previously imported without a link record are backfilled automatically.
- **Configurable external proxy**: if the host has no OS-level system proxy (e.g. PAC / browser-extension-only proxy tools), set the proxy address directly in the app settings (with a direct-vs-proxy connectivity test); the server uses it for all external fetching with top priority.
- **Random / ordered refresh**: a toolbar toggle switches the refresh behavior between ordered (site pagination order) and random (picks a random page within each source's page range). Each source/tag keeps two server-side params — `page_max` (known/estimated max pages, auto-grown by +1~2 when fresh content is found at the boundary, shrunk when a random page overruns) and `page_certain` (site pagination bar reports an explicit total, so the range is fixed).
- **Full gallery/video download**: the grid download button (with a size-confirm dialog) downloads a whole photo gallery into a folder named after the gallery, or an entire video via ffmpeg through the stream proxy (ads stripped, decrypted HLS → mp4). Background task with progress polling; single-image download inside the gallery viewer saves into the same folder.
- **Independent sources & tags**: entries are filtered strictly by the selected source or tag (no aggregation mixing), empty sources auto-resync once, and the AppBar has a manual refresh button.
- **Faster, source-scoped refresh**: the refresh button shows a spinner and is disabled while syncing; only the selected source/tag is synced (with cached pagination templates and 3-way concurrent batch sync), and reaching the end of the grid automatically pulls the next ordered/random page.
- **Zone-safe imports**: entries imported from an image source always stay in the image zone even if the site's detail page embeds a video player; a one-time startup migration repairs existing misclassified entries.

### 1. Short-video Random Feed (shared by Video Library & Multi-tag App)

- **Random recommendation**: prefers videos with fewer plays (random among equal play counts), excludes videos disliked by the current user, deduplicates items per session, and keeps cycling so the feed never dies.
- **Pagination**: automatically loads the next page when the player reaches the end of the list; empty pages retry once without exclusions, and network failures do not permanently lock "has more".
- **Orientation-based feed**: landscape mode only pushes landscape videos (`width > height`), portrait mode only pushes portrait videos (`width < height`). Switching orientation resets the session and refetches a matching list; normal playback is unaffected.
- **Random start for long videos**: in feed mode, videos longer than 10 minutes start at a random point between 10% and 60% of the duration (leaving at least 60 seconds at the tail); normal playback keeps resume behavior.
- **Play reporting & bad-video skipping**: reporting counts once per video per session when playback actually starts; unplayable videos are skipped automatically in feed mode with a guard toast if too many are skipped in a row.
- **Entry points**: mobile home/video library as well as desktop/Web video library expose the Random Feed entry and the double-tap behavior switch.

### 2. Multi-tag Short Video App

- **Standalone built-in app**: new "Short Video" icon on the home screen without overriding the original video library; tag configuration is stored per user on the server.
- **Tag model**:
  - fixed order: **All → Favorites (toggleable) → custom tags**, defaulting to All;
  - when enabled, Favorites is the fixed second tab and only plays videos favorited by the current user; it can be disabled again;
  - custom tags accept a name and one or more source folders, and only push videos from those folders.
- **Permission safety**: server intersects the selected folders with the user's valid media paths (keeping the narrower scope) to prevent unauthorized access.
- **Unique tag names**: only one tag per name is allowed (trimmed, case-insensitive). The client blocks duplicates on add/edit with a toast; the server also deduplicates on read/write and cleans historical duplicates.
- **Action feedback**: saving pops the editor and shows "Tag saved"; duplicate names, missing folders, save failures, delete success/failure and Favorites toggle all show explicit toasts; delete has a confirmation dialog and shows "Tag deleted".
- **Tabbed playback**: every tag owns an independent random-feed session (exclusion set / has more). The tag bar appears at the top when paused, supports horizontal scrolling and tap-to-switch, and reuses the player's slide-out/slide-in animation; desktop/Web are aligned.

### 3. Player Gestures & Interaction

- **Vertical swipe switching**: swipe up/down on mobile, arrow keys `↑/↓` and mouse wheel on desktop/Web; the picture follows the drag with damping, and after release past the threshold plays a 240ms slide-out → real source switch → slide-in from the opposite side.
- **Swipe-to-preload**: once vertical intent is detected, the target video's stream info and byte prefix are prefetched immediately. On devices supporting Media3 hot-swap, the switch starts on release in parallel with the slide-out animation, greatly reducing black-screen waiting.
- **Horizontal scrub**: drag left/right to show a time overlay and seek on release; mouse dragging works on desktop/Web too. Mapping is proportional to duration with a minimum step (fixed mapping when duration is unknown), and seek completion is verified.
- **Global double-tap action**: a persisted "Double-tap behavior" setting (shared by the video library and multi-tag app) chooses Favorite or Dislike. Double-tapping any playing video (video library, photo timeline videos, file/URL sources, etc.) performs the configured mark with success/removal feedback.
- **Favorite / Dislike / Block directory**: vertical action rail on the right side of the player; Favorite and Dislike are mutually exclusive; "Block directory" marks all videos in the current video's directory as disliked with confirmation and a marked-count toast.
- **Fit modes**: cycle Normal / Stretch (aspect-preserving cover, cropped) / Fill (stretch to fill) from the bottom-right button; applied consistently on Media3 native, FVP and Web.
- **Orientation & fullscreen**: mobile orientation switching triggers orientation-matched feed refetching; desktop/Web switch between wide mode and centered portrait frame; desktop fullscreen enter/exit restores window state.
- **Playback robustness**: original quality is preferred (no metadata-only forced transcoding); on Android, Media3 failures fall back to FVP once, and feed mode skips the item if it still fails. Native render-state reporting detects silent black screens (playing with audio but no first frame) and switches engine automatically. Switch generations/mutexes prevent end-of-video events from skipping multiple items during fast swipes; end-of-video auto-advances to the next item.
- **Redesigned player UI**: new top title/tag bar, bottom controls, center controls, side action rail, scrub overlay and lock UI for a more familiar short-video experience.

### 4. Favorite / Dislike System

- **Video library**: Favorite and Dislike are mutually exclusive; states stay in sync across detail page, player action rail and double-tap marking.
- **Dislike management (admin)**: new admin page/API with summary stats (videos, total dislikes, users involved), minimum-dislike-count filter, multi-select batch delete (removes video files and cleans index/marks with path-permission checks), and one-click clear-all.
- **Photo timeline & gallery**: photo favorite/dislike mutual exclusion and a new `/api/photo/dislike/toggle` API; timeline items return `is_disliked`; videos in the photo timeline can be marked by double-tap in the player.

### 5. Local Cache, Prefetch & Playback Engine

- **Multi-session Range memory cache**: `VideoRangeCacheManager` is now an LRU multi-session cache (up to 10 recent video sessions in feed mode); normal playback still clears to a single session to bound memory.
- **Prefix prefetch**: estimates the first 10 seconds of bytes from bitrate (2–32 MB clamp), fetches in 4 MB chunks through the local proxy cache, skips already-cached prefixes, additionally prefetches the last 1 MB of mp4/mov/m4v/3gp files (`moov` often lives at the tail); window covers the current item plus up to 4 following items and stops old windows on change.
- **Stream info cache**: `/api/videoPlayer/info` caches the latest 24 paths and deduplicates in-flight requests, removing a network round trip for prefetched items.
- **Android Media3 hot source swap**: reuses the existing PlatformView/ExoPlayer and only switches the media source instead of rebuilding native view/player on every swipe; resume/random-start positions are passed directly to native; native reports video track, first-frame rendered and video size for silent-black-screen detection and FVP fallback.
- **Web compatibility**: Web has no local proxy or native Media3, so it falls back to direct URLs and the existing Web playback pipeline with consistent behavior.

### 6. Photos & Gallery Viewer

- **Vertical swipe with animation**: in the gallery/timeline photo viewer, swiping up/down switches to next/previous photo with drag-follow, damped rubber band, 12% screen-height commit threshold and 240ms slide-out/slide-in animations. When zoomed in, vertical dragging pans the image instead of switching; horizontal paging, pinch zoom and Live Photo stay compatible.
- **Photo favorite/dislike**: photo timeline supports favorite/dislike mutual exclusion with synced list state, and timeline videos can be double-tap marked in the player.

### 7. Client Experience & Others

- **Mobile download folder setting**: new "Download folder" item in Settings with directory picker and writability check; falls back to the default `NasCabDownload`. Fixes download taps doing nothing on some Android devices due to an unwritable default directory (desktop keeps per-download confirmation).
- **Web startup self-rescue**: init steps have timeouts to shorten blank/loading screens; if Web is still not up after 20 seconds, a "Force refresh (clear cache)" button appears that clears Service Worker and CacheStorage then reloads.
- **Desktop/Web parity**: desktop/Web player now supports random feed, vertical switching, horizontal scrub, side action rail, tag bar, fit modes and pointer interactions with shared widgets/gesture policy.
- **Localization**: new strings added to Chinese, English and other language files.

### 8. Offline Download App (Magnet BT · eD2K)

A new built-in "Offline Download" app on the home screen, powered by a libtorrent sidecar for magnet/BT downloads, streaming-while-downloading and eD2K downloads:

- **Task management**: add magnet links, upload `.torrent` files or use torrent URLs; filter tasks by all/downloading/completed/paused, with progress, speed, size and state; pause/resume, remove task only or remove with downloaded files (with confirmation), and a task detail page.
- **Streaming playback**: play video files directly from the file tree while downloading (Range streaming from downloaded pieces), without stopping background downloads; closing the player leaves tasks running.
- **File selection sheet**: after metadata arrives, pick files in a tree with select all/none, bulk select by type (video/image/audio), expand/collapse; the largest unit folder is expanded on first open, folders over 200MB pre-select their effective media files, and choices can be adjusted before "Apply file selection".
- **Faster metadata & fallback sources**: direct `.torrent` URLs are fetched directly and verified by infohash before being injected into the engine; pure magnet links try aria2 metadata offload first and fall back to libtorrent link routing/DHT; a built-in public tracker list adds peers; metadata waiting can be cancelled without blocking the UI.
- **Engine settings**: download directory picker, download/upload speed limits, max connections, listen port, DHT/encryption toggles; HTTP download proxy support (falls back to proxy retry when direct connection fails); start/stop the engine inside the app.
- **eD2K (eMule) downloads**: built-in eD2K engine (amule sidecar) can be enabled in settings; batch-add `ed2k://` links, view connection state, source count and progress, pause/resume/delete tasks; downloads go through the configured proxy by default.

## Project Structure

| Project | Description |
| --- | --- |
| electron_server | Backend, Electron + Express local services |
| flutter_client | Android + iOS + Windows + macOS + Web client built with Flutter |
| tv_android | Android TV client |
| tv_apple | Apple TV client |
| harmony_client | HarmonyOS client (in development) |

## Running & Building

**Server**

Download `libs` and `onnx_models` for your platform from upstream releases (<https://github.com/nascab/NasCabOS/releases>) and extract them into the `electron_server` root:

```bash
cd electron_server
npm i
npm start
```

**Client**

```bash
cd flutter_client
flutter pub get
flutter run -d windows   # or android / ios / macos / chrome
```

**Packaging**

```bash
# Web
cd flutter_client
flutter build web --release
# Copy the files under flutter_client/build/web to electron_server/web/main

# Android APK
flutter build apk --release --target-platform android-arm,android-arm64

# Windows server installer (unsigned config)
cd electron_server
npx electron-builder --win --x64 --config electron-builder.unsigned.json
```

## Acknowledgements & Disclaimer

- Upstream project: [nascab/NasCabOS](https://github.com/nascab/NasCabOS), official website: <https://nas.cab>.
- This is the Personal Media & Short Video Edition fork; new features and changes were made by the repository maintainer, following the original LICENSE.
- Release binaries here are personal builds, not official releases. Evaluate and back up your data before use.
