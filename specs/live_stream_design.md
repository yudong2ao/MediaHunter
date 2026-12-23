# MediaHunter（媒体猎手）直播流识别与下载设计实施方案

> **基线版本**：前端 [MediaHunter.user.js](file:///d:/02软件/CodeMe/MediaHunter/MediaHunter.user.js) `v8.3.14` → 目标 `v8.4.0` ｜ 网关 [Server.ps1](file:///d:/02软件/CodeMe/MediaHunter/Server.ps1) `v1.3` → 目标 `v2.0` ｜ 执行器 [Worker.ps1](file:///d:/02软件/CodeMe/MediaHunter/Worker.ps1) `v1.9.17` → 目标 `v2.0` ｜ 引擎 `yt-dlp 2026.12.12` + `ffmpeg`
>
> **已确认决策（2026-12-22）**：
> 1. **默认录制容器**：保持流原生容器（例如 HLS 使用 `--hls-use-mpegts` 输出 `.ts`，FLV 保持 `.flv`，MPD/PAGE 保持 `%(ext)s` 不强制写死 `.mp4`）；暂不启用停录后自动转封装 MP4。
> 2. **规范留档**：本文件落盘保存于 `specs/live_stream_design.md`，作为后续演进与维护依据。
> 3. **本期实施范围**：一次性推进 **阶段一（前端直播识别与防误过滤）+ 阶段二（本地网关任务状态、实时进度、优雅停录与前端任务视图）**。
> 4. **暂缓项**：定时停录、`--live-from-start`（从头录制）、`--wait-for-video`（未开播等待）、停录后转 MP4 等高级录制选项暂不纳入本期实现，后续按需叠加。

---

## 一、现状诊断与根因定位

结合源码审阅与历史演进记录（早期 `v3.0~v5.2` 曾用 `!text.includes('#EXT-X-ENDLIST')` 粗暴判直播，后因误报移除，但 CSS `.mh-tag-live` 仍残留在 [MediaHunter.user.js](file:///d:/02软件/CodeMe/MediaHunter/MediaHunter.user.js#L220)），当前系统存在 **四大断层、十余处具体缺陷**：

### 1.1 前端识别与过滤断层（`MediaHunter.user.js`）

| 编号 | 所在位置 | 现状问题 | 对直播流造成的后果 |
| :--- | :--- | :--- | :--- |
| F1 | `parseM3u8()` [L649-L715](file:///d:/02软件/CodeMe/MediaHunter/MediaHunter.user.js#L649-L715) | 未检查 `#EXT-X-ENDLIST`、`#EXT-X-PLAYLIST-TYPE`、`#EXT-X-MEDIA-SEQUENCE`、LL-HLS 标签；直接累加滑动窗口内的 `#EXTINF` | 直播 m3u8 被误判为 **18s/30s 的点播短视频**，并被 `PARSED_MANIFEST_KEYS` 锁死，后续折叠/分辨率反向同步全错 |
| F2 | `parseMpd()` [L728-L774](file:///d:/02软件/CodeMe/MediaHunter/MediaHunter.user.js#L728-L774) | 未读取 `<MPD type="dynamic">`、`minimumUpdatePeriod`、`timeShiftBufferDepth`、`availabilityStartTime` | DASH 直播只拿到 `duration: 0`，无 `isLive` 标识 |
| F3 | `XHR` Hook [L1462](file:///d:/02软件/CodeMe/MediaHunter/MediaHunter.user.js#L1462) | 硬性限制 `if (this.readyState !== 4) return;` | HTTP-FLV 等永不结束的 Chunked 长连接永远停在 `readyState === 3`，**彻底漏抓** |
| F4 | `checkNetworkResource()` [L1757](file:///d:/02软件/CodeMe/MediaHunter/MediaHunter.user.js#L1757) | 无后缀时 `ext` 取 `format.type.split('/')[1]`，`video/x-flv` 变成 `'x-flv'` | 无法命中 `isStream` 与 `getRenderableMedia()` 中的 `'flv'` 白名单，遭到过滤或折叠 |
| F5 | `probeMediaMetadata()` [L600-L636](file:///d:/02软件/CodeMe/MediaHunter/MediaHunter.user.js#L600-L636) 与 `checkShouldDrop()` [L834-L856](file:///d:/02软件/CodeMe/MediaHunter/MediaHunter.user.js#L834-L856) | 对 FLV 直播强行创建 `<video>` 探测（原生必败 `onerror`），且无时长+无分辨率直接丢弃 | **直播 FLV 即使被抓到也会被丢弃**；二次请求还可能挤掉单连接鉴权 Token |
| F6 | `scanDOM()` [L1095](file:///d:/02软件/CodeMe/MediaHunter/MediaHunter.user.js#L1095) / [L1173](file:///d:/02软件/CodeMe/MediaHunter/MediaHunter.user.js#L1173) / [L1220](file:///d:/02软件/CodeMe/MediaHunter/MediaHunter.user.js#L1220) 与 `play` Hook [L1591](file:///d:/02软件/CodeMe/MediaHunter/MediaHunter.user.js#L1591) | `isFinite(el.duration)` 为 `false` 时统一归 `0`，丢掉了 `Infinity` | 错失浏览器 `<video>` 对 HLS/DASH/MSE 直播最权威的原生信号，且 `ACTIVE_VIDEO_INFO` 与 `syncDomRes()` 全面失效 |
| F7 | `INTERCEPTED_TEXTS` 缓存 [L481-L484](file:///d:/02软件/CodeMe/MediaHunter/MediaHunter.user.js#L481-L484) | 一旦命中缓存就永不重新拉取清单 | 无法做 `MEDIA-SEQUENCE` 递增 / 分片增长的二次动态确认，重试时读到过期清单 |
| F8 | `YTDLP_SUPPORTED_SITES` [L186-L188](file:///d:/02软件/CodeMe/MediaHunter/MediaHunter.user.js#L186-L188) | 缺少 `twitch.tv`、`kick.com`、`stripchat.com`、`sooplive.co.kr`、`afreecatv.com`、`bigo.tv`、`twitcasting.tv`、`showroom-live.com` | 常见原生直播站点无法弹出 `.PAGE` 通道 |
| F9 | `buildYtDlpArgs()` [L2095-L2129](file:///d:/02软件/CodeMe/MediaHunter/MediaHunter.user.js#L2095-L2129) 与 `renderCards()` [L2193-L2198](file:///d:/02软件/CodeMe/MediaHunter/MediaHunter.user.js#L2193-L2198) | MPD 写死 `.mp4`；文件名模板缺时间戳；无直播专属参数 | 异常停录会导致 MP4 缺 `moov atom` 报废；同一房间两次录制因 `%(id)s` 相同冲突覆盖或跳过 |

### 1.2 进度反馈断层（`Worker.ps1`）

- [Worker.ps1](file:///d:/02软件/CodeMe/MediaHunter/Worker.ps1#L202-L206) 与 [L218-L222](file:///d:/02软件/CodeMe/MediaHunter/Worker.ps1#L218-L222) 仅识别 `\[download\]\s+([\d\.]+)%`。
- 直播流下 `yt-dlp` 调用 `ffmpeg` 输出 `frame=... size=... time=00:12:34.56 bitrate=... speed=1.0x`，或 `hlsnative` 输出无百分比的 `[download] 12.3MiB at 1.2MiB/s (00:05:12) (frag 42/...)`。**Toast 进度条会永久卡死在 `下载中... 0%`**。

### 1.3 生命周期与停录断层（`Server.ps1` / `Worker.ps1`）

- **无任务注册与状态查询**：`Server.ps1` 仅支持无状态 `POST /`，拉起 `Worker.ps1` 后彻底失联，既不返回 `taskId`，也无 `/tasks` / `/stop` 路由。
- **无优雅停录机制**：直播是无界流，用户点击“下载”后完全无法在面板或通知中停止录制；若强杀 `yt-dlp.exe`（PyInstaller onefile 引导器），会让子进程 `ffmpeg.exe` 变孤儿继续占用磁盘。
- **无主动停录退出语义**：当前只要 `$exitCode -ne 0`，一律弹“下载失败”并写入 `logs/`。

### 1.4 引擎配置冲突（`yt-dlp.conf`）

> 已通过 `yt-dlp.exe --help` 实证：运行期自动加载的是根目录 [yt-dlp.conf](file:///d:/02软件/CodeMe/MediaHunter/yt-dlp.conf)（portable config），`local_conf/yt-dlp.conf` 仅为个人备份文件。

- `--limit-rate 5M`：高码率 4K60 直播追帧时可能滞后断流（直播任务由 `Worker.ps1` 追加 `--limit-rate 100M` 覆盖；实测 `yt-dlp` 不支持 `--no-limit-rate` 或 `0`）。
- `--embed-metadata`：直接用于 `.ts` 封装或异常中止时易触发后处理告警/失败（直播任务追加 `--no-embed-metadata` 覆盖）。
- `--verbose`：长时直播输出海量 debug 行，通过 `MAX_LOG_LINES = 500` + `--progress-delta 1` 控制内存与事件开销。

> [!NOTE]
> **范围边界（明确不覆盖）**：WebRTC（`webrtc://` / `WHEP`）、DRM 加密直播（Widevine / PlayReady / FairPlay）、以及私有隐写协议，底层 `yt-dlp` / FFmpeg 无法直接下载，维持项目纯净通用定位，不强行逆向适配。

---

## 二、总体目标架构

```mermaid
flowchart TD
    subgraph Browser["浏览器前端 (MediaHunter.user.js v8.4.0)"]
        A1["Fetch / XHR (含 readyState 2/3 快路径)"] --> B["统一直播识别与评分引擎"]
        A2["Manifest 动态解析 (HLS / DASH)"] --> B
        A3["DOM / play() Infinity & seekable 信号"] --> B
        A4["YTDLP 原生直播站点匹配"] --> B
        B --> C["状态层 (豁免丢弃 / LIVE 合并 / 反向分辨率同步)"]
        C --> D1["资源视图 (LIVE 徽章 + 录制按钮)"]
        D2["任务视图 (活跃录制列表 / 时长 / 体积 / 停止)"]
    end

    subgraph Local["本地网关与执行层 (PowerShell 5.1 兼容 + UTF-8 BOM)"]
        S["Server.ps1 v2.0 (127.0.0.1:23333, 仅 POST)"]
        R["runtime/tasks/ 状态与控制文件"]
        W["Worker.ps1 v2.0 (独立进程 + 进程树停录)"]
        Y["yt-dlp.exe (2026.12.12) + yt-dlp.conf"]
        F["FFmpeg (流式原生容器 .ts / .flv 录制)"]
    end

    D1 -->|"POST / (或 /start)"| S
    D2 -->|"POST /tasks (按需轮询)"| S
    D2 -->|"POST /stop (taskId)"| S
    S -->|"读写原子 JSON / .stop 文件"| R
    S -->|"Base64 异步派生"| W
    W <-->|"心跳更新 / 检测 .stop"| R
    W -->|"白名单覆盖直播参数 + 拉起"| Y
    Y -->|"HLS / DASH / FLV / Extractor"| F
    W -->|"indeterminate 进度 / 完成 / 已停止"| T["Windows WinRT Toast 通知中心"]
```

**核心设计原则**：
1. **零新增外部运行时**：沿用现有 PowerShell 5.1 + `yt-dlp.exe` + `ffmpeg.exe` 栈，不引入常驻守护进程。
2. **文件态解耦**：活跃任务与停止指令通过 `runtime/tasks/` 下的原子 JSON 文件与 `.stop` 标志文件协调——即使 `Server.ps1` 重启、浏览器切页或关闭标签页，录制任务仍可安全恢复接管与停止。
3. **默认流原生容器 + 双层停录**：直播保持流原生容器（HLS 使用 `--hls-use-mpegts` 输出 `.ts`，FLV/MPD/PAGE 保留 `%(ext)s`），停录优先发送优雅中断信号，超时再按进程树兜底回收。
4. **保持极简安全边界**：所有新增本地 API 仍只接受 `POST` JSON（`GET`/`OPTIONS` 继续返回 `405`），新增 `mode` 与 `dedupKey` 字段走严格白名单校验，不放开任意命令行拼接。

---

## 三、模块一：前端直播识别与数据模型设计

### 3.1 统一数据字段扩展

在 `mediaItem` 中新增以下可选字段（向后兼容点播逻辑）：

```js
{
    // ...既有字段保留...
    isLive: false,           // boolean: 确认为直播流
    liveConfidence: 'none',  // 'none' | 'low' | 'medium' | 'high'
    liveReason: '',          // 诊断原因，如 'hls-event' / 'hls-rolling' / 'dash-dynamic' / 'http-flv' / 'dom-infinity' / 'site-live-page'
    liveSeq: null,           // number | null: 最近一次解析到的 #EXT-X-MEDIA-SEQUENCE，用于二次动态确认
    liveFragCount: 0,        // number: 最近一次分片数
    livePlaylistType: '',    // 'VOD' | 'EVENT' | ''
    liveProtocol: ''         // 'hls' | 'dash' | 'flv' | 'page' | ''
}
```

在 `ACTIVE_VIDEO_INFO` 中新增 `isLive: false`：当主播放器 `el.duration === Infinity` 时，不再直接丢弃，而是更新为 `{ isLive: true, duration: Infinity, width, height, updatedAt }`。

### 3.2 五路分层直播识别策略（避免历史误报回归）

#### (1) HLS (`.m3u8`) 多信号判定 — `parseM3u8()`
严禁回到早期 `!text.includes('#EXT-X-ENDLIST')` 一刀切逻辑，改用确定性 + 动态复查规则：

| 优先级 | 判定条件 | 结论 |
| :--- | :--- | :--- |
| 1 | 命中 `#EXT-X-STREAM-INF`（Master Playlist） | 展开最佳 Variant 子清单并透传子清单返回的 `isLive` / `liveConfidence` / `liveReason` |
| 2 | 含 `#EXT-X-ENDLIST` 或 `#EXT-X-PLAYLIST-TYPE:VOD` | 明确**点播**（`isLive: false`） |
| 3 | 含 `#EXT-X-PLAYLIST-TYPE:EVENT` 且无 `ENDLIST` | **高置信度直播**（`hls-event`） |
| 4 | 含 LL-HLS 标签：`#EXT-X-PART-INF`、`#EXT-X-PART:`、`#EXT-X-SERVER-CONTROL`、`#EXT-X-PRELOAD-HINT` 且无 `ENDLIST` | **高置信度直播**（`hls-ll`） |
| 5 | 无 `ENDLIST`、`hasSegments === true`，且存在 `#EXT-X-MEDIA-SEQUENCE:`（值 > 0）或分片总时长 `<= 120s` 且分片数 `<= 30` | **中置信度直播**（`hls-rolling-candidate`），触发一次延迟动态复查（绕过 `INTERCEPTED_TEXTS` 缓存，间隔 `clamp(targetDuration, 4s, 12s)`） |
| 6 | 动态复查确认：`nextSeq > prevSeq` 或 `nextDuration > prevDuration` 或首片 URI 发生滑动 | 升级为 **高置信度直播**（`hls-rolling-confirmed`），`duration` 归 `0` |
| 7 | 动态复查无变化且无滚动特征（如静态漏写 `ENDLIST` 的长点播列表，总时长 `> 600s` 或分片数 `> 100`） | 降级为**点播**（`isLive: false`），保留累加 `duration` |

- **缓存策略**：`requestText(url, bypassCache = false)` 支持绕过 `INTERCEPTED_TEXTS`；被判定为 `isLive` 或 `rolling-candidate` 的清单不复用旧缓存。
- **避免打扰直播源**：当 `isLive === true` 时，`parseM3u8()` 跳过 `fetchFirstTs()` 首片探测，优先依赖 Master 清单 `RESOLUTION` 标签与 DOM `<video>` 反向同步。
- **duration 语义**：确认 `isLive === true` 后，`duration` 统一置为 `0`。

#### (2) DASH (`.mpd`) 标准判定 — `parseMpd()`
读取根节点 `<MPD>` 属性：
- `type.toLowerCase() === 'dynamic'` → **高置信度直播**（`dash-dynamic`），`duration` 置 `0`。
- 缺少 `mediaPresentationDuration` 且同时存在 `minimumUpdatePeriod` 或 `timeShiftBufferDepth`（非 `static`） → **高置信度直播**（`dash-update-period`）。
- `type.toLowerCase() === 'static'` → 明确点播（`isLive: false`）。

#### (3) HTTP-FLV / 持续性直连流 — `detectFormat()` + `XHR` Hook
1. **修复 MIME → 扩展名归一化**：增加 `MIME_EXT_MAP`：
   - `video/x-flv` / `video/flv` / `flv-application/octet-stream` → `ext: 'flv'`
   - `application/vnd.apple.mpegurl` / `application/x-mpegurl` / `audio/mpegurl` → `ext: 'm3u8'`
   - `application/dash+xml` → `ext: 'mpd'`
2. **修复 XHR 永不回调**：在 `xhrProto.send` 的 `readystatechange` 监听器中增加 **`readyState === 2` 或 `readyState === 3` 早期快路径**（`curMeta.earlyReported` 防重，绝不读取长连接的 `responseText`）。
3. **FLV 直播判定与防二次抢流**：
   - 若 `ext === 'flv'` 且无有效 `Content-Length`（Chunked 或 `0`），结合 URL 直播特征或 `ACTIVE_VIDEO_INFO.isLive === true` → `isLive: true`（`http-flv`）。
   - 对 `ext === 'flv'` 且 `isLive === true` 的条目：跳过 `probeMediaMetadata()` 与 `scheduleDurationRetry()`。
4. **魔数透视**：`sniffStreamSignature()` 增加前 4 字节 `FLV\x01`（`0x46 0x4C 0x56 0x01`）识别，命中后加入 `FORCE_FLV_URLS`。

#### (4) DOM `<video>` 播放器信号 — `scanDOM()` / `play` Hook / `syncDomRes()`
- 识别 `el.duration === Infinity`（区分于 `isNaN(el.duration)`）。
- `updateActiveVideoInfo(duration, width, height, fromIframe, isLive)` 支持直播状态同步，跨 iframe `MH_SYNC_DOM_RES` 支持 `isLive` 布尔字段校验。
- `syncDomRes()` 在主播放器为直播且仅存在 1 条直播候选（或未测时长的 `m3u8/mpd/flv` 候选）时反向同步真实分辨率。

#### (5) 原生站点直播间通道 — `YTDLP_SUPPORTED_SITES`
- 补全缺失的主流直播域名：`twitch.tv`、`kick.com`、`stripchat.com`、`sooplive.co.kr`、`afreecatv.com`、`bigo.tv`、`twitcasting.tv`、`showroom-live.com`。
- 新增轻量 `isLikelyLivePage(url)` 匹配规则，为直播间 `.PAGE` 卡片标记 `isLive: true`、`liveConfidence: 'medium'`、`liveReason: 'site-live-page'`。

### 3.3 过滤、合并、折叠与排序规则

| 函数 | 改造内容 |
| :--- | :--- |
| `checkShouldDrop(m)` | `if (m.isLive) return false;` |
| `addMedia(media)` | 按置信度合并 `isLive` / `liveConfidence` / `liveReason`；升级直播时清空 `duration = 0`；复跑 `checkShouldDrop` |
| `getRenderableMedia()` | 无条件保留 `m.isLive === true` |
| `partitionDisplayMedia()` | `ACTIVE_VIDEO_INFO.isLive === true` 时保留 `m.isLive` / `m.isPageUrl` / 未测时长的 `m3u8/mpd/flv` 在 `primaryList` |
| `sortMediaList()` | 组内 `isLive === true` 优先于非直播，其次按分辨率降序 |
| `scheduleDurationRetry()` | 直播条目跳过普通时长重试；`rolling-candidate` 执行一次绕缓存动态复查 |

---

## 四、模块二：前后端通信与任务文件状态契约

### 4.1 网关路由设计（`Server.ps1 v2.0`）

维持**仅放行 `POST`**、对 `GET` / `OPTIONS` 返回 `405` 的无跨域安全模型：

| 路径 | 用途 | 请求体（JSON） | 响应体（JSON） |
| :--- | :--- | :--- | :--- |
| `POST /` 或 `POST /start` | 创建下载/录制任务（兼容旧载荷） | `{ title, cmdArgs, mode?, dedupKey? }` | `200`: `{ status: "ok", taskId, mode }`；同 `dedupKey` 正在录制返回 `409`: `{ status: "duplicate", taskId, message }` |
| `POST /tasks` | 查询活跃与近期结束任务（默认保留结束 5 分钟内） | `{}` | `200`: `{ status: "ok", tasks: [TaskSnapshot...] }` |
| `POST /stop` | 请求优雅停止指定任务 | `{ taskId, reason?: "user" }` | `200`: `{ status: "stopping", taskId }`；不存在或已结束返回 `404` |

**安全校验约束**：
1. `taskId` 严格匹配 `^mh_(dl|live)_[0-9a-f]{8}$`，杜绝路径穿越。
2. `mode` 仅接受 `'auto' | 'vod' | 'live'`，非法值回落 `'auto'`。
3. 危险参数黑名单保留 `--exec`、`--postprocessor-args`、`--config-location`、`--cookies-from-browser`、`--netrc`，并补充拦截 `--downloader`、`--downloader-args`。

### 4.2 持久化任务状态目录 `runtime/tasks/`（加入 `.gitignore`）

- `runtime/tasks/<taskId>.json`：原子写入（先写 `.tmp` 再 `Move-Item` / 覆盖替换）。
- `runtime/tasks/<taskId>.stop`：停止控制文件，`{"reason":"user","ts":"..."}`。
- 僵尸任务自愈：`POST /tasks` 与 `POST /start` 检查活跃任务 `workerPid` 是否存活，进程已退出的自动修正为 `failed`；结束超过 5 分钟的状态文件自动清理。
- 重复录制防呆：同 `dedupKey` 且处于 `starting` / `waiting` / `recording` 的任务返回 `409`。

```mermaid
stateDiagram-v2
    [*] --> starting: 创建任务
    starting --> waiting: 命中 Waiting for video
    waiting --> recording: 直播开始输出
    waiting --> stopped: 用户停止
    starting --> downloading: 点播百分比进度
    starting --> recording: 直播特征命中
    downloading --> recording: 动态识别为直播流
    recording --> stopping: 检测到 .stop
    recording --> postprocess: 主播下播自然结束
    stopping --> postprocess: 进程优雅退出
    postprocess --> completed: 正常结束
    postprocess --> stopped: 主动停录保存成功
    starting --> failed: 启动/鉴权/网络错误
    downloading --> failed: 非0退出
    recording --> failed: 异常崩溃且无有效落盘
    waiting --> failed: 异常错误
```

---

## 五、模块三：Worker 录制执行、进度解析与优雅停录

### 5.1 直播参数组装（保持流原生容器）

- **前端 `buildYtDlpArgs()`**：
  - 直播 `m3u8` / `mpd` / `flv` / `PAGE` 均使用 `%(ext)s`（**不再对直播 MPD 写死 `.mp4`**）。
  - 直播文件名模板附带时间戳（或由 `Worker.ps1` 注入 `yyyyMMdd_HHmmss`），避免同房间重复录制冲突。
  - Alt+复制命令直接携带 `--hls-use-mpegts`（针对 HLS 直播），终端粘贴即可稳健录制。
- **后端 `Worker.ps1`**（当 `mode === 'live'` 时自动追加）：
  - `--limit-rate 100M`（覆盖 `yt-dlp.conf` 的 `5M` 限速；实测 `yt-dlp 2026.12.12` 不支持 `--no-limit-rate` 且要求值为正数）
  - `--no-embed-metadata`（避免流式容器/中断时后处理异常）
  - `--hls-use-mpegts`（HLS 直播流式 `.ts` 封装）
  - `--progress-delta 1` 与 `--downloader-args "ffmpeg:-stats_period 1"`（降低输出频率）
  - `--fragment-retries 20 --retry-sleep fragment:exp=1:15`（瞬时抖动退避重连）

> 若 `mode === 'auto'`（例如 `.PAGE` 通道前端未能提前确认是否直播），`Worker.ps1` 启动后一旦在输出中捕获 `ffmpeg` `time=` 行或无百分比分片流，自动将任务状态切换为 `mode = 'live'` 并更新 Toast 样式！

### 5.2 进度与状态正则解析

`Worker.ps1` 封装 `Parse-YtDlpLine($line)`：
1. **点播百分比**：`\[download\]\s+([\d\.]+)%`
2. **`hlsnative` / `dashsegments` 无百分比进度**：
   `\[download\]\s+([\d\.]+\s*[KMGTP]?i?B)\s+at\s+([\d\.]+\s*[KMGTP]?i?B/s|Unknown B/s)\s*\((\d{2}:\d{2}(?::\d{2})?)\)(?:\s*\(frag\s+(\d+)(?:/(\d+))?\))?`
3. **`ffmpeg` 统计行**：匹配 `time=`、`size=`、`bitrate=`、`speed=`
4. **生命周期状态**：`Waiting for video`、`[Merger]` / `[VideoRemuxer]` / `[Fixup`、`Destination:\s+(.+)`

**WinRT Toast 适配**：
- 直播模式重发一次相同 `Tag` 的 Toast XML，`<progress value="indeterminate" .../>`，文案节流刷新为 `录制中 00:12:34 | 412.5MiB | 4.2MiB/s`。
- 主动停录成功时弹 **`录制已停止（已保存）`**，不写错误日志。

### 5.3 Windows 进程树优雅停录机制

因 `yt-dlp.exe` 为 PyInstaller `--onefile` 打包程序（运行时会派生 Python 子进程与 `ffmpeg.exe` 孙进程），采用：
1. **独立隐藏控制台组启动**（按实测结论选用最优信号发送方式）。
2. **第一阶段（最长等待 `8` 秒）**：发送控制台中断信号（`CTRL_C_EVENT` 或 `CTRL_BREAK_EVENT`）通知 `yt-dlp` / `ffmpeg` 刷写文件尾并正常退出。
3. **第二阶段（兜底清理）**：超时仍未退出时执行 `taskkill.exe /T /F /PID $ytdlpPid` 递归回收整棵进程树，杜绝孤儿 `ffmpeg.exe` 残留。
4. **产物有效性校验**：主动停录场景下，若已记录产物文件且体积 `> 0`（或输出目录检测到大于 0 的对应 `.part`/原生文件），则标记为 `stopped`（已保存）而非 `failed`。

---

## 六、极简交互设计（v8.5.0 演进：Win11 通知中心全托管）

> **2026-12-22 交互优化决策**：移除前端内部「任务面板」、Header「任务」按钮、红点角标与 `/tasks` 轮询，回归极简纯净理念；**所有下载/录制进度与「停止」操作统一回归 Windows 11 右侧系统通知中心**：
> - **前端面板**：直播卡片保持 `.mh-tag-live` 红色 `LIVE` 徽章与「录制」按钮；点击成功（`200`）后变绿 `600ms` 自动收起面板（`409` 防重复提示「已录」），零后台轮询。
> - **协议回调链路**：实测 Win11 通知中心调用的 WinRT `Launcher.LaunchUriAsync` 会静默拒绝 `wscript.exe` / `powershell.exe` 脚本宿主（返回 `False`），必须注册原生 `.exe`。因此由 `Server.ps1 v2.2` 启动时通过系统内置 `csc.exe` 幂等编译无窗口微型程序 `StopTask.exe`（源码 `StopTask.cs`），并注册当前用户级 `HKCU:\Software\Classes\mediahunter`（无需管理员权限）。`StopTask.exe` 使用白名单正则 `^mediahunter://stop/?\?taskId=(mh_(?:dl|live)_[0-9a-f]{8})/?$` 校验（兼容 Win11 Shell 自动在 `?` 前补 `/`），零延迟原子写入 `runtime\tasks\<taskId>.stop`，即使网关未运行也能停录。
> - **通知中心闭环**：实测 Win11 通知中心默认将所有历史通知的 `<actions>` 折叠于 `∨` 箭头下（`scenario="reminder"` 同样折叠，且系统无强制展开设置），因此进行中通知第一行提示 `录制中（点 ∨ 展开停止）` / `下载中（点 ∨ 展开停止）` 并附带 `<action content="停止录制" / "停止下载" activationType="protocol"/>`；点击后不再发送中间过渡通知，收尾完成后直接弹出「录制停止（已保存）」/「下载已停止」（保留 `6` 小时）。

---

## 七、分阶段实施清单（本期：阶段一 + 阶段二）

- **阶段一**：改造 [MediaHunter.user.js](file:///d:/02软件/CodeMe/MediaHunter/MediaHunter.user.js)（直播识别、防误过滤、原生站点扩展、`LIVE` 徽章、流原生容器参数模板）。
- **阶段二**：
  - 改造 [Server.ps1](file:///d:/02软件/CodeMe/MediaHunter/Server.ps1)（升至 `v2.0`，UTF-8 with BOM，PS 5.1 语法）：路由 `/start`（兼容 `/`）、`/tasks`、`stop`，防重与僵尸自愈。
  - 改造 [Worker.ps1](file:///d:/02软件/CodeMe/MediaHunter/Worker.ps1)（升至 `v2.0`，UTF-8 with BOM，PS 5.1 语法）：状态心跳、`.stop` 侦听、直播参数覆盖、四类进度解析、`indeterminate` Toast、双阶段优雅停录。
  - 改造 [MediaHunter.user.js](file:///d:/02软件/CodeMe/MediaHunter/MediaHunter.user.js)（升至 `v8.4.0`）：Header `任务` 视图、按需轮询、`停止` 交互、`409` 重复录制提示。
  - 更新 [.gitignore](file:///d:/02软件/CodeMe/MediaHunter/.gitignore)：加入 `runtime/`。
  - 同步更新 [contexts/context.md](file:///d:/02软件/CodeMe/MediaHunter/contexts/context.md) 与 [readme.md](file:///d:/02软件/CodeMe/MediaHunter/readme.md)。
- **后续阶段三（暂缓）**：定时停录、`--live-from-start`、`--wait-for-video`、停录后转 MP4、Job Object 绑定、可选 `X-MH-Token` 本机令牌。

---

## 八、前置实测记录与验收测试矩阵

> **前置实测结论（2026-12-22，Windows PowerShell 5.1.22621.6133 + yt-dlp 2026.12.12 + ffmpeg 8.1）**：
> 1. **输出流与节流**：模拟本地滚动 HLS 直播实测，`--downloader-args "ffmpeg:-stats_period 1"` 生效，`ffmpeg` 每秒向 `stderr` 逐行输出 `frame= ... size= ... time=00:00:xx.xx bitrate= ... speed= ...`。
> 2. **隐藏窗口优雅停录**：在 `powershell.exe -WindowStyle Hidden` 下调用 `FreeConsole` → `AttachConsole(ytdlpPid)` → `SetConsoleCtrlHandler(IntPtr.Zero, true)` → `GenerateConsoleCtrlEvent(0, 0)`（`CTRL_C_EVENT`），实测 **`SendRes=OK Exited=True RC=0 FFmpegLeft=0`**，零孤儿 `ffmpeg` 残留，且产物经 `ffprobe` 校验为完整 `format_name=mpegts`（同步字节 `0x47`）。
> 3. **真实容器扩展名校正**：虽然 `Output #0, mpegts`，但 `yt-dlp` 使用 `-o "...%(ext)s"` 时仍将文件命名为 `*.mp4` / `*.mp4.part`。因此 `Worker.ps1` 需解析 `Output #0, <muxer>`，在任务收尾时将内部为 `mpegts` 的 `.mp4` / `.mp4.part` 无损重命名为 `.ts`（同理 `flv` → `.flv`、`matroska` → `.mkv`），落实“流原生容器”决策。
> 4. **限速覆盖参数坑位**：实测 `yt-dlp 2026.12.12` 不存在 `--no-limit-rate` 且 `--limit-rate 0` 报错，因此直播任务统一使用 `--limit-rate 100M` 覆盖 `yt-dlp.conf` 的 `5M` 限速。
> 5. **`Worker.ps1 v2.0` 端到端实测通过**：模拟 HLS 滚动直播 → 6s 后 `runtime/tasks/<taskId>.json` 状态为 `recording`（`elapsedSec: 4`, `sizeText: "171KiB"`, `speedText: "1.59x"`, `bitrateText: "287.7kbits/s"`） → 写入 `.stop` → 优雅退出（`RC=0`），终态 `stopped`（`stopReason: "user"`），产物无损修正为 `.ts`（`253236 bytes`, `ffprobe: format_name=mpegts; duration=6.866667`），`FFMPEG LEFT=0`，`NEW ERROR LOGS=0`。
> 6. **真实直播日志排查结论（2026-12-22 19:28~19:35）**：
>    - `mh_live_633b063e`（斗鱼 `.PAGE`）：`yt-dlp 2026.12.12` 内置 `DouyuTV` 提取器报错 `Unable to extract room id`（上游过期，非 MediaHunter 问题；直链 FLV 通道可绕过）。
>    - `mh_live_dd29bdca`（斗鱼 FLV）：走全局代理 `socks5://127.0.0.1:10808` 导致 `58KiB/s` 并被 CDN 掐断 `curl (56)`（建议对国内直播 CDN 设代理直连）。
>    - `mh_live_9f65818d`（AcFun FLV 主动停录误报失败）：根因为 PyInstaller 版 `yt-dlp` 管道输出固定为 **GBK/CP936**（忽略 `PYTHONUTF8=1` 与 `--encoding utf-8`），导致 UTF-8 解码中文路径变乱码失配；`Worker.ps1 v2.1` 已改为 `[System.Text.Encoding]::Default` 解码 + 按唯一时间戳兜底定位 + 相对 `temp:` 基于 `home:` 解析 + 直播主动停录自动从 `temp` 搬迁至 `home`。

| 场景分类 | 测试用例 | 预期结果 |
| :--- | :--- | :--- |
| HLS 直播识别 | 标准滚动 m3u8（无 `ENDLIST`） | 经动态复查升级为 `isLive: true`，显示红色 `LIVE`，不误显示为 `0:18`，不调 `fetchFirstTs()` |
| HLS 误报防回归 | 静态长 m3u8（漏写 `ENDLIST`，120+ 分片且序列不变） | 不误判为 `LIVE`，正常显示累加点播时长 |
| HLS Master | Master 套嵌直播子清单 | 递归取最佳码率子清单后准确透传 `isLive: true` 与 `RESOLUTION` |
| DASH 直播 | `<MPD type="dynamic">` 清单 | 识别为 `isLive: true`（`dash-dynamic`），不丢弃、不强写 `.mp4` |
| HTTP-FLV 直播 | Chunked `video/x-flv`（XHR 长连接） | 在 `readyState === 2/3` 即刻捕获，`ext` 归一为 `flv`，不触发 `probeMediaMetadata()`，不被丢弃 |
| DOM MSE 直播 | `<video src="blob:...">` 且 `duration === Infinity` | `ACTIVE_VIDEO_INFO.isLive` 置真，主直播流不被折叠，唯一候选成功反向同步分辨率 |
| 原生直播站点 | Twitch / Kick / B站直播 / 斗鱼 / 虎牙 / YouTube Live | 均弹出 `.PAGE` 卡片并标记直播提示 |
| 重复录制拦截 | 对正在录制的同一房间再次点录制 | 网关返回 `409`，不启动第二个重复进程 |
| 进度实时更新 | 录制本地模拟 HLS 直播 | Toast 不再卡 `0%`；任务视图正常刷新已录时长/体积/速率 |
| 优雅停录与切页 | 录制中调 `/stop` | 优雅退出无残留 `ffmpeg.exe`，`.ts` 产物可播放且不写错误日志 |
| 异常退出归档 | 无效 URL / 404 | 正常归档至 `logs/` 并弹「下载失败」，不与主动停录混淆 |
