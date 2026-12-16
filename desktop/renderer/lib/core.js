/* ============================================================
 * core.js — 预拆分包的基础层
 *
 * 从 幻梦AI 3.1.1 的 src/app/index.js 里抽出的「公共部分」：
 *   · 设置读写（与插件完全相同的 localStorage 键：huanmeng_config）
 *   · 供应商默认地址 / 默认模型 / 默认系统提示词
 *   · URL、模型名、Base64、DataURL、超时请求等纯工具
 *
 * 这一层不碰 Photoshop、不碰 DOM、不发业务请求。
 * 其它所有模块都通过 window.HuanmengCore（或 require）使用它。
 *
 * 原始位置：
 *   index.js:90-238   常量（地址、模型、系统提示词）
 *   index.js:1070-1165 模型名解析
 *   index.js:1287-1306 URL 规范化
 *   index.js:1948-1968 toNumber / normalizeApiKey
 *   index.js:4107-4248 Config（只保留 settings 部分）
 * ============================================================ */
(function (root, factory) {
    'use strict';
    var api = factory(root);
    if (typeof module === 'object' && module.exports) module.exports = api;
    if (root) root.HuanmengCore = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
    'use strict';

    var VERSION = '5.10.5';

    /* ---------------- 五渠道默认值 ---------------- */
    var DEFAULTS = {
        grsDefaultBaseUrl: 'https://grsaiapi.com',
        grsChinaBaseUrl: 'https://grsai.dakka.com.cn',
        grsRegion: 'domestic',
        googleBaseUrl: 'https://generativelanguage.googleapis.com',
        googleApiUrl: 'https://generativelanguage.googleapis.com',
        googleApiKey: '',
        googleImageModel: 'gemini-nano-banana-3',
        googleChatModel: 'gemini-4-hydrogen',
        googleCustomModels: '',
        googleBackground: 'auto',
        googleThinkingLevel: 'auto',
        googleOutputFormat: 'text_image',
        googleWebSearch: false,
        googleImageSearch: false,
        googleStopSequences: [],
        googleAutoClash: true,
        newApiBaseUrl: 'https://api.momoapi.icu',
        momoApiUrl: 'https://api.momoapi.icu',
        momoApiKey: '',
        polishModel: '',
        captureMaxDim: 0,
        googleFlowBaseUrl: 'http://127.0.0.1:18765',
        vertexBaseUrl: 'https://aiplatform.googleapis.com',
        vertexApiUrl: 'https://aiplatform.googleapis.com',
        vertexApiKey: '',
        vertexProjectId: '',
        vertexLocation: 'global',
        vertexImageModel: 'gemini-nano-banana-3',
        vertexChatModel: 'gemini-4-hydrogen',
        vertexCustomModels: '',
        grsChatModel: 'grs/gemini-3.8-flash',
        grsCustomModels: '',
        imageModel: 'google-flow/flow-auto',
        activeChannel: '',
        imageResolution: 'auto',
        imageAspectRatio: 'auto',
        textSystemPromptPositive: '准确理解用户目标，优先给出可直接执行、结构清晰且与当前图像工作流相关的回答。',
        textSystemPromptNegative: '不要编造不存在的接口结果、文件状态或执行结果；不要忽略用户明确的格式、范围和安全约束。',
        imageSystemPromptPositive: '按以下编辑目标直接作用于输入图像，优先确保目标修改效果清晰可见、质感真实自然；所有未提及的区域保持与原图一致的构图、透视、人物身份与光影连贯，输出单张完整高清成图。',
        imageSystemPromptNegative: '禁止画面裁切偏移、人物身份漂移、肢体五官畸形、塑料涂抹感、多余文字水印、边框或拼图。'
    };

    /* ---------------- 日志 ---------------- */
    var logger = (root.console || { log: function () {} });

    function setLogger(next) {
        if (next && typeof next.log === 'function') logger = next;
    }

    function log() {
        try {
            if (logger && typeof logger.log === 'function') logger.log.apply(logger, arguments);
        } catch (ignore) {}
    }

    /* ---------------- 设置 ---------------- */
    var CONFIG_KEY = 'huanmeng_config';
    var memorySettings = null;

    function readStoredConfig() {
        try {
            var storage = root.localStorage;
            if (!storage) return null;
            var raw = storage.getItem(CONFIG_KEY);
            if (!raw) return null;
            var parsed = JSON.parse(raw);
            return parsed && typeof parsed === 'object' ? parsed : null;
        } catch (error) {
            log('[core] 读取配置失败:', error);
            return null;
        }
    }

    /**
     * 读取设置。优先级：configure() 传入的 > localStorage 里的 > 默认值。
     * 与插件一致：设置存放在 huanmeng_config 的 settings 字段里。
     */
    function getSettings() {
        if (memorySettings) return memorySettings;
        var config = readStoredConfig();
        memorySettings = Object.assign({}, DEFAULTS, (config && config.settings) || {});
        return memorySettings;
    }

    /** 覆盖/合并设置（不会写盘）。 */
    function configure(patch) {
        var base = getSettings();
        memorySettings = Object.assign({}, base, patch && patch.settings ? patch.settings : (patch || {}));
        return memorySettings;
    }

    /** 合并并写回 localStorage（与插件共用同一份配置）。 */
    function saveSettings(patch) {
        var next = Object.assign({}, getSettings(), patch || {});
        memorySettings = next;
        try {
            var storage = root.localStorage;
            if (!storage) return false;
            var config = readStoredConfig() || {};
            config.settings = Object.assign({}, config.settings || {}, next);
            storage.setItem(CONFIG_KEY, JSON.stringify(config));
            return true;
        } catch (error) {
            log('[core] 保存配置失败:', error);
            return false;
        }
    }

    function resetSettingsCache() {
        memorySettings = null;
    }

    /* ---------------- 数值 / 文本工具 ---------------- */

    /** UXP 的 UnitValue / 普通数字都能转成 number。 */
    function toNumber(value) {
        if (value && typeof value === 'object' && value._value !== undefined) {
            return Number(value._value) || 0;
        }
        return Number(value) || 0;
    }

    function clamp(value, min, max) {
        var numeric = Number(value);
        if (!isFinite(numeric)) numeric = min;
        return numeric < min ? min : (numeric > max ? max : numeric);
    }

    function normalizeApiKey(key) {
        return String(key == null ? '' : key).replace(/\s+/g, '').trim();
    }

    function normalizeBaseUrl(baseUrl, fallbackBaseUrl) {
        var raw = String(baseUrl || fallbackBaseUrl || '').trim();
        return raw.replace(/\/+$/, '');
    }

    function joinApiUrl(baseUrl, path) {
        // 用户填接口地址时经常带 /v1 或 /v1beta；下面的 endpoint 自己已经带版本前缀，
        // 不剥掉就会变成 /v1/v1/...，请求直接 404。
        var base = normalizeBaseUrl(baseUrl, '').replace(/\/v1(beta1?)?$/i, '');
        var suffix = String(path || '');
        if (!suffix) return base;
        return base + (suffix.charAt(0) === '/' ? suffix : '/' + suffix);
    }

    /** 返回 URL 的纯主机名（小写），只做轻量解析，兼容 UXP 环境。 */
    function hostnameOfUrl(rawUrl) {
        var m = String(rawUrl || '').trim().match(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/([^/?#]+)/);
        if (!m) return '';
        var authority = m[1];
        var at = authority.lastIndexOf('@');
        if (at >= 0) authority = authority.slice(at + 1);
        authority = authority.replace(/:\d+$/, '');
        return authority.toLowerCase();
    }

    /* ---------------- 模型名 ---------------- */

    var KNOWN_PROVIDER_PREFIXES = [
        ['google-flow/', 'google-flow'],
        ['flow/', 'google-flow'],
        ['google-ai-studio/', 'google'],
        ['aistudio/', 'google'],
        ['google/', 'google'],
        ['vertex-ai/', 'vertex-ai'],
        ['vertex/', 'vertex-ai'],
        ['newapi-openai/', 'newapi-openai'],
        ['newapi-gemini/', 'newapi-gemini'],
        ['newapi/', 'newapi'],
        ['momo/', 'momo'],
        ['grs/', 'grs']
    ];

    /** 仅剥离已知渠道前缀，保留多段上游模型名（如 black-forest-labs/FLUX.1-dev、Qwen/Qwen2.5-VL-72B）。 */
    function getModelName(modelValue) {
        var text = String(modelValue || '').trim();
        if (!text) return 'gemini-nano-banana-2.1';
        var lower = text.toLowerCase();
        for (var i = 0; i < KNOWN_PROVIDER_PREFIXES.length; i++) {
            var pfx = KNOWN_PROVIDER_PREFIXES[i][0];
            if (lower.indexOf(pfx) === 0) {
                return text.slice(pfx.length).trim() || text;
            }
        }
        return text;
    }

    function getModelKey(modelValue) {
        return String(getModelName(modelValue) || '').trim().toLowerCase();
    }

    /**
     * 解析「provider/model」形式的选择值，保留多级斜杠模型名。
     */
    function parseModelSelection(modelValue) {
        var raw = String(modelValue || '').trim();
        if (!raw) return { raw: '', provider: '', model: '' };
        var lower = raw.toLowerCase();

        for (var i = 0; i < KNOWN_PROVIDER_PREFIXES.length; i++) {
            var pfx = KNOWN_PROVIDER_PREFIXES[i][0];
            var prov = KNOWN_PROVIDER_PREFIXES[i][1];
            if (lower.indexOf(pfx) === 0) {
                var stripped = raw.slice(pfx.length).trim();
                if (prov === 'newapi') {
                    return {
                        raw: raw,
                        provider: stripped.toLowerCase().indexOf('gemini') > -1 ? 'newapi-gemini' : 'newapi-openai',
                        model: stripped
                    };
                }
                return { raw: raw, provider: prov, model: stripped };
            }
        }

        var model = getModelName(raw);
        var modelKey = String(model || '').toLowerCase();
        if (isGrsNanoBananaModel(modelKey) || isGrsGptImageModel(modelKey)) {
            return { raw: raw, provider: 'grs', model: model };
        }
        if (modelKey.indexOf('gemini') > -1) return { raw: raw, provider: 'google', model: model };
        return { raw: raw, provider: '', model: model };
    }

    function buildModelValue(provider, modelName) {
        var clean = String(getModelName(modelName) || '').trim();
        if (!clean) return '';
        if (!provider) return clean;
        return String(provider).toLowerCase() + '/' + clean;
    }

    var GRS_GPT_IMAGE_MODELS = [
        'gpt-image-2', 'gpt-imagine-2', 'gpt-image-2-vip',
        'gpt-image-2.5', 'gpt-image-2.5-flare', 'gpt-image-2.5-sunburst',
        'gpt-image-2.6', 'gpt-image-2.6-flare', 'gpt-image-2.6-sunburst'
    ];

    /**
     * GRS 模型支持的最高分辨率档（同步自 2026-12-10 grsai.com/zh/models 及 Apifox 新版文档）。
     * 注：Grsai 官方公告明确 nano-banana-3 渠道仅支持 1K/2K/4K（不支持 8K），8K 档位将自动安全夹取到 4K。
     * 键统一用小写模型名。
     */
    var GRS_MODEL_MAX_RESOLUTION = {
        'nano-banana-3': '4K',
        'nano-banana-3-pro': '4K',
        'nano-banana-3-vt': '4K',
        'nano-banana-3-lite': '1K',
        'nano-banana-3-cl': '1K',
        'nano-banana-3-2k-cl': '2K',
        'nano-banana-3-4k-cl': '4K',
        'nano-banana-3-vip': '2K',
        'nano-banana-3-4k-vip': '4K',
        'gemini-nano-banana-3': '4K',
        'gemini-nano-banana-2.1': '4K',
        'nano-banana-2.1': '4K',
        'nano-banana-2': '4K',
        'nano-banana-pro': '4K',
        'nano-banana-pro-vt': '4K',
        'nano-banana': '1K',
        'nano-banana-2-lite': '1K',
        'nano-banana-fast': '1K',
        'nano-banana-2-cl': '1K',
        'nano-banana-pro-cl': '1K',
        'nano-banana-2-2k-cl': '2K',
        'nano-banana-2-4k-cl': '4K',
        'nano-banana-pro-vip': '2K',
        'nano-banana-pro-4k-vip': '4K',
        'gpt-image-2': '1K',
        'gpt-imagine-2': '1K',
        'gpt-image-2-vip': '4K',
        'gpt-image-2.5': '1K',
        'gpt-image-2.5-flare': '4K',
        'gpt-image-2.5-sunburst': '4K',
        'gpt-image-2.6': '1K',
        'gpt-image-2.6-flare': '4K',
        'gpt-image-2.6-sunburst': '4K'
    };

    /** 固定分辨率通道模型（如 CL / 4K VIP 仅支持单一档位，避免自动传错档位）。 */
    var GRS_MODEL_FIXED_RESOLUTION = {
        'nano-banana-3-cl': '1K',
        'nano-banana-3-2k-cl': '2K',
        'nano-banana-3-4k-cl': '4K',
        'nano-banana-3-4k-vip': '4K',
        'nano-banana-2-cl': '1K',
        'nano-banana-pro-cl': '1K',
        'nano-banana-2-2k-cl': '2K',
        'nano-banana-2-4k-cl': '4K',
        'nano-banana-pro-4k-vip': '4K'
    };

    function getGrsMaxResolution(modelKey) {
        var key = getModelKey(modelKey);
        if (GRS_MODEL_MAX_RESOLUTION[key]) return GRS_MODEL_MAX_RESOLUTION[key];
        // 动态兼容未来 nano-banana 变体（Grsai 渠道最高 4K，防止被误降级为 1K 或误发 8K）
        if (key.indexOf('nano-banana') > -1) {
            if (/-4k\b/.test(key)) return '4K';
            if (/-2k\b/.test(key)) return '2K';
            if (/-cl\b/.test(key) || /-lite\b/.test(key) || /-fast\b/.test(key)) return '1K';
            if (/-vip\b/.test(key)) return '2K';
            if (/nano-banana-(?:[2-9]|pro)/.test(key)) return '4K';
        }
        if (isGrsGptImageModel(key) && (/-vip\b|-sunburst\b|-flare\b/.test(key))) return '4K';
        return '1K';
    }

    function getGrsFixedResolution(modelKey) {
        var key = getModelKey(modelKey);
        if (GRS_MODEL_FIXED_RESOLUTION[key]) return GRS_MODEL_FIXED_RESOLUTION[key];
        if (key.indexOf('nano-banana') > -1) {
            if (/-4k-(?:cl|vip)\b/.test(key)) return '4K';
            if (/-2k-cl\b/.test(key)) return '2K';
            if (/-cl\b/.test(key)) return '1K';
        }
        return '';
    }

    /** 仅识别 GRS 的 GPT Image 2.x 系列，避免把 New API 的 OpenAI gpt-image-1 误判为 GRS。 */
    function isGrsGptImageModel(modelKey) {
        var key = getModelKey(modelKey);
        return GRS_GPT_IMAGE_MODELS.indexOf(key) > -1
            || /^gpt-image-2\b|^gpt-image-2\.|^gpt-imagine-2/i.test(key);
    }

    function isGrsNanoBananaModel(modelKey) {
        return getModelKey(modelKey).indexOf('nano-banana') === 0;
    }

    function isGrsChatModel(modelKey) {
        var key = getModelKey(modelKey);
        return key.indexOf('gpt-6') === 0 || key.indexOf('gpt-5') === 0
            || key.indexOf('gpt-4') === 0 || key.indexOf('gemini') === 0
            || key.indexOf('claude') === 0;
    }

    function isNewApiProvider(provider) {
        var value = String(provider || '').toLowerCase();
        return value === 'newapi' || value.indexOf('newapi-') === 0 || value === 'momo';
    }

    /* ---------------- Base64 / DataURL ---------------- */

    function base64ToUint8Array(base64) {
        var text = String(base64 || '').replace(/^data:[^;]+;base64,/, '').replace(/\s+/g, '');
        var binary = (typeof atob === 'function' ? atob(text) : Buffer.from(text, 'base64').toString('binary'));
        var bytes = new Uint8Array(binary.length);
        for (var i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        return bytes;
    }

    function uint8ArrayToBase64(bytes) {
        var binary = '';
        var chunk = 0x8000;
        for (var i = 0; i < bytes.length; i += chunk) {
            binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
        }
        return (typeof btoa === 'function' ? btoa(binary) : Buffer.from(binary, 'binary').toString('base64'));
    }

    function arrayBufferToBase64(buffer) {
        return uint8ArrayToBase64(new Uint8Array(buffer));
    }

    function base64ToArrayBuffer(base64) {
        return base64ToUint8Array(base64).buffer;
    }

    function detectImageMimeType(buffer, headerValue) {
        var header = String(headerValue || '').split(';')[0].trim().toLowerCase();
        if (/^image\/(?:png|jpe?g|webp|gif)$/.test(header)) {
            return header === 'image/jpg' ? 'image/jpeg' : header;
        }
        var bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer || 0);
        if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
        if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
        if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
            && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return 'image/webp';
        if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) return 'image/gif';
        return 'image/png';
    }

    function detectBase64ImageMime(base64) {
        var raw = String(base64 || '').replace(/^data:[^;]+;base64,/, '').replace(/\s+/g, '');
        if (!raw) return 'image/png';
        // 前 16 个字符的 Base64 足以解码前 12 字节魔数
        if (raw.indexOf('/9j/') === 0) return 'image/jpeg';
        if (raw.indexOf('iVBORw0KGgo') === 0) return 'image/png';
        if (raw.indexOf('UklGR') === 0) return 'image/webp';
        if (raw.indexOf('R0lGOD') === 0) return 'image/gif';
        try {
            var bytes = base64ToUint8Array(raw.slice(0, 24));
            return detectImageMimeType(bytes);
        } catch (ignore) {
            return 'image/png';
        }
    }

    function dataUrlToParts(dataUrl) {
        var match = String(dataUrl || '').match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/s);
        if (!match) return null;
        return { mimeType: match[1].toLowerCase(), base64: match[2] };
    }

    function toDataUrl(base64, mimeType) {
        var text = String(base64 || '').trim();
        if (/^data:image\//i.test(text)) return text;
        var clean = text.replace(/\s+/g, '');
        var mime = mimeType || detectBase64ImageMime(clean);
        return 'data:' + mime + ';base64,' + clean;
    }

    /** 把远程 URL 下载成 data URL（UXP 里没有图片解码器，回图必须走这一手）。 */
    async function fetchAsDataUrl(url, options) {
        var opts = options || {};
        if (/^data:/i.test(String(url || ''))) return String(url);
        var response = await fetchWithTimeout(url, {
            method: 'GET',
            signal: opts.signal,
            timeout: opts.timeout || 120000
        });
        if (!response.ok) throw new Error('图片下载失败: ' + response.status);
        var buffer = await response.arrayBuffer();
        var mimeType = detectImageMimeType(buffer, response.headers && response.headers.get && response.headers.get('content-type'));
        return 'data:' + mimeType + ';base64,' + arrayBufferToBase64(buffer);
    }

    /* ---------------- HTTP ---------------- */

    /**
     * Google AI Studio 渠道请求前自动确认内置 Clash 已开启。
     * 仅桌面版生效；其他渠道 URL 与关闭该开关时直接跳过。
     */
    async function ensureAutoClashForUrl(url) {
        try {
            if (!root.ZhuangDesktop || typeof root.ZhuangDesktop.ensureGoogleClash !== 'function') return;
            var s = getSettings();
            if (s.googleAutoClash === false) return;
            // 严格跟随当前渠道：只有选中 Google AI Studio 时才自动开启内置 Clash
            var activeChannel = String(s.activeChannel || '').trim().toLowerCase();
            if (!activeChannel) {
                var parsed = parseModelSelection(s.imgModel || '');
                activeChannel = String(parsed.provider || '').toLowerCase();
            }
            if (activeChannel === 'aistudio' || activeChannel === 'google-ai-studio') activeChannel = 'google';
            if (activeChannel !== 'google') return;
            var host = hostnameOfUrl(url);
            if (!host) return;
            var baseHost = hostnameOfUrl(s.googleApiUrl || DEFAULTS.googleApiUrl);
            var isGoogleAiStudio = host === 'generativelanguage.googleapis.com'
                || host === 'aistudio.google.com'
                || (!!baseHost && host === baseHost);
            if (!isGoogleAiStudio) return;
            await root.ZhuangDesktop.ensureGoogleClash({ apiHost: host });
        } catch (ignore) {}
    }

    function sleep(ms) {
        return new Promise(function (resolve) { setTimeout(resolve, ms); });
    }

    function abortError() {
        var error = new Error('请求已取消');
        error.name = 'AbortError';
        return error;
    }

    /**
     * 带超时的 fetch，并支持外部 AbortSignal。
     * 返回原生 Response；超时/取消统一抛 AbortError。
     */
    async function fetchWithTimeout(url, options) {
        var opts = options || {};
        await ensureAutoClashForUrl(url);
        var timeout = Number(opts.timeout) > 0 ? Number(opts.timeout) : 180000;
        var controller = new AbortController();
        var timedOut = false;
        var timer = setTimeout(function () { timedOut = true; controller.abort(); }, timeout);
        var external = opts.signal;
        var onExternalAbort = null;
        if (external) {
            if (external.aborted) {
                clearTimeout(timer);
                throw abortError();
            }
            onExternalAbort = function () { controller.abort(); };
            external.addEventListener('abort', onExternalAbort, { once: true });
        }
        try {
            return await fetch(url, {
                method: opts.method || 'GET',
                headers: opts.headers,
                body: opts.body,
                signal: controller.signal
            });
        } catch (error) {
            if (error && error.name === 'AbortError') {
                if (external && external.aborted) throw abortError();
                throw Object.assign(new Error('请求超时'), { name: 'TimeoutError', timedOut: true });
            }
            if (timedOut) throw Object.assign(new Error('请求超时'), { name: 'TimeoutError', timedOut: true });
            throw error;
        } finally {
            clearTimeout(timer);
            if (external && onExternalAbort && typeof external.removeEventListener === 'function') {
                try { external.removeEventListener('abort', onExternalAbort); } catch (ignore) {}
            }
        }
    }

    /**
     * 统一的 JSON 请求：永不抛异常，返回 { ok, status, data, text, error, aborted, timedOut }。
     * 出错时尽量把服务端错误消息带出来，并保留取消/超时语义。
     */
    async function requestJson(url, options) {
        var opts = options || {};
        try {
            var response = await fetchWithTimeout(url, opts);
            var text = await response.text();
            var data = null;
            try { data = text ? JSON.parse(text) : null; } catch (parseError) {}
            if (!response.ok) {
                return {
                    ok: false,
                    status: response.status,
                    data: data,
                    text: text,
                    aborted: false,
                    timedOut: false,
                    error: extractApiError(data, text) || ('请求失败: ' + response.status)
                };
            }
            return { ok: true, status: response.status, data: data, text: text, aborted: false, timedOut: false };
        } catch (error) {
            var isAborted = !!(error && error.name === 'AbortError') || !!(opts.signal && opts.signal.aborted);
            var isTimedOut = !!(error && (error.timedOut || error.name === 'TimeoutError'));
            return {
                ok: false,
                status: 0,
                data: null,
                text: '',
                aborted: isAborted,
                timedOut: isTimedOut,
                error: error && error.message ? error.message : String(error)
            };
        }
    }

    function extractApiError(data, text, fallback) {
        if (data && data.error) {
            if (typeof data.error === 'string') return data.error;
            if (data.error.message) return String(data.error.message);
            try { return JSON.stringify(data.error).slice(0, 300); } catch (ignore) {}
        }
        if (data && data.message) return String(data.message);
        if (data && data.msg) return String(data.msg);
        var raw = String(text || '');
        if (raw) {
            try {
                var parsed = JSON.parse(raw);
                if (parsed && parsed.error) {
                    return typeof parsed.error === 'string' ? parsed.error : (parsed.error.message || raw.slice(0, 300));
                }
                if (parsed && (parsed.message || parsed.msg)) return String(parsed.message || parsed.msg);
            } catch (ignore) {}
            return raw.slice(0, 300);
        }
        return fallback || '';
    }

    /** 把常见英文错误翻译成用户能看懂的提示（沿用插件里的几个判定）。 */
    function friendlyError(message) {
        var text = String(message || '');
        if (text.indexOf('invalid_api_key') > -1) return 'API 密钥无效，请检查密钥';
        if (text.indexOf('quota_exceeded') > -1) return 'API 配额已用尽，请稍后再试';
        if (text.indexOf('rate_limit_exceeded') > -1) return '请求频率过高，请稍后再试';
        return text;
    }

    function uniqueId(prefix) {
        return (prefix || 'hm') + '_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);
    }

    function formatTimestamp(date) {
        return (date || new Date()).toLocaleString('zh-CN');
    }

    return {
        VERSION: VERSION,
        DEFAULTS: DEFAULTS,
        CONFIG_KEY: CONFIG_KEY,

        setLogger: setLogger,
        log: log,

        getSettings: getSettings,
        configure: configure,
        saveSettings: saveSettings,
        resetSettingsCache: resetSettingsCache,

        toNumber: toNumber,
        clamp: clamp,
        normalizeApiKey: normalizeApiKey,
        normalizeBaseUrl: normalizeBaseUrl,
        joinApiUrl: joinApiUrl,
        hostnameOfUrl: hostnameOfUrl,

        getModelName: getModelName,
        getModelKey: getModelKey,
        parseModelSelection: parseModelSelection,
        buildModelValue: buildModelValue,
        isGrsGptImageModel: isGrsGptImageModel,
        isGrsNanoBananaModel: isGrsNanoBananaModel,
        isGrsChatModel: isGrsChatModel,
        getGrsMaxResolution: getGrsMaxResolution,
        getGrsFixedResolution: getGrsFixedResolution,
        GRS_MODEL_MAX_RESOLUTION: GRS_MODEL_MAX_RESOLUTION,
        GRS_MODEL_FIXED_RESOLUTION: GRS_MODEL_FIXED_RESOLUTION,
        isNewApiProvider: isNewApiProvider,

        base64ToUint8Array: base64ToUint8Array,
        uint8ArrayToBase64: uint8ArrayToBase64,
        arrayBufferToBase64: arrayBufferToBase64,
        base64ToArrayBuffer: base64ToArrayBuffer,
        detectImageMimeType: detectImageMimeType,
        detectBase64ImageMime: detectBase64ImageMime,
        dataUrlToParts: dataUrlToParts,
        toDataUrl: toDataUrl,
        fetchAsDataUrl: fetchAsDataUrl,
        ensureAutoClashForUrl: ensureAutoClashForUrl,

        sleep: sleep,
        fetchWithTimeout: fetchWithTimeout,
        requestJson: requestJson,
        extractApiError: extractApiError,
        friendlyError: friendlyError,
        abortError: abortError,

        uniqueId: uniqueId,
        formatTimestamp: formatTimestamp
    };
});
