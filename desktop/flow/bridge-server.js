'use strict';

const http = require('http');
const crypto = require('crypto');

/**
 * 统一反代 & PS 插件转发 HTTP 网关
 *
 * 兼容四大协议（同一端口，开箱即用）：
 *   1. 健康与反代状态：
 *      GET  /health
 *      GET  /v1/proxy/status
 *   2. ZHUANG-AI PS 插件专属桥接（完整选区上下文 + 图生图/上下文文字续改）：
 *      POST /v1/flow/generate
 *      POST /v1/flow/abort
 *   3. OpenAI 兼容反代（供 Cherry Studio / OpenWebUI / NewAPI / LobeChat / ZHUANG-AI OpenAI 渠道使用）：
 *      GET  /v1/models
 *      POST /v1/images/generations
 *      POST /v1/images/edits       (支持 JSON 及 multipart/form-data)
 *      POST /v1/chat/completions   (支持图文多模态输入 + stream/非流式输出)
 *   4. Google Gemini 原生格式反代（兼容 Google AI Studio SDK & ZHUANG-AI Google 渠道）：
 *      POST /v1beta/models/:model:generateContent
 */

const AVAILABLE_MODELS = [
    { id: 'flow-img2img', object: 'model', created: 1735689600, owned_by: 'google-flow-bridge', description: 'Google Flow 图生图（自动传图 + 提示词）' },
    { id: 'context-edit', object: 'model', created: 1735689600, owned_by: 'google-flow-bridge', description: 'Google Flow 上下文文字续改（不重传图）' },
    { id: 'nano-banana-pro', object: 'model', created: 1735689600, owned_by: 'google-flow-bridge', description: 'Google Flow · Nano Banana Pro 反代映射' },
    { id: 'nano-banana-2', object: 'model', created: 1735689600, owned_by: 'google-flow-bridge', description: 'Google Flow · Nano Banana 2 反代映射' },
    { id: 'imagen-4', object: 'model', created: 1735689600, owned_by: 'google-flow-bridge', description: 'Google Flow · Imagen 4 反代映射' },
    { id: 'gemini-3-pro-image', object: 'model', created: 1735689600, owned_by: 'google-flow-bridge', description: 'Gemini 图像兼容反代映射' },
    { id: 'gemini-3.1-flash-image', object: 'model', created: 1735689600, owned_by: 'google-flow-bridge', description: 'Gemini Flash 图像兼容反代映射' },
    { id: 'gpt-image-1', object: 'model', created: 1735689600, owned_by: 'google-flow-bridge', description: 'OpenAI 图像兼容反代映射' }
];

