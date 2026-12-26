// ==UserScript==
// @name         MediaHunter 媒体猎手 (V9.5.6 修复短预览抢占导致列表跳变)
// @namespace    http://tampermonkey.net/
// @version      9.5.6
// @description  Strict rules for ghost resources. Intercept native payload. Extreme performance optimization with chunking and LRU cache. Local API Architecture integration. Auto-close on download success. Bulletproof MPD XML namespace and ISO-8601 duration parser. [V9.5.6] 统一 updateActiveVideoInfo 全来源面积与长短视频防抖保护（阻止短预览覆盖主播放器/直播，放行短贴片切正片或直播），移除 onMediaSwitch 与 scanDOM 中绕过保护的重复调用。
// @author       yudong2ao & Gemini
// @match        *://*/*
// @grant        GM_setClipboard
// @grant        GM_xmlhttpRequest
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_deleteValue
// @grant        GM_addValueChangeListener
// @grant        GM_removeValueChangeListener
// @grant        unsafeWindow
// @connect      *
// @run-at       document-start
// ==/UserScript==

(function () {
    'use strict';

    const STATE = {
        mediaList: [],
        isPopupOpen: false,
        showOtherMedia: false,
        sniffedUrls: new Set()
    };

    const PAGE_WIN = (typeof unsafeWindow !== 'undefined' && unsafeWindow) ? unsafeWindow : window;
    const MAX_CONCURRENT_SNIFFS = 6;
    const MAX_CONCURRENT_PROBES = 3;
    const MAX_CONCURRENT_MANIFESTS = 3;
    const PROBE_TIMEOUT_MS = 8000;
    const MAX_TEXT_INSPECT_BYTES = 2 * 1024 * 1024;
    const MAX_TEXT_EXTRACT_STREAMS = 12;
    const MAX_BINARY_SNIFF_BYTES = 512 * 1024;
    const SNIFF_TIMEOUT_MS = 3000;
    const MAX_FORCE_URLS = 200;
    const UTF8_DECODER = new TextDecoder("utf-8");
    const EXTRACT_EXT_PATTERN = 'm3u8|mpd|mp4|flv|m4a|m4s|mp3|flac|wav|ogg|aac|webm';
    const REGEX_MEDIA_EXT_FAST = new RegExp(`\\.(?:${EXTRACT_EXT_PATTERN})`, 'i');
    const REGEX_EXTRACT_ABS_URL = new RegExp(`https?:\\/\\/[^"'\\s<>\\{\\}\\[\\]\\\\]+\\.(?:${EXTRACT_EXT_PATTERN})(?:\\?[^"'\\s<>\\{\\}\\[\\]\\\\]*)?`, 'gi');
    const REGEX_EXTRACT_PROTO_REL_URL = new RegExp(`(?<![a-z0-9:/])\\/\\/[a-z0-9-]+(?:\\.[a-z0-9-]+)+\\/[^"'\\s<>\\{\\}\\[\\]\\\\]*\\.(?:${EXTRACT_EXT_PATTERN})(?:\\?[^"'\\s<>\\{\\}\\[\\]\\\\]*)?`, 'gi');
    const REGEX_GUESS_WXH = /(?:-|_|\/|@|=|\?)(\d{3,4})[xX](\d{3,4})(?:\/|_|-|\?|&|\.|$)/gi;
    const REGEX_GUESS_RES = /(?:(?:-|_|\/|@)(144|240|250|360|480|540|720|1080|1440|2160|4320)p?|=(144|240|250|360|480|540|720|1080|1440|2160|4320)p)(?:\/|_|-|\?|&|\.|$)/gi;
    const REGEX_GUESS_8K = /(?:-|_|\/|@)(8k)(?:\/|_|-|\?|&|\.|$)/i;
    const REGEX_GUESS_4K = /(?:-|_|\/|@)(4k)(?:\/|_|-|\?|&|\.|$)/i;
    const REGEX_GUESS_2K = /(?:-|_|\/|@)(2k)(?:\/|_|-|\?|&|\.|$)/i;
    const REGEX_TITLE_INVALID = /[\x00-\x1f"'|&<>*:?/\\]/g;
    const REGEX_WHITESPACE = /\s+/g;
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

    // ==================== 顶部抢占式 MSE Hook（防止缓存快刷新时漏掉 addSourceBuffer） ====================
    const HOOKED_MS_WINDOWS = new WeakSet();
    const TRACKED_SOURCE_BUFFERS = new WeakMap();
    const EARLY_MSE_QUEUE = [];
    let EARLY_MSE_HANDLER = null;
    const EARLY_IS_AUTOSTART = (() => {
        try { return window === window.top && window.sessionStorage.getItem('mh_cache_autostart') === '1'; }
        catch (e) { return false; }
    })();

    function markMethodNative(fn, name) {
        try {
            Object.defineProperty(fn, 'toString', {
                value: exportToPage(function () { return `function ${name}() { [native code] }`; }),
                configurable: true
            });
        } catch (e) { }
        return fn;
    }

    // 零拷贝转换为 Uint8Array 视图，避免在查重或判断分片头前产生大块内存拷贝
    function toUint8View(input) {
        try {
            if (!input) return null;
            if (input instanceof ArrayBuffer) return new Uint8Array(input);
            if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
        } catch (e) { }
        return null;
    }

    // 兼容 ArrayBuffer 与带 byteOffset 的 TypedArray/DataView 安全深拷贝
    function cloneBufferBytes(input) {
        const view = toUint8View(input);
        if (!view) return null;
        try {
            const copy = new Uint8Array(view.byteLength);
            copy.set(view);
            return copy;
        } catch (e) { }
        return null;
    }

    function sanitizeTitle(raw, fallback = '未命名媒体', escapePercent = false) {
        let s = String(raw || fallback).replace(REGEX_TITLE_INVALID, ' ');
        if (escapePercent) s = s.replace(/%/g, '％');
        return s.replace(REGEX_WHITESPACE, ' ').trim() || fallback;
    }

    function isLikelyInitBytes(input) {
        try {
            let view = null;
            if (input instanceof ArrayBuffer) view = new Uint8Array(input, 0, Math.min(8, input.byteLength));
            else if (ArrayBuffer.isView(input)) view = new Uint8Array(input.buffer, input.byteOffset, Math.min(8, input.byteLength));
            if (!view || view.byteLength < 4) return false;
            if (view[0] === 0x1A && view[1] === 0x45 && view[2] === 0xDF && view[3] === 0xA3) return true;
            if (view.byteLength >= 8) {
                const b4 = view[4], b5 = view[5], b6 = view[6], b7 = view[7];
                if ((b4 === 0x66 && b5 === 0x74 && b6 === 0x79 && b7 === 0x70) ||
                    (b4 === 0x6D && b5 === 0x6F && b6 === 0x6F && b7 === 0x76)) return true;
            }
        } catch (e) { }
        return false;
    }

    function hookMsWindow(targetWin) {
        if (!targetWin || HOOKED_MS_WINDOWS.has(targetWin)) return;
        HOOKED_MS_WINDOWS.add(targetWin);

        const msCtors = [];
        try { if (typeof targetWin.MediaSource === 'function') msCtors.push(targetWin.MediaSource); } catch (e) { }
        try { if (typeof targetWin.ManagedMediaSource === 'function') msCtors.push(targetWin.ManagedMediaSource); } catch (e) { }

        msCtors.forEach(ctor => {
            try {
                const proto = ctor && ctor.prototype;
                if (!proto || typeof proto.addSourceBuffer !== 'function') return;
                const origAdd = proto.addSourceBuffer;
                const origEos = proto.endOfStream;

                proto.addSourceBuffer = exportToPage(markMethodNative(function (mime) {
                    const msInstance = this;
                    const sb = origAdd.apply(this, arguments);
                    try {
                        if (EARLY_MSE_HANDLER) {
                            EARLY_MSE_HANDLER.onAddSourceBuffer(msInstance, sb, mime);
                        } else if (EARLY_MSE_QUEUE.length < 64) {
                            EARLY_MSE_QUEUE.push({ type: 'add', ms: msInstance, sb, mime: String(mime || '') });
                        }
                    } catch (e) { }
                    return sb;
                }, 'addSourceBuffer'));

                if (typeof origEos === 'function') {
                    proto.endOfStream = exportToPage(markMethodNative(function () {
                        try {
                            if (EARLY_MSE_HANDLER) {
                                EARLY_MSE_HANDLER.onEndOfStream(this);
                            } else if (EARLY_MSE_QUEUE.length < 64) {
                                EARLY_MSE_QUEUE.push({ type: 'eos', ms: this });
                            }
                        } catch (e) { }
                        return origEos.apply(this, arguments);
                    }, 'endOfStream'));
                }
            } catch (e) { }
        });

        // 原型级兜底 Hook SourceBuffer.prototype.appendBuffer：即便错过 addSourceBuffer 仍可捕获并建轨
        try {
            const sbProto = targetWin.SourceBuffer && targetWin.SourceBuffer.prototype;
            if (sbProto && typeof sbProto.appendBuffer === 'function') {
                const origSbAppend = sbProto.appendBuffer;
                sbProto.appendBuffer = exportToPage(markMethodNative(function (data) {
                    try {
                        if (EARLY_MSE_HANDLER) {
                            EARLY_MSE_HANDLER.onAppendBuffer(this, data);
                        } else if ((EARLY_IS_AUTOSTART || isLikelyInitBytes(data)) && EARLY_MSE_QUEUE.length < 128) {
                            const copy = cloneBufferBytes(data);
                            if (copy && copy.byteLength > 0) {
                                EARLY_MSE_QUEUE.push({ type: 'append', sb: this, data: copy });
                            }
                        }
                    } catch (e) { }
                    return origSbAppend.apply(this, arguments);
                }, 'appendBuffer'));
            }
        } catch (e) { }
    }

    if (window === window.top) {
        hookMsWindow(PAGE_WIN);
    }
    // ==================== 顶部抢占式 MSE Hook 结束 ====================

    const INTERCEPTED_TEXTS = new Map();
    // 纯净内容透视方案：用于标记内容实为 M3U8/MPD/FLV 但被伪装的原始 URL
    const FORCE_M3U8_URLS = new Set();
    const FORCE_MPD_URLS = new Set();
    const FORCE_FLV_URLS = new Set();
    const MAX_INTERCEPT_CACHE = 20;

    let PAGE_SESSION_ID = Date.now();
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
        #mh-popup { position: absolute; bottom: 0; right: 0; width: 296px; max-height: 327px; background: rgba(255, 255, 255, 1); border-radius: 8px; box-shadow: 0 8px 24px rgba(0,0,0,0.15); display: none; flex-direction: column; overflow: hidden; }
        #mh-header { background: rgba(45, 33, 183, 1); height: 36px; padding: 0 12px; display: flex; justify-content: space-between; align-items: center; flex-shrink: 0; }
        #mh-header h3 { margin: 0 !important; padding: 0 !important; width: 136.38px; height: 18px; font-size: 13px !important; font-weight: 400 !important; letter-spacing: 0px !important; line-height: 17.84px !important; color: rgba(255, 255, 255, 1) !important; text-align: left !important; vertical-align: middle !important; white-space: nowrap !important; }
        #mh-close-btn { display: flex; align-items: center; justify-content: center; cursor: pointer; width: 16px !important; height: 16px !important; opacity: 0.8 !important; }
        #mh-close-btn:hover { opacity: 1 !important; }
        #mh-pinned-content { flex-shrink: 0; padding: 10px 10px 8px; max-height: 140px; overflow-y: auto; display: none; background: #fff; }
        #mh-pinned-content .mh-card { margin-bottom: 8px; }
        #mh-pinned-content .mh-card:last-child { margin-bottom: 0; }
        #mh-content { flex: 1 1 auto; min-height: 0; overflow-x: hidden; overflow-y: auto; padding: 10px; }
        #mh-content.has-pinned { padding-top: 0; }
        #mh-content::-webkit-scrollbar, #mh-pinned-content::-webkit-scrollbar { width: 4px; }
        #mh-content::-webkit-scrollbar-thumb, #mh-pinned-content::-webkit-scrollbar-thumb { background: #d1d1d1; border-radius: 2px; }
        .mh-card { width: 100%; margin-bottom: 8px; opacity: 1; border-radius: 6px; background: rgba(248, 249, 250, 1); display: flex; flex-direction: column; overflow: hidden; }
        .mh-card:last-child { margin-bottom: 0; }
        .mh-card-top { width: 100%; height: 26px; border-radius: 6px 6px 0px 0px; background: rgba(236, 238, 242, 1); display: flex; align-items: center; gap: 6px; padding: 0 10px; }
        .mh-card-task-tag { flex: 0 0 auto; height: 14px; padding-left: 8px; margin-left: 2px; border-left: 1px solid rgba(0, 0, 0, 0.14); color: rgba(45, 33, 183, 0.82); font-size: 11px; font-weight: 500; line-height: 1; font-variant-numeric: tabular-nums; display: inline-flex; align-items: center; justify-content: center; gap: 4px; white-space: nowrap; animation: mh-task-tag-in 0.24s cubic-bezier(0.22, 1, 0.36, 1); }
        .mh-card-task-tag.live { color: #c92a2a; }
        .mh-task-live-dot { width: 5px; height: 5px; border-radius: 50%; background: #e03131; flex-shrink: 0; animation: mh-live-dot-pulse 1.4s ease-in-out infinite; }
        @keyframes mh-live-dot-pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.35; } }
        @keyframes mh-task-tag-in { from { opacity: 0; transform: translateX(6px); } to { opacity: 1; transform: translateX(0); } }
        .mh-empty-box { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 6px; padding: 26px 14px; text-align: center; background: #f8f9fa; border: 1px dashed #dee2e6; border-radius: 6px; }
        .mh-empty-icon { width: 28px; height: 28px; color: rgba(45, 33, 183, 0.55); display: flex; align-items: center; justify-content: center; }
        .mh-empty-title { font-size: 12px !important; font-weight: 500 !important; color: #343a40 !important; line-height: 1.4 !important; }
        .mh-empty-sub { font-size: 11px !important; color: #868e96 !important; line-height: 1.4 !important; }
        .mh-card-icon { display: flex; align-items: center; justify-content: center; gap: 3px; margin: 0 !important; flex-shrink: 0 !important; min-width: 14px !important; width: auto !important; height: 14px !important; }
        .mh-card-title { flex: 1 1 auto !important; min-width: 0 !important; font-size: 12px !important; color: #000 !important; white-space: nowrap !important; overflow: hidden !important; text-overflow: ellipsis !important; line-height: 1.5 !important; margin: 0 !important; padding: 0 !important; font-weight: normal !important; }
        .mh-card-bottom { display: flex; justify-content: space-between; align-items: center; height: 35px; padding: 0 10px; }
        .mh-info-group { display: flex; gap: 8px; align-items: center; margin: 0 !important; padding: 0 !important; }
        .mh-tag-dur { width: 51px !important; height: 20px !important; opacity: 1 !important; background: rgba(128, 128, 128, 1) !important; color: white !important; border-radius: 4px !important; font-size: 11px !important; font-variant-numeric: tabular-nums !important; display: flex !important; justify-content: center !important; align-items: center !important; line-height: 1 !important; padding: 0 !important; margin: 0 !important; font-weight: normal !important; }
        .mh-tag-live { background: #e03131 !important; }
        .mh-tag-txt { font-size: 12px !important; color: #000 !important; font-variant-numeric: tabular-nums !important; line-height: 1 !important; margin: 0 !important; padding: 0 !important; font-weight: normal !important; }
        .mh-actions { display: flex; gap: 6px; margin: 0 !important; padding: 0 !important; }
        .mh-btn { outline: none !important; box-shadow: none !important; width: 42px !important; height: 20px !important; border: none !important; border-radius: 4px !important; font-size: 11px !important; cursor: pointer !important; display: flex !important; justify-content: center !important; align-items: center !important; padding: 0 !important; margin: 0 !important; font-family: inherit !important; font-weight: 500 !important; transition: all 0.2s ease !important; line-height: 1 !important; }
        .mh-btn:focus, .mh-btn:active { outline: none !important; box-shadow: none !important; }
        .mh-btn:disabled { opacity: 0.45 !important; cursor: not-allowed !important; }
        .mh-btn-copy { background: #e9ecef !important; color: #495057 !important; width: 36px !important;}
        .mh-btn-copy:hover { background: #dee2e6 !important; }
        .mh-btn-ytdlp { background: rgba(45, 33, 183, 0.8) !important; color: white !important; }
        .mh-btn-ytdlp:hover { filter: brightness(1.2) !important; }
        .mh-fold-toggle { width: 100% !important; height: 28px !important; margin: 0 !important; padding: 0 10px !important; border: none !important; border-radius: 6px !important; background: rgba(236, 238, 242, 1) !important; color: #495057 !important; font-size: 11px !important; font-weight: 500 !important; font-family: inherit !important; line-height: 1 !important; cursor: pointer !important; display: flex !important; align-items: center !important; justify-content: center !important; gap: 4px !important; transition: background 0.2s ease, color 0.2s ease !important; outline: none !important; box-shadow: none !important; font-variant-numeric: tabular-nums !important; }
        .mh-fold-toggle:hover { background: #dee2e6 !important; color: #212529 !important; }
        .mh-fold-toggle:focus, .mh-fold-toggle:active { outline: none !important; box-shadow: none !important; }
        .mh-fold-arrow { display: flex !important; align-items: center !important; justify-content: center !important; width: 10px !important; height: 10px !important; transition: transform 0.2s ease !important; }
        .mh-fold-arrow.expanded { transform: rotate(180deg) !important; }
        #mh-cache-bar { flex-shrink: 0; height: 34px; padding: 0 8px 0 10px; border-top: 1px solid #eceef2; background: #f8f9fa; display: flex; align-items: center; justify-content: space-between; gap: 6px; user-select: none; }
        #mh-cache-bar-info { display: flex; align-items: center; gap: 5px; flex: 1; min-width: 0; height: 100%; }
        .mh-cache-bar-title { font-size: 11px !important; font-weight: 500 !important; color: #343a40 !important; display: flex; align-items: center; gap: 5px; line-height: 1 !important; white-space: nowrap !important; }
        .mh-cache-dot { width: 6px; height: 6px; border-radius: 50%; background: #adb5bd; display: inline-block; flex-shrink: 0; }
        .mh-cache-dot.active { background: #e03131; }
        .mh-cache-dot.ready { background: rgba(45, 33, 183, 0.85); }
        .mh-cache-bar-meta { font-size: 11px !important; color: #6c757d !important; font-variant-numeric: tabular-nums !important; line-height: 1 !important; white-space: nowrap !important; overflow: hidden; text-overflow: ellipsis; }
        .mh-cache-bar-meta.err { color: #e03131 !important; }
        .mh-cache-bar-meta.ok { color: #2b8a3e !important; }
        .mh-cache-bar-btns { display: flex; align-items: center; gap: 4px; flex-shrink: 0; }
        .mh-cache-btn { flex: 0 0 auto; min-width: 40px; height: 22px !important; border: none !important; border-radius: 4px !important; font-size: 11px !important; font-weight: 500 !important; font-family: inherit !important; cursor: pointer !important; background: #e9ecef !important; color: #343a40 !important; padding: 0 7px !important; line-height: 1 !important; white-space: nowrap !important; }
        .mh-cache-btn:hover { background: #dee2e6 !important; }
        .mh-cache-btn.primary { background: rgba(45, 33, 183, 0.10) !important; color: rgba(45, 33, 183, 0.88) !important; }
        .mh-cache-btn.primary:hover { background: rgba(45, 33, 183, 0.16) !important; }
        .mh-cache-btn.rec { background: #e03131 !important; color: #fff !important; }
        .mh-cache-btn.starting { background: #f08c00 !important; color: #fff !important; }
        .mh-cache-btn:disabled { opacity: 0.45 !important; cursor: not-allowed !important; }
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

        REGEX_GUESS_WXH.lastIndex = 0;
        let lastMatchWxH = null;
        let m;
        while ((m = REGEX_GUESS_WXH.exec(url)) !== null) {
            lastMatchWxH = m;
        }
        if (lastMatchWxH) {
            return `${lastMatchWxH[1]}x${lastMatchWxH[2]}`;
        }

        // 支持路径/分隔符形式，以及带 p 后缀的查询参数（如 ?quality=720p），避免误匹配 ?id=1080
        REGEX_GUESS_RES.lastIndex = 0;
        let lastMatchRes = null;
        while ((m = REGEX_GUESS_RES.exec(url)) !== null) {
            lastMatchRes = m;
        }
        if (lastMatchRes) {
            const res = parseInt(lastMatchRes[1] || lastMatchRes[2], 10);
            if (res === 4320) return "8K";
            if (res === 2160) return "4K";
            if (res === 1440) return "2K";
            return `${res}P`;
        }

        if (REGEX_GUESS_8K.test(url)) return "8K";
        if (REGEX_GUESS_4K.test(url)) return "4K";
        if (REGEX_GUESS_2K.test(url)) return "2K";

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

    // 跨标签页稳定匹配用：仅剥离明确无语义的易变签名/过期/追踪参数，保留 id/vid/p/itag 等业务参数
    const VOLATILE_QUERY_PARAMS = new Set([
        'sign', 'sig', 'signature', 'lsig', 'auth_key', 'token', 'access_token',
        'expires', 'expire', 'deadline', 'trid', 'oi', 'os', 'og', 'upsig', 'uparams',
        'wssecret', 'wsabstime', 'wstime', 'txsecret', 'txtime', 'volcsecret', 'volctime',
        'hdnts', 'hdnea', 'policy', 'key-pair-id', 'pot', 'rn', 'rbuf', 'range', 'nonce',
        'x-oss-signature', 'x-oss-expires', 'x-oss-access-key-id', 'x-oss-security-token',
        'q-signature', 'q-sign-time', 'q-key-time', 'q-header-list', 'q-url-param-list', 'q-ak',
        'spm_id_from', 'vd_source', 'from_source', 'from_spmid', 'seid', 'search_id',
        'trackid', 'launch_id', 'live_from', 'session_id', 'visit_id',
        'share_source', 'share_medium', 'share_plat', 'share_session_id', 'share_tag', 'share_times',
        'bbid', 'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content',
        'fbclid', 'gclid', 'si', 'feature'
    ]);

    // 归一化当前播放页 URL（剥离 #hash、尾斜杠与追踪/签名参数，保留分 P 号与房间号）
    function getNormalizedPageKey(rawUrl) {
        if (!rawUrl) return '';
        try {
            const urlObj = new URL(rawUrl, document.baseURI);
            const h = urlObj.hostname.toLowerCase();
            const p = urlObj.pathname;
            if (h === 'live.bilibili.com') {
                const m = p.match(/^\/(\d+)(?:\/|$)/);
                if (m) return `bilipage:live:${m[1]}`;
            }
            if (h === 'www.bilibili.com' || h === 'bilibili.com' || h === 'm.bilibili.com') {
                const m = p.match(/^\/video\/(BV[0-9A-Za-z]+|av\d+)(?:\/|$)/i);
                if (m) {
                    const part = urlObj.searchParams.get('p') || '1';
                    return `bilipage:vod:${m[1].toLowerCase()}:${part}`;
                }
            }
            if (urlObj.protocol === 'http:' || urlObj.protocol === 'https:') {
                const cleanPath = p.length > 1 ? p.replace(/\/+$/, '') : p;
                const kept = [];
                urlObj.searchParams.forEach((val, key) => {
                    if (!VOLATILE_QUERY_PARAMS.has(key.toLowerCase())) {
                        kept.push([key, val]);
                    }
                });
                kept.sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : (a[1] > b[1] ? 1 : 0)) : (a[0] < b[0] ? -1 : 1)));
                const qs = kept.length > 0
                    ? '?' + kept.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&')
                    : '';
                return `//${urlObj.host.toLowerCase()}${cleanPath}${qs}`;
            }
        } catch (e) { }
        return String(rawUrl).split('#')[0];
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

            // B 站点播 .m4s 分轨跨 CDN 节点与签名去重（完整保留 cid 与清晰度/音轨编号）
            if (h.includes('bilivideo.com') || h.includes('bilivideo.cn') || (h.includes('akamaized.net') && p.includes('/upgcxcode/'))) {
                const m = p.match(/\/([a-z0-9_]+-\d+-\d+\.m4s)(?:[?#]|$)/i);
                if (m) return `bilivod:${m[1].toLowerCase()}`;
            }

            // B 站网页 PAGE 去重（忽略追踪参数与尾斜杠，严格保留分 P 号与直播房间号）
            if (h === 'live.bilibili.com') {
                const m = p.match(/^\/(\d+)(?:\/|$)/);
                if (m) return `bilipage:live:${m[1]}`;
            }
            if (h === 'www.bilibili.com' || h === 'bilibili.com' || h === 'm.bilibili.com') {
                const m = p.match(/^\/video\/(BV[0-9A-Za-z]+|av\d+)(?:\/|$)/i);
                if (m) {
                    const part = urlObj.searchParams.get('p') || '1';
                    return `bilipage:vod:${m[1].toLowerCase()}:${part}`;
                }
            }

            // YouTube videoplayback 跨节点与签名去重（保留视频 id 与 itag）
            if (h.endsWith('googlevideo.com') && p === '/videoplayback') {
                const vid = urlObj.searchParams.get('id') || '';
                const itag = urlObj.searchParams.get('itag') || '';
                if (vid && itag) return `ytvod:${vid}:${itag}`;
            }

            // Reddit DASH 分轨剥离签名参数
            if (h === 'v.redd.it' && /\/DASH_/i.test(p)) {
                return `redditdash:${p.toLowerCase()}`;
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

            // 通用 HTTP/HTTPS：忽略协议差异，白名单剥离易变签名与追踪参数并对剩余参数排序
            if (urlObj.protocol === 'http:' || urlObj.protocol === 'https:') {
                const kept = [];
                urlObj.searchParams.forEach((val, key) => {
                    if (!VOLATILE_QUERY_PARAMS.has(key.toLowerCase())) {
                        kept.push([key, val]);
                    }
                });
                kept.sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : (a[1] > b[1] ? 1 : 0)) : (a[0] < b[0] ? -1 : 1)));
                const qs = kept.length > 0
                    ? '?' + kept.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&')
                    : '';
                return `//${urlObj.host}${urlObj.pathname}${qs}`;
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
        let existingIndex = STATE.mediaList.findIndex(m => (m._dedupKey || getMediaDedupKey(m.url)) === dedupKey);
        // 若精确 dedupKey 未命中（如随机路径小站），仅在同页面存在唯一匹配的未转正回填卡时融合转正
        if (existingIndex === -1 && !media._isRestoredTask) {
            const curPageKey = getNormalizedPageKey(window.location.href);
            const candMatches = [];
            STATE.mediaList.forEach((item, idx) => {
                if (!item || !item._isRestoredTask) return;
                if (item._pageKey && curPageKey && item._pageKey !== curPageKey) return;
                if (Boolean(item.isPageUrl) !== Boolean(media.isPageUrl)) return;
                if (item.isPageUrl && media.isPageUrl) {
                    candMatches.push(idx);
                    return;
                }
                if (Boolean(item.isLive) !== Boolean(media.isLive)) return;
                if (item.ext && media.ext && item.ext.toLowerCase() !== media.ext.toLowerCase()) return;
                const itemRes = (item.resolution && item.resolution !== '--') ? item.resolution : '';
                const mediaRes = (media.width > 0 && media.height > 0) ? getResolution(media.width, media.height) : (media.resolution || '');
                // 回填卡已有明确分辨率时，禁止被无分辨率或分辨率不一致的候选（如子清单 index.m3u8）抢先模糊融合
                if (itemRes && itemRes !== mediaRes) return;
                if (!media.isLive && item.duration > 0 && media.duration > 0 && Math.abs(item.duration - media.duration) > 3) return;
                candMatches.push(idx);
            });
            if (candMatches.length === 1) existingIndex = candMatches[0];
        }

        const checkShouldDrop = (m) => {
            if (m._isRestoredTask || m.isPageUrl || m.isLive) return false;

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

            // 若既存卡片是同页面提前回填的占位卡，直接原地融合为本页嗅探到的真实资源（转正，不重复显示）
            if (existing._isRestoredTask && !media._isRestoredTask) {
                STATE.sniffedUrls.add(media.url);
                const hasNewRes = Boolean((media.width > 0 && media.height > 0) || (media.resolution && media.resolution !== '--'));
                const keepRes = Boolean(!hasNewRes && existing.resolution && existing.resolution !== '--');
                STATE.mediaList[existingIndex] = {
                    ...existing,
                    ...media,
                    id: existing.id,
                    title: (media.title && media.title !== '未知媒体资源') ? media.title : existing.title,
                    // 融合转正时保护既有非空分辨率，避免被空值覆盖成 '--'
                    resolution: keepRes ? existing.resolution : media.resolution,
                    resGuessed: keepRes ? Boolean(existing.resGuessed) : Boolean(media.resGuessed),
                    _dedupKey: media._dedupKey || existing._dedupKey,
                    _isRestoredTask: false,
                    _hasAudioPair: false,
                    _activeTaskId: existing._activeTaskId,
                    _taskStatus: existing._taskStatus,
                    _taskProgress: existing._taskProgress,
                    _taskElapsedSec: existing._taskElapsedSec,
                    _taskStartAt: existing._taskStartAt,
                    _pageKey: existing._pageKey
                };
                updateButtonVisibility();
                scheduleRender();
                return;
            }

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
        // 新嗅探资源入列后立即对照本地活跃任务缓存认领（解决复制标签页时弹窗先开、异步资源后到）
        if (claimActiveTaskForMedia(media)) {
            ensureTaskPolling();
        } else if (IS_TOP && (STATE.isPopupOpen || STATE.mediaList.length === 1)) {
            syncActiveTasksFromServer(false);
        }
        updateButtonVisibility();
        scheduleRender();
    }

    function extractUrlsFromTextAsync(text, sourceSessionId = PAGE_SESSION_ID, needsUnescape = true) {
        if (!text || typeof text !== 'string' || text.length > 5000000) return;
        if (sourceSessionId !== PAGE_SESSION_ID) return;
        // 零拷贝快速预检：不含目标媒体后缀直接返回，跳过调度与全文反转义
        if (!REGEX_MEDIA_EXT_FAST.test(text)) return;

        // 跳过清单正文自身的批量防洪判断（如多清晰度绝对路径 Master m3u8 / MPD），仅对非清单文本/JSON 启用熔断
        const headSample = text.length > 1024 ? text.slice(0, 1024) : text;
        const headNoBom = headSample.replace(/^\uFEFF/, '').trimStart();
        const isManifestText = /^#EXTM3U/i.test(headNoBom) ||
            (!/<(?:!doctype\s+html|html\b)/i.test(headNoBom) && /<MPD[\s>]/i.test(headNoBom));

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
            const candidates = [];
            const seenInBatch = new Set();
            const streamKeys = new Set();

            // 收集单次响应内去重后的候选链接；命中防洪阀时返回 true 立即中止扫描
            const collectMatch = (rawUrl, isProtocolRelative) => {
                let cleanUrl = rawUrl.replace(/&amp;/gi, '&').replace(/\\u0026/gi, '&');
                if (isProtocolRelative) {
                    try {
                        cleanUrl = new URL(cleanUrl, document.baseURI).href;
                    } catch (e) {
                        return false;
                    }
                }
                if (seenInBatch.has(cleanUrl)) return false;
                seenInBatch.add(cleanUrl);

                let parsedUrl = null;
                try { parsedUrl = new URL(cleanUrl, document.baseURI); } catch (e) { }
                const dedupKey = getMediaDedupKey(cleanUrl, parsedUrl);

                if (!isManifestText && !REGEX_IGNORE_URLS.test(cleanUrl)) {
                    const fmt = detectFormat(cleanUrl, null, parsedUrl);
                    const ext = fmt && fmt.ext ? fmt.ext.toLowerCase() : '';
                    if (ext === 'm3u8' || ext === 'mpd' || ext === 'flv') {
                        streamKeys.add(dedupKey);
                        // 超过阈值判定为推荐列表/直播大厅推广响应，跳过整批自动探测（且不写入 GLOBAL_EXTRACTED_TEXT_URLS）
                        if (streamKeys.size > MAX_TEXT_EXTRACT_STREAMS) {
                            return true;
                        }
                    }
                }

                candidates.push({ cleanUrl, dedupKey });
                return false;
            };

            REGEX_EXTRACT_ABS_URL.lastIndex = 0;
            let match;
            while ((match = REGEX_EXTRACT_ABS_URL.exec(cleanText)) !== null) {
                if (collectMatch(match[0], false)) return;
            }

            // 兼容协议相对媒体链接（如 //s36.bigcdn.cc/.../720.mp4），排除注释 /// 与已带协议头的 URL
            REGEX_EXTRACT_PROTO_REL_URL.lastIndex = 0;
            while ((match = REGEX_EXTRACT_PROTO_REL_URL.exec(cleanText)) !== null) {
                if (collectMatch(match[0], true)) return;
            }

            for (const item of candidates) {
                if (!GLOBAL_EXTRACTED_TEXT_URLS.has(item.cleanUrl)) {
                    GLOBAL_EXTRACTED_TEXT_URLS.add(item.cleanUrl);
                    if (!STATE.sniffedUrls.has(item.cleanUrl) && !INFLIGHT_KEYS.has(item.dedupKey)) {
                        checkNetworkResource(item.cleanUrl, null, sourceSessionId);
                    }
                }
            }
        }, { timeout: 2000 });
    }

    function updateActiveVideoInfo(duration, width, height, _fromIframe = false, isLive = false) {
        const liveFlag = Boolean(isLive || duration === Infinity);
        if (!liveFlag && (!duration || !isFinite(duration) || duration <= 0)) return;

        const nextDuration = liveFlag ? Infinity : duration;
        const area = (width || 0) * (height || 0);
        const prevArea = (ACTIVE_VIDEO_INFO.width || 0) * (ACTIVE_VIDEO_INFO.height || 0);
        const prevLive = Boolean(ACTIVE_VIDEO_INFO.isLive);
        const prevDuration = prevLive ? Infinity : (ACTIVE_VIDEO_INFO.duration || 0);
        const isStale = Date.now() - ACTIVE_VIDEO_INFO.updatedAt > 5000;

        if (prevArea > 0 || prevLive) {
            const prevIsLongMain = prevLive || (prevDuration >= 30 && prevArea >= 640 * 360);
            const nextIsShortPreview = !liveFlag && nextDuration <= 10;

            // 长视频或直播主播放器一旦锁定，严禁被超短预览覆盖（即便超过 5s 未刷新；SPA 切页会主动清零）
            if (prevIsLongMain && nextIsShortPreview) return;

            // 统一全来源面积保护：面积更小原则上不得覆写主播放器；仅放行短贴片切正片/直播或过期非短预览更新
            if (area < prevArea) {
                const isMainAfterShortAd = !prevLive && prevDuration > 0 && prevDuration <= 60 && (
                    liveFlag ||
                    (nextDuration >= 120 && nextDuration > prevDuration * 3 && area >= prevArea * 0.35)
                );
                const allowStaleReplace = isStale && (liveFlag || nextDuration >= 30) && area >= prevArea * 0.35;
                if (!isMainAfterShortAd && !allowStaleReplace) return;
            }
        }

        const durChanged = liveFlag !== prevLive ||
            (!liveFlag && Math.abs(prevDuration - nextDuration) > 1);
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
                                // 统一经由 syncDomRes 内部受保护的 updateActiveVideoInfo 更新，避免先以 fromIframe=false 污染 prevArea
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

    // ==================== 通用 MSE 媒体缓存捕捉模块（V9.0.2 默认极速 + 最小化三重保活） ====================
    const CACHE_API_BASE = 'http://127.0.0.1:23333';
    const CACHE_FLUSH_BYTES = 2 * 1024 * 1024; // 每轨满 2MB 立即刷盘
    const CACHE_FLUSH_INTERVAL_MS = 1000;      // 或每 1 秒定时刷盘（兼顾通知中心保存合并快速响应）
    const CACHE_DEDUP_WINDOW = 512;            // 每轨指纹去重滑动窗口
    const CACHE_SWITCH_RESET_LIMIT = 512 * 1024; // 小于 512KB 时切清晰度直接重置该轨
    const CACHE_GLOBAL_KEY = 'mh_global_cache_sessions';
    const CACHE_AUTOSTART_SESSION_KEY = 'mh_cache_autostart';
    const CACHE_TURBO_INTERVAL_MS = 700;
    const CACHE_TURBO_COOLDOWN_MS = 1100;
    const CACHE_TURBO_TRIGGER_AHEAD_SEC = 18;
    const CACHE_TURBO_KEEP_OVERLAP_SEC = 12;
    const CACHE_BASE_PLAYBACK_RATE = 6;
    const CACHE_TAB_ID = 'tab_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7);

    function getCachePageKey(rawUrl) {
        try {
            const u = new URL(rawUrl || window.location.href);
            return `${u.origin}${u.pathname}${u.search}`;
        } catch (e) {
            return String(rawUrl || window.location.href).split('#')[0];
        }
    }

    // 严格查找包含 curTime 的连续已缓冲区间，绝不跨越空洞跳到远端区间
    function findContainingBufferedRange(buffered, curTime) {
        if (!buffered || typeof buffered.length !== 'number' || !isFinite(curTime)) return null;
        for (let i = 0; i < buffered.length; i++) {
            const start = buffered.start(i);
            const end = buffered.end(i);
            if (isFinite(start) && isFinite(end) && curTime >= (start - 0.5) && curTime <= (end + 0.5)) {
                return { start, end };
            }
        }
        return null;
    }

    const CACHE_PAGE_KEY = getCachePageKey(window.location.href);

    const CACHE_STATE = {
        phase: 'idle',       // 'idle' | 'starting' | 'capturing' | 'paused'
        active: false,
        closing: false,
        internalPausing: false,
        remoteActive: false,
        remoteBytes: 0,
        remoteCacheId: '',
        remotePollTimer: null,
        diskBytes: 0,
        cacheId: '',
        sessionOpened: false,
        openingPromise: null,
        serverUnreachable: false,
        tracks: [],          // 所有检测到的 MSE 轨道（含子轨）
        selectedVideoId: '',
        selectedAudioId: '',
        trackSeqCounter: { v: 0, a: 0 },
        playbackRate: CACHE_BASE_PLAYBACK_RATE,
        lastTurboAdvanceAt: 0,
        lastAutoResumeAt: 0,
        message: '',
        messageType: '',     // '' | 'err' | 'ok'
        autoMergeTimer: null,
        seekGuardUntil: 0,
        seekGuardTimer: null,
        seekGuardDone: false,
        autoPlayClickAttempts: 0,
        lastAutoPlayClickAt: 0,
        turboReadyAt: 0,
        flushTimer: null,
        progressTimer: null,
        turboTimer: null,
        detectTimer: null,
        directCheckTimer: null,
        seekGuardStartedAt: 0,
        phaseTimer: null,
        keepAliveCtx: null,
        keepAliveOsc: null,
        uploadChain: Promise.resolve(),
        uiDirtyTimer: null
    };

    // 读取刷新重捕一次性标记
    let cacheAutoStartPending = false;
    if (IS_TOP) {
        try {
            if (window.sessionStorage.getItem(CACHE_AUTOSTART_SESSION_KEY) === '1') {
                cacheAutoStartPending = true;
                window.sessionStorage.removeItem(CACHE_AUTOSTART_SESSION_KEY);
                CACHE_STATE.active = true;
                CACHE_STATE.phase = 'starting';
            }
        } catch (e) { }
    }

    function readGlobalCacheSessions() {
        if (typeof GM_getValue !== 'function') return {};
        try {
            const obj = GM_getValue(CACHE_GLOBAL_KEY, {});
            return (obj && typeof obj === 'object') ? obj : {};
        } catch (e) {
            return {};
        }
    }

    function upsertGlobalCacheSession(info) {
        if (!CACHE_PAGE_KEY || typeof GM_setValue !== 'function') return;
        try {
            const map = readGlobalCacheSessions();
            map[CACHE_PAGE_KEY] = Object.assign({
                tabId: CACHE_TAB_ID,
                updatedAt: Date.now()
            }, info);
            GM_setValue(CACHE_GLOBAL_KEY, map);
        } catch (e) { }
    }

    function removeGlobalCacheSession(onlyIfOwner = true) {
        if (!CACHE_PAGE_KEY || typeof GM_setValue !== 'function') return;
        try {
            const map = readGlobalCacheSessions();
            const existing = map[CACHE_PAGE_KEY];
            if (!existing) return;
            if (onlyIfOwner && existing.tabId && existing.tabId !== CACHE_TAB_ID) return;
            delete map[CACHE_PAGE_KEY];
            GM_setValue(CACHE_GLOBAL_KEY, map);
        } catch (e) { }
    }

    // 跨标签页感知：用户复制标签页时提示本 URL 正在捕捉，防止重复启动
    function hydrateRemoteCacheSession() {
        if (!IS_TOP) return;
        if (CACHE_STATE.phase !== 'idle' || CACHE_STATE.active || CACHE_STATE.cacheId) {
            CACHE_STATE.remoteActive = false;
            CACHE_STATE.remoteBytes = 0;
            CACHE_STATE.remoteCacheId = '';
            return;
        }
        const map = readGlobalCacheSessions();
        const entry = map[CACHE_PAGE_KEY];
        if (!entry || entry.tabId === CACHE_TAB_ID) {
            CACHE_STATE.remoteActive = false;
            CACHE_STATE.remoteBytes = 0;
            CACHE_STATE.remoteCacheId = '';
            return;
        }
        const maxAgeMs = entry.phase === 'paused' ? (6 * 60 * 60 * 1000) : 15000;
        if ((Date.now() - (entry.updatedAt || 0)) > maxAgeMs) {
            removeGlobalCacheSession(false);
            CACHE_STATE.remoteActive = false;
            CACHE_STATE.remoteBytes = 0;
            CACHE_STATE.remoteCacheId = '';
            return;
        }
        CACHE_STATE.remoteActive = true;
        CACHE_STATE.remoteBytes = Number(entry.bytes) || 0;
        CACHE_STATE.remoteCacheId = String(entry.cacheId || '');
        renderCachePanel();
    }

    function syncCacheDiskBytes(val) {
        const n = Number(val);
        if (isFinite(n) && n >= 0) {
            CACHE_STATE.diskBytes = n;
        }
    }

    function stopRemoteCachePoll() {
        if (CACHE_STATE.remotePollTimer) {
            clearInterval(CACHE_STATE.remotePollTimer);
            CACHE_STATE.remotePollTimer = null;
        }
    }

    function pollRemoteCacheDiskBytes() {
        if (!IS_TOP || CACHE_STATE.phase !== 'idle' || !CACHE_STATE.remoteActive || !CACHE_STATE.remoteCacheId) return;
        const cid = CACHE_STATE.remoteCacheId;
        gmPostJson('/cache/poll', { cacheId: cid }, 1500).then(res => {
            if (CACHE_STATE.phase !== 'idle' || CACHE_STATE.remoteCacheId !== cid) return;
            if (res && res.exists === false) {
                stopRemoteCachePoll();
                return;
            }
            const db = Number(res && res.diskBytes);
            if (isFinite(db) && db >= 0 && db !== CACHE_STATE.remoteBytes) {
                CACHE_STATE.remoteBytes = db;
                renderCachePanel();
            }
        }).catch(() => { });
    }

    function startRemoteCachePoll() {
        stopRemoteCachePoll();
        if (!IS_TOP || !STATE.isPopupOpen || CACHE_STATE.phase !== 'idle' || !CACHE_STATE.remoteActive || !CACHE_STATE.remoteCacheId) return;
        pollRemoteCacheDiskBytes();
        CACHE_STATE.remotePollTimer = setInterval(() => {
            if (!STATE.isPopupOpen || CACHE_STATE.phase !== 'idle' || !CACHE_STATE.remoteActive || !CACHE_STATE.remoteCacheId) {
                stopRemoteCachePoll();
                return;
            }
            pollRemoteCacheDiskBytes();
        }, 2000);
    }

    if (IS_TOP && typeof GM_addValueChangeListener === 'function') {
        try {
            GM_addValueChangeListener(CACHE_GLOBAL_KEY, () => {
                if (CACHE_STATE.phase === 'idle') {
                    hydrateRemoteCacheSession();
                    renderCachePanel();
                }
            });
        } catch (e) { }
    }

    function getTotalCapturedMediaBytes() {
        let total = 0;
        for (let i = 0; i < CACHE_STATE.tracks.length; i++) {
            total += CACHE_STATE.tracks[i].mediaBytes || 0;
        }
        return total;
    }

    function formatCacheBytes(bytes) {
        const n = Number(bytes) || 0;
        if (n < 1024) return `${n}B`;
        if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)}KB`;
        if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)}MB`;
        return `${(n / 1024 / 1024 / 1024).toFixed(2)}GB`;
    }

    function sendDesktopNotify(title, body) {
        return gmPostJson('/notify', { title: String(title || '媒体猎手'), body: String(body || '') }, 3000).catch(() => { });
    }

    // 零拷贝偷窥前 8 字节，识别 fMP4 Init/Media 与 WebM EBML Header
    function detectMseSegmentKind(input, ext) {
        let len = 0;
        let view = null;
        if (input instanceof ArrayBuffer) {
            len = input.byteLength;
            view = new Uint8Array(input, 0, Math.min(8, len));
        } else if (ArrayBuffer.isView(input)) {
            len = input.byteLength;
            view = new Uint8Array(input.buffer, input.byteOffset, Math.min(8, len));
        } else {
            return 'media';
        }
        if (len < 4 || !view) return 'media';
        if (ext === 'webm') {
            if (view[0] === 0x1A && view[1] === 0x45 && view[2] === 0xDF && view[3] === 0xA3) {
                return 'init';
            }
            return 'media';
        }
        if (len >= 8) {
            const b4 = view[4], b5 = view[5], b6 = view[6], b7 = view[7];
            // ftyp 或 moov
            if ((b4 === 0x66 && b5 === 0x74 && b6 === 0x79 && b7 === 0x70) ||
                (b4 === 0x6D && b5 === 0x6F && b6 === 0x6F && b7 === 0x76)) {
                return 'init';
            }
            // styp / sidx / moof / mdat 均属媒体片段
            if ((b4 === 0x73 && b5 === 0x74 && b6 === 0x79 && b7 === 0x70) ||
                (b4 === 0x73 && b5 === 0x69 && b6 === 0x64 && b7 === 0x78) ||
                (b4 === 0x6D && b5 === 0x6F && b6 === 0x6F && b7 === 0x66) ||
                (b4 === 0x6D && b5 === 0x64 && b6 === 0x61 && b7 === 0x74)) {
                return 'media';
            }
        }
        return 'media';
    }

    // 计算轻量 FNV-1a 32 位指纹（length + 头32B + 中32B + 尾32B），O(1) 避免全量哈希
    function calcSegmentFingerprint(bytes) {
        let hash = 0x811c9dc5;
        const mix = (val) => {
            hash ^= val & 0xFF;
            hash = Math.imul(hash, 0x01000193) >>> 0;
        };
        const len = bytes.byteLength;
        mix(len); mix(len >>> 8); mix(len >>> 16); mix(len >>> 24);
        const sampleAt = (start) => {
            const end = Math.min(len, start + 32);
            for (let i = start; i < end; i++) mix(bytes[i]);
        };
        sampleAt(0);
        if (len > 96) sampleAt((len >>> 1) - 16);
        if (len > 32) sampleAt(len - 32);
        return `${len}:${hash.toString(16)}`;
    }

    function parseMseMime(mime) {
        const clean = String(mime || '').split(';')[0].trim().toLowerCase();
        const isAudio = clean.startsWith('audio/');
        let ext = isAudio ? 'm4a' : 'mp4';
        if (clean.includes('webm')) ext = 'webm';
        else if (clean.includes('ogg')) ext = 'ogg';
        return { kind: isAudio ? 'audio' : 'video', ext };
    }

    // 最小化后台保活：仅在活跃捕捉态临时伪装可见态 + 拦截 visibilitychange + 无声音频防降频冻结
    // 抗后台深度节流定时器：优先用 Blob Dedicated Web Worker，CSP 拦截或异常时自动无感回退原生 setInterval
    function createBgInterval(fn, ms) {
        const delay = Math.max(100, Number(ms) || 1000);
        const state = { worker: null, url: '', fallbackId: null, stopped: false };
        const fallbackToNative = () => {
            if (state.stopped || state.fallbackId !== null) return;
            if (state.worker) {
                try { state.worker.terminate(); } catch (e) { }
                state.worker = null;
            }
            if (state.url) {
                try { URL.revokeObjectURL(state.url); } catch (e) { }
                state.url = '';
            }
            state.fallbackId = setInterval(() => {
                if (!state.stopped) fn();
            }, delay);
        };
        try {
            if (typeof Worker === 'function' && typeof Blob === 'function' && typeof URL !== 'undefined' && URL && typeof URL.createObjectURL === 'function') {
                const code = `const t=setInterval(()=>postMessage(0),${delay});onmessage=e=>{if(e.data==='stop'){clearInterval(t);close();}};`;
                const blob = new Blob([code], { type: 'text/javascript' });
                state.url = URL.createObjectURL(blob);
                const worker = new Worker(state.url);
                worker.onmessage = () => { if (!state.stopped) fn(); };
                worker.onerror = () => fallbackToNative();
                state.worker = worker;
                return state;
            }
        } catch (e) { }
        fallbackToNative();
        return state;
    }

    function clearBgInterval(handle) {
        if (!handle) return;
        handle.stopped = true;
        if (handle.fallbackId !== null) {
            clearInterval(handle.fallbackId);
            handle.fallbackId = null;
        }
        if (handle.worker) {
            try { handle.worker.postMessage('stop'); } catch (e) { }
            try { handle.worker.terminate(); } catch (e) { }
            handle.worker = null;
        }
        if (handle.url) {
            try { URL.revokeObjectURL(handle.url); } catch (e) { }
            handle.url = '';
        }
    }

    let cacheKeepAliveInstalled = false;
    function installCacheKeepAliveGuards() {
        if (!IS_TOP || cacheKeepAliveInstalled) return;
        cacheKeepAliveInstalled = true;
        try {
            const doc = PAGE_WIN.document;
            const docProto = PAGE_WIN.Document && PAGE_WIN.Document.prototype;
            const origHiddenDesc = docProto ? Object.getOwnPropertyDescriptor(docProto, 'hidden') : null;
            const origVisDesc = docProto ? Object.getOwnPropertyDescriptor(docProto, 'visibilityState') : null;
            if (origHiddenDesc && typeof origHiddenDesc.get === 'function') {
                Object.defineProperty(doc, 'hidden', {
                    configurable: true,
                    get: exportToPage(function () {
                        if (CACHE_STATE.active && !CACHE_STATE.closing) return false;
                        return origHiddenDesc.get.call(this);
                    })
                });
            }
            if (origVisDesc && typeof origVisDesc.get === 'function') {
                Object.defineProperty(doc, 'visibilityState', {
                    configurable: true,
                    get: exportToPage(function () {
                        if (CACHE_STATE.active && !CACHE_STATE.closing) return 'visible';
                        return origVisDesc.get.call(this);
                    })
                });
            }
            // 仅在捕捉中拦截页面切后台事件，阻止播放器监听到最小化后自动暂停
            const blockVisEvent = exportToPage(function (e) {
                if (CACHE_STATE.active && !CACHE_STATE.closing && e && typeof e.stopImmediatePropagation === 'function') {
                    e.stopImmediatePropagation();
                }
            });
            doc.addEventListener('visibilitychange', blockVisEvent, true);
            doc.addEventListener('webkitvisibilitychange', blockVisEvent, true);

            // 若网页播放器在最小化期间偷偷调用 pause()，则带冷却自动恢复静音播放
            doc.addEventListener('pause', function (e) {
                if (!CACHE_STATE.active || CACHE_STATE.closing || CACHE_STATE.internalPausing) return;
                const v = e && e.target;
                if (!v || v.tagName !== 'VIDEO' || v.ended || v.readyState < 2) return;
                const now = Date.now();
                if (now - CACHE_STATE.lastAutoResumeAt < 400) return;
                CACHE_STATE.lastAutoResumeAt = now;
                setTimeout(() => {
                    if (!CACHE_STATE.active || CACHE_STATE.closing || CACHE_STATE.internalPausing || v.ended) return;
                    try {
                        v.muted = true;
                        v.playbackRate = CACHE_STATE.playbackRate;
                        const p = v.play();
                        if (p && typeof p.catch === 'function') p.catch(() => { });
                    } catch (err) { }
                }, 80);
            }, true);

            // 协同驱动贴尾推进：即使后台主线程定时器被降频，只要视频仍在播就能由 timeupdate 及时滑行
            doc.addEventListener('timeupdate', function (e) {
                if (!CACHE_STATE.active || CACHE_STATE.closing) return;
                const v = e && e.target;
                if (v && v.tagName === 'VIDEO') runTurboAdvanceStep();
            }, true);

            // 用户任意交互（点击/按键）时顺带唤醒挂起的无声保活 AudioContext，争取 Chromium 免降频豁免
            const resumeKeepAlive = () => {
                if (CACHE_STATE.active && !CACHE_STATE.closing && CACHE_STATE.keepAliveCtx && CACHE_STATE.keepAliveCtx.state === 'suspended') {
                    CACHE_STATE.keepAliveCtx.resume().catch(() => { });
                }
            };
            doc.addEventListener('pointerdown', resumeKeepAlive, true);
            doc.addEventListener('click', resumeKeepAlive, true);
            doc.addEventListener('keydown', resumeKeepAlive, true);
        } catch (e) { }
    }

    function startSilentKeepAliveAudio() {
        if (!IS_TOP || !CACHE_STATE.active || CACHE_STATE.closing) return;
        try {
            if (CACHE_STATE.keepAliveCtx) {
                if (CACHE_STATE.keepAliveCtx.state === 'suspended') {
                    CACHE_STATE.keepAliveCtx.resume().catch(() => { });
                }
                return;
            }
            const AudioCtx = PAGE_WIN.AudioContext || PAGE_WIN.webkitAudioContext;
            if (!AudioCtx) return;
            const ctx = new AudioCtx();
            const osc = ctx.createOscillator();
            const gain = ctx.createGain();
            osc.type = 'sine';
            osc.frequency.value = 30;
            // 极微弱 30Hz 非零增益（约 -66dB），人耳仍几乎不可闻，但更稳妥避开 Chromium 静音判别阈值
            gain.gain.value = 0.0005;
            osc.connect(gain);
            gain.connect(ctx.destination);
            osc.start();
            CACHE_STATE.keepAliveCtx = ctx;
            CACHE_STATE.keepAliveOsc = osc;
            if (ctx.state === 'suspended') ctx.resume().catch(() => { });
        } catch (e) { }
    }

    function stopSilentKeepAliveAudio() {
        try {
            if (CACHE_STATE.keepAliveOsc) {
                try { CACHE_STATE.keepAliveOsc.stop(); } catch (e) { }
                try { CACHE_STATE.keepAliveOsc.disconnect(); } catch (e) { }
                CACHE_STATE.keepAliveOsc = null;
            }
            if (CACHE_STATE.keepAliveCtx) {
                try { CACHE_STATE.keepAliveCtx.close().catch(() => { }); } catch (e) { }
                CACHE_STATE.keepAliveCtx = null;
            }
        } catch (e) { }
    }

    installCacheKeepAliveGuards();

    function stopCaptureTimers() {
        stopSeekGuard();
        stopCacheFlushTimer();
        stopProgressTimer();
        stopTurboAdvance();
        stopSilentKeepAliveAudio();
        if (CACHE_STATE.autoMergeTimer) {
            clearTimeout(CACHE_STATE.autoMergeTimer);
            CACHE_STATE.autoMergeTimer = null;
        }
        if (CACHE_STATE.detectTimer) {
            clearTimeout(CACHE_STATE.detectTimer);
            CACHE_STATE.detectTimer = null;
        }
        if (CACHE_STATE.directCheckTimer) {
            clearInterval(CACHE_STATE.directCheckTimer);
            CACHE_STATE.directCheckTimer = null;
        }
        if (CACHE_STATE.phaseTimer) {
            clearTimeout(CACHE_STATE.phaseTimer);
            CACHE_STATE.phaseTimer = null;
        }
    }

    // 记录并还原捕捉前视频的静音状态，避免暂停/保存后误改用户偏好
    const VIDEO_ORIG_MUTED = new WeakMap();

    function muteAndSpeedVideo(v) {
        if (!v) return;
        if (!VIDEO_ORIG_MUTED.has(v)) {
            VIDEO_ORIG_MUTED.set(v, Boolean(v.muted));
        }
        v.defaultMuted = true;
        v.muted = true;
        v.setAttribute('muted', '');
        if (v.playbackRate !== CACHE_STATE.playbackRate) {
            v.playbackRate = CACHE_STATE.playbackRate;
        }
    }

    function restoreVideosOnPauseOrStop() {
        try {
            document.querySelectorAll('video').forEach(v => {
                try {
                    v.pause();
                    v.playbackRate = 1;
                    if (VIDEO_ORIG_MUTED.has(v)) {
                        const wasMuted = VIDEO_ORIG_MUTED.get(v);
                        v.muted = wasMuted;
                        if (!wasMuted) v.removeAttribute('muted');
                    }
                } catch (e) { }
            });
        } catch (e) { }
    }

    // 活跃捕捉态顶部轻提示浮条（单向三态：准备中 → 待手动点击 → 正在缓存捕捉，不拦截点击）
    const CAPTURE_BANNER_PREPARING_TEXT = '● 正在准备缓存捕捉，请稍候...';
    const CAPTURE_BANNER_DEFAULT_TEXT = '● 正在缓存捕捉（静音极速）· 请勿拖动进度条以防画面丢失，可复制新标签页观看';
    function updateCaptureNoticeBannerText(text) {
        try {
            const host = document.getElementById('mh-capture-banner-host');
            const pill = host && host.shadowRoot ? host.shadowRoot.querySelector('div') : null;
            if (pill) pill.textContent = String(text || CAPTURE_BANNER_DEFAULT_TEXT);
        } catch (e) { }
    }
    function showCaptureNoticeBanner(initialText) {
        if (!IS_TOP) return;
        const msg = String(initialText || CAPTURE_BANNER_DEFAULT_TEXT);
        const mount = () => {
            if (!CACHE_STATE.active || CACHE_STATE.closing) return;
            const exist = document.getElementById('mh-capture-banner-host');
            if (exist) {
                updateCaptureNoticeBannerText(msg);
                return;
            }
            if (!document.body) return;
            const host = document.createElement('div');
            host.id = 'mh-capture-banner-host';
            host.style.cssText = 'all:initial;position:fixed;top:12px;left:50%;transform:translateX(-50%);z-index:2147483647;pointer-events:none;';
            const sr = host.attachShadow({ mode: 'open' });
            const pill = document.createElement('div');
            pill.style.cssText = 'font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif;font-size:12px;color:#fff;background:rgba(45,33,183,0.9);padding:6px 14px;border-radius:999px;box-shadow:0 4px 12px rgba(0,0,0,0.22);display:flex;align-items:center;gap:6px;white-space:nowrap;';
            pill.textContent = msg;
            sr.appendChild(pill);
            document.body.appendChild(host);
        };
        if (document.body) mount();
        else document.addEventListener('DOMContentLoaded', mount, { once: true });
    }

    function removeCaptureNoticeBanner() {
        try {
            const host = document.getElementById('mh-capture-banner-host');
            if (host && host.parentNode) host.parentNode.removeChild(host);
        } catch (e) { }
    }

    // 收集顶层及所有可访问的同源 iframe 文档（顺便确保挂钩同源 iframe MSE）
    function getCaptureSearchDocs() {
        const docs = [document];
        if (!IS_TOP) return docs;
        try {
            const frames = document.querySelectorAll('iframe');
            for (let i = 0; i < frames.length; i++) {
                try {
                    const cw = frames[i].contentWindow;
                    if (cw && cw.document) {
                        hookMsWindow(cw);
                        docs.push(cw.document);
                    }
                } catch (e) { }
            }
        } catch (e) { }
        return docs;
    }

    function showManualPlayHint() {
        if (!CACHE_STATE.active || CACHE_STATE.closing || CACHE_STATE.sessionOpened || CACHE_STATE.tracks.length > 0) return;
        updateCaptureNoticeBannerText('● 请手动点击一次视频播放，开始后将自动静音捕捉');
        if (!CACHE_STATE.message) {
            CACHE_STATE.message = '待点播';
            CACHE_STATE.messageType = '';
            scheduleCacheUiUpdate();
        }
    }

    // 常见播放器播放按钮精确选择器（自定义无语义播放壳交由下方覆盖层冒泡兜底）
    const AUTO_PLAY_SELECTORS = [
        '.dplayer-play-icon', '.art-icon-play', '.art-state',
        '.vjs-big-play-button', '.xgplayer-start', '.jw-icon-display',
        '.plyr__control--overlaid', '.bpx-player-ctrl-play',
        '.shaka-play-button', '.shaka-small-play-button', '.vjs-play-control',
        '.plyr__control[data-plyr="play"]'
    ];

    function tryClickAutoPlayButton(docs) {
        const searchDocs = docs || getCaptureSearchDocs();
        for (let d = 0; d < searchDocs.length; d++) {
            const doc = searchDocs[d];
            for (let i = 0; i < AUTO_PLAY_SELECTORS.length; i++) {
                let nodes = null;
                try { nodes = doc.querySelectorAll(AUTO_PLAY_SELECTORS[i]); } catch (e) { continue; }
                for (let j = 0; j < nodes.length; j++) {
                    const el = nodes[j];
                    if (!el || typeof el.click !== 'function') continue;
                    if (String(el.tagName || '').toUpperCase() === 'A') continue;
                    if ((el.offsetWidth || 0) < 20 && (el.offsetHeight || 0) < 20) continue;
                    try { el.click(); return true; } catch (e) { }
                }
            }
        }
        // 精准兜底：所有按钮选择器均未命中且尚未收到正片字节时，唤醒已挂载 blob: src 且 readyState===0 的可见 <video>；
        // 若播放器上方覆盖了无语义播放壳（如 .rv-player 内 z-index:8 的 SVG 遮罩层），优先向容器内中心元素派发冒泡 click（兼容 SVGElement）
        if (getTotalCapturedMediaBytes() === 0) {
            for (let d = 0; d < searchDocs.length; d++) {
                const doc = searchDocs[d];
                const win = doc.defaultView || window;
                let videos = [];
                try { videos = doc.querySelectorAll('video'); } catch (e) { continue; }
                for (let i = 0; i < videos.length; i++) {
                    const v = videos[i];
                    if (!v || typeof v.getBoundingClientRect !== 'function') continue;
                    const s = String(v.currentSrc || v.src || '');
                    // 仅按 blob: 与 readyState===0 过滤，避免浏览器/播放器假播放态（paused=false, waiting）挡死覆盖层点击
                    if (!/^blob:/i.test(s) || v.readyState !== 0) continue;
                    const rect = v.getBoundingClientRect();
                    if (rect.width < 20 || rect.height < 20) continue;
                    let target = null;
                    const cx = rect.left + rect.width / 2;
                    const cy = rect.top + rect.height / 2;
                    const vw = win.innerWidth || (doc.documentElement && doc.documentElement.clientWidth) || 0;
                    const vh = win.innerHeight || (doc.documentElement && doc.documentElement.clientHeight) || 0;
                    if (typeof doc.elementFromPoint === 'function' && cx >= 0 && cy >= 0 && cx <= vw && cy <= vh) {
                        const topEl = doc.elementFromPoint(cx, cy);
                        if (topEl) {
                            // 排除 MediaHunter 自身 UI 与带 href 的外链，避免误点弹窗或跳转广告
                            const isSelfUi = topEl.closest && topEl.closest('#mh-shadow-host, #mh-capture-banner-host');
                            const isLink = topEl.closest && topEl.closest('a[href]');
                            if (isSelfUi || isLink) continue;
                            const p1 = v.parentElement;
                            const p2 = (p1 && p1.parentElement && p1.parentElement !== doc.body && p1.parentElement !== doc.documentElement) ? p1.parentElement : null;
                            const insidePlayer = topEl === v || (p1 && p1.contains && p1.contains(topEl)) || (p2 && p2.contains && p2.contains(topEl));
                            if (insidePlayer) target = topEl;
                        }
                    }
                    if (!target) target = v;
                    // 若无覆盖层（直接命中 video 本身）且已处于非暂停加载态，则跳过避免 toggle 暂停
                    if (target === v && !v.paused) continue;
                    try {
                        // 切勿传入 view：Tampermonkey 沙箱 window 为 Proxy，传入会触发 Failed to convert value to 'Window'
                        const MouseEvt = (typeof MouseEvent === 'function') ? MouseEvent : win.MouseEvent;
                        target.dispatchEvent(new MouseEvt('click', { bubbles: true, cancelable: true }));
                        return true;
                    } catch (e) { }
                }
            }
        }
        return false;
    }

    // 选中主正片 <video>（优先长时长与大画面），避免隐藏小广告视频干扰单次清零
    function pickMainVideoForSeekGuard(docs) {
        const searchDocs = docs || getCaptureSearchDocs();
        let best = null;
        let bestScore = -1;
        for (let d = 0; d < searchDocs.length; d++) {
            let videos = [];
            try { videos = searchDocs[d].querySelectorAll('video'); } catch (e) { continue; }
            for (let i = 0; i < videos.length; i++) {
                const v = videos[i];
                if (!v || v.readyState < 1 || !isFinite(v.currentTime)) continue;
                const area = (v.videoWidth || 0) * (v.videoHeight || 0);
                const durBonus = (isFinite(v.duration) && v.duration > 30) ? 100000000 : 0;
                const score = durBonus + area;
                if (score > bestScore) {
                    bestScore = score;
                    best = v;
                }
            }
        }
        return best;
    }

    // 起播仅执行一次进度清零；readyState===0 时不抢先调 v.play() 制造假播放死锁，交由按钮/覆盖层点击触发拉流
    function runSeekGuardStep() {
        try {
            const docs = getCaptureSearchDocs();
            let hasAnyVideo = false;
            let anyReallyPlaying = false;
            for (let d = 0; d < docs.length; d++) {
                let videos = [];
                try { videos = docs[d].querySelectorAll('video'); } catch (e) { continue; }
                for (let i = 0; i < videos.length; i++) {
                    const v = videos[i];
                    if (!v) continue;
                    hasAnyVideo = true;
                    try {
                        muteAndSpeedVideo(v);
                        v.autoplay = true;
                        // 仅对已加载元数据/缓冲（readyState>=1）的视频调 play()，避免空壳视频同步置 paused=false 进 waiting 死锁
                        if (v.readyState >= 1) {
                            if (v.paused && typeof v.play === 'function') {
                                const p = v.play();
                                if (p && typeof p.catch === 'function') {
                                    p.catch((err) => {
                                        const waitedMs = CACHE_STATE.seekGuardStartedAt > 0 ? (Date.now() - CACHE_STATE.seekGuardStartedAt) : 0;
                                        if (err && err.name === 'NotAllowedError' &&
                                            (CACHE_STATE.autoPlayClickAttempts >= 5 || (CACHE_STATE.autoPlayClickAttempts === 0 && waitedMs >= 15000))) {
                                            showManualPlayHint();
                                        }
                                    });
                                }
                            } else if (!v.paused) {
                                anyReallyPlaying = true;
                            }
                        }
                    } catch (e) { }
                }
            }

            // 单次清零：仅在首次看到有效主正片时执行一次，后续播什么录什么
            if (!CACHE_STATE.seekGuardDone) {
                const mainVideo = pickMainVideoForSeekGuard(docs);
                if (mainVideo) {
                    CACHE_STATE.seekGuardDone = true;
                    if (mainVideo.currentTime > 1) {
                        try { mainVideo.currentTime = 0; } catch (e) { }
                    }
                    // 清零完成后留 3s 短缓冲再交由贴尾推进接管
                    CACHE_STATE.turboReadyAt = Date.now() + 3000;
                }
            }

            // 自动点播重试与状态驱动手动提示：删除盲倒计时后，仅在 5 次试完满 2s 或始终无目标满 15s 时才提示手动点击
            const now = Date.now();
            const mediaStarted = getTotalCapturedMediaBytes() > 0;
            const elapsedMs = CACHE_STATE.seekGuardStartedAt > 0 ? (now - CACHE_STATE.seekGuardStartedAt) : 0;
            const autoClickExhausted = CACHE_STATE.autoPlayClickAttempts >= 5 && (now - CACHE_STATE.lastAutoPlayClickAt) >= 2000;
            const noClickTargetTimedOut = CACHE_STATE.autoPlayClickAttempts === 0 && elapsedMs >= 15000;
            let clickedThisTick = false;
            if (!mediaStarted && (!hasAnyVideo || !anyReallyPlaying) &&
                CACHE_STATE.autoPlayClickAttempts < 5 && (now - CACHE_STATE.lastAutoPlayClickAt) >= 2000) {
                if (tryClickAutoPlayButton(docs)) {
                    CACHE_STATE.lastAutoPlayClickAt = now;
                    CACHE_STATE.autoPlayClickAttempts++;
                    clickedThisTick = true;
                }
            }
            if (!clickedThisTick && !mediaStarted && !anyReallyPlaying && !CACHE_STATE.sessionOpened &&
                CACHE_STATE.tracks.length === 0 && (autoClickExhausted || noClickTargetTimedOut)) {
                showManualPlayHint();
            }

            // 仅在单次清零完成且（已收到正片字节或已耗尽真实点击重试次数）时停止守卫定时器
            if (CACHE_STATE.seekGuardDone && (mediaStarted || CACHE_STATE.autoPlayClickAttempts >= 5)) {
                stopSeekGuard();
            }
        } catch (e) { }
    }

    function startSeekGuard() {
        const now = Date.now();
        CACHE_STATE.seekGuardStartedAt = now;
        CACHE_STATE.seekGuardUntil = now + 20000;
        CACHE_STATE.seekGuardDone = false;
        CACHE_STATE.autoPlayClickAttempts = 0;
        CACHE_STATE.lastAutoPlayClickAt = 0;
        CACHE_STATE.turboReadyAt = Date.now() + 3000;
        if (CACHE_STATE.seekGuardTimer) clearInterval(CACHE_STATE.seekGuardTimer);
        CACHE_STATE.seekGuardTimer = setInterval(() => {
            const mediaStarted = getTotalCapturedMediaBytes() > 0;
            const guardFinished = CACHE_STATE.seekGuardDone && (mediaStarted || CACHE_STATE.autoPlayClickAttempts >= 5);
            if (!CACHE_STATE.active || CACHE_STATE.closing || guardFinished || Date.now() > CACHE_STATE.seekGuardUntil) {
                stopSeekGuard();
                return;
            }
            runSeekGuardStep();
        }, 400);
    }

    function stopSeekGuard() {
        CACHE_STATE.seekGuardUntil = 0;
        if (CACHE_STATE.seekGuardTimer) {
            clearInterval(CACHE_STATE.seekGuardTimer);
            CACHE_STATE.seekGuardTimer = null;
        }
    }

    // 极速贴尾推进：起播清零后留 3s 短缓冲接管，仅在包含 currentTime 的连续缓冲区间内贴尾滑行
    function runTurboAdvanceStep() {
        if (!CACHE_STATE.active || CACHE_STATE.closing) return;
        if (Date.now() < (CACHE_STATE.turboReadyAt || 0)) return;
        const now = Date.now();
        if (now - CACHE_STATE.lastTurboAdvanceAt < CACHE_TURBO_COOLDOWN_MS) return;

        try {
            const videos = document.querySelectorAll('video');
            for (let i = 0; i < videos.length; i++) {
                const v = videos[i];
                if (!v || v.ended || !isFinite(v.currentTime) || !v.buffered || v.buffered.length === 0) continue;
                try {
                    muteAndSpeedVideo(v);
                    if (v.paused && typeof v.play === 'function') {
                        const p = v.play();
                        if (p && typeof p.catch === 'function') p.catch(() => { });
                    }
                    const range = findContainingBufferedRange(v.buffered, v.currentTime);
                    if (!range) continue;
                    const ahead = range.end - v.currentTime;
                    if (ahead <= CACHE_TURBO_TRIGGER_AHEAD_SEC) continue;
                    let target = Math.max(v.currentTime + 1, range.end - CACHE_TURBO_KEEP_OVERLAP_SEC);
                    if (isFinite(v.duration) && v.duration > 1) {
                        target = Math.min(target, v.duration - 0.5);
                    }
                    if (target > v.currentTime + 0.8) {
                        v.currentTime = target;
                        CACHE_STATE.lastTurboAdvanceAt = now;
                        break;
                    }
                } catch (e) { }
            }
        } catch (e) { }
    }

    function startTurboAdvance() {
        if (CACHE_STATE.turboTimer) return;
        CACHE_STATE.turboTimer = createBgInterval(runTurboAdvanceStep, CACHE_TURBO_INTERVAL_MS);
    }

    function stopTurboAdvance() {
        if (CACHE_STATE.turboTimer) {
            clearBgInterval(CACHE_STATE.turboTimer);
            CACHE_STATE.turboTimer = null;
        }
    }

    function startProgressTimer() {
        if (CACHE_STATE.progressTimer) return;
        CACHE_STATE.progressTimer = setInterval(() => {
            if (!CACHE_STATE.active || CACHE_STATE.closing) return;
            // 持续保活静音、目标倍速、播放状态与无声音频上下文，防止最小化期间被暂停或重置回 1X
            if (CACHE_STATE.keepAliveCtx && CACHE_STATE.keepAliveCtx.state === 'suspended') {
                CACHE_STATE.keepAliveCtx.resume().catch(() => { });
            }
            try {
                document.querySelectorAll('video').forEach(v => {
                    try {
                        if (!v.muted) v.muted = true;
                        if (v.playbackRate !== CACHE_STATE.playbackRate) v.playbackRate = CACHE_STATE.playbackRate;
                        if (v.paused && !CACHE_STATE.internalPausing && !v.ended && v.readyState >= 2 && typeof v.play === 'function') {
                            const p = v.play();
                            if (p && typeof p.catch === 'function') p.catch(() => { });
                        }
                    } catch (e) { }
                });
            } catch (e) { }
            upsertGlobalCacheSession({
                cacheId: CACHE_STATE.cacheId,
                phase: CACHE_STATE.phase === 'starting' ? 'starting' : 'capturing',
                bytes: CACHE_STATE.diskBytes,
                trackCount: CACHE_STATE.tracks.length
            });
            scheduleCacheUiUpdate();
        }, 1500);
    }

    function stopProgressTimer() {
        if (CACHE_STATE.progressTimer) {
            clearInterval(CACHE_STATE.progressTimer);
            CACHE_STATE.progressTimer = null;
        }
    }

    function createCacheTrack(kind, mime, ext, mseRef) {
        const prefix = kind === 'audio' ? 'a' : 'v';
        const idx = CACHE_STATE.trackSeqCounter[prefix]++;
        const id = `${prefix}_${idx}`;
        const track = {
            id,
            kind,
            mime: String(mime || ''),
            ext,
            mseRef,
            initSegment: null,
            initHash: '',
            initSent: false,
            pendingReset: false,
            pendingChunks: [],
            pendingBytes: 0,
            seq: 0,
            mediaBytes: 0,
            dedupSet: new Set(),
            dedupRing: [],
            ended: false
        };
        CACHE_STATE.tracks.push(track);
        autoSelectBestCacheTracks();
        scheduleCacheUiUpdate();
        updateButtonVisibility();
        return track;
    }

    function autoSelectBestCacheTracks() {
        const videos = CACHE_STATE.tracks.filter(t => t.kind === 'video');
        const audios = CACHE_STATE.tracks.filter(t => t.kind === 'audio');
        if (videos.length > 0 && (!CACHE_STATE.selectedVideoId || !videos.some(t => t.id === CACHE_STATE.selectedVideoId))) {
            videos.sort((a, b) => (b.mediaBytes - a.mediaBytes) || (a.id < b.id ? -1 : 1));
            CACHE_STATE.selectedVideoId = videos[0].id;
        }
        if (audios.length > 0 && (!CACHE_STATE.selectedAudioId || !audios.some(t => t.id === CACHE_STATE.selectedAudioId))) {
            audios.sort((a, b) => (b.mediaBytes - a.mediaBytes) || (a.id < b.id ? -1 : 1));
            CACHE_STATE.selectedAudioId = audios[0].id;
        }
    }

    function resetTrackRuntimeStats() {
        CACHE_STATE.tracks.forEach(t => {
            t.initSent = false;
            t.pendingReset = false;
            t.pendingChunks = [];
            t.pendingBytes = 0;
            t.seq = 0;
            t.mediaBytes = 0;
            t.dedupSet.clear();
            t.dedupRing = [];
            t.ended = false;
        });
    }

    function scheduleCacheUiUpdate() {
        if (!IS_TOP || !STATE.isPopupOpen || CACHE_STATE.uiDirtyTimer) return;
        CACHE_STATE.uiDirtyTimer = setTimeout(() => {
            CACHE_STATE.uiDirtyTimer = null;
            renderCachePanel();
        }, 250);
    }

    function gmPostJson(endpoint, bodyObj, timeoutMs = 5000) {
        return new Promise((resolve, reject) => {
            GM_xmlhttpRequest({
                method: 'POST',
                url: `${CACHE_API_BASE}${endpoint}`,
                timeout: timeoutMs,
                headers: { 'Content-Type': 'application/json' },
                data: JSON.stringify(bodyObj || {}),
                onload: (res) => {
                    if (res.status >= 200 && res.status < 300) {
                        try { resolve(JSON.parse(res.responseText || '{}')); }
                        catch (e) { resolve({}); }
                    } else {
                        reject(new Error(`HTTP ${res.status}`));
                    }
                },
                onerror: () => reject(new Error('network_error')),
                ontimeout: () => reject(new Error('timeout'))
            });
        });
    }

    function gmPostBinary(endpoint, blob, headersObj, timeoutMs = 15000) {
        return new Promise((resolve, reject) => {
            GM_xmlhttpRequest({
                method: 'POST',
                url: `${CACHE_API_BASE}${endpoint}`,
                timeout: timeoutMs,
                headers: headersObj,
                data: blob,
                onload: (res) => {
                    if (res.status >= 200 && res.status < 300) resolve(res);
                    else reject(new Error(`HTTP ${res.status}`));
                },
                onerror: () => reject(new Error('network_error')),
                ontimeout: () => reject(new Error('timeout'))
            });
        });
    }

    function handleCacheServerUnavailable() {
        CACHE_STATE.active = false;
        CACHE_STATE.closing = true;
        CACHE_STATE.internalPausing = true;
        CACHE_STATE.phase = 'idle';
        CACHE_STATE.sessionOpened = false;
        CACHE_STATE.serverUnreachable = true;
        CACHE_STATE.diskBytes = 0;
        CACHE_STATE.cacheId = '';
        CACHE_STATE.openingPromise = null;
        stopCaptureTimers();
        removeCaptureNoticeBanner();
        restoreVideosOnPauseOrStop();
        removeGlobalCacheSession(true);
        CACHE_STATE.tracks.forEach(t => {
            t.pendingChunks = [];
            t.pendingBytes = 0;
            t.initSent = false;
        });
        CACHE_STATE.message = '请先启动本地服务';
        CACHE_STATE.messageType = 'err';
        scheduleCacheUiUpdate();
    }

    function ensureCacheSessionOpen() {
        if (CACHE_STATE.cacheId) return Promise.resolve(CACHE_STATE.cacheId);
        if (CACHE_STATE.closing) return Promise.reject(new Error('cache_closing'));
        if (CACHE_STATE.openingPromise) return CACHE_STATE.openingPromise;

        const safeTitle = sanitizeTitle(document.title || window.location.hostname, '未命名缓存视频', false);

        CACHE_STATE.openingPromise = gmPostJson('/cache/open', { title: safeTitle }, 4000)
            .then(data => {
                if (!data || !data.cacheId) throw new Error('missing cacheId');
                CACHE_STATE.cacheId = String(data.cacheId);
                CACHE_STATE.serverUnreachable = false;
                CACHE_STATE.openingPromise = null;
                return CACHE_STATE.cacheId;
            })
            .catch(err => {
                CACHE_STATE.openingPromise = null;
                handleCacheServerUnavailable();
                throw err;
            });
        return CACHE_STATE.openingPromise;
    }

    function handleCacheMergedByToast() {
        CACHE_STATE.active = false;
        CACHE_STATE.closing = true;
        CACHE_STATE.internalPausing = true;
        CACHE_STATE.phase = 'idle';
        CACHE_STATE.sessionOpened = false;
        stopCaptureTimers();
        removeCaptureNoticeBanner();
        restoreVideosOnPauseOrStop();
        removeGlobalCacheSession(true);
        CACHE_STATE.diskBytes = 0;
        CACHE_STATE.cacheId = '';
        CACHE_STATE.openingPromise = null;
        resetTrackRuntimeStats();
        CACHE_STATE.message = '已由系统通知保存';
        CACHE_STATE.messageType = 'ok';
        scheduleCacheUiUpdate();
    }

    function enqueueTrackFlush(track, force = false) {
        if (!track || track.pendingBytes <= 0) return Promise.resolve();
        if (!force && track.pendingBytes < CACHE_FLUSH_BYTES) return Promise.resolve();

        const chunksToSend = track.pendingChunks;
        const resetFlag = track.pendingReset ? '1' : '0';
        const seqNum = track.seq++;
        track.pendingChunks = [];
        track.pendingBytes = 0;
        track.pendingReset = false;

        CACHE_STATE.uploadChain = CACHE_STATE.uploadChain.then(async () => {
            // closing 锁：若已无 cacheId 且处于关闭期，直接拦截防止残留上传触发幽灵 0B 通知
            if (!CACHE_STATE.cacheId && (CACHE_STATE.serverUnreachable || CACHE_STATE.closing)) return;
            const cacheId = await ensureCacheSessionOpen();
            if (!cacheId) return;
            const blob = new Blob(chunksToSend, { type: 'application/octet-stream' });
            const chunkRes = await gmPostBinary('/cache/chunk', blob, {
                'Content-Type': 'application/octet-stream',
                'X-Cache-Id': cacheId,
                'X-Track-Id': track.id,
                'X-Track-Ext': track.ext,
                'X-Seq': String(seqNum),
                'X-Reset': resetFlag
            });
            try {
                const payload = JSON.parse((chunkRes && chunkRes.responseText) || '{}');
                if (payload && payload.diskBytes !== undefined) {
                    syncCacheDiskBytes(payload.diskBytes);
                    scheduleCacheUiUpdate();
                }
                // 通知中心触发合并时，跳出当前 uploadChain tick 再调 saveAndMergeCache，防止 Promise 自等待死锁
                if (payload && payload.mergeRequested && CACHE_STATE.active && !CACHE_STATE.closing) {
                    setTimeout(() => {
                        if (CACHE_STATE.active && !CACHE_STATE.closing) saveAndMergeCache(false);
                    }, 0);
                }
            } catch (e) { }
        }).catch((err) => {
            if (err && String(err.message) === 'cache_closing') return;
            // 若后端返回 404，说明用户已在 Win11 通知中心点击「保存合并」或会话已结束
            if (err && String(err.message) === 'HTTP 404' && CACHE_STATE.cacheId) {
                handleCacheMergedByToast();
                return;
            }
            if (!CACHE_STATE.serverUnreachable && !CACHE_STATE.closing) {
                handleCacheServerUnavailable();
            }
        });
        return CACHE_STATE.uploadChain;
    }

    function flushAllCacheTracks(force = false) {
        CACHE_STATE.tracks.forEach(t => {
            if (t.pendingBytes > 0) enqueueTrackFlush(t, force);
        });
        return CACHE_STATE.uploadChain;
    }

    function startCacheFlushTimer() {
        if (CACHE_STATE.flushTimer) return;
        CACHE_STATE.flushTimer = createBgInterval(() => {
            if (!CACHE_STATE.active || CACHE_STATE.closing) return;
            const hasPending = CACHE_STATE.tracks.some(t => t.pendingBytes > 0);
            if (hasPending) {
                flushAllCacheTracks(true);
            } else if (CACHE_STATE.cacheId) {
                // 无待发分片时轻量轮询 /cache/poll，确保及时响应通知栏「保存合并」并回写 merge.ready
                const cid = CACHE_STATE.cacheId;
                gmPostJson('/cache/poll', { cacheId: cid }, 1500).then(res => {
                    if (!CACHE_STATE.active || CACHE_STATE.closing || CACHE_STATE.cacheId !== cid) return;
                    if (res && res.exists === false) handleCacheMergedByToast();
                    else {
                        if (res && res.diskBytes !== undefined) {
                            syncCacheDiskBytes(res.diskBytes);
                            upsertGlobalCacheSession({
                                cacheId: cid,
                                phase: CACHE_STATE.phase === 'starting' ? 'starting' : 'capturing',
                                bytes: CACHE_STATE.diskBytes,
                                trackCount: CACHE_STATE.tracks.length
                            });
                            scheduleCacheUiUpdate();
                        }
                        if (res && res.mergeRequested) saveAndMergeCache(false);
                    }
                }).catch(() => { });
            }
        }, CACHE_FLUSH_INTERVAL_MS);
    }

    function stopCacheFlushTimer() {
        if (CACHE_STATE.flushTimer) {
            clearBgInterval(CACHE_STATE.flushTimer);
            CACHE_STATE.flushTimer = null;
        }
    }

    // 开启捕捉时，将已有轨道的 Init Segment 补入待发送队列（seq=0），保证也有合法文件头
    function seedInitSegments() {
        CACHE_STATE.tracks.forEach(t => {
            if (t.initSegment && !t.initSent) {
                t.pendingChunks.unshift(t.initSegment);
                t.pendingBytes += t.initSegment.byteLength;
                t.initSent = true;
            }
        });
    }

    // 一键默认启动：先呈现「刷新中」视觉反馈，再刷新当前页并以极速静音从头捕捉
    function startCacheByReload() {
        if (CACHE_STATE.phase === 'reloading') return;
        if (CACHE_STATE.remoteActive && CACHE_STATE.phase === 'idle') return;
        try {
            window.sessionStorage.setItem(CACHE_AUTOSTART_SESSION_KEY, '1');
        } catch (e) { }
        CACHE_STATE.phase = 'reloading';
        CACHE_STATE.message = '正在刷新...';
        CACHE_STATE.messageType = '';
        renderCachePanel();
        setTimeout(() => {
            window.location.reload();
        }, 80);
    }

    async function openCacheSessionAndBegin() {
        if (CACHE_STATE.sessionOpened || CACHE_STATE.closing) return;
        CACHE_STATE.sessionOpened = true;
        CACHE_STATE.closing = false;
        CACHE_STATE.internalPausing = false;
        if (CACHE_STATE.detectTimer) {
            clearTimeout(CACHE_STATE.detectTimer);
            CACHE_STATE.detectTimer = null;
        }
        if (CACHE_STATE.directCheckTimer) {
            clearInterval(CACHE_STATE.directCheckTimer);
            CACHE_STATE.directCheckTimer = null;
        }
        try {
            const cid = await ensureCacheSessionOpen();
            CACHE_STATE.phase = 'starting';
            CACHE_STATE.message = '';
            CACHE_STATE.messageType = '';
            startSilentKeepAliveAudio();
            showCaptureNoticeBanner(CAPTURE_BANNER_DEFAULT_TEXT);
            startCacheFlushTimer();
            seedInitSegments();
            flushAllCacheTracks(true);
            startProgressTimer();
            startTurboAdvance();
            upsertGlobalCacheSession({
                cacheId: cid,
                phase: 'starting',
                bytes: CACHE_STATE.diskBytes,
                trackCount: CACHE_STATE.tracks.length
            });
            scheduleCacheUiUpdate();
            // 按钮先短暂显示「捕获中」，再切换为可点击的「暂停」
            if (CACHE_STATE.phaseTimer) clearTimeout(CACHE_STATE.phaseTimer);
            CACHE_STATE.phaseTimer = setTimeout(() => {
                CACHE_STATE.phaseTimer = null;
                if (CACHE_STATE.active && !CACHE_STATE.closing && CACHE_STATE.phase === 'starting') {
                    CACHE_STATE.phase = 'capturing';
                    upsertGlobalCacheSession({
                        cacheId: CACHE_STATE.cacheId,
                        phase: 'capturing',
                        bytes: CACHE_STATE.diskBytes,
                        trackCount: CACHE_STATE.tracks.length
                    });
                    renderCachePanel();
                }
            }, 800);
        } catch (e) {
            // ensureCacheSessionOpen 已处理 handleCacheServerUnavailable
        }
    }

    // 判定当前页面是否正播放非 MSE 直链视频（排除 duration <= 20s 的短贴片广告）
    function inspectMseDirectState() {
        const videoInfo = [];
        let hasHttpDirect = false;
        let hasReadyLongHttpDirect = false;
        let hasBlobVideo = false;
        try {
            document.querySelectorAll('video').forEach(v => {
                const s = String(v.currentSrc || v.src || '');
                if (/^blob:/i.test(s)) {
                    hasBlobVideo = true;
                } else if (/^https?:/i.test(s)) {
                    hasHttpDirect = true;
                    const dur = v.duration;
                    const isLongOrUnknown = (!isFinite(dur) || dur <= 0 || dur > 20);
                    if (v.readyState >= 2 && isLongOrUnknown) {
                        hasReadyLongHttpDirect = true;
                    }
                }
                videoInfo.push({ srcPrefix: s.slice(0, 60), readyState: v.readyState, paused: v.paused });
            });
        } catch (e) { }
        return { videoInfo, hasHttpDirect, hasReadyLongHttpDirect, hasBlobVideo };
    }

    async function finishCacheDetectFailure(forceDirectHint = false) {
        if (CACHE_STATE.sessionOpened || CACHE_STATE.closing) return;
        scanSameOriginIframesForMse();
        const st = inspectMseDirectState();
        let crossFrames = 0;
        let sameFrames = 0;
        try {
            document.querySelectorAll('iframe').forEach(fr => {
                try { if (fr.contentWindow && fr.contentWindow.document) sameFrames++; }
                catch (e) { crossFrames++; }
            });
        } catch (e) { }
        try { console.warn('[MediaHunter] 缓存捕捉未检测到 MSE:', { videos: st.videoInfo, sameOriginIframes: sameFrames, crossOriginIframes: crossFrames }); } catch (e) { }

        CACHE_STATE.active = false;
        CACHE_STATE.closing = true;
        CACHE_STATE.internalPausing = true;
        CACHE_STATE.phase = 'idle';
        stopCaptureTimers();
        removeCaptureNoticeBanner();
        restoreVideosOnPauseOrStop();
        removeGlobalCacheSession(true);
        const isDirectOnly = forceDirectHint || (st.hasHttpDirect && !st.hasBlobVideo);
        CACHE_STATE.message = isDirectOnly ? '非MSE直链' : '未检测到MSE';
        CACHE_STATE.messageType = 'err';
        renderCachePanel();
        const safeTitle = String(document.title || window.location.hostname || '当前页面').slice(0, 80);
        const reasonMsg = isDirectOnly
            ? `当前视频为直链非 MSE，请直接用列表下载：${safeTitle}`
            : `未检测到可捕获的 MSE 媒体流：${safeTitle}`;
        await sendDesktopNotify('下载失败', reasonMsg);
    }

    function activateCacheAutoStart() {
        if (!IS_TOP || !cacheAutoStartPending) return;
        cacheAutoStartPending = false;
        CACHE_STATE.active = true;
        CACHE_STATE.closing = false;
        CACHE_STATE.internalPausing = false;
        CACHE_STATE.phase = 'starting';
        CACHE_STATE.sessionOpened = false;
        CACHE_STATE.diskBytes = 0;
        CACHE_STATE.serverUnreachable = false;
        CACHE_STATE.lastTurboAdvanceAt = 0;
        CACHE_STATE.playbackRate = CACHE_BASE_PLAYBACK_RATE;
        CACHE_STATE.message = '';
        CACHE_STATE.messageType = '';
        startSilentKeepAliveAudio();
        showCaptureNoticeBanner(CAPTURE_BANNER_PREPARING_TEXT);
        upsertGlobalCacheSession({
            cacheId: '',
            phase: 'starting',
            bytes: 0,
            trackCount: CACHE_STATE.tracks.length
        });
        scheduleCacheUiUpdate();
        startSeekGuard();

        // 快速退出：连续 4s 检测到已就绪的非 MSE 长直链（且无 blob 视频与 MSE 轨道）时立刻提示复位，不必傻等 25s
        if (CACHE_STATE.directCheckTimer) clearInterval(CACHE_STATE.directCheckTimer);
        let directHitCount = 0;
        CACHE_STATE.directCheckTimer = setInterval(() => {
            if (!CACHE_STATE.active || CACHE_STATE.closing || CACHE_STATE.sessionOpened || CACHE_STATE.tracks.length > 0) {
                if (CACHE_STATE.directCheckTimer) {
                    clearInterval(CACHE_STATE.directCheckTimer);
                    CACHE_STATE.directCheckTimer = null;
                }
                return;
            }
            const st = inspectMseDirectState();
            if (st.hasReadyLongHttpDirect && !st.hasBlobVideo) {
                directHitCount++;
                if (directHitCount >= 4) {
                    finishCacheDetectFailure(true);
                }
            } else {
                directHitCount = 0;
            }
        }, 1000);

        // 25s 总超时兜底
        if (CACHE_STATE.detectTimer) clearTimeout(CACHE_STATE.detectTimer);
        CACHE_STATE.detectTimer = setTimeout(async () => {
            CACHE_STATE.detectTimer = null;
            if (!CACHE_STATE.sessionOpened && CACHE_STATE.tracks.length === 0) {
                await finishCacheDetectFailure(false);
            } else if (!CACHE_STATE.sessionOpened && CACHE_STATE.tracks.length > 0) {
                openCacheSessionAndBegin();
            }
        }, 25000);

        if (CACHE_STATE.tracks.length > 0) {
            openCacheSessionAndBegin();
        }
    }

    async function pauseCacheCapture() {
        if (CACHE_STATE.phase !== 'capturing') return;
        CACHE_STATE.active = false;
        CACHE_STATE.internalPausing = true;
        CACHE_STATE.phase = 'paused';
        stopSeekGuard();
        stopTurboAdvance();
        stopProgressTimer();
        stopCacheFlushTimer();
        stopSilentKeepAliveAudio();
        removeCaptureNoticeBanner();
        if (CACHE_STATE.autoMergeTimer) {
            clearTimeout(CACHE_STATE.autoMergeTimer);
            CACHE_STATE.autoMergeTimer = null;
        }
        restoreVideosOnPauseOrStop();
        await flushAllCacheTracks(true);
        if (!CACHE_STATE.serverUnreachable && !CACHE_STATE.closing) {
            upsertGlobalCacheSession({
                cacheId: CACHE_STATE.cacheId,
                phase: 'paused',
                bytes: CACHE_STATE.diskBytes,
                trackCount: CACHE_STATE.tracks.length
            });
            CACHE_STATE.message = '';
            CACHE_STATE.messageType = '';
        }
        renderCachePanel();
    }

    function resumeCacheCapture() {
        if (CACHE_STATE.phase !== 'paused' || CACHE_STATE.closing) return;
        CACHE_STATE.active = true;
        CACHE_STATE.internalPausing = false;
        CACHE_STATE.phase = 'capturing';
        CACHE_STATE.message = '';
        CACHE_STATE.messageType = '';
        startSilentKeepAliveAudio();
        showCaptureNoticeBanner(CAPTURE_BANNER_DEFAULT_TEXT);
        startCacheFlushTimer();
        startProgressTimer();
        startTurboAdvance();
        try {
            document.querySelectorAll('video').forEach(v => {
                try {
                    muteAndSpeedVideo(v);
                    const p = v.play();
                    if (p && typeof p.catch === 'function') p.catch(() => { });
                } catch (e) { }
            });
        } catch (e) { }
        upsertGlobalCacheSession({
            cacheId: CACHE_STATE.cacheId,
            phase: 'capturing',
            bytes: CACHE_STATE.diskBytes,
            trackCount: CACHE_STATE.tracks.length
        });
        renderCachePanel();
    }

    function clearCacheSession(sendDiscard = true) {
        const oldCacheId = CACHE_STATE.cacheId;
        CACHE_STATE.active = false;
        CACHE_STATE.closing = true;
        CACHE_STATE.internalPausing = true;
        CACHE_STATE.phase = 'idle';
        CACHE_STATE.sessionOpened = false;
        CACHE_STATE.remoteActive = false;
        CACHE_STATE.remoteBytes = 0;
        CACHE_STATE.remoteCacheId = '';
        CACHE_STATE.diskBytes = 0;
        stopRemoteCachePoll();
        CACHE_STATE.playbackRate = CACHE_BASE_PLAYBACK_RATE;
        stopCaptureTimers();
        removeCaptureNoticeBanner();
        if (oldCacheId) restoreVideosOnPauseOrStop();
        removeGlobalCacheSession(true);
        CACHE_STATE.cacheId = '';
        CACHE_STATE.openingPromise = null;
        CACHE_STATE.serverUnreachable = false;
        resetTrackRuntimeStats();
        if (sendDiscard && oldCacheId) {
            gmPostJson('/cache/finish', { cacheId: oldCacheId, action: 'discard' }).catch(() => { });
        }
        CACHE_STATE.message = '';
        CACHE_STATE.messageType = '';
        scheduleCacheUiUpdate();
    }

    async function saveAndMergeCache(isAuto = false) {
        if (!CACHE_STATE.cacheId) {
            if (!isAuto) {
                CACHE_STATE.message = CACHE_STATE.serverUnreachable ? '请先启动本地服务' : '暂无捕获数据';
                CACHE_STATE.messageType = 'err';
                scheduleCacheUiUpdate();
            }
            return;
        }
        CACHE_STATE.active = false;
        CACHE_STATE.closing = true;
        CACHE_STATE.internalPausing = true;
        CACHE_STATE.phase = 'idle';
        CACHE_STATE.sessionOpened = false;
        CACHE_STATE.playbackRate = CACHE_BASE_PLAYBACK_RATE;
        stopCaptureTimers();
        removeCaptureNoticeBanner();
        restoreVideosOnPauseOrStop();
        removeGlobalCacheSession(true);
        CACHE_STATE.message = isAuto ? '自动合并中...' : '正在合并...';
        CACHE_STATE.messageType = '';
        scheduleCacheUiUpdate();

        await flushAllCacheTracks(true);
        if (CACHE_STATE.serverUnreachable || !CACHE_STATE.cacheId) return;

        autoSelectBestCacheTracks();
        const vTrack = CACHE_STATE.tracks.find(t => t.id === CACHE_STATE.selectedVideoId && t.mediaBytes > 0);
        const aTrack = CACHE_STATE.tracks.find(t => t.id === CACHE_STATE.selectedAudioId && t.mediaBytes > 0);
        const finCacheId = CACHE_STATE.cacheId;
        CACHE_STATE.cacheId = '';
        if (!vTrack && !aTrack) {
            gmPostJson('/cache/finish', { cacheId: finCacheId, action: 'discard' }).catch(() => { });
            resetTrackRuntimeStats();
            CACHE_STATE.message = '无有效正文';
            CACHE_STATE.messageType = 'err';
            scheduleCacheUiUpdate();
            return;
        }

        const safeTitle = sanitizeTitle(document.title || window.location.hostname, '未命名缓存视频', false);

        try {
            await gmPostJson('/cache/finish', {
                cacheId: finCacheId,
                action: 'merge',
                title: safeTitle,
                videoTrackId: vTrack ? vTrack.id : '',
                audioTrackId: aTrack ? aTrack.id : ''
            }, 8000);
            resetTrackRuntimeStats();
            CACHE_STATE.message = '已提交合并';
            CACHE_STATE.messageType = 'ok';
        } catch (e) {
            CACHE_STATE.message = '请先启动本地服务';
            CACHE_STATE.messageType = 'err';
        }
        scheduleCacheUiUpdate();
    }

    // 扫描并挂钩所有可访问的同源子 iframe，避免播放器内核放在 iframe 内导致漏检
    function scanSameOriginIframesForMse() {
        if (!IS_TOP) return;
        try {
            const frames = document.querySelectorAll('iframe');
            for (let i = 0; i < frames.length; i++) {
                try {
                    const cw = frames[i].contentWindow;
                    if (cw && cw.document) hookMsWindow(cw);
                } catch (e) { }
            }
        } catch (e) { }
    }

    // 从 fMP4 Init Segment 的 hdlr Box 兜底判断音视频类型（仅在错过 addSourceBuffer 时使用）
    function sniffTrackKindFromBytes(bytes) {
        if (!bytes || bytes.byteLength < 8) return { kind: 'video', ext: 'mp4' };
        if (bytes[0] === 0x1A && bytes[1] === 0x45 && bytes[2] === 0xDF && bytes[3] === 0xA3) {
            return { kind: 'video', ext: 'webm' };
        }
        const limit = Math.min(bytes.byteLength, 4096) - 4;
        for (let i = 0; i <= limit; i++) {
            // 'soun'
            if (bytes[i] === 0x73 && bytes[i + 1] === 0x6F && bytes[i + 2] === 0x75 && bytes[i + 3] === 0x6E) {
                return { kind: 'audio', ext: 'm4a' };
            }
            // 'vide'
            if (bytes[i] === 0x76 && bytes[i + 1] === 0x69 && bytes[i + 2] === 0x64 && bytes[i + 3] === 0x65) {
                return { kind: 'video', ext: 'mp4' };
            }
        }
        return { kind: 'video', ext: 'mp4' };
    }

    function setupMediaSourceCapture() {
        if (!IS_TOP) return;
        hookMsWindow(PAGE_WIN);
        scanSameOriginIframesForMse();

        const handleAddSourceBuffer = (msInstance, sb, mime) => {
            if (!sb) return;
            let entry = TRACKED_SOURCE_BUFFERS.get(sb);
            if (entry) return entry;
            const { kind, ext } = parseMseMime(mime);
            const track = createCacheTrack(kind, mime, ext, msInstance);
            entry = { track, mseRef: msInstance };
            TRACKED_SOURCE_BUFFERS.set(sb, entry);

            if (cacheAutoStartPending) {
                activateCacheAutoStart();
            } else if (CACHE_STATE.active && !CACHE_STATE.closing && !CACHE_STATE.sessionOpened) {
                openCacheSessionAndBegin();
            }

            if (typeof sb.changeType === 'function') {
                const origChangeType = sb.changeType;
                const wrappedChangeType = function (newMime) {
                    try {
                        const parsed = parseMseMime(newMime);
                        const curEntry = TRACKED_SOURCE_BUFFERS.get(sb);
                        if (curEntry && curEntry.track) {
                            curEntry.track.mime = String(newMime || '');
                            curEntry.track.ext = parsed.ext;
                        }
                    } catch (e) { }
                    return origChangeType.apply(this, arguments);
                };
                try { sb.changeType = exportToPage(markMethodNative(wrappedChangeType, 'changeType')); } catch (e) { }
            }
            return entry;
        };

        const handleAppendBuffer = (sb, data) => {
            if (!sb || !data) return;
            let entry = TRACKED_SOURCE_BUFFERS.get(sb);
            if (!entry) {
                // 兜底建轨：即便极极端情况下错过 addSourceBuffer，也能在首个 appendBuffer 立刻接管捕获
                const probeBytes = cloneBufferBytes(data);
                const guessed = sniffTrackKindFromBytes(probeBytes);
                const track = createCacheTrack(guessed.kind, guessed.kind === 'audio' ? `audio/${guessed.ext}` : `video/${guessed.ext}`, guessed.ext, null);
                entry = { track, mseRef: null };
                TRACKED_SOURCE_BUFFERS.set(sb, entry);
                if (cacheAutoStartPending) {
                    activateCacheAutoStart();
                } else if (CACHE_STATE.active && !CACHE_STATE.closing && !CACHE_STATE.sessionOpened) {
                    openCacheSessionAndBegin();
                }
            }

            let activeTrack = entry.track;
            const view = toUint8View(data);
            if (!view || view.byteLength === 0) return;
            const segKind = detectMseSegmentKind(view, activeTrack.ext);
            if (segKind === 'init') {
                // 先零拷贝计算指纹；仅在内容变更、尚未保存或尚未发送时才深拷贝
                const hash = calcSegmentFingerprint(view);
                const isActive = CACHE_STATE.active && !CACHE_STATE.closing;
                if (isActive && activeTrack.initHash === hash && activeTrack.initSent) return;
                if (!isActive && activeTrack.initSegment && activeTrack.initHash === hash) return;
                const copy = new Uint8Array(view.byteLength);
                copy.set(view);
                if (!isActive) {
                    // 空闲态仅保留最新极小 Init Segment，零正文缓存开销
                    activeTrack.initSegment = copy;
                    activeTrack.initHash = hash;
                    activeTrack.initSent = false;
                } else if (!activeTrack.initHash || activeTrack.initHash === hash) {
                    activeTrack.initSegment = copy;
                    activeTrack.initHash = hash;
                    if (!activeTrack.initSent) {
                        activeTrack.pendingChunks.push(copy);
                        activeTrack.pendingBytes += copy.byteLength;
                        activeTrack.initSent = true;
                        enqueueTrackFlush(activeTrack, false);
                    }
                } else if (activeTrack.mediaBytes < CACHE_SWITCH_RESET_LIMIT) {
                    // 起播初期切清晰度：重置该轨并从新 Init Segment 起写
                    activeTrack.initSegment = copy;
                    activeTrack.initHash = hash;
                    activeTrack.pendingChunks = [copy];
                    activeTrack.pendingBytes = copy.byteLength;
                    activeTrack.pendingReset = true;
                    activeTrack.seq = 0;
                    activeTrack.mediaBytes = 0;
                    activeTrack.dedupSet.clear();
                    activeTrack.dedupRing = [];
                    activeTrack.initSent = true;
                    enqueueTrackFlush(activeTrack, true);
                } else {
                    // 播放中切换清晰度/编码：自动切出新子轨防止花屏（传入 mseRef 而非 sb）
                    const nextTrack = createCacheTrack(activeTrack.kind, activeTrack.mime, activeTrack.ext, entry.mseRef);
                    nextTrack.initSegment = copy;
                    nextTrack.initHash = hash;
                    nextTrack.pendingChunks.push(copy);
                    nextTrack.pendingBytes += copy.byteLength;
                    nextTrack.initSent = true;
                    entry.track = nextTrack;
                    activeTrack = nextTrack;
                    enqueueTrackFlush(activeTrack, false);
                }
                scheduleCacheUiUpdate();
            } else if (CACHE_STATE.active && !CACHE_STATE.closing) {
                // 先零拷贝计算指纹查重，仅在确认需要入队时才深拷贝分片，避免重复分片浪费大块内存
                const fp = calcSegmentFingerprint(view);
                if (activeTrack.dedupSet.has(fp)) return;
                const copy = new Uint8Array(view.byteLength);
                copy.set(view);
                activeTrack.dedupSet.add(fp);
                activeTrack.dedupRing.push(fp);
                if (activeTrack.dedupRing.length > CACHE_DEDUP_WINDOW) {
                    const oldFp = activeTrack.dedupRing.shift();
                    activeTrack.dedupSet.delete(oldFp);
                }
                // 缺段检测已下沉至后端 Worker.ps1 v2.6（基于有序成品真实关键帧间隔>15s），避免乱序与长 GOP 误报/误降速
                // 补上尚未写入的 initSegment
                if (activeTrack.initSegment && !activeTrack.initSent) {
                    activeTrack.pendingChunks.push(activeTrack.initSegment);
                    activeTrack.pendingBytes += activeTrack.initSegment.byteLength;
                    activeTrack.initSent = true;
                }
                activeTrack.pendingChunks.push(copy);
                activeTrack.pendingBytes += copy.byteLength;
                activeTrack.mediaBytes += copy.byteLength;
                enqueueTrackFlush(activeTrack, false);
                scheduleCacheUiUpdate();
            }
        };

        const handleEndOfStream = (msInstance) => {
            let matched = false;
            CACHE_STATE.tracks.forEach(t => {
                if (t.mseRef === msInstance) {
                    t.ended = true;
                    matched = true;
                }
            });
            if (matched && CACHE_STATE.active && !CACHE_STATE.closing) {
                flushAllCacheTracks(true);
                const withData = CACHE_STATE.tracks.filter(t => t.mediaBytes > 0);
                const allEnded = withData.length > 0 && withData.every(t => t.ended);
                if (allEnded) {
                    CACHE_STATE.message = '即将合并...';
                    CACHE_STATE.messageType = 'ok';
                    if (CACHE_STATE.autoMergeTimer) clearTimeout(CACHE_STATE.autoMergeTimer);
                    // 预留 900ms 防抖窗口，等待音视频双轨依次触发 endOfStream
                    CACHE_STATE.autoMergeTimer = setTimeout(() => {
                        CACHE_STATE.autoMergeTimer = null;
                        if (CACHE_STATE.active && !CACHE_STATE.closing && CACHE_STATE.cacheId) {
                            saveAndMergeCache(true);
                        }
                    }, 900);
                } else {
                    CACHE_STATE.message = '等待另轨完结';
                    CACHE_STATE.messageType = '';
                }
                scheduleCacheUiUpdate();
            }
        };

        EARLY_MSE_HANDLER = {
            onAddSourceBuffer: handleAddSourceBuffer,
            onAppendBuffer: handleAppendBuffer,
            onEndOfStream: handleEndOfStream
        };

        // 回放脚本顶部抢占阶段捕获到的早期 MSE 调用（零丢失）
        while (EARLY_MSE_QUEUE.length > 0) {
            const ev = EARLY_MSE_QUEUE.shift();
            try {
                if (ev.type === 'add') handleAddSourceBuffer(ev.ms, ev.sb, ev.mime);
                else if (ev.type === 'append') handleAppendBuffer(ev.sb, ev.data);
                else if (ev.type === 'eos') handleEndOfStream(ev.ms);
            } catch (e) { }
        }
    }

    setupMediaSourceCapture();
    if (cacheAutoStartPending) {
        activateCacheAutoStart();
    }

    if (IS_TOP) {
        window.addEventListener('beforeunload', () => {
            if (CACHE_STATE.cacheId && !CACHE_STATE.closing) {
                CACHE_STATE.closing = true;
                stopCaptureTimers();
                removeGlobalCacheSession(true);
                try {
                    gmPostJson('/cache/finish', { cacheId: CACHE_STATE.cacheId, action: 'discard' }, 1500).catch(() => { });
                } catch (e) { }
            } else if (CACHE_STATE.active) {
                removeGlobalCacheSession(true);
            }
        });
    }

    function renderCachePanel() {
        if (!IS_TOP || !shadowRoot) return;
        const bar = shadowRoot.getElementById('mh-cache-bar');
        if (!bar) return;

        const dot = bar.querySelector('.mh-cache-dot');
        const meta = bar.querySelector('.mh-cache-bar-meta');
        const btnToggle = bar.querySelector('#mh-cache-toggle');
        const btnSave = bar.querySelector('#mh-cache-save');

        const localTrackCount = CACHE_STATE.tracks.length;
        const totalBytes = getTotalCapturedMediaBytes();
        const shownBytes = CACHE_STATE.diskBytes;
        const phase = CACHE_STATE.phase;
        const isRemoteIdle = (phase === 'idle' && CACHE_STATE.remoteActive);

        if (dot) {
            dot.className = 'mh-cache-dot' + ((phase === 'capturing' || phase === 'starting' || isRemoteIdle) ? ' active' : (localTrackCount > 0 ? ' ready' : ''));
        }
        if (meta) {
            let txt = '';
            let cls = '';
            if (CACHE_STATE.message) {
                txt = CACHE_STATE.message;
                cls = CACHE_STATE.messageType || '';
            } else if (isRemoteIdle) {
                txt = `他页 ${formatCacheBytes(CACHE_STATE.remoteBytes)}`;
                cls = 'ok';
            } else if (phase === 'starting') {
                txt = shownBytes > 0 ? formatCacheBytes(shownBytes) : '启动中';
                cls = shownBytes > 0 ? 'ok' : '';
            } else if (phase === 'capturing') {
                txt = formatCacheBytes(shownBytes);
                cls = 'ok';
            } else if (phase === 'paused') {
                txt = `已暂停 ${formatCacheBytes(shownBytes)}`;
                cls = '';
            } else if (localTrackCount > 0) {
                txt = `${localTrackCount}轨`;
                cls = '';
            }
            meta.textContent = txt;
            meta.className = 'mh-cache-bar-meta' + (cls ? ` ${cls}` : '');
        }
        if (btnToggle) {
            if (isRemoteIdle) {
                btnToggle.textContent = '捕捉中';
                btnToggle.className = 'mh-cache-btn starting';
                btnToggle.disabled = true;
            } else if (phase === 'reloading') {
                btnToggle.textContent = '刷新中';
                btnToggle.className = 'mh-cache-btn';
                btnToggle.disabled = true;
            } else if (phase === 'starting') {
                btnToggle.textContent = '捕获中';
                btnToggle.className = 'mh-cache-btn starting';
                btnToggle.disabled = true;
            } else if (phase === 'capturing') {
                btnToggle.textContent = '暂停';
                btnToggle.className = 'mh-cache-btn rec';
                btnToggle.disabled = false;
            } else if (phase === 'paused') {
                btnToggle.textContent = '继续';
                btnToggle.className = 'mh-cache-btn primary';
                btnToggle.disabled = false;
            } else {
                btnToggle.textContent = '开始';
                btnToggle.className = 'mh-cache-btn primary';
                btnToggle.disabled = false;
            }
        }
        if (btnSave) {
            btnSave.disabled = ((phase !== 'capturing' && phase !== 'paused') || !CACHE_STATE.cacheId || totalBytes <= 0);
        }
    }
    // ==================== 通用 MSE 媒体缓存捕捉模块结束 ====================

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
            <div id="mh-pinned-content"></div>
            <div id="mh-content"></div>
            <div id="mh-cache-bar">
                <div id="mh-cache-bar-info">
                    <div class="mh-cache-bar-title"><span class="mh-cache-dot"></span><span>缓存捕捉</span></div>
                    <span class="mh-cache-bar-meta"></span>
                </div>
                <div class="mh-cache-bar-btns">
                    <button class="mh-cache-btn primary" id="mh-cache-toggle" title="刷新当前页并以极速静音从头无损捕捉（播完自动保存合并）">开始</button>
                    <button class="mh-cache-btn primary" id="mh-cache-save" disabled title="立即刷盘并无损合并保存已捕获内容">保存</button>
                </div>
            </div>
        `);
        root.appendChild(popup);
        popup.querySelector('#mh-close-btn').onclick = togglePopup;
        popup.querySelector('#mh-cache-toggle').onclick = () => {
            if (CACHE_STATE.remoteActive && !CACHE_STATE.active && !CACHE_STATE.cacheId) return;
            if (CACHE_STATE.phase === 'idle') {
                startCacheByReload();
            } else if (CACHE_STATE.phase === 'capturing') {
                pauseCacheCapture();
            } else if (CACHE_STATE.phase === 'paused') {
                resumeCacheCapture();
            }
        };
        popup.querySelector('#mh-cache-save').onclick = () => {
            if (!CACHE_STATE.cacheId) return;
            saveAndMergeCache(false);
        };
        hydrateRemoteCacheSession();
        renderCachePanel();

        shadowRoot.appendChild(root);
        // 打开页面即刻按 pageKey 检出活跃任务并置顶回填，避免用户重复下载
        syncActiveTasksFromServer(true);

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
                if (m._isRestoredTask || m.isPageUrl || m.isLive) return true;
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
            const shouldShow = renderable.length > 0 || isKnownYtDlpSite() || CACHE_STATE.tracks.length > 0 || CACHE_STATE.active;

            if (shouldShow) {
                root.style.display = 'block';
            } else if (!STATE.isPopupOpen) {
                root.style.display = 'none';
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
            hydrateRemoteCacheSession();
            startRemoteCachePoll();
            syncActiveTasksFromServer();
            scheduleRender();
        } else {
            stopRemoteCachePoll();
            updateButtonVisibility();
        }
    }

    function scheduleRender() {
        if (!STATE.isPopupOpen || isRenderPending) return;
        isRenderPending = true;
        window.requestAnimationFrame(() => {
            renderCards();
            renderCachePanel();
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
            // 直播流时长恒为 0，必须排除 isLive 避免误判为未解析主清单；同时保留活跃/回填任务以免隐藏置顶区卡片
            const isUnparsedMainStream = !m.isLive && (m.ext === 'm3u8' || m.ext === 'mpd') && (!m.duration || m.duration <= 0);
            if (m.isPageUrl || m._activeTaskId || m._isRestoredTask || isMatched(m) || isUnparsedMainStream) {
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

        // 仅在直播上下文（主播放器 duration=Infinity 或原生直播间路径）置顶 LIVE，避免点播页少量推荐直播压底主视频
        const preferLive = Boolean(ACTIVE_VIDEO_INFO.isLive || isLikelyLivePage(window.location.href));

        // 组内按「上下文直播/点播优先 → 视频优先 → 真实分辨率优先 → 像素面积降序 → 码率/档位降序」稳定排序
        const compareQuality = (a, b) => {
            const liveDiff = preferLive
                ? ((b.isLive ? 1 : 0) - (a.isLive ? 1 : 0))
                : ((a.isLive ? 1 : 0) - (b.isLive ? 1 : 0));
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
        const safeTitle = sanitizeTitle(media.title, '未命名媒体', true);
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
            item && !item._isRestoredTask && !item.isLive && !item.isPageUrl && item.url && item.url !== vUrl &&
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

    // 仅当页面存在活跃下载/录制卡片时，按 1s 间隔轻量轮询 /tasks；仅进度变化时原地更新角标避免重建抖动
    let activeTaskPollTimer = null;
    let lastTasksSyncAt = 0;
    let tasksSyncSeq = 0;
    let lastAppliedTasksSyncSeq = 0;
    let spaResyncTimer = null;
    const ACTIVE_TASKS_CACHE = new Map();
    const ACTIVE_TASK_STATES = new Set(['starting', 'waiting', 'downloading', 'recording', 'stopping', 'postprocess']);
    function getActiveTaskMediaItems() {
        return STATE.mediaList.filter(m => Boolean(m._activeTaskId));
    }
    function stopTaskPolling() {
        if (activeTaskPollTimer) {
            clearInterval(activeTaskPollTimer);
            activeTaskPollTimer = null;
        }
    }
    // 尝试用已缓存的后端活跃任务快照立即认领单条媒体（保证同一 taskId 全局唯一归属）
    function claimActiveTaskForMedia(media) {
        if (!media || media._activeTaskId || ACTIVE_TASKS_CACHE.size === 0) return false;
        const dk = media._dedupKey || getMediaDedupKey(media.url);
        const snap = ACTIVE_TASKS_CACHE.get(dk);
        if (!snap || !ACTIVE_TASK_STATES.has(snap.status)) return false;
        const tid = String(snap.taskId);
        const snapDk = String(snap.dedupKey || '');

        // 若同一 taskId 已被其他卡片占用，仅在旧持有者并非 dedupKey 精确匹配时迁移回当前精确卡片
        const holder = STATE.mediaList.find(m => m && m !== media && m._activeTaskId === tid);
        if (holder) {
            const holderDk = holder._dedupKey || getMediaDedupKey(holder.url);
            const holderExact = Boolean(snapDk && holderDk === snapDk);
            if (holderExact) return false;

            media._activeTaskId = tid;
            media._taskStatus = holder._taskStatus || String(snap.status);
            media._taskProgress = (typeof holder._taskProgress === 'number' && holder._taskProgress >= 0)
                ? holder._taskProgress
                : ((typeof snap.progressPercent === 'number' && snap.progressPercent >= 0) ? snap.progressPercent : 0);
            media._taskElapsedSec = (typeof holder._taskElapsedSec === 'number' && holder._taskElapsedSec >= 0)
                ? holder._taskElapsedSec
                : ((typeof snap.elapsedSec === 'number' && snap.elapsedSec >= 0) ? Math.floor(snap.elapsedSec) : 0);
            media._taskStartAt = holder._taskStartAt || 0;

            if (holder._isRestoredTask) {
                const holderIdx = STATE.mediaList.indexOf(holder);
                if (holderIdx !== -1) STATE.mediaList.splice(holderIdx, 1);
            } else {
                holder._activeTaskId = '';
                holder._taskStatus = '';
                holder._taskProgress = 0;
                holder._taskElapsedSec = 0;
                holder._taskStartAt = 0;
            }
            return true;
        }

        media._activeTaskId = tid;
        media._taskStatus = String(snap.status);
        media._taskProgress = (typeof snap.progressPercent === 'number' && snap.progressPercent >= 0) ? snap.progressPercent : 0;
        media._taskElapsedSec = (typeof snap.elapsedSec === 'number' && snap.elapsedSec >= 0) ? Math.floor(snap.elapsedSec) : 0;
        media._taskStartAt = 0; // 继承的任务跳过 950ms 过渡，直接显示「保存/取消」
        return true;
    }
    // 格式化活跃直播录制时长（MM:SS，超过 1 小时显示 H:MM:SS）
    function formatTaskElapsed(sec) {
        const s = Math.max(0, Math.floor(Number(sec) || 0));
        const h = Math.floor(s / 3600);
        const m = Math.floor((s % 3600) / 60);
        const rem = s % 60;
        const pad = (n) => (n < 10 ? '0' + n : String(n));
        return h > 0 ? `${h}:${pad(m)}:${pad(rem)}` : `${pad(m)}:${pad(rem)}`;
    }

    // 按后端快照构建同页面回填的置顶占位卡片（待本页嗅探命中同一资源后原地融合转正）
    function createRestoredTaskMedia(snap) {
        const isLive = Boolean(snap.isLive) || snap.mode === 'live';
        const rawExt = (typeof snap.ext === 'string' && snap.ext) ? snap.ext.toLowerCase() : (isLive ? 'flv' : 'mp4');
        const dur = (!isLive && typeof snap.duration === 'number' && isFinite(snap.duration) && snap.duration > 0) ? snap.duration : 0;
        return {
            id: `restored_${String(snap.taskId)}`,
            url: '',
            title: String(snap.title || document.title || '后台进行中任务'),
            type: 'video',
            ext: rawExt,
            duration: dur,
            width: 0,
            height: 0,
            resolution: String(snap.resolution || ''),
            resGuessed: false,
            isLive: isLive,
            isPageUrl: snap.mode === 'auto',
            referer: window.location.href,
            origin: window.location.origin,
            _dedupKey: String(snap.dedupKey || ''),
            _pageKey: String(snap.pageKey || ''),
            _isRestoredTask: true,
            _hasAudioPair: Boolean(snap.hasAudioPair),
            _activeTaskId: String(snap.taskId),
            _taskStatus: String(snap.status),
            _taskProgress: (typeof snap.progressPercent === 'number' && snap.progressPercent >= 0) ? snap.progressPercent : 0,
            _taskElapsedSec: (typeof snap.elapsedSec === 'number' && snap.elapsedSec >= 0) ? Math.floor(snap.elapsedSec) : 0,
            _taskStartAt: 0
        };
    }

    // 跨标签页继承活跃任务：三重校验（session + 单调 seq + 实时 pageKey）防 SPA 切页乱序污染首页/他页
    function syncActiveTasksFromServer(force = true) {
        if (!IS_TOP) return;
        const now = Date.now();
        if (!force && (now - lastTasksSyncAt) < 1200) return;
        lastTasksSyncAt = now;
        const reqSession = PAGE_SESSION_ID;
        const reqSeq = ++tasksSyncSeq;
        const reqPageKey = getNormalizedPageKey(window.location.href);
        gmPostJson('/tasks', {}, 4000).then(data => {
            if (reqSession !== PAGE_SESSION_ID || reqSeq < lastAppliedTasksSyncSeq) return;
            const livePageKey = getNormalizedPageKey(window.location.href);
            // 若请求飞出期间页面已切换（例如从视频页跳回 B 站首页），直接丢弃过期响应
            if (livePageKey !== reqPageKey) return;
            lastAppliedTasksSyncSeq = reqSeq;

            const taskList = (data && Array.isArray(data.tasks)) ? data.tasks : [];
            ACTIVE_TASKS_CACHE.clear();
            const activeSnaps = [];
            taskList.forEach(t => {
                if (t && ACTIVE_TASK_STATES.has(t.status)) {
                    activeSnaps.push(t);
                    if (t.dedupKey) ACTIVE_TASKS_CACHE.set(t.dedupKey, t);
                }
            });

            let changed = false;
            // 清理不属于当前页面的错位占位回填卡（兜底防御任何 SPA 竞态）
            for (let i = STATE.mediaList.length - 1; i >= 0; i--) {
                const m = STATE.mediaList[i];
                if (m && m._isRestoredTask && m._pageKey && livePageKey && m._pageKey !== livePageKey) {
                    STATE.mediaList.splice(i, 1);
                    changed = true;
                }
            }

            if (activeSnaps.length > 0) {
                // 使用快照副本遍历，防止迁移占位卡时 splice 跳过后续元素
                [...STATE.mediaList].forEach(m => {
                    if (STATE.mediaList.includes(m) && claimActiveTaskForMedia(m)) changed = true;
                });
                // 同一播放页尚未认领的活跃下载/录制任务，立即重建置顶卡片（无需等待本页嗅探完成）
                activeSnaps.forEach(snap => {
                    if (!snap.taskId || snap.mode === 'cache_mux') return;
                    if (!snap.pageKey || !livePageKey || snap.pageKey !== livePageKey) return;
                    const alreadyExists = STATE.mediaList.some(m => m && m._activeTaskId === String(snap.taskId));
                    if (!alreadyExists) {
                        STATE.mediaList.push(createRestoredTaskMedia(snap));
                        changed = true;
                    }
                });
            }

            if (changed) {
                ensureTaskPolling();
                updateButtonVisibility();
                scheduleRender();
            }
        }).catch(() => { });
    }
    function ensureTaskPolling() {
        if (activeTaskPollTimer) return;
        if (getActiveTaskMediaItems().length === 0) return;
        activeTaskPollTimer = setInterval(() => {
            const activeItems = getActiveTaskMediaItems();
            if (activeItems.length === 0) {
                stopTaskPolling();
                return;
            }
            const reqSession = PAGE_SESSION_ID;
            const reqSeq = ++tasksSyncSeq;
            const reqPageKey = getNormalizedPageKey(window.location.href);
            gmPostJson('/tasks', {}, 4000).then(data => {
                if (reqSession !== PAGE_SESSION_ID || reqSeq < lastAppliedTasksSyncSeq) return;
                if (getNormalizedPageKey(window.location.href) !== reqPageKey) return;
                lastAppliedTasksSyncSeq = reqSeq;
                const taskList = (data && Array.isArray(data.tasks)) ? data.tasks : [];
                const map = new Map();
                ACTIVE_TASKS_CACHE.clear();
                taskList.forEach(t => {
                    if (t && t.taskId) map.set(t.taskId, t);
                    if (t && t.dedupKey && ACTIVE_TASK_STATES.has(t.status)) ACTIVE_TASKS_CACHE.set(t.dedupKey, t);
                });
                let layoutChanged = false;
                let removedRestored = false;
                activeItems.forEach(m => {
                    const tid = m._activeTaskId;
                    const snap = map.get(tid);
                    if (!snap || !ACTIVE_TASK_STATES.has(snap.status)) {
                        if (m._isRestoredTask) {
                            // 未在本页嗅探到真实直链的纯占位回填卡，任务结束后直接移除
                            const idx = STATE.mediaList.indexOf(m);
                            if (idx !== -1) STATE.mediaList.splice(idx, 1);
                            removedRestored = true;
                        } else {
                            const failed = snap && snap.status === 'failed';
                            m._activeTaskId = '';
                            m._taskStatus = '';
                            m._taskProgress = 0;
                            m._taskElapsedSec = 0;
                            m._taskStartAt = 0;
                            if (failed) {
                                m._dlErrUntil = Date.now() + 2000;
                                m._dlErrText = '失败';
                            }
                        }
                        layoutChanged = true;
                    } else {
                        const serverStatus = String(snap.status);
                        const introDone = (Date.now() - (m._taskStartAt || 0)) >= 950;
                        // 单向状态机：过渡期结束后不再被后端暂时的 starting 状态倒退回「下载中/录制中」
                        const nextStatus = (serverStatus === 'starting' && introDone)
                            ? (m.isLive ? 'recording' : 'downloading')
                            : (m._taskStatus === 'stopping' ? 'stopping' : serverStatus);
                        const nextPct = (typeof snap.progressPercent === 'number' && snap.progressPercent >= 0) ? snap.progressPercent : (m._taskProgress || 0);
                        const nextElapsed = (typeof snap.elapsedSec === 'number' && snap.elapsedSec >= 0) ? Math.floor(snap.elapsedSec) : (m._taskElapsedSec || 0);
                        if (nextStatus !== m._taskStatus) {
                            m._taskStatus = nextStatus;
                            layoutChanged = true;
                        }
                        if (m.isLive) {
                            if (nextElapsed !== m._taskElapsedSec) {
                                m._taskElapsedSec = nextElapsed;
                                // 仅时长变化时原地更新角标文本，不重建 DOM、不重播入场动画
                                const tagTxtEl = shadowRoot ? shadowRoot.getElementById(`mh-task-tag-txt-${m.id}`) : null;
                                if (tagTxtEl) {
                                    tagTxtEl.textContent = formatTaskElapsed(nextElapsed);
                                } else {
                                    layoutChanged = true;
                                }
                            }
                        } else if (nextPct !== m._taskProgress) {
                            m._taskProgress = nextPct;
                            // 仅进度变化时原地更新角标百分比，不重建 DOM、不重播入场动画
                            const tagTxtEl = shadowRoot ? shadowRoot.getElementById(`mh-task-tag-txt-${m.id}`) : null;
                            if (tagTxtEl) {
                                const clampedPct = Math.max(0, Math.min(100, Math.round(nextPct)));
                                tagTxtEl.textContent = `${clampedPct}%`;
                            } else {
                                layoutChanged = true;
                            }
                        }
                    }
                });
                if (getActiveTaskMediaItems().length === 0) stopTaskPolling();
                if (removedRestored) updateButtonVisibility();
                if (layoutChanged) scheduleRender();
            }).catch(() => { });
        }, 1000);
    }

    // 按节点顺序执行最小 DOM 变更，避免列表刷新时销毁/移动已有按钮导致点击吞键
    function syncChildrenInOrder(parent, desiredNodes) {
        if (!parent) return;
        for (let i = 0; i < desiredNodes.length; i++) {
            const desired = desiredNodes[i];
            if (parent.children[i] !== desired) {
                parent.insertBefore(desired, parent.children[i] || null);
            }
        }
        while (parent.children.length > desiredNodes.length) {
            parent.removeChild(parent.lastElementChild);
        }
    }

    function renderCards() {
        const container = shadowRoot ? shadowRoot.getElementById('mh-content') : null;
        const pinnedContainer = shadowRoot ? shadowRoot.getElementById('mh-pinned-content') : null;
        if (!container) return;

        const displayList = getRenderableMedia();
        const { primaryList, otherList } = partitionDisplayMedia(displayList);
        const allSorted = (otherList.length > 0 && STATE.showOtherMedia)
            ? [...sortMediaList(primaryList), ...sortMediaList(otherList)]
            : sortMediaList(primaryList);

        // 拆分顶部固定置顶区（活跃录制/下载）与可滚动列表区
        const pinnedList = allSorted.filter(m => Boolean(m._activeTaskId));
        const normalList = allSorted.filter(m => !m._activeTaskId);

        // 收集两区现有可复用节点，确保点击按下→抬起期间按钮节点始终存活
        const existingMap = new Map();
        [pinnedContainer, container].forEach(host => {
            if (!host) return;
            for (let i = 0; i < host.children.length; i++) {
                const el = host.children[i];
                const key = el.dataset && el.dataset.mhKey;
                if (key) existingMap.set(key, el);
            }
        });

        const createCardEl = (media) => {
            const safeId = escapeHtml(media.id);
            const card = document.createElement('div');
            card.dataset.mhKey = String(media.id);
            card.innerHTML = safeHTML(`
                <div class="mh-card-top">
                    <div class="mh-card-icon"></div>
                    <div class="mh-card-title"></div>
                </div>
                <div class="mh-card-bottom">
                    <div class="mh-info-group"></div>
                    <div class="mh-actions">
                        <button class="mh-btn mh-btn-copy" id="mh-copy-${safeId}" title="单击复制直链，按住 Alt + 单击复制 yt-dlp 命令">复制</button>
                        <button class="mh-btn mh-btn-ytdlp" id="mh-dl-${safeId}"></button>
                    </div>
                </div>
            `);

            const btnCopy = card.querySelector('.mh-btn-copy');
            btnCopy.onclick = (e) => {
                const cur = card._mhMedia;
                if (!cur || cur._isRestoredTask) return;
                const downloadExt = card._mhDownloadExt || '%(ext)s';
                if (e.altKey) {
                    const { copyArgs } = buildYtDlpArgs(cur, downloadExt);
                    GM_setClipboard(`yt-dlp ${copyArgs}`);
                    cur._copyText = "Copied";
                    window.getSelection().removeAllRanges();
                } else {
                    GM_setClipboard(cur.url);
                    cur._copyText = "成功";
                }
                cur._copyUntil = Date.now() + 2000;
                btnCopy.textContent = cur._copyText;

                if (cur._copyTimer) clearTimeout(cur._copyTimer);
                cur._copyTimer = setTimeout(() => {
                    const btn = shadowRoot ? shadowRoot.getElementById(`mh-copy-${cur.id}`) : null;
                    if (btn) btn.textContent = "复制";
                }, 2000);
            };

            const btnDl = card.querySelector('.mh-btn-ytdlp');
            btnDl.onclick = () => {
                const cur = card._mhMedia;
                if (!cur) return;
                // 活跃任务：点击「保存」（直播）或「取消」（点播）直接通知后端优雅停止
                if (cur._activeTaskId) {
                    if (cur._taskStatus === 'stopping') return;
                    const stopTid = cur._activeTaskId;
                    cur._taskStatus = 'stopping';
                    scheduleRender();
                    gmPostJson('/stop', { taskId: stopTid, reason: 'user' }, 4000).catch(() => { });
                    return;
                }

                if (cur._dlPending) return;
                cur._dlPending = true;
                const reqSession = PAGE_SESSION_ID;
                const downloadExt = card._mhDownloadExt || '%(ext)s';
                const matchedAudio = card._mhMatchedAudio || null;
                const { safeTitle, cmdArgs, mode, dedupKey } = buildYtDlpArgs(cur, downloadExt);

                const showDlError = (errText) => {
                    cur._dlPending = false;
                    if (reqSession !== PAGE_SESSION_ID) return;
                    cur._dlErrUntil = Date.now() + 2000;
                    cur._dlErrText = errText;
                    scheduleRender();

                    if (cur._dlTimer) clearTimeout(cur._dlTimer);
                    cur._dlTimer = setTimeout(() => {
                        if (reqSession !== PAGE_SESSION_ID) return;
                        cur._dlErrUntil = 0;
                        scheduleRender();
                    }, 2000);
                };

                const displayResMeta = (cur.width > 0 && cur.height > 0)
                    ? getResolution(cur.width, cur.height)
                    : (cur.resolution || '');
                const payload = {
                    title: safeTitle,
                    cmdArgs: cmdArgs,
                    mode: mode,
                    dedupKey: dedupKey,
                    pageKey: getNormalizedPageKey(window.location.href),
                    ext: String(cur.ext || ''),
                    resolution: String(displayResMeta || ''),
                    duration: (!cur.isLive && isFinite(cur.duration) && cur.duration > 0) ? cur.duration : 0,
                    isLive: Boolean(cur.isLive),
                    hasAudioPair: Boolean(matchedAudio && matchedAudio.url)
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
                    headers: { "Content-Type": "application/json" },
                    onload: function (response) {
                        cur._dlPending = false;
                        if (reqSession !== PAGE_SESSION_ID) return;
                        if (response.status === 200) {
                            let taskId = '';
                            try {
                                const parsed = JSON.parse(response.responseText || '{}');
                                if (parsed && parsed.taskId) taskId = String(parsed.taskId);
                            } catch (e) { }
                            if (taskId) {
                                cur._activeTaskId = taskId;
                                cur._taskStatus = 'starting';
                                cur._taskProgress = 0;
                                cur._taskElapsedSec = 0;
                                cur._taskStartAt = Date.now();
                                ensureTaskPolling();
                                scheduleRender();
                                // 950ms 后将「录制中/下载中」过渡为可点击的「保存/取消」
                                if (cur._dlTimer) clearTimeout(cur._dlTimer);
                                cur._dlTimer = setTimeout(() => {
                                    if (reqSession !== PAGE_SESSION_ID || !cur._activeTaskId) return;
                                    if (cur._taskStatus === 'starting') {
                                        cur._taskStatus = cur.isLive ? 'recording' : 'downloading';
                                    }
                                    scheduleRender();
                                }, 950);
                            }
                        } else if (response.status === 409) {
                            showDlError("已录");
                        } else {
                            showDlError("异常");
                        }
                    },
                    onerror: function () { showDlError("未连接"); },
                    ontimeout: function () { showDlError("超时"); }
                });
            };

            return card;
        };

        const patchCardEl = (media) => {
            const key = String(media.id);
            let card = existingMap.get(key);
            if (!card) card = createCardEl(media);

            const hasTask = Boolean(media._activeTaskId);
            const matchedAudio = findMatchingAudioTrack(media);
            let downloadExt = "%(ext)s";
            if (!media.isLive) {
                if (media.ext === 'm4s') downloadExt = media.type === 'audio' ? 'm4a' : 'mp4';
                else if (media.ext === 'mpd') downloadExt = 'mp4';
            }
            card._mhMedia = media;
            card._mhMatchedAudio = matchedAudio;
            card._mhDownloadExt = downloadExt;

            const nextCardCls = media.isPageUrl ? 'mh-card mh-card-page' : 'mh-card';
            if (card.className !== nextCardCls) card.className = nextCardCls;

            const iconSig = (matchedAudio || media._hasAudioPair) ? 'av' : (media.type === 'video' ? 'v' : 'a');
            if (card._mhIconSig !== iconSig) {
                card._mhIconSig = iconSig;
                const iconEl = card.querySelector('.mh-card-icon');
                const iconHtml = (matchedAudio || media._hasAudioPair)
                    ? `${ICONS.audio}${ICONS.video}`
                    : (media.type === 'video' ? ICONS.video : ICONS.audio);
                iconEl.innerHTML = safeHTML(iconHtml);
            }

            const titleEl = card.querySelector('.mh-card-title');
            const displayTitle = String(media.title || '未知媒体资源');
            if (titleEl.textContent !== displayTitle) {
                titleEl.textContent = displayTitle;
                titleEl.title = displayTitle;
            }

            const topEl = card.querySelector('.mh-card-top');
            let tagEl = topEl.querySelector('.mh-card-task-tag');
            if (hasTask) {
                const wantLive = Boolean(media.isLive);
                const safeId = escapeHtml(media.id);
                const expectedText = wantLive
                    ? formatTaskElapsed(media._taskElapsedSec || 0)
                    : `${Math.max(0, Math.min(100, Math.round(Number(media._taskProgress) || 0)))}%`;
                if (!tagEl || tagEl.classList.contains('live') !== wantLive) {
                    if (tagEl) tagEl.remove();
                    tagEl = document.createElement('span');
                    tagEl.id = `mh-task-tag-${safeId}`;
                    tagEl.className = wantLive ? 'mh-card-task-tag live' : 'mh-card-task-tag';
                    tagEl.title = wantLive ? '当前已录制时长' : '当前下载进度';
                    tagEl.innerHTML = safeHTML(
                        wantLive
                            ? `<span class="mh-task-live-dot"></span><span id="mh-task-tag-txt-${safeId}">${expectedText}</span>`
                            : `<span id="mh-task-tag-txt-${safeId}">${expectedText}</span>`
                    );
                    topEl.appendChild(tagEl);
                } else {
                    const txtEl = tagEl.querySelector(`#mh-task-tag-txt-${media.id}`);
                    if (txtEl && txtEl.textContent !== expectedText) txtEl.textContent = expectedText;
                }
            } else if (tagEl) {
                tagEl.remove();
            }

            const displayRes = (media.width > 0 && media.height > 0)
                ? getResolution(media.width, media.height)
                : (media.resolution || '--');
            const safeExtStr = (typeof media.ext === 'string' && media.ext ? media.ext : 'unknown').toUpperCase();
            const durText = media.isLive ? 'LIVE' : (!media.isPageUrl ? formatDuration(media.duration) : '--:--');
            const infoSig = `${media.isLive ? 1 : 0}|${durText}|${displayRes}|${safeExtStr}`;
            if (card._mhInfoSig !== infoSig) {
                card._mhInfoSig = infoSig;
                const durCls = media.isLive ? 'mh-tag-dur mh-tag-live' : 'mh-tag-dur';
                card.querySelector('.mh-info-group').innerHTML = safeHTML(
                    `<span class="${durCls}">${durText}</span><span class="mh-tag-txt">${escapeHtml(displayRes)}</span><span class="mh-tag-txt">.${escapeHtml(safeExtStr)}</span>`
                );
            }

            const now = Date.now();
            const btnCopy = card.querySelector('.mh-btn-copy');
            const currentCopyText = (media._copyUntil && now < media._copyUntil) ? (media._copyText || "成功") : "复制";
            if (btnCopy.textContent !== currentCopyText) btnCopy.textContent = currentCopyText;
            const copyDisabled = Boolean(media._isRestoredTask);
            if (btnCopy.disabled !== copyDisabled) {
                btnCopy.disabled = copyDisabled;
                btnCopy.title = copyDisabled
                    ? '任务自其他页面恢复，待本页资源嗅探完成后可复制'
                    : '单击复制直链，按住 Alt + 单击复制 yt-dlp 命令';
            }

            const btnDl = card.querySelector('.mh-btn-ytdlp');
            let dlBtnTitle = matchedAudio
                ? "已自动配对最佳音轨，点击下载并后台无损合并为 MP4"
                : (media.isLive ? "点击开始录制直播（支持在此或系统通知中保存）" : "点击开始下载");
            let currentDlText = media.isLive ? "录制" : "下载";
            let dlBtnStyle = "";
            let dlBtnDisabled = false;
            if (hasTask) {
                const inIntro = (now - (media._taskStartAt || 0)) < 950 && media._taskStatus === 'starting';
                if (media._taskStatus === 'stopping') {
                    currentDlText = media.isLive ? "保存中" : "取消中";
                    dlBtnStyle = "background: #868e96 !important;";
                    dlBtnDisabled = true;
                } else if (inIntro) {
                    currentDlText = media.isLive ? "录制中" : "下载中";
                    dlBtnStyle = "background: #2b8a3e !important;";
                } else {
                    currentDlText = media.isLive ? "保存" : "取消";
                    dlBtnStyle = "background: #e03131 !important;";
                    dlBtnTitle = media.isLive ? "点击停止录制并保存文件" : "点击取消当前下载任务";
                }
            } else if (media._dlErrUntil && now < media._dlErrUntil) {
                currentDlText = media._dlErrText || "未连接";
                dlBtnStyle = "background: #e03131 !important;";
            }
            if (btnDl.textContent !== currentDlText) btnDl.textContent = currentDlText;
            if (btnDl.disabled !== dlBtnDisabled) btnDl.disabled = dlBtnDisabled;
            if (btnDl.title !== dlBtnTitle) btnDl.title = dlBtnTitle;
            if (card._mhDlStyle !== dlBtnStyle) {
                card._mhDlStyle = dlBtnStyle;
                btnDl.style.cssText = dlBtnStyle;
            }

            return card;
        };

        const pinnedNodes = pinnedList.map(patchCardEl);
        const normalNodes = [];

        if (pinnedList.length === 0 && normalList.length === 0 && otherList.length === 0) {
            let emptyBox = existingMap.get('__empty__');
            if (!emptyBox) {
                emptyBox = document.createElement('div');
                emptyBox.dataset.mhKey = '__empty__';
                emptyBox.className = 'mh-empty-box';
                emptyBox.innerHTML = safeHTML(`
                    <div class="mh-empty-icon"><svg xmlns="http://www.w3.org/2000/svg" width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/><path d="M8.5 11h5"/></svg></div>
                    <div class="mh-empty-title">暂未嗅探到可下载资源</div>
                    <div class="mh-empty-sub">可点击下方「开始」刷新捕捉媒体流</div>
                `);
            }
            normalNodes.push(emptyBox);
        }

        normalList.forEach(m => normalNodes.push(patchCardEl(m)));

        if (otherList.length > 0) {
            let toggleBtn = existingMap.get('__fold__');
            if (!toggleBtn) {
                toggleBtn = document.createElement('button');
                toggleBtn.type = 'button';
                toggleBtn.dataset.mhKey = '__fold__';
                toggleBtn.className = 'mh-fold-toggle';
                toggleBtn.onclick = () => {
                    STATE.showOtherMedia = !STATE.showOtherMedia;
                    scheduleRender();
                };
            }
            const foldSig = `${STATE.showOtherMedia ? 1 : 0}|${otherList.length}`;
            if (toggleBtn._mhFoldSig !== foldSig) {
                toggleBtn._mhFoldSig = foldSig;
                const arrowCls = STATE.showOtherMedia ? 'mh-fold-arrow expanded' : 'mh-fold-arrow';
                const label = STATE.showOtherMedia
                    ? `收起其他 ${otherList.length} 项`
                    : `显示其他 ${otherList.length} 项`;
                toggleBtn.innerHTML = safeHTML(
                    `<span>${label}</span><span class="${arrowCls}"><svg xmlns="http://www.w3.org/2000/svg" width="10" height="10" viewBox="0 0 10 10" fill="none"><path d="M2 3.5L5 6.5L8 3.5" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg></span>`
                );
            }
            normalNodes.push(toggleBtn);
        }

        if (pinnedContainer) {
            syncChildrenInOrder(pinnedContainer, pinnedNodes);
            const hasPinned = pinnedNodes.length > 0;
            const nextDisplay = hasPinned ? 'block' : 'none';
            if (pinnedContainer.style.display !== nextDisplay) {
                pinnedContainer.style.display = nextDisplay;
            }
            container.classList.toggle('has-pinned', hasPinned);
            container.style.display = (hasPinned && normalNodes.length === 0) ? 'none' : '';
        }

        syncChildrenInOrder(container, normalNodes);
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
                stopTaskPolling();
                clearCacheSession(true);
                CACHE_STATE.tracks = [];
                CACHE_STATE.selectedVideoId = '';
                CACHE_STATE.selectedAudioId = '';
                CACHE_STATE.trackSeqCounter = { v: 0, a: 0 };
                CACHE_STATE.message = '';
                CACHE_STATE.messageType = '';

                if (IS_TOP && isKnownYtDlpSite()) {
                    addMedia(createPageMediaItem());
                }
                syncActiveTasksFromServer(true);
                // B站等 SPA 后退常伴随二次 replaceState，延迟 400ms 再兜底对账一次防首次回填被清空
                if (spaResyncTimer) clearTimeout(spaResyncTimer);
                const spaSession = PAGE_SESSION_ID;
                spaResyncTimer = setTimeout(() => {
                    spaResyncTimer = null;
                    if (PAGE_SESSION_ID === spaSession) syncActiveTasksFromServer(true);
                }, 400);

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
        // 浏览器前进/后退走 bfcache 恢复时重新对账活跃任务
        window.addEventListener('pageshow', () => {
            if (!IS_TOP) return;
            handleUrlChange();
            syncActiveTasksFromServer(true);
        });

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