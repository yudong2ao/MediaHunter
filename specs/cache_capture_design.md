# MediaHunter（媒体猎手）通用媒体缓存捕捉设计方案

> **状态**：已实施（2026-12-26，阶段一完成并迭代至 `v9.5.2`）
> **基线版本**：前端 [MediaHunter.user.js](file:///d:/02软件/CodeMe/MediaHunter/MediaHunter.user.js) `v8.7.2` → 当前 **`v9.5.2`** ｜ 网关 [Server.ps1](file:///d:/02软件/CodeMe/MediaHunter/Server.ps1) `v2.2` → 当前 **`v2.10`** ｜ 协议助手 [StopTask.cs](file:///d:/02软件/CodeMe/MediaHunter/StopTask.cs) 新增 `cache_merge` ｜ 执行器 [Worker.ps1](file:///d:/02软件/CodeMe/MediaHunter/Worker.ps1) `v2.2` → 当前 **`v2.6`**
> **参考对象**：[media-source-extract.user.js](file:///d:/02软件/CodeMe/MediaHunter/media-source-extract.user.js) (`v0.8.2`)、猫抓（`xifangczy/cat-catch`）缓存捕捉、`StreamRecorder`（fMP4 init + media segment 思路）
>
> **已确认决策（2026-12-23）**：
> 1. **实施范围**：本期落地 **阶段一**（MSE 无损捕获 + 本地流式写盘 + `ffmpeg` 无损合并）。
> 2. **默认行为**：空闲态仅保留极小 `Init Segment`（~KB），手动点击面板底部「缓存捕捉」后才开始捕获与落盘，平时零大内存与零磁盘开销。
> 3. **规范留档**：本文件落盘保存于 `specs/cache_capture_design.md`，作为后续阶段二演进依据。
> 4. **未连本地服务时**：直接提示「请先启动本地服务」（不做浏览器本地 `Blob` 导出降级，保持精简）。

> **补充演进决策（2026-12-25，`v9.0.0`）**：
> - 因 Chromium `Deferred Media Loading` 会挂起未激活的后台新标签页，**取消 `GM_openInTab` 新开标签页方案**，回归**当前页刷新捕捉**（需同时观看由用户自行复制标签页 `1X` 观看；新页通过 `GM_*Value` 自动感知他页活跃状态防止重复捕捉）。
> - **默认 `极速` 与后台抗节流**：默认启用 **「极速」双引擎（连续缓冲区间贴尾推进 + `6X` 静音兜底）**，仅在包含 `currentTime` 的连续 `TimeRanges` 区间内推进并保留 `12s` 重叠；**移除前端边收边猜的 `tfdt` 假缺段误报与降速逻辑**，改由 `Worker.ps1 v2.6` 在有序合并成品上以 `ffprobe` 校验真实关键帧间隔（`> 15s` 才在完成通知中提示疑似缺段）；`v9.5.0` 新增 `Blob` Web Worker 定时器（含 CSP 自动回退 `setInterval`）驱动贴尾推进与刷盘，并挂载 `<video>` `timeupdate` 事件协同推进、扩充 `click`/`keydown` 唤醒 `30Hz`（`gain=0.0005`）保活 `AudioContext`。
> - **`v9.2.2` / `Worker.ps1 v2.5` 根治抢跑乱序**：默认静音兜底倍速提升至 **`6X`**；并在 `Worker.ps1` `cache_mux` 合并前新增纯字节级 **`Sort-Fmp4FragmentsByTfdt`**（仅在检出 `tfdt` 倒退或重复时触发，零重编码），把 `[0~3s] → [384~390s] → [3~384s] → [390~849s]` 自动重排去重为严格有序的 `[0~849s]` 再交由 `ffmpeg` 无损合并。

---

## 一、目标与适用边界

### 1.1 要解决的问题
当常规手段（`fetch`/`XHR`、文本正则、清单解析、`yt-dlp` 原生提取）实在无法嗅探到可用下载链接时——例如自定义协议/私有分片拉流、JS 层解密后再喂入解码器、纯 `blob:` 源无可用直链等——通过 **MSE `SourceBuffer` 无损字节流拦截**，将原始分片实时流式落盘到本地 `MediaHunter` 网关，再由现有 `ffmpeg` 无损合并为标准 `.mp4` / `.mkv`。

### 1.2 明确不覆盖的边界
- **DRM / EME 加密流**（Widevine / PlayReady / FairPlay）：仅能拿到密文无法播放（阶段二可补充主动提示）。
- **WebRTC 实时流**：不属于媒体缓存机制，不在本期范围内。

---

## 二、参考脚本拆解与取舍

| 维度 | [media-source-extract.user.js](file:///d:/02软件/CodeMe/MediaHunter/media-source-extract.user.js) 特点 | MediaHunter 取舍 |
| :--- | :--- | :--- |
| **捕获入口** | Hook `addSourceBuffer`、`appendBuffer`、`endOfStream` | 保留核心思路，补充**深拷贝 `ArrayBuffer`/`TypedArray` 视图**、`changeType` 与 `Init Segment` 独立保存 |
| **完整性** | 无 `init segment` 保护、无去重、无切码率隔离；阻塞式 `alert()`/`confirm()` | 增加 **ISO BMFF/WebM 容器头检测**、**FNV-1a 指纹去重**、**清晰度切换分轨保护**与非阻塞 UI 提示 |
| **存储方式** | 全堆内存数组 + 外挂第三方 CDN `stream-saver.js` + 百度统计外链 | **直接流式 POST 到本地 `127.0.0.1:23333`** 落盘，零第三方外链、浏览器常驻内存 `< 10MB` |
| **安全性** | 全局覆写 `Function.prototype.toString.call`；轮询删除重建 `sandbox` iframe | **严禁篡改全局 `toString` 和删除 iframe**；仅对被 Hook 的单个方法做局部 `toString` 保护 |
| **合并与 UI** | 音视频分开导成两个同名文件；直接往 `<head>` 前硬插大蓝按钮 | 复用现有 **`ffmpeg -c copy` 无损合并**与 **Shadow DOM 296px 面板底栏** |

---

## 三、总体目标架构

```mermaid
flowchart LR
    subgraph Page["网页主世界 (PAGE_WIN)"]
        MSE["轻量 MediaSource Hook<br/>addSourceBuffer / appendBuffer / changeType / endOfStream"]
    end

    subgraph Sandbox["MediaHunter 沙箱与 Shadow DOM"]
        TRK["轨道管理器<br/>空闲仅留 Init Segment (~KB)<br/>开启后深拷贝 + 容器头检测 + 指纹去重"]
        UP["分批发送队列<br/>2MB 或 2s flush，发送即释放"]
        UI["现有面板底栏<br/>缓存捕捉 / 轨道列表 / 倍速 / 刷新重捕 / 清空 / 保存合并"]
    end

    subgraph Local["本地后端 (PS 5.1 + UTF-8 BOM)"]
        SRV["Server.ps1 v2.3<br/>POST /cache/open · /cache/chunk · /cache/finish"]
        DISK["runtime/cache/&lt;cacheId&gt;/<br/>v_0.mp4 · a_0.m4a (InputStream.CopyTo)"]
        WRK["Worker.ps1 v2.3 (mode=cache_mux)<br/>ffmpeg -c copy -movflags +faststart (失败回退 .mkv)"]
        OUT["home 目录产物 + Win11 系统通知"]
    end

    MSE -->|"元数据 + (开启态)深拷贝分片"| TRK
    TRK <--> UI
    TRK --> UP
    UP -->|"GM_xmlhttpRequest 二进制 POST"| SRV
    SRV --> DISK
    UI -->|"保存合并 / 放弃"| SRV
    DISK --> WRK --> OUT
```

---

## 四、模块设计与接口约定

### 4.1 前端 MSE Hook 与轨道管理（`MediaHunter.user.js` v9.0.0）
- **双构造器 Hook**：同时 Hook `MediaSource` 与 `ManagedMediaSource`（各自保留原生引用）。
- **空闲态零大内存**：仅记录轨道元信息并保存最近一次 `initSegment`（fMP4 `ftyp`/`moov` 或 WebM EBML `1A 45 DF A3`），不拷贝正文 `Media Segment`。
- **容器头检测**：
  - fMP4：读取前 8 字节 Box 类型（4B length + 4B FourCC），`ftyp`/`moov` 为 Init Segment，`styp`/`sidx`/`moof`/`mdat` 为 Media Segment。
  - WebM：前 4 字节为 `1A 45 DF A3` 为 Init Segment，其余为 Media Segment。
- **轻量指纹去重**：计算 `length` + 头 32B + 中 32B + 尾 32B 的 FNV-1a 哈希，每轨维护最近 `512` 条指纹窗口，跳过 Seek 回拖/重试重复分片。
- **清晰度/编码切换保护**：收到与当前 `initHash` 不同的新 `Init Segment` 时：
  - 若当前轨已捕获正文 `< 512KB`（典型起播秒切清晰度），通知后端 `X-Reset: 1` 重置该轨文件，直接以新 `initSegment` 开头；
  - 若已捕获较大正文，自动切出新子轨（如 `v_1`）避免把不同 SPS/PPS 或编码混拼花屏（传入 `msInstance` 而非 `sb`）。
- **分批直传与统一落盘口径**：每攒满 `2MB` 或每 `1s` 通过 `GM_xmlhttpRequest` 以二进制 `Blob` POST 至 `/cache/chunk`，成功后立即释放内存引用；若 `/cache/open` 连接失败，直接提示 **「请先启动本地服务」**；配合 `CACHE_STATE.closing` 锁杜绝保存后残留队列二次建会话。`Server.ps1 v2.10` 以缓存目录真实轨道文件总字节数 `diskBytes` 作为唯一真值（根治 `X-Reset: 1` 累加漂移），通过 `/cache/chunk` 与 `POST /cache/poll` 返回并按 `1.5s` 节流同步系统通知；当前页右下角、复制页「他页 X」（弹窗开启时轮询 `/cache/poll`）与系统通知三处显示严格同源。当 Win11 通知栏触发「保存合并」时，`Server.ps1` 写入 `merge.req`，前端感知 `mergeRequested` 后立即刷完内存尾块并回写 `merge.ready`（`Worker.ps1 v2.6` 最多等待 `2.5s`，超时直接按最大轨兜底）。
- **当前页刷新捕捉与极速双引擎**：
  - 点击「开始」将 `mh_cache_autostart` 与所选速率模式写入 `sessionStorage` 后刷新当前页，在 `document-start` 自动消费并开启捕捉；
  - 起播后仅对主正片执行一次进度清零（`currentTime > 1` 时设为 `0`），绝不因“跳过片头”二次重置音视频轨道，留 `3s` 短缓冲后贴尾推进接管；捕捉中顶部显示轻提示浮条（提醒勿拖动进度条），暂停/保存/结束时自动暂停视频、恢复 `1X` 倍速与原静音状态；
  - `极速`（默认）在 `700ms` 轮询中严格查找包含 `currentTime` 的连续 `TimeRanges` 区间，领先缓冲 `>18s` 且冷却 `>=1100ms` 时推进至 `end - 12s` 并保留 `6X` 静音兜底（兼容 `8s+` 超长分片与海外代理波动）；自动起播仅保留常见播放器精确 class 选择器（含 Shaka / Video.js / Plyr / DPlayer / ArtPlayer / XGPlayer / JWPlayer / B 站），`readyState===0` 时不抢先调 `v.play()` 防止同步置 `paused=false` 锁死守卫与覆盖层（仅在 `readyState>=1` 调 `v.play()` 并以 `!v.paused && v.readyState>=1` 判定真正起播）；全未命中且 `mediaBytes === 0` 时精准定位可见 `blob:` 且 `readyState===0` 的 `<video>` 中心覆盖层元素（兼容 SVG `<path>` 无 `.click()`，不传 `view` 避开 Proxy 报错，不受假播放态阻塞，仅真实命中后计入 `5` 次重试、`2s` 冷却、`20s` 窗口），在播放器 1~2 层父容器且排除自身 UI 与外链 `a[href]` 后派发冒泡 `click`（无覆盖层且已 `!paused` 时不重复点 `<video>`）；点击「开始」立即切为 `刷新中` 再触发重载，底栏按钮采用浅紫底紫字柔和配色，`Server.ps1 v2.8` 开始通知改为 `SuppressPopup = $true` 静默挂入 Win11 右侧通知中心（与点播/直播完全对齐，不再弹出右下角横幅，保留实时字节与「保存合并」按钮）；
  - `25s` 未检测到 MSE 时调用 `POST /notify` 弹出「下载失败」通知；`endOfStream` 后经 `900ms` 防抖自动合并；`StopTask.cs` 支持从 Win11 通知「保存合并」按钮直连 `POST /cache/finish`。
- **极简底栏与跨页感知**：锁定面板高度 `327px`，底栏固定展示 `● 缓存捕捉` + 状态小字 + `开始`（`捕获中` → `暂停` / `继续`）+ `保存`；用户复制标签页时通过 `mh_global_cache_sessions` 显示 `他页 X.XMB` 并禁用重复启动。

### 4.2 本地网关接口（`Server.ps1` v2.3，仅允许 `POST`）

| 路由 | Content-Type | 参数 | 行为 |
| :--- | :--- | :--- | :--- |
| `/cache/open` | `application/json` | `{ title, tracks: [{ id, kind, ext, mime }] }` | 校验 `id` (`^[va]_\d+$`)，生成 `cacheId` (`^mh_cache_[0-9a-f]{8}$`)，清理 >6h 孤儿缓存目录，创建 `runtime/cache/<cacheId>/` 与 `meta.json` |
| `/cache/chunk` | `application/octet-stream` | 头：`X-Cache-Id`、`X-Track-Id`、`X-Seq`、`X-Reset`（可选 `1`）<br/>体：原始二进制（单块上限 `16MB`） | 直接用 `InputStream.CopyTo($fileStream)` 流式写盘（绕开 `StreamReader` 字符串转码），超过 `16MB` 立即返回 `413` |
| `/cache/finish` | `application/json` | `{ cacheId, action: "merge" \| "discard", videoTrackId, audioTrackId }` | `discard` 立即清理目录；`merge` 创建任务快照并异步拉起 `Worker.ps1`（`mode="cache_mux"`） |

### 4.3 后台无损合并（`Worker.ps1` v2.3）
- 新增 `mode = "cache_mux"`：读取 `runtime/cache/<cacheId>/meta.json` 与所选轨道文件：
  - 双轨：`ffmpeg -y -v error -i <v> -i <a> -map 0:v:0 -map 1:a:0 -sn -dn -c copy -shortest -movflags +faststart <out.mp4>`（`-shortest` 裁掉中途保存多出的孤儿音/视轨尾巴），失败自动无损回退 `.mkv`（同样带 `-shortest`）；
  - 单轨（仅视频或仅音频）：`-c copy` 修正封装输出（视频 `.mp4`/`.mkv`，音频 `.m4a`/`.webm`/`.mkv`）；
  - `ffprobe` 校验通过后删除 `runtime/cache/<cacheId>/` 并弹出 Win11 系统通知 **「缓存已保存」**。

---

## 五、后续阶段二规划（本期暂不实施）
- 跨 iframe 轨道元数据汇总与远程启停联动；
- DRM（EME `mediaKeys` / `requestMediaKeySystemAccess`）主动识别与提示；
- 非 MSE 站点手动「录屏兜底」（`captureStream()` + `MediaRecorder`）。
