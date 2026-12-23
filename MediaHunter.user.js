// ==UserScript==
// @name         MediaHunter 媒体猎手 (V8.7.2 通用分轨合并与分辨率优先)
// @namespace    http://tampermonkey.net/
// @version      8.7.2
// @description  Strict rules for ghost resources. Intercept native payload. Extreme performance optimization with chunking and LRU cache. Local API Architecture integration. Auto-close on download success. Bulletproof MPD XML namespace and ISO-8601 duration parser. [V8.7.2] 扩展音视频分轨自动配对至 Reddit DASH/YouTube/通用分离流；直播清晰度严格优先显示真实分辨率，无分辨率时再回退档位标识；优化双轨合并对非 MP4 编码的 MKV 自动兜底。
// @author       yudong2ao & Gemini
// @match        *://*/*
// @grant        GM_setClipboard
// @grant        GM_xmlhttpRequest
// @grant        unsafeWindow
// @connect      *
// @run-at       document-start
// ==/UserScript==

(function () {
    'use strict';

    const STATE = {
        mediaList: [],
        isPopupOpen: false,
        hasButtonShown: false,
        showOtherMedia: false,
        sniffedUrls: new Set()
    };

    const PAGE_WIN = (typeof unsafeWindow !== 'undefined' && unsafeWindow) ? unsafeWindow : window;
    const MAX_CONCURRENT_SNIFFS = 6;
    const MAX_CONCURRENT_PROBES = 3;
    const MAX_CONCURRENT_MANIFESTS = 3;
    const PROBE_TIMEOUT_MS = 8000;
    const MAX_TEXT_INSPECT_BYTES = 2 * 1024 * 1024;
    const MAX_BINARY_SNIFF_BYTES = 512 * 1024;
    const SNIFF_TIMEOUT_MS = 3000;
    const MAX_FORCE_URLS = 200;
    const UTF8_DECODER = new TextDecoder("utf-8");
    const EXTRACT_EXT_PATTERN = 'm3u8|mpd|mp4|flv|m4a|m4s|mp3|flac|wav|ogg|aac|webm';
    const REGEX_MEDIA_EXT_FAST = new RegExp(`\\.(?:${EXTRACT_EXT_PATTERN})`, 'i');
    const REGEX_LIKELY_PREVIEW = /\/thumb[-_]|preview|\.t\.(?:av1\.)?mp4(?:\?|$)/i;
    const REGEX_MEDIA_AUDIO_PATH = /\/media-audio-[a-z0-9_-]+\/?$/i;
    const REGEX_MEDIA_VIDEO_PATH = /\/media-video-[a-z0-9_-]+\/?$/i;
    const REGEX_BILIBILI_AUDIO = /-\d+-302\d{2}\.m4s/i;
    const REGEX_AUDIO_PATH_TOKEN = /(?:^|[/_-])audio(?:[/_.-]|$)/i;
    const REGEX_LIVE_URL_HINT = /(?:\/live\/|[?&](?:live|stream_type|sub_type)=live\b|[?&](?:wssecret|txsecret|wsabstime|txtime)=)/i;
    const LIVE_CONF_RANK = { none: 0, low: 1, medium: 2, high: 3 };
    const INTERNAL_PROBE_ELS = new WeakSet();
    let activeSniffCount = 0;
    let activeProbeCount = 0;
    let activeManifestCount = 0;
    const probeQueue = [];
    const manifestQueue = [];
    const INFLIGHT_KEYS = new Set();
    const PARSED_MANIFEST_KEYS = new Set();
    const FAILED_PROBE_KEYS = new Set();
    const RETRY_SCHEDULED_KEYS = new Set();
    const LIVE_RECHECK_KEYS = new Set();
    let SCANNED_SCRIPTS = new WeakSet();
    let lastBodyScanChildCount = -1;
    let ACTIVE_VIDEO_INFO = { duration: 0, width: 0, height: 0, updatedAt: 0, isLive: false };
    let spaHandlingInitialized = false;

    function createTaskQueueRunner(queue, getActive, setActive, maxConcurrency) {
        const pump = () => {
            while (getActive() < maxConcurrency && queue.length > 0) {
                const task = queue.shift();
                if (task.sessionId !== PAGE_SESSION_ID) {
                    task.resolve(null);
                    continue;
                }
                setActive(getActive() + 1);
                Promise.resolve()
                    .then(() => task.fn())
                    .then(res => task.resolve(res), () => task.resolve(null))
                    .finally(() => {
                        setActive(Math.max(0, getActive() - 1));
                        pump();
                    });
            }
        };
        return (sessionId, fn, highPriority = false) => new Promise((resolve) => {
            if (sessionId !== PAGE_SESSION_ID) {
                resolve(null);
                return;
            }
            const task = { sessionId, fn, highPriority, resolve };
            if (highPriority) {
                // 主流视频插到预览队列前面，保持高优先级任务之间 FIFO 顺序
                const idx = queue.findIndex(item => !item.highPriority);
                if (idx === -1) queue.push(task);
                else queue.splice(idx, 0, task);
            } else {
                queue.push(task);
            }
            pump();
        });
    }

    const enqueueProbe = createTaskQueueRunner(
        probeQueue,
        () => activeProbeCount,
        (v) => { activeProbeCount = v; },
        MAX_CONCURRENT_PROBES
    );
    const enqueueManifest = createTaskQueueRunner(
        manifestQueue,
        () => activeManifestCount,
        (v) => { activeManifestCount = v; },
        MAX_CONCURRENT_MANIFESTS
    );

    function clearPendingQueues() {
        while (probeQueue.length > 0) {
            const task = probeQueue.shift();
            task.resolve(null);
        }
        while (manifestQueue.length > 0) {
            const task = manifestQueue.shift();
            task.resolve(null);
        }
    }

    // 兼容 Firefox XrayWrapper：向宿主页面传递回调函数时按需使用 exportFunction
    function exportToPage(fn) {
        if (typeof exportFunction === 'function') {
            try {
                return exportFunction(fn, PAGE_WIN);
            } catch (e) { }
        }
        return fn;
    }

    let ttPolicy;
    if (window.trustedTypes && window.trustedTypes.createPolicy) {
        try {
            ttPolicy = window.trustedTypes.createPolicy("mh-trusted-policy", {
                createHTML: (string) => string
            });
        } catch (e) {
            console.warn("TrustedTypes policy creation failed:", e);
        }
    }

    function safeHTML(htmlStr) {
        return ttPolicy ? ttPolicy.createHTML(htmlStr) : htmlStr;
    }

    function escapeHtml(str) {
        return String(str == null ? '' : str)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function addForceUrl(targetSet, url) {
        if (!url) return;
        if (targetSet.has(url)) return;
        if (targetSet.size >= MAX_FORCE_URLS) {
            targetSet.delete(targetSet.values().next().value);
        }
        targetSet.add(url);
    }

    const INTERCEPTED_TEXTS = new Map();
    // 纯净内容透视方案：用于标记内容实为 M3U8/MPD/FLV 但被伪装的原始 URL
    const FORCE_M3U8_URLS = new Set();
    const FORCE_MPD_URLS = new Set();
    const FORCE_FLV_URLS = new Set();
    const MAX_INTERCEPT_CACHE = 20;

    let PAGE_SESSION_ID = Date.now();
    let PAGE_START_TIME = window.performance ? window.performance.now() : 0;
    let DOM_CACHE = new WeakMap();
    const BOUND_MEDIA_ELS = new WeakSet();
    const GLOBAL_EXTRACTED_TEXT_URLS = new Set();
    const IS_TOP = window === window.top;
    let isRenderPending = false;
    let shadowRoot = null;

    let domScanTimer = null;
    let domScanCount = 0;
    let urlCheckTimer = null;
    const MAX_DOM_SCANS = 60;

    const REGEX_IGNORE_URLS = /\.(ts|jpg|jpeg|png|gif|webp|bmp|css|js|woff|woff2|ttf|svg)(\?|$)|(\/segment\/)/i;
    const REGEX_STREAM_INF = /#EXT-X-STREAM-INF/;
    const REGEX_BW = /(?:^|[,:\s])BANDWIDTH=(\d+)/;
    const REGEX_RES = /RESOLUTION=(\d+)x(\d+)/;

    const YTDLP_SUPPORTED_SITES = [
        'youtube.com', 'tiktok.com', 'instagram.com', 'facebook.com', 'x.com', 'twitter.com', 'reddit.com', 'vimeo.com', 'dailymotion.com', 'rumble.com', 'bitchute.com', 'odysee.com', 'bilibili.com', 'acfun.cn', 'douyin.com', 'xiaohongshu.com', 'kuaishou.com', 'weibo.com', 'cctv.com', 'ixigua.com', 'video.baidu.com', 'tv.sohu.com', 'v.qq.com', 'iqiyi.com', 'youku.com', 'douyu.com', 'huya.com', 'pearvideo.com', 'nicovideo.jp', 'abema.tv', 'tver.jp', 'tv.naver.com', 'tv.kakao.com', 'openrec.tv', 'soundcloud.com', 'bandcamp.com', 'mixcloud.com', 'music.163.com', 'ted.com', 'udemy.com', 'coursera.org', 'khanacademy.org', 'cnn.com', 'bbc.com', 'foxnews.com', 'bloomberg.com', 'aljazeera.com', 'reuters.com', 'nhk.or.jp', 'pornhub.com', 'xvideos.com', 'xhamster.com', 'spankbang.com', 'youporn.com', 'redtube.com', 'chaturbate.com', 'fc2.com',
        'twitch.tv', 'kick.com', 'stripchat.com', 'sooplive.co.kr', 'afreecatv.com', 'bigo.tv', 'twitcasting.tv', 'showroom-live.com',
        'chzzk.naver.com', '17.live', 'mixch.tv', 'weverse.io', 'vkplay.ru', 'vkvideo.ru', 'picarto.tv', 'dlive.tv', 'bongacams.com', 'camsoda.com', 'cam4.com'
    ];

    const ICONS = {
        logo: `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="16" height="16" viewBox="0 0 16 16" fill="none"><path fill-rule="evenodd" fill="#FFFFFF" d="M13.3335 12.0032L11.5235 12.0032C13.4553 10.2995 13.9023 7.45977 12.5735 5.25325C11.2447 3.04659 8.52308 2.10259 6.11349 3.01325C3.70403 3.92391 2.29083 6.41938 2.75349 8.95324C3.21629 11.4872 5.42762 13.3332 8.00348 13.3332L13.3335 13.3332L13.3335 14.6632L8.00348 14.6632C4.3215 14.6632 1.3335 11.6852 1.3335 8.00324C1.3335 4.32125 4.3215 1.33325 8.00348 1.33325C11.6855 1.33325 14.6635 4.32125 14.6635 8.00324C14.6635 9.44604 14.2008 10.8503 13.3335 12.0032ZM7.99648 4.00005C8.73286 4.00005 9.33648 4.59367 9.33648 5.33005C9.33648 6.06642 8.73286 6.67004 7.99648 6.67004C7.26011 6.67004 6.66649 6.06642 6.66649 5.33005C6.66649 4.59367 7.26011 4.00005 7.99648 4.00005ZM6.66999 7.99674C6.66999 8.73312 6.06637 9.33674 5.32999 9.33674C4.59361 9.33674 3.99999 8.73312 3.99999 7.99674C3.99999 7.26036 4.59361 6.66674 5.32999 6.66674C6.06637 6.66674 6.66999 7.26036 6.66999 7.99674ZM10.6635 6.66674C11.3999 6.66674 12.0035 7.26036 12.0035 7.99674C12.0035 8.73312 11.3999 9.33674 10.6635 9.33674C9.9271 9.33674 9.33348 8.73312 9.33348 7.99674C9.33348 7.26036 9.9271 6.66674 10.6635 6.66674ZM7.99648 9.33324C8.73286 9.33324 9.33648 9.92686 9.33648 10.6632C9.33648 11.3996 8.73286 12.0032 7.99648 12.0032C7.26011 12.0032 6.66649 11.3996 6.66649 10.6632C6.66649 9.92686 7.26011 9.33324 7.99648 9.33324Z"/></svg>`,
        video: `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="16" height="16" viewBox="0 0 16 16" fill="none"><path fill-rule="evenodd" fill="#383838" d="M14.6632 8.00329C14.6632 4.32129 11.6852 1.3333 8.00319 1.3333C4.32119 1.3333 1.33319 4.32129 1.33319 8.00329C1.33319 11.6853 4.32119 14.6633 8.00319 14.6633C11.6852 14.6633 14.6632 11.6853 14.6632 8.00329ZM7.99679 13.3367C10.9423 13.3367 13.3368 10.9422 13.3368 7.99669C13.3368 5.0512 10.9423 2.6667 7.99679 2.6667C5.0513 2.6667 2.66679 5.0512 2.66679 7.99669C2.66679 10.9422 5.0513 13.3367 7.99679 13.3367ZM7.07679 10.3851C6.99508 10.4393 6.89326 10.4513 6.80679 10.4051C6.72035 10.3589 6.66679 10.2631 6.66679 10.1651L6.66679 5.83509C6.66679 5.73683 6.72008 5.6414 6.80679 5.59509C6.89345 5.54884 6.99504 5.55056 7.07679 5.60509L10.3368 7.77509C10.4111 7.82456 10.4568 7.90584 10.4568 7.99509C10.4568 8.0843 10.4111 8.17562 10.3368 8.22509L7.07679 10.3851Z"/></svg>`,
        audio: `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="16" height="16" viewBox="0 0 16 16" fill="none"><path fill-rule="evenodd" fill="#383838" d="M11.3567 13.91C12.5226 13.5978 13.3367 12.5369 13.3367 11.33L13.3367 2L4.66672 2L4.66672 9.02001C3.62159 8.41655 2.3002 8.59671 1.44672 9.45001C0.593361 10.3034 0.423402 11.6248 1.02672 12.67C1.63003 13.7153 2.861 14.2221 4.02672 13.91C5.19257 13.5978 5.99672 12.5369 5.99672 11.33L5.99672 3.33L11.9967 3.33L11.9967 9.02001C10.9515 8.41655 9.63021 8.59671 8.77673 9.45001C7.92324 10.3034 7.75341 11.6248 8.35673 12.67C8.96004 13.7153 10.1909 14.2221 11.3567 13.91ZM4.67002 11.33C4.67002 10.5936 4.06639 10 3.33002 10C2.59365 10 2.00002 10.5936 2.00002 11.33C2.00002 12.0664 2.59365 12.67 3.33002 12.67C4.06639 12.67 4.67002 12.0664 4.67002 11.33ZM10.6633 10C11.3997 10 12.0033 10.5936 12.0033 11.33C12.0033 12.0664 11.3997 12.67 10.6633 12.67C9.92696 12.67 9.33333 12.0664 9.33333 11.33C9.33333 10.5936 9.92696 10 10.6633 10Z"/></svg>`,
        close: `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="11.11260986328125" height="11" viewBox="0 0 11.11260986328125 11" fill="none"><path stroke="rgba(255, 255, 255, 1)" stroke-width="0.9166666666666659" d="M8.74076 2.25909L5.49987 5.5L2.25897 8.74091"/><path stroke="rgba(255, 255, 255, 1)" stroke-width="0.9166666666666659" d="M2.25897 2.25909L5.49987 5.5L8.74076 8.74091"/></svg>`
    };

    const STYLES = `
        #mh-root { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif; position: relative; width: 0; height: 0; }
        #mh-root * { box-sizing: border-box !important; }
        #mh-float-btn { position: absolute; bottom: 0; right: 0; display: flex; align-items: center; justify-content: center; width: 88px; height: 27px; opacity: 1; background: rgba(45, 33, 183, 1); color: white; border-radius: 6px; cursor: pointer; box-shadow: 0 4px 10px rgba(45, 33, 183, 0.3); transition: transform 0.2s; user-select: none; text-decoration: none !important; }
        #mh-float-btn:hover { transform: translateY(-2px); }
        .mh-logo-icon { display: flex; align-items: center; justify-content: center; margin-right: 4px !important; width: 14px !important; height: 14px !important; }
        #mh-float-btn span { font-size: 12px !important; font-weight: 500 !important; letter-spacing: 0.5px !important; line-height: 1 !important; color: #fff !important; margin: 0 !important; padding: 0 !important; }
        #mh-popup { position: absolute; bottom: 0; right: 0; width: 296px; max-height: 293px; background: rgba(255, 255, 255, 1); border-radius: 8px; box-shadow: 0 8px 24px rgba(0,0,0,0.15); display: none; flex-direction: column; overflow: hidden; }
        #mh-header { background: rgba(45, 33, 183, 1); height: 36px; padding: 0 12px; display: flex; justify-content: space-between; align-items: center; flex-shrink: 0; }
        #mh-header h3 { margin: 0 !important; padding: 0 !important; width: 136.38px; height: 18px; font-size: 13px !important; font-weight: 400 !important; letter-spacing: 0px !important; line-height: 17.84px !important; color: rgba(255, 255, 255, 1) !important; text-align: left !important; vertical-align: middle !important; white-space: nowrap !important; }
        #mh-close-btn { display: flex; align-items: center; justify-content: center; cursor: pointer; width: 16px !important; height: 16px !important; opacity: 0.8 !important; }
        #mh-close-btn:hover { opacity: 1 !important; }
        #mh-content { max-height: 257px; overflow-x: hidden; overflow-y: auto; padding: 10px; }
        #mh-content::-webkit-scrollbar { width: 4px; }
        #mh-content::-webkit-scrollbar-thumb { background: #d1d1d1; border-radius: 2px; }
        .mh-card { width: 100%; height: 61px; margin-bottom: 8px; opacity: 1; border-radius: 6px; background: rgba(248, 249, 250, 1); display: flex; flex-direction: column; }
        .mh-card:last-child { margin-bottom: 0; }
        .mh-card-top { width: 100%; height: 26px; border-radius: 6px 6px 0px 0px; background: rgba(236, 238, 242, 1); display: flex; align-items: center; padding: 0 10px; }
        .mh-card-icon { display: flex; align-items: center; justify-content: center; margin: 0 6px 0 0 !important; flex-shrink: 0 !important; width: 14px !important; height: 14px !important; }
        .mh-card-title { font-size: 12px !important; color: #000 !important; white-space: nowrap !important; overflow: hidden !important; text-overflow: ellipsis !important; line-height: 1.5 !important; margin: 0 !important; padding: 0 !important; font-weight: normal !important; }
        .mh-card-bottom { display: flex; justify-content: space-between; align-items: center; height: 35px; padding: 0 10px; }
        .mh-info-group { display: flex; gap: 8px; align-items: center; margin: 0 !important; padding: 0 !important; }
        .mh-tag-dur { width: 51px !important; height: 20px !important; opacity: 1 !important; background: rgba(128, 128, 128, 1) !important; color: white !important; border-radius: 4px !important; font-size: 11px !important; font-variant-numeric: tabular-nums !important; display: flex !important; justify-content: center !important; align-items: center !important; line-height: 1 !important; padding: 0 !important; margin: 0 !important; font-weight: normal !important; }
        .mh-tag-live { background: #e03131 !important; }
        .mh-tag-txt { font-size: 12px !important; color: #000 !important; font-variant-numeric: tabular-nums !important; line-height: 1 !important; margin: 0 !important; padding: 0 !important; font-weight: normal !important; }
        .mh-actions { display: flex; gap: 6px; margin: 0 !important; padding: 0 !important; }
        .mh-btn { outline: none !important; box-shadow: none !important; width: 42px !important; height: 20px !important; border: none !important; border-radius: 4px !important; font-size: 11px !important; cursor: pointer !important; display: flex !important; justify-content: center !important; align-items: center !important; padding: 0 !important; margin: 0 !important; font-family: inherit !important; font-weight: 500 !important; transition: all 0.2s ease !important; line-height: 1 !important; }
        .mh-btn:focus, .mh-btn:active { outline: none !important; box-shadow: none !important; }
        .mh-btn-copy { background: #e9ecef !important; color: #495057 !important; width: 36px !important;}
        .mh-btn-copy:hover { background: #dee2e6 !important; }
        .mh-btn-ytdlp { background: rgba(45, 33, 183, 0.8) !important; color: white !important; }
        .mh-btn-ytdlp:hover { filter: brightness(1.2) !important; }
        .mh-fold-toggle { width: 100% !important; height: 28px !important; margin: 0 !important; padding: 0 10px !important; border: none !important; border-radius: 6px !important; background: rgba(236, 238, 242, 1) !important; color: #495057 !important; font-size: 11px !important; font-weight: 500 !important; font-family: inherit !important; line-height: 1 !important; cursor: pointer !important; display: flex !important; align-items: center !important; justify-content: center !important; gap: 4px !important; transition: background 0.2s ease, color 0.2s ease !important; outline: none !important; box-shadow: none !important; font-variant-numeric: tabular-nums !important; }
        .mh-fold-toggle:hover { background: #dee2e6 !important; color: #212529 !important; }
        .mh-fold-toggle:focus, .mh-fold-toggle:active { outline: none !important; box-shadow: none !important; }
        .mh-fold-arrow { display: flex !important; align-items: center !important; justify-content: center !important; width: 10px !important; height: 10px !important; transition: transform 0.2s ease !important; }
        .mh-fold-arrow.expanded { transform: rotate(180deg) !important; }
    `;

    const EXT_MAP = new Map([
        ["mp4", true], ["mp3", true], ["webm", true], ["ogg", true], ["m4a", true],
        ["wav", true], ["m3u8", true], ["flv", true], ["aac", true],
        ["mkv", true], ["avi", true], ["mov", true], ["flac", true], ["mka", true], ["m4s", true], ["mpd", true]
    ]);

    const MIME_MAP = new Map([
        ["audio/*", true], ["video/*", true],
        ["application/vnd.apple.mpegurl", true], ["application/x-mpegurl", true],
        ["audio/mpegurl", true], ["application/dash+xml", true],
        ["flv-application/octet-stream", true]
    ]);

    // 规范化常见流媒体 MIME 到统一扩展名，避免 video/x-flv 被截成 x-flv
    const MIME_EXT_MAP = new Map([
        ["video/x-flv", "flv"],
        ["video/flv", "flv"],
        ["flv-application/octet-stream", "flv"],
        ["application/vnd.apple.mpegurl", "m3u8"],
        ["application/x-mpegurl", "m3u8"],
        ["audio/mpegurl", "m3u8"],
        ["application/dash+xml", "mpd"]
    ]);

    class BitReader {
        constructor(buffer) {
            this.data = new Uint8Array(buffer);
            this.pos = 0;
            this.bitPos = 0;
            this.length = this.data.length;
        }
        readBit() {
            if (this.pos >= this.length) throw new Error('BitReader EOF');

            if (this.bitPos === 0 && this.pos >= 2 &&
                this.data[this.pos] === 0x03 &&
                this.data[this.pos - 1] === 0x00 &&
                this.data[this.pos - 2] === 0x00) {
                this.pos++;
                if (this.pos >= this.length) throw new Error('BitReader EOF');
            }

            const bit = (this.data[this.pos] >> (7 - this.bitPos)) & 1;
            this.bitPos++;
            if (this.bitPos === 8) {
                this.bitPos = 0;
                this.pos++;
            }
            return bit;
        }
        readBits(n) {
            if (n < 0 || n > 32) throw new Error('BitReader invalid bit length');
            let val = 0;
            for (let i = 0; i < n; i++) val = (val << 1) | this.readBit();
            return val;
        }
        readUEG() {
            let zeroBits = -1;
            // 严格限制前导 0 位数并依赖 EOF 抛错退出，彻底杜绝假起始码或截断数据引发死循环
            for (let b = 0; !b; ) {
                zeroBits++;
                if (zeroBits > 31) throw new Error('BitReader UEG overflow');
                b = this.readBit();
            }
            return (1 << zeroBits) - 1 + this.readBits(zeroBits);
        }
    }

    function extractResolutionFromTS(arrayBuffer) {
        const data = new Uint8Array(arrayBuffer);
        let candidatesTried = 0;
        const MAX_SPS_CANDIDATES = 32;
        for (let i = 0; i < data.length - 4; i++) {
            if (data[i] === 0x00 && data[i + 1] === 0x00 && data[i + 2] === 0x01 && (data[i + 3] & 0x1F) === 7) {
                const spsStart = i + 3;
                const searchLimit = Math.min(spsStart + 256, data.length - 3);
                let spsEnd = -1;
                for (let j = spsStart + 1; j < searchLimit; j++) {
                    if (data[j] === 0x00 && data[j + 1] === 0x00 && (data[j + 2] === 0x01 || (data[j + 2] === 0x00 && data[j + 3] === 0x01))) {
                        spsEnd = j; break;
                    }
                }
                if (spsEnd === -1) spsEnd = Math.min(spsStart + 100, data.length);
                // 合法 H.264 SPS 至少包含 NAL 头 + profile/constraints/level 等字节，过短必为假起始码
                if (spsEnd - spsStart < 5) continue;
                if (++candidatesTried > MAX_SPS_CANDIDATES) break;

                try {
                    const br = new BitReader(data.slice(spsStart, spsEnd));
                    br.readBits(8);
                    const profile_idc = br.readBits(8);
                    br.readBits(16);
                    br.readUEG();
                    if ([100, 110, 122, 244, 44, 83, 86, 118, 128].includes(profile_idc)) {
                        const chroma_format_idc = br.readUEG();
                        if (chroma_format_idc === 3) br.readBit();
                        br.readUEG(); br.readUEG(); br.readBit();
                        if (br.readBit()) continue;
                    }
                    br.readUEG();
                    const pic_order_cnt_type = br.readUEG();
                    if (pic_order_cnt_type === 0) br.readUEG();
                    else if (pic_order_cnt_type === 1) continue;
                    br.readUEG(); br.readBit();
                    const pic_width_in_mbs_minus1 = br.readUEG();
                    const pic_height_in_map_units_minus1 = br.readUEG();
                    const frame_mbs_only_flag = br.readBit();
                    if (!frame_mbs_only_flag) br.readBit();
                    br.readBit();
                    const frame_cropping_flag = br.readBit();
                    let crop_l = 0, crop_r = 0, crop_t = 0, crop_b = 0;
                    if (frame_cropping_flag) {
                        crop_l = br.readUEG(); crop_r = br.readUEG(); crop_t = br.readUEG(); crop_b = br.readUEG();
                        if (crop_l > 50 || crop_r > 50 || crop_t > 50 || crop_b > 50) continue;
                    }
                    let width = (pic_width_in_mbs_minus1 + 1) * 16;
                    let height = (2 - frame_mbs_only_flag) * (pic_height_in_map_units_minus1 + 1) * 16;
                    if (frame_cropping_flag) {
                        width -= (crop_l + crop_r) * 2;
                        height -= (crop_t + crop_b) * 2 * (2 - frame_mbs_only_flag);
                    }
                    // 校验分辨率的合理性。正常视频宽度与高度应在 32 到 8192 之间，且宽高比在合理范围内（不大于 10 且不小于 0.1）
                    if (width >= 32 && width <= 8192 && height >= 32 && height <= 8192 && (width / height < 10) && (height / width < 10)) {
                        return { width, height };
                    }
                } catch (e) {
                    // 解析异常则跳过，继续寻找下一个可能的 SPS
                }
            }
        }
        return null;
    }

    async function fetchFirstTs(m3u8Url, text) {
        const lines = text.split('\n');
        let tsUri = null;
        for (let line of lines) {
            line = line.trim();
            if (line && !line.startsWith('#')) { tsUri = new URL(line, m3u8Url).href; break; }
        }
        if (!tsUri) return null;
        return new Promise((resolve) => {
            GM_xmlhttpRequest({
                method: 'GET', url: tsUri, responseType: 'arraybuffer',
                headers: {
                    'Range': 'bytes=0-65535',
                    "Referer": window.location.href,
                    "Origin": window.location.origin
                },
                timeout: 5000,
                onload: res => resolve(res.status >= 200 && res.status < 300 ? res.response : null),
                onerror: () => resolve(null), ontimeout: () => resolve(null)
            });
        });
    }

    function isKnownYtDlpSite() {
        const hostname = window.location.hostname;
        return YTDLP_SUPPORTED_SITES.some(site => hostname === site || hostname.endsWith('.' + site));
    }

    function formatDuration(seconds) {
        if (seconds === Infinity || !seconds || isNaN(seconds) || seconds <= 0) return "--:--";
        const h = Math.floor(seconds / 3600), m = Math.floor((seconds % 3600) / 60), s = Math.floor(seconds % 60);
        const pad = (n) => n.toString().padStart(2, '0');
        return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
    }

    function getResolution(width, height) {
        if (!width || !height) return "";
        return `${width}x${height}`;
    }

    function guessResolutionFromUrl(url) {
        if (!url) return "";

        const regexWxH = /(?:-|_|\/|@|=|\?)(\d{3,4})[xX](\d{3,4})(?:\/|_|-|\?|&|\.|$)/gi;
        const matchWxH = [...url.matchAll(regexWxH)];
        if (matchWxH.length > 0) {
            const lastMatch = matchWxH[matchWxH.length - 1];
            return `${lastMatch[1]}x${lastMatch[2]}`;
        }

        // 支持路径/分隔符形式，以及带 p 后缀的查询参数（如 ?quality=720p），避免误匹配 ?id=1080
        const regexRes = /(?:(?:-|_|\/|@)(144|240|250|360|480|540|720|1080|1440|2160|4320)p?|=(144|240|250|360|480|540|720|1080|1440|2160|4320)p)(?:\/|_|-|\?|&|\.|$)/gi;
        const matches = [...url.matchAll(regexRes)];
        if (matches.length > 0) {
            const m = matches[matches.length - 1];
            const res = parseInt(m[1] || m[2], 10);
            if (res === 4320) return "8K";
            if (res === 2160) return "4K";
            if (res === 1440) return "2K";
            return `${res}P`;
        }

        const regex8K = /(?:-|_|\/|@)(8k)(?:\/|_|-|\?|&|\.|$)/i;
        const regex4K = /(?:-|_|\/|@)(4k)(?:\/|_|-|\?|&|\.|$)/i;
        const regex2K = /(?:-|_|\/|@)(2k)(?:\/|_|-|\?|&|\.|$)/i;
        if (regex8K.test(url)) return "8K";
        if (regex4K.test(url)) return "4K";
        if (regex2K.test(url)) return "2K";

        return "";
    }

    // 零请求解析 FLV 前 4KB 中的 AMF0 onMetaData（Tag 0x12），精准获取真实宽高、码率与帧率（H.264/HEVC 通吃）
    function extractMetaFromFLV(bytes) {
        if (!bytes || bytes.length < 24) return null;
        if (bytes[0] !== 0x46 || bytes[1] !== 0x4C || bytes[2] !== 0x56 || bytes[3] !== 0x01) return null;
        const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const headerSize = dv.getUint32(5, false);
        let pos = Math.max(9, headerSize) + 4; // 跳过 FLV Header 与 PrevTagSize0

        let width = 0, height = 0, bitrateKbps = 0, fps = 0;
        const readAmfNumber = (slice, keyName) => {
            const keyLen = keyName.length;
            const limit = slice.length - keyLen - 11;
            for (let i = 0; i <= limit; i++) {
                // 匹配 2 字节大端字符串长度前缀 + ASCII 键名 + AMF0 Number 类型标识 (0x00)
                if (slice[i] !== 0x00 || slice[i + 1] !== keyLen) continue;
                let matched = true;
                for (let k = 0; k < keyLen; k++) {
                    if (slice[i + 2 + k] !== keyName.charCodeAt(k)) {
                        matched = false;
                        break;
                    }
                }
                if (matched && slice[i + 2 + keyLen] === 0x00) {
                    const numOff = i + 3 + keyLen;
                    const sdv = new DataView(slice.buffer, slice.byteOffset + numOff, 8);
                    const val = sdv.getFloat64(0, false);
                    return isFinite(val) ? val : 0;
                }
            }
            return 0;
        };

        for (let tagIdx = 0; tagIdx < 4 && pos + 11 <= bytes.length; tagIdx++) {
            const tagType = bytes[pos];
            const dataSize = (bytes[pos + 1] << 16) | (bytes[pos + 2] << 8) | bytes[pos + 3];
            const payloadStart = pos + 11;
            if (tagType === 0x12 && dataSize > 0) {
                const payloadEnd = Math.min(bytes.length, payloadStart + dataSize);
                const slice = bytes.subarray(payloadStart, payloadEnd);
                const w = Math.round(readAmfNumber(slice, 'width'));
                const h = Math.round(readAmfNumber(slice, 'height'));
                const br = Math.round(readAmfNumber(slice, 'videodatarate'));
                const fr = readAmfNumber(slice, 'framerate');
                if (w >= 32 && w <= 8192 && h >= 32 && h <= 8192 && (w / h < 10) && (h / w < 10)) {
                    width = w;
                    height = h;
                }
                if (br >= 10 && br <= 200000) bitrateKbps = br;
                if (fr >= 1 && fr <= 240) fps = Math.round(fr);
                break;
            }
            if (dataSize <= 0 || payloadStart + dataSize + 4 > bytes.length) break;
            pos = payloadStart + dataSize + 4;
        }

        if (!width && !height && !bitrateKbps) return null;
        return { width, height, bitrateKbps, fps };
    }

    // 针对国内直播 FLV/HLS URL 提取码率与清晰度档位提示（仅在未拿到真实分辨率时作为显示与排序依据）
    function guessLiveQualityFromUrl(url) {
        const res = { label: '', bitrateKbps: 0, rank: 0 };
        if (!url) return res;
        try {
            const u = new URL(url, document.baseURI);
            const host = u.hostname.toLowerCase();
            const path = u.pathname;
            const search = u.search;

            const fmtBr = (kbps) => kbps >= 1000 ? `${(kbps / 1000).toFixed(kbps % 1000 === 0 ? 0 : 1)}M` : `${kbps}K`;

            // 1. B 站直播：qn 档位与 origin_bitrate
            const obMatch = search.match(/[?&]origin_bitrate=(\d+)/i);
            if (obMatch) {
                const br = parseInt(obMatch[1], 10);
                if (br > 0) res.bitrateKbps = Math.max(res.bitrateKbps, br);
            }
            const qnMatch = search.match(/[?&]qn=(\d+)/i);
            if (qnMatch) {
                const qn = parseInt(qnMatch[1], 10);
                const qnMap = { 10000: ['原画', 500], 400: ['蓝光', 400], 250: ['超清', 300], 150: ['高清', 200], 80: ['流畅', 100] };
                if (qnMap[qn]) {
                    res.label = qnMap[qn][0];
                    res.rank = Math.max(res.rank, qnMap[qn][1]);
                }
            }

            // 2. 斗鱼直播：_4000 / _2000 / _900 / _550 码率后缀；无后缀通常为原画主地址
            if (/(?:douyucdn|livehwc)/i.test(host) || /douyucdn/i.test(path)) {
                const dyMatch = path.match(/\/live\/\d+[a-zA-Z0-9]+_(\d{3,5})p?(?:_[^/?#]*)?\.(?:flv|m3u8)/i);
                if (dyMatch) {
                    const br = parseInt(dyMatch[1], 10);
                    if (br >= 200 && br <= 30000) {
                        res.bitrateKbps = Math.max(res.bitrateKbps, br);
                        res.label = fmtBr(br);
                        res.rank = Math.max(res.rank, br);
                    }
                } else if (/\/live\/\d+[a-zA-Z0-9]+\.(?:flv|m3u8)/i.test(path)) {
                    res.label = '原画';
                    res.rank = Math.max(res.rank, 3500);
                }
            }

            // 3. 虎牙直播：_264_720_ / ratio=4000
            const hyResMatch = path.match(/_(?:264|265)_(\d{3,4})_\d+/i);
            if (hyResMatch) {
                const h = parseInt(hyResMatch[1], 10);
                if (h >= 240 && h <= 4320) {
                    res.label = `${h}P`;
                    res.rank = Math.max(res.rank, h * 3);
                }
            }
            const ratioMatch = search.match(/[?&]ratio=(\d{3,5})/i);
            if (ratioMatch) {
                const ratio = parseInt(ratioMatch[1], 10);
                if (ratio >= 300 && ratio <= 30000) {
                    res.bitrateKbps = Math.max(res.bitrateKbps, ratio);
                    if (!res.label) res.label = fmtBr(ratio);
                    res.rank = Math.max(res.rank, ratio);
                }
            }

            // 4. AcFun / 快手 / 抖音通用清晰度词元（_sd1000 / _hd4000 / _uhd / _origin）
            if (!res.label) {
                const tierMatch = path.match(/_(blueray|origin|uhd|fullhd|hd|sd|ld)(\d{3,5})?(?:[._/-]|$)/i);
                if (tierMatch) {
                    const tier = tierMatch[1].toLowerCase();
                    const br = tierMatch[2] ? parseInt(tierMatch[2], 10) : 0;
                    const tierInfo = {
                        origin: ['原画', 5000],
                        blueray: ['蓝光', 4000],
                        uhd: ['超清', 3000],
                        fullhd: ['1080P', 2800],
                        hd: ['高清', 2000],
                        sd: ['标清', 1000],
                        ld: ['流畅', 500]
                    }[tier];
                    if (br >= 200 && br <= 30000 && tierInfo) {
                        res.bitrateKbps = Math.max(res.bitrateKbps, br);
                        res.label = `${tierInfo[0]}${fmtBr(br)}`;
                        res.rank = Math.max(res.rank, br);
                    } else if (tierInfo) {
                        res.label = tierInfo[0];
                        res.rank = Math.max(res.rank, tierInfo[1]);
                    }
                }
            }

            if (!res.label && res.bitrateKbps > 0) {
                res.label = fmtBr(res.bitrateKbps);
            }
        } catch (e) { }
        return res;
    }

    // 流式读取 Response.body 的前 4KB 字节以检测清单文本、FLV 魔数及 onMetaData 元数据，带超时保护防止并发槽位泄漏
    async function sniffStreamSignature(responseClone) {
        if (!responseClone.body || typeof responseClone.body.getReader !== 'function') return null;
        const reader = responseClone.body.getReader();
        const chunks = [];
        let receivedLength = 0;
        let timeoutId = null;
        let cancelled = false;
        const cancelReader = () => {
            if (cancelled) return;
            cancelled = true;
            try {
                const cancelRet = reader.cancel();
                if (cancelRet && typeof cancelRet.catch === 'function') cancelRet.catch(() => { });
            } catch (err) { }
        };
        const readTask = (async () => {
            while (receivedLength < 4096) {
                const { value, done } = await reader.read();
                if (done) break;
                if (value) {
                    chunks.push(value);
                    receivedLength += value.length;
                }
            }
            if (receivedLength === 0) return null;
            const combined = new Uint8Array(receivedLength);
            let offset = 0;
            for (const chunk of chunks) {
                combined.set(chunk, offset);
                offset += chunk.length;
            }
            const isFlv = receivedLength >= 4 &&
                combined[0] === 0x46 && combined[1] === 0x4C &&
                combined[2] === 0x56 && combined[3] === 0x01;
            if (isFlv) {
                const flvMeta = extractMetaFromFLV(combined);
                return { isFlv: true, headerText: '', flvMeta: flvMeta };
            }
            return { isFlv: false, headerText: UTF8_DECODER.decode(combined), flvMeta: null };
        })().catch(() => null);
        const timeoutTask = new Promise((resolve) => {
            timeoutId = setTimeout(() => {
                cancelReader();
                resolve(null);
            }, SNIFF_TIMEOUT_MS);
        });
        try {
            return await Promise.race([readTask, timeoutTask]);
        } catch (e) {
            return null;
        } finally {
            if (timeoutId) clearTimeout(timeoutId);
            cancelReader();
        }
    }

    function requestText(url, bypassCache = false) {
        return new Promise((resolve, reject) => {
            if (!bypassCache && INTERCEPTED_TEXTS.has(url)) {
                resolve(INTERCEPTED_TEXTS.get(url));
                return;
            }
            GM_xmlhttpRequest({
                method: "GET", url: url, timeout: 8000,
                headers: {
                    "Referer": window.location.href,
                    "Origin": window.location.origin
                },
                onload: (res) => (res.status >= 200 && res.status < 300) ? resolve(res.responseText) : reject(`HTTP Error`),
                onerror: (err) => reject(err), ontimeout: () => reject("Timeout")
            });
        });
    }

    // 轻量识别常见原生直播间页面路径（仅作为 .PAGE 提示，不依赖私有 API）
    function isLikelyLivePage(rawUrl) {
        try {
            const u = new URL(rawUrl || window.location.href);
            const h = u.hostname.toLowerCase();
            const p = u.pathname.toLowerCase();

            if (/^live\.(bilibili\.com|douyin\.com|kuaishou\.com|acfun\.cn)$/.test(h) && p !== '/') return true;
            if ((h === 'youtube.com' || h.endsWith('.youtube.com')) && /\/live\/?$/.test(p)) return true;
            if ((h === 'twitch.tv' || h.endsWith('.twitch.tv')) && /^\/[^/]+\/?$/.test(p) && !/^\/(?:videos?|directory|downloads|jobs|p|settings|subscriptions|inventory|wallet|drops|search)(?:\/|$)/.test(p)) return true;
            if ((h === 'kick.com' || h.endsWith('.kick.com')) && /^\/[^/]+\/?$/.test(p) && !/^\/(?:categories|browse|following|search|video|clip|clips)(?:\/|$)/.test(p)) return true;
            if ((h === 'douyu.com' || h.endsWith('.douyu.com')) && /^\/(?:\d+|topic\/[^/]+)/.test(p)) return true;
            if ((h === 'huya.com' || h.endsWith('.huya.com')) && /^\/[^/]+\/?$/.test(p) && !/^\/(?:g|l|v|cache|search)(?:\/|$)/.test(p)) return true;
            if ((h === 'tiktok.com' || h.endsWith('.tiktok.com')) && /\/live\/?$/.test(p)) return true;
            if ((h === 'chaturbate.com' || h.endsWith('.chaturbate.com') || h === 'stripchat.com' || h.endsWith('.stripchat.com')) && /^\/[^/]+\/?$/.test(p)) return true;
            if ((h === 'bigo.tv' || h.endsWith('.bigo.tv')) && /^\/[^/]+\/?$/.test(p)) return true;
            if ((h === 'showroom-live.com' || h.endsWith('.showroom-live.com')) && /^\/r\/[^/]+/.test(p)) return true;
            if ((h === 'twitcasting.tv' || h.endsWith('.twitcasting.tv')) && /^\/[^/]+\/?$/.test(p)) return true;
            if ((h === 'live.nicovideo.jp' || h === 'play.sooplive.co.kr' || h === 'play.afreecatv.com' || h === 'live.fc2.com' || h === 'live.vkplay.ru' || h === 'live.vkvideo.ru') && p !== '/') return true;
            if (h === 'chzzk.naver.com' && /^\/live\/[^/]+/.test(p)) return true;
            if ((h === '17.live' || h.endsWith('.17.live')) && /\/live\/[^/]+/.test(p)) return true;
            if ((h === 'mixch.tv' || h.endsWith('.mixch.tv')) && /\/u\/[^/]+\/live/.test(p)) return true;
            if ((h === 'weverse.io' || h.endsWith('.weverse.io')) && /\/live\/[^/]+/.test(p)) return true;
            if ((h === 'abema.tv' || h.endsWith('.abema.tv')) && /^\/now-on-air\/[^/]+/.test(p)) return true;
            if ((h === 'openrec.tv' || h.endsWith('.openrec.tv')) && /^\/live\/[^/]+/.test(p)) return true;
            if ((h === 'picarto.tv' || h === 'dlive.tv' || h === 'bongacams.com' || h.endsWith('.bongacams.com') || h === 'camsoda.com' || h.endsWith('.camsoda.com') || h === 'cam4.com' || h.endsWith('.cam4.com')) && /^\/[^/]+\/?$/.test(p)) return true;
            if ((h === 'rumble.com' || h.endsWith('.rumble.com')) && /\/live\/?$/.test(p)) return true;
            if ((h === 'yy.com' || h.endsWith('.yy.com')) && /^\/\d+/.test(p)) return true;
            if (h === 'cc.163.com' && /^\/\d+/.test(p)) return true;
            if ((h === 'trovo.live' || h.endsWith('.trovo.live')) && /^\/s\/[^/]+/.test(p)) return true;
        } catch (e) { }
        return false;
    }

    function createPageMediaItem() {
        const likelyLive = isLikelyLivePage(window.location.href);
        return {
            url: window.location.href,
            type: 'video',
            ext: 'PAGE',
            duration: 0,
            width: 0,
            height: 0,
            resolution: '原生支持',
            title: `${document.title || window.location.hostname}`,
            isPageUrl: true,
            isLive: likelyLive,
            liveConfidence: likelyLive ? 'medium' : 'none',
            liveReason: likelyLive ? 'site-live-page' : '',
            liveProtocol: likelyLive ? 'page' : ''
        };
    }

    function detectFormat(url, contentType, parsedUrl = null) {
        // [核心修复点] 强制内容透视映射：如果在标记池中，无视一切强制赋予对应流媒体属性
        if (FORCE_M3U8_URLS.has(url)) {
            return { type: 'application/vnd.apple.mpegurl', ext: 'm3u8' };
        }
        if (FORCE_MPD_URLS.has(url)) {
            return { type: 'application/dash+xml', ext: 'mpd' };
        }
        if (FORCE_FLV_URLS.has(url)) {
            return { type: 'video/x-flv', ext: 'flv' };
        }

        try {
            const urlObj = parsedUrl || new URL(url, document.baseURI);
            const path = urlObj.pathname.toLowerCase();
            const params = urlObj.search.toLowerCase();

            const parts = path.split('.');
            let ext = parts.length > 1 ? parts.pop().split('?')[0] : null;

            if (!EXT_MAP.has(ext)) {
                const paramMatch = params.match(/\.([a-z0-9]+)(?:[&#]|$)/);
                if (paramMatch && EXT_MAP.has(paramMatch[1])) {
                    ext = paramMatch[1];
                }
            }

            if (EXT_MAP.has(ext)) {
                let type = null;
                if (contentType) {
                    const cleanType = contentType.split(';')[0].trim().toLowerCase();
                    if (MIME_MAP.has(cleanType) || MIME_MAP.has(`${cleanType.split('/')[0]}/*`)) {
                        type = cleanType;
                    }
                }
                return { type: type, ext: ext };
            }

            if (['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'css', 'js', 'woff', 'woff2', 'ttf', 'svg'].includes(ext)) return null;

            if (params.includes('m3u8') || params.includes('playlist.m3u') || path.includes('/hls/')) {
                return { type: 'application/vnd.apple.mpegurl', ext: 'm3u8' };
            }

            // 识别抖音/字节系无后缀 DASH/fMP4 分轨地址（如 /media-video-hvc1/、/media-audio-und-mp4a/）
            const cleanContentType = contentType ? contentType.split(';')[0].trim().toLowerCase() : '';
            const isBlockedContentType = cleanContentType && (
                cleanContentType.startsWith('image/') ||
                cleanContentType.startsWith('text/') ||
                cleanContentType.startsWith('font/') ||
                cleanContentType.includes('json')
            );
            if (!isBlockedContentType) {
                if (REGEX_MEDIA_AUDIO_PATH.test(path)) {
                    return { type: 'audio/mp4', ext: 'm4a' };
                }
                if (REGEX_MEDIA_VIDEO_PATH.test(path)) {
                    return { type: 'video/mp4', ext: 'mp4' };
                }
            }

            if (contentType) {
                const type = contentType.split(';')[0].trim().toLowerCase();
                if (type.startsWith('image/') || type.startsWith('text/') || type.startsWith('font/')) return null;
                if (MIME_EXT_MAP.has(type)) return { type: type, ext: MIME_EXT_MAP.get(type) };
                if (MIME_MAP.has(type) || MIME_MAP.has(`${type.split('/')[0]}/*`)) return { type: type, ext: null };
            }
        } catch (e) { }
        return null;
    }

    function getMediaDedupKey(url, parsedUrl = null) {
        if (!url) return '';
        try {
            const urlObj = parsedUrl || new URL(url, document.baseURI);
            const h = urlObj.hostname.toLowerCase();
            const p = urlObj.pathname;

            // 仅对 douyinvod.com 分轨地址按对象路径去重，避免同轨多 CDN 节点重复刷屏
            if (h === 'douyinvod.com' || h.endsWith('.douyinvod.com')) {
                const match = p.match(/\/video\/tos\/[^/]+\/([^/]+\/[^/]+\/media-(?:video|audio)-[^/?#]+)/i);
                if (match) return `douyinvod:${match[1].toLowerCase()}`;
            }

            // 斗鱼直播多 CDN / livehwc 重定向镜像去重（保留不同清晰度后缀的独立条目）
            if (h.includes('douyucdn') || (h.includes('livehwc') && p.includes('douyucdn'))) {
                const m = p.match(/\/live\/(\d+[a-zA-Z0-9_]+)\.(?:flv|m3u8)/i);
                if (m) return `douyulive:${m[1].toLowerCase()}`;
            }

            // B 站直播多 CDN 节点去重
            if (h.includes('bilivideo.com') || p.includes('bilivideo.com')) {
                const m = p.match(/\/live-bvc\/\d+\/(live_[^/?#]+\.(?:flv|m3u8))/i);
                if (m) return `bililive:${m[1].toLowerCase()}`;
            }

            // AcFun / 快手云直播多节点去重
            if (h.includes('etoote.com')) {
                const m = p.match(/\/livecloud\/([^/?#]+\.(?:flv|m3u8))/i);
                if (m) return `acfunlive:${m[1].toLowerCase()}`;
            }

            // 抖音直播多 CDN 节点去重
            if (h.includes('douyincdn.com')) {
                const m = p.match(/\/(stream-[^/?#]+\.(?:flv|m3u8))/i);
                if (m) return `douyinlive:${m[1].toLowerCase()}`;
            }

            // 对常规 http/https 媒体忽略协议差异，避免 Mixed-Content 自动升级后同一资源重复出现
            if (urlObj.protocol === 'http:' || urlObj.protocol === 'https:') {
                return `//${urlObj.host}${urlObj.pathname}${urlObj.search}`;
            }
        } catch (e) { }
        return url;
    }

    function getMediaType(format, url, parsedUrl = null) {
        let pathname = '';
        if (url) {
            try {
                pathname = (parsedUrl || new URL(url, document.baseURI)).pathname;
                // 优先识别明确的分轨路径标识，防止抖音/B站音频轨因响应头 video/mp4 被误判为视频
                if (REGEX_MEDIA_AUDIO_PATH.test(pathname)) return 'audio';
                if (REGEX_MEDIA_VIDEO_PATH.test(pathname)) return 'video';
                if (REGEX_BILIBILI_AUDIO.test(pathname)) return 'audio';
            } catch (e) { }
        }
        if (format.type && format.type.includes('audio')) return 'audio';
        if (format.type && format.type.includes('video')) return 'video';
        if (url && REGEX_BILIBILI_AUDIO.test(url)) return 'audio';
        if (format.ext && ['mp3', 'wav', 'ogg', 'aac', 'flac', 'm4a', 'mka'].includes(format.ext)) return 'audio';
        // 仅在无明确容器或 m4s 分片时按 pathname 词边界识别 audio，避免查询参数（如 ?audio_track=en）或视频路径误判
        if (pathname && (!format.ext || format.ext === 'm4s') && REGEX_AUDIO_PATH_TOKEN.test(pathname)) return 'audio';
        return 'video';
    }

    function probeMediaMetadata(url, type, sessionId = PAGE_SESSION_ID) {
        if (sessionId !== PAGE_SESSION_ID) return Promise.resolve(null);
        return new Promise((resolve) => {
            const media = document.createElement(type === 'video' ? 'video' : 'audio');
            INTERNAL_PROBE_ELS.add(media);
            media.preload = 'metadata';
            media.muted = true;
            let settled = false;
            let timeout = null;

            const cleanup = (result) => {
                if (settled) return;
                settled = true;
                if (timeout) clearTimeout(timeout);
                media.onloadedmetadata = null;
                media.onerror = null;
                try {
                    media.removeAttribute('src');
                    media.load();
                    media.remove();
                } catch (e) { }
                resolve(result);
            };

            timeout = setTimeout(() => cleanup(null), PROBE_TIMEOUT_MS);

            media.onloadedmetadata = () => {
                cleanup({ duration: isNaN(media.duration) ? 0 : media.duration, width: media.videoWidth || 0, height: media.videoHeight || 0 });
            };
            media.onerror = () => {
                // 明确加载失败（如 403/404/不支持的编码）时标记，避免后续重复无效重试
                FAILED_PROBE_KEYS.add(getMediaDedupKey(url));
                cleanup(null);
            };
            media.src = url;
        });
    }

    function makeEmptyManifestMeta(meta) {
        const width = (meta && meta.width) || 0;
        const height = (meta && meta.height) || 0;
        return {
            duration: 0,
            rawDuration: 0,
            width: width,
            height: height,
            resolution: getResolution(width, height),
            isLive: false,
            liveConfidence: 'none',
            liveReason: '',
            liveSeq: null,
            liveFragCount: 0,
            livePlaylistType: '',
            targetDuration: 0,
            firstSegUri: ''
        };
    }

    async function parseM3u8(url, visited = new Set(), inheritedMeta = { width: 0, height: 0 }, options = {}) {
        if (visited.has(url)) return null;
        visited.add(url);
        const bypassCache = Boolean(options && options.bypassCache);
        try {
            const text = await requestText(url, bypassCache);
            let duration = 0, bestVariant = null, maxBandwidth = 0, bestArea = 0;
            const lines = text.split('\n').map(l => l.trim());
            let isMaster = false;

            for (let i = 0; i < lines.length; i++) {
                if (REGEX_STREAM_INF.test(lines[i])) {
                    isMaster = true;
                    const bwMatch = lines[i].match(REGEX_BW);
                    const resMatch = lines[i].match(REGEX_RES);
                    const bandwidth = bwMatch ? parseInt(bwMatch[1], 10) : 0;
                    const width = resMatch ? parseInt(resMatch[1], 10) : (inheritedMeta.width || 0);
                    const height = resMatch ? parseInt(resMatch[2], 10) : (inheritedMeta.height || 0);
                    const area = width * height;
                    let urlLine = "";
                    for (let j = i + 1; j < lines.length; j++) {
                        if (lines[j] && !lines[j].startsWith("#")) { urlLine = lines[j]; break; }
                    }
                    // 兼容未声明 BANDWIDTH（值为 0）的 Master Variant，并在同码率下优先选择更高分辨率
                    if (urlLine && (!bestVariant || bandwidth > maxBandwidth || (bandwidth === maxBandwidth && area > bestArea))) {
                        maxBandwidth = bandwidth;
                        bestArea = area;
                        bestVariant = {
                            url: new URL(urlLine, url).href,
                            width: width,
                            height: height
                        }
                    }
                }
            }

            if (isMaster && bestVariant) {
                return await parseM3u8(bestVariant.url, visited, bestVariant, { bypassCache }) || makeEmptyManifestMeta(bestVariant);
            }

            const regexDuration = /#EXTINF:\s*([\d\.]+)/g;
            let match, hasSegments = false, fragCount = 0;
            while ((match = regexDuration.exec(text)) !== null) {
                hasSegments = true;
                fragCount++;
                duration += parseFloat(match[1]);
            }

            if (!hasSegments && !isMaster) return makeEmptyManifestMeta(inheritedMeta);

            let firstSegUri = '';
            for (const line of lines) {
                if (line && !line.startsWith('#')) {
                    firstSegUri = line;
                    break;
                }
            }

            const hasEndList = /#EXT-X-ENDLIST\b/i.test(text);
            const ptMatch = text.match(/#EXT-X-PLAYLIST-TYPE:\s*(VOD|EVENT)\b/i);
            const playlistType = ptMatch ? ptMatch[1].toUpperCase() : '';
            const seqMatch = text.match(/#EXT-X-MEDIA-SEQUENCE:\s*(\d+)/i);
            const mediaSeq = seqMatch ? parseInt(seqMatch[1], 10) : null;
            const tdMatch = text.match(/#EXT-X-TARGETDURATION:\s*([\d.]+)/i);
            const targetDuration = tdMatch ? parseFloat(tdMatch[1]) : 0;
            const hasLlHlsTag = /#EXT-X-(?:PART-INF|PART|SERVER-CONTROL|PRELOAD-HINT)\b/i.test(text);

            let isLive = false;
            let liveConfidence = 'none';
            let liveReason = '';

            if (hasEndList || playlistType === 'VOD') {
                isLive = false;
                liveConfidence = 'high';
                liveReason = 'hls-vod';
            } else if (playlistType === 'EVENT') {
                isLive = true;
                liveConfidence = 'high';
                liveReason = 'hls-event';
            } else if (hasLlHlsTag) {
                isLive = true;
                liveConfidence = 'high';
                liveReason = 'hls-ll';
            } else if ((mediaSeq !== null && mediaSeq > 0) || (duration <= 120 && fragCount <= 30)) {
                // 候选直播：后续由 scheduleLiveRecheck 绕缓存二次确认，避免静态漏标 ENDLIST 误报
                isLive = true;
                liveConfidence = 'medium';
                liveReason = 'hls-rolling-candidate';
            } else if (duration > 600 || fragCount > 100) {
                isLive = false;
                liveConfidence = 'low';
                liveReason = 'hls-static-long';
            } else {
                isLive = false;
                liveConfidence = 'low';
                liveReason = 'hls-no-endlist-check';
            }

            // 加密清单（非 NONE）、fMP4 清单（#EXT-X-MAP）或直播流跳过首片下载与 SPS 扫描，避免打扰直播源
            const isEncrypted = /#EXT-X-KEY:[^\r\n]*METHOD=(?!NONE\b)[A-Z0-9-]+/i.test(text);
            const isFmp4Map = /#EXT-X-MAP:/i.test(text);
            if (!isLive && !isEncrypted && !isFmp4Map) {
                const tsBuffer = await fetchFirstTs(url, text);
                if (tsBuffer) {
                    const res = extractResolutionFromTS(tsBuffer);
                    if (res && res.width && res.height) {
                        inheritedMeta.width = res.width;
                        inheritedMeta.height = res.height;
                    }
                }
            }

            return {
                duration: isLive ? 0 : duration,
                rawDuration: duration,
                width: inheritedMeta.width || 0,
                height: inheritedMeta.height || 0,
                resolution: getResolution(inheritedMeta.width || 0, inheritedMeta.height || 0),
                isLive: isLive,
                liveConfidence: liveConfidence,
                liveReason: liveReason,
                liveSeq: mediaSeq,
                liveFragCount: fragCount,
                livePlaylistType: playlistType,
                targetDuration: targetDuration,
                firstSegUri: firstSegUri
            };
        } catch (e) { return makeEmptyManifestMeta(inheritedMeta); }
    }

    function parseIsoDuration(durationStr) {
        if (!durationStr) return 0;
        const regex = /P(?:[\d.]+Y)?(?:[\d.]+M)?(?:[\d.]+W)?(?:[\d.]+D)?(?:T(?:([\d.]+)H)?(?:([\d.]+)M)?(?:([\d.]+)S)?)?/;
        const matches = durationStr.match(regex);
        if (!matches) return 0;
        const hours = parseFloat(matches[1] || 0);
        const minutes = parseFloat(matches[2] || 0);
        const seconds = parseFloat(matches[3] || 0);
        return hours * 3600 + minutes * 60 + seconds;
    }

    async function parseMpd(url, visited = new Set(), inheritedMeta = { width: 0, height: 0 }, options = {}) {
        if (visited.has(url)) return null;
        visited.add(url);
        const bypassCache = Boolean(options && options.bypassCache);
        try {
            const text = await requestText(url, bypassCache);
            const parser = new DOMParser();
            const xmlDoc = parser.parseFromString(text, "text/xml");

            let duration = 0;
            let isLive = false;
            let liveConfidence = 'none';
            let liveReason = '';
            const mpdNode = xmlDoc.documentElement;
            if (mpdNode && (mpdNode.localName === "MPD" || mpdNode.tagName.includes("MPD"))) {
                const mpdType = (mpdNode.getAttribute("type") || '').trim().toLowerCase();
                const mediaPresentationDuration = mpdNode.getAttribute("mediaPresentationDuration");
                const minUpdatePeriod = mpdNode.getAttribute("minimumUpdatePeriod");
                const timeShiftDepth = mpdNode.getAttribute("timeShiftBufferDepth");

                if (mpdType === 'dynamic') {
                    isLive = true;
                    liveConfidence = 'high';
                    liveReason = 'dash-dynamic';
                } else if (mpdType !== 'static' && !mediaPresentationDuration && (minUpdatePeriod || timeShiftDepth)) {
                    isLive = true;
                    liveConfidence = 'high';
                    liveReason = 'dash-update-period';
                } else if (mpdType === 'static') {
                    isLive = false;
                    liveConfidence = 'high';
                    liveReason = 'dash-static';
                }

                if (!isLive && mediaPresentationDuration) {
                    duration = parseIsoDuration(mediaPresentationDuration);
                }
            }

            if (!isLive && duration === 0) {
                const periods = xmlDoc.getElementsByTagNameNS ? xmlDoc.getElementsByTagNameNS("*", "Period") : xmlDoc.getElementsByTagName("Period");
                for (let i = 0; i < periods.length; i++) {
                    const d = periods[i].getAttribute("duration");
                    if (d) duration += parseIsoDuration(d);
                }
            }

            let maxWidth = inheritedMeta.width || 0;
            let maxHeight = inheritedMeta.height || 0;

            const representations = xmlDoc.getElementsByTagNameNS ? xmlDoc.getElementsByTagNameNS("*", "Representation") : xmlDoc.getElementsByTagName("Representation");
            for (let i = 0; i < representations.length; i++) {
                const rep = representations[i];
                const w = parseInt(rep.getAttribute("width") || 0);
                const h = parseInt(rep.getAttribute("height") || 0);
                if (w * h > maxWidth * maxHeight) {
                    maxWidth = w;
                    maxHeight = h;
                }
            }

            return {
                duration: isLive ? 0 : duration,
                rawDuration: duration,
                width: maxWidth,
                height: maxHeight,
                resolution: getResolution(maxWidth, maxHeight),
                isLive: isLive,
                liveConfidence: liveConfidence,
                liveReason: liveReason,
                liveSeq: null,
                liveFragCount: 0,
                livePlaylistType: '',
                targetDuration: 0,
                firstSegUri: ''
            };
        } catch (e) { return makeEmptyManifestMeta(inheritedMeta); }
    }

    // 解密并提取 Next.js 数据节点 (__NEXT_DATA__) 中伪装的媒体链接
    function parseNextData() {
        if (!IS_TOP) return;
        try {
            const nextDataEl = document.getElementById('__NEXT_DATA__');
            if (!nextDataEl) return;
            const data = JSON.parse(nextDataEl.textContent);
            const pageProps = data?.props?.pageProps;
            const ev = pageProps?.ev;
            const video = pageProps?.video;
            if (ev && ev.d && ev.k) {
                // 动态字符偏移还原算法
                const decryptedStr = atob(ev.d).split("").map(c => String.fromCharCode(c.charCodeAt(0) - ev.k)).join("");
                const decrypted = JSON.parse(decryptedStr);
                if (decrypted && decrypted.videoUrl) {
                    // 将伪装成图片的视频流地址加入强 M3U8 白名单以穿透过滤忽略机制
                    addForceUrl(FORCE_M3U8_URLS, decrypted.videoUrl);

                    let resStr = '720P';
                    if (video?.sources?.[0]?.resolution) {
                        resStr = `${video.sources[0].resolution}P`;
                    }

                    handleMediaFound({
                        url: decrypted.videoUrl,
                        type: 'video',
                        ext: 'm3u8',
                        duration: video?.duration || 0,
                        width: 0,
                        height: 0,
                        resolution: resStr,
                        title: video?.nameZh || video?.name || document.title,
                        referer: window.location.href,
                        origin: window.location.origin
                    });
                }
            }
        } catch (e) {
            console.warn("MediaHunter: Failed to parse and decrypt __NEXT_DATA__", e);
        }
    }

    function handleMediaFound(media) {
        if (IS_TOP) addMedia(media);
        else {
            delete media.title;
            window.top.postMessage({ type: 'MH_ADD_MEDIA', media: media }, '*');
        }
    }

    function addMedia(media) {
        if (!media.id) media.id = Math.random().toString(36).substr(2, 9);
        if (!media.title) media.title = document.title || "未知媒体资源";

        const dedupKey = getMediaDedupKey(media.url);
        media._dedupKey = dedupKey;
        const existingIndex = STATE.mediaList.findIndex(m => (m._dedupKey || getMediaDedupKey(m.url)) === dedupKey);

        const checkShouldDrop = (m) => {
            if (m.isPageUrl || m.isLive) return false;

            const hasDuration = m.duration && m.duration > 0;

            if (m.type === 'audio') {
                // 过滤显示为 0:00 的超短界面音效，同时保留 1s 以上正常短音频
                return !hasDuration || m.duration < 1;
            } else {
                const hasResolution = m.resolution && m.resolution.trim() !== '';

                if (!hasDuration && !hasResolution) {
                    return true;
                }

                const isStream = ['m3u8', 'mpd', 'ts', 'flv'].includes(m.ext);
                if (!isStream && (!hasDuration || m.duration <= 5)) {
                    return true;
                }

                return false;
            }
        };

        if (existingIndex !== -1) {
            const existing = STATE.mediaList[existingIndex];

            if (existing.isPageUrl && !media.isPageUrl) {
                return;
            }

            // 按置信度安全合并直播状态，避免高置信直播被空值或低置信回调覆盖
            const existConf = LIVE_CONF_RANK[existing.liveConfidence || 'none'] || 0;
            const newConf = LIVE_CONF_RANK[media.liveConfidence || 'none'] || 0;
            const newIsLiveSet = typeof media.isLive === 'boolean' && (media.isLive || media.liveReason === 'hls-vod' || media.liveReason === 'hls-static-confirmed' || media.liveReason === 'dash-static');
            const takeNewLive = newIsLiveSet && (
                (newConf > existConf) ||
                (newConf === existConf && media.liveReason && media.liveReason !== existing.liveReason &&
                    (media.liveReason === 'hls-rolling-confirmed' || media.liveReason === 'hls-static-confirmed' || media.liveReason === 'hls-vod' || media.liveReason === 'dash-dynamic')) ||
                (!existing.isLive && media.isLive && newConf >= existConf && newConf > 0)
            );
            const mergedIsLive = takeNewLive ? Boolean(media.isLive) : Boolean(existing.isLive);
            const mergedLiveConf = takeNewLive ? (media.liveConfidence || 'none') : (existing.liveConfidence || 'none');
            const mergedLiveReason = takeNewLive ? (media.liveReason || '') : (existing.liveReason || '');
            const mergedLiveProtocol = media.liveProtocol || existing.liveProtocol || '';
            const mergedLiveSeq = (media.liveSeq !== null && media.liveSeq !== undefined) ? media.liveSeq : (existing.liveSeq !== undefined ? existing.liveSeq : null);
            const mergedLiveFragCount = media.liveFragCount > 0 ? media.liveFragCount : (existing.liveFragCount || 0);
            const mergedPlaylistType = media.livePlaylistType || existing.livePlaylistType || '';

            const liveChanged = (
                mergedIsLive !== Boolean(existing.isLive) ||
                mergedLiveConf !== (existing.liveConfidence || 'none') ||
                mergedLiveReason !== (existing.liveReason || '')
            );

            // 直播流时长统一归零；若从候选直播降级为点播，允许恢复有效时长
            let mergedDuration = 0;
            if (!mergedIsLive) {
                if (existing.isLive && media.duration > 0) mergedDuration = media.duration;
                else mergedDuration = media.duration > 0 ? media.duration : (existing.duration || 0);
            }

            // 真实分辨率（width x height）绝对优先，允许覆盖任何档位标签（如 蓝光/超清/高清/标清/流畅/2M）
            const existHasPixel = existing.width > 0 && existing.height > 0;
            const newHasPixel = media.width > 0 && media.height > 0;
            const hasNewRealRes = Boolean(
                (newHasPixel && !existHasPixel) ||
                (media.resolution && existing.resGuessed && !media.resGuessed)
            );
            const hasNewMissingRes = Boolean(!existing.resolution && media.resolution);
            const takeNewRes = hasNewRealRes || hasNewMissingRes;
            const mergedWidth = newHasPixel
                ? media.width
                : ((existing.width > 0) ? existing.width : 0);
            const mergedHeight = newHasPixel
                ? media.height
                : ((existing.height > 0) ? existing.height : 0);
            const mergedResolution = (takeNewRes && newHasPixel)
                ? getResolution(media.width, media.height)
                : (takeNewRes ? media.resolution : (existHasPixel ? getResolution(existing.width, existing.height) : (existing.resolution || '')));
            const mergedResGuessed = (mergedWidth > 0 && mergedHeight > 0)
                ? false
                : (takeNewRes ? Boolean(media.resGuessed) : Boolean(existing.resGuessed));
            const canUpgradeExt = Boolean((!existing.ext || existing.ext === 'mp4' || existing.ext === 'unknown') && media.ext && media.ext !== 'mp4' && media.ext !== 'unknown');
            const mergedExt = canUpgradeExt ? media.ext : existing.ext;
            const mergedTitle = (existing.title && existing.title !== "未知媒体资源") ? existing.title : (media.title || existing.title);
            const mergedBitrateKbps = (media.bitrateKbps || 0) > (existing.bitrateKbps || 0) ? media.bitrateKbps : (existing.bitrateKbps || 0);
            const mergedQualityRank = (media.qualityRank || 0) > (existing.qualityRank || 0) ? media.qualityRank : (existing.qualityRank || 0);

            // 同 dedupKey 冲突时，若新 URL 携带更多查询参数或关键签名参数，自动升级替换残缺旧 URL（防文本提取截断占位）
            let shouldUpgradeUrl = false;
            if (!existing.isPageUrl && !media.isPageUrl && media.url && existing.url && media.url !== existing.url) {
                try {
                    const eObj = new URL(existing.url, document.baseURI);
                    const nObj = new URL(media.url, document.baseURI);
                    const sigRe = /(?:^|[?&])(?:sign|signature|wsSecret|wsTime|auth_key|txSecret|txTime|volcSecret|volcTime|token)=/i;
                    const eHasSig = sigRe.test(eObj.search);
                    const nHasSig = sigRe.test(nObj.search);
                    const eCount = Array.from(eObj.searchParams.keys()).length;
                    const nCount = Array.from(nObj.searchParams.keys()).length;
                    if ((nHasSig && !eHasSig) || (nHasSig === eHasSig && nCount > eCount)) {
                        shouldUpgradeUrl = true;
                    }
                } catch (e) { }
            }
            const mergedUrl = shouldUpgradeUrl ? media.url : existing.url;

            const needsUpdate = (
                liveChanged ||
                mergedDuration !== (existing.duration || 0) ||
                takeNewRes ||
                (mergedWidth !== (existing.width || 0) || mergedHeight !== (existing.height || 0)) ||
                mergedBitrateKbps !== (existing.bitrateKbps || 0) ||
                mergedQualityRank !== (existing.qualityRank || 0) ||
                canUpgradeExt ||
                shouldUpgradeUrl
            );

            if (needsUpdate) {
                if (shouldUpgradeUrl) STATE.sniffedUrls.add(media.url);
                const merged = {
                    ...existing,
                    url: mergedUrl,
                    duration: mergedDuration,
                    resolution: mergedResolution,
                    resGuessed: mergedResGuessed,
                    width: mergedWidth,
                    height: mergedHeight,
                    bitrateKbps: mergedBitrateKbps,
                    qualityRank: mergedQualityRank,
                    ext: mergedExt,
                    title: mergedTitle,
                    isLive: mergedIsLive,
                    liveConfidence: mergedLiveConf,
                    liveReason: mergedLiveReason,
                    liveProtocol: mergedLiveProtocol,
                    liveSeq: mergedLiveSeq,
                    liveFragCount: mergedLiveFragCount,
                    livePlaylistType: mergedPlaylistType,
                    id: existing.id,
                    _dedupKey: existing._dedupKey || dedupKey,
                    _copyUntil: existing._copyUntil,
                    _copyText: existing._copyText,
                    _copyTimer: existing._copyTimer,
                    _dlUntil: existing._dlUntil,
                    _dlTimer: existing._dlTimer,
                    _dlErrUntil: existing._dlErrUntil,
                    _dlErrText: existing._dlErrText,
                    _dlPending: existing._dlPending
                };
                if (checkShouldDrop(merged)) {
                    STATE.mediaList.splice(existingIndex, 1);
                    updateButtonVisibility();
                    scheduleRender();
                    return;
                }
                STATE.mediaList[existingIndex] = merged;
                updateButtonVisibility();
                scheduleRender();
            }
            return;
        }

        STATE.sniffedUrls.add(media.url);

        if (checkShouldDrop(media)) return;

        STATE.mediaList.push(media);
        updateButtonVisibility();
        scheduleRender();
    }

    function extractUrlsFromTextAsync(text, sourceSessionId = PAGE_SESSION_ID, needsUnescape = true) {
        if (!text || typeof text !== 'string' || text.length > 5000000) return;
        if (sourceSessionId !== PAGE_SESSION_ID) return;
        // 零拷贝快速预检：不含目标媒体后缀直接返回，跳过调度与全文反转义
        if (!REGEX_MEDIA_EXT_FAST.test(text)) return;

        const schedule = window.requestIdleCallback || window.setTimeout;
        schedule(() => {
            if (sourceSessionId !== PAGE_SESSION_ID) return;

            // 先反转义 JSON 常见的 \u0026/\u003d/\u003f 与 &amp;，防止正则遇到反斜杠把签名参数（如 &sign=...）截断
            const cleanText = needsUnescape
                ? text
                    .replace(/\\\//g, '/')
                    .replace(/\\u0026/gi, '&')
                    .replace(/\\u003d/gi, '=')
                    .replace(/\\u003f/gi, '?')
                    .replace(/&amp;/gi, '&')
                : text;
            const handleMatch = (rawUrl, isProtocolRelative) => {
                let cleanUrl = rawUrl.replace(/&amp;/gi, '&').replace(/\\u0026/gi, '&');
                if (isProtocolRelative) {
                    try {
                        cleanUrl = new URL(cleanUrl, document.baseURI).href;
                    } catch (e) {
                        return;
                    }
                }
                if (!GLOBAL_EXTRACTED_TEXT_URLS.has(cleanUrl)) {
                    GLOBAL_EXTRACTED_TEXT_URLS.add(cleanUrl);
                    if (!STATE.sniffedUrls.has(cleanUrl) && !INFLIGHT_KEYS.has(getMediaDedupKey(cleanUrl))) {
                        checkNetworkResource(cleanUrl, null, sourceSessionId);
                    }
                }
            };

            const regexUrl = new RegExp(`https?:\\/\\/[^"'\\s<>\\{\\}\\[\\]\\\\]+\\.(?:${EXTRACT_EXT_PATTERN})(?:\\?[^"'\\s<>\\{\\}\\[\\]\\\\]*)?`, 'gi');
            let match;
            while ((match = regexUrl.exec(cleanText)) !== null) {
                handleMatch(match[0], false);
            }

            // 兼容协议相对媒体链接（如 //s36.bigcdn.cc/.../720.mp4），排除注释 /// 与已带协议头的 URL
            const regexProtoRel = new RegExp(`(?<![a-z0-9:/])\\/\\/[a-z0-9-]+(?:\\.[a-z0-9-]+)+\\/[^"'\\s<>\\{\\}\\[\\]\\\\]*\\.(?:${EXTRACT_EXT_PATTERN})(?:\\?[^"'\\s<>\\{\\}\\[\\]\\\\]*)?`, 'gi');
            while ((match = regexProtoRel.exec(cleanText)) !== null) {
                handleMatch(match[0], true);
            }
        }, { timeout: 2000 });
    }

    function updateActiveVideoInfo(duration, width, height, fromIframe = false, isLive = false) {
        const liveFlag = Boolean(isLive || duration === Infinity);
        if (!liveFlag && (!duration || !isFinite(duration) || duration <= 0)) return;
        const area = (width || 0) * (height || 0);
        const prevArea = (ACTIVE_VIDEO_INFO.width || 0) * (ACTIVE_VIDEO_INFO.height || 0);
        const isStale = Date.now() - ACTIVE_VIDEO_INFO.updatedAt > 5000;
        if (fromIframe && !isStale && area < prevArea) return;

        const nextDuration = liveFlag ? Infinity : duration;
        const durChanged = liveFlag !== Boolean(ACTIVE_VIDEO_INFO.isLive) ||
            (!liveFlag && Math.abs((ACTIVE_VIDEO_INFO.duration || 0) - nextDuration) > 1);
        ACTIVE_VIDEO_INFO = {
            duration: nextDuration,
            width: width || 0,
            height: height || 0,
            updatedAt: Date.now(),
            isLive: liveFlag
        };
        if (durChanged) scheduleRender();
    }

    // 校验 URL 猜测分辨率与播放器真实宽高是否相容，防止低清直链被高清播放器分辨率错标
    function isResCompatibleWithGuess(guessedRes, activeWidth, activeHeight) {
        if (!guessedRes) return true;
        if (!activeWidth || !activeHeight) return false;
        const upper = String(guessedRes).trim().toUpperCase();

        const wxH = upper.match(/^(\d{3,4})X(\d{3,4})$/);
        if (wxH) {
            const gw = parseInt(wxH[1], 10);
            const gh = parseInt(wxH[2], 10);
            return Math.abs(activeWidth - gw) / gw <= 0.08 && Math.abs(activeHeight - gh) / gh <= 0.08;
        }

        let targetPx = 0;
        if (upper === '8K') targetPx = 4320;
        else if (upper === '4K') targetPx = 2160;
        else if (upper === '2K') targetPx = 1440;
        else {
            const matchP = upper.match(/^(\d{3,4})P$/);
            if (matchP) targetPx = parseInt(matchP[1], 10);
        }
        if (!targetPx) return true;

        // 误差严格收紧在 8% 内（避免如 360P 被竖屏 404x720 误匹配：|404-360|/360 ≈ 12.2%）
        const matchH = Math.abs(activeHeight - targetPx) / targetPx <= 0.08;
        const matchW = activeHeight > activeWidth && Math.abs(activeWidth - targetPx) / targetPx <= 0.08;
        return matchH || matchW;
    }

    function syncDomRes(activeRes, activeWidth, activeHeight, activeDuration, activeIsLive = false) {
        const isLive = Boolean(activeIsLive || activeDuration === Infinity);
        if (!activeRes || (!isLive && (!activeDuration || activeDuration <= 0))) return;
        updateActiveVideoInfo(isLive ? Infinity : activeDuration, activeWidth, activeHeight, true, isLive);
        let videos = STATE.mediaList.filter(m => m.type === 'video' && !m.isPageUrl);

        let candidates;
        if (isLive) {
            // 直播场景无法依赖时长相等，优先匹配已标 LIVE 的视频或未测出时长的流媒体候选
            candidates = videos.filter(m => m.isLive || (['m3u8', 'mpd', 'flv'].includes(m.ext) && (!m.duration || m.duration <= 0)));
        } else {
            // 筛选出所有与当前正在播放的媒体时长相近（相差在 1 秒以内）的已嗅探资源
            candidates = videos.filter(m => !m.isLive && m.duration > 0 && Math.abs(m.duration - activeDuration) <= 1);
        }

        // 当且仅当列表里有且仅有一个候选资源时，才进行分辨率反向同步；且不能覆盖冲突的 URL 清晰度猜值
        if (candidates.length === 1) {
            let m = candidates[0];
            let changed = false;
            if (!m.resolution || (m.resGuessed && isResCompatibleWithGuess(m.resolution, activeWidth, activeHeight))) {
                m.resolution = activeRes;
                m.width = activeWidth || m.width || 0;
                m.height = activeHeight || m.height || 0;
                m.resGuessed = false;
                changed = true;
            }
            if (isLive && !m.isLive) {
                m.isLive = true;
                m.duration = 0;
                if ((LIVE_CONF_RANK[m.liveConfidence || 'none'] || 0) < LIVE_CONF_RANK.high) {
                    m.liveConfidence = 'high';
                    m.liveReason = 'dom-infinity';
                }
                changed = true;
            }
            if (changed) scheduleRender();
        }
    }

    function scanDOM() {
        const currentSession = PAGE_SESSION_ID;

        if (IS_TOP && document.title) {
            let titleUpdated = false;
            STATE.mediaList.forEach(m => {
                if (m.title !== document.title) {
                    m.title = document.title;
                    titleUpdated = true;
                }
            });
            if (titleUpdated) scheduleRender();
        }

        let activeVideoEl = null;
        let maxArea = 0;

        let mediaElements = [
            ...document.getElementsByTagName('video'),
            ...document.getElementsByTagName('audio'),
            ...document.getElementsByTagName('source')
        ];

        mediaElements.forEach(el => {
            const isVideoEl = el.tagName === 'VIDEO';
            const isAudioEl = el.tagName === 'AUDIO';
            const isSourceEl = el.tagName === 'SOURCE';

            // 长期绑定轻量事件监听（WeakSet 防重），确保超过 120s 轮询周期后切换清晰度仍可即时捕获
            if ((isVideoEl || isAudioEl) && !BOUND_MEDIA_ELS.has(el)) {
                BOUND_MEDIA_ELS.add(el);
                let switchTimer = null;
                const onMediaSwitch = () => {
                    if (switchTimer) clearTimeout(switchTimer);
                    switchTimer = setTimeout(() => {
                        const liveSession = PAGE_SESSION_ID;
                        let liveSrc = el.currentSrc || el.src || el.getAttribute('src');
                        if (liveSrc && !liveSrc.startsWith('blob:')) {
                            try { liveSrc = new URL(liveSrc, document.baseURI).href; } catch (e) { liveSrc = ''; }
                        } else {
                            liveSrc = '';
                        }
                        if (liveSrc && el.readyState >= 1) {
                            const fmt = detectFormat(liveSrc);
                            let resGuessed = false;
                            let res = (isVideoEl && el.videoWidth) ? getResolution(el.videoWidth, el.videoHeight) : '';
                            if (!res) {
                                res = guessResolutionFromUrl(liveSrc);
                                if (res) resGuessed = true;
                            }
                            const liveIsLive = el.duration === Infinity;
                            handleMediaFound({
                                url: liveSrc,
                                type: isVideoEl ? 'video' : 'audio',
                                ext: (fmt && fmt.ext) || (isVideoEl ? 'mp4' : 'mp3'),
                                duration: (!liveIsLive && isFinite(el.duration) && el.duration > 0) ? el.duration : 0,
                                width: isVideoEl ? (el.videoWidth || 0) : 0,
                                height: isVideoEl ? (el.videoHeight || 0) : 0,
                                resolution: res,
                                resGuessed: resGuessed,
                                isLive: liveIsLive,
                                liveConfidence: liveIsLive ? 'high' : 'none',
                                liveReason: liveIsLive ? 'dom-infinity' : '',
                                referer: window.location.href,
                                origin: window.location.origin
                            });
                            DOM_CACHE.set(el, liveSrc);
                        }
                        if (isVideoEl && el.videoWidth && el.videoHeight && (el.duration === Infinity || (isFinite(el.duration) && el.duration > 0))) {
                            const liveRes = getResolution(el.videoWidth, el.videoHeight);
                            const liveIsLive = el.duration === Infinity;
                            if (IS_TOP) {
                                updateActiveVideoInfo(liveIsLive ? Infinity : el.duration, el.videoWidth, el.videoHeight, false, liveIsLive);
                                syncDomRes(liveRes, el.videoWidth, el.videoHeight, liveIsLive ? Infinity : el.duration, liveIsLive);
                            } else {
                                window.top.postMessage({ type: 'MH_SYNC_DOM_RES', resolution: liveRes, width: el.videoWidth, height: el.videoHeight, duration: liveIsLive ? 0 : el.duration, isLive: liveIsLive }, '*');
                            }
                        }
                        if (PAGE_SESSION_ID === liveSession && liveSrc && !(el.readyState >= 1 && (!isVideoEl || el.videoWidth > 0)) && !STATE.sniffedUrls.has(liveSrc) && !INFLIGHT_KEYS.has(getMediaDedupKey(liveSrc))) {
                            checkNetworkResource(liveSrc, null, liveSession);
                        }
                    }, 150);
                };
                el.addEventListener('loadedmetadata', onMediaSwitch);
                el.addEventListener('play', onMediaSwitch);
            }

            if (isVideoEl && el.videoWidth && el.videoHeight) {
                let area = el.videoWidth * el.videoHeight;
                const isBetterArea = area > maxArea;
                const isSameAreaPlaying = area === maxArea && activeVideoEl && activeVideoEl.paused && !el.paused;
                if (isBetterArea || isSameAreaPlaying) {
                    maxArea = area;
                    activeVideoEl = el;
                }
            }

            // video/audio 优先读取真实播放地址 currentSrc；source 读取自身 src 属性
            let src = isSourceEl ? (el.src || el.getAttribute('src')) : (el.currentSrc || el.src || el.getAttribute('src'));
            if (!src || src.startsWith('blob:')) return;
            try { src = new URL(src, document.baseURI).href; } catch (e) { return; }

            if (DOM_CACHE.get(el) === src) return;

            let format = detectFormat(src);
            const isVideo = isVideoEl || (isSourceEl && el.parentElement?.tagName === 'VIDEO');
            const targetEl = isSourceEl ? el.parentElement : el;

            // 非当前正在播放的 <source> 严禁借用父 <video> 的宽高与时长，改为独立探测自身元数据
            if (isSourceEl && targetEl) {
                let activeCurrentSrc = '';
                if (targetEl.currentSrc && !targetEl.currentSrc.startsWith('blob:')) {
                    try { activeCurrentSrc = new URL(targetEl.currentSrc, document.baseURI).href; } catch (e) { }
                }
                if (!activeCurrentSrc || src !== activeCurrentSrc) {
                    DOM_CACHE.set(el, src);
                    if (!STATE.sniffedUrls.has(src) && !INFLIGHT_KEYS.has(getMediaDedupKey(src))) {
                        checkNetworkResource(src, el.type || null, currentSession);
                    }
                    return;
                }
            }

            DOM_CACHE.set(el, src);

            const submitMediaItem = (finalExt) => {
                const createMediaItem = () => {
                    let resGuessed = false;
                    let res = (isVideo && targetEl && targetEl.videoWidth) ? getResolution(targetEl.videoWidth, targetEl.videoHeight) : '';

                    if (!res) {
                        res = guessResolutionFromUrl(src);
                        if (res) resGuessed = true;
                    }

                    const elIsLive = Boolean(targetEl && targetEl.duration === Infinity);
                    return {
                        url: src, type: isVideo ? 'video' : 'audio', ext: finalExt || (isVideo ? 'mp4' : 'mp3'),
                        duration: (!elIsLive && targetEl && isFinite(targetEl.duration) && targetEl.duration > 0) ? targetEl.duration : 0,
                        width: targetEl ? (targetEl.videoWidth || 0) : 0,
                        height: targetEl ? (targetEl.videoHeight || 0) : 0,
                        resolution: res,
                        resGuessed: resGuessed,
                        isLive: elIsLive,
                        liveConfidence: elIsLive ? 'high' : 'none',
                        liveReason: elIsLive ? 'dom-infinity' : '',
                        referer: window.location.href,
                        origin: window.location.origin
                    };
                };

                if (targetEl && targetEl.readyState >= 1) {
                    if (PAGE_SESSION_ID === currentSession) handleMediaFound(createMediaItem());
                } else if (targetEl) {
                    targetEl.addEventListener('loadedmetadata', () => {
                        if (PAGE_SESSION_ID === currentSession) handleMediaFound(createMediaItem());
                    }, { once: true });
                }
            };

            if (!format) {
                if (isVideo || el.tagName === 'AUDIO') {
                    GM_xmlhttpRequest({
                        method: 'HEAD',
                        url: src,
                        timeout: 3000,
                        onload: (res) => {
                            let ext = isVideo ? 'mp4' : 'mp3';
                            const ct = res.responseHeaders && res.responseHeaders.match(/content-type:\s*([^\s;\r\n]+)/i);
                            if (ct && ct[1]) {
                                const detected = detectFormat(src, ct[1]);
                                if (detected && detected.ext) ext = detected.ext;
                            }
                            submitMediaItem(ext);
                        },
                        onerror: () => submitMediaItem(isVideo ? 'mp4' : 'mp3'),
                        ontimeout: () => submitMediaItem(isVideo ? 'mp4' : 'mp3')
                    });
                }
            } else {
                submitMediaItem(format.ext);
            }
        });

        if (activeVideoEl) {
            let activeRes = getResolution(activeVideoEl.videoWidth, activeVideoEl.videoHeight);
            let activeWidth = activeVideoEl.videoWidth;
            let activeHeight = activeVideoEl.videoHeight;
            let activeIsLive = activeVideoEl.duration === Infinity;
            let activeDuration = (!activeIsLive && isFinite(activeVideoEl.duration) && activeVideoEl.duration > 0) ? activeVideoEl.duration : 0;

            if (IS_TOP) {
                if (activeIsLive || activeDuration > 0) updateActiveVideoInfo(activeIsLive ? Infinity : activeDuration, activeWidth, activeHeight, false, activeIsLive);
                syncDomRes(activeRes, activeWidth, activeHeight, activeIsLive ? Infinity : activeDuration, activeIsLive);
            } else {
                window.top.postMessage({ type: 'MH_SYNC_DOM_RES', resolution: activeRes, width: activeWidth, height: activeHeight, duration: activeDuration, isLive: activeIsLive }, '*');
            }
        }
    }

    function startDOMScanner() {
        if (domScanTimer) clearInterval(domScanTimer);
        domScanCount = 0;
        domScanTimer = setInterval(() => {
            scanDOM();
            domScanCount++;
            if (domScanCount >= MAX_DOM_SCANS) {
                clearInterval(domScanTimer);
                domScanTimer = null;
            }
        }, 2000);
    }

    function setupNetworkSniffing() {
        const cacheInterceptedText = (url, text) => {
            if (!url || !text) return;
            if (INTERCEPTED_TEXTS.size >= MAX_INTERCEPT_CACHE) {
                INTERCEPTED_TEXTS.delete(INTERCEPTED_TEXTS.keys().next().value);
            }
            INTERCEPTED_TEXTS.set(url, text);
        };

        const markManifestSignature = (url, text) => {
            if (!url || !text || typeof text !== 'string') return false;
            const head = text.slice(0, 4096).replace(/^\uFEFF/, '').trimStart();
            if (head.startsWith('#EXTM3U')) {
                addForceUrl(FORCE_M3U8_URLS, url);
                return true;
            }
            // 排除 HTML 页面，防止网页正文包含 <MPD 字样时误写入强制 MPD 白名单与缓存
            if (!/^<!doctype\s+html|^<html/i.test(head) && (head.includes('<MPD') || head.includes('<Period'))) {
                addForceUrl(FORCE_MPD_URLS, url);
                return true;
            }
            return false;
        };

        const extractFetchUrl = (input) => {
            if (typeof input === 'string') return input;
            if (input && typeof input.url === 'string') return input.url;
            if (input && typeof input.href === 'string') return input.href;
            return '';
        };

        const isSkippableContentType = (cleanCT) => {
            if (!cleanCT) return false;
            return cleanCT === 'text/event-stream' ||
                cleanCT.startsWith('font/') ||
                cleanCT === 'text/css' ||
                cleanCT.includes('javascript') ||
                cleanCT === 'application/wasm';
        };

        const isDirectMediaContentType = (cleanCT) => {
            return cleanCT.startsWith('video/') || cleanCT.startsWith('audio/');
        };

        const isManifestRequest = (url, cleanCT) => {
            const lowerUrl = url.toLowerCase();
            return lowerUrl.includes('.m3u8') ||
                lowerUrl.includes('.mpd') ||
                cleanCT.includes('mpegurl') ||
                cleanCT.includes('dash+xml');
        };

        const isTextOrJsonContentType = (cleanCT) => {
            if (!cleanCT || isSkippableContentType(cleanCT)) return false;
            return cleanCT.includes('json') || cleanCT.startsWith('text/');
        };

        const isIgnorableNonHttpUrl = (url) => {
            return !url || /^(?:data|blob|chrome-extension|moz-extension):/i.test(url);
        };

        // 主世界安全旁路挂载：优先挂到 unsafeWindow，不可用时自动回退到沙箱 window 与 PerformanceObserver
        const targetWin = PAGE_WIN;

        try {
            const originalFetch = targetWin.fetch;
            if (typeof originalFetch === 'function') {
                const fetchNoop = exportToPage(() => { });
                const wrappedFetch = function (input, init) {
                    const reqSession = PAGE_SESSION_ID;
                    const rawUrl = extractFetchUrl(input);
                    // 立即透传宿主原生 fetch 与 Promise，绝不阻塞或篡改返回/异常行为
                    const promise = originalFetch.apply(this, arguments);

                    if (promise && typeof promise.then === 'function') {
                        const onFulfilled = exportToPage((response) => {
                            try {
                                if (!response) return;
                                const status = response.status || 0;
                                const resType = response.type || '';
                                if (resType === 'opaque' || resType === 'opaqueredirect' || status < 200 || status >= 300 || status === 204) {
                                    return;
                                }

                                const url = String(response.url || rawUrl || '');
                                if (isIgnorableNonHttpUrl(url)) return;

                                const headers = response.headers;
                                const rawCT = (headers && typeof headers.get === 'function') ? (headers.get('content-type') || '') : '';
                                const cleanCT = rawCT.split(';')[0].trim().toLowerCase();
                                if (isSkippableContentType(cleanCT)) return;

                                const rawCL = (headers && typeof headers.get === 'function') ? headers.get('content-length') : null;
                                const contentLen = rawCL ? (parseInt(rawCL, 10) || 0) : 0;

                                // 零请求偷窥 FLV 前 4KB onMetaData（仅对 status 200 的 FLV 流克隆读取后立即 cancel，绝不抢占单连接 Token）
                                const isFlvFetch = cleanCT.includes('flv') || /\.flv(?:[?#]|$)/i.test(url);
                                if (isFlvFetch && status === 200 && response.body && typeof response.clone === 'function' && activeSniffCount < MAX_CONCURRENT_SNIFFS && (contentLen <= 0 || contentLen <= MAX_BINARY_SNIFF_BYTES)) {
                                    let flvClone;
                                    try {
                                        flvClone = response.clone();
                                    } catch (e) {
                                        checkNetworkResource(url, cleanCT, reqSession, contentLen);
                                        return;
                                    }
                                    activeSniffCount++;
                                    sniffStreamSignature(flvClone).then(sig => {
                                        const flvMeta = (sig && sig.isFlv) ? sig.flvMeta : null;
                                        checkNetworkResource(url, cleanCT || 'video/x-flv', reqSession, contentLen, flvMeta);
                                    }).catch(() => {
                                        checkNetworkResource(url, cleanCT, reqSession, contentLen);
                                    }).finally(() => {
                                        activeSniffCount = Math.max(0, activeSniffCount - 1);
                                    });
                                    return;
                                }

                                // 音视频直链、206 分片或大文件快速登记通道：零 clone、零内存拷贝
                                if (status === 206 || isDirectMediaContentType(cleanCT) || contentLen > 3 * 1024 * 1024) {
                                    checkNetworkResource(url, cleanCT, reqSession, contentLen);
                                    return;
                                }

                                if (!response.body || typeof response.clone !== 'function') {
                                    checkNetworkResource(url, cleanCT, reqSession, contentLen);
                                    return;
                                }

                                const isManifest = isManifestRequest(url, cleanCT);
                                const isTextOrJson = isTextOrJsonContentType(cleanCT);

                                if (isManifest || isTextOrJson) {
                                    // 仅对合理体积的 Manifest / 文本 / JSON 响应进行全文克隆解析
                                    if (contentLen > MAX_TEXT_INSPECT_BYTES) {
                                        checkNetworkResource(url, cleanCT, reqSession, contentLen);
                                        return;
                                    }
                                    let clone;
                                    try {
                                        clone = response.clone();
                                    } catch (e) {
                                        checkNetworkResource(url, cleanCT, reqSession, contentLen);
                                        return;
                                    }
                                    clone.text().then(text => {
                                        if (text && typeof text === 'string' && text.length <= MAX_TEXT_INSPECT_BYTES) {
                                            const hitSig = markManifestSignature(url, text);
                                            if (hitSig) {
                                                cacheInterceptedText(url, text);
                                            }
                                            checkNetworkResource(url, cleanCT, reqSession, contentLen);
                                            extractUrlsFromTextAsync(text, reqSession, true);
                                        } else {
                                            checkNetworkResource(url, cleanCT, reqSession, contentLen);
                                        }
                                    }).catch(() => {
                                        checkNetworkResource(url, cleanCT, reqSession, contentLen);
                                    });
                                } else {
                                    // 对可疑小体积无后缀/二进制/伪装图片响应执行受控并发的 1KB 内容透视
                                    const canSniff = activeSniffCount < MAX_CONCURRENT_SNIFFS &&
                                        (cleanCT === '' || cleanCT === 'application/octet-stream' || cleanCT === 'binary/octet-stream' ||
                                            (cleanCT.startsWith('image/') && contentLen > 0 && contentLen <= MAX_BINARY_SNIFF_BYTES)) &&
                                        contentLen <= MAX_BINARY_SNIFF_BYTES;

                                    if (!canSniff) {
                                        checkNetworkResource(url, cleanCT, reqSession, contentLen);
                                        return;
                                    }

                                    let clone;
                                    try {
                                        clone = response.clone();
                                    } catch (e) {
                                        checkNetworkResource(url, cleanCT, reqSession, contentLen);
                                        return;
                                    }

                                    activeSniffCount++;
                                    sniffStreamSignature(clone).then(sig => {
                                        if (sig && sig.isFlv) {
                                            addForceUrl(FORCE_FLV_URLS, url);
                                            checkNetworkResource(url, 'video/x-flv', reqSession, contentLen, sig.flvMeta || null);
                                            return;
                                        }
                                        const headerText = sig && sig.headerText;
                                        if (headerText && markManifestSignature(url, headerText)) {
                                            requestText(url).then(fullText => {
                                                if (fullText) {
                                                    cacheInterceptedText(url, fullText);
                                                    extractUrlsFromTextAsync(fullText, reqSession, true);
                                                }
                                                checkNetworkResource(url, cleanCT, reqSession, contentLen);
                                            }).catch(() => {
                                                checkNetworkResource(url, cleanCT, reqSession, contentLen);
                                            });
                                            return;
                                        }
                                        checkNetworkResource(url, cleanCT, reqSession, contentLen);
                                    }).catch(() => {
                                        checkNetworkResource(url, cleanCT, reqSession, contentLen);
                                    }).finally(() => {
                                        activeSniffCount = Math.max(0, activeSniffCount - 1);
                                    });
                                }
                            } catch (e) { }
                        });
                        try {
                            promise.then(onFulfilled, fetchNoop);
                        } catch (e) { }
                    }

                    return promise;
                };
                targetWin.fetch = exportToPage(wrappedFetch);
            }
        } catch (e) {
            console.warn("MediaHunter: fetch hook skipped", e);
        }

        try {
            const xhrCtor = targetWin.XMLHttpRequest;
            const xhrProto = xhrCtor && xhrCtor.prototype;
            if (xhrProto && typeof xhrProto.open === 'function' && typeof xhrProto.send === 'function') {
                const originalXHROpen = xhrProto.open;
                const originalXHRSend = xhrProto.send;
                const xhrMetaMap = new WeakMap();

                xhrProto.open = exportToPage(function (method, url) {
                    try {
                        const prev = xhrMetaMap.get(this) || { listenerAdded: false };
                        prev.url = (url == null) ? '' : String(url);
                        prev.reqSession = PAGE_SESSION_ID;
                        xhrMetaMap.set(this, prev);
                    } catch (e) { }
                    return originalXHROpen.apply(this, arguments);
                });

                xhrProto.send = exportToPage(function (body) {
                    try {
                        const meta = xhrMetaMap.get(this) || { url: '', reqSession: PAGE_SESSION_ID, listenerAdded: false };
                        if (!meta.listenerAdded) {
                            meta.listenerAdded = true;
                            xhrMetaMap.set(this, meta);
                            const onReadyState = exportToPage(function () {
                                try {
                                    const rs = this.readyState;
                                    if (rs !== 2 && rs !== 3 && rs !== 4) return;
                                    const status = this.status || 0;
                                    if (status < 200 || status >= 300 || status === 204) return;

                                    const curMeta = xhrMetaMap.get(this);
                                    const url = String(this.responseURL || (curMeta && curMeta.url) || '');
                                    if (isIgnorableNonHttpUrl(url)) return;

                                    const rawCT = this.getResponseHeader('content-type') || '';
                                    const cleanCT = rawCT.split(';')[0].trim().toLowerCase();
                                    if (isSkippableContentType(cleanCT)) return;

                                    const rawCL = this.getResponseHeader('content-length');
                                    const contentLen = rawCL ? (parseInt(rawCL, 10) || 0) : 0;
                                    const reqSession = (curMeta && curMeta.reqSession) || PAGE_SESSION_ID;

                                    // 早期快路径：HTTP-FLV / 持续性直连流长连接不会到达 readyState 4，收到响应头即登记
                                    // manifest（m3u8/mpd）属于有限响应，保留给 readyState 4 复用 responseText 避免重复请求
                                    if (rs === 2 || rs === 3) {
                                        if (curMeta && curMeta.earlyReported) return;
                                        const isFlvLike = cleanCT.includes('flv') || /\.flv(?:[?#]|$)/i.test(url);
                                        if ((isDirectMediaContentType(cleanCT) && !isManifestRequest(url, cleanCT)) || isFlvLike) {
                                            if (curMeta) {
                                                curMeta.earlyReported = true;
                                                xhrMetaMap.set(this, curMeta);
                                            }
                                            checkNetworkResource(url, cleanCT, reqSession, contentLen);
                                        }
                                        return;
                                    }

                                    // 若已在 readyState 2/3 上报过直连媒体，避免完成时重复探测
                                    if (curMeta && curMeta.earlyReported && (isDirectMediaContentType(cleanCT) || cleanCT.includes('flv'))) {
                                        return;
                                    }

                                    // 音视频直链、206 分片、大文件与 blob 响应快速放行：禁止暴力文本解码
                                    if (status === 206 || isDirectMediaContentType(cleanCT) || contentLen > 3 * 1024 * 1024 || this.responseType === 'blob') {
                                        checkNetworkResource(url, cleanCT, reqSession, contentLen);
                                        return;
                                    }

                                    const isManifest = isManifestRequest(url, cleanCT);
                                    const isTextOrJson = isTextOrJsonContentType(cleanCT);
                                    const lowerUrl = url.toLowerCase();

                                    if (isManifest || isTextOrJson) {
                                        if (contentLen > MAX_TEXT_INSPECT_BYTES) {
                                            checkNetworkResource(url, cleanCT, reqSession);
                                            return;
                                        }
                                        if (this.responseType === '' || this.responseType === 'text') {
                                            const text = this.responseText;
                                            if (text && typeof text === 'string' && text.length <= MAX_TEXT_INSPECT_BYTES) {
                                                const hitSig = markManifestSignature(url, text);
                                                if (hitSig) {
                                                    cacheInterceptedText(url, text);
                                                }
                                                checkNetworkResource(url, cleanCT, reqSession);
                                                extractUrlsFromTextAsync(text, reqSession, true);
                                            } else {
                                                checkNetworkResource(url, cleanCT, reqSession);
                                            }
                                        } else if (this.responseType === 'json' && this.response) {
                                            checkNetworkResource(url, cleanCT, reqSession);
                                            try {
                                                const jsonText = JSON.stringify(this.response);
                                                if (jsonText && jsonText.length <= MAX_TEXT_INSPECT_BYTES) {
                                                    extractUrlsFromTextAsync(jsonText, reqSession, true);
                                                }
                                            } catch (err) { }
                                        } else if (this.responseType === 'arraybuffer' && this.response && this.response.byteLength <= MAX_BINARY_SNIFF_BYTES) {
                                            try {
                                                const text = UTF8_DECODER.decode(this.response);
                                                if (text) {
                                                    const hitSig = markManifestSignature(url, text);
                                                    if (hitSig) {
                                                        cacheInterceptedText(url, text);
                                                    }
                                                    checkNetworkResource(url, cleanCT, reqSession);
                                                    extractUrlsFromTextAsync(text, reqSession, true);
                                                } else {
                                                    checkNetworkResource(url, cleanCT, reqSession);
                                                }
                                            } catch (err) {
                                                checkNetworkResource(url, cleanCT, reqSession);
                                            }
                                        } else {
                                            checkNetworkResource(url, cleanCT, reqSession);
                                        }
                                    } else {
                                        if ((this.responseType === '' || this.responseType === 'text') && this.responseText && this.responseText.length <= MAX_TEXT_INSPECT_BYTES) {
                                            const headerText = this.responseText.substring(0, 1024);
                                            if (markManifestSignature(url, headerText)) {
                                                cacheInterceptedText(url, this.responseText);
                                                checkNetworkResource(url, cleanCT, reqSession);
                                                extractUrlsFromTextAsync(this.responseText, reqSession, true);
                                                return;
                                            }
                                        }
                                        checkNetworkResource(url, cleanCT, reqSession);
                                    }
                                } catch (e) { }
                            });
                            this.addEventListener('readystatechange', onReadyState);
                        }
                    } catch (e) { }
                    return originalXHRSend.apply(this, arguments);
                });
            }
        } catch (e) {
            console.warn("MediaHunter: XHR hook skipped", e);
        }

        // 旁路监听 HTMLMediaElement.prototype.play，实时捕获脱离 DOM 的 new Audio() / 离屏 <video>
        try {
            const mediaProto = targetWin.HTMLMediaElement && targetWin.HTMLMediaElement.prototype;
            if (mediaProto && typeof mediaProto.play === 'function') {
                const originalPlay = mediaProto.play;
                const captureMediaEl = (el, reqSession) => {
                    if (!el || INTERNAL_PROBE_ELS.has(el) || PAGE_SESSION_ID !== reqSession) return;
                    let liveSrc = el.currentSrc || el.src || (el.getAttribute && el.getAttribute('src')) || '';
                    if (!liveSrc || /^(?:blob|data):/i.test(liveSrc)) return;
                    try { liveSrc = new URL(liveSrc, document.baseURI).href; } catch (e) { return; }

                    const isVideoEl = el.tagName === 'VIDEO';
                    const isAudioEl = el.tagName === 'AUDIO';
                    if (!isVideoEl && !isAudioEl) return;

                    const submitFromEl = () => {
                        if (PAGE_SESSION_ID !== reqSession) return;
                        // 防止快速切歌时旧的 loadedmetadata 误配新歌曲的时长
                        const cur = el.currentSrc || el.src || '';
                        if (cur) {
                            try {
                                if (new URL(cur, document.baseURI).href !== liveSrc) return;
                            } catch (e) { }
                        }
                        const fmt = detectFormat(liveSrc);
                        let resGuessed = false;
                        let res = (isVideoEl && el.videoWidth) ? getResolution(el.videoWidth, el.videoHeight) : '';
                        if (!res && isVideoEl) {
                            res = guessResolutionFromUrl(liveSrc);
                            if (res) resGuessed = true;
                        }
                        const elIsLive = el.duration === Infinity;
                        handleMediaFound({
                            url: liveSrc,
                            type: isVideoEl ? 'video' : (fmt ? getMediaType(fmt, liveSrc) : 'audio'),
                            ext: (fmt && fmt.ext) || (isVideoEl ? 'mp4' : 'mp3'),
                            duration: (!elIsLive && isFinite(el.duration) && el.duration > 0) ? el.duration : 0,
                            width: isVideoEl ? (el.videoWidth || 0) : 0,
                            height: isVideoEl ? (el.videoHeight || 0) : 0,
                            resolution: res,
                            resGuessed: resGuessed,
                            isLive: elIsLive,
                            liveConfidence: elIsLive ? 'high' : 'none',
                            liveReason: elIsLive ? 'dom-infinity' : '',
                            referer: window.location.href,
                            origin: window.location.origin
                        });
                        DOM_CACHE.set(el, liveSrc);
                    };

                    if (el.readyState >= 1) {
                        submitFromEl();
                    } else {
                        el.addEventListener('loadedmetadata', submitFromEl, { once: true });
                        const dk = getMediaDedupKey(liveSrc);
                        if (!STATE.sniffedUrls.has(liveSrc) && !INFLIGHT_KEYS.has(dk)) {
                            checkNetworkResource(liveSrc, null, reqSession);
                        }
                    }
                };

                mediaProto.play = exportToPage(function () {
                    const reqSession = PAGE_SESSION_ID;
                    const el = this;
                    const ret = originalPlay.apply(this, arguments);
                    try {
                        setTimeout(() => {
                            try { captureMediaEl(el, reqSession); } catch (e) { }
                        }, 0);
                    } catch (e) { }
                    return ret;
                });
            }
        } catch (e) {
            console.warn("MediaHunter: HTMLMediaElement.play hook skipped", e);
        }

        const shouldIgnoreResourceUrl = (url) => !url || (REGEX_IGNORE_URLS.test(url) && !FORCE_M3U8_URLS.has(url) && !FORCE_MPD_URLS.has(url) && !FORCE_FLV_URLS.has(url));
        let bufferedSupported = false;

        if (window.PerformanceObserver) {
            try {
                const observer = new PerformanceObserver((list) => {
                    const currentSession = PAGE_SESSION_ID;
                    const entries = list.getEntries();
                    for (let i = 0; i < entries.length; i++) {
                        const entry = entries[i];
                        // 前置拦截静态资源，避免每个图片/JS/TS 分片都创建 async Promise
                        if (entry.entryType === 'resource' && !shouldIgnoreResourceUrl(entry.name)) {
                            checkNetworkResource(entry.name, null, currentSession);
                        }
                    }
                });
                try {
                    observer.observe({ type: 'resource', buffered: true });
                    bufferedSupported = true;
                } catch (e) {
                    observer.observe({ entryTypes: ['resource'] });
                }
            } catch (e) {
                console.warn("MediaHunter: PerformanceObserver init failed", e);
            }
        }

        // 仅在不支持 buffered: true 观测时回退手动遍历早期资源，避免启动期双倍检测
        if (!bufferedSupported && window.performance && window.performance.getEntriesByType) {
            const entries = window.performance.getEntriesByType('resource');
            for (let i = 0; i < entries.length; i++) {
                const name = entries[i].name;
                if (!shouldIgnoreResourceUrl(name)) {
                    checkNetworkResource(name, null, PAGE_SESSION_ID);
                }
            }
        }
    }

    setupNetworkSniffing();

    // 对无 ENDLIST 的可疑 HLS 清单执行一次绕缓存动态复查，区分滚动直播与漏标 ENDLIST 的静态点播
    function scheduleLiveRecheck(mediaItem, prevMeta, sessionId) {
        const dedupKey = getMediaDedupKey(mediaItem.url);
        if (LIVE_RECHECK_KEYS.has(dedupKey)) return;
        LIVE_RECHECK_KEYS.add(dedupKey);

        const tdMs = (prevMeta && prevMeta.targetDuration > 0) ? prevMeta.targetDuration * 1000 : 4000;
        const delayMs = Math.min(12000, Math.max(4000, tdMs));

        setTimeout(async () => {
            if (PAGE_SESSION_ID !== sessionId) return;
            const nextMeta = await enqueueManifest(sessionId, () => parseM3u8(mediaItem.url, new Set(), { width: mediaItem.width || 0, height: mediaItem.height || 0 }, { bypassCache: true }), true);
            if (PAGE_SESSION_ID !== sessionId || !nextMeta) return;

            const existing = STATE.mediaList.find(m => (m._dedupKey || getMediaDedupKey(m.url)) === dedupKey);
            const base = existing || mediaItem;

            const seqAdvanced = (prevMeta.liveSeq !== null && nextMeta.liveSeq !== null && nextMeta.liveSeq > prevMeta.liveSeq);
            const fragGrew = nextMeta.liveFragCount > (prevMeta.liveFragCount || 0);
            const durGrew = nextMeta.rawDuration > (prevMeta.rawDuration || 0) + 0.5;
            const firstSegChanged = Boolean(prevMeta.firstSegUri && nextMeta.firstSegUri && prevMeta.firstSegUri !== nextMeta.firstSegUri);

            if (nextMeta.liveReason === 'hls-vod') {
                PARSED_MANIFEST_KEYS.add(dedupKey);
                handleMediaFound({
                    ...base,
                    duration: nextMeta.duration || nextMeta.rawDuration || 0,
                    isLive: false,
                    liveConfidence: 'high',
                    liveReason: 'hls-vod',
                    liveSeq: nextMeta.liveSeq,
                    liveFragCount: nextMeta.liveFragCount
                });
                return;
            }

            if (nextMeta.liveReason === 'hls-event' || nextMeta.liveReason === 'hls-ll' || seqAdvanced || fragGrew || durGrew || firstSegChanged) {
                PARSED_MANIFEST_KEYS.add(dedupKey);
                handleMediaFound({
                    ...base,
                    duration: 0,
                    resolution: nextMeta.resolution || base.resolution || '',
                    resGuessed: nextMeta.resolution ? false : Boolean(base.resGuessed),
                    width: nextMeta.width || base.width || 0,
                    height: nextMeta.height || base.height || 0,
                    isLive: true,
                    liveConfidence: 'high',
                    liveReason: (nextMeta.liveReason === 'hls-event' || nextMeta.liveReason === 'hls-ll') ? nextMeta.liveReason : 'hls-rolling-confirmed',
                    liveSeq: nextMeta.liveSeq,
                    liveFragCount: nextMeta.liveFragCount,
                    livePlaylistType: nextMeta.livePlaylistType || base.livePlaylistType || '',
                    liveProtocol: 'hls'
                });
                return;
            }

            // 序列、分片数、时长与首片均无变化：视为漏标 ENDLIST 的静态点播，恢复真实累加时长
            const staticDur = nextMeta.rawDuration || prevMeta.rawDuration || 0;
            PARSED_MANIFEST_KEYS.add(dedupKey);
            handleMediaFound({
                ...base,
                duration: staticDur,
                isLive: false,
                liveConfidence: 'medium',
                liveReason: 'hls-static-confirmed',
                liveSeq: nextMeta.liveSeq,
                liveFragCount: nextMeta.liveFragCount
            });
        }, delayMs);
    }

    function scheduleDurationRetry(mediaItem, sessionId) {
        if (mediaItem.isLive) return;
        const dedupKey = getMediaDedupKey(mediaItem.url);
        if (RETRY_SCHEDULED_KEYS.has(dedupKey)) return;
        if (FAILED_PROBE_KEYS.has(dedupKey)) return;
        if ((mediaItem.ext === 'm3u8' || mediaItem.ext === 'mpd') && PARSED_MANIFEST_KEYS.has(dedupKey)) return;
        RETRY_SCHEDULED_KEYS.add(dedupKey);

        // 改为串行温和重试（最多 2 次），避免失败/超时 URL 并发引发重试风暴
        const retryDelays = [2500, 6000];
        const runRetry = (step) => {
            if (step >= retryDelays.length) return;
            setTimeout(async () => {
                if (PAGE_SESSION_ID !== sessionId) return;
                if (FAILED_PROBE_KEYS.has(dedupKey)) return;

                const existing = STATE.mediaList.find(m => (m._dedupKey || getMediaDedupKey(m.url)) === dedupKey);
                if (existing && (existing.duration > 0 || existing.isLive)) return;
                if ((mediaItem.ext === 'm3u8' || mediaItem.ext === 'mpd') && PARSED_MANIFEST_KEYS.has(dedupKey)) return;

                let newDuration = 0;
                let newRes = existing ? existing.resolution : mediaItem.resolution;
                let resGuessed = existing ? existing.resGuessed : mediaItem.resGuessed;
                let manifestLiveMeta = null;

                if (mediaItem.ext === 'm3u8') {
                    const metadata = await enqueueManifest(sessionId, () => parseM3u8(mediaItem.url, new Set(), { width: 0, height: 0 }, { bypassCache: true }), true);
                    if (metadata) {
                        manifestLiveMeta = metadata;
                        if (metadata.isLive || metadata.duration > 0 || metadata.resolution) PARSED_MANIFEST_KEYS.add(dedupKey);
                        if (!metadata.isLive && metadata.duration > 0) newDuration = metadata.duration;
                        if (metadata.resolution && (!newRes || resGuessed)) {
                            newRes = metadata.resolution;
                            resGuessed = false;
                        }
                    }
                } else if (mediaItem.ext === 'mpd') {
                    const metadata = await enqueueManifest(sessionId, () => parseMpd(mediaItem.url, new Set(), { width: 0, height: 0 }, { bypassCache: true }), true);
                    if (metadata) {
                        manifestLiveMeta = metadata;
                        if (metadata.isLive || metadata.duration > 0 || metadata.resolution) PARSED_MANIFEST_KEYS.add(dedupKey);
                        if (!metadata.isLive && metadata.duration > 0) newDuration = metadata.duration;
                        if (metadata.resolution && (!newRes || resGuessed)) {
                            newRes = metadata.resolution;
                            resGuessed = false;
                        }
                    }
                } else {
                    const highPriority = !REGEX_LIKELY_PREVIEW.test(mediaItem.url);
                    const meta = await enqueueProbe(sessionId, () => probeMediaMetadata(mediaItem.url, mediaItem.type, sessionId), highPriority);
                    if (meta) {
                        if (meta.duration > 0) newDuration = meta.duration;
                        if (meta.width && meta.height && (!newRes || resGuessed)) {
                            newRes = getResolution(meta.width, meta.height);
                            resGuessed = false;
                        }
                    }
                }

                if (PAGE_SESSION_ID !== sessionId) return;
                if (manifestLiveMeta && manifestLiveMeta.isLive) {
                    handleMediaFound({
                        ...(existing || mediaItem),
                        duration: 0,
                        resolution: newRes,
                        resGuessed: resGuessed,
                        isLive: true,
                        liveConfidence: manifestLiveMeta.liveConfidence,
                        liveReason: manifestLiveMeta.liveReason,
                        liveSeq: manifestLiveMeta.liveSeq,
                        liveFragCount: manifestLiveMeta.liveFragCount,
                        livePlaylistType: manifestLiveMeta.livePlaylistType,
                        liveProtocol: mediaItem.ext === 'mpd' ? 'dash' : 'hls'
                    });
                } else if (newDuration > 0) {
                    const updatedMedia = existing
                        ? { ...existing, duration: newDuration, resolution: newRes, resGuessed: resGuessed }
                        : { ...mediaItem, duration: newDuration, resolution: newRes, resGuessed: resGuessed };
                    handleMediaFound(updatedMedia);
                } else if (!FAILED_PROBE_KEYS.has(dedupKey)) {
                    runRetry(step + 1);
                }
            }, retryDelays[step]);
        };

        runRetry(0);
    }

    async function checkNetworkResource(url, contentType, sourceSessionId = PAGE_SESSION_ID, contentLen = 0, flvMeta = null) {
        if (!url) return;
        if (sourceSessionId !== PAGE_SESSION_ID) return;

        if (REGEX_IGNORE_URLS.test(url) && !FORCE_M3U8_URLS.has(url) && !FORCE_MPD_URLS.has(url) && !FORCE_FLV_URLS.has(url)) return;

        let parsedUrl = null;
        try { parsedUrl = new URL(url, document.baseURI); } catch (e) { }

        const dedupKey = getMediaDedupKey(url, parsedUrl);
        if (INFLIGHT_KEYS.has(dedupKey)) return;

        const isKnown = STATE.sniffedUrls.has(url);
        const format = detectFormat(url, contentType, parsedUrl);
        if (!format) return;

        const normalizedExt = format.ext ||
            (format.type && MIME_EXT_MAP.get(format.type.toLowerCase())) ||
            (format.type ? format.type.split('/')[1] : 'unknown');

        const mediaItem = {
            url: url, type: getMediaType(format, url, parsedUrl), ext: normalizedExt,
            duration: 0, width: 0, height: 0, resolution: '', resGuessed: false,
            bitrateKbps: 0, qualityRank: 0,
            isLive: false, liveConfidence: 'none', liveReason: '', liveSeq: null, liveFragCount: 0, livePlaylistType: '', liveProtocol: '',
            referer: window.location.href,
            origin: window.location.origin,
            _dedupKey: dedupKey
        };

        // 若 fetch 偷窥阶段已拿到 FLV onMetaData 真实宽高/码率，直接填充（零额外请求）
        if (flvMeta) {
            if (flvMeta.width && flvMeta.height) {
                mediaItem.width = flvMeta.width;
                mediaItem.height = flvMeta.height;
                mediaItem.resolution = getResolution(flvMeta.width, flvMeta.height);
                mediaItem.resGuessed = false;
            }
            if (flvMeta.bitrateKbps > 0) {
                mediaItem.bitrateKbps = flvMeta.bitrateKbps;
                mediaItem.qualityRank = Math.max(mediaItem.qualityRank, flvMeta.bitrateKbps);
            }
        }

        if (isKnown && mediaItem.ext !== 'm3u8' && mediaItem.ext !== 'mpd' && !flvMeta) return;
        if ((mediaItem.ext === 'm3u8' || mediaItem.ext === 'mpd') && PARSED_MANIFEST_KEYS.has(dedupKey)) return;

        // 多 CDN 同轨去重：若列表中同 dedupKey 条目已拿到有效时长与分辨率，跳过冗余探测
        if (!isKnown && !flvMeta && mediaItem.ext !== 'm3u8' && mediaItem.ext !== 'mpd') {
            const existingComplete = STATE.mediaList.find(m =>
                !m.isPageUrl &&
                (m._dedupKey || getMediaDedupKey(m.url)) === dedupKey &&
                (m.isLive || m.duration > 0) &&
                (m.type === 'audio' || (m.resolution && !m.resGuessed))
            );
            if (existingComplete) return;
        }

        const reqSessionId = sourceSessionId;
        INFLIGHT_KEYS.add(dedupKey);
        let recheckMeta = null;

        try {
            if (mediaItem.ext === 'm3u8') {
                mediaItem.liveProtocol = 'hls';
                const metadata = await enqueueManifest(reqSessionId, () => parseM3u8(url), true);
                if (PAGE_SESSION_ID !== reqSessionId) return;
                if (metadata) {
                    mediaItem.duration = metadata.duration;
                    mediaItem.width = metadata.width;
                    mediaItem.height = metadata.height;
                    mediaItem.resolution = metadata.resolution;
                    mediaItem.resGuessed = false;
                    mediaItem.isLive = Boolean(metadata.isLive);
                    mediaItem.liveConfidence = metadata.liveConfidence || 'none';
                    mediaItem.liveReason = metadata.liveReason || '';
                    mediaItem.liveSeq = metadata.liveSeq;
                    mediaItem.liveFragCount = metadata.liveFragCount || 0;
                    mediaItem.livePlaylistType = metadata.livePlaylistType || '';

                    if (metadata.liveReason === 'hls-rolling-candidate' || metadata.liveReason === 'hls-no-endlist-check') {
                        recheckMeta = metadata;
                    } else if (metadata.isLive || metadata.duration > 0 || metadata.resolution) {
                        PARSED_MANIFEST_KEYS.add(dedupKey);
                    }
                }
            } else if (mediaItem.ext === 'mpd') {
                mediaItem.liveProtocol = 'dash';
                const metadata = await enqueueManifest(reqSessionId, () => parseMpd(url), true);
                if (PAGE_SESSION_ID !== reqSessionId) return;
                if (metadata) {
                    mediaItem.duration = metadata.duration;
                    mediaItem.width = metadata.width;
                    mediaItem.height = metadata.height;
                    mediaItem.resolution = metadata.resolution;
                    mediaItem.resGuessed = false;
                    mediaItem.isLive = Boolean(metadata.isLive);
                    mediaItem.liveConfidence = metadata.liveConfidence || 'none';
                    mediaItem.liveReason = metadata.liveReason || '';
                    if (metadata.isLive || metadata.duration > 0 || metadata.resolution) {
                        PARSED_MANIFEST_KEYS.add(dedupKey);
                    }
                }
            } else if (!isKnown) {
                const isChunkedFlv = mediaItem.ext === 'flv' && (!contentLen || contentLen <= 0);
                if (isChunkedFlv) {
                    // 浏览器原生 <video> 无法播放 FLV，跳过 probeMediaMetadata 防止必败报错与抢占单连接 Token
                    const strongHint = REGEX_LIVE_URL_HINT.test(url) || ACTIVE_VIDEO_INFO.isLive || isLikelyLivePage(window.location.href);
                    mediaItem.isLive = true;
                    mediaItem.liveConfidence = strongHint ? 'high' : 'medium';
                    mediaItem.liveReason = 'http-flv';
                    mediaItem.liveProtocol = 'flv';
                } else {
                    const highPriority = !REGEX_LIKELY_PREVIEW.test(url);
                    const meta = await enqueueProbe(reqSessionId, () => probeMediaMetadata(url, mediaItem.type, reqSessionId), highPriority);

                    if (PAGE_SESSION_ID !== reqSessionId) return;
                    if (meta) {
                        mediaItem.duration = meta.duration;
                        mediaItem.width = meta.width;
                        mediaItem.height = meta.height;
                        mediaItem.resolution = getResolution(meta.width, meta.height);
                        mediaItem.resGuessed = false;
                    }
                }
            }

            if (!mediaItem.resolution) {
                mediaItem.resolution = guessResolutionFromUrl(url);
                if (mediaItem.resolution) mediaItem.resGuessed = true;
            }

            if (mediaItem.isLive) {
                const liveQ = guessLiveQualityFromUrl(url);
                if (liveQ.bitrateKbps > mediaItem.bitrateKbps) mediaItem.bitrateKbps = liveQ.bitrateKbps;
                if (liveQ.rank > mediaItem.qualityRank) mediaItem.qualityRank = liveQ.rank;
                if (!mediaItem.resolution && liveQ.label) {
                    mediaItem.resolution = liveQ.label;
                    mediaItem.resGuessed = true;
                }
            }

            if (PAGE_SESSION_ID === reqSessionId) {
                handleMediaFound(mediaItem);

                if (recheckMeta) {
                    scheduleLiveRecheck(mediaItem, recheckMeta, reqSessionId);
                } else if (!mediaItem.isLive && !mediaItem.duration && !mediaItem.isPageUrl && !FAILED_PROBE_KEYS.has(dedupKey)) {
                    scheduleDurationRetry(mediaItem, reqSessionId);
                }
            }
        } finally {
            INFLIGHT_KEYS.delete(dedupKey);
        }
    }

    function initUI() {
        if (!IS_TOP) return;

        const host = document.createElement('div');
        host.id = 'mh-shadow-host';
        host.style.cssText = 'all: initial; position: fixed; bottom: 20px; right: 20px; z-index: 2147483647; width: 0; height: 0; overflow: visible; pointer-events: none;';
        document.body.appendChild(host);

        shadowRoot = host.attachShadow({ mode: 'open' });

        const style = document.createElement('style');
        style.textContent = STYLES;
        shadowRoot.appendChild(style);

        const root = document.createElement('div');
        root.id = 'mh-root';
        root.style.pointerEvents = 'auto';
        root.style.display = 'none';

        const btn = document.createElement('div');
        btn.id = 'mh-float-btn';
        btn.innerHTML = safeHTML(`<div class="mh-logo-icon">${ICONS.logo}</div><span>媒体猎手</span>`);
        btn.onclick = togglePopup;
        root.appendChild(btn);

        const popup = document.createElement('div');
        popup.id = 'mh-popup';
        popup.innerHTML = safeHTML(`
            <div id="mh-header"><h3>MediaHunter 媒体猎手</h3><div id="mh-close-btn">${ICONS.close}</div></div>
            <div id="mh-content"></div>
        `);
        root.appendChild(popup);
        popup.querySelector('#mh-close-btn').onclick = togglePopup;

        shadowRoot.appendChild(root);

        window.addEventListener('message', (event) => {
            const data = event && event.data;
            if (!data || typeof data !== 'object') return;
            if (data.type === 'MH_ADD_MEDIA') {
                const m = data.media;
                if (!m || typeof m !== 'object' || typeof m.url !== 'string' || !/^https?:\/\//i.test(m.url)) return;
                const liveConf = (typeof m.liveConfidence === 'string' && Object.prototype.hasOwnProperty.call(LIVE_CONF_RANK, m.liveConfidence)) ? m.liveConfidence : 'none';
                // 校验并清洗跨 iframe 上报数据，禁止伪造 isPageUrl 与非 http 协议
                addMedia({
                    url: m.url,
                    type: m.type === 'audio' ? 'audio' : 'video',
                    ext: (typeof m.ext === 'string' && /^[a-z0-9]{1,12}$/i.test(m.ext)) ? m.ext.toLowerCase() : 'mp4',
                    duration: (typeof m.duration === 'number' && isFinite(m.duration) && m.duration > 0) ? m.duration : 0,
                    width: (typeof m.width === 'number' && isFinite(m.width) && m.width > 0) ? m.width : 0,
                    height: (typeof m.height === 'number' && isFinite(m.height) && m.height > 0) ? m.height : 0,
                    resolution: (typeof m.resolution === 'string') ? m.resolution.slice(0, 32) : '',
                    resGuessed: Boolean(m.resGuessed),
                    isLive: Boolean(m.isLive),
                    liveConfidence: liveConf,
                    liveReason: (typeof m.liveReason === 'string') ? m.liveReason.slice(0, 32) : '',
                    liveProtocol: (typeof m.liveProtocol === 'string') ? m.liveProtocol.slice(0, 12) : '',
                    referer: (typeof m.referer === 'string' && /^https?:\/\//i.test(m.referer)) ? m.referer : window.location.href,
                    origin: (typeof m.origin === 'string' && /^https?:\/\//i.test(m.origin)) ? m.origin : window.location.origin
                });
            } else if (data.type === 'MH_SYNC_DOM_RES') {
                if (typeof data.resolution !== 'string' || !data.resolution) return;
                const isLive = Boolean(data.isLive);
                const d = (typeof data.duration === 'number' && isFinite(data.duration) && data.duration > 0) ? data.duration : 0;
                if (!isLive && !d) return;
                const w = (typeof data.width === 'number' && isFinite(data.width) && data.width > 0) ? data.width : 0;
                const h = (typeof data.height === 'number' && isFinite(data.height) && data.height > 0) ? data.height : 0;
                syncDomRes(data.resolution.slice(0, 32), w, h, isLive ? Infinity : d, isLive);
            }
        });
    }

    let buttonVisibilityTimer = null;

    function getMediaPixelSize(m) {
        let w = (m && m.width) || 0;
        let h = (m && m.height) || 0;
        const resStr = (m && typeof m.resolution === 'string') ? m.resolution : '';
        if (h === 0 && resStr) {
            const matchP = resStr.match(/(\d{3,4})P/i);
            if (matchP) {
                h = parseInt(matchP[1], 10);
            } else {
                const matchX = resStr.match(/(\d+)x(\d+)/i);
                if (matchX) {
                    w = parseInt(matchX[1], 10);
                    h = parseInt(matchX[2], 10);
                }
            }
        }
        const resUpper = resStr.toUpperCase();
        if (resUpper === '8K') h = Math.max(h, 4320);
        if (resUpper === '4K') h = Math.max(h, 2160);
        if (resUpper === '2K') h = Math.max(h, 1440);
        const area = (w > 0 && h > 0) ? (w * h) : (h > 0 ? h * Math.round(h * 16 / 9) : 0);
        return { w, h, area };
    }

    function getRenderableMedia() {
        let displayList = STATE.mediaList;
        const sniffedList = displayList.filter(m => !m.isPageUrl);

        if (sniffedList.length > 1) {
            displayList = displayList.filter(m => {
                if (m.isPageUrl || m.isLive) return true;
                if (m.type === 'audio') return true;

                // 如果是主流媒体（m3u8, mpd, flv），即使没有解析出分辨率，也绝不能在 UI 渲染时过滤掉！
                const isMainStream = ['m3u8', 'mpd', 'flv'].includes(m.ext);
                if (!m.resolution && !isMainStream) return false;

                const { w, h } = getMediaPixelSize(m);

                // 按高度过滤缩略图（兼容 202x360 等竖屏 360P 正常视频，仍过滤 320x180/480x270 等预览）
                if (h > 0 && h < 360) return false;
                if (h === 0 && w > 0 && w < 360) return false;

                return true;
            });
        }
        return displayList;
    }

    function updateButtonVisibility() {
        if (!IS_TOP) return;
        const root = shadowRoot ? shadowRoot.getElementById('mh-root') : null;
        if (!root) return;

        if (buttonVisibilityTimer) clearTimeout(buttonVisibilityTimer);

        buttonVisibilityTimer = setTimeout(() => {
            const renderable = getRenderableMedia();
            const shouldShow = renderable.length > 0 || isKnownYtDlpSite();

            if (shouldShow) {
                root.style.display = 'block';
                STATE.hasButtonShown = true;
            } else if (!STATE.isPopupOpen) {
                root.style.display = 'none';
                STATE.hasButtonShown = false;
            }
        }, 200);
    }

    function togglePopup() {
        const btn = shadowRoot.getElementById('mh-float-btn');
        const popup = shadowRoot.getElementById('mh-popup');
        STATE.isPopupOpen = !STATE.isPopupOpen;
        btn.style.display = STATE.isPopupOpen ? 'none' : 'flex';
        popup.style.display = STATE.isPopupOpen ? 'flex' : 'none';
        if (STATE.isPopupOpen) {
            scanDOM();
            scheduleRender();
        } else {
            updateButtonVisibility();
        }
    }

    function scheduleRender() {
        if (!STATE.isPopupOpen || isRenderPending) return;
        isRenderPending = true;
        window.requestAnimationFrame(() => {
            renderCards();
            isRenderPending = false;
        });
    }

    // 基于主播放器时长匹配拆分主结果与其他干扰项（仅渲染层折叠，不删除底层数据）
    function partitionDisplayMedia(displayList) {
        if (displayList.length <= 1) {
            return { primaryList: displayList, otherList: [] };
        }

        // 主播放器为直播时，优先展示 LIVE、PAGE 及未测时长的流媒体主候选
        if (ACTIVE_VIDEO_INFO.isLive) {
            const hasLiveCandidate = displayList.some(m => !m.isPageUrl && m.isLive);
            if (!hasLiveCandidate) {
                return { primaryList: displayList, otherList: [] };
            }
            const primaryList = [];
            const otherList = [];
            displayList.forEach(m => {
                const isUnparsedMainStream = ['m3u8', 'mpd', 'flv'].includes(m.ext) && (!m.duration || m.duration <= 0);
                if (m.isPageUrl || m.isLive || isUnparsedMainStream) {
                    primaryList.push(m);
                } else {
                    otherList.push(m);
                }
            });
            return { primaryList, otherList };
        }

        const activeDuration = ACTIVE_VIDEO_INFO.duration || 0;
        if (!activeDuration || activeDuration <= 0) {
            return { primaryList: displayList, otherList: [] };
        }

        const isMatched = (m) => !m.isLive && m.duration > 0 && Math.abs(m.duration - activeDuration) <= 1.5;
        const hasMatched = displayList.some(m => !m.isPageUrl && isMatched(m));
        if (!hasMatched) {
            return { primaryList: displayList, otherList: [] };
        }

        const primaryList = [];
        const otherList = [];
        displayList.forEach(m => {
            const isUnparsedMainStream = (m.ext === 'm3u8' || m.ext === 'mpd') && (!m.duration || m.duration <= 0);
            if (m.isPageUrl || m.isLive || isMatched(m) || isUnparsedMainStream) {
                primaryList.push(m);
            } else {
                otherList.push(m);
            }
        });
        return { primaryList, otherList };
    }

    function sortMediaList(list) {
        const pageList = [];
        const m3u8List = [];
        const normalList = [];

        list.forEach(media => {
            if (media.isPageUrl) {
                pageList.push(media);
            } else if (media.ext === 'm3u8' || media.ext === 'mpd') {
                m3u8List.push(media);
            } else {
                normalList.push(media);
            }
        });

        // 组内按「直播优先 → 视频优先 → 真实分辨率优先 → 像素面积降序 → 码率/档位降序」稳定排序
        const compareQuality = (a, b) => {
            const liveDiff = (b.isLive ? 1 : 0) - (a.isLive ? 1 : 0);
            if (liveDiff !== 0) return liveDiff;
            const typeRank = (m) => (m.type === 'audio' ? 1 : 0);
            const tDiff = typeRank(a) - typeRank(b);
            if (tDiff !== 0) return tDiff;
            const aRealRes = Boolean(a.resolution && !a.resGuessed);
            const bRealRes = Boolean(b.resolution && !b.resGuessed);
            if (aRealRes !== bRealRes) return bRealRes ? 1 : -1;
            const pa = getMediaPixelSize(a);
            const pb = getMediaPixelSize(b);
            if (pb.area !== pa.area) return pb.area - pa.area;
            if (pb.h !== pa.h) return pb.h - pa.h;
            const brDiff = (b.bitrateKbps || 0) - (a.bitrateKbps || 0);
            if (brDiff !== 0) return brDiff;
            const rkDiff = (b.qualityRank || 0) - (a.qualityRank || 0);
            if (rkDiff !== 0) return rkDiff;
            return (a.resGuessed ? 1 : 0) - (b.resGuessed ? 1 : 0);
        };

        m3u8List.sort(compareQuality);
        normalList.sort(compareQuality);

        return [...pageList, ...m3u8List, ...normalList];
    }

    const MULTI_PART_TLDS = new Set([
        'co.uk', 'org.uk', 'ac.uk', 'gov.uk',
        'com.cn', 'net.cn', 'org.cn', 'gov.cn', 'edu.cn',
        'com.hk', 'com.tw', 'org.tw', 'net.tw',
        'co.jp', 'ne.jp', 'or.jp', 'ac.jp', 'go.jp',
        'com.au', 'net.au', 'org.au',
        'co.kr', 'or.kr', 'com.sg', 'com.br', 'co.in', 'co.nz', 'com.mx', 'com.tr'
    ]);

    // 提取主注册域（eTLD+1），用于准确区分 same-site 与 cross-site
    function getRegistrableSite(hostname) {
        if (!hostname) return '';
        const h = hostname.toLowerCase().replace(/\.$/, '');
        if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(h) || h.includes(':')) return h;
        const parts = h.split('.').filter(Boolean);
        if (parts.length <= 2) return h;
        const lastTwo = `${parts[parts.length - 2]}.${parts[parts.length - 1]}`;
        if (MULTI_PART_TLDS.has(lastTwo) && parts.length >= 3) {
            return parts.slice(-3).join('.');
        }
        return lastTwo;
    }

    function getSecFetchSite(targetUrl, refererUrl) {
        try {
            const t = new URL(targetUrl);
            const r = new URL(refererUrl);
            if (t.origin === r.origin) return 'same-origin';
            if (t.protocol === r.protocol && getRegistrableSite(t.hostname) === getRegistrableSite(r.hostname)) {
                return 'same-site';
            }
            return 'cross-site';
        } catch (e) {
            return 'cross-site';
        }
    }

    function buildTimestampSuffix() {
        const d = new Date();
        const pad = (n) => String(n).padStart(2, '0');
        return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
    }

    // 统一构建 yt-dlp 命令行参数，按真实站点关系动态注入 Sec-Fetch-* 与 Origin 头
    function buildYtDlpArgs(media, downloadExt) {
        const targetUrl = String(media.url || '');
        const safeTitle = String(media.title || "未命名媒体")
            .replace(/[\x00-\x1f"'|&<>*:?/\\]/g, ' ')
            .replace(/%/g, '％')
            .replace(/\s+/g, ' ')
            .trim() || "未命名媒体";
        // 按 HTTP 规范剥离 Referer 中的 #hash 片段（如 #show-related）
        const refererUrl = String(media.referer || window.location.href).split('#')[0];
        const refererOrigin = String(media.origin || window.location.origin).replace(/[\x00-\x1f"]/g, '');

        const asciiTargetUrl = targetUrl.replace(/"/g, '%22').replace(/[^\x00-\x7F]/g, c => encodeURIComponent(c));
        const asciiRefererUrl = refererUrl.replace(/"/g, '%22').replace(/[^\x00-\x7F]/g, c => encodeURIComponent(c));

        const headerParts = [];
        if (media.isPageUrl) {
            // 原生 PAGE 通道由 yt-dlp 内置 Extractor 自行处理多跳请求，不强行覆写 Sec-Fetch-*
            headerParts.push(`--add-header "Origin: ${refererOrigin}"`);
        } else {
            const isManifest = media.ext === 'm3u8' || media.ext === 'mpd';
            const secFetchSite = getSecFetchSite(asciiTargetUrl, asciiRefererUrl);
            const secFetchDest = isManifest ? 'empty' : (media.type === 'audio' ? 'audio' : 'video');
            const secFetchMode = isManifest ? 'cors' : 'no-cors';

            if (secFetchSite === 'cross-site' || isManifest) {
                headerParts.push(`--add-header "Origin: ${refererOrigin}"`);
            }
            headerParts.push(`--add-header "Sec-Fetch-Dest: ${secFetchDest}"`);
            headerParts.push(`--add-header "Sec-Fetch-Mode: ${secFetchMode}"`);
            headerParts.push(`--add-header "Sec-Fetch-Site: ${secFetchSite}"`);
        }

        const isLive = Boolean(media.isLive);
        // 直播流保持流原生容器（%(ext)s），仅使用「标题_时间戳」避免直链 id/query 导致文件名过长
        // 非 .PAGE 的直链（如 B站 m4s 等携带超长 query 的 URL）同样使用时间戳，防止 %(id)s 触发 Windows Errno 22
        const effectiveExt = isLive ? '%(ext)s' : downloadExt;
        const useStampName = isLive || (!media.isPageUrl && (media.ext === 'm4s' || targetUrl.includes('?')));
        const outputName = useStampName
            ? `${safeTitle}_${buildTimestampSuffix()}.${effectiveExt}`
            : `${safeTitle}_%(id)s.${effectiveExt}`;

        const cmdArgs = `"${asciiTargetUrl}" --referer "${asciiRefererUrl}" ${headerParts.join(' ')} --trim-filenames 200 -o "${outputName}"`;

        // Alt+复制供终端直接使用，直播额外附上流式容错参数（实测 yt-dlp 不支持 --no-limit-rate，用 100M 放宽限速）
        const liveCopyFlags = [];
        if (isLive) {
            liveCopyFlags.push('--limit-rate 100M', '--no-embed-metadata');
            if (media.ext === 'm3u8' || media.isPageUrl) {
                liveCopyFlags.push('--hls-use-mpegts');
            }
        }
        const copyArgs = liveCopyFlags.length > 0 ? `${liveCopyFlags.join(' ')} ${cmdArgs}` : cmdArgs;
        const mode = isLive ? 'live' : (media.isPageUrl ? 'auto' : 'vod');
        const dedupKey = media._dedupKey || getMediaDedupKey(media.url);

        return { safeTitle, cmdArgs, copyArgs, mode, dedupKey };
    }

    // 为分离式视频轨（B站 m4s、字节系 /media-video-*、Reddit DASH、YouTube videoplayback、通用 DASH 分离流）自动寻找最佳配对音轨
    function findMatchingAudioTrack(videoMedia) {
        if (!videoMedia || videoMedia.isLive || videoMedia.isPageUrl || videoMedia.type !== 'video') return null;
        const vUrl = String(videoMedia.url || '');
        const isBiliAudioUrl = (u) => REGEX_BILIBILI_AUDIO.test(String(u || ''));
        const isByteAudioUrl = (u) => /\/media-audio-[a-z0-9_-]+\/?(?:[?#]|$)/i.test(String(u || ''));
        const isRedditDashVideo = /\/DASH_\d+(?:_\d+)?\.mp4(?:[?#]|$)/i.test(vUrl);
        const isYtDashVideo = /googlevideo\.com\/videoplayback/i.test(vUrl) && /mime=video/i.test(vUrl);
        const isGenericSplitVideo = /\/(?:video|vid)[-_](?:only|\d{3,4}p?)(?:\.[a-z0-9]+)?(?:[?#]|$)/i.test(vUrl) || /[?&]mime=video/i.test(vUrl);

        const isBiliDashVideo = /bilivideo\./i.test(vUrl) && /\.m4s(?:[?#]|$)/i.test(vUrl) && !isBiliAudioUrl(vUrl);
        const isByteDashVideo = /\/media-video-[a-z0-9_-]+\/?(?:[?#]|$)/i.test(vUrl);
        const isGenericM4sVideo = videoMedia.ext === 'm4s';

        if (!isBiliDashVideo && !isByteDashVideo && !isRedditDashVideo && !isYtDashVideo && !isGenericSplitVideo && !isGenericM4sVideo) return null;

        // 放宽候选过滤：除 type === 'audio' 外，命中明确音轨路径/MIME 的特征也纳入候选
        const audioCandidates = STATE.mediaList.filter(item =>
            item && !item.isLive && !item.isPageUrl && item.url && item.url !== vUrl &&
            (item.type === 'audio' || isBiliAudioUrl(item.url) || isByteAudioUrl(item.url) || /\/DASH_AUDIO/i.test(item.url) || /mime=audio/i.test(item.url))
        );
        if (audioCandidates.length === 0) return null;

        const vDur = Number(videoMedia.duration) || 0;
        const durMatches = (aItem) => {
            const aDur = Number(aItem.duration) || 0;
            if (vDur <= 0 || aDur <= 0) return true;
            return Math.abs(vDur - aDur) <= 2.5;
        };
        const sortByBitrate = (list) => list.sort((a, b) => (b.bitrateKbps || 0) - (a.bitrateKbps || 0));

        // 1. B 站 DASH：优先按视频 ID 精确配对 -*-302xx.m4s（30251 > 30250 > 30280 > 30232 > 30216）
        if (isBiliDashVideo) {
            const getBiliAudioRank = (u) => {
                const m = String(u).match(/-\d+-(302\d{2})\.m4s/i);
                const code = m ? parseInt(m[1], 10) : 0;
                if (code === 30251) return 30299; // Hi-Res FLAC
                if (code === 30250) return 30295; // 杜比全景声
                return code;
            };
            const sortBiliAudios = (list) => list.sort((a, b) => {
                const diff = getBiliAudioRank(b.url) - getBiliAudioRank(a.url);
                if (diff !== 0) return diff;
                return (b.bitrateKbps || 0) - (a.bitrateKbps || 0);
            });

            const idMatch = vUrl.match(/\/(\d+)-\d+-\d+\.m4s/i);
            const targetId = idMatch ? idMatch[1] : '';
            const allBiliAudios = audioCandidates.filter(a => isBiliAudioUrl(a.url));
            if (allBiliAudios.length > 0) {
                const exact = targetId ? allBiliAudios.filter(a => a.url.includes(`/${targetId}-`) || a.url.includes(`/${targetId}/`)) : [];
                if (exact.length > 0) return sortBiliAudios(exact)[0];
                const byDur = allBiliAudios.filter(durMatches);
                if (byDur.length > 0) return sortBiliAudios(byDur)[0];
            }
            const biliAny = audioCandidates.filter(a => /bilivideo\./i.test(a.url) && durMatches(a));
            if (biliAny.length > 0) return sortByBitrate(biliAny)[0];
        }

        // 2. 抖音/字节系 DASH：匹配 /media-audio-* 且时长相近
        if (isByteDashVideo) {
            const byteAudios = audioCandidates.filter(a => isByteAudioUrl(a.url) && durMatches(a));
            if (byteAudios.length > 0) return sortByBitrate(byteAudios)[0];
        }

        // 3. Reddit DASH：DASH_720.mp4 配对同前缀 DASH_AUDIO_*.mp4 / DASH_audio.mp4
        if (isRedditDashVideo) {
            const basePrefix = vUrl.replace(/\/DASH_\d+(?:_\d+)?\.mp4.*$/i, '/');
            const redditAudios = audioCandidates.filter(a => /\/DASH_audio/i.test(a.url) && a.url.startsWith(basePrefix));
            if (redditAudios.length > 0) {
                return redditAudios.sort((a, b) => {
                    const ba = parseInt((a.url.match(/DASH_AUDIO_(\d+)/i) || [])[1] || '0', 10);
                    const bb = parseInt((b.url.match(/DASH_AUDIO_(\d+)/i) || [])[1] || '0', 10);
                    return bb - ba;
                })[0];
            }
        }

        // 4. YouTube / Googlevideo DASH：按同 id= 参数或时长相近配对 mime=audio
        if (isYtDashVideo) {
            const vidId = (vUrl.match(/[?&]id=([^&]+)/i) || [])[1] || '';
            const ytAudios = audioCandidates.filter(a =>
                /googlevideo\.com\/videoplayback/i.test(a.url) &&
                /mime=audio/i.test(a.url) &&
                (!vidId || a.url.includes(`id=${vidId}`)) &&
                durMatches(a)
            );
            if (ytAudios.length > 0) return sortByBitrate(ytAudios)[0];
        }

        // 5. 通用分离视频轨兜底（m4s 或显式 video-only / mime=video）：匹配同页时长相近的 m4s/m4a/aac/opus/webm 音轨
        if (isGenericM4sVideo || isGenericSplitVideo) {
            const validAudioExts = ['m4s', 'm4a', 'aac', 'opus', 'ogg', 'webm', 'mp4'];
            const genericAudios = audioCandidates.filter(a =>
                (validAudioExts.includes(a.ext) || /mime=audio/i.test(a.url)) && durMatches(a)
            );
            if (genericAudios.length > 0) return sortByBitrate(genericAudios)[0];
        }

        return null;
    }

    function renderCards() {
        const container = shadowRoot ? shadowRoot.getElementById('mh-content') : null;
        if (!container) return;

        const displayList = getRenderableMedia();
        const { primaryList, otherList } = partitionDisplayMedia(displayList);
        const visibleList = (otherList.length > 0 && STATE.showOtherMedia)
            ? [...sortMediaList(primaryList), ...sortMediaList(otherList)]
            : sortMediaList(primaryList);

        const fragment = document.createDocumentFragment();

        visibleList.forEach(media => {
            const card = document.createElement('div');
            card.className = media.isPageUrl ? 'mh-card mh-card-page' : 'mh-card';
            const icon = media.type === 'video' ? ICONS.video : ICONS.audio;

            let durationHtml;
            if (media.isLive) {
                durationHtml = `<span class="mh-tag-dur mh-tag-live">LIVE</span>`;
            } else {
                const durationStr = !media.isPageUrl ? formatDuration(media.duration) : '--:--';
                durationHtml = `<span class="mh-tag-dur">${durationStr}</span>`;
            }

            // 清晰度标识严格优先显示真实分辨率（如 1920x1080），无分辨率时再回退档位标识（蓝光/超清/高清/标清/流畅/原画）
            const displayRes = (media.width > 0 && media.height > 0)
                ? getResolution(media.width, media.height)
                : (media.resolution || '--');
            let resHtml = `<span class="mh-tag-txt">${escapeHtml(displayRes)}</span>`;
            const safeExtStr = (typeof media.ext === 'string' && media.ext ? media.ext : 'unknown').toUpperCase();
            let extHtml = `<span class="mh-tag-txt">.${escapeHtml(safeExtStr)}</span>`;
            const safeId = escapeHtml(media.id);

            let currentCopyText = "复制";
            if (media._copyUntil && Date.now() < media._copyUntil) {
                currentCopyText = media._copyText || "成功";
            }

            const matchedAudio = findMatchingAudioTrack(media);
            const defaultDlText = media.isLive ? "录制" : (matchedAudio ? "音视频" : "下载");
            const dlBtnTitle = matchedAudio
                ? "已自动配对最佳音轨，点击一键下载并在后台无损合并为 MP4"
                : (media.isLive ? "点击开始录制直播（在系统通知中心可停止）" : "点击开始下载");
            let currentDlText = defaultDlText;
            let dlBtnStyle = "";
            const now = Date.now();

            if (media._dlUntil && now < media._dlUntil) {
                currentDlText = media.isLive ? "录制中" : "下载中";
                dlBtnStyle = "background: #2b8a3e !important;";
            } else if (media._dlErrUntil && now < media._dlErrUntil) {
                currentDlText = media._dlErrText || "未连接";
                dlBtnStyle = "background: #e03131 !important;";
            }

            card.innerHTML = safeHTML(`
                <div class="mh-card-top">
                    <div class="mh-card-icon">${icon}</div>
                    <div class="mh-card-title"></div>
                </div>
                <div class="mh-card-bottom">
                    <div class="mh-info-group">${durationHtml}${resHtml}${extHtml}</div>
                    <div class="mh-actions">
                        <button class="mh-btn mh-btn-copy" id="mh-copy-${safeId}" title="单击复制直链，按住 Alt + 单击复制 yt-dlp 命令">${escapeHtml(currentCopyText)}</button>
                        <button class="mh-btn mh-btn-ytdlp" id="mh-dl-${safeId}" style="${dlBtnStyle}" title="${escapeHtml(dlBtnTitle)}">${escapeHtml(currentDlText)}</button>
                    </div>
                </div>
            `);

            // 使用 textContent / title 属性安全写入标题，避免特殊字符截断或 HTML 注入
            const titleEl = card.querySelector('.mh-card-title');
            const displayTitle = String(media.title || '未知媒体资源');
            titleEl.textContent = displayTitle;
            titleEl.title = displayTitle;

            let downloadExt = "%(ext)s";
            if (!media.isLive) {
                if (media.ext === 'm4s') {
                    downloadExt = media.type === 'audio' ? 'm4a' : 'mp4';
                } else if (media.ext === 'mpd') {
                    downloadExt = 'mp4';
                }
            }

            const btnCopy = card.querySelector(`#mh-copy-${media.id}`);
            btnCopy.onclick = (e) => {
                const isAlt = e.altKey;
                if (isAlt) {
                    const { copyArgs } = buildYtDlpArgs(media, downloadExt);

                    GM_setClipboard(`yt-dlp ${copyArgs}`);
                    media._copyText = "Copied";
                    window.getSelection().removeAllRanges();
                } else {
                    GM_setClipboard(media.url);
                    media._copyText = "成功";
                }

                media._copyUntil = Date.now() + 2000;
                btnCopy.innerText = media._copyText;

                if (media._copyTimer) clearTimeout(media._copyTimer);
                media._copyTimer = setTimeout(() => {
                    const btn = shadowRoot ? shadowRoot.getElementById(`mh-copy-${media.id}`) : null;
                    if (btn) btn.innerText = "复制";
                }, 2000);
            };

            const btnDl = card.querySelector(`#mh-dl-${media.id}`);
            btnDl.onclick = () => {
                if (media._dlPending) return;
                media._dlPending = true;
                const reqSession = PAGE_SESSION_ID;
                const { safeTitle, cmdArgs, mode, dedupKey } = buildYtDlpArgs(media, downloadExt);

                const showDlError = (errText) => {
                    media._dlPending = false;
                    if (reqSession !== PAGE_SESSION_ID) return;
                    media._dlErrUntil = Date.now() + 2000;
                    media._dlErrText = errText;
                    scheduleRender();

                    if (media._dlTimer) clearTimeout(media._dlTimer);
                    media._dlTimer = setTimeout(() => {
                        if (reqSession !== PAGE_SESSION_ID) return;
                        media._dlErrUntil = 0;
                        scheduleRender();
                    }, 2000);
                };

                const payload = {
                    title: safeTitle,
                    cmdArgs: cmdArgs,
                    mode: mode,
                    dedupKey: dedupKey
                };
                // 若存在自动配对的音轨，透传给后端执行双轨下载 + ffmpeg 无损合并
                if (matchedAudio && matchedAudio.url) {
                    payload.audioUrl = String(matchedAudio.url).replace(/"/g, '%22').replace(/[^\x00-\x7F]/g, c => encodeURIComponent(c));
                }

                GM_xmlhttpRequest({
                    method: "POST",
                    url: "http://127.0.0.1:23333/start",
                    timeout: 5000,
                    data: JSON.stringify(payload),
                    headers: {
                        "Content-Type": "application/json"
                    },
                    onload: function (response) {
                        media._dlPending = false;
                        if (reqSession !== PAGE_SESSION_ID) return;
                        if (response.status === 200) {
                            media._dlUntil = Date.now() + 500;
                            scheduleRender();

                            if (media._dlTimer) clearTimeout(media._dlTimer);
                            media._dlTimer = setTimeout(() => {
                                media._dlUntil = 0;
                                if (reqSession !== PAGE_SESSION_ID) return;
                                scheduleRender();
                                // 进度与停止操作统一交由 Win11 右侧系统通知中心托管，提交成功后静默收起面板
                                if (STATE.isPopupOpen) {
                                    togglePopup();
                                }
                            }, 500);
                        } else if (response.status === 409) {
                            showDlError("已录");
                        } else {
                            showDlError("异常");
                        }
                    },
                    onerror: function () {
                        showDlError("未连接");
                    },
                    ontimeout: function () {
                        showDlError("超时");
                    }
                });
            };

            fragment.appendChild(card);
        });

        if (otherList.length > 0) {
            const toggleBtn = document.createElement('button');
            toggleBtn.type = 'button';
            toggleBtn.className = 'mh-fold-toggle';
            const arrowCls = STATE.showOtherMedia ? 'mh-fold-arrow expanded' : 'mh-fold-arrow';
            const label = STATE.showOtherMedia
                ? `收起其他 ${otherList.length} 项`
                : `显示其他 ${otherList.length} 项`;
            toggleBtn.innerHTML = safeHTML(
                `<span>${label}</span><span class="${arrowCls}"><svg xmlns="http://www.w3.org/2000/svg" width="10" height="10" viewBox="0 0 10 10" fill="none"><path d="M2 3.5L5 6.5L8 3.5" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg></span>`
            );
            toggleBtn.onclick = () => {
                STATE.showOtherMedia = !STATE.showOtherMedia;
                scheduleRender();
            };
            fragment.appendChild(toggleBtn);
        }

        container.textContent = '';
        container.appendChild(fragment);
    }

    const runTextExtractors = (sessionId) => {
        const schedule = window.requestIdleCallback || window.setTimeout;
        [1500, 3500, 6000].forEach(delay => {
            setTimeout(() => {
                if (PAGE_SESSION_ID !== sessionId) return;

                const scripts = document.getElementsByTagName('script');
                for (let i = 0; i < scripts.length; i++) {
                    const s = scripts[i];
                    if (SCANNED_SCRIPTS.has(s)) continue;
                    const text = s.textContent;
                    if (text) {
                        SCANNED_SCRIPTS.add(s);
                        if (text.length < 500000) {
                            extractUrlsFromTextAsync(text, sessionId, true);
                        }
                    }
                }

                // 将 body.innerHTML 序列化移入空闲期，且 DOM 子元素数未变时不重复序列化
                schedule(() => {
                    if (PAGE_SESSION_ID !== sessionId || !document.body) return;
                    const childCount = document.body.childElementCount;
                    if (childCount === lastBodyScanChildCount) return;
                    lastBodyScanChildCount = childCount;
                    const bodyHtml = document.body.innerHTML;
                    if (bodyHtml && bodyHtml.length < 3 * 1024 * 1024) {
                        extractUrlsFromTextAsync(bodyHtml, sessionId, false);
                    }
                }, { timeout: 2000 });
            }, delay);
        });
    };

    // 运行 Next.js __NEXT_DATA__ 节点数据提取器
    const runNextDataExtractor = (sessionId) => {
        [500, 1500, 3000].forEach(delay => {
            setTimeout(() => {
                if (PAGE_SESSION_ID !== sessionId) return;
                parseNextData();
            }, delay);
        });
    };

    // 规范化路由键：保留 origin + pathname + search，仅在 #/ 或 #!/ Hash 路由时保留 hash，
    // 忽略 #show-related 等页内锚点与状态片段变化，避免误清空已嗅探资源
    function getRouteKey(rawUrl) {
        try {
            const u = new URL(rawUrl, window.location.href);
            const hash = u.hash || '';
            const isHashRoute = hash.startsWith('#/') || hash.startsWith('#!/');
            return u.origin + u.pathname + u.search + (isHashRoute ? hash : '');
        } catch (e) {
            const s = String(rawUrl || '');
            const hashIdx = s.indexOf('#');
            if (hashIdx === -1) return s;
            const hash = s.slice(hashIdx);
            const isHashRoute = hash.startsWith('#/') || hash.startsWith('#!/');
            return isHashRoute ? s : s.slice(0, hashIdx);
        }
    }

    function setupSPAHandling() {
        if (spaHandlingInitialized) return;
        spaHandlingInitialized = true;

        let lastRouteKey = getRouteKey(window.location.href);

        const handleUrlChange = () => {
            const nextRouteKey = getRouteKey(window.location.href);
            if (nextRouteKey !== lastRouteKey) {
                lastRouteKey = nextRouteKey;

                if (STATE.isPopupOpen) {
                    STATE.isPopupOpen = false;
                    if (shadowRoot) {
                        const btn = shadowRoot.getElementById('mh-float-btn');
                        const popup = shadowRoot.getElementById('mh-popup');
                        if (btn) btn.style.display = 'flex';
                        if (popup) popup.style.display = 'none';
                    }
                }

                PAGE_SESSION_ID = Date.now();
                PAGE_START_TIME = window.performance ? window.performance.now() : 0;
                clearPendingQueues();
                DOM_CACHE = new WeakMap();
                INFLIGHT_KEYS.clear();
                PARSED_MANIFEST_KEYS.clear();
                FAILED_PROBE_KEYS.clear();
                RETRY_SCHEDULED_KEYS.clear();
                LIVE_RECHECK_KEYS.clear();
                GLOBAL_EXTRACTED_TEXT_URLS.clear();
                FORCE_M3U8_URLS.clear();
                FORCE_MPD_URLS.clear();
                FORCE_FLV_URLS.clear();
                SCANNED_SCRIPTS = new WeakSet();
                lastBodyScanChildCount = -1;
                STATE.mediaList = [];
                STATE.showOtherMedia = false;
                STATE.sniffedUrls.clear();
                INTERCEPTED_TEXTS.clear();
                ACTIVE_VIDEO_INFO = { duration: 0, width: 0, height: 0, updatedAt: 0, isLive: false };

                if (IS_TOP && isKnownYtDlpSite()) {
                    addMedia(createPageMediaItem());
                }

                updateButtonVisibility();

                runTextExtractors(PAGE_SESSION_ID);
                runNextDataExtractor(PAGE_SESSION_ID);
                startDOMScanner();
                scheduleRender();
            }
        };

        const targetWin = PAGE_WIN;
        try {
            const targetHistory = targetWin.history;
            if (targetHistory && typeof targetHistory.pushState === 'function') {
                const originalPushState = targetHistory.pushState;
                targetHistory.pushState = exportToPage(function () {
                    const ret = originalPushState.apply(this, arguments);
                    try { handleUrlChange(); } catch (e) { }
                    return ret;
                });
            }
            if (targetHistory && typeof targetHistory.replaceState === 'function') {
                const originalReplaceState = targetHistory.replaceState;
                targetHistory.replaceState = exportToPage(function () {
                    const ret = originalReplaceState.apply(this, arguments);
                    try { handleUrlChange(); } catch (e) { }
                    return ret;
                });
            }
        } catch (e) {
            console.warn("MediaHunter: history hook skipped", e);
        }

        window.addEventListener('popstate', handleUrlChange);
        window.addEventListener('hashchange', handleUrlChange);
        window.addEventListener('yt-navigate-finish', handleUrlChange);
        window.addEventListener('spfdone', handleUrlChange);

        // 兜底检测 SPA 路由变化，避免框架提前缓存 pushState 导致切页漏重置
        if (IS_TOP && !urlCheckTimer) {
            urlCheckTimer = setInterval(handleUrlChange, 1000);
        }
    }

    // 在 document-start 尽早挂载 SPA 路由监听，抢在宿主框架缓存 pushState 之前生效
    setupSPAHandling();

    function init() {
        setupSPAHandling();
        runTextExtractors(PAGE_SESSION_ID);
        runNextDataExtractor(PAGE_SESSION_ID);
        startDOMScanner();

        if (IS_TOP) {
            initUI();
            if (isKnownYtDlpSite()) {
                addMedia(createPageMediaItem());
                updateButtonVisibility();
            }
        }
    }

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
    else init();

})();