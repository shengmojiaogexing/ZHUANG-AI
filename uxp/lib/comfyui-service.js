/* ============================================================
 * comfyui-service.js — ComfyUI 双模工作流引擎（原生 API + SDPPP 实时同步）
 *
 * 模式 1 · 原生 ComfyUI REST + WebSocket API（零扩展依赖）：
 *   · /system_stats（GPU/显存检测）、/queue、/interrupt、/v2/userdata?path=workflows
 *   · 解析 ComfyUI 导出的 API JSON 工作流，自动提取图像槽位与可调节点参数
 *   · /upload/image 上传 PS 选区/画布 → /prompt 提交 → /ws 实时进度 → /history & /view 回图
 *
 * 模式 2 · SDPPP 实时同步协议（与惠绘PS HHPS v1.5.0 / sd-ppp api_level=507 同协议）：
 *   · 内置轻量 Engine.IO v4 / Socket.IO v4 WebSocket 客户端直连 /sd-ppp/
 *   · 实时读取 ComfyUI 当前打开的工作流表单（widgetTableStructure / widgetTableValue）
 *   · 通过 F_workflow 切换工作流、同步控件值、触发运行与拉取输出图像
 * ============================================================ */
(function (root, factory) {
    'use strict';
    var api = factory(root);
    if (typeof module === 'object' && module.exports) module.exports = api;
    if (root) root.AuroraComfyUI = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
    'use strict';

    var DEFAULT_URL = 'http://127.0.0.1:8188';
    var SDPPP_API_LEVEL = '507';
    var UI_ONLY_NODES = {
        Note: true,
        MarkdownNote: true,
        'Label (rgthree)': true,
        Reroute: true
    };
    var objectInfoCache = {}; // { baseUrl: { at, data } }

    function normalizeBaseUrl(rawUrl) {
        var text = String(rawUrl || '').trim();
        if (!text) return DEFAULT_URL;
        try {
            var u = new URL(/^https?:\/\//i.test(text) ? text : ('http://' + text));
            var pathname = (u.pathname || '').replace(/\/+$/, '');
            if (pathname === '/') pathname = '';
            var host = String(u.hostname || '').trim();
            var origin = u.origin;
            if (/\.container\.x-gpu\.com$/i.test(host)) {
                var replaced = host.replace(/-80(?=\.container\.x-gpu\.com$)/i, '-8188');
                if (replaced !== host) origin = u.protocol + '//' + replaced;
                else if (u.port === '80') origin = u.protocol + '//' + host + ':8188';
            }
            return origin + pathname;
        } catch (ignore) {
            return DEFAULT_URL;
        }
    }

    function joinUrl(base, pathStr) {
        var b = normalizeBaseUrl(base).replace(/\/+$/, '');
        var p = String(pathStr || '');
        return b + (p.charAt(0) === '/' ? p : '/' + p);
    }

    function toWsBase(baseUrl) {
        var b = normalizeBaseUrl(baseUrl);
        return b.replace(/^https:/i, 'wss:').replace(/^http:/i, 'ws:');
    }

    /* ---------------- 跨端网络适配层 ---------------- */

    function hasDesktopNet() {
        return !!(root.ZhuangDesktop && root.ZhuangDesktop.isDesktop && typeof root.ZhuangDesktop.netRequest === 'function');
    }

    function dataUrlToBytes(dataUrl) {
        var m = String(dataUrl || '').match(/^data:([^;]+);base64,(.+)$/i);
        var mime = m ? m[1] : 'image/png';
        var b64 = (m ? m[2] : String(dataUrl || '')).replace(/\s+/g, '');
        if (typeof Buffer !== 'undefined') {
            var buf = Buffer.from(b64, 'base64');
            return { mime: mime, bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength) };
        }
        var bin = atob(b64);
        var arr = new Uint8Array(bin.length);
        for (var i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
        return { mime: mime, bytes: arr };
    }

    function bytesToBase64(bytes) {
        if (typeof Buffer !== 'undefined') return Buffer.from(bytes).toString('base64');
        var chunks = [];
        for (var i = 0; i < bytes.length; i += 8192) {
            chunks.push(String.fromCharCode.apply(null, bytes.subarray(i, i + 8192)));
        }
        return btoa(chunks.join(''));
    }

    async function httpRequest(url, options) {
        var opts = options || {};
        var method = String(opts.method || 'GET').toUpperCase();
        var headers = Object.assign({}, opts.headers || {});
        var timeoutMs = Number(opts.timeoutMs) || 30000;
        var responseType = opts.responseType || 'text';

        if (opts.signal && opts.signal.aborted) {
            var e = new Error('任务已取消');
            e.name = 'AbortError';
            e.aborted = true;
            throw e;
        }

        if (hasDesktopNet()) {
            return root.ZhuangDesktop.netRequest({
                url: url,
                method: method,
                headers: headers,
                body: opts.body,
                responseType: responseType,
                timeoutMs: timeoutMs
            });
        }

        var ctrl = typeof AbortController === 'function' ? new AbortController() : null;
        var timer = null;
        var onAbort = null;
        if (ctrl) {
            timer = setTimeout(function () { ctrl.abort(); }, timeoutMs);
            if (opts.signal) {
                onAbort = function () { ctrl.abort(); };
                opts.signal.addEventListener('abort', onAbort, { once: true });
            }
        }
        try {
            var init = { method: method, headers: headers };
            if (ctrl) init.signal = ctrl.signal;
            if (opts.body !== undefined && opts.body !== null && method !== 'GET' && method !== 'HEAD') {
                init.body = typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body);
            }
            var r = await fetch(url, init);
            var ct = r.headers && r.headers.get ? (r.headers.get('content-type') || '') : '';
            if (responseType === 'base64') {
                var ab = await r.arrayBuffer();
                return {
                    ok: r.ok,
                    status: r.status,
                    statusText: r.statusText || '',
                    contentType: ct,
                    bodyBase64: bytesToBase64(new Uint8Array(ab))
                };
            }
            return {
                ok: r.ok,
                status: r.status,
                statusText: r.statusText || '',
                contentType: ct,
                bodyText: await r.text()
            };
        } finally {
            if (timer) clearTimeout(timer);
            if (opts.signal && onAbort) opts.signal.removeEventListener('abort', onAbort);
        }
    }

    async function httpUploadMultipart(url, payload) {
        var p = payload || {};
        if (hasDesktopNet() && typeof root.ZhuangDesktop.netUploadMultipart === 'function') {
            return root.ZhuangDesktop.netUploadMultipart({
                url: url,
                fieldName: p.fieldName || 'image',
                fileName: p.fileName || 'aurora_upload.png',
                mimeType: p.mimeType || 'image/png',
                dataUrl: p.dataUrl,
                extraFields: p.extraFields || {},
                headers: p.headers || {},
                timeoutMs: p.timeoutMs || 120000
            });
        }

        var parsed = dataUrlToBytes(p.dataUrl);
        var fieldName = String(p.fieldName || 'image').replace(/["\r\n]/g, '');
        var fileName = String(p.fileName || 'aurora_upload.png').replace(/["\r\n]/g, '');
        var mime = String(p.mimeType || parsed.mime || 'image/png').replace(/[\r\n]/g, '');
        var boundary = '----AuroraComfyBoundary' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
        var enc = function (str) {
            if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(str);
            return new Uint8Array(Buffer.from(str, 'utf8'));
        };
        var chunks = [];
        var extra = p.extraFields || {};
        Object.keys(extra).forEach(function (k) {
            if (extra[k] === undefined || extra[k] === null) return;
            chunks.push(enc('--' + boundary + '\r\nContent-Disposition: form-data; name="' + k + '"\r\n\r\n' + String(extra[k]) + '\r\n'));
        });
        chunks.push(enc('--' + boundary + '\r\nContent-Disposition: form-data; name="' + fieldName + '"; filename="' + fileName + '"\r\nContent-Type: ' + mime + '\r\n\r\n'));
        chunks.push(parsed.bytes);
        chunks.push(enc('\r\n--' + boundary + '--\r\n'));

        var totalLen = 0;
        chunks.forEach(function (c) { totalLen += c.length; });
        var body = new Uint8Array(totalLen);
        var offset = 0;
        chunks.forEach(function (c) { body.set(c, offset); offset += c.length; });

        var headers = Object.assign({}, p.headers || {});
        headers['Content-Type'] = 'multipart/form-data; boundary=' + boundary;

        var r = await fetch(url, { method: 'POST', headers: headers, body: body });
        return {
            ok: r.ok,
            status: r.status,
            statusText: r.statusText || '',
            contentType: r.headers && r.headers.get ? (r.headers.get('content-type') || '') : '',
            bodyText: await r.text()
        };
    }

    function parseJsonSafe(text) {
        try { return JSON.parse(String(text || '')); } catch (ignore) { return null; }
    }

    function sleepWithSignal(ms, signal) {
        return new Promise(function (resolve, reject) {
            if (signal && signal.aborted) {
                var e = new Error('任务已取消'); e.name = 'AbortError'; e.aborted = true;
                return reject(e);
            }
            var t = setTimeout(function () {
                if (signal && onAb) signal.removeEventListener('abort', onAb);
                resolve();
            }, ms);
            var onAb = function () {
                clearTimeout(t);
                var e = new Error('任务已取消'); e.name = 'AbortError'; e.aborted = true;
                reject(e);
            };
            if (signal) signal.addEventListener('abort', onAb, { once: true });
        });
    }

    function formatPromptErrors(payload) {
        if (!payload || typeof payload !== 'object') return '';
        var parts = [];
        if (payload.error != null) {
            if (typeof payload.error === 'object') {
                parts.push(String(payload.error.message || payload.error.type || JSON.stringify(payload.error)));
            } else {
                parts.push(String(payload.error));
            }
        }
        if (payload.node_errors && typeof payload.node_errors === 'object') {
            Object.keys(payload.node_errors).forEach(function (nid) {
                var item = payload.node_errors[nid];
                var msg = '';
                if (item && Array.isArray(item.errors)) {
                    msg = item.errors.map(function (er) {
                        return typeof er === 'string' ? er : (er && (er.message || er.details) || JSON.stringify(er));
                    }).join('; ');
                } else {
                    msg = typeof item === 'string' ? item : JSON.stringify(item);
                }
                parts.push('节点 #' + nid + ': ' + msg);
            });
        }
        return parts.filter(Boolean).join('\n');
    }

    /* ---------------- ComfyUI 基础 REST 接口 ---------------- */

    async function getSystemStats(baseUrl) {
        var res = await httpRequest(joinUrl(baseUrl, '/system_stats'), { method: 'GET', timeoutMs: 8000 });
        if (!res.ok) throw new Error('无法连接 ComfyUI（HTTP ' + res.status + '）');
        var data = parseJsonSafe(res.bodyText) || {};
        var sys = data.system || {};
        var dev = Array.isArray(data.devices) && data.devices.length ? data.devices[0] : null;
        var vramTotal = dev ? Number(dev.vram_total) || 0 : 0;
        var vramFree = dev ? Number(dev.vram_free) || 0 : 0;
        var vramUsed = Math.max(0, vramTotal - vramFree);
        return {
            ok: true,
            version: String(sys.comfyui_version || ''),
            gpuName: dev ? String(dev.name || dev.type || 'GPU').replace(/^cuda:\d+\s*/i, '').split(':')[0].trim() : '',
            vramTotalGb: vramTotal > 0 ? +(vramTotal / 1073741824).toFixed(1) : 0,
            vramUsedGb: vramTotal > 0 ? +(vramUsed / 1073741824).toFixed(1) : 0,
            vramUsedPct: vramTotal > 0 ? Math.min(100, Math.round((vramUsed / vramTotal) * 100)) : 0,
            raw: data
        };
    }

    async function getQueue(baseUrl) {
        var res = await httpRequest(joinUrl(baseUrl, '/queue'), { method: 'GET', timeoutMs: 8000 });
        if (!res.ok) throw new Error('获取 ComfyUI 队列失败');
        var data = parseJsonSafe(res.bodyText) || {};
        var running = Array.isArray(data.queue_running) ? data.queue_running : [];
        var pending = Array.isArray(data.queue_pending) ? data.queue_pending : [];
        var extractIds = function (arr) {
            return arr.map(function (item) { return Array.isArray(item) && item.length > 1 ? String(item[1]) : ''; }).filter(Boolean);
        };
        return {
            running: running.length,
            pending: pending.length,
            runningIds: extractIds(running),
            pendingIds: extractIds(pending)
        };
    }

    async function interrupt(baseUrl, promptId) {
        var body = promptId ? { prompt_id: String(promptId) } : {};
        var res = await httpRequest(joinUrl(baseUrl, '/interrupt'), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: body,
            timeoutMs: 10000
        });
        if (!res.ok) throw new Error('中断 ComfyUI 失败（HTTP ' + res.status + '）');
        return true;
    }

    async function clearQueue(baseUrl) {
        var res = await httpRequest(joinUrl(baseUrl, '/queue'), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: { clear: true },
            timeoutMs: 10000
        });
        if (!res.ok) throw new Error('清空 ComfyUI 队列失败（HTTP ' + res.status + '）');
        return true;
    }

    async function listUserWorkflows(baseUrl) {
        var list = [];
        try {
            var r1 = await httpRequest(joinUrl(baseUrl, '/v2/userdata?path=' + encodeURIComponent('workflows')), { method: 'GET', timeoutMs: 10000 });
            if (r1.ok && r1.bodyText) {
                var arr = parseJsonSafe(r1.bodyText);
                if (Array.isArray(arr)) {
                    arr.forEach(function (item) {
                        if (item && item.type === 'file' && /\.json$/i.test(item.name || item.path || '')) {
                            var p = String(item.path || item.name).replace(/\\/g, '/');
                            list.push({ path: p, name: String(item.name || p.split('/').pop() || p).trim() });
                        }
                    });
                }
            }
        } catch (ignore) {}
        if (!list.length) {
            try {
                var r2 = await httpRequest(joinUrl(baseUrl, '/userdata?dir=' + encodeURIComponent('workflows') + '&recurse=true'), { method: 'GET', timeoutMs: 10000 });
                if (r2.ok && r2.bodyText) {
                    var arr2 = parseJsonSafe(r2.bodyText);
                    if (Array.isArray(arr2)) {
                        arr2.forEach(function (entry) {
                            if (typeof entry === 'string' && /\.json$/i.test(entry)) {
                                var p2 = entry.replace(/\\/g, '/');
                                list.push({ path: p2.indexOf('workflows/') === 0 ? p2 : ('workflows/' + p2), name: p2.split('/').pop() || p2 });
                            }
                        });
                    }
                }
            } catch (ignore) {}
        }
        return list.sort(function (a, b) { return a.path.localeCompare(b.path); });
    }

    async function getObjectInfo(baseUrl) {
        var key = normalizeBaseUrl(baseUrl);
        var cached = objectInfoCache[key];
        if (cached && (Date.now() - cached.at < 300000)) return cached.data;
        try {
            var res = await httpRequest(joinUrl(key, '/object_info'), { method: 'GET', timeoutMs: 15000 });
            if (res.ok && res.bodyText) {
                var parsed = parseJsonSafe(res.bodyText);
                if (parsed && typeof parsed === 'object') {
                    objectInfoCache[key] = { at: Date.now(), data: parsed };
                    return parsed;
                }
            }
        } catch (ignore) {}
        return null;
    }

    async function uploadImage(baseUrl, dataUrl, fileName) {
        var safeName = String(fileName || ('aurora_' + Date.now() + '.png')).replace(/[^\w.\-]+/g, '_');
        if (!/\.(png|jpg|jpeg|webp)$/i.test(safeName)) safeName += '.png';
        var res = await httpUploadMultipart(joinUrl(baseUrl, '/upload/image'), {
            fieldName: 'image',
            fileName: safeName,
            mimeType: 'image/png',
            dataUrl: dataUrl,
            extraFields: { type: 'input', overwrite: 'true' },
            timeoutMs: 120000
        });
        if (!res.ok) throw new Error('上传图片到 ComfyUI 失败（HTTP ' + res.status + '）');
        var json = parseJsonSafe(res.bodyText) || {};
        var name = String(json.name || json.filename || '').trim();
        if (!name) throw new Error('ComfyUI 未返回上传后的文件名');
        var subfolder = String(json.subfolder || '').trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
        return {
            name: name,
            subfolder: subfolder,
            type: String(json.type || 'input'),
            widgetValue: subfolder ? (subfolder + '/' + name) : name
        };
    }

    async function getHistory(baseUrl, promptId) {
        try {
            var res = await httpRequest(joinUrl(baseUrl, '/history/' + encodeURIComponent(String(promptId))), { method: 'GET', timeoutMs: 12000 });
            if (!res.ok) return {};
            return parseJsonSafe(res.bodyText) || {};
        } catch (ignore) {
            return {};
        }
    }

    async function getAllHistory(baseUrl) {
        try {
            var res = await httpRequest(joinUrl(baseUrl, '/history'), { method: 'GET', timeoutMs: 12000 });
            if (!res.ok) return {};
            return parseJsonSafe(res.bodyText) || {};
        } catch (ignore) {
            return {};
        }
    }

    function buildViewUrl(baseUrl, filename, subfolder, type) {
        var q = 'filename=' + encodeURIComponent(String(filename || ''))
            + '&type=' + encodeURIComponent(String(type || 'output'))
            + '&subfolder=' + encodeURIComponent(String(subfolder || ''));
        return joinUrl(baseUrl, '/view?' + q);
    }

    async function downloadOutputImage(baseUrl, imgMeta, signal) {
        var url = buildViewUrl(baseUrl, imgMeta.filename, imgMeta.subfolder || '', imgMeta.type || 'output');
        var res = await httpRequest(url, { method: 'GET', responseType: 'base64', timeoutMs: 90000, signal: signal });
        if (!res.ok || !res.bodyBase64) throw new Error('拉取 ComfyUI 输出图失败（HTTP ' + res.status + '）');
        var mime = String(res.contentType || '').split(';')[0].trim().toLowerCase();
        if (!/^image\//i.test(mime)) {
            if (/\.jpe?g$/i.test(imgMeta.filename || '')) mime = 'image/jpeg';
            else if (/\.webp$/i.test(imgMeta.filename || '')) mime = 'image/webp';
            else mime = 'image/png';
        }
        return {
            dataUrl: 'data:' + mime + ';base64,' + res.bodyBase64,
            sourceUrl: url,
            filename: imgMeta.filename || ''
        };
    }

    /* ---------------- 原生 API JSON 工作流解析 ---------------- */

    function isLinkedInput(val) {
        return Array.isArray(val) && val.length === 2 && (typeof val[0] === 'string' || typeof val[0] === 'number') && typeof val[1] === 'number';
    }

    function isImageInputKey(classType, inputName) {
        var ct = String(classType || '').toLowerCase();
        var key = String(inputName || '').toLowerCase();
        if (key === 'image' || key === 'image_path') {
            if (ct.indexOf('load') !== -1 || ct.indexOf('image') !== -1 || ct.indexOf('mask') !== -1) return true;
        }
        return false;
    }

    function isMaskInputKey(classType, inputName) {
        var ct = String(classType || '').toLowerCase();
        var key = String(inputName || '').toLowerCase();
        return ct.indexOf('loadimagemask') !== -1 || key === 'mask' || key === 'mask_path';
    }

    function extractObjectInfoCombo(objectInfo, classType, inputName) {
        if (!objectInfo || !classType || !objectInfo[classType]) return [];
        var def = objectInfo[classType].input || {};
        var spec = (def.required && def.required[inputName]) || (def.optional && def.optional[inputName]);
        if (Array.isArray(spec) && Array.isArray(spec[0])) {
            return spec[0].map(function (v) { return { value: String(v), label: String(v) }; });
        }
        return [];
    }

    function parseApiWorkflow(rawJson, objectInfo) {
        var wf = typeof rawJson === 'string' ? parseJsonSafe(rawJson) : rawJson;
        if (!wf || typeof wf !== 'object' || Array.isArray(wf)) {
            return { ok: false, error: '无效的 JSON 工作流文件' };
        }
        // 检测是否为普通 UI 格式（含 nodes 数组和 links 数组）
        if (Array.isArray(wf.nodes) && (Array.isArray(wf.links) || wf.version != null)) {
            return {
                ok: false,
                isUiFormat: true,
                error: '当前是 ComfyUI 界面格式工作流，请在 ComfyUI 中点击「工作流 → 导出 (API)」重新导出 JSON，或切换到「SDPPP 同步」模式直接联动当前 ComfyUI 页面。'
            };
        }

        var promptGraph = {};
        var imageSlots = [];
        var paramFields = [];
        var nodeIds = Object.keys(wf);

        nodeIds.forEach(function (nid) {
            var node = wf[nid];
            if (!node || typeof node !== 'object' || !node.class_type) return;
            var ct = String(node.class_type).trim();
            if (UI_ONLY_NODES[ct]) return;
            promptGraph[nid] = node;

            var title = (node._meta && node._meta.title) ? String(node._meta.title).trim() : ct;
            var inputs = (node.inputs && typeof node.inputs === 'object') ? node.inputs : {};

            Object.keys(inputs).forEach(function (inpKey) {
                var val = inputs[inpKey];
                if (isLinkedInput(val)) return;
                if (val === null || val === undefined || typeof val === 'object') return;

                if (typeof val === 'string' && (isImageInputKey(ct, inpKey) || isMaskInputKey(ct, inpKey))) {
                    imageSlots.push({
                        slotKey: 'api::' + nid + '::' + inpKey,
                        nodeId: nid,
                        inputName: inpKey,
                        classType: ct,
                        label: title + ' · ' + inpKey,
                        defaultValue: val,
                        isMask: isMaskInputKey(ct, inpKey)
                    });
                    return;
                }

                // 跳过保存前缀等纯内部输出项（保留用户关心的生成参数）
                if (/^saveimage$/i.test(ct) && inpKey === 'filename_prefix') return;
                if (/^loadimage/i.test(ct) && (inpKey === 'upload' || inpKey === 'choose file to upload')) return;

                var combo = extractObjectInfoCombo(objectInfo, ct, inpKey);
                var lowKey = inpKey.toLowerCase();
                var lowCt = ct.toLowerCase();
                var kind = 'string';
                var priority = 50;

                if (combo.length > 0) {
                    kind = 'select';
                    priority = (/sampler|scheduler/.test(lowKey) ? 30 : 45);
                } else if (typeof val === 'boolean') {
                    kind = 'boolean';
                    priority = 40;
                } else if (typeof val === 'number') {
                    kind = 'number';
                    if (/steps|cfg|denoise|seed/.test(lowKey)) priority = 20;
                    else if (/width|height|batch/.test(lowKey)) priority = 25;
                    else priority = 40;
                } else if (typeof val === 'string') {
                    if (/text|prompt|positive|negative|caption|string/.test(lowKey) || lowCt.indexOf('cliptext') !== -1 || val.length > 36 || val.indexOf('\n') !== -1) {
                        kind = 'textarea';
                        priority = 10;
                    }
                }

                paramFields.push({
                    fieldKey: 'api::' + nid + '::' + inpKey,
                    nodeId: nid,
                    inputName: inpKey,
                    classType: ct,
                    nodeTitle: title,
                    label: title + ' · ' + inpKey,
                    kind: kind,
                    value: val,
                    options: combo,
                    isSeed: lowKey === 'seed' || lowKey === 'noise_seed',
                    isInt: typeof val === 'number' && Math.floor(val) === val && lowKey !== 'cfg' && lowKey !== 'denoise' && lowKey !== 'strength',
                    priority: priority
                });
            });
        });

        if (!Object.keys(promptGraph).length) {
            return { ok: false, error: '未在 JSON 中找到有效的 ComfyUI API 节点（缺少 class_type）' };
        }

        paramFields.sort(function (a, b) {
            if (a.priority !== b.priority) return a.priority - b.priority;
            return String(a.nodeId).localeCompare(String(b.nodeId), undefined, { numeric: true });
        });

        return {
            ok: true,
            promptGraph: promptGraph,
            imageSlots: imageSlots,
            paramFields: paramFields,
            nodeCount: Object.keys(promptGraph).length
        };
    }

    function extractOutputsFromHistoryRecord(record, promptGraphOrNodes) {
        if (!record || typeof record !== 'object') return [];
        var outputs = record.outputs && typeof record.outputs === 'object' ? record.outputs : {};
        var saved = [];
        var preview = [];
        Object.keys(outputs).forEach(function (nid) {
            var nodeOut = outputs[nid];
            if (!nodeOut || !Array.isArray(nodeOut.images)) return;
            var nodeMeta = promptGraphOrNodes && (promptGraphOrNodes[nid] || promptGraphOrNodes[Number(nid)]);
            var ct = String((nodeMeta && (nodeMeta.class_type || nodeMeta.classType || nodeMeta.type)) || '').toLowerCase();
            var isPreviewNode = /^previewimage$/i.test(ct);
            nodeOut.images.forEach(function (img) {
                if (!img || !img.filename) return;
                var entry = {
                    nodeId: nid,
                    filename: String(img.filename),
                    subfolder: String(img.subfolder || ''),
                    type: String(img.type || 'output')
                };
                if (!isPreviewNode && entry.type !== 'temp') saved.push(entry);
                else preview.push(entry);
            });
        });
        return saved.length ? saved : preview;
    }

    function openComfyWsMonitor(baseUrl, clientId, handlers) {
        if (typeof root.WebSocket !== 'function') return function () {};
        var wsUrl = toWsBase(baseUrl) + '/ws?clientId=' + encodeURIComponent(clientId);
        var ws = null;
        try { ws = new root.WebSocket(wsUrl); } catch (ignore) { return function () {}; }
        ws.onmessage = function (ev) {
            if (typeof ev.data !== 'string') return;
            var msg = parseJsonSafe(ev.data);
            if (!msg || typeof msg !== 'object') return;
            var type = msg.type;
            var d = msg.data || {};
            if (d.prompt_id && handlers.onPromptId) handlers.onPromptId(String(d.prompt_id));
            if (type === 'progress' && d.max > 0) {
                var pct = Math.min(100, Math.round((Number(d.value) / Number(d.max)) * 100));
                if (handlers.onProgress) handlers.onProgress({ phase: 'running', percent: pct, nodeId: d.node ? String(d.node) : '', detail: '采样进度 ' + pct + '%（' + d.value + '/' + d.max + '）' });
            } else if (type === 'executing') {
                if (d.node == null) {
                    if (handlers.onDone) handlers.onDone(d.prompt_id ? String(d.prompt_id) : '');
                } else if (handlers.onProgress) {
                    handlers.onProgress({ phase: 'running', percent: null, nodeId: String(d.node), detail: '正在执行节点 #' + d.node });
                }
            } else if (type === 'execution_success') {
                if (handlers.onDone) handlers.onDone(d.prompt_id ? String(d.prompt_id) : '');
            } else if (type === 'execution_error' || type === 'execution_interrupted') {
                var errTxt = String(d.exception_message || d.error || d.message || (type === 'execution_interrupted' ? 'ComfyUI 执行已中断' : 'ComfyUI 节点执行报错'));
                if (handlers.onError) handlers.onError(new Error(errTxt));
            }
        };
        ws.onerror = function () {};
        return function () {
            try { if (ws && ws.readyState <= 1) ws.close(); } catch (ignore) {}
        };
    }

    async function waitHistoryAndDownload(baseUrl, promptId, promptGraphOrNodes, options) {
        var opts = options || {};
        var signal = opts.signal || null;
        var onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : function () {};
        var wsState = opts.wsState || { error: null, done: false };
        var deadline = Date.now() + (Number(opts.timeoutMs) || 600000);

        while (Date.now() < deadline) {
            if (signal && signal.aborted) {
                await interrupt(baseUrl, promptId).catch(function () {});
                var ab = new Error('任务已取消'); ab.aborted = true; throw ab;
            }
            if (wsState.error) throw wsState.error;

            var hist = await getHistory(baseUrl, promptId);
            var rec = hist && hist[promptId];
            if (rec) {
                if (rec.status && rec.status.status_str === 'error') {
                    throw new Error('ComfyUI 工作流执行失败，请检查 ComfyUI 控制台报错');
                }
                var refs = extractOutputsFromHistoryRecord(rec, promptGraphOrNodes);
                if (refs.length) {
                    var images = [];
                    for (var i = 0; i < refs.length; i++) {
                        onProgress({ phase: 'download', percent: 100, detail: '正在拉取输出图 (' + (i + 1) + '/' + refs.length + ')…' });
                        images.push(await downloadOutputImage(baseUrl, refs[i], signal));
                    }
                    return { ok: true, promptId: promptId, images: images };
                }
                if (rec.status && rec.status.completed) {
                    throw new Error('工作流已执行完毕，但未检测到图像输出节点（请确认包含 SaveImage 或 PreviewImage 节点）');
                }
            }
            await sleepWithSignal(700, signal);
        }
        throw new Error('等待 ComfyUI 输出结果超时');
    }

    /** 原生 API 模式执行：上传图像 -> 覆写参数 -> 提交 /prompt -> WS 进度 -> 拉取输出图 */
    async function runApiWorkflow(options) {
        var opts = options || {};
        var baseUrl = normalizeBaseUrl(opts.baseUrl);
        var signal = opts.signal || null;
        var onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : function () {};
        if (!opts.promptGraph || typeof opts.promptGraph !== 'object') {
            throw new Error('请先导入或选择一个 ComfyUI API 工作流');
        }

        var graph = JSON.parse(JSON.stringify(opts.promptGraph));

        // 1. 上传图像槽位
        var uploads = Array.isArray(opts.imageUploads) ? opts.imageUploads : [];
        for (var i = 0; i < uploads.length; i++) {
            if (signal && signal.aborted) { var e1 = new Error('任务已取消'); e1.aborted = true; throw e1; }
            var up = uploads[i];
            if (!up || !up.dataUrl) continue;
            onProgress({ phase: 'upload', percent: null, detail: '正在上传图像到 ComfyUI (' + (i + 1) + '/' + uploads.length + ')…' });
            var uploaded = await uploadImage(baseUrl, up.dataUrl, up.fileName || ('aurora_' + Date.now() + '_' + i + '.png'));
            if (graph[up.nodeId] && graph[up.nodeId].inputs) {
                graph[up.nodeId].inputs[up.inputName] = uploaded.widgetValue;
            }
        }

        // 2. 应用参数覆写与随机种子
        var overrides = Array.isArray(opts.paramOverrides) ? opts.paramOverrides : [];
        overrides.forEach(function (ov) {
            if (!ov || !graph[ov.nodeId] || !graph[ov.nodeId].inputs) return;
            var val = ov.value;
            if (ov.isSeed && opts.randomizeSeed) {
                val = Math.floor(Math.random() * 900719925474000);
            }
            graph[ov.nodeId].inputs[ov.inputName] = val;
        });

        // 3. 打开原生 /ws 监听进度并提交 /prompt
        var clientId = 'aurora_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
        var wsState = { error: null, done: false };
        var closeWs = openComfyWsMonitor(baseUrl, clientId, {
            onProgress: function (p) {
                if (p.nodeId && graph[p.nodeId]) {
                    var title = (graph[p.nodeId]._meta && graph[p.nodeId]._meta.title) || graph[p.nodeId].class_type || ('#' + p.nodeId);
                    p.detail = title + (p.percent != null ? (' · ' + p.percent + '%') : '');
                }
                onProgress(p);
            },
            onDone: function () { wsState.done = true; },
            onError: function (err) { wsState.error = err; }
        });

        try {
            onProgress({ phase: 'submit', percent: null, detail: '正在提交任务到 ComfyUI…' });
            var res = await httpRequest(joinUrl(baseUrl, '/prompt'), {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: { prompt: graph, client_id: clientId },
                timeoutMs: 30000,
                signal: signal
            });
            var json = parseJsonSafe(res.bodyText) || {};
            if (!res.ok || !json.prompt_id) {
                var detail = formatPromptErrors(json);
                throw new Error(detail || ('提交 ComfyUI 队列失败（HTTP ' + res.status + '）'));
            }
            var promptId = String(json.prompt_id);
            onProgress({ phase: 'queued', percent: 0, detail: '已进入 ComfyUI 队列…' });
            return await waitHistoryAndDownload(baseUrl, promptId, graph, {
                signal: signal,
                onProgress: onProgress,
                wsState: wsState
            });
        } finally {
            closeWs();
        }
    }

    /* ---------------- 模式 2：SDPPP 实时同步桥（Engine.IO v4 / Socket.IO v4） ---------------- */

    function createSdpppBridge() {
        var ws = null;
        var baseUrl = DEFAULT_URL;
        var socketSid = '';
        var connected = false;
        var ackSeq = 0;
        var pendingAcks = {};
        var eventListeners = {};
        var comfyStores = {};
        var targetSid = '';
        var onStoresUpdated = null;

        function emitLocal(event, payload) {
            var arr = eventListeners[event];
            if (!arr) return;
            arr.slice().forEach(function (fn) {
                try { fn(payload); } catch (ignore) {}
            });
        }

        function onLocal(event, fn) {
            if (!eventListeners[event]) eventListeners[event] = [];
            eventListeners[event].push(fn);
        }

        function offLocal(event, fn) {
            var arr = eventListeners[event];
            if (!arr) return;
            eventListeners[event] = arr.filter(function (f) { return f !== fn; });
        }

        function setDeep(obj, pathArr, val) {
            if (!obj || !Array.isArray(pathArr) || !pathArr.length) return;
            var cur = obj;
            for (var i = 0; i < pathArr.length - 1; i++) {
                var k = pathArr[i];
                if (!cur[k] || typeof cur[k] !== 'object') cur[k] = {};
                cur = cur[k];
            }
            cur[pathArr[pathArr.length - 1]] = val;
        }

        function delDeep(obj, pathArr) {
            if (!obj || !Array.isArray(pathArr) || !pathArr.length) return;
            var cur = obj;
            for (var i = 0; i < pathArr.length - 1; i++) {
                var k = pathArr[i];
                if (!cur[k] || typeof cur[k] !== 'object') return;
                cur = cur[k];
            }
            delete cur[pathArr[pathArr.length - 1]];
        }

        function sendRaw(str) {
            if (!ws || ws.readyState !== 1) return false;
            ws.send(str);
            return true;
        }

        function emitEvent(event, data, expectAck, timeoutMs) {
            if (!ws || ws.readyState !== 1) return Promise.reject(new Error('SDPPP 未连接'));
            if (!expectAck) {
                sendRaw('42' + JSON.stringify([event, data]));
                return Promise.resolve(null);
            }
            var id = ++ackSeq;
            return new Promise(function (resolve, reject) {
                var timer = setTimeout(function () {
                    delete pendingAcks[id];
                    reject(new Error('SDPPP 请求超时：' + event));
                }, Number(timeoutMs) || 15000);
                pendingAcks[id] = {
                    resolve: function (v) { clearTimeout(timer); resolve(v); },
                    reject: function (e) { clearTimeout(timer); reject(e); }
                };
                sendRaw('42' + id + JSON.stringify([event, data]));
            });
        }

        function disconnect() {
            connected = false;
            socketSid = '';
            comfyStores = {};
            targetSid = '';
            Object.keys(pendingAcks).forEach(function (k) {
                try { pendingAcks[k].reject(new Error('SDPPP 连接已断开')); } catch (ignore) {}
                delete pendingAcks[k];
            });
            if (ws) {
                try { ws.close(); } catch (ignore) {}
                ws = null;
            }
        }

        function applyStoreFlush(payload) {
            if (!payload || payload.type !== 'comfy') return;
            var sid = String(payload.sid || '').trim();
            if (!sid) return;
            var entry = comfyStores[sid];
            if (!entry) {
                emitEvent('store_request', { sid: sid }, true, 10000).then(function (res) {
                    if (res && res.data) {
                        comfyStores[sid] = { data: res.data, version: Number(res.version) || 0 };
                        if (onStoresUpdated) onStoresUpdated();
                    }
                }).catch(function () {});
                return;
            }
            var ops = Array.isArray(payload.operations) ? payload.operations : [];
            ops.forEach(function (op) {
                if (!op || !Array.isArray(op.path)) return;
                if (op.op === 'remove' || op.op === 'delete') delDeep(entry.data, op.path);
                else setDeep(entry.data, op.path, op.value);
            });
            if (payload.toVersion != null) entry.version = Number(payload.toVersion) || entry.version;
            if (onStoresUpdated) onStoresUpdated();
        }

        function connect(url) {
            disconnect();
            baseUrl = normalizeBaseUrl(url);
            if (typeof root.WebSocket !== 'function') {
                return Promise.reject(new Error('当前环境不支持 WebSocket'));
            }
            var wsUrl = toWsBase(baseUrl).replace(/\/+$/, '') + '/sd-ppp/?EIO=4&transport=websocket&api_level=' + SDPPP_API_LEVEL;
            return new Promise(function (resolve, reject) {
                var settled = false;
                var fail = function (err) {
                    if (settled) return;
                    settled = true;
                    clearTimeout(connTimer);
                    disconnect();
                    reject(err);
                };
                var connTimer = setTimeout(function () {
                    fail(new Error('SDPPP 连接超时：请确认 ComfyUI 已启动且已安装启用 sd-ppp 扩展'));
                }, 10000);

                var sock;
                try { sock = new root.WebSocket(wsUrl); } catch (err) { return fail(err); }
                ws = sock;

                sock.onerror = function () {
                    fail(new Error('无法连接到 SDPPP 扩展（请确认 ComfyUI 已安装启用 sd-ppp，或切换为「原生 API 模式」直接使用）'));
                };
                sock.onclose = function () {
                    if (!settled) fail(new Error('SDPPP 握手被关闭（未安装 sd-ppp 扩展或版本不匹配）'));
                    else {
                        connected = false;
                        if (onStoresUpdated) onStoresUpdated();
                    }
                };
                sock.onmessage = function (ev) {
                    var msg = String(ev.data || '');
                    if (!msg) return;
                    // Engine.IO ping -> pong
                    if (msg === '2') { sendRaw('3'); return; }
                    // Engine.IO open -> send Socket.IO connect
                    if (msg.charAt(0) === '0') { sendRaw('40'); return; }
                    // Socket.IO connect ack
                    if (msg.indexOf('40') === 0) {
                        var connPayload = parseJsonSafe(msg.slice(2)) || {};
                        socketSid = String(connPayload.sid || '');
                        emitEvent('sdppp_init', {
                            type: 'photoshop',
                            data: {
                                uname: 'Aurora Studio',
                                comfyUserToken: '',
                                isLocal: true,
                                activeDocumentID: 0,
                                documents: {},
                                actions: [],
                                canvasStateID: 0,
                                selectionStateID: '',
                                historyStateID: 0
                            },
                            version: 0
                        }, false);
                        return;
                    }
                    // Socket.IO ack: 43<id>[payload]
                    if (msg.indexOf('43') === 0) {
                        var mAck = msg.match(/^43(\d+)(\[[\s\S]*\])$/);
                        if (mAck) {
                            var aid = Number(mAck[1]);
                            var args = parseJsonSafe(mAck[2]);
                            var waiter = pendingAcks[aid];
                            if (waiter) {
                                delete pendingAcks[aid];
                                waiter.resolve(Array.isArray(args) ? args[0] : args);
                            }
                        }
                        return;
                    }
                    // Socket.IO event: 42[event, data]
                    if (msg.indexOf('42') === 0) {
                        var jsonPart = msg.replace(/^42\d*/, '');
                        var parsed = parseJsonSafe(jsonPart);
                        if (!Array.isArray(parsed) || !parsed.length) return;
                        var evName = parsed[0];
                        var evData = parsed[1];
                        if (evName === 'sdppp_inited') {
                            connected = true;
                            if (!settled) {
                                settled = true;
                                clearTimeout(connTimer);
                                refreshInstances().then(function () { resolve({ connected: true, sid: socketSid }); })
                                    .catch(function () { resolve({ connected: true, sid: socketSid }); });
                            }
                            return;
                        }
                        if (evName === 'store_flush') {
                            applyStoreFlush(evData);
                        } else if (evName === 'store_remove' && evData && evData.sid) {
                            delete comfyStores[String(evData.sid)];
                            if (onStoresUpdated) onStoresUpdated();
                        }
                        emitLocal(evName, evData);
                    }
                };
            });
        }

        async function refreshInstances() {
            if (!connected) return {};
            var stores = await emitEvent('store_request', { type: 'comfy' }, true, 10000);
            comfyStores = (stores && typeof stores === 'object') ? stores : {};
            if (targetSid && !comfyStores[targetSid]) targetSid = '';
            return comfyStores;
        }

        function listInstances() {
            return Object.keys(comfyStores).sort().map(function (sid) {
                var data = (comfyStores[sid] && comfyStores[sid].data) || {};
                var wt = data.widgetTableStructure || {};
                return {
                    sid: sid,
                    workflowPath: String(wt.widgetTablePath || ''),
                    nodeCount: Array.isArray(wt.nodeIndexes) ? wt.nodeIndexes.length : 0
                };
            });
        }

        function resolveSid(preferredSid) {
            var s = String(preferredSid || targetSid || '').trim();
            if (s && comfyStores[s]) return s;
            var keys = Object.keys(comfyStores).sort();
            return keys.length ? keys[0] : '';
        }

        function emitWorkflowAction(sid, action, params) {
            var resolved = resolveSid(sid);
            if (!resolved) return Promise.reject(new Error('未检测到已打开的 ComfyUI 浏览器页面，请用浏览器打开 ComfyUI 后点击刷新'));
            return emitEvent('F_workflow', { action: action, sid: resolved, params: params || {} }, true, 25000).then(function (res) {
                if (res && res.error) throw new Error(typeof res.error === 'string' ? res.error : JSON.stringify(res.error));
                return res || {};
            });
        }

        /** 解析 SDPPP widgetTableStructure + widgetTableValue 成统一表单模型 */
        function extractWidgetForm(sid) {
            var resolved = resolveSid(sid);
            if (!resolved || !comfyStores[resolved]) return null;
            var pageData = comfyStores[resolved].data || {};
            var wt = pageData.widgetTableStructure;
            if (!wt || typeof wt !== 'object') return null;
            var valuesMap = (pageData.widgetTableValue && typeof pageData.widgetTableValue === 'object') ? pageData.widgetTableValue : {};
            var nodes = (wt.nodes && typeof wt.nodes === 'object') ? wt.nodes : {};
            var indexes = Array.isArray(wt.nodeIndexes) ? wt.nodeIndexes : Object.keys(nodes);

            var imageSlots = [];
            var paramFields = [];

            indexes.forEach(function (rawIdx) {
                var nid = Number(rawIdx);
                var node = nodes[nid] || nodes[String(rawIdx)];
                if (!node || !Array.isArray(node.widgets)) return;
                var title = String(node.title || '').replace(/^#/, '').trim() || ('节点 #' + rawIdx);
                var valRow = valuesMap[nid] || valuesMap[String(rawIdx)] || {};

                node.widgets.forEach(function (w, wIdx) {
                    if (!w || typeof w !== 'object') return;
                    var outType = String(w.outputType || 'string').trim();
                    var lowType = outType.toLowerCase();
                    if (lowType === 'error' || lowType === 'button') return;
                    var wName = String(w.name || '').trim() || ('param_' + wIdx);
                    var curVal = valRow[wIdx] !== undefined ? valRow[wIdx] : (valRow[String(wIdx)] !== undefined ? valRow[String(wIdx)] : w.value);
                    var isImg = lowType === 'image' || lowType === 'image_path' || outType.toUpperCase() === 'IMAGE_PATH' || /image|img/i.test(wName) && lowType !== 'boolean' && lowType !== 'number';
                    var isMask = lowType === 'mask' || lowType === 'mask_path' || outType.toUpperCase() === 'MASK_PATH';

                    if (isImg || isMask) {
                        imageSlots.push({
                            slotKey: 'sdppp::' + nid + '::' + wIdx,
                            nodeId: nid,
                            widgetIndex: wIdx,
                            inputName: wName,
                            label: title + ' · ' + wName,
                            defaultValue: curVal != null ? String(curVal) : '',
                            isMask: isMask
                        });
                        return;
                    }

                    var opts = [];
                    if (w.options && Array.isArray(w.options.values)) {
                        opts = w.options.values.map(function (v) { return { value: String(v), label: String(v) }; });
                    }
                    var kind = 'string';
                    if (opts.length || lowType === 'combo') kind = 'select';
                    else if (lowType === 'boolean' || lowType === 'toggle') kind = 'boolean';
                    else if (lowType === 'number' || lowType === 'int' || lowType === 'integer' || lowType === 'float' || lowType === 'slider') kind = 'number';
                    else if (lowType === 'customtext' || /text|prompt/i.test(wName) || String(curVal || '').length > 36) kind = 'textarea';

                    paramFields.push({
                        fieldKey: 'sdppp::' + nid + '::' + wIdx,
                        nodeId: nid,
                        widgetIndex: wIdx,
                        inputName: wName,
                        nodeTitle: title,
                        label: title + ' · ' + wName,
                        kind: kind,
                        value: curVal !== undefined ? curVal : '',
                        options: opts,
                        isSeed: /seed/i.test(wName),
                        isInt: lowType === 'int' || lowType === 'integer'
                    });
                });
            });

            return {
                sid: resolved,
                workflowPath: String(wt.widgetTablePath || ''),
                nodes: nodes,
                imageSlots: imageSlots,
                paramFields: paramFields
            };
        }

        async function listWorkflows(sid) {
            var resolved = resolveSid(sid);
            if (resolved) {
                var res = await emitWorkflowAction(resolved, 'list', { listMode: '' });
                var arr = Array.isArray(res.workflows) ? res.workflows : [];
                return arr.map(function (p) {
                    var str = String(p || '');
                    return { path: str, name: str.split('/').pop() || str };
                });
            }
            return listUserWorkflows(baseUrl);
        }

        async function openWorkflow(sid, workflowPath) {
            return emitWorkflowAction(sid, 'open', {
                workflow_path: workflowPath,
                from_sid: socketSid,
                reset: true
            });
        }

        async function runAndWait(options) {
            var opts = options || {};
            var sid = resolveSid(opts.sid);
            var signal = opts.signal || null;
            var onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : function () {};
            if (!sid) throw new Error('未检测到 ComfyUI 实例，请先打开 ComfyUI 页面并点击刷新');

            // 1. 通过标准 /upload/image 上传图像槽位，并构造 setWidgetValue 列表
            var widgetValues = Array.isArray(opts.widgetValues) ? opts.widgetValues.slice() : [];
            var uploads = Array.isArray(opts.imageUploads) ? opts.imageUploads : [];
            for (var i = 0; i < uploads.length; i++) {
                if (signal && signal.aborted) { var e1 = new Error('任务已取消'); e1.aborted = true; throw e1; }
                var up = uploads[i];
                if (!up || !up.dataUrl) continue;
                onProgress({ phase: 'upload', percent: null, detail: '正在上传图像到 ComfyUI (' + (i + 1) + '/' + uploads.length + ')…' });
                var uploaded = await uploadImage(baseUrl, up.dataUrl, up.fileName || ('aurora_sdppp_' + Date.now() + '_' + i + '.png'));
                widgetValues.push({ nodeID: Number(up.nodeId), widgetIndex: Number(up.widgetIndex), value: uploaded.widgetValue });
            }

            if (widgetValues.length) {
                onProgress({ phase: 'sync', percent: null, detail: '正在同步参数到 ComfyUI 画布…' });
                await emitWorkflowAction(sid, 'setWidgetValue', { values: widgetValues });
            }

            // 2. 运行前快照 history & queue IDs（与 HHPS Yz 一致）
            var beforeHist = Object.keys(await getAllHistory(baseUrl));
            var beforeHistSet = {};
            beforeHist.forEach(function (k) { beforeHistSet[k] = true; });
            var beforeQueue = await getQueue(baseUrl).catch(function () { return { runningIds: [], pendingIds: [] }; });
            var beforeQSet = {};
            beforeQueue.runningIds.concat(beforeQueue.pendingIds).forEach(function (k) { beforeQSet[k] = true; });

            var capturedPromptId = '';
            var wsState = { error: null, done: false };
            var closeWs = function () {};
            try {
                var cidRes = await emitWorkflowAction(sid, 'getWorkflowStreamClientId', {});
                var streamCid = cidRes && (cidRes.clientId || cidRes.client_id);
                if (streamCid) {
                    closeWs = openComfyWsMonitor(baseUrl, String(streamCid), {
                        onPromptId: function (pid) { if (!capturedPromptId && pid) capturedPromptId = pid; },
                        onProgress: onProgress,
                        onDone: function () { wsState.done = true; },
                        onError: function (err) { wsState.error = err; }
                    });
                }
            } catch (ignore) {}

            try {
                onProgress({ phase: 'submit', percent: 0, detail: '正在触发 ComfyUI 执行当前工作流…' });
                var runRes = await emitWorkflowAction(sid, 'run', { size: 1, from_sid: socketSid });
                if (!capturedPromptId && runRes && (runRes.prompt_id || runRes.promptId)) {
                    capturedPromptId = String(runRes.prompt_id || runRes.promptId);
                }

                // 若 run 响应和 WS 均未直接给出 promptId，则 diff /queue 和 /history（最多等 15 秒）
                var discoverDeadline = Date.now() + 15000;
                while (!capturedPromptId && Date.now() < discoverDeadline) {
                    if (signal && signal.aborted) { var ab = new Error('任务已取消'); ab.aborted = true; throw ab; }
                    var curQ = await getQueue(baseUrl).catch(function () { return { runningIds: [], pendingIds: [] }; });
                    var qAll = curQ.runningIds.concat(curQ.pendingIds);
                    for (var qi = 0; qi < qAll.length; qi++) {
                        if (!beforeQSet[qAll[qi]]) { capturedPromptId = qAll[qi]; break; }
                    }
                    if (!capturedPromptId) {
                        var curH = await getAllHistory(baseUrl);
                        var hKeys = Object.keys(curH);
                        for (var hi = 0; hi < hKeys.length; hi++) {
                            if (!beforeHistSet[hKeys[hi]]) { capturedPromptId = hKeys[hi]; break; }
                        }
                    }
                    if (!capturedPromptId) await sleepWithSignal(450, signal);
                }
                if (!capturedPromptId) throw new Error('已触发 ComfyUI 执行，但未捕获到新任务 promptId');

                var wtForm = extractWidgetForm(sid);
                return await waitHistoryAndDownload(baseUrl, capturedPromptId, wtForm && wtForm.nodes, {
                    signal: signal,
                    onProgress: onProgress,
                    wsState: wsState
                });
            } finally {
                closeWs();
            }
        }

        return {
            connect: connect,
            disconnect: disconnect,
            isConnected: function () { return connected; },
            getBaseUrl: function () { return baseUrl; },
            setOnStoresUpdated: function (fn) { onStoresUpdated = typeof fn === 'function' ? fn : null; },
            setTargetSid: function (s) { targetSid = String(s || ''); },
            refreshInstances: refreshInstances,
            listInstances: listInstances,
            resolveSid: resolveSid,
            extractWidgetForm: extractWidgetForm,
            listWorkflows: listWorkflows,
            openWorkflow: openWorkflow,
            runAndWait: runAndWait,
            interrupt: function (sid) { return emitWorkflowAction(sid, 'interrupt', {}); },
            clearQueue: function (sid) { return emitWorkflowAction(sid, 'clearQueue', {}); },
            on: onLocal,
            off: offLocal
        };
    }

    var sharedSdppp = createSdpppBridge();

    return {
        DEFAULT_URL: DEFAULT_URL,
        SDPPP_API_LEVEL: SDPPP_API_LEVEL,
        normalizeBaseUrl: normalizeBaseUrl,
        getSystemStats: getSystemStats,
        getQueue: getQueue,
        interrupt: interrupt,
        clearQueue: clearQueue,
        listUserWorkflows: listUserWorkflows,
        getObjectInfo: getObjectInfo,
        uploadImage: uploadImage,
        getHistory: getHistory,
        getAllHistory: getAllHistory,
        buildViewUrl: buildViewUrl,
        downloadOutputImage: downloadOutputImage,
        parseApiWorkflow: parseApiWorkflow,
        runApiWorkflow: runApiWorkflow,
        createSdpppBridge: createSdpppBridge,
        sdppp: sharedSdppp
    };
});
