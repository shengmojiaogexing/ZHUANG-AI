/* ============================================================
 * provider-api.js — 五渠道生图与对话请求层（v5.9）
 *
 * 支持 5 大渠道：
 *   1. google-flow  本地 Aurora Flow Studio（自动判断传选区 / 续改）
 *   2. google       Google AI Studio 官方（Nano Banana / Gemini 4 对话）
 *   3. vertex-ai    Google Vertex AI（Express Key 免 Project 或 GCP 标准模式）
 *   4. grs          GRS 官方（Nano Banana / GPT Image，轮询取图 + 对话）
 *   5. newapi       New API 中转（自动兼容 OpenAI Images / Chat 与 Gemini）
 * ============================================================ */
(function (root, factory) {
    'use strict';
    var api = factory(root);
    if (typeof module === 'object' && module.exports) module.exports = api;
    if (root) root.HuanmengProviderApi = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
    'use strict';

    function core() {
        if (root.HuanmengCore) return root.HuanmengCore;
        if (typeof require === 'function') {
            try { return require('./core.js'); } catch (ignore) {}
        }
        throw new Error('HuanmengCore 未加载');
    }

    function modelConfig() {
        if (root.HuanmengModelConfig) return root.HuanmengModelConfig;
        if (typeof require === 'function') {
            try { return require('./model-config.js'); } catch (ignore) {}
        }
        throw new Error('HuanmengModelConfig 未加载');
    }

    function settingsOf(options) {
        return (options && options.settings) || core().getSettings();
    }

    function apiUrl(baseUrl, path) {
        var base = String(baseUrl || '').replace(/\/+$/, '').replace(/\/v1$/i, '');
        return core().joinApiUrl(base, path);
    }

    function normalizeImageInput(image) {
        var text = String(image || '').trim();
        if (!text) return '';
        if (/^data:image\//i.test(text) || /^https?:\/\//i.test(text)) return text;
        return core().toDataUrl(text);
    }

    function collectImages(options, limit) {
        var list = [];
        if (options && options.imageBase64) list.push(normalizeImageInput(options.imageBase64));
        var refs = options && Array.isArray(options.referenceImages) ? options.referenceImages : [];
        refs.forEach(function (item) { list.push(normalizeImageInput(item)); });
        return list.filter(Boolean).slice(0, limit || 8);
    }

    function normalizeGrsModelName(modelValue) {
        var name = core().getModelName(modelValue);
        if (String(name).toLowerCase() === 'gpt-imagine-2') return 'gpt-image-2';
        return name;
    }

    /* ---------------- 路由解析（五渠道） ---------------- */

    function resolveRoute(modelValue, settings) {
        var coreApi = core();
        var safe = settings || coreApi.getSettings();
        var parsed = coreApi.parseModelSelection(modelValue);
        var provider = String(parsed.provider || '').toLowerCase();
        var model = parsed.model || coreApi.getModelName(modelValue);

        function make(name, apiKey, baseUrl, extra) {
            return Object.assign({
                provider: name,
                model: model,
                apiKey: apiKey || '',
                baseUrl: baseUrl || ''
            }, extra || {});
        }

        if (provider === 'google-flow' || provider === 'flow') {
            return make('google-flow', safe.googleFlowApiKey || '', safe.googleFlowApiUrl || coreApi.DEFAULTS.googleFlowBaseUrl, {
                apiKeyOptional: true,
                missingKeyMessage: '请先启动桌面端 Aurora Flow Studio（默认 http://127.0.0.1:18765）'
            });
        }

        if (provider === 'google' || provider === 'aistudio' || provider === 'google-ai-studio') {
            return make('google', safe.googleApiKey || '', safe.googleApiUrl || coreApi.DEFAULTS.googleBaseUrl, {
                missingKeyMessage: '请先在设置中配置 Google AI Studio API Key'
            });
        }

        if (provider === 'vertex-ai' || provider === 'vertex') {
            return make('vertex-ai', safe.vertexApiKey || '', safe.vertexApiUrl || coreApi.DEFAULTS.vertexBaseUrl, {
                projectId: String(safe.vertexProjectId || '').trim(),
                location: String(safe.vertexLocation || coreApi.DEFAULTS.vertexLocation || 'global').trim() || 'global',
                missingKeyMessage: '请先在设置中配置 Vertex AI API Key（Express Key 或 Access Token）'
            });
        }

        if (provider === 'momo') {
            return make('momo', safe.momoApiKey, safe.momoApiUrl || 'https://api.momoapi.icu', {
                missingKeyMessage: '请先在设置中配置墨墨API 密钥'
            });
        }

        if (coreApi.isNewApiProvider(provider) || provider === 'newapi') {
            return make(provider || 'newapi', safe.newApiKey, safe.newApiUrl || coreApi.DEFAULTS.newApiBaseUrl, {
                missingKeyMessage: '请先在设置中配置 New API 地址和密钥'
            });
        }

        // 默认：GRS
        var grsBase = safe.grsRegion === 'overseas'
            ? coreApi.DEFAULTS.grsDefaultBaseUrl
            : (safe.grsRegion === 'domestic'
                ? coreApi.DEFAULTS.grsChinaBaseUrl
                : (safe.imgApiUrl || coreApi.DEFAULTS.grsChinaBaseUrl));
        return make('grs', safe.imgApiKey || safe.chatApiKey, grsBase, {
            missingKeyMessage: '请先在设置中配置 GRS API 密钥'
        });
    }

    function validateRoute(route) {
        if (!route) return { valid: false, message: '无法解析模型渠道' };
        if (!route.apiKey && !route.apiKeyOptional) {
            return { valid: false, message: route.missingKeyMessage || '缺少 API 密钥' };
        }
        if (core().isNewApiProvider(route.provider) && !route.baseUrl) {
            return { valid: false, message: '请先在设置中配置 New API 地址' };
        }
        return { valid: true, route: route };
    }

    async function postJson(url, body, options) {
        var opts = options || {};
        var headers = Object.assign({ 'Content-Type': 'application/json' }, opts.headers || {});
        return core().requestJson(url, {
            method: opts.method || 'POST',
            headers: headers,
            body: body == null ? undefined : JSON.stringify(body),
            timeout: opts.timeout || 240000,
            signal: opts.signal
        });
    }

    function fail(provider, message) {
        return { success: false, error: (provider ? provider + '：' : '') + message };
    }

    /* ---------------- 1. Google Flow 本地协作 ---------------- */

    async function generateGoogleFlow(options) {
        var coreApi = core();
        var baseUrl = String(options.baseUrl || coreApi.DEFAULTS.googleFlowBaseUrl || 'http://127.0.0.1:18765').replace(/\/+$/, '');
        var modelName = String(coreApi.getModelName(options.model) || 'flow-auto').toLowerCase();

        // 优先使用上层智能判断传入的 contextMode；若未传则按模型名兜底
        var contextMode = String(options.contextMode || '').toLowerCase();
        if (!contextMode) {
            contextMode = (modelName === 'context-edit' || modelName === 'text-continue') ? 'text-continue' : 'image-edit';
        }
        var isTextContinue = contextMode === 'text-continue';

        var images = [];
        if (isTextContinue) {
            var refsOnly = options && Array.isArray(options.referenceImages) ? options.referenceImages : [];
            images = refsOnly.map(normalizeImageInput).filter(Boolean).slice(0, 8);
        } else {
            images = collectImages(options, 8);
        }

        var config = modelConfig().getModelImageConfig(options.model, options.sizeHint, options.imageResolution);
        var cleanPrompt = String(options.rawPrompt != null ? options.rawPrompt : (options.prompt || '')).trim();
        var body = {
            model: modelName,
            prompt: cleanPrompt,
            images: images,
            contextMode: contextMode,
            aspectRatio: options.aspectRatio && String(options.aspectRatio).toLowerCase() !== 'auto'
                ? options.aspectRatio
                : (config && config.aspectRatio ? config.aspectRatio : 'auto'),
            resolution: options.imageResolution || options.imageSize || 'auto',
            count: Math.max(1, Math.min(4, Number(options.n) || 1)),
            sessionId: options.sessionId || ''
        };

        var headers = { 'Content-Type': 'application/json' };
        var apiKey = coreApi.normalizeApiKey(options.apiKey);
        if (apiKey) headers.Authorization = 'Bearer ' + apiKey;

        var abortHandler = null;
        if (options.signal && typeof options.signal.addEventListener === 'function') {
            abortHandler = function () {
                try {
                    postJson(apiUrl(baseUrl, '/v1/flow/abort'), {}, { headers: headers, timeout: 5000 }).catch(function () {});
                } catch (ignore) {}
            };
            options.signal.addEventListener('abort', abortHandler, { once: true });
        }

        var url = apiUrl(baseUrl, '/v1/flow/generate');
        try {
            var result = await postJson(url, body, { headers: headers, timeout: 440000, signal: options.signal });
            if (!result.ok) {
                if (result.aborted) return { success: false, error: '请求已取消' };
                if (result.timedOut) return fail('Google Flow', '请求超时（440s），请检查 Flow 页面生成状态');
                var errMsg = result.error || ('HTTP ' + result.status);
                if (result.status === 0) {
                    var inDesktop = !!(root && root.ZhuangDesktopRuntime);
                    errMsg = inDesktop
                        ? ('无法连接内置 Flow 服务 (' + baseUrl + ')，请尝试重启应用')
                        : ('无法连接桌面端 Flow 服务 (' + baseUrl + ')，请先启动桌面端 Aurora Studio');
                }
                return fail('Google Flow', errMsg);
            }
            if (result.data && result.data.success === false) {
                return fail('Google Flow', result.data.error || '生成失败');
            }
            return { success: true, data: result.data, provider: 'google-flow', endpoint: url, contextMode: contextMode };
        } finally {
            if (abortHandler && options.signal && typeof options.signal.removeEventListener === 'function') {
                try { options.signal.removeEventListener('abort', abortHandler); } catch (ignore) {}
            }
        }
    }

    /* ---------------- 2. GRS 生图（轮询取图） ---------------- */

    function isValidImageRefString(val) {
        if (typeof val !== 'string') return false;
        var s = val.trim();
        if (!s) return false;
        if (/^(https?:\/\/|data:image\/)/i.test(s)) return true;
        return s.length >= 128 && /^[A-Za-z0-9+/=\s]+$/.test(s);
    }

    function hasImagePayload(payload) {
        if (!payload) return false;
        if (typeof payload === 'string') return isValidImageRefString(payload);
        if (Array.isArray(payload)) return payload.some(hasImagePayload);
        if (typeof payload !== 'object') return false;
        var direct = ['url', 'image', 'image_url', 'img', 'b64_json', 'output', 'result_url', 'download_url', 'file_url'];
        for (var i = 0; i < direct.length; i++) {
            if (isValidImageRefString(payload[direct[i]])) return true;
        }
        var collections = ['data', 'result', 'results', 'output', 'outputs', 'images', 'artifacts'];
        for (var j = 0; j < collections.length; j++) {
            var v = payload[collections[j]];
            if (v != null && hasImagePayload(v)) return true;
        }
        return false;
    }

    function sleepWithSignal(ms, signal) {
        if (!signal) return core().sleep(ms);
        if (signal.aborted) return Promise.resolve();
        return new Promise(function (resolve) {
            var onAbort = function () { clearTimeout(t); resolve(); };
            var t = setTimeout(function () {
                try { signal.removeEventListener('abort', onAbort); } catch (ignore) {}
                resolve();
            }, ms);
            signal.addEventListener('abort', onAbort, { once: true });
        });
    }

    function formatErrorVal(val) {
        if (!val) return '';
        if (typeof val === 'string') return val;
        if (val.message) return String(val.message);
        try { return JSON.stringify(val).slice(0, 200); } catch (ignore) { return String(val); }
    }

    function formatGrsTerminalError(status, msg, fallback) {
        if (status === 'violation') {
            return msg ? ('内容违规，已被拒绝（' + msg + '）') : '内容违规，已被拒绝';
        }
        return msg || fallback || '绘图任务失败';
    }

    /**
     * Grsai 新版统一异步结果查询（Apifox 452409577e0）：
     *   GET /v1/api/result?id=<task_id>
     * 特别兼容 nano-banana-3 图层拆分多图输出：running 状态期间继续轮询，待 succeeded 返回完整 results 数组。
     */
    async function pollGrsApiResult(baseUrl, apiKey, taskId, signal) {
        var url = apiUrl(baseUrl, '/v1/api/result') + '?id=' + encodeURIComponent(String(taskId || ''));
        var consecutiveNetErrs = 0;
        for (var attempt = 0; attempt < 120; attempt++) {
            if (signal && signal.aborted) return { success: false, error: '请求已取消' };
            if (attempt > 0) await sleepWithSignal(2500, signal);
            if (signal && signal.aborted) return { success: false, error: '请求已取消' };
            var result = await core().requestJson(url, {
                method: 'GET',
                headers: { Authorization: 'Bearer ' + apiKey },
                timeout: 60000,
                signal: signal
            });
            if (!result.ok) {
                if (result.aborted) return { success: false, error: '请求已取消' };
                // Apifox 规范：400 可能返回 { id, status: "violation"|"failed", error: "..." }
                var errBody = result.data && typeof result.data === 'object' ? result.data : null;
                var errStatus = String(errBody && (errBody.status || errBody.state) || '').toLowerCase();
                if (errStatus === 'violation' || errStatus === 'failed' || errStatus === 'error') {
                    return { success: false, error: formatGrsTerminalError(errStatus, formatErrorVal(errBody.error || errBody.message || errBody.msg)) };
                }
                if (result.status === 0 || result.status >= 500) {
                    consecutiveNetErrs += 1;
                    if (consecutiveNetErrs >= 5) {
                        return { success: false, error: '网络连续异常，轮询中止：' + (result.error || ('HTTP ' + result.status)) };
                    }
                    continue;
                }
                return { success: false, error: '轮询任务失败: ' + (result.error || result.status) };
            }
            consecutiveNetErrs = 0;
            var payload = result.data;
            if (payload && payload.data && !Array.isArray(payload.data) && typeof payload.data === 'object') {
                payload = payload.data;
            }
            var status = String(payload && (payload.status || payload.state) || '').toLowerCase();
            var lastMsg = formatErrorVal(payload && (payload.error || payload.message || payload.msg || payload.failure_reason));
            if (status === 'failed' || status === 'failure' || status === 'error' || status === 'cancelled' || status === 'canceled' || status === 'violation') {
                return { success: false, error: formatGrsTerminalError(status, lastMsg) };
            }
            var isRunning = (status === 'running' || status === 'pending' || status === 'queued' || status === 'processing');
            if (status === 'succeeded' || status === 'success' || status === 'completed' || status === 'done') {
                if (hasImagePayload(payload)) return { success: true, data: result.data };
                return { success: false, error: '任务已完成但未返回可用图像。' + lastMsg };
            }
            if (!isRunning && hasImagePayload(payload)) {
                return { success: true, data: result.data };
            }
        }
        return { success: false, error: '任务处理超时，请稍后重试' };
    }

    async function pollGrsResult(baseUrl, apiKey, taskId, signal) {
        var url = apiUrl(baseUrl, '/v1/draw/result');
        var consecutiveNetErrs = 0;
        for (var attempt = 0; attempt < 120; attempt++) {
            if (signal && signal.aborted) return { success: false, error: '请求已取消' };
            if (attempt > 0) await sleepWithSignal(2500, signal);
            if (signal && signal.aborted) return { success: false, error: '请求已取消' };
            var result = await core().requestJson(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
                body: JSON.stringify({ id: taskId }),
                timeout: 60000,
                signal: signal
            });
            if (!result.ok) {
                if (result.aborted) return { success: false, error: '请求已取消' };
                if (result.status === 0 || result.status >= 500) {
                    consecutiveNetErrs += 1;
                    if (consecutiveNetErrs >= 5) {
                        return { success: false, error: '网络连续异常，轮询中止：' + (result.error || ('HTTP ' + result.status)) };
                    }
                    continue;
                }
                return { success: false, error: '轮询任务失败: ' + (result.error || result.status) };
            }
            consecutiveNetErrs = 0;
            var payload = result.data;
            if (payload && payload.data && !Array.isArray(payload.data) && typeof payload.data === 'object') {
                payload = payload.data;
            }
            var status = String(payload && (payload.status || payload.state) || '').toLowerCase();
            var lastMsg = formatErrorVal(payload && (payload.message || payload.msg || payload.error || payload.failure_reason));
            // 优先判断失败/违规终态，防止错误体里附带非图字段被误判为成功
            if (status === 'failed' || status === 'failure' || status === 'error' || status === 'cancelled' || status === 'canceled' || status === 'violation') {
                return { success: false, error: formatGrsTerminalError(status, lastMsg) };
            }
            var isRunning = (status === 'running' || status === 'pending' || status === 'queued' || status === 'processing');
            if (!isRunning && hasImagePayload(payload)) return { success: true, data: result.data };
            if (status === 'succeeded' || status === 'success' || status === 'completed' || status === 'done') {
                if (hasImagePayload(payload)) return { success: true, data: result.data };
                return { success: false, error: '任务已完成但未返回可用图像。' + lastMsg };
            }
        }
        return { success: false, error: '任务处理超时，请稍后重试' };
    }

    async function generateGrs(options) {
        var coreApi = core();
        var safeSettings = settingsOf(options) || {};
        var model = normalizeGrsModelName(options.model);
        // 显式保留 grs/ 前缀再解析路由，杜绝自定义 grs/gemini-* 裸名被误解析成 google 渠道而错拿 AI Studio Key
        var route = resolveRoute('grs/' + model, safeSettings);
        var apiKey = coreApi.normalizeApiKey(options.apiKey || route.apiKey);
        if (!apiKey) return fail('GRS', route.missingKeyMessage);
        var baseUrl = options.baseUrl || route.baseUrl;
        var modelKey = coreApi.getModelKey(model);
        var images = collectImages(options, 16);
        var explicitAspect = options.aspectRatio != null ? options.aspectRatio : (safeSettings.imageAspectRatio || 'auto');
        var config = modelConfig().getModelImageConfig('grs/' + model, options.sizeHint, options.imageResolution || options.imageSize, explicitAspect);

        var isGptImage = coreApi.isGrsGptImageModel(modelKey);
        var mc = modelConfig();
        var snappedAspect = typeof mc.snapGrsAspectRatio === 'function'
            ? mc.snapGrsAspectRatio(model, options.sizeHint, explicitAspect)
            : (config.aspectRatio || 'auto');

        // 1. Nano Banana 系列（含 nano-banana-3）：优先使用 Grsai Apifox 新版统一接口 POST /v1/api/generate + GET /v1/api/result?id=
        if (!isGptImage) {
            var unifiedUrl = apiUrl(baseUrl, '/v1/api/generate');
            var unifiedBody = {
                model: model,
                prompt: options.prompt || '',
                aspectRatio: snappedAspect || 'auto',
                imageSize: config.imageSize || '1K',
                replyType: 'async'
            };
            if (images.length) {
                unifiedBody.images = images;
            }

            var submitUnified = await postJson(unifiedUrl, unifiedBody, {
                headers: { Authorization: 'Bearer ' + apiKey },
                timeout: 180000,
                signal: options.signal
            });

            // 仅当自定义旧反代返回 404 不支持 /v1/api/generate 时，自动回落旧版 /v1/draw/nano-banana
            if (!submitUnified.ok && submitUnified.status === 404) {
                var legacyUrl = apiUrl(baseUrl, '/v1/draw/nano-banana');
                var legacyBody = {
                    model: model,
                    prompt: options.prompt || '',
                    aspectRatio: snappedAspect || 'auto',
                    imageSize: config.imageSize || '1K',
                    shutProgress: true,
                    webHook: '-1'
                };
                if (images.length) legacyBody.urls = images;
                var submitLegacy = await postJson(legacyUrl, legacyBody, {
                    headers: { Authorization: 'Bearer ' + apiKey },
                    timeout: 180000,
                    signal: options.signal
                });
                if (!submitLegacy.ok) return fail('GRS', submitLegacy.error || ('HTTP ' + submitLegacy.status));
                var lData = submitLegacy.data;
                if (hasImagePayload(lData)) return { success: true, data: lData, provider: 'grs', endpoint: legacyUrl };
                var lTaskId = (lData && (lData.id || (lData.data && lData.data.id))) || '';
                if (!lTaskId) {
                    return fail('GRS', formatErrorVal(lData && (lData.msg || lData.message || lData.error)) || '未返回任务 ID');
                }
                var lPolled = await pollGrsResult(baseUrl, apiKey, lTaskId, options.signal);
                if (!lPolled.success) return fail('GRS', lPolled.error);
                return { success: true, data: lPolled.data, provider: 'grs', endpoint: legacyUrl };
            }

            if (!submitUnified.ok) {
                var uErrData = submitUnified.data && typeof submitUnified.data === 'object' ? submitUnified.data : null;
                var uErrSt = String(uErrData && (uErrData.status || uErrData.state) || '').toLowerCase();
                var uErrTxt = formatErrorVal(uErrData && (uErrData.error || uErrData.message || uErrData.msg)) || submitUnified.error || ('HTTP ' + submitUnified.status);
                return fail('GRS', formatGrsTerminalError(uErrSt, uErrTxt));
            }

            var uData = submitUnified.data;
            var uPayload = (uData && uData.data && !Array.isArray(uData.data) && typeof uData.data === 'object') ? uData.data : uData;
            var uStatus = String(uPayload && (uPayload.status || uPayload.state) || '').toLowerCase();
            if (uStatus === 'failed' || uStatus === 'failure' || uStatus === 'error' || uStatus === 'violation') {
                return fail('GRS', formatGrsTerminalError(uStatus, formatErrorVal(uPayload && (uPayload.error || uPayload.message || uPayload.msg))));
            }
            if (uStatus !== 'running' && uStatus !== 'pending' && uStatus !== 'queued' && uStatus !== 'processing' && hasImagePayload(uPayload)) {
                return { success: true, data: uData, provider: 'grs', endpoint: unifiedUrl };
            }

            var uTaskId = (uPayload && uPayload.id) || (uData && uData.id) || '';
            if (!uTaskId) {
                return fail('GRS', formatErrorVal(uPayload && (uPayload.error || uPayload.message || uPayload.msg)) || '未返回任务 ID');
            }
            var uPolled = await pollGrsApiResult(baseUrl, apiKey, uTaskId, options.signal);
            if (!uPolled.success) return fail('GRS', uPolled.error);
            return { success: true, data: uPolled.data, provider: 'grs', endpoint: unifiedUrl };
        }

        // 2. GPT Image 2.x 系列：沿用 /v1/draw/completions + /v1/draw/result
        var url = apiUrl(baseUrl, '/v1/draw/completions');
        var gptMaxRes = coreApi.getGrsMaxResolution(modelKey);
        var wantHiRes = gptMaxRes !== '1K' && (config.imageSize === '2K' || config.imageSize === '4K');
        var body = {
            model: model,
            prompt: options.prompt || '',
            size: wantHiRes && config.size ? config.size : (snappedAspect || 'auto'),
            variants: 1,
            shutProgress: true,
            webHook: '-1'
        };
        if (wantHiRes && (modelKey.indexOf('sunburst') > -1 || modelKey.indexOf('flare') > -1)) {
            body.quality = config.imageSize === '4K' ? 'high' : 'medium';
        }
        if (images.length) {
            body.urls = images;
        }

        var submit = await postJson(url, body, {
            headers: { Authorization: 'Bearer ' + apiKey },
            timeout: 180000,
            signal: options.signal
        });
        if (!submit.ok) return fail('GRS', submit.error || ('HTTP ' + submit.status));

        var data = submit.data;
        if (hasImagePayload(data)) return { success: true, data: data, provider: 'grs', endpoint: url };

        var taskId = (data && (data.id || (data.data && data.data.id))) || '';
        if (!taskId) {
            return fail('GRS', formatErrorVal(data && (data.msg || data.message || data.error)) || '未返回任务 ID');
        }
        var polled = await pollGrsResult(baseUrl, apiKey, taskId, options.signal);
        if (!polled.success) return fail('GRS', polled.error);
        return { success: true, data: polled.data, provider: 'grs', endpoint: url };
    }

    /* ---------------- 3. New API 中转生图 ---------------- */

    /* 量一下返回图的实际像素，用来判断中转到底给了多大 */
    function measureImageSize(url) {
        return new Promise(function (resolve) {
            try {
                var img = new Image();
                img.onload = function () { resolve({ width: img.naturalWidth || 0, height: img.naturalHeight || 0 }); };
                img.onerror = function () { resolve(null); };
                img.src = url;
            } catch (err) { resolve(null); }
        });
    }

    function hasExtractedImages(data) {
        if (root.HuanmengImageGen && typeof root.HuanmengImageGen.extractImages === 'function') {
            return root.HuanmengImageGen.extractImages(data).length > 0;
        }
        return hasImagePayload(data);
    }

    async function generateNewApiImages(options) {
        var coreApi = core();
        var apiKey = coreApi.normalizeApiKey(options.apiKey);
        if (!apiKey) return fail('New API', '请先在设置中配置 New API 密钥');
        var baseUrl = options.baseUrl || coreApi.DEFAULTS.newApiBaseUrl;
        if (!baseUrl) return fail('New API', '请先在设置中配置 New API 地址');

        var model = coreApi.getModelName(options.model) || 'gpt-image-1';
        var images = collectImages(options, 8);
        var config = modelConfig().getModelImageConfig(model, options.sizeHint, options.imageResolution || options.imageSize);
        var count = Math.max(1, Math.min(4, Number(options.n) || 1));

        // 1. Gemini 模型优先走多模态 chat/completions
        //    中转让很多 Gemini 生图模型不叫 gemini-*（如 nano-banana-3），只认 gemini 会误走图片接口并被拒
        var modelKeyLower = String(model).toLowerCase();
        var isGeminiModel = modelKeyLower.indexOf('gemini') > -1 || /nano[-_ ]?banana/.test(modelKeyLower);
        var triedChat = false;
        var lastChatErr = '';

        /* 0. 高分辨率优先走标准 generations 接口：new-api 系只认 size 像素值，
              走 chat 只给 1K（实测 1248×832），所以先试这条 */
        var hiResWanted = String(options.imageResolution || options.imageSize || (config && config.imageSize) || '').toUpperCase();
        var hiResPx = { '2K': 2048, '4K': 4096, '8K': 8192 }[hiResWanted] || 0;
        if (isGeminiModel && hiResPx) {
            var hiSizeStr = '';
            try {
                var mcHi = modelConfig();
                var hiAspect = (config && config.aspectRatio) || 'auto';
                if (typeof mcHi.buildDimensionsFromAspect === 'function' && hiAspect && hiAspect !== 'auto') {
                    var hiDims = mcHi.buildDimensionsFromAspect(hiResPx, hiAspect);
                    if (hiDims && hiDims.width && hiDims.height) hiSizeStr = hiDims.width + 'x' + hiDims.height;
                }
            } catch (ignore) {}
            if (!hiSizeStr && config && config.size && config.size !== 'auto') hiSizeStr = config.size;
        }

        /* 0. Gemini 原生 generateContent：只有 generationConfig.imageConfig.imageSize 才是真分辨率
              （Lumina 源码同款做法，中转同样支持），先试这条 */
        if (isGeminiModel) {
            var gModel = String(model).replace(/^models\//, '');
            var gParts = [{ text: options.prompt || '' }];
            images.forEach(function (u) {
                var mm = /^data:([^;]+);base64,(.*)$/i.exec(String(u || ''));
                if (mm) gParts.push({ inlineData: { mimeType: mm[1], data: mm[2] } });
            });
            var gAspect = String((config && config.aspectRatio) || options.aspectRatio || '').trim();
            if (gAspect === 'auto') gAspect = '';
            var gWantRes = String(options.imageResolution || options.imageSize || '').toUpperCase();
            if (['1K', '2K', '4K', '8K'].indexOf(gWantRes) < 0) gWantRes = '';
            var gGenConfig = { responseModalities: ['TEXT', 'IMAGE'] };
            if (gAspect || gWantRes || (options.background && options.background !== 'auto')) {
                var gImgCfg = {};
                if (gAspect) gImgCfg.aspectRatio = gAspect;
                if (gWantRes) gImgCfg.imageSize = gWantRes;
                if (options.background && options.background !== 'auto') gImgCfg.background = options.background;
                gGenConfig.imageConfig = gImgCfg;
            }
            var gUrl = apiUrl(baseUrl, '/v1beta/models/' + encodeURIComponent(gModel) + ':generateContent');
            var gCall = await postJson(gUrl, {
                contents: [{ role: 'user', parts: gParts }],
                generationConfig: gGenConfig
            }, {
                headers: { 'x-goog-api-key': apiKey, Authorization: 'Bearer ' + apiKey },
                timeout: 240000,
                signal: options.signal
            });
            if (gCall && gCall.ok && hasExtractedImages(gCall.data)) {
                var gList = (root.HuanmengImageGen && root.HuanmengImageGen.extractImages)
                    ? root.HuanmengImageGen.extractImages(gCall.data) : [];
                var gFirst = gList && gList[0];
                var gFirstUrl = gFirst && (gFirst.dataUrl || gFirst.url || gFirst);
                var gDim = (gFirstUrl && typeof gFirstUrl === 'string') ? await measureImageSize(gFirstUrl) : null;
                if (root.ZhuangLogger) {
                    root.ZhuangLogger.ok('渠道', 'Gemini 原生通道 ' + gModel + ' · imageSize=' + (gWantRes || '默认') +
                        ' · 实得 ' + (gDim ? (gDim.width + '×' + gDim.height) : '未知'));
                }
                return {
                    success: true,
                    data: gCall.data,
                    provider: 'newapi',
                    endpoint: gUrl,
                    imageWidth: gDim && gDim.width,
                    imageHeight: gDim && gDim.height
                };
            }
            if (root.ZhuangLogger) {
                root.ZhuangLogger.warn('渠道', 'Gemini 原生通道未命中（' +
                    ((gCall && (gCall.error || ('HTTP ' + gCall.status))) || '无响应') + '），改走 chat 通道');
            }
            if (options.signal && options.signal.aborted) return { success: false, error: '请求已取消' };
        }
        if (isGeminiModel && hiResPx && hiSizeStr) {
            var hiUrl = apiUrl(baseUrl, '/v1/images/generations');
            var hiBody = {
                model: model,
                prompt: options.prompt || '',
                n: count,
                size: hiSizeStr,
                image_size: hiResWanted,
                response_format: 'b64_json'
            };
            if (root.ZhuangLogger) {
                root.ZhuangLogger.info('渠道', '高清通道请求 ' + model + ' · size=' + hiSizeStr + ' · image_size=' + hiResWanted);
            }
            if (images.length) hiBody.image = images.length === 1 ? images[0] : images;
            var hiRes = await postJson(hiUrl, hiBody, {
                headers: { Authorization: 'Bearer ' + apiKey },
                timeout: 240000,
                signal: options.signal
            });
            if (hiRes && hiRes.ok && hasExtractedImages(hiRes.data)) {
                var hiList = root.HuanmengImageGen && root.HuanmengImageGen.extractImages
                    ? root.HuanmengImageGen.extractImages(hiRes.data) : [];
                var hiFirst = hiList && hiList[0];
                var hiFirstUrl = hiFirst && (hiFirst.dataUrl || hiFirst.url || hiFirst);
                var hiDim = (hiFirstUrl && typeof hiFirstUrl === 'string') ? await measureImageSize(hiFirstUrl) : null;
                if (hiDim && hiDim.width >= Math.round(hiResPx * 0.8)) {
                    if (root.ZhuangLogger) {
                        root.ZhuangLogger.ok('渠道', '高清通道命中：' + hiDim.width + '×' + hiDim.height + '（请求 ' + hiResWanted + '）');
                    }
                    return {
                        success: true,
                        data: hiRes.data,
                        provider: 'newapi',
                        endpoint: hiUrl,
                        imageWidth: hiDim.width,
                        imageHeight: hiDim.height
                    };
                }
                if (root.ZhuangLogger) {
                    root.ZhuangLogger.warn('渠道', '标准接口只返回 ' + (hiDim ? (hiDim.width + '×' + hiDim.height) : '未知尺寸') + '，改走 chat 通道');
                }
            }
            if (options.signal && options.signal.aborted) return { success: false, error: '请求已取消' };
        }

        if (isGeminiModel) {
            triedChat = true;
            var contentParts = [{ type: 'text', text: options.prompt || '' }];
            images.forEach(function (imgUrl) {
                contentParts.push({ type: 'image_url', image_url: { url: imgUrl } });
            });
            var chatMessages = [{ role: 'user', content: images.length ? contentParts : (options.prompt || '') }];

            /* 把用户选的分辨率与比例带进请求，否则中转默认只出 1K，放大后就是糊的 */
            var wantRes = String(options.imageResolution || options.imageSize || (config && config.imageSize) || '').toUpperCase();
            if (['1K', '2K', '4K', '8K'].indexOf(wantRes) < 0) wantRes = '';
            var aspectStr = String((config && config.aspectRatio) || options.aspectRatio || '').trim();
            if (aspectStr === 'auto') aspectStr = '';

            var geminiChat = function (extraBody) {
                var payload = {
                    provider: 'newapi',
                    model: 'newapi/' + model,
                    messages: chatMessages
                };
                if (extraBody) payload.extraBody = extraBody;
                return chat(Object.assign({}, options, payload));
            };

            var fullExtra = null;
            if (wantRes || aspectStr) {
                fullExtra = { modalities: ['image', 'text'], image_config: {} };
                if (wantRes) {
                    fullExtra.image_config.image_size = wantRes;
                    // 各家中转字段不统一，同时带上根级写法，服务端会忽略不认识的
                    fullExtra.image_size = wantRes;
                    fullExtra.size = wantRes;
                }
                if (aspectStr) fullExtra.image_config.aspect_ratio = aspectStr;
            }

            var chatRes = await geminiChat(fullExtra);
            if (!chatRes.success || !hasExtractedImages(chatRes.data)) {
                var errTxtAll = String(chatRes.error || '') + ' ' + String(chatRes.text || '');
                if (fullExtra && /image_config|image_size|imageSize|modalities|aspect|8K|unsupported|invalid|unknown|size/i.test(errTxtAll)) {
                    if (wantRes === '8K') {
                        var midExtra = { modalities: ['image', 'text'], image_config: { image_size: '4K' } };
                        if (aspectStr) midExtra.image_config.aspect_ratio = aspectStr;
                        chatRes = await geminiChat(midExtra);
                    }
                    if (!chatRes.success || !hasExtractedImages(chatRes.data)) {
                        chatRes = await geminiChat(null);
                    }
                }
            }
            if (options.signal && options.signal.aborted) return { success: false, error: '请求已取消' };
            if (chatRes.success && hasExtractedImages(chatRes.data)) {
                var okOut = { success: true, data: chatRes.data, provider: 'newapi', endpoint: chatRes.endpoint };
                try {
                    var exList = root.HuanmengImageGen && root.HuanmengImageGen.extractImages
                        ? root.HuanmengImageGen.extractImages(chatRes.data) : [];
                    var firstImg = exList && exList[0];
                    var firstUrl = firstImg && (firstImg.dataUrl || firstImg.url || firstImg);
                    if (firstUrl && typeof firstUrl === 'string') {
                        var dim = await measureImageSize(firstUrl);
                        if (dim && dim.width) {
                            okOut.imageWidth = dim.width;
                            okOut.imageHeight = dim.height;
                            if (root.ZhuangLogger) {
                                root.ZhuangLogger.info('渠道', '返回图实际尺寸 ' + dim.width + '×' + dim.height +
                                    '（请求档位 ' + (wantRes || '默认') + '）');
                            }
                        }
                    }
                } catch (ignore) {}
                return okOut;
            }
            lastChatErr = chatRes.error || (chatRes.text ? ('模型返回文本：' + chatRes.text.slice(0, 120)) : '');
        }

        if (options.signal && options.signal.aborted) return { success: false, error: '请求已取消' };

        // 2. 标准 /v1/images/generations（gpt-image-* 不传已废弃的 response_format）
        var url = apiUrl(baseUrl, '/v1/images/generations');
        var isGptImg = /^gpt-image/i.test(model);
        var body = {
            model: model,
            prompt: options.prompt || '',
            n: count,
            size: (config.size && config.size !== 'auto') ? config.size : '1024x1024'
        };
        if (!isGptImg) body.response_format = 'b64_json';
        if (images.length) body.image = images.length === 1 ? images[0] : images;

        var result = await postJson(url, body, {
            headers: { Authorization: 'Bearer ' + apiKey },
            timeout: 240000,
            signal: options.signal
        });
        if (result.aborted) return { success: false, error: '请求已取消' };
        if (result.ok && hasExtractedImages(result.data)) {
            var genOut = { success: true, data: result.data, provider: 'newapi', endpoint: url };
            try {
                var genList = root.HuanmengImageGen && root.HuanmengImageGen.extractImages
                    ? root.HuanmengImageGen.extractImages(result.data) : [];
                var genFirst = genList && genList[0];
                var genUrl = genFirst && (genFirst.dataUrl || genFirst.url || genFirst);
                if (genUrl && typeof genUrl === 'string') {
                    var genDim = await measureImageSize(genUrl);
                    if (genDim && genDim.width) {
                        genOut.imageWidth = genDim.width;
                        genOut.imageHeight = genDim.height;
                        if (root.ZhuangLogger) {
                            root.ZhuangLogger.info('渠道', '返回图实际尺寸 ' + genDim.width + '×' + genDim.height +
                                '（请求 size ' + body.size + '）');
                        }
                    }
                }
            } catch (ignore) {}
            return genOut;
        }

        // 3. 若前面未试过 chat 才回退到 chat/completions 兼容出图（绝不重复请求已失败的 chat）
        if (!triedChat && !(options.signal && options.signal.aborted)) {
            var fallback = await chat(Object.assign({}, options, {
                provider: 'newapi',
                model: 'newapi/' + model,
                messages: [{
                    role: 'user',
                    content: images.length
                        ? [{ type: 'text', text: options.prompt || '' }].concat(images.map(function (u) { return { type: 'image_url', image_url: { url: u } }; }))
                        : (options.prompt || '')
                }]
            }));
            if (fallback.success && hasExtractedImages(fallback.data)) {
                return { success: true, data: fallback.data, provider: 'newapi', endpoint: fallback.endpoint };
            }
            return fail('New API', result.error || fallback.error || ('HTTP ' + result.status));
        }
        return fail('New API', result.error || lastChatErr || ('HTTP ' + result.status));
    }

    /* ---------------- 4. Google AI Studio & Vertex AI 原生渠道 ---------------- */

    var GEMINI_ASPECT_PRESETS = [
        { label: '1:1', value: 1 },
        { label: '4:3', value: 4 / 3 },
        { label: '3:4', value: 3 / 4 },
        { label: '3:2', value: 3 / 2 },
        { label: '2:3', value: 2 / 3 },
        { label: '5:4', value: 5 / 4 },
        { label: '4:5', value: 4 / 5 },
        { label: '16:9', value: 16 / 9 },
        { label: '9:16', value: 9 / 16 },
        { label: '21:9', value: 21 / 9 },
        { label: '4:1', value: 4 },
        { label: '1:4', value: 1 / 4 },
        { label: '8:1', value: 8 },
        { label: '1:8', value: 1 / 8 }
    ];

    var IMAGEN_ASPECT_PRESETS = [
        { label: '1:1', value: 1 },
        { label: '4:3', value: 4 / 3 },
        { label: '3:4', value: 3 / 4 },
        { label: '16:9', value: 16 / 9 },
        { label: '9:16', value: 9 / 16 }
    ];

    function snapGeminiAspectRatio(sizeHint, explicitRatio, forImagen) {
        var mc = modelConfig();
        var target = '';
        if (explicitRatio && String(explicitRatio).toLowerCase() !== 'auto') {
            target = String(explicitRatio).trim();
        } else if (sizeHint && Number(sizeHint.width) > 0 && Number(sizeHint.height) > 0) {
            target = mc.getSelectionAspectRatioLabel(sizeHint);
        }
        if (!target) return '';
        var requested = mc.getAspectRatioValue(target);
        var presets = forImagen ? IMAGEN_ASPECT_PRESETS : GEMINI_ASPECT_PRESETS;
        var closest = presets[0];
        presets.forEach(function (preset) {
            if (Math.abs(preset.value - requested) < Math.abs(closest.value - requested)) {
                closest = preset;
            }
        });
        return closest.label;
    }

    function resolveGeminiImageSize(imageResolution, sizeHint) {
        var raw = String(imageResolution || 'auto').trim().toUpperCase();
        if (raw === '512' || raw === '512PX') return '512';
        if (raw === '1K' || raw === '2K' || raw === '4K' || raw === '8K') return raw;
        if (raw === '3K') return '4K';
        if (sizeHint && Number(sizeHint.width) > 0 && Number(sizeHint.height) > 0) {
            return modelConfig().getPreferredImageSizeByHint(sizeHint);
        }
        return '';
    }

    function normalizeGoogleStopSequences(raw) {
        var list = [];
        var src = Array.isArray(raw)
            ? raw
            : (typeof raw === 'string' && raw.trim() ? raw.split(/[\n,，]/) : []);
        src.forEach(function (item) {
            var text = String(item == null ? '' : item).trim();
            if (text && list.indexOf(text) < 0 && list.length < 5) list.push(text);
        });
        return list;
    }

    function normalizeGoogleThinkingLevel(raw) {
        var val = String(raw || 'auto').trim().toUpperCase();
        if (val === 'MINIMAL' || val === 'LOW' || val === 'MEDIUM' || val === 'HIGH') return val;
        return '';
    }

    function normalizeGoogleBackground(raw) {
        var val = String(raw || 'auto').trim().toLowerCase();
        if (val === 'opaque' || val === 'transparent') return val;
        return '';
    }

    function buildGoogleSearchTools(useWebSearch, useImageSearch) {
        if (useWebSearch && useImageSearch) {
            return [{ googleSearch: { searchTypes: { webSearch: {}, imageSearch: {} } } }];
        }
        if (useImageSearch) {
            return [{ googleSearch: { searchTypes: { imageSearch: {} } } }];
        }
        if (useWebSearch) {
            return [{ googleSearch: {} }];
        }
        return null;
    }

    function buildGeminiAuthHeaders(rawKey, isVertex) {
        var trimmed = String(rawKey || '').trim();
        if (!trimmed) return {};
        if (/^Bearer\s+/i.test(trimmed)) {
            return { Authorization: trimmed };
        }
        var clean = core().normalizeApiKey(trimmed);
        if (isVertex && clean.indexOf('ya29.') === 0) {
            return { Authorization: 'Bearer ' + clean };
        }
        return { 'x-goog-api-key': clean };
    }

    function buildGeminiEndpoint(provider, route, model, action) {
        var coreApi = core();
        var method = action || 'generateContent';
        var safeModel = encodeURIComponent(String(model || '').replace(/^models\//i, '').trim());
        var isVertex = provider === 'vertex-ai' || provider === 'vertex';

        if (!isVertex) {
            var gBase = coreApi.normalizeBaseUrl(route.baseUrl, coreApi.DEFAULTS.googleBaseUrl).replace(/\/v1(beta1?)?$/i, '');
            return gBase + '/v1beta/models/' + safeModel + ':' + method;
        }

        var vBase = coreApi.normalizeBaseUrl(route.baseUrl, coreApi.DEFAULTS.vertexBaseUrl).replace(/\/v1(beta1?)?$/i, '');
        var projectId = String(route.projectId || '').trim();
        var location = String(route.location || 'global').trim() || 'global';
        if (projectId) {
            if (/^https:\/\/aiplatform\.googleapis\.com$/i.test(vBase) && location.toLowerCase() !== 'global') {
                vBase = 'https://' + location + '-aiplatform.googleapis.com';
            }
            return vBase + '/v1/projects/' + encodeURIComponent(projectId) +
                '/locations/' + encodeURIComponent(location) +
                '/publishers/google/models/' + safeModel + ':' + method;
        }
        // Vertex AI Express Mode（仅凭 API Key，免 Project ID / OAuth）
        return vBase + '/v1/publishers/google/models/' + safeModel + ':' + method;
    }

    async function imageToGeminiInlinePart(imgInput, signal) {
        var coreApi = core();
        var normalized = normalizeImageInput(imgInput);
        if (!normalized) return null;
        var dataUrl = normalized;
        if (/^https?:\/\//i.test(normalized)) {
            dataUrl = await coreApi.fetchAsDataUrl(normalized, { signal: signal, timeout: 60000 });
        }
        var parts = coreApi.dataUrlToParts(dataUrl);
        if (!parts || !parts.base64) return null;
        return {
            inlineData: {
                mimeType: parts.mimeType || 'image/png',
                data: parts.base64
            }
        };
    }

    function checkGeminiBlockedMessage(data) {
        if (!data || typeof data !== 'object') return '';
        if (data.promptFeedback && data.promptFeedback.blockReason) {
            return '请求被安全策略拦截（' + data.promptFeedback.blockReason + '）';
        }
        var cand = Array.isArray(data.candidates) ? data.candidates[0] : null;
        if (cand && cand.finishReason && !/^(STOP|MAX_TOKENS)$/i.test(String(cand.finishReason))) {
            return '生成被中止（' + cand.finishReason + (cand.finishMessage ? '：' + cand.finishMessage : '') + '）';
        }
        return '';
    }

    async function generateGoogleOrVertexImage(options) {
        var coreApi = core();
        var safeSettings = settingsOf(options) || {};
        var rawProv = String(options.provider || 'google').toLowerCase();
        var provider = (rawProv === 'vertex-ai' || rawProv === 'vertex') ? 'vertex-ai' : 'google';
        var label = provider === 'vertex-ai' ? 'Vertex AI' : 'Google AI Studio';
        var model = coreApi.getModelName(options.model) || (provider === 'vertex-ai' ? coreApi.DEFAULTS.vertexImageModel : coreApi.DEFAULTS.googleImageModel);
        // 显式保留 provider/ 前缀解析路由，防止 Vertex AI 未填 Key 时盗用 Google AI Studio Key
        var route = resolveRoute(provider + '/' + model, safeSettings);
        var mergedRoute = Object.assign({}, route, {
            apiKey: options.apiKey || route.apiKey,
            baseUrl: options.baseUrl || route.baseUrl,
            projectId: options.projectId != null ? options.projectId : route.projectId,
            location: options.location != null ? options.location : route.location
        });
        if (!String(mergedRoute.apiKey || '').trim()) {
            return fail(label, mergedRoute.missingKeyMessage || ('请先配置 ' + label + ' API Key'));
        }

        var headers = buildGeminiAuthHeaders(mergedRoute.apiKey, provider === 'vertex-ai');
        var isImagen = /^imagen-/i.test(model);
        var rawAspect = options.aspectRatio != null ? options.aspectRatio : safeSettings.imageAspectRatio;
        var aspectRatio = snapGeminiAspectRatio(options.sizeHint, rawAspect, isImagen);
        var imageSize = resolveGeminiImageSize(options.imageResolution || options.imageSize, options.sizeHint);

        // 若用户自定义了 Imagen 专用文生图模型（imagen-*），自动走 :predict
        if (isImagen) {
            var predictUrl = buildGeminiEndpoint(provider, mergedRoute, model, 'predict');
            var predBody = {
                instances: [{ prompt: String(options.prompt || '') }],
                parameters: {
                    sampleCount: Math.max(1, Math.min(4, Number(options.n) || 1))
                }
            };
            if (aspectRatio) predBody.parameters.aspectRatio = aspectRatio;
            var predRes = await postJson(predictUrl, predBody, { headers: headers, timeout: 240000, signal: options.signal });
            if (!predRes.ok) return fail(label, predRes.error || ('HTTP ' + predRes.status));
            return { success: true, data: predRes.data, provider: provider, endpoint: predictUrl };
        }

        var rawImages = collectImages(options, 14);
        var parts = [{ text: String(options.prompt || '') }];
        for (var i = 0; i < rawImages.length; i++) {
            var imgPart = await imageToGeminiInlinePart(rawImages[i], options.signal);
            if (imgPart) parts.push(imgPart);
        }

        var background = normalizeGoogleBackground(options.background != null ? options.background : safeSettings.googleBackground);
        var thinkingLevel = normalizeGoogleThinkingLevel(options.thinkingLevel != null ? options.thinkingLevel : safeSettings.googleThinkingLevel);
        var outputFormat = String(options.outputFormat != null ? options.outputFormat : (safeSettings.googleOutputFormat || 'text_image')).trim().toLowerCase();
        var useWebSearch = options.googleWebSearch != null ? !!options.googleWebSearch : !!safeSettings.googleWebSearch;
        var useImageSearch = options.googleImageSearch != null ? !!options.googleImageSearch : !!safeSettings.googleImageSearch;
        var stopSequences = normalizeGoogleStopSequences(options.stopSequences != null ? options.stopSequences : safeSettings.googleStopSequences);

        var imageConfig = {};
        if (aspectRatio) imageConfig.aspectRatio = aspectRatio;
        if (imageSize) imageConfig.imageSize = imageSize;
        if (background) imageConfig.background = background;

        var generationConfig = {
            responseModalities: (outputFormat === 'image_only' || outputFormat === 'image') ? ['IMAGE'] : ['TEXT', 'IMAGE']
        };
        if (Object.keys(imageConfig).length) {
            generationConfig.imageConfig = imageConfig;
        }
        if (thinkingLevel) {
            generationConfig.thinkingConfig = { thinkingLevel: thinkingLevel };
        }
        if (stopSequences.length) {
            generationConfig.stopSequences = stopSequences;
        }

        var body = {
            contents: [{ role: 'user', parts: parts }],
            generationConfig: generationConfig
        };
        var searchTools = buildGoogleSearchTools(useWebSearch, useImageSearch);
        if (searchTools) {
            body.tools = searchTools;
        }

        var url = buildGeminiEndpoint(provider, mergedRoute, model, 'generateContent');
        var result = await postJson(url, body, { headers: headers, timeout: 240000, signal: options.signal });

        // 智能渐进式 400 降级：部分旧版/轻量模型不支持 background / thinkingLevel / imageSearch / imageConfig 时精准剥离重试
        if (!result.ok && result.status === 400) {
            var currentBody = JSON.parse(JSON.stringify(body));
            for (var attempt = 0; attempt < 2 && !result.ok && result.status === 400; attempt++) {
                var errTxt = String(result.error || result.text || '');
                var stripped = [];
                var gc = currentBody.generationConfig || {};
                var ic = gc.imageConfig || null;

                var strippedBg = false;
                var downgraded8k = false;
                if (ic && ic.background && /background|transparent|opaque/i.test(errTxt)) {
                    delete ic.background;
                    stripped.push('background');
                    strippedBg = true;
                }
                if (ic && ic.imageSize === '8K' && /imageSize|image_size|8K|size/i.test(errTxt)) {
                    ic.imageSize = '4K';
                    stripped.push('imageSize(8K->4K)');
                    downgraded8k = true;
                }
                if (gc.thinkingConfig && /thinking/i.test(errTxt)) {
                    delete gc.thinkingConfig;
                    stripped.push('thinkingConfig');
                }
                if (currentBody.tools && /searchTypes|search_types|imageSearch|image_search/i.test(errTxt)) {
                    if (useWebSearch) {
                        currentBody.tools = [{ googleSearch: {} }];
                        stripped.push('imageSearch');
                    } else {
                        delete currentBody.tools;
                        stripped.push('tools(imageSearch)');
                    }
                } else if (currentBody.tools && /googleSearch|google_search|tool/i.test(errTxt)) {
                    delete currentBody.tools;
                    stripped.push('tools');
                }
                if (gc.stopSequences && /stopSequences|stop_sequences/i.test(errTxt)) {
                    delete gc.stopSequences;
                    stripped.push('stopSequences');
                }
                if (gc.responseModalities && gc.responseModalities.length === 1 && /responseModalities|response_modalities|modality/i.test(errTxt)) {
                    gc.responseModalities = ['TEXT', 'IMAGE'];
                    stripped.push('responseModalities');
                }
                if (!strippedBg && !downgraded8k && ic && /imageConfig|image_config|imageSize|image_size|aspectRatio|aspect_ratio|Unknown name/i.test(errTxt)) {
                    delete gc.imageConfig;
                    ic = null;
                    stripped.push('imageConfig');
                } else if (ic && !Object.keys(ic).length) {
                    delete gc.imageConfig;
                }

                // 若未命中具体字段名但仍报 Unknown name / unsupported，兜底回退到最精简兼容体
                if (!stripped.length && /Unknown name|unsupported|not supported|INVALID_ARGUMENT/i.test(errTxt)) {
                    var hasOptional = !!(gc.imageConfig || gc.thinkingConfig || gc.stopSequences || currentBody.tools || (gc.responseModalities && gc.responseModalities.length === 1));
                    if (hasOptional) {
                        currentBody = {
                            contents: body.contents,
                            generationConfig: { responseModalities: ['TEXT', 'IMAGE'] }
                        };
                        stripped.push('baseline');
                    }
                }
                if (!stripped.length) break;
                coreApi.log('[' + provider + '] 模型 ' + model + ' 不支持部分高级参数，已自动降级重试（跳过：' + stripped.join(', ') + '）');
                result = await postJson(url, currentBody, { headers: headers, timeout: 240000, signal: options.signal });
            }
        }

        if (!result.ok) {
            return fail(label, result.error || ('HTTP ' + result.status));
        }

        // 检查是否返回了非思考草图的正式成图
        var hasInlineImg = false;
        var cands = Array.isArray(result.data && result.data.candidates) ? result.data.candidates : [];
        cands.forEach(function (c) {
            var pList = (c && c.content && Array.isArray(c.content.parts)) ? c.content.parts : [];
            pList.forEach(function (pt) {
                if (pt && pt.thought === true) return;
                var inl = pt && (pt.inlineData || pt.inline_data);
                if (inl && inl.data && /^image\//i.test(String(inl.mimeType || inl.mime_type || ''))) {
                    hasInlineImg = true;
                }
            });
        });
        if (!hasInlineImg) {
            var blocked = checkGeminiBlockedMessage(result.data);
            if (blocked) return fail(label, blocked);
            var replyText = extractChatText(result.data);
            if (replyText) return fail(label, '模型未返回图片，返回文本：' + replyText.slice(0, 140));
        }

        return { success: true, data: result.data, provider: provider, endpoint: url };
    }

    async function chatGoogleOrVertex(options, route) {
        var coreApi = core();
        var rawProv = String((options && options.provider) || (route && route.provider) || 'google').toLowerCase();
        var provider = (rawProv === 'vertex-ai' || rawProv === 'vertex') ? 'vertex-ai' : 'google';
        var label = provider === 'vertex-ai' ? 'Vertex AI' : 'Google AI Studio';
        var model = coreApi.getModelName(options.model) || (route && route.model) || (provider === 'vertex-ai' ? coreApi.DEFAULTS.vertexChatModel : coreApi.DEFAULTS.googleChatModel);
        var freshRoute = resolveRoute(provider + '/' + model, settingsOf(options));
        var mergedRoute = Object.assign({}, freshRoute, {
            apiKey: options.apiKey || freshRoute.apiKey,
            baseUrl: options.baseUrl || freshRoute.baseUrl,
            projectId: options.projectId != null ? options.projectId : freshRoute.projectId,
            location: options.location != null ? options.location : freshRoute.location
        });
        if (!String(mergedRoute.apiKey || '').trim()) {
            return fail(label, mergedRoute.missingKeyMessage || ('请先配置 ' + label + ' API Key'));
        }

        try {
            var messages = Array.isArray(options.messages) && options.messages.length
                ? options.messages
                : [{ role: 'user', content: options.prompt || '' }];

            var sysTexts = [];
            var contents = [];
            for (var i = 0; i < messages.length; i++) {
                var m = messages[i];
                if (!m) continue;
                if (m.role === 'system') {
                    if (typeof m.content === 'string' && m.content.trim()) sysTexts.push(m.content.trim());
                    else if (Array.isArray(m.content)) {
                        var st = m.content.map(function (it) { return typeof it === 'string' ? it : (it && it.text || ''); }).filter(Boolean).join('\n').trim();
                        if (st) sysTexts.push(st);
                    }
                    continue;
                }
                var gRole = m.role === 'assistant' ? 'model' : 'user';
                var parts = [];
                if (typeof m.content === 'string') {
                    if (m.content.trim()) parts.push({ text: m.content });
                } else if (Array.isArray(m.content)) {
                    for (var j = 0; j < m.content.length; j++) {
                        var item = m.content[j];
                        if (!item) continue;
                        if (typeof item === 'string' && item.trim()) {
                            parts.push({ text: item });
                        } else if (item.type === 'text' && item.text) {
                            parts.push({ text: String(item.text) });
                        } else if (item.type === 'image_url' && item.image_url && item.image_url.url) {
                            var inlinePart = await imageToGeminiInlinePart(item.image_url.url, options.signal);
                            if (inlinePart) parts.push(inlinePart);
                        }
                    }
                }
                if (!parts.length) continue;
                // Gemini 要求首条必须是 user，且不允许连续相同角色（自动合并相邻同角色消息）
                if (!contents.length && gRole !== 'user') continue;
                var prev = contents.length ? contents[contents.length - 1] : null;
                if (prev && prev.role === gRole) {
                    prev.parts = prev.parts.concat(parts);
                } else {
                    contents.push({ role: gRole, parts: parts });
                }
            }
            if (!contents.length) {
                contents.push({ role: 'user', parts: [{ text: String(options.prompt || '你好') }] });
            }

            var body = { contents: contents };
            if (sysTexts.length) {
                body.systemInstruction = { parts: [{ text: sysTexts.join('\n\n') }] };
            }

            var url = buildGeminiEndpoint(provider, mergedRoute, model, 'generateContent');
            var headers = buildGeminiAuthHeaders(mergedRoute.apiKey, provider === 'vertex-ai');
            var result = await postJson(url, body, { headers: headers, timeout: 180000, signal: options.signal });
            if (!result.ok) return fail(label, result.error || ('HTTP ' + result.status));

            var reply = extractChatText(result.data);
            if (!reply) {
                var blocked = checkGeminiBlockedMessage(result.data);
                if (blocked) return fail(label, blocked);
            }
            return {
                success: true,
                data: result.data,
                text: reply,
                provider: provider,
                endpoint: url
            };
        } catch (err) {
            if (err && err.name === 'AbortError') return { success: false, error: '请求已取消' };
            return fail(label, err && err.message ? err.message : String(err));
        }
    }

    /* ---------------- 统一生图入口 ---------------- */

    async function generateImage(options) {
        var opts = options || {};
        var coreApi = core();
        var modelValue = opts.model || coreApi.getSettings().imgModel || 'google-flow/flow-auto';
        var route = resolveRoute(modelValue, settingsOf(opts));
        var provider = String(opts.provider || route.provider || 'grs').toLowerCase();
        var merged = Object.assign({}, route, opts, {
            provider: provider,
            model: coreApi.getModelName(modelValue) || route.model,
            apiKey: opts.apiKey || route.apiKey,
            baseUrl: opts.baseUrl || route.baseUrl
        });

        try {
            if (merged.provider === 'google-flow' || merged.provider === 'flow') return await generateGoogleFlow(merged);
            if (merged.provider === 'google' || merged.provider === 'vertex-ai' || merged.provider === 'vertex') {
                return await generateGoogleOrVertexImage(merged);
            }
            if (merged.provider === 'grs') return await generateGrs(merged);
            if (coreApi.isNewApiProvider(merged.provider) || merged.provider === 'newapi') return await generateNewApiImages(merged);
            return fail('', '当前仅支持 Google Flow、Google AI Studio、Vertex AI、GRS 和 New API 渠道');
        } catch (error) {
            if (error && error.name === 'AbortError') return { success: false, error: '请求已取消' };
            return { success: false, error: error && error.message ? error.message : String(error) };
        }
    }

    /* ---------------- 文字 / 带选区多模态对话（AI Studio / Vertex AI / GRS / New API） ---------------- */

    function extractChatText(data) {
        if (!data) return '';
        if (typeof data === 'string') return data.trim();
        var choice = Array.isArray(data.choices) ? data.choices[0] : null;
        if (choice && choice.message) {
            if (typeof choice.message.content === 'string') return choice.message.content.trim();
            if (Array.isArray(choice.message.content)) {
                return choice.message.content.map(function (part) {
                    return typeof part === 'string' ? part : (part && (part.text || part.content) || '');
                }).filter(Boolean).join('\n').trim();
            }
        }
        var cand = Array.isArray(data.candidates) ? data.candidates[0] : null;
        if (cand && cand.content && Array.isArray(cand.content.parts)) {
            var nonThought = cand.content.parts
                .filter(function (p) { return p && p.text && !p.thought; })
                .map(function (p) { return p.text; })
                .join('\n')
                .trim();
            if (nonThought) return nonThought;
            return cand.content.parts.map(function (p) { return p && p.text || ''; }).filter(Boolean).join('\n').trim();
        }
        return '';
    }

    async function chat(options) {
        var opts = options || {};
        var coreApi = core();
        var modelValue = opts.model || coreApi.getSettings().chatModel || coreApi.DEFAULTS.grsChatModel;
        var route = resolveRoute(modelValue, settingsOf(opts));
        var provider = String(opts.provider || route.provider || 'grs').toLowerCase();
        // 对话支持 Google AI Studio / Vertex AI / GRS / New API（意外传入 google-flow 时自动回落到 GRS 默认对话模型）
        if (provider === 'google-flow' || provider === 'flow') {
            modelValue = coreApi.DEFAULTS.grsChatModel;
            route = resolveRoute(modelValue, settingsOf(opts));
            provider = 'grs';
        }

        if (provider === 'google' || provider === 'vertex-ai' || provider === 'vertex') {
            return await chatGoogleOrVertex(Object.assign({}, opts, { provider: provider, model: modelValue }), route);
        }

        var apiKey = coreApi.normalizeApiKey(opts.apiKey || route.apiKey);
        if (!apiKey) return fail(provider === 'grs' ? 'GRS' : 'New API', route.missingKeyMessage || '请先配置 API Key');

        var baseUrl = opts.baseUrl || route.baseUrl;
        var model = coreApi.getModelName(modelValue) || route.model;
        var messages = Array.isArray(opts.messages) && opts.messages.length
            ? opts.messages
            : [{ role: 'user', content: opts.prompt || '' }];

        var url = apiUrl(baseUrl, '/v1/chat/completions');
        var chatBody = {
            model: model,
            messages: messages,
            stream: false
        };
        if (opts.extraBody && typeof opts.extraBody === 'object') {
            Object.keys(opts.extraBody).forEach(function (k) { chatBody[k] = opts.extraBody[k]; });
        }
        var result = await postJson(url, chatBody, {
            headers: { Authorization: 'Bearer ' + apiKey },
            timeout: 180000,
            signal: opts.signal
        });

        if (!result.ok) return fail(provider === 'grs' ? 'GRS' : 'New API', result.error || ('HTTP ' + result.status));
        return {
            success: true,
            data: result.data,
            text: extractChatText(result.data),
            provider: provider,
            endpoint: url
        };
    }

    /* ---- 模型自动发现：GET /v1/models（Gemini 走 /v1beta/models） ---- */
    function isImageModelId(id) {
        var v = String(id || '').toLowerCase();
        return /image|dall|flux|seedream|sora|nano-banana|banana|imagen|kolors|qwen-image|hunyuan|wanx|wan2|midjourney|mj-/.test(v);
    }

    function modelsEndpoint(provider, settingsObj) {
        var safe = settingsObj || {};
        if (provider === 'momo') return { baseUrl: safe.momoApiUrl || 'https://api.momoapi.icu', key: safe.momoApiKey, gemini: false };
        if (provider === 'newapi') return { baseUrl: safe.newApiUrl || coreApi.DEFAULTS.newApiBaseUrl, key: safe.newApiKey, gemini: false };
        if (provider === 'grs') return { baseUrl: safe.grsBaseUrl || 'https://api.grsai.com', key: safe.imgApiKey || safe.chatApiKey, gemini: false };
        if (provider === 'google') return { baseUrl: safe.googleApiUrl || 'https://generativelanguage.googleapis.com', key: safe.googleApiKey, gemini: true };
        if (provider === 'vertex-ai') return { baseUrl: safe.vertexApiUrl || 'https://aiplatform.googleapis.com', key: safe.vertexApiKey, gemini: true };
        return { baseUrl: '', key: '', gemini: false };
    }

    async function listModels(opts) {
        var o = opts || {};
        var provider = String(o.provider || '').toLowerCase();
        var conf = modelsEndpoint(provider, o.settings);
        if (!conf.key) return { success: false, error: '请先填写该渠道的 API Key' };
        if (!conf.baseUrl) return { success: false, error: '该渠道不支持自动拉取模型' };
        var url = conf.gemini
            ? apiUrl(conf.baseUrl, '/v1beta/models?key=' + encodeURIComponent(conf.key))
            : apiUrl(conf.baseUrl, '/v1/models');
        try {
            var headers = conf.gemini
                ? { 'Content-Type': 'application/json' }
                : { 'Authorization': 'Bearer ' + conf.key, 'Content-Type': 'application/json' };
            var res = await core().fetchWithTimeout(url, { method: 'GET', headers: headers, timeout: 60000 });
            var raw = await res.text();
            var data = {};
            try { data = JSON.parse(raw); } catch (ignore) { data = {}; }
            if (!res.ok) {
                var message = (data && (data.error && (data.error.message || data.error) || data.message)) || String(raw || '').slice(0, 160);
                return { success: false, error: 'HTTP ' + res.status + ' ' + message };
            }
            var list = data.data || data.models || [];
            var ids = [];
            list.forEach(function (item) {
                var id = typeof item === 'string' ? item : (item.id || item.name || '');
                if (!id) return;
                id = String(id).replace(/^models\//, '');
                if (ids.indexOf(id) < 0) ids.push(id);
            });
            var image = ids.filter(isImageModelId);
            return {
                success: true,
                all: ids,
                image: image,
                chat: ids.filter(function (x) { return image.indexOf(x) < 0; })
            };
        } catch (err) {
            return { success: false, error: (err && err.message) || '网络请求失败' };
        }
    }

    return {
        resolveRoute: resolveRoute,
        listModels: listModels,
        validateRoute: validateRoute,
        generateImage: generateImage,
        chat: chat,
        extractChatText: extractChatText,
        buildGeminiEndpoint: buildGeminiEndpoint,
        buildGeminiAuthHeaders: buildGeminiAuthHeaders,
        providers: {
            'google-flow': generateGoogleFlow,
            google: generateGoogleOrVertexImage,
            'vertex-ai': generateGoogleOrVertexImage,
            grs: generateGrs,
            newapi: generateNewApiImages,
            momo: generateNewApiImages
        },
        buildUrl: apiUrl,
        normalizeImageInput: normalizeImageInput,
        collectImages: collectImages
    };
});
