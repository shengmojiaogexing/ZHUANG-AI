/* ============================================================
 * runninghub-service.js — RunningHub 云端 AI 应用 / 工作流引擎
 *
 * 兼容 RunningHub 国内区（www.runninghub.cn）与国际区（www.runninghub.ai）：
 *   · 应用解析：/api/webapp/apiCallDemo（兜底 /uc/openapi/*）
 *   · 二进制传图：/openapi/v2/media/upload/binary（兜底 /task/openapi/upload）
 *   · 提交运行：/task/openapi/ai-app/run（支持 24G 标准 / 48G Plus）
 *   · 实时进度：netWssUrl WebSocket + /api/openapi/getJsonApiFormat 节点名映射
 *   · 状态与结果：/task/openapi/status + /openapi/v2/query（兜底 /task/openapi/outputs）
 *   · 取消与余额：/task/openapi/cancel + /uc/openapi/accountStatus
 * ============================================================ */
(function (root, factory) {
    'use strict';
    var api = factory(root);
    if (typeof module === 'object' && module.exports) module.exports = api;
    if (root) root.AuroraRunningHub = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
    'use strict';

    var REGIONS = {
        domestic: {
            id: 'domestic',
            label: '国内区',
            baseUrl: 'https://www.runninghub.cn',
            websiteUrl: 'https://www.runninghub.cn'
        },
        international: {
            id: 'international',
            label: '国际区',
            baseUrl: 'https://www.runninghub.ai',
            websiteUrl: 'https://www.runninghub.ai'
        }
    };

    var ENDPOINTS = {
        PARSE_APP: '/api/webapp/apiCallDemo',
        PARSE_FALLBACKS: ['/uc/openapi/app', '/uc/openapi/community/app', '/uc/openapi/workflow'],
        AI_APP_RUN: '/task/openapi/ai-app/run',
        TASK_STATUS: '/task/openapi/status',
        QUERY_V2: '/openapi/v2/query',
        TASK_OUTPUTS_LEGACY: '/task/openapi/outputs',
        CANCEL_TASK: '/task/openapi/cancel',
        ACCOUNT_STATUS: '/uc/openapi/accountStatus',
        UPLOAD_BINARY: '/openapi/v2/media/upload/binary',
        TASK_UPLOAD: '/task/openapi/upload',
        GET_JSON_API_FORMAT: '/api/openapi/getJsonApiFormat'
    };

    var BUILTIN_APPS = [
        { webappId: '2024785405106724865', name: 'Klein 修脸厚涂' },
        { webappId: '2042574131031445506', name: 'Klein 热机脸' },
        { webappId: '2027211316242423809', name: '全能图片 PRO 2.0' },
        { webappId: '2025885738599981057', name: '4K 高清放大流' },
        { webappId: '2037068238084902913', name: 'Z Image 文生图' },
        { webappId: '2038219588789346306', name: 'Qwen 2511 单图编辑' },
        { webappId: '1950866462321876993', name: '常用应用 #1950866462' },
        { webappId: '1991550248581603329', name: '常用应用 #1991550248' },
        { webappId: '2046794946094571522', name: '常用应用 #2046794946' },
        { webappId: '2046794551444119554', name: '常用应用 #2046794551' },
        { webappId: '2030207491971227650', name: '常用应用 #2030207491' },
        { webappId: '2018953219711438850', name: '常用应用 #2018953219' },
        { webappId: '2017658177231265794', name: '常用应用 #2017658177' },
        { webappId: '2035266859745939458', name: '常用应用 #2035266859' }
    ];

    var ERROR_CODES = {
        301: '参数错误：必填参数缺失或类型不符',
        380: '工作流不存在：指定的工作流 ID 无效',
        412: 'API 路径拼写错误',
        415: '独占型 API 机器数不足，请稍后重试',
        416: '钱包余额不足，请前往 RunningHub 充值',
        421: '共享型 API 并发达上限，请稍后重试',
        423: '未找到指定任务',
        433: '工作流校验未通过：节点参数或连接逻辑错误',
        435: '未找到 48G 显存实例，请切换为 48G Plus 算力后重试',
        436: '独占会员已到期',
        500: 'RunningHub 服务端内部错误',
        801: '免费用户不支持 API Key，请升级账户等级',
        802: 'API Key 未授权或已失效，请检查密钥',
        803: 'nodeInfoList 不匹配：节点 ID 或字段名与工作流定义不一致',
        804: '任务正在运行中，请勿重复提交',
        805: '任务状态异常（可能已被中断或取消）',
        806: '未找到 API Key 对应的用户',
        807: '未找到对应任务记录',
        808: '文件上传失败，请稍后重试',
        809: '上传文件体积超出限制',
        810: '工作流未保存或未在平台试运行过一次',
        811: '企业版 API Key 无效',
        812: '企业版余额不足',
        813: '任务已排队受理',
        901: 'WebApp 不存在：应用 ID 无效或未发布',
        1001: '请求链接无效',
        1002: 'API Key 无效',
        1003: '请求频率超限，请稍慢重试',
        1004: '任务不存在或已过期',
        1005: '系统内部错误',
        1006: '任务执行超时',
        1007: '参数校验失败',
        1008: '文件大小超出限制',
        1010: '服务暂不可用，请稍后重试',
        1011: '系统繁忙，请稍后重试',
        1013: '文件处理失败，请重新上传',
        1014: '访问被拒绝：标准模型 API 需企业级 Key',
        1015: '生成失败，请重试',
        1101: '工作流节点信息异常',
        1501: '内容审核未通过，请修改提示词或图片',
        1504: '模型响应超时',
        1505: '禁止生成真人内容，请调整提示词或参考图'
    };

    var ERROR_PATTERNS = [
        ['PARAMS_INVALID', ERROR_CODES[301]],
        ['WORKFLOW_NOT_EXISTS', ERROR_CODES[380]],
        ['TASK_INSTANCE_MAXED', ERROR_CODES[415]],
        ['TASK_CREATE_FAILED_BY_NOT_ENOUGH_WALLET', ERROR_CODES[416]],
        ['TASK_QUEUE_MAXED', ERROR_CODES[421]],
        ['VALIDATE_PROMPT_FAILED', ERROR_CODES[433]],
        ['TASK_USER_EXCLAPI_INSTANCE_NOT_FOUND', ERROR_CODES[435]],
        ['APIKEY_UNSUPPORTED_FREE_USER', ERROR_CODES[801]],
        ['APIKEY_UNAUTHORIZED', ERROR_CODES[802]],
        ['APIKEY_INVALID_NODE_INFO', ERROR_CODES[803]],
        ['APIKEY_UPLOAD_FAILED', ERROR_CODES[808]],
        ['APIKEY_FILE_SIZE_EXCEEDED', ERROR_CODES[809]],
        ['WORKFLOW_NOT_SAVED_OR_NOT_RUNNING', ERROR_CODES[810]],
        ['WEBAPP_NOT_EXISTS', ERROR_CODES[901]],
        ['INVALID API KEY', ERROR_CODES[1002]],
        ['RATE LIMIT EXCEEDED', ERROR_CODES[1003]],
        ['CONTENT VERIFICATION FAILED', ERROR_CODES[1501]]
    ];

    var HTTP_ERRORS = {
        401: 'API Key 无效或鉴权失败，请检查密钥',
        403: '无权限访问该应用或余额不足',
        404: '接口地址不存在',
        429: '请求过于频繁，请稍后重试',
        500: 'RunningHub 服务端内部错误',
        502: '网关错误，请稍后重试',
        503: '服务暂不可用，请稍后重试',
        504: '网关超时，请稍后重试'
    };

    function formatError(info) {
        var o = info || {};
        var codeNum = Number(o.code);
        if (isFinite(codeNum) && ERROR_CODES[codeNum]) {
            var extra = String(o.message || o.errorMessage || '').trim();
            return extra && extra.indexOf(ERROR_CODES[codeNum]) === -1
                ? ERROR_CODES[codeNum] + '（' + extra.slice(0, 120) + '）'
                : ERROR_CODES[codeNum];
        }
        var rawMsg = String(o.message || o.errorMessage || o.errorCode || '').trim();
        var upper = rawMsg.toUpperCase();
        for (var i = 0; i < ERROR_PATTERNS.length; i++) {
            if (upper.indexOf(ERROR_PATTERNS[i][0]) !== -1) return ERROR_PATTERNS[i][1];
        }
        var st = Number(o.status);
        if (isFinite(st) && HTTP_ERRORS[st]) return HTTP_ERRORS[st];
        return rawMsg || 'RunningHub 请求失败';
    }

    function getRegionInfo(region) {
        return region === 'international' ? REGIONS.international : REGIONS.domestic;
    }

    function normalizeBaseUrl(baseUrl, region) {
        var raw = String(baseUrl || '').trim().replace(/\/+$/, '');
        if (raw && /^https?:\/\//i.test(raw)) return raw;
        return getRegionInfo(region).baseUrl;
    }

    function joinUrl(base, pathStr) {
        var b = String(base || '').replace(/\/+$/, '');
        var p = String(pathStr || '');
        return b + (p.charAt(0) === '/' ? p : '/' + p);
    }

    /** 从 RunningHub URL 或纯数字字符串中提取 WebApp ID */
    function extractWebappId(input) {
        var text = String(input == null ? '' : input).trim();
        if (!text) return '';
        if (/^\d{5,}$/.test(text)) return text;
        var decoded = text;
        try { decoded = decodeURIComponent(text); } catch (ignore) {}
        try {
            var u = new URL(decoded);
            var keys = ['webappId', 'webappid', 'webAppId', 'appId', 'appid', 'workflowId', 'id', 'code'];
            for (var i = 0; i < keys.length; i++) {
                var val = u.searchParams.get(keys[i]);
                if (val && val.trim()) return val.trim();
            }
            var segs = u.pathname.split('/').filter(Boolean);
            for (var j = 0; j < segs.length; j++) {
                var low = segs[j].toLowerCase();
                if ((low === 'app' || low === 'ai-detail' || low === 'workflow' || low === 'community' || low === 'detail') && segs[j + 1]) {
                    return segs[j + 1].trim();
                }
            }
            if (segs.length && /^\d{5,}$/.test(segs[segs.length - 1])) return segs[segs.length - 1];
        } catch (ignore) {}
        var m = decoded.match(/\d{8,}/);
        return m ? m[0] : text;
    }

    /* ---------------- 跨端（Desktop IPC / UXP fetch）网络适配层 ---------------- */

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
        if (typeof Buffer !== 'undefined') {
            return Buffer.from(bytes).toString('base64');
        }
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
        var timeoutMs = Number(opts.timeoutMs) || 60000;
        var responseType = opts.responseType || 'text';

        if (opts.signal && opts.signal.aborted) {
            var abErr = new Error('任务已取消');
            abErr.name = 'AbortError';
            abErr.aborted = true;
            throw abErr;
        }

        if (hasDesktopNet()) {
            var res = await root.ZhuangDesktop.netRequest({
                url: url,
                method: method,
                headers: headers,
                body: opts.body,
                responseType: responseType,
                timeoutMs: timeoutMs
            });
            return res;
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
            var txt = await r.text();
            return {
                ok: r.ok,
                status: r.status,
                statusText: r.statusText || '',
                contentType: ct,
                bodyText: txt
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
                fieldName: p.fieldName || 'file',
                fileName: p.fileName || 'upload.png',
                mimeType: p.mimeType || 'image/png',
                dataUrl: p.dataUrl,
                extraFields: p.extraFields || {},
                headers: p.headers || {},
                timeoutMs: p.timeoutMs || 120000
            });
        }

        // UXP / Node 环境手拼 RFC 7578 multipart Uint8Array
        var parsed = dataUrlToBytes(p.dataUrl);
        var fieldName = String(p.fieldName || 'file').replace(/["\r\n]/g, '');
        var fileName = String(p.fileName || 'upload.png').replace(/["\r\n]/g, '');
        var mime = String(p.mimeType || parsed.mime || 'image/png').replace(/[\r\n]/g, '');
        var boundary = '----AuroraRHBoundary' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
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
        var txt = await r.text();
        return {
            ok: r.ok,
            status: r.status,
            statusText: r.statusText || '',
            contentType: r.headers && r.headers.get ? (r.headers.get('content-type') || '') : '',
            bodyText: txt
        };
    }

    function parseJsonSafe(text) {
        try { return JSON.parse(String(text || '')); } catch (ignore) { return null; }
    }

    function unwrapEnvelope(json) {
        if (!json || typeof json !== 'object') return { code: -1, message: '响应不是 JSON 对象', data: null };
        return {
            code: typeof json.code === 'number' ? json.code : -1,
            message: String(json.msg != null ? json.msg : (json.message != null ? json.message : '')),
            data: json.data
        };
    }

    function authHeaders(apiKey) {
        return {
            Authorization: 'Bearer ' + String(apiKey || '').trim(),
            'Content-Type': 'application/json'
        };
    }

    function sleepWithSignal(ms, signal) {
        return new Promise(function (resolve, reject) {
            if (signal && signal.aborted) {
                var e = new Error('任务已取消');
                e.name = 'AbortError';
                return reject(e);
            }
            var t = setTimeout(function () {
                if (signal && onAb) signal.removeEventListener('abort', onAb);
                resolve();
            }, ms);
            var onAb = function () {
                clearTimeout(t);
                var e = new Error('任务已取消');
                e.name = 'AbortError';
                reject(e);
            };
            if (signal) signal.addEventListener('abort', onAb, { once: true });
        });
    }

    /* ---------------- 应用结构与字段解析 ---------------- */

    function collectInputCandidates(obj, depth, out) {
        if (!obj || depth > 8) return;
        if (Array.isArray(obj)) {
            for (var i = 0; i < obj.length; i++) collectInputCandidates(obj[i], depth + 1, out);
            return;
        }
        if (typeof obj !== 'object') return;
        if (Array.isArray(obj.nodeInfoList) && obj.nodeInfoList.length > 0) {
            out.push({
                name: obj.webappName || obj.appName || obj.name || obj.title || '',
                description: obj.description || '',
                inputs: obj.nodeInfoList
            });
        }
        if (Array.isArray(obj.inputs) && obj.inputs.length > 0) {
            out.push({
                name: obj.webappName || obj.appName || obj.name || obj.title || '',
                description: obj.description || '',
                inputs: obj.inputs
            });
        }
        Object.keys(obj).forEach(function (k) {
            if (k !== 'nodeInfoList' && k !== 'inputs') collectInputCandidates(obj[k], depth + 1, out);
        });
    }

    function findAppName(obj, depth, best) {
        if (!obj || depth > 6 || typeof obj !== 'object') return;
        if (Array.isArray(obj)) {
            obj.forEach(function (item) { findAppName(item, depth + 1, best); });
            return;
        }
        var weights = { webappname: 60, appname: 55, workflowname: 50, displayname: 45, title: 35, name: 30 };
        Object.keys(obj).forEach(function (k) {
            var v = obj[k];
            var keyLow = k.toLowerCase().replace(/[^a-z0-9]/g, '');
            if (typeof v === 'string' && weights[keyLow]) {
                var s = v.trim();
                var low = s.toLowerCase();
                if (s && low !== 'unknown' && low !== 'unknown app' && low !== 'unnamed app' && low !== '未命名应用') {
                    var score = weights[keyLow] - depth * 4;
                    if (score > best.score) {
                        best.score = score;
                        best.value = s;
                    }
                }
            } else if (v && typeof v === 'object' && k !== 'nodeInfoList' && k !== 'inputs') {
                findAppName(v, depth + 1, best);
            }
        });
    }

    function findCoverUrl(obj, depth) {
        if (!obj || depth > 6 || typeof obj !== 'object') return '';
        if (Array.isArray(obj)) {
            for (var i = 0; i < obj.length; i++) {
                var u = findCoverUrl(obj[i], depth + 1);
                if (u) return u;
            }
            return '';
        }
        var keys = ['coverUrl', 'cover', 'thumbnail', 'thumbnailUrl', 'previewUrl', 'imageUrl', 'iconUrl'];
        for (var j = 0; j < keys.length; j++) {
            var val = obj[keys[j]];
            if (typeof val === 'string' && /^https?:\/\//i.test(val.trim())) return val.trim();
        }
        var objKeys = Object.keys(obj);
        for (var k = 0; k < objKeys.length; k++) {
            if (objKeys[k] === 'nodeInfoList' || objKeys[k] === 'inputs') continue;
            var found = findCoverUrl(obj[objKeys[k]], depth + 1);
            if (found) return found;
        }
        return '';
    }

    var SCHEMA_TYPE_WORDS = {
        string: true, text: true, number: true, int: true, integer: true, long: true,
        float: true, double: true, boolean: true, bool: true, object: true, array: true,
        list: true, enum: true, select: true, image: true, audio: true, video: true,
        default: true, multiline: true, min: true, max: true, step: true
    };

    function isSchemaTuple(arr) {
        // ComfyUI / RunningHub 常把非下拉字段的 schema 放进 fieldData，例如:
        // ["STRING", {"multiline": true, "default": "..."}] 或 ["FLOAT", {"default": 1.5, "min": 0, "max": 2}]
        if (!Array.isArray(arr) || !arr.length) return false;
        if (typeof arr[0] === 'string' && SCHEMA_TYPE_WORDS[arr[0].trim().toLowerCase()] && arr.length <= 3) {
            return true;
        }
        return false;
    }

    function extractFieldMeta(field) {
        var meta = { min: null, max: null, step: null, multiline: false };
        var inspect = function (obj, depth) {
            if (!obj || depth > 4) return;
            if (typeof obj === 'string') {
                var t = obj.trim();
                if (/^[\[{]/.test(t)) {
                    try { inspect(JSON.parse(t), depth + 1); } catch (ignore) {}
                }
                return;
            }
            if (Array.isArray(obj)) {
                obj.forEach(function (item) {
                    if (item && typeof item === 'object') inspect(item, depth + 1);
                });
                return;
            }
            if (typeof obj !== 'object') return;
            if (obj.multiline === true) meta.multiline = true;
            ['min', 'minValue', 'minimum'].forEach(function (k) {
                if (meta.min === null && obj[k] != null && isFinite(Number(obj[k]))) meta.min = Number(obj[k]);
            });
            ['max', 'maxValue', 'maximum'].forEach(function (k) {
                if (meta.max === null && obj[k] != null && isFinite(Number(obj[k]))) meta.max = Number(obj[k]);
            });
            ['step', 'stepSize', 'increment'].forEach(function (k) {
                if (meta.step === null && obj[k] != null && isFinite(Number(obj[k])) && Number(obj[k]) > 0) meta.step = Number(obj[k]);
            });
        };
        inspect(field.fieldData, 0);
        inspect(field.config, 0);
        inspect(field.extra, 0);
        inspect(field.schema, 0);
        return meta;
    }

    function cleanFloatString(val, isInt) {
        if (val === null || val === undefined || val === '') return '';
        var num = Number(val);
        if (!isFinite(num)) return String(val);
        if (isInt) return String(Math.round(num));
        // 清理 1.5000000000000002 这类浮点尾数噪点
        return String(Number(num.toPrecision(10)));
    }

    function parseSelectOptions(field, allowPlainList) {
        var raw = field.fieldData;
        if (raw == null || raw === '') {
            var altKeys = ['options', 'enums', 'choices', 'selectOptions', 'optionList', 'fieldOptions'];
            for (var i = 0; i < altKeys.length; i++) {
                if (field[altKeys[i]] != null && field[altKeys[i]] !== '') {
                    raw = field[altKeys[i]];
                    break;
                }
            }
        }
        if (raw == null || raw === '') return [];
        var parsed = raw;
        if (typeof raw === 'string') {
            var trimmed = raw.trim();
            if (/^[\[{]/.test(trimmed)) {
                try { parsed = JSON.parse(trimmed); } catch (ignore) { parsed = null; }
            } else if (allowPlainList && (trimmed.indexOf('|') !== -1 || trimmed.indexOf(',') !== -1) && trimmed.length <= 1000) {
                parsed = trimmed.split(/[|,]+/).map(function (s) { return s.trim(); }).filter(Boolean);
            } else {
                parsed = null;
            }
        }
        if (!parsed) return [];
        if (!Array.isArray(parsed) && typeof parsed === 'object') {
            var nested = parsed.options || parsed.items || parsed.list || parsed.choices || parsed.enumValues;
            if (!Array.isArray(nested)) return [];
            parsed = nested;
        }
        if (!Array.isArray(parsed) || !parsed.length) return [];
        // 忽略 ComfyUI 非下拉节点的类型描述元组：["STRING", {...}] / ["FLOAT", {...}] / ["INT", {...}]
        if (isSchemaTuple(parsed)) return [];

        // ComfyUI LIST 格式常为 [["opt1", "opt2"], {...}]
        if (Array.isArray(parsed[0])) {
            parsed = parsed[0];
        }
        if (!Array.isArray(parsed) || !parsed.length) return [];

        var opts = [];
        var seen = {};
        parsed.forEach(function (item) {
            if (typeof item === 'string' || typeof item === 'number') {
                var s = String(item).trim();
                var low = s.toLowerCase();
                if (s && !SCHEMA_TYPE_WORDS[low] && !seen[s]) {
                    seen[s] = true;
                    opts.push({ value: s, label: s });
                }
            } else if (item && typeof item === 'object' && !Array.isArray(item)) {
                // 过滤仅包含 min/max/step/default/multiline 的数值或文本配置对象（非选项项）
                var val = item.index != null ? String(item.index)
                    : (item.fastIndex != null ? String(item.fastIndex)
                        : (item.optionValue != null ? String(item.optionValue)
                            : (item.enumValue != null ? String(item.enumValue)
                                : (item.value != null ? String(item.value)
                                    : (item.name != null ? String(item.name) : '')))));
                var lbl = String(item.description || item.descriptionCn || item.name || item.label || item.title || val || '').trim();
                if (val !== '' && !SCHEMA_TYPE_WORDS[val.toLowerCase()] && !seen[val]) {
                    seen[val] = true;
                    opts.push({ value: val, label: lbl || val });
                }
            }
        });
        return opts;
    }

    function normalizeAppInputs(rawInputs) {
        if (!Array.isArray(rawInputs)) return [];
        return rawInputs.filter(function (f) {
            return f && typeof f === 'object' && f.nodeId != null && f.fieldName;
        }).map(function (f, idx) {
            var nodeId = String(f.nodeId).trim();
            var fieldName = String(f.fieldName).trim();
            var nodeName = String(f.nodeName || '').trim();
            var desc = String(f.description || f.descriptionCn || f.descriptionEn || '').trim();
            var rawType = String(f.fieldType || f.type || f.inputType || 'STRING').trim().toUpperCase();
            var label = desc || (nodeName ? (nodeName + ' · ' + fieldName) : ('节点 ' + nodeId + ' · ' + fieldName));
            var meta = extractFieldMeta(f);

            var isExplicitSelect = rawType === 'LIST' || rawType === 'SELECT' || rawType === 'ENUM' || rawType === 'DROPDOWN';
            var isNumericType = rawType === 'INT' || rawType === 'INTEGER' || rawType === 'LONG'
                || rawType === 'FLOAT' || rawType === 'NUMBER' || rawType === 'DOUBLE';
            var isBoolType = rawType === 'BOOLEAN' || rawType === 'BOOL' || rawType === 'TOGGLE' || rawType === 'SWITCH';
            var isIntType = rawType === 'INT' || rawType === 'INTEGER' || rawType === 'LONG';

            // 对齐惠绘PS 判定规则：仅显式 LIST/SELECT/ENUM/DROPDOWN，或 STRING 明确携带 ComfyUI 双层下拉数组 [["A","B"],...] / options 数组时才渲染下拉框；
            // 绝不把 FLOAT / INT / BOOLEAN / 普通 STRING 误识别为下拉选择框
            var options = [];
            if (isExplicitSelect) {
                options = parseSelectOptions(f, true);
            } else if (!isNumericType && !isBoolType && rawType !== 'IMAGE') {
                var explicitArr = null;
                ['options', 'enums', 'choices', 'selectOptions', 'optionList', 'fieldOptions'].forEach(function (k) {
                    if (!explicitArr && Array.isArray(f[k]) && f[k].length >= 2) explicitArr = f[k];
                });
                if (explicitArr) {
                    options = parseSelectOptions({ fieldData: explicitArr }, false);
                } else if (f.fieldData != null && f.fieldData !== '') {
                    var parsedFd = typeof f.fieldData === 'string' ? parseJsonSafe(f.fieldData.trim()) : f.fieldData;
                    if (Array.isArray(parsedFd) && parsedFd.length > 0 && Array.isArray(parsedFd[0]) && parsedFd[0].length >= 2) {
                        options = parseSelectOptions({ fieldData: parsedFd }, false);
                    }
                }
            }

            var kind = 'string';
            var isMask = false;
            var fieldVal = f.fieldValue != null ? f.fieldValue : '';

            if (rawType === 'IMAGE') {
                kind = 'image';
                var hint = [desc, f.descriptionEn, nodeName, fieldName].filter(Boolean).join(' ').toLowerCase();
                isMask = /遮罩|画遮|蒙版|mask|inpaint/.test(hint);
            } else if (isBoolType) {
                kind = 'boolean';
            } else if (isNumericType) {
                kind = 'number';
                fieldVal = cleanFloatString(fieldVal, isIntType);
            } else if (isExplicitSelect && options.length > 0) {
                kind = 'select';
            } else if (!isExplicitSelect && options.length >= 2) {
                kind = 'select';
            } else {
                var defStr = String(fieldVal || '');
                if (/^-?\d+\.\d{8,}$/.test(defStr.trim())) {
                    fieldVal = cleanFloatString(defStr.trim(), false);
                    defStr = String(fieldVal);
                }
                var nameLow = (fieldName + ' ' + desc + ' ' + nodeName).toLowerCase();
                if (meta.multiline || defStr.length > 24 || defStr.indexOf('\n') !== -1 || /prompt|text|提示词|描述|说明|步骤|文本|正向|负向/.test(nameLow)) {
                    kind = 'textarea';
                }
            }

            return {
                key: nodeId + '::' + fieldName + '::' + idx,
                nodeId: nodeId,
                nodeName: nodeName,
                fieldName: fieldName,
                fieldType: rawType,
                fieldValue: fieldVal,
                description: desc,
                label: label,
                kind: kind,
                isMask: isMask,
                options: options,
                isInt: isIntType,
                min: meta.min,
                max: meta.max,
                step: meta.step,
                rawFieldData: f.fieldData
            };
        });
    }

    function extractParsedApp(json, appId) {
        if (!json || typeof json !== 'object') return null;
        var env = unwrapEnvelope(json);
        var list = [];
        if (env.code === 0 && env.data) collectInputCandidates(env.data, 0, list);
        collectInputCandidates(json, 0, list);
        if (!list.length) return null;
        list.sort(function (a, b) { return b.inputs.length - a.inputs.length; });
        var best = list[0];
        var nameBox = { score: -999, value: best.name || '' };
        findAppName(env.data || json, 0, nameBox);
        return {
            appId: appId,
            name: nameBox.value || ('RunningHub 应用 #' + appId.slice(-6)),
            description: best.description || '',
            coverUrl: findCoverUrl(env.data || json, 0),
            inputs: normalizeAppInputs(best.inputs),
            rawInputs: best.inputs
        };
    }

    /* ---------------- 核心 API 方法 ---------------- */

    async function parseApp(options) {
        var opts = options || {};
        var baseUrl = normalizeBaseUrl(opts.baseUrl, opts.region);
        var apiKey = String(opts.apiKey || '').trim();
        var appId = extractWebappId(opts.webappId);
        if (!apiKey) throw new Error('请先配置 RunningHub API Key');
        if (!appId) throw new Error('请输入有效的 RunningHub 应用 ID 或链接');

        var headers = authHeaders(apiKey);
        var demoUrl = joinUrl(baseUrl, ENDPOINTS.PARSE_APP);

        // 1. 首选 GET /api/webapp/apiCallDemo
        var queryCombos = [
            '?apiKey=' + encodeURIComponent(apiKey) + '&webappId=' + encodeURIComponent(appId),
            '?apiKey=' + encodeURIComponent(apiKey) + '&webAppId=' + encodeURIComponent(appId),
            '?apiKey=' + encodeURIComponent(apiKey) + '&appId=' + encodeURIComponent(appId)
        ];
        for (var i = 0; i < queryCombos.length; i++) {
            var r = await httpRequest(demoUrl + queryCombos[i], { method: 'GET', headers: headers, timeoutMs: 25000, signal: opts.signal });
            var j = parseJsonSafe(r.bodyText);
            var parsed = extractParsedApp(j, appId);
            if (parsed && parsed.inputs.length > 0) return parsed;
        }

        // 2. 尝试 POST /api/webapp/apiCallDemo
        var postBodies = [
            { apiKey: apiKey, webappId: appId },
            { apiKey: apiKey, webAppId: appId },
            { apiKey: apiKey, appId: appId }
        ];
        for (var p = 0; p < postBodies.length; p++) {
            var pr = await httpRequest(demoUrl, { method: 'POST', headers: headers, body: postBodies[p], timeoutMs: 25000, signal: opts.signal });
            var pj = parseJsonSafe(pr.bodyText);
            var pp = extractParsedApp(pj, appId);
            if (pp && pp.inputs.length > 0) return pp;
            if (pr.status === 401 || pr.status === 403) {
                throw new Error(formatError({ status: pr.status }));
            }
        }

        // 3. 兜底 /uc/openapi/* 路径
        for (var f = 0; f < ENDPOINTS.PARSE_FALLBACKS.length; f++) {
            var fbBase = joinUrl(baseUrl, ENDPOINTS.PARSE_FALLBACKS[f]);
            var fbUrls = [
                fbBase + '/' + encodeURIComponent(appId),
                fbBase + '?webappId=' + encodeURIComponent(appId)
            ];
            for (var k = 0; k < fbUrls.length; k++) {
                var fr = await httpRequest(fbUrls[k], { method: 'GET', headers: headers, timeoutMs: 20000, signal: opts.signal });
                var fj = parseJsonSafe(fr.bodyText);
                var fp = extractParsedApp(fj, appId);
                if (fp && fp.inputs.length > 0) return fp;
            }
        }

        throw new Error('未能解析该 RunningHub 应用的输入节点，请确认应用 ID 与当前区域（国内/国外）及 API Key 是否匹配');
    }

    async function fetchAccountStatus(options) {
        var opts = options || {};
        var baseUrl = normalizeBaseUrl(opts.baseUrl, opts.region);
        var apiKey = String(opts.apiKey || '').trim();
        if (!apiKey) throw new Error('未配置 RunningHub API Key');

        var url = joinUrl(baseUrl, ENDPOINTS.ACCOUNT_STATUS);
        var res = await httpRequest(url, {
            method: 'POST',
            headers: authHeaders(apiKey),
            body: { apikey: apiKey, apiKey: apiKey },
            timeoutMs: 15000,
            signal: opts.signal
        });
        var json = parseJsonSafe(res.bodyText);
        var env = unwrapEnvelope(json);
        if (!res.ok || env.code !== 0) {
            throw new Error(formatError({ status: res.status, code: env.code, message: env.message }));
        }
        var d = (env.data && typeof env.data === 'object') ? env.data : {};
        var s = (d.accountStatus && typeof d.accountStatus === 'object') ? d.accountStatus : d;
        var pick = function (keys) {
            for (var i = 0; i < keys.length; i++) {
                if (s[keys[i]] != null && String(s[keys[i]]).trim() !== '') return String(s[keys[i]]).trim();
            }
            return '';
        };
        return {
            remainCoins: pick(['remainCoins', 'rhCoins', 'coins']),
            remainMoney: pick(['remainMoney', 'balance', 'money']),
            currentTaskCounts: pick(['currentTaskCounts', 'runningCount'])
        };
    }

    function extractUploadedFileName(data) {
        if (!data) return '';
        if (typeof data === 'string') return data.trim();
        if (typeof data !== 'object') return '';
        var keys = ['fileName', 'file_name', 'path', 'filePath', 'file_path'];
        for (var i = 0; i < keys.length; i++) {
            if (typeof data[keys[i]] === 'string' && data[keys[i]].trim()) return data[keys[i]].trim();
        }
        return '';
    }

    async function uploadImage(options) {
        var opts = options || {};
        var baseUrl = normalizeBaseUrl(opts.baseUrl, opts.region);
        var apiKey = String(opts.apiKey || '').trim();
        if (!apiKey) throw new Error('未配置 RunningHub API Key');
        if (!opts.dataUrl) throw new Error('待上传图片为空');

        var fileName = String(opts.fileName || ('aurora_' + Date.now() + '.png'));
        var mimeType = String(opts.mimeType || 'image/png');
        var v2Url = joinUrl(baseUrl, ENDPOINTS.UPLOAD_BINARY);
        var lastErr = null;

        // 1. 优先 v2 二进制上传
        try {
            var res = await httpUploadMultipart(v2Url, {
                fieldName: 'file',
                fileName: fileName,
                mimeType: mimeType,
                dataUrl: opts.dataUrl,
                headers: { Authorization: 'Bearer ' + apiKey },
                timeoutMs: 120000
            });
            var json = parseJsonSafe(res.bodyText);
            var env = unwrapEnvelope(json);
            if (res.ok && env.code === 0) {
                var uploaded = extractUploadedFileName(env.data);
                if (uploaded) {
                    return {
                        fileName: uploaded,
                        downloadUrl: (env.data && env.data.downloadUrl) || ''
                    };
                }
            }
            lastErr = new Error(formatError({ status: res.status, code: env.code, message: env.message || res.statusText }));
        } catch (err) {
            lastErr = err;
        }

        // 2. 兜底 legacy /task/openapi/upload
        var legacyUrl = joinUrl(baseUrl, ENDPOINTS.TASK_UPLOAD);
        var lres = await httpUploadMultipart(legacyUrl, {
            fieldName: 'file',
            fileName: fileName,
            mimeType: mimeType,
            dataUrl: opts.dataUrl,
            extraFields: { apiKey: apiKey, fileType: 'image' },
            headers: { Authorization: 'Bearer ' + apiKey },
            timeoutMs: 120000
        });
        var ljson = parseJsonSafe(lres.bodyText);
        var lenv = unwrapEnvelope(ljson);
        if (lres.ok && lenv.code === 0) {
            var lName = extractUploadedFileName(lenv.data);
            if (lName) return { fileName: lName, downloadUrl: '' };
        }
        throw lastErr || new Error(formatError({ status: lres.status, code: lenv.code, message: lenv.message || lres.statusText }));
    }

    async function cancelTask(options) {
        var opts = options || {};
        if (!opts.taskId) return false;
        var baseUrl = normalizeBaseUrl(opts.baseUrl, opts.region);
        var apiKey = String(opts.apiKey || '').trim();
        if (!apiKey) return false;
        try {
            await httpRequest(joinUrl(baseUrl, ENDPOINTS.CANCEL_TASK), {
                method: 'POST',
                headers: authHeaders(apiKey),
                body: { apiKey: apiKey, taskId: String(opts.taskId) },
                timeoutMs: 12000
            });
            return true;
        } catch (ignore) {
            return false;
        }
    }

    async function fetchNodeTitleMap(baseUrl, apiKey, webappId) {
        try {
            var res = await httpRequest(joinUrl(baseUrl, ENDPOINTS.GET_JSON_API_FORMAT), {
                method: 'POST',
                headers: authHeaders(apiKey),
                body: { apiKey: apiKey, workflowId: String(webappId) },
                timeoutMs: 12000
            });
            var env = unwrapEnvelope(parseJsonSafe(res.bodyText));
            if (env.code !== 0 || !env.data || !env.data.prompt) return {};
            var promptObj = typeof env.data.prompt === 'string' ? parseJsonSafe(env.data.prompt) : env.data.prompt;
            if (!promptObj || typeof promptObj !== 'object') return {};
            var map = {};
            Object.keys(promptObj).forEach(function (nid) {
                var node = promptObj[nid];
                if (node && typeof node === 'object' && node.class_type) {
                    map[String(nid)] = String(node.class_type);
                }
            });
            return map;
        } catch (ignore) {
            return {};
        }
    }

    function attachWsProgress(wsUrl, nodeMap, onProgress, signal) {
        if (!wsUrl || typeof root.WebSocket !== 'function') return function () {};
        var ws = null;
        try { ws = new root.WebSocket(wsUrl); } catch (ignore) { return function () {}; }
        ws.onmessage = function (ev) {
            try {
                var msg = JSON.parse(String(ev.data || '{}'));
                var type = String(msg && msg.type || '').toLowerCase();
                var d = (msg && msg.data) || {};
                if (type === 'progress') {
                    var max = Number(d.max) || 0;
                    var val = Number(d.value) || 0;
                    var pct = max > 0 ? Math.min(100, Math.round((val / max) * 100)) : null;
                    var nid = String(d.node || '');
                    var label = (nid && nodeMap[nid]) ? nodeMap[nid] : (nid ? '节点 #' + nid : '生成中');
                    onProgress({ phase: 'running', percent: pct, detail: label + (pct != null ? (' · ' + pct + '%') : '') });
                } else if (type === 'executing') {
                    var enid = String(d.node || '').trim();
                    if (enid) {
                        var elabel = nodeMap[enid] || ('节点 #' + enid);
                        onProgress({ phase: 'running', percent: null, detail: '正在执行：' + elabel });
                    }
                } else if (type === 'execution_success') {
                    onProgress({ phase: 'fetch', percent: 100, detail: '节点执行完成，正在拉取结果…' });
                }
            } catch (ignore) {}
        };
        ws.onerror = function () {};
        var cleanup = function () {
            try { if (ws && ws.readyState <= 1) ws.close(); } catch (ignore) {}
        };
        if (signal) signal.addEventListener('abort', cleanup, { once: true });
        return cleanup;
    }

    function extractV2Urls(json) {
        if (!json || typeof json !== 'object') return [];
        var arr = Array.isArray(json.results) ? json.results : [];
        return arr.map(function (item) {
            return (item && typeof item === 'object' && typeof item.url === 'string') ? item.url.trim() : '';
        }).filter(Boolean);
    }

    function extractLegacyUrls(json) {
        var env = unwrapEnvelope(json);
        if (env.code !== 0 || !Array.isArray(env.data)) return [];
        return env.data.map(function (item) {
            return (item && typeof item === 'object' && typeof item.fileUrl === 'string') ? item.fileUrl.trim() : '';
        }).filter(Boolean);
    }

    async function downloadUrlToDataUrl(url, signal) {
        var res = await httpRequest(url, { method: 'GET', responseType: 'base64', timeoutMs: 90000, signal: signal });
        if (!res.ok || !res.bodyBase64) throw new Error('下载输出图片失败（HTTP ' + res.status + '）');
        var mime = String(res.contentType || '').split(';')[0].trim().toLowerCase();
        if (!/^image\//i.test(mime)) {
            if (/\.jpe?g(?:$|\?)/i.test(url)) mime = 'image/jpeg';
            else if (/\.webp(?:$|\?)/i.test(url)) mime = 'image/webp';
            else mime = 'image/png';
        }
        return 'data:' + mime + ';base64,' + res.bodyBase64;
    }

    /** 完整执行一个 RunningHub AI 应用：上传图 -> 提交 -> 实时进度+轮询 -> 拉取结果图 */
    async function runAiApp(options) {
        var opts = options || {};
        var baseUrl = normalizeBaseUrl(opts.baseUrl, opts.region);
        var apiKey = String(opts.apiKey || '').trim();
        var webappId = extractWebappId(opts.webappId);
        var onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : function () {};
        var signal = opts.signal || null;

        if (!apiKey) throw new Error('请先配置 RunningHub API Key');
        if (!webappId) throw new Error('请选择或输入 RunningHub 应用 ID');
        if (!Array.isArray(opts.nodeInfoList) || !opts.nodeInfoList.length) {
            throw new Error('应用参数列表为空，请先解析应用');
        }

        // 深拷贝 nodeInfoList（保留 LIST 项的 fieldData 以匹配 RunningHub OpenAPI）
        var nodeInfoList = opts.nodeInfoList.map(function (item) {
            var entry = {
                nodeId: String(item.nodeId),
                fieldName: String(item.fieldName),
                fieldValue: item.fieldValue != null ? String(item.fieldValue) : ''
            };
            if (item.fieldData !== undefined && item.fieldData !== null && item.fieldData !== '') {
                entry.fieldData = typeof item.fieldData === 'string' ? item.fieldData : JSON.stringify(item.fieldData);
            }
            return entry;
        });

        // 1. 上传图像槽位
        var uploads = Array.isArray(opts.uploads) ? opts.uploads : [];
        for (var u = 0; u < uploads.length; u++) {
            if (signal && signal.aborted) {
                var e1 = new Error('任务已取消'); e1.aborted = true; throw e1;
            }
            var up = uploads[u];
            onProgress({ phase: 'upload', percent: null, detail: '正在上传图片 (' + (u + 1) + '/' + uploads.length + ')…' });
            var uploaded = await uploadImage({
                baseUrl: baseUrl,
                apiKey: apiKey,
                dataUrl: up.dataUrl,
                fileName: up.fileName || ('rh_slot_' + (u + 1) + '.png'),
                mimeType: up.mimeType || 'image/png'
            });
            var matched = false;
            for (var n = 0; n < nodeInfoList.length; n++) {
                if (nodeInfoList[n].nodeId === String(up.nodeId) && nodeInfoList[n].fieldName === String(up.fieldName)) {
                    nodeInfoList[n].fieldValue = uploaded.fileName;
                    matched = true;
                    break;
                }
            }
            if (!matched) {
                nodeInfoList.push({ nodeId: String(up.nodeId), fieldName: String(up.fieldName), fieldValue: uploaded.fileName });
            }
        }

        if (signal && signal.aborted) {
            var e2 = new Error('任务已取消'); e2.aborted = true; throw e2;
        }

        // 2. 提交 AI 应用任务
        onProgress({ phase: 'submit', percent: null, detail: '正在提交任务到 RunningHub…' });
        var submitUrl = joinUrl(baseUrl, ENDPOINTS.AI_APP_RUN);
        var extra = {};
        if (opts.instanceType === 'plus') extra.instanceType = 'plus';
        if (opts.webhookUrl) extra.webhookUrl = String(opts.webhookUrl);

        var submitRes = await httpRequest(submitUrl, {
            method: 'POST',
            headers: authHeaders(apiKey),
            body: Object.assign({ apiKey: apiKey, webappId: webappId, nodeInfoList: nodeInfoList }, extra),
            timeoutMs: 45000,
            signal: signal
        });
        var submitJson = parseJsonSafe(submitRes.bodyText);
        var submitEnv = unwrapEnvelope(submitJson);
        if (!submitRes.ok || submitEnv.code !== 0) {
            throw new Error(formatError({ status: submitRes.status, code: submitEnv.code, message: submitEnv.message || submitRes.statusText }));
        }
        var submitData = (submitEnv.data && typeof submitEnv.data === 'object') ? submitEnv.data : {};
        var taskId = String(submitData.taskId || '').trim();
        if (!taskId) throw new Error('提交成功但未返回 taskId');

        var wsCleanup = function () {};
        if (submitData.netWssUrl) {
            var nodeMap = await fetchNodeTitleMap(baseUrl, apiKey, webappId);
            wsCleanup = attachWsProgress(submitData.netWssUrl, nodeMap, onProgress, signal);
        }

        try {
            // 3. 轮询任务状态
            var pollCount = 0;
            var statusDone = '';
            while (!statusDone) {
                if (signal && signal.aborted) {
                    await cancelTask({ baseUrl: baseUrl, apiKey: apiKey, taskId: taskId });
                    var e3 = new Error('任务已取消'); e3.aborted = true; throw e3;
                }
                pollCount++;
                var stRes = await httpRequest(joinUrl(baseUrl, ENDPOINTS.TASK_STATUS), {
                    method: 'POST',
                    headers: authHeaders(apiKey),
                    body: { apiKey: apiKey, taskId: taskId },
                    timeoutMs: 20000,
                    signal: signal
                });
                var stEnv = unwrapEnvelope(parseJsonSafe(stRes.bodyText));
                if (stEnv.code === 0) {
                    var s = String(stEnv.data || '').trim().toUpperCase();
                    if (s === 'SUCCESS') {
                        statusDone = 'SUCCESS';
                        break;
                    }
                    if (s === 'FAILED') {
                        statusDone = 'FAILED';
                        break;
                    }
                    if (s === 'QUEUED' || s === 'CREATE') {
                        onProgress({ phase: 'queued', percent: null, detail: '云端排队中（第 ' + pollCount + ' 次查询）…' });
                    } else if (s === 'RUNNING') {
                        onProgress({ phase: 'running', percent: null, detail: '云端运行中（第 ' + pollCount + ' 次查询）…' });
                    }
                }
                var delay = Math.min(5000, 1200 + Math.min(pollCount, 10) * 350);
                await sleepWithSignal(delay, signal);
            }

            // 4. 拉取结果（优先 /openapi/v2/query，兜底 /task/openapi/outputs）
            onProgress({ phase: 'fetch', percent: 100, detail: '正在获取输出图片…' });
            var fileUrls = [];
            var v2Error = '';
            try {
                var qRes = await httpRequest(joinUrl(baseUrl, ENDPOINTS.QUERY_V2), {
                    method: 'POST',
                    headers: authHeaders(apiKey),
                    body: { taskId: taskId },
                    timeoutMs: 25000,
                    signal: signal
                });
                var qJson = parseJsonSafe(qRes.bodyText);
                if (qJson && typeof qJson === 'object') {
                    var qStatus = String(qJson.status || '').toUpperCase();
                    if (qStatus === 'FAILED' || statusDone === 'FAILED') {
                        v2Error = formatError({ errorCode: qJson.errorCode, errorMessage: qJson.errorMessage, message: qJson.errorMessage || qJson.errorCode });
                    }
                    fileUrls = extractV2Urls(qJson);
                }
            } catch (ignore) {}

            if (!fileUrls.length && statusDone === 'SUCCESS') {
                var legRes = await httpRequest(joinUrl(baseUrl, ENDPOINTS.TASK_OUTPUTS_LEGACY), {
                    method: 'POST',
                    headers: authHeaders(apiKey),
                    body: { apiKey: apiKey, taskId: taskId },
                    timeoutMs: 25000,
                    signal: signal
                });
                fileUrls = extractLegacyUrls(parseJsonSafe(legRes.bodyText));
            }

            if (statusDone === 'FAILED' && !fileUrls.length) {
                throw new Error(v2Error || 'RunningHub 任务执行失败');
            }
            if (!fileUrls.length) {
                throw new Error('RunningHub 任务完成但未返回可用图片 URL');
            }

            // 5. 下载图片为 dataUrl（支持直接预览、入历史、精准回贴 PS）
            var images = [];
            for (var idx = 0; idx < fileUrls.length; idx++) {
                var u = fileUrls[idx];
                onProgress({ phase: 'download', percent: 100, detail: '正在下载结果图 (' + (idx + 1) + '/' + fileUrls.length + ')…' });
                try {
                    var dataUrl = await downloadUrlToDataUrl(u, signal);
                    images.push({ dataUrl: dataUrl, sourceUrl: u });
                } catch (dlErr) {
                    // 兜底保留原 URL
                    images.push({ dataUrl: u, sourceUrl: u });
                }
            }

            return {
                ok: true,
                taskId: taskId,
                images: images,
                fileUrls: fileUrls
            };
        } finally {
            wsCleanup();
        }
    }

    return {
        REGIONS: REGIONS,
        ENDPOINTS: ENDPOINTS,
        BUILTIN_APPS: BUILTIN_APPS,
        getRegionInfo: getRegionInfo,
        normalizeBaseUrl: normalizeBaseUrl,
        extractWebappId: extractWebappId,
        formatError: formatError,
        normalizeAppInputs: normalizeAppInputs,
        parseApp: parseApp,
        fetchAccountStatus: fetchAccountStatus,
        uploadImage: uploadImage,
        cancelTask: cancelTask,
        runAiApp: runAiApp
    };
});