function createBridgeServer(options) {
    const opts = options || {};
    const onGenerate = opts.onGenerate;
    const onAbort = opts.onAbort;
    const getStatus = opts.getStatus || (() => ({}));
    const getApiKey = opts.getApiKey || (() => '');
    const onLog = opts.onLog || (() => {});

    let server = null;
    let activeTask = null;
    let activePort = 0;
    let activeHost = '127.0.0.1';
    let totalRequests = 0;
    let totalSuccess = 0;

    // 真实浏览器（Edge/Chrome）伴生扩展连接态与任务队列
    const extState = {
        lastSeenAt: 0,
        hasTab: false,
        url: '',
        hasPromptInput: false,
        hasTemplate: false,
        templateEndpoint: '',
        hasAuth: false,
        busy: false
    };
    let queuedExtTask = null; // { task, resolve, reject, timer }
    let inFlightExtTasks = new Map();
    let queuedExtCmd = null; // { cmdId, command, minEdge, resolve, timer }
    let inFlightExtCmds = new Map();
    const onExtUpdate = opts.onExtUpdate || (() => {});

    function isExtensionConnected() {
        return Date.now() - extState.lastSeenAt < 6500;
    }

    function getExtensionStatus() {
        const connected = isExtensionConnected();
        return {
            connected,
            hasTab: connected && extState.hasTab,
            url: connected ? extState.url : '',
            hasPromptInput: connected && extState.hasPromptInput,
            hasTemplate: connected && extState.hasTemplate,
            templateEndpoint: connected ? extState.templateEndpoint : '',
            hasAuth: connected && extState.hasAuth,
            busy: connected && extState.busy
        };
    }

    function dispatchToExtension(task, timeoutMs) {
        return new Promise((resolve) => {
            if (!isExtensionConnected()) {
                return resolve({ success: false, error: '真实浏览器伴生扩展未连接' });
            }
            const timer = setTimeout(() => {
                inFlightExtTasks.delete(task.taskId);
                if (queuedExtTask && queuedExtTask.task.taskId === task.taskId) queuedExtTask = null;
                resolve({ success: false, error: '等待真实浏览器扩展返回超时' });
            }, timeoutMs || 260000);

            const entry = { task, resolve, timer };
            queuedExtTask = entry;
            inFlightExtTasks.set(task.taskId, entry);

            if (task.signal && typeof task.signal.addEventListener === 'function') {
                task.signal.addEventListener('abort', () => {
                    clearTimeout(timer);
                    inFlightExtTasks.delete(task.taskId);
                    if (queuedExtTask && queuedExtTask.task.taskId === task.taskId) queuedExtTask = null;
                    resolve({ success: false, error: '任务已取消' });
                }, { once: true });
            }
        });
    }

    function requestExtensionCapture(minEdge) {
        return new Promise((resolve) => {
            if (!isExtensionConnected()) {
                return resolve({ success: false, error: '真实浏览器扩展未连接' });
            }
            const cmdId = 'cap_' + Date.now().toString(36) + '_' + crypto.randomBytes(2).toString('hex');
            const timer = setTimeout(() => {
                inFlightExtCmds.delete(cmdId);
                resolve({ success: false, error: '扩展抓取超时' });
            }, 12000);
            const entry = { cmdId, command: 'CAPTURE_LATEST', minEdge: minEdge || 384, resolve, timer };
            queuedExtCmd = entry;
            inFlightExtCmds.set(cmdId, entry);
        });
    }

    function requestExtensionResetTemplate() {
        if (!isExtensionConnected()) return false;
        queuedExtCmd = { cmdId: '', command: 'RESET_TEMPLATE' };
        extState.hasTemplate = false;
        extState.templateEndpoint = '';
        onExtUpdate(getExtensionStatus());
        return true;
    }

    function isAllowedOrigin(origin) {
        if (!origin) return true;
        const low = String(origin).trim().toLowerCase();
        if (low === 'null' || low === 'file://') return true;
        return /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(low)
            || /^(uxp|app|chrome-extension):\/\//i.test(low);
    }

    function setCors(res, req) {
        const origin = req && req.headers && req.headers.origin;
        if (origin && isAllowedOrigin(origin)) {
            res.setHeader('Access-Control-Allow-Origin', origin);
            res.setHeader('Vary', 'Origin');
        }
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With, x-goog-api-key');
    }

    function sendJson(res, statusCode, payload, req) {
        if (res.writableEnded) return;
        setCors(res, req);
        res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(payload));
    }

    function safeEqualSecret(a, b) {
        const ba = Buffer.from(String(a || ''), 'utf8');
        const bb = Buffer.from(String(b || ''), 'utf8');
        if (ba.length !== bb.length || ba.length === 0) return false;
        try { return crypto.timingSafeEqual(ba, bb); } catch (_) { return false; }
    }

    function checkAuth(req) {
        const expected = String(getApiKey() || '').trim();
        if (!expected) return true;
        const authHeader = String(req.headers.authorization || '').trim();
        const bearer = authHeader.replace(/^Bearer\s+/i, '').trim();
        const googleKey = String(req.headers['x-goog-api-key'] || '').trim();
        let queryKey = '';
        try {
            const u = new URL(req.url || '/', 'http://127.0.0.1');
            queryKey = String(u.searchParams.get('key') || '').trim();
        } catch (_) {}
        return safeEqualSecret(bearer, expected) || safeEqualSecret(googleKey, expected) || safeEqualSecret(queryKey, expected);
    }

    function readRawBody(req, maxBytes) {
        const limit = maxBytes || 80 * 1024 * 1024;
        return new Promise((resolve, reject) => {
            const chunks = [];
            let total = 0;
            let tooLarge = false;
            req.on('data', (chunk) => {
                if (tooLarge) return;
                total += chunk.length;
                if (total > limit) {
                    tooLarge = true;
                    const err = new Error('请求体过大（超过 80MB）');
                    err.statusCode = 413;
                    reject(err);
                    req.resume();
                    return;
                }
                chunks.push(chunk);
            });
            req.on('end', () => { if (!tooLarge) resolve(Buffer.concat(chunks)); });
            req.on('error', (e) => { if (!tooLarge) reject(e); });
        });
    }

    async function readJsonBody(req) {
        const buf = await readRawBody(req);
        const raw = buf.toString('utf8').trim();
        if (!raw) return {};
        try {
            return JSON.parse(raw);
        } catch (err) {
            throw new Error('JSON 解析失败: ' + err.message);
        }
    }

    /**
     * 轻量解析 multipart/form-data（兼容 OpenAI /v1/images/edits 文件上传）
     */
    function parseMultipart(buffer, contentType) {
        const m = String(contentType || '').match(/boundary=(?:"([^"]+)"|([^;]+))/i);
        if (!m) return { fields: {}, images: [] };
        const boundary = '--' + (m[1] || m[2]).trim();
        const boundaryBuf = Buffer.from(boundary);
        const fields = {};
        const images = [];

        let pos = buffer.indexOf(boundaryBuf);
        while (pos !== -1) {
            const start = pos + boundaryBuf.length;
            if (buffer.slice(start, start + 2).toString() === '--') break;
            const nextPos = buffer.indexOf(boundaryBuf, start);
            if (nextPos === -1) break;

            const part = buffer.slice(start + 2, nextPos - 2); // 去掉前后 CRLF
            const headerEnd = part.indexOf(Buffer.from('\r\n\r\n'));
            if (headerEnd !== -1) {
                const headerStr = part.slice(0, headerEnd).toString('utf8');
                const bodyBuf = part.slice(headerEnd + 4);
                const nameMatch = headerStr.match(/name="([^"]+)"/i);
                const fileMatch = headerStr.match(/filename="([^"]+)"/i);
                const ctMatch = headerStr.match(/Content-Type:\s*([^\r\n]+)/i);
                const fieldName = nameMatch ? nameMatch[1] : '';
                if (fileMatch && bodyBuf.length > 0) {
                    const mime = (ctMatch ? ctMatch[1].trim() : 'image/png') || 'image/png';
                    images.push('data:' + mime + ';base64,' + bodyBuf.toString('base64'));
                } else if (fieldName) {
                    fields[fieldName] = bodyBuf.toString('utf8');
                }
            }
            pos = nextPos;
        }
        return { fields, images };
    }

    function normalizeImage(value) {
        const text = String(value || '').trim();
        if (!text) return '';
        if (/^data:image\//i.test(text)) return text;
        if (/^https?:\/\//i.test(text)) return text;
        if (text.length > 128 && /^[A-Za-z0-9+/=\s]+$/.test(text)) {
            return 'data:image/png;base64,' + text.replace(/\s+/g, '');
        }
        return '';
    }

    function resolveActiveTaskManually(images) {
        if (!activeTask || !activeTask.manualResolve) return false;
        const task = activeTask;
        task.manualResolve(images);
        // 立刻中止后台 autoPromise 轮询，防止僵尸轮询持续跑满 7 分钟并污染下一次任务
        if (task.abortController) {
            try { task.abortController.abort(); } catch (_) {}
        }
        return true;
    }

    function cancelActiveTask(reason) {
        if (!activeTask) return false;
        const task = activeTask;
        task.aborted = true;
        if (task.abortController) {
            try { task.abortController.abort(); } catch (_) {}
        }
        if (typeof onAbort === 'function') {
            try { onAbort(task.id, reason || '已取消'); } catch (_) {}
        }
        return true;
    }

    function getActiveTask() {
        if (!activeTask) return null;
        return {
            id: activeTask.id,
            protocol: activeTask.protocol,
            startedAt: activeTask.startedAt,
            contextMode: activeTask.contextMode,
            promptPreview: activeTask.promptPreview,
            imageCount: activeTask.imageCount
        };
    }

    /**
     * 核心统一任务调度器：所有协议（PS 插件 / OpenAI / Gemini / 画布）最终都进入这里
     */
    async function dispatchGenerationTask(req, res, taskInput) {
        if (activeTask) {
            return {
                ok: false,
                statusCode: 409,
                error: 'Google Flow 桥接器正在处理上一个生成任务，请等待完成或先取消。'
            };
        }

        const prompt = String(taskInput.prompt || '').trim();
        const images = Array.from(new Set((taskInput.images || []).map(normalizeImage).filter(Boolean)));
        if (!prompt && !images.length) {
            return { ok: false, statusCode: 400, error: '提示词和图像不能同时为空' };
        }

        totalRequests += 1;
        const contextMode = String(taskInput.contextMode || 'auto').toLowerCase();
        const protocol = String(taskInput.protocol || 'flow');
        const taskId = 'flow_' + Date.now().toString(36) + '_' + crypto.randomBytes(3).toString('hex');
        const abortController = new AbortController();

        const manualPromise = new Promise((resolve) => {
            activeTask = {
                id: taskId,
                protocol,
                startedAt: Date.now(),
                contextMode,
                promptPreview: prompt.slice(0, 60),
                imageCount: images.length,
                aborted: false,
                abortController,
                manualResolve: resolve
            };
        });

        // Node 16+/22+ 中 readJsonBody 后 req 已 closed，必须监听 res.on('close') 才能可靠捕获客户端断开
        if (res) {
            res.on('close', () => {
                if (!res.writableEnded && activeTask && activeTask.id === taskId) {
                    onLog('warn', `[${protocol}] 客户端断开连接，已中止任务 ${taskId}`);
                    cancelActiveTask('客户端断开连接');
                }
            });
        }

        onLog('info', `[${protocol}] 收到任务 [${taskId}] · 模式: ${contextMode} · 图数: ${images.length} · 提示词: ${prompt.slice(0, 42)}${prompt.length > 42 ? '...' : ''}`);

        try {
            const autoPromise = Promise.resolve().then(() => onGenerate({
                taskId,
                protocol,
                origin: taskInput.origin || protocol,
                model: String(taskInput.model || 'flow-img2img'),
                prompt,
                images,
                contextMode,
                engineOverride: taskInput.engineOverride || '',
                aspectRatio: String(taskInput.aspectRatio || 'auto'),
                resolution: String(taskInput.resolution || 'auto'),
                count: Math.max(1, Math.min(4, Number(taskInput.count) || 1)),
                sessionId: String(taskInput.sessionId || ''),
                signal: abortController.signal
            })).catch((err) => ({
                success: false,
                error: err && err.message ? err.message : String(err)
            }));

            const outcome = await Promise.race([
                autoPromise,
                manualPromise.then((manualImages) => ({
                    success: true,
                    images: manualImages,
                    source: 'manual-capture'
                }))
            ]);

            if (!outcome || !outcome.success || !Array.isArray(outcome.images) || !outcome.images.length) {
                const errMsg = (outcome && outcome.error) || 'Flow 未返回可用图像';
                onLog('error', `[${protocol}] 任务失败 [${taskId}]: ${errMsg}`);
                return { ok: false, statusCode: 500, taskId, error: errMsg };
            }

            totalSuccess += 1;
            onLog('success', `[${protocol}] 任务完成 [${taskId}] · 回传 ${outcome.images.length} 张图像 (${outcome.source || 'auto'})`);
            return {
                ok: true,
                statusCode: 200,
                taskId,
                source: outcome.source || 'auto',
                images: outcome.images.map((item) => {
                    const dataUrl = typeof item === 'string' ? item : item.dataUrl;
                    const match = String(dataUrl || '').match(/^data:(image\/[^;]+);base64,(.+)$/i);
                    return {
                        dataUrl,
                        mimeType: match ? match[1] : 'image/png',
                        b64_json: match ? match[2] : '',
                        sourceUrl: typeof item === 'object' ? (item.sourceUrl || '') : ''
                    };
                })
            };
        } catch (err) {
            const msg = err && err.message ? err.message : String(err);
            onLog('error', `[${protocol}] 任务异常 [${taskId}]: ${msg}`);
            return { ok: false, statusCode: 500, taskId, error: msg };
        } finally {
            if (activeTask && activeTask.id === taskId) {
                activeTask = null;
            }
        }
    }

    /* ---------------- 1. ZHUANG-AI PS 插件专属接口 ---------------- */

    async function handleFlowGenerate(req, res) {
        let body;
        try { body = await readJsonBody(req); } catch (err) {
            return sendJson(res, 400, { success: false, error: err.message });
        }

        const rawImages = [];
        if (typeof body.imageBase64 === 'string' && body.imageBase64.trim()) rawImages.push(body.imageBase64.trim());
        if (Array.isArray(body.images)) rawImages.push(...body.images);
        if (Array.isArray(body.referenceImages)) rawImages.push(...body.referenceImages);

        const result = await dispatchGenerationTask(req, res, {
            protocol: 'ps-plugin',
            origin: 'ps-plugin',
            model: body.model || 'flow-img2img',
            prompt: body.prompt || '',
            images: rawImages,
            contextMode: body.contextMode || 'auto',
            engineOverride: body.engineMode || '',
            aspectRatio: body.aspectRatio || 'auto',
            resolution: body.resolution || body.imageResolution || 'auto',
            count: body.count || body.n || 1,
            sessionId: body.sessionId || ''
        });

        if (!result.ok) {
            return sendJson(res, result.statusCode, { success: false, taskId: result.taskId, error: result.error });
        }

        return sendJson(res, 200, {
            success: true,
            taskId: result.taskId,
            provider: 'google-flow',
            source: result.source,
            contextMode: body.contextMode || 'auto',
            data: result.images.map((img) => ({
                url: img.dataUrl,
                b64_json: img.b64_json || undefined,
                sourceUrl: img.sourceUrl || ''
            })),
            images: result.images.map((img) => img.dataUrl)
        });
    }

    /* ---------------- 2. OpenAI /v1/images/generations & /edits ---------------- */

    async function handleOpenAiImages(req, res, isEdit) {
        const ct = String(req.headers['content-type'] || '');
        let prompt = '';
        let model = 'flow-img2img';
        let count = 1;
        let size = 'auto';
        let responseFormat = 'b64_json';
        let contextMode = 'auto';
        let images = [];

        try {
            if (/multipart\/form-data/i.test(ct)) {
                const rawBuf = await readRawBody(req);
                const parsed = parseMultipart(rawBuf, ct);
                prompt = parsed.fields.prompt || '';
                model = parsed.fields.model || model;
                count = Number(parsed.fields.n) || 1;
                size = parsed.fields.size || 'auto';
                responseFormat = parsed.fields.response_format || 'b64_json';
                images = parsed.images;
            } else {
                const body = await readJsonBody(req);
                prompt = body.prompt || '';
                model = body.model || model;
                count = Number(body.n) || 1;
                size = body.size || body.aspect_ratio || body.aspectRatio || 'auto';
                responseFormat = body.response_format || 'b64_json';
                contextMode = body.contextMode || (String(model).toLowerCase().includes('context-edit') ? 'text-continue' : 'auto');
                if (typeof body.image === 'string') images.push(body.image);
                if (typeof body.imageBase64 === 'string') images.push(body.imageBase64);
                if (Array.isArray(body.images)) images.push(...body.images);
                if (Array.isArray(body.image)) images.push(...body.image);
            }
        } catch (err) {
            return sendJson(res, 400, { error: { message: err.message, type: 'invalid_request_error' } });
        }

        const result = await dispatchGenerationTask(req, res, {
            protocol: isEdit ? 'openai-images-edits' : 'openai-images',
            origin: 'openai-proxy',
            model,
            prompt,
            images,
            contextMode,
            aspectRatio: size,
            count
        });

        if (!result.ok) {
            return sendJson(res, result.statusCode, { error: { message: result.error, type: 'bridge_error' } });
        }

        return sendJson(res, 200, {
            created: Math.floor(Date.now() / 1000),
            provider: 'google-flow-bridge',
            source: result.source,
            data: result.images.map((img) => {
                if (responseFormat === 'url') {
                    return { url: img.dataUrl, revised_prompt: prompt };
                }
                return { b64_json: img.b64_json, url: img.dataUrl, revised_prompt: prompt };
            })
        });
    }

    /* ---------------- 3. OpenAI /v1/chat/completions（兼容多模态图生图 + SSE） ---------------- */

    async function handleOpenAiChat(req, res) {
        let body;
        try { body = await readJsonBody(req); } catch (err) {
            return sendJson(res, 400, { error: { message: err.message, type: 'invalid_request_error' } });
        }

        const messages = Array.isArray(body.messages) ? body.messages : [];
        const model = String(body.model || 'flow-img2img');
        const stream = !!body.stream;
        const textParts = [];
        const images = [];

        // 提取最新一条 user 消息里的文本和图片（若无则合并所有 user 消息）
        const lastUser = [...messages].reverse().find((m) => m && m.role === 'user');
        const targetMessages = lastUser ? [lastUser] : messages;
        for (const msg of targetMessages) {
            if (!msg) continue;
            if (typeof msg.content === 'string') {
                textParts.push(msg.content);
            } else if (Array.isArray(msg.content)) {
                for (const part of msg.content) {
                    if (!part) continue;
                    if (part.type === 'text' && part.text) textParts.push(part.text);
                    else if (part.type === 'image_url' && part.image_url) {
                        const u = typeof part.image_url === 'string' ? part.image_url : part.image_url.url;
                        if (u) images.push(u);
                    }
                }
            }
        }

        const prompt = textParts.join('\n').trim();
        const isContextEdit = model.toLowerCase().includes('context-edit') || (messages.length > 2 && images.length === 0);

        const result = await dispatchGenerationTask(req, res, {
            protocol: 'openai-chat',
            origin: 'openai-chat',
            model,
            prompt,
            images,
            contextMode: isContextEdit ? 'text-continue' : (images.length ? 'image-edit' : 'auto'),
            count: Number(body.n) || 1
        });

        if (!result.ok) {
            return sendJson(res, result.statusCode, { error: { message: result.error, type: 'bridge_error' } });
        }

        const mdContent = result.images.map((img, i) => `![generated_${i + 1}](${img.dataUrl})`).join('\n\n');
        const chatId = 'chatcmpl-' + result.taskId;
        const created = Math.floor(Date.now() / 1000);

        if (stream) {
            setCors(res);
            res.writeHead(200, {
                'Content-Type': 'text/event-stream; charset=utf-8',
                'Cache-Control': 'no-cache',
                'Connection': 'keep-alive'
            });
            const chunk1 = {
                id: chatId,
                object: 'chat.completion.chunk',
                created,
                model,
                choices: [{ index: 0, delta: { role: 'assistant', content: mdContent }, finish_reason: null }]
            };
            const chunk2 = {
                id: chatId,
                object: 'chat.completion.chunk',
                created,
                model,
                choices: [{ index: 0, delta: {}, finish_reason: 'stop' }]
            };
            res.write(`data: ${JSON.stringify(chunk1)}\n\n`);
            res.write(`data: ${JSON.stringify(chunk2)}\n\n`);
            res.write('data: [DONE]\n\n');
            res.end();
            return;
        }

        return sendJson(res, 200, {
            id: chatId,
            object: 'chat.completion',
            created,
            model,
            choices: [
                {
                    index: 0,
                    message: {
                        role: 'assistant',
                        content: mdContent
                    },
                    finish_reason: 'stop'
                }
            ],
            usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }
        });
    }

    /* ---------------- 4. Google Gemini /v1beta/models/:model:generateContent ---------------- */

    async function handleGeminiGenerateContent(req, res, modelName) {
        let body;
        try { body = await readJsonBody(req); } catch (err) {
            return sendJson(res, 400, { error: { code: 400, message: err.message } });
        }

        const contents = Array.isArray(body.contents) ? body.contents : [];
        const texts = [];
        const images = [];
        for (const item of contents) {
            const parts = item && Array.isArray(item.parts) ? item.parts : [];
            for (const part of parts) {
                if (!part) continue;
                if (typeof part.text === 'string' && part.text.trim()) texts.push(part.text.trim());
                const inline = part.inlineData || part.inline_data;
                if (inline && inline.data) {
                    const mime = inline.mimeType || inline.mime_type || 'image/png';
                    images.push(`data:${mime};base64,${inline.data}`);
                }
            }
        }

        const prompt = texts.join('\n').trim();
        const genCfg = body.generationConfig || {};
        const imgCfg = genCfg.imageConfig || {};

        const result = await dispatchGenerationTask(req, res, {
            protocol: 'gemini-v1beta',
            origin: 'gemini-proxy',
            model: modelName || 'gemini-3-pro-image',
            prompt,
            images,
            contextMode: images.length ? 'image-edit' : 'auto',
            aspectRatio: imgCfg.aspectRatio || 'auto',
            resolution: imgCfg.imageSize || 'auto',
            count: Number(genCfg.candidateCount) || 1
        });

        if (!result.ok) {
            return sendJson(res, result.statusCode, { error: { code: result.statusCode, message: result.error } });
        }

        return sendJson(res, 200, {
            candidates: [
                {
                    index: 0,
                    finishReason: 'STOP',
                    content: {
                        role: 'model',
                        parts: result.images.map((img) => ({
                            inlineData: {
                                mimeType: img.mimeType || 'image/png',
                                data: img.b64_json
                            }
                        }))
                    }
                }
            ],
            modelVersion: modelName || 'google-flow-bridge'
        });
    }

    function start(port, host) {
        return new Promise((resolve, reject) => {
            if (server) return resolve({ port: activePort, host: activeHost });
            // 强制绑定本机回环，防止误配 0.0.0.0 暴露无鉴权本地接口到局域网
            const bindHost = (host === '::1' || host === 'localhost') ? host : '127.0.0.1';
            const srv = http.createServer((req, res) => {
                const reqOrigin = req.headers && req.headers.origin;
                if (reqOrigin && !isAllowedOrigin(reqOrigin)) {
                    return sendJson(res, 403, { success: false, error: '禁止外部网页跨域访问本地 Flow 服务' }, req);
                }

                setCors(res, req);
                if (req.method === 'OPTIONS') {
                    res.writeHead(204);
                    res.end();
                    return;
                }

                const urlPath = (req.url || '/').split('?')[0];

                // 健康检查放行
                if (req.method === 'GET' && (urlPath === '/health' || urlPath === '/v1/health')) {
                    const status = getStatus();
                    return sendJson(res, 200, {
                        ok: true,
                        bridge: 'google-flow-ps-bridge',
                        version: '5.10.2',
                        host: activeHost,
                        port: activePort,
                        busy: !!activeTask,
                        activeTask: getActiveTask(),
                        stats: { totalRequests, totalSuccess },
                        ...status
                    }, req);
                }

                // 鉴权检查（若设置了 API Key）
                if (!checkAuth(req)) {
                    return sendJson(res, 401, {
                        success: false,
                        error: { message: 'API Key 无效或缺失，请检查反代密钥设置', type: 'authentication_error' }
                    }, req);
                }

                if (req.method === 'GET' && urlPath === '/v1/proxy/status') {
                    return sendJson(res, 200, {
                        ok: true,
                        host: activeHost,
                        port: activePort,
                        busy: !!activeTask,
                        stats: { totalRequests, totalSuccess },
                        ...getStatus()
                    });
                }

                if (req.method === 'GET' && (urlPath === '/v1/models' || urlPath === '/models')) {
                    return sendJson(res, 200, { object: 'list', data: AVAILABLE_MODELS });
                }

                if (req.method === 'POST' && urlPath === '/v1/flow/generate') {
                    handleFlowGenerate(req, res);
                    return;
                }

                if (req.method === 'POST' && urlPath === '/v1/flow/abort') {
                    const cancelled = cancelActiveTask('收到客户端取消请求');
                    return sendJson(res, 200, { ok: true, cancelled });
                }

                if (req.method === 'POST' && (urlPath === '/v1/images/generations' || urlPath === '/images/generations')) {
                    handleOpenAiImages(req, res, false);
                    return;
                }

                if (req.method === 'POST' && (urlPath === '/v1/images/edits' || urlPath === '/images/edits')) {
                    handleOpenAiImages(req, res, true);
                    return;
                }

                if (req.method === 'POST' && (urlPath === '/v1/chat/completions' || urlPath === '/chat/completions')) {
                    handleOpenAiChat(req, res);
                    return;
                }

                const geminiMatch = urlPath.match(/^\/v1beta\/models\/([^:/]+):generateContent$/i);
                if (req.method === 'POST' && geminiMatch) {
                    handleGeminiGenerateContent(req, res, decodeURIComponent(geminiMatch[1]));
                    return;
                }

                return sendJson(res, 404, { success: false, error: 'Not Found: ' + urlPath });
            });

            srv.on('error', reject);
            const listenPort = port == null ? 18765 : Number(port);
            srv.listen(listenPort, bindHost, () => {
                server = srv;
                activePort = srv.address().port;
                activeHost = bindHost;
                onLog('info', `反代与 PS 桥接网关已启动: http://${activeHost}:${activePort}`);
                resolve({ port: activePort, host: activeHost });
            });
        });
    }

    function stop() {
        return new Promise((resolve) => {
            cancelActiveTask('服务关闭');
            if (!server) return resolve();
            const srv = server;
            server = null;
            activePort = 0;
            srv.close(() => resolve());
        });
    }

    return {
        AVAILABLE_MODELS,
        start,
        stop,
        dispatchGenerationTask,
        getActiveTask,
        resolveActiveTaskManually,
        cancelActiveTask,
        isExtensionConnected,
        getExtensionStatus,
        dispatchToExtension,
        requestExtensionCapture,
        requestExtensionResetTemplate
    };
}

module.exports = {
    AVAILABLE_MODELS,
    createBridgeServer
};
