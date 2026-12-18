/* ============================================================
 * ps-host.js — Photoshop UXP 宿主适配层
 *
 * 把「跟 Photoshop 打交道」的所有动作集中在这一个文件里：
 *   · 初始化 require('photoshop') / require('uxp')
 *   · executeAsModal 包装
 *   · 选区 / 画布 / 图层边界
 *   · 读像素（getPixels）→ RGBA
 *   · 写像素（putPixels）/ 新建像素图层 / 置入文件
 *   · 把 data URL 写成临时文件
 *
 * 拆出来的原因：上层（生图、对话、校色、辉光、超分）都要读写像素，
 * 但都不该各自记一遍 executeAsModal 不能嵌套、16bit 要强制 8bit 这些坑。
 *
 * 原始位置：
 *   index.js:554-563    psAPI 结构
 *   index.js:774-824    initCompatibility
 *   index.js:1983-2201  选区 / 像素读取 / 图层范围
 *   index.js:5197-5351  RGBA 转换、按范围抓图、编码
 *   index.js:5912-5983  新建像素图层并 putPixels
 * ============================================================ */
(function (root, factory) {
    'use strict';
    var api = factory(root);
    if (typeof module === 'object' && module.exports) module.exports = api;
    if (root) root.HuanmengPS = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
    'use strict';

    function core() {
        if (root.HuanmengCore) return root.HuanmengCore;
        if (typeof require === 'function') {
            try { return require('./core.js'); } catch (ignore) {}
        }
        throw new Error('HuanmengCore 未加载');
    }

    var state = {
        uxp: null,
        app: null,
        core: null,
        action: null,
        imaging: null,
        constants: null,
        isAvailable: false,
        initialized: false,
        initError: null
    };

    /* ---------------- 初始化 ---------------- */

    /**
     * 加载 Photoshop 模块。可以重复调用，只真正执行一次。
     * 返回是否可用（在 H5 / 浏览器里会是 false）。
     */
    function init() {
        if (state.initialized) return state.isAvailable;
        state.initialized = true;
        try {
            if (typeof require !== 'function') throw new Error('当前环境没有 require（不是 UXP 宿主）');
            var photoshop = require('photoshop');
            state.uxp = require('uxp');
            state.app = photoshop.app;
            state.core = photoshop.core;
            state.action = photoshop.action;
            state.imaging = photoshop.imaging;
            state.constants = photoshop.constants;
            state.isAvailable = !!(state.app && state.core);
        } catch (error) {
            state.initError = error;
            state.isAvailable = false;
        }
        return state.isAvailable;
    }

    function isAvailable() {
        return init();
    }

    function getError() {
        return state.initError;
    }

    function modules() {
        init();
        return state;
    }

    function requireAvailable() {
        if (!init()) {
            throw new Error('Photoshop API 不可用。请在 Photoshop 的 UXP 面板中运行，或检查 require("photoshop") 是否被宿主放行。');
        }
        return state;
    }

    /* ---------------- modal ---------------- */

    /**
     * 在 executeAsModal 中执行。
     * 注意：executeAsModal 不能嵌套；在 modal 内部需要再读像素时，
     * 先把参数准备好，回到外层再调用本函数。
     *
     * 另外把所有 modal 串成一条队列：预览抓图、工具动作、回贴可能在同一帧
     * 先后触发，两个 executeAsModal 重叠会让 Photoshop 报
     * “saveDocumentSelection may modify the state of Photoshop...”。
     */
    var modalChain = Promise.resolve();
    var inModalDepth = 0;

    function validPositiveId(value) {
        if (value === null || value === undefined || value === '') return NaN;
        var n = Number(value);
        return (isFinite(n) && n > 0) ? n : NaN;
    }

    function runInModal(fn, commandName) {
        var host = requireAvailable();
        // 防重入死锁：若已在 modal 内意外再次调用 runInModal，直接内联执行避免互锁
        if (inModalDepth > 0) {
            return Promise.resolve().then(function () { return fn({}); });
        }
        var run = function () {
            return host.core.executeAsModal(async function (ctx) {
                inModalDepth++;
                try {
                    return await fn(ctx);
                } finally {
                    inModalDepth--;
                }
            }, { commandName: commandName || 'Aurora Studio' });
        };
        var result = modalChain.then(run, run);
        modalChain = result.then(function () {}, function () {});
        return result;
    }

    /* ---------------- 文档 / 范围 ---------------- */

    function getActiveDocument() {
        var host = requireAvailable();
        return host.app.activeDocument || null;
    }

    function getDocumentById(documentId) {
        var host = requireAvailable();
        var id = validPositiveId(documentId);
        if (!isFinite(id)) return host.app.activeDocument || null;
        var documents = host.app.documents || [];
        for (var i = 0; i < documents.length; i++) {
            if (Number(documents[i].id) === id) return documents[i];
        }
        return null;
    }

    function getDocumentResolution(doc) {
        var target = doc || (state.app && state.app.activeDocument);
        if (!target) return 72;
        var res = core().toNumber(target.resolution);
        return (isFinite(res) && res > 0) ? res : 72;
    }

    /**
     * 把 Photoshop 返回的任意单位（pixelsUnit / pointsUnit / inchesUnit / cm / mm / picas / percent）
     * 精确换算为文档像素，避免 300 DPI RAW 图（如 .CR3）在非像素标尺下出现 4.16x 偏移或拉伸。
     */
    function unitToPixels(raw, dpi, axisPx) {
        if (raw === null || raw === undefined) return NaN;
        if (typeof raw === 'number') return raw;
        if (typeof raw === 'object' && raw._value !== undefined) {
            var val = Number(raw._value);
            if (!isFinite(val)) return NaN;
            var unit = String(raw._unit || 'pixelsUnit');
            var res = (isFinite(dpi) && dpi > 0) ? dpi : 72;
            if (unit === 'pixelsUnit') return val;
            if (unit === 'pointsUnit') return val * (res / 72);
            if (unit === 'inchesUnit') return val * res;
            if (unit === 'centimetersUnit') return val * (res / 2.54);
            if (unit === 'millimetersUnit') return val * (res / 25.4);
            if (unit === 'picasUnit') return val * (res / 6);
            if (unit === 'percentUnit' && isFinite(axisPx) && axisPx > 0) return (val / 100) * axisPx;
            return val;
        }
        return core().toNumber(raw);
    }

    function normalizeBounds(raw, doc) {
        if (!raw) return null;
        var dpi = getDocumentResolution(doc);
        var docW = doc ? core().toNumber(doc.width) : NaN;
        var docH = doc ? core().toNumber(doc.height) : NaN;
        var left = unitToPixels(raw.left, dpi, docW);
        var top = unitToPixels(raw.top, dpi, docH);
        var right = unitToPixels(raw.right, dpi, docW);
        var bottom = unitToPixels(raw.bottom, dpi, docH);
        if (![left, top, right, bottom].every(isFinite) || right <= left || bottom <= top) return null;
        return { left: left, top: top, right: right, bottom: bottom, width: right - left, height: bottom - top };
    }

    /**
     * 当前选区像素范围；没有选区返回 null。
     *
     * 注意：新版 Photoshop 读 doc.selection.bounds 时会在内部触发
     * saveDocumentSelection（保存选区状态）。这个事件只允许发生在
     * executeAsModal 的作用域内，否则会弹
     * “saveDocumentSelection may modify the state of Photoshop...”。
     * 所以选区读取也必须进 modal，不能只包像素读取。
     */
    /** modal 内部复用：读取指定文档（默认活动文档）的选区像素范围，含 batchPlay 兜底。 */
    async function getSelectionBoundsInModal(docOrId) {
        var host = requireAvailable();
        var parsedId = (docOrId && typeof docOrId === 'object') ? NaN : validPositiveId(docOrId);
        var doc = (docOrId && typeof docOrId === 'object')
            ? docOrId
            : (isFinite(parsedId) ? getDocumentById(parsedId) : state.app.activeDocument);
        if (!doc) return null;

        // 1. 优先用 DOM
        try {
            var selection = doc.selection;
            var bounds = selection && selection.bounds;
            if (bounds) {
                var domBounds = normalizeBounds({
                    left: bounds.left,
                    top: bounds.top,
                    right: bounds.right,
                    bottom: bounds.bottom
                }, doc);
                if (domBounds) return domBounds;
            }
        } catch (error) {
            core().log('[ps-host] DOM 读取选区失败，尝试 batchPlay:', error);
        }

        // 2. batchPlay 按目标文档 ID 读取 selection 属性（兼容非活动文档与 PS 新版）
        try {
            var docRes = await host.action.batchPlay([{
                _obj: 'get',
                _target: [{ _property: 'selection' }, { _ref: 'document', _id: doc.id }]
            }], { synchronousExecution: true });
            var dFirst = docRes && docRes[0];
            var dRaw = dFirst && (dFirst.selection || dFirst.bounds || dFirst.selectionBounds);
            if (dRaw) {
                var docBounds = normalizeBounds({
                    left: dRaw.left,
                    top: dRaw.top,
                    right: dRaw.right,
                    bottom: dRaw.bottom
                }, doc);
                if (docBounds) return docBounds;
            }
        } catch (ignore) {}

        // 3. 若目标是当前活动文档，再试一次直接读取 selection bounds
        if (state.app.activeDocument && Number(state.app.activeDocument.id) === Number(doc.id)) {
            try {
                var result = await host.action.batchPlay([{
                    _obj: 'get',
                    _target: [{ _property: 'bounds' }, { _ref: 'selection' }]
                }], { synchronousExecution: true });
                var first = result && result[0];
                var raw = first && (first.bounds || first.selectionBounds || first);
                return raw ? normalizeBounds({
                    left: raw.left,
                    top: raw.top,
                    right: raw.right,
                    bottom: raw.bottom
                }, doc) : null;
            } catch (batchError) {
                return null;
            }
        }
        return null;
    }

    async function getSelectionBounds(documentId) {
        requireAvailable();
        return runInModal(async function () {
            return getSelectionBoundsInModal(documentId);
        }, '读取选区范围');
    }

    /** 无选区时用指定文档（默认活动文档）整幅画布作为范围。 */
    async function getCanvasBounds(documentId) {
        var id = validPositiveId(documentId);
        var doc = isFinite(id) ? getDocumentById(id) : getActiveDocument();
        if (!doc) return null;
        var width = core().toNumber(doc.width);
        var height = core().toNumber(doc.height);
        if (!width || !height) return null;
        return { left: 0, top: 0, right: width, bottom: height, width: width, height: height };
    }

    /** 选区优先，其次整幅画布。 */
    async function getTargetBounds(documentId) {
        var bounds = await getSelectionBounds(documentId);
        return bounds || await getCanvasBounds(documentId);
    }

    async function getActiveLayerBounds() {
        var host = requireAvailable();
        return runInModal(async function () {
            var doc = host.app && host.app.activeDocument;
            var result = await host.action.batchPlay([{
                _obj: 'get',
                _target: [{ _property: 'boundsNoEffects' }, { _ref: 'layer', _enum: 'ordinal', _value: 'targetEnum' }]
            }], { synchronousExecution: true, modalBehavior: 'execute' });
            var raw = result && result[0] && (result[0].boundsNoEffects || result[0].bounds);
            return normalizeBounds({
                left: raw && raw.left,
                top: raw && raw.top,
                right: raw && raw.right,
                bottom: raw && raw.bottom
            }, doc);
        }, '读取活动图层范围');
    }

    async function deselectAll() {
        if (!init()) return;
        try {
            await runInModal(async function () {
                var doc = state.app.activeDocument;
                if (doc && doc.selection) await doc.selection.deselect();
            }, '取消选区');
        } catch (ignore) {}
    }

    async function selectDocument(documentId) {
        var host = requireAvailable();
        var doc = getDocumentById(documentId);
        if (!doc) throw new Error('目标文档已关闭');
        if (host.app.activeDocument && Number(host.app.activeDocument.id) === Number(doc.id)) {
            return doc;
        }
        return runInModal(async function () {
            var latest = getDocumentById(doc.id);
            if (!latest) throw new Error('目标文档已关闭');
            if (!host.app.activeDocument || Number(host.app.activeDocument.id) !== Number(latest.id)) {
                var res = await host.action.batchPlay([{
                    _obj: 'select',
                    _target: [{ _ref: 'document', _id: latest.id }]
                }], { synchronousExecution: true });
                checkBatchPlayErrors(res, '切换目标文档失败');
            }
            return latest;
        }, '切换文档');
    }

    /* ---------------- 读像素 ---------------- */

    function isSixteenBitDocument(docOrId) {
        var host = state;
        if (!host.app || !host.constants) return false;
        var targetDoc = null;
        if (docOrId && typeof docOrId === 'object') targetDoc = docOrId;
        else if (isFinite(validPositiveId(docOrId))) targetDoc = getDocumentById(docOrId);
        if (!targetDoc) targetDoc = host.app.activeDocument;
        var raw = targetDoc && targetDoc.bitsPerChannel;
        if (raw && typeof raw === 'object' && raw._value !== undefined) raw = raw._value;
        var sixteen = host.constants && host.constants.BitsPerChannelType && host.constants.BitsPerChannelType.SIXTEEN;
        if (sixteen !== undefined && raw === sixteen) return true;
        if (typeof raw === 'number') return raw === 16;
        var text = String(raw || '').toUpperCase();
        return text === '16' || text === 'BITDEPTH16' || text.indexOf('SIXTEEN') > -1 || /(^|[^0-9])16([^0-9]|$)/.test(text);
    }

    function disposeImageData(imageData) {
        if (imageData && typeof imageData.dispose === 'function') {
            try { imageData.dispose(); } catch (ignore) {}
        }
    }

    /** UXP 的 pixel buffer → { width, height, data: Uint8ClampedArray(RGBA) }（兼容 8/16/32 位）。 */
    function rgbaFromBuffer(rawData, width, height, components) {
        var pixelCount = Math.max(1, width * height);
        var rgba = new Uint8ClampedArray(pixelCount * 4);
        var channels = 4;

        if (rawData instanceof Uint16Array) {
            channels = Math.max(1, Number(components) || Math.round(rawData.length / pixelCount) || 4);
            // Photoshop 16-bit 像素范围通常为 0..32768（部分管线为 0..65535），自动探测峰值缩放
            var maxVal16 = 32768;
            for (var s16 = 0; s16 < rawData.length; s16 += 17) {
                if (rawData[s16] > 32768) { maxVal16 = 65535; break; }
            }
            var scale16 = 255 / maxVal16;
            for (var p16 = 0; p16 < pixelCount; p16++) {
                var src16 = p16 * channels;
                var dst16 = p16 * 4;
                if (channels === 1) {
                    var g16 = Math.min(255, Math.round((rawData[src16] || 0) * scale16));
                    rgba[dst16] = g16; rgba[dst16 + 1] = g16; rgba[dst16 + 2] = g16;
                } else {
                    rgba[dst16] = Math.min(255, Math.round((rawData[src16] || 0) * scale16));
                    rgba[dst16 + 1] = Math.min(255, Math.round((rawData[src16 + 1] || 0) * scale16));
                    rgba[dst16 + 2] = Math.min(255, Math.round((rawData[src16 + 2] || 0) * scale16));
                }
                rgba[dst16 + 3] = channels > 3 ? Math.min(255, Math.round((rawData[src16 + 3] || 0) * scale16)) : 255;
            }
            return { width: width, height: height, data: rgba };
        }

        if (rawData instanceof Float32Array) {
            channels = Math.max(1, Number(components) || Math.round(rawData.length / pixelCount) || 4);
            for (var p32 = 0; p32 < pixelCount; p32++) {
                var src32 = p32 * channels;
                var dst32 = p32 * 4;
                if (channels === 1) {
                    var g32 = Math.max(0, Math.min(255, Math.round((rawData[src32] || 0) * 255)));
                    rgba[dst32] = g32; rgba[dst32 + 1] = g32; rgba[dst32 + 2] = g32;
                } else {
                    rgba[dst32] = Math.max(0, Math.min(255, Math.round((rawData[src32] || 0) * 255)));
                    rgba[dst32 + 1] = Math.max(0, Math.min(255, Math.round((rawData[src32 + 1] || 0) * 255)));
                    rgba[dst32 + 2] = Math.max(0, Math.min(255, Math.round((rawData[src32 + 2] || 0) * 255)));
                }
                rgba[dst32 + 3] = channels > 3 ? Math.max(0, Math.min(255, Math.round((rawData[src32 + 3] || 0) * 255))) : 255;
            }
            return { width: width, height: height, data: rgba };
        }

        var source = (rawData instanceof Uint8Array || rawData instanceof Uint8ClampedArray)
            ? rawData
            : (rawData && rawData.buffer instanceof ArrayBuffer
                ? new Uint8Array(rawData.buffer, rawData.byteOffset || 0, rawData.byteLength || rawData.buffer.byteLength)
                : new Uint8Array(rawData || 0));
        channels = Math.max(1, Number(components) || Math.round(source.length / pixelCount) || 4);
        if (channels === 4 && source.length >= rgba.length) {
            rgba.set(source.subarray(0, rgba.length));
        } else {
            for (var pixel = 0; pixel < pixelCount; pixel++) {
                var src = pixel * channels;
                var dst = pixel * 4;
                if (channels === 1) {
                    rgba[dst] = source[src] || 0;
                    rgba[dst + 1] = source[src] || 0;
                    rgba[dst + 2] = source[src] || 0;
                } else {
                    rgba[dst] = source[src] || 0;
                    rgba[dst + 1] = source[src + 1] || 0;
                    rgba[dst + 2] = source[src + 2] || 0;
                }
                rgba[dst + 3] = channels > 3 ? (source[src + 3] || 0) : 255;
            }
        }
        return { width: width, height: height, data: rgba };
    }

    function sanitizeColorProfileName(profile) {
        if (!profile || typeof profile !== 'string') return '';
        return profile.replace(/\s*\(Linear RGB Profile\)\s*$/i, '').trim();
    }

    function clampRectToDocument(rawBounds, doc) {
        var norm = normalizeBounds(rawBounds, doc);
        if (!norm) return null;
        var docW = doc ? Math.round(core().toNumber(doc.width) || 0) : 0;
        var docH = doc ? Math.round(core().toNumber(doc.height) || 0) : 0;
        var left = Math.floor(norm.left);
        var top = Math.floor(norm.top);
        var right = Math.ceil(norm.right);
        var bottom = Math.ceil(norm.bottom);
        if (docW > 0 && docH > 0) {
            left = Math.max(0, Math.min(docW - 1, left));
            top = Math.max(0, Math.min(docH - 1, top));
            right = Math.max(left + 1, Math.min(docW, right));
            bottom = Math.max(top + 1, Math.min(docH, bottom));
        }
        if (right <= left || bottom <= top) return null;
        return { left: left, top: top, right: right, bottom: bottom, width: right - left, height: bottom - top };
    }

    /**
     * 读取指定范围（可指定图层/文档）的像素，可选按最长边缩放。
     * 返回 { width, height, data(RGBA), scale, colorProfile, sourceBounds }。
     *
     * 兼容 8/16/32 位、sRGB / AdobeRGB / Display-P3 / 无配置文件文档，
     * 并在 colorProfile / applyAlpha 受限时自动多级降级重试，避免校色静默失败。
     */
    async function captureImageDataInModal(bounds, options) {
        var host = requireAvailable();
        var opts = options || {};
        var documentId = validPositiveId(opts.documentId);
        var targetDoc = isFinite(documentId) ? getDocumentById(documentId) : host.app.activeDocument;
        if (!isFinite(documentId)) {
            if (!targetDoc) throw new Error('没有活动文档');
            documentId = targetDoc.id;
        }
        var clamped = bounds ? clampRectToDocument(bounds, targetDoc) : null;
        if (!opts.omitSourceBounds && !clamped) throw new Error('画面范围无效');

        var sourceWidth = clamped ? Math.max(1, Math.round(clamped.width)) : 0;
        var sourceHeight = clamped ? Math.max(1, Math.round(clamped.height)) : 0;
        var scale = 1;
        var targetWidth = sourceWidth;
        var targetHeight = sourceHeight;
        if (clamped && Number(opts.maxDimension) > 0) {
            var limit = Math.max(1, Number(opts.maxDimension));
            scale = Math.min(1, limit / Math.max(sourceWidth, sourceHeight));
            targetWidth = Math.max(1, Math.round(sourceWidth * scale));
            targetHeight = Math.max(1, Math.round(sourceHeight * scale));
        }
        var layerId = validPositiveId(opts.layerId);
        var wantApplyAlpha = opts.applyAlpha === true;
        var reqProfile = sanitizeColorProfileName(opts.colorProfile);

        function buildReq(useProfile, useApplyAlpha, useColorSpace) {
            var r = { documentID: documentId };
            if (isFinite(layerId)) r.layerID = layerId;
            if (!opts.omitSourceBounds && clamped) {
                r.sourceBounds = {
                    left: clamped.left, top: clamped.top,
                    right: clamped.right, bottom: clamped.bottom
                };
                if (targetWidth > 0 && targetHeight > 0 && (targetWidth !== sourceWidth || targetHeight !== sourceHeight)) {
                    r.targetSize = { width: targetWidth, height: targetHeight };
                }
            }
            if (useColorSpace) {
                r.colorSpace = 'RGB';
                r.componentSize = 8;
            }
            if (useProfile) {
                r.colorProfile = reqProfile || 'sRGB IEC61966-2.1';
            }
            r.applyAlpha = !!useApplyAlpha;
            return r;
        }

        // 若调用方要求原文档原生色域（如校色双端同色域对比），先省略 colorProfile 再兜底 sRGB
        var attempts = opts.useNativeProfile
            ? [
                buildReq(false, wantApplyAlpha, true),
                buildReq(false, true, true),
                buildReq(true, wantApplyAlpha, true),
                buildReq(true, true, true),
                buildReq(false, true, false)
            ]
            : [
                buildReq(true, wantApplyAlpha, true),
                buildReq(false, wantApplyAlpha, true),
                buildReq(false, true, true),
                buildReq(true, true, true),
                buildReq(false, true, false)
            ];

        var imageData = null;
        var lastErr = null;
        try {
            var result = null;
            for (var ai = 0; ai < attempts.length; ai++) {
                try {
                    result = await host.imaging.getPixels(attempts[ai]);
                    imageData = result && result.imageData;
                    if (imageData && typeof imageData.getData === 'function') break;
                    disposeImageData(imageData);
                    imageData = null;
                } catch (err) {
                    lastErr = err;
                    disposeImageData(imageData);
                    imageData = null;
                }
            }
            if (!imageData || typeof imageData.getData !== 'function') {
                throw lastErr || new Error('Photoshop 未返回可读像素');
            }
            var raw = await imageData.getData({ chunky: true });
            var width = Math.max(1, Number(imageData.width) || targetWidth || 1);
            var height = Math.max(1, Number(imageData.height) || targetHeight || 1);
            var output = rgbaFromBuffer(raw, width, height, imageData.components);
            output.scale = sourceWidth > 0 ? (width / sourceWidth) : 1;
            output.colorProfile = sanitizeColorProfileName(imageData.colorProfile || '');
            output.components = Number(imageData.components) || 4;
            if (result && result.sourceBounds) {
                var sbLeft = Math.round(Number(result.sourceBounds.left));
                var sbTop = Math.round(Number(result.sourceBounds.top));
                var sbRight = Math.round(Number(result.sourceBounds.right));
                var sbBottom = Math.round(Number(result.sourceBounds.bottom));
                if ([sbLeft, sbTop, sbRight, sbBottom].every(isFinite) && sbRight > sbLeft && sbBottom > sbTop) {
                    output.sourceBounds = {
                        left: sbLeft,
                        top: sbTop,
                        right: sbRight,
                        bottom: sbBottom,
                        width: sbRight - sbLeft,
                        height: sbBottom - sbTop
                    };
                } else if (clamped) {
                    output.sourceBounds = clamped;
                }
            } else if (clamped) {
                output.sourceBounds = clamped;
            }
            return output;
        } finally {
            disposeImageData(imageData);
        }
    }

    async function captureImageData(bounds, options) {
        var opts = options || {};
        var layerId = validPositiveId(opts.layerId);
        return runInModal(async function () {
            return captureImageDataInModal(bounds, opts);
        }, isFinite(layerId) ? '读取图层像素' : '读取画面像素');
    }

    async function captureSelectionBase64(bounds, options) {
        var host = requireAvailable();
        var opts = options || {};
        var layerId = validPositiveId(opts.layerId);
        var documentId = validPositiveId(opts.documentId);
        var targetDoc = isFinite(documentId) ? getDocumentById(documentId) : host.app.activeDocument;
        if (!isFinite(documentId) && targetDoc) documentId = targetDoc.id;

        var rawBounds = bounds || await getSelectionBounds(isFinite(documentId) ? documentId : undefined);
        var target = normalizeBounds(rawBounds, targetDoc);
        if (!target) throw new Error('没有可用选区');

        function buildRequest(forceSrgb) {
            var sw = Math.max(1, Math.round(target.width || (target.right - target.left)));
            var sh = Math.max(1, Math.round(target.height || (target.bottom - target.top)));
            var maxEdge = Number(opts.maxDimension) > 0 ? Number(opts.maxDimension) : 1600;
            var scale = Math.min(1, maxEdge / Math.max(sw, sh));
            var request = {
                sourceBounds: { left: target.left, top: target.top, right: target.right, bottom: target.bottom },
                applyAlpha: true,
                componentSize: 8
            };
            if (scale < 1) {
                request.targetSize = {
                    width: Math.max(1, Math.round(sw * scale)),
                    height: Math.max(1, Math.round(sh * scale))
                };
            }
            if (isFinite(documentId)) request.documentID = documentId;
            if (isFinite(layerId)) request.layerID = layerId;
            if (forceSrgb) {
                request.colorSpace = 'RGB';
                request.colorProfile = 'sRGB IEC61966-2.1';
            }
            return request;
        }

        return runInModal(async function () {
            var imageData = null;
            try {
                // 优先统一转为 8-bit sRGB，兼顾 16-bit、CMYK/Lab/灰度与 AdobeRGB/Display-P3 广色域防偏色
                imageData = await host.imaging.getPixels(buildRequest(true))
                    .then(function (result) { return result && result.imageData; });
                if (!imageData) throw new Error('Photoshop 未返回可读像素');
                var encoded = await host.imaging.encodeImageData({ imageData: imageData, base64: true, quality: 100 });
                return String(encoded || '').replace(/^data:image\/\w+;base64,/, '');
            } catch (error) {
                disposeImageData(imageData);
                imageData = null;
                imageData = await host.imaging.getPixels(buildRequest(false))
                    .then(function (result) { return result && result.imageData; });
                if (!imageData) throw new Error('Photoshop 未返回可读像素');
                var fallback = await host.imaging.encodeImageData({ imageData: imageData, base64: true, quality: 100 });
                return String(fallback || '').replace(/^data:image\/\w+;base64,/, '');
            } finally {
                disposeImageData(imageData);
            }
        }, isFinite(layerId) ? '读取图层像素' : '读取选区像素');
    }

    async function encodeRgbaToJpegDataUrlInModal(imageData) {
        var host = requireAvailable();
        if (!imageData || !imageData.data || !imageData.width || !imageData.height) {
            throw new Error('预览像素无效');
        }
        if (!host.imaging || typeof host.imaging.createImageDataFromBuffer !== 'function'
            || typeof host.imaging.encodeImageData !== 'function') {
            throw new Error('当前 Photoshop 不支持预览编码');
        }
        var width = Math.max(1, Math.round(Number(imageData.width)));
        var height = Math.max(1, Math.round(Number(imageData.height)));
        var source = imageData.data;
        var pixelCount = width * height;
        var rgbBytes = new Uint8Array(pixelCount * 3);
        for (var pixel = 0; pixel < pixelCount; pixel++) {
            rgbBytes[pixel * 3] = source[pixel * 4];
            rgbBytes[pixel * 3 + 1] = source[pixel * 4 + 1];
            rgbBytes[pixel * 3 + 2] = source[pixel * 4 + 2];
        }
        var photoshopImageData = null;
        try {
            photoshopImageData = await host.imaging.createImageDataFromBuffer(rgbBytes, {
                width: width,
                height: height,
                components: 3,
                chunky: true,
                colorSpace: 'RGB',
                colorProfile: 'sRGB IEC61966-2.1'
            });
            var encoded = await host.imaging.encodeImageData({
                imageData: photoshopImageData,
                base64: true
            });
            var payload = String(encoded || '').replace(/^data:image\/\w+;base64,/, '');
            if (!payload) throw new Error('Photoshop 未返回预览数据');
            return 'data:image/jpeg;base64,' + payload;
        } finally {
            disposeImageData(photoshopImageData);
        }
    }

    /** RGBA → 小尺寸 JPEG data URL（在 modal 内执行 imaging 编码）。 */
    async function encodeRgbaToJpegDataUrl(imageData) {
        return runInModal(async function () {
            return encodeRgbaToJpegDataUrlInModal(imageData);
        }, '编码预览图像');
    }

    /** 从 Photoshop 抓一小块画面并直接编码成可显示的缩略图（合并在同一次 modal 内完成）。 */
    async function capturePreviewDataUrl(bounds, options) {
        var opts = options || {};
        return runInModal(async function () {
            var rgba = await captureImageDataInModal(bounds, {
                maxDimension: opts.maxDimension || 720,
                documentId: opts.documentId,
                layerId: opts.layerId
            });
            return encodeRgbaToJpegDataUrlInModal(rgba);
        }, '生成预览缩略图');
    }

    /* ---------------- 写像素 ---------------- */

    /** modal 内部复用：把 RGBA 内存图写进指定图层（兼容 8/16 位文档与任意色域配置文件）。 */
    async function putImageDataToLayerInModal(layer, imageData, bounds, documentId) {
        var host = requireAvailable();
        var docId = validPositiveId(documentId);
        var targetDoc = isFinite(docId) ? getDocumentById(docId) : host.app.activeDocument;
        if (!isFinite(docId)) docId = targetDoc && targetDoc.id;
        var clamped = clampRectToDocument(bounds, targetDoc);
        if (!clamped) throw new Error('回写范围无效');
        var width = Math.max(1, Math.round(clamped.width));
        var height = Math.max(1, Math.round(clamped.height));
        var resized = (Number(imageData && imageData.width) === width && Number(imageData && imageData.height) === height)
            ? imageData
            : resizeRgba(imageData, width, height);
        var bytes8 = new Uint8Array(resized.data.buffer, resized.data.byteOffset || 0, width * height * 4);
        var targetLeft = Math.round(clamped.left);
        var targetTop = Math.round(clamped.top);
        var is16 = isSixteenBitDocument(targetDoc);
        var profile = sanitizeColorProfileName(imageData && imageData.colorProfile);

        function toUint16Buffer(srcBytes, comps) {
            var count = width * height;
            var out = new Uint16Array(count * comps);
            if (comps === 4) {
                for (var i = 0; i < out.length; i++) out[i] = Math.round(srcBytes[i] * 32768 / 255);
            } else {
                for (var p = 0; p < count; p++) {
                    out[p * 3] = Math.round(srcBytes[p * 4] * 32768 / 255);
                    out[p * 3 + 1] = Math.round(srcBytes[p * 4 + 1] * 32768 / 255);
                    out[p * 3 + 2] = Math.round(srcBytes[p * 4 + 2] * 32768 / 255);
                }
            }
            return out;
        }

        function toRgb8Buffer(srcBytes) {
            var count = width * height;
            var out = new Uint8Array(count * 3);
            for (var p = 0; p < count; p++) {
                out[p * 3] = srcBytes[p * 4];
                out[p * 3 + 1] = srcBytes[p * 4 + 1];
                out[p * 3 + 2] = srcBytes[p * 4 + 2];
            }
            return out;
        }

        var strategies = [];
        if (is16) {
            // 16 位文档优先以 16-bit 缓冲写入（避免部分 PS 版本拒收 8-bit putPixels 到 16-bit 图层）
            if (profile) strategies.push({ bits: 16, comps: 4, profile: profile });
            strategies.push({ bits: 16, comps: 4, profile: '' });
            if (profile) strategies.push({ bits: 8, comps: 4, profile: profile });
            strategies.push({ bits: 8, comps: 4, profile: '' });
            strategies.push({ bits: 16, comps: 3, profile: '' });
            strategies.push({ bits: 8, comps: 4, profile: 'sRGB IEC61966-2.1' });
            strategies.push({ bits: 8, comps: 3, profile: '' });
        } else {
            if (profile) strategies.push({ bits: 8, comps: 4, profile: profile });
            strategies.push({ bits: 8, comps: 4, profile: '' });
            strategies.push({ bits: 8, comps: 4, profile: 'sRGB IEC61966-2.1' });
            strategies.push({ bits: 8, comps: 3, profile: '' });
            strategies.push({ bits: 16, comps: 4, profile: '' });
        }

        var lastErr = null;
        for (var si = 0; si < strategies.length; si++) {
            var st = strategies[si];
            var photoshopImageData = null;
            try {
                var buf = st.bits === 16
                    ? toUint16Buffer(bytes8, st.comps)
                    : (st.comps === 3 ? toRgb8Buffer(bytes8) : bytes8);
                var createOpts = {
                    width: width,
                    height: height,
                    components: st.comps,
                    chunky: true,
                    colorSpace: 'RGB'
                };
                if (st.bits === 16) createOpts.componentSize = 16;
                if (st.profile) createOpts.colorProfile = st.profile;
                photoshopImageData = await host.imaging.createImageDataFromBuffer(buf, createOpts);
                await host.imaging.putPixels({
                    documentID: docId,
                    layerID: layer.id,
                    imageData: photoshopImageData,
                    replace: true,
                    targetBounds: { left: targetLeft, top: targetTop }
                });
                return layer;
            } catch (err) {
                lastErr = err;
            } finally {
                disposeImageData(photoshopImageData);
            }
        }
        throw lastErr || new Error('Photoshop 回写校色像素失败');
    }

    /** 把 RGBA 内存图写进指定图层（不新建图层）。 */
    async function putImageDataToLayer(layer, imageData, bounds, documentId) {
        return runInModal(async function () {
            return putImageDataToLayerInModal(layer, imageData, bounds, documentId);
        }, '回写图像像素');
    }

    /**
     * 新建像素图层并写入 RGBA。
     * options.blendMode = 'screen' 时同时设置屏幕混合（辉光用）。
     */
    async function createPixelLayerWithImage(imageData, bounds, layerName, documentId, options) {
        var host = requireAvailable();
        var opts = options || {};
        var requestedId = validPositiveId(documentId);
        var boundDoc = isFinite(requestedId) ? getDocumentById(requestedId) : host.app.activeDocument;
        var normalized = normalizeBounds(bounds, boundDoc);
        if (!normalized) throw new Error('图像回写范围无效');
        var targetWidth = Math.max(1, Math.round(normalized.width));
        var targetHeight = Math.max(1, Math.round(normalized.height));
        var resized = (Number(imageData && imageData.width) === targetWidth && Number(imageData && imageData.height) === targetHeight)
            ? imageData
            : resizeRgba(imageData, targetWidth, targetHeight);
        var bytes = new Uint8Array(resized.data.buffer, resized.data.byteOffset || 0, resized.data.byteLength);

        return runInModal(async function () {
            var targetDocument = isFinite(requestedId) ? getDocumentById(requestedId) : null;
            if (isFinite(requestedId) && !targetDocument) {
                throw new Error('预览绑定的 Photoshop 文档已关闭，为避免错贴已停止');
            }
            if (!targetDocument) targetDocument = host.app.activeDocument;
            if (!targetDocument) throw new Error('原 Photoshop 文档已关闭');

            var layer = null;
            var photoshopImageData = null;
            try {
                var useScreen = opts.blendMode === 'screen';
                var blendMode = useScreen && host.constants && host.constants.BlendMode
                    ? host.constants.BlendMode.SCREEN
                    : undefined;
                layer = typeof targetDocument.createPixelLayer === 'function'
                    ? await targetDocument.createPixelLayer({ name: layerName, blendMode: blendMode })
                    : await targetDocument.createLayer({ name: layerName, blendMode: blendMode });
                if (!layer) throw new Error('无法创建回写像素图层');
                photoshopImageData = await host.imaging.createImageDataFromBuffer(bytes, {
                    width: targetWidth, height: targetHeight, components: 4, chunky: true,
                    colorSpace: 'RGB', colorProfile: 'sRGB IEC61966-2.1'
                });
                await host.imaging.putPixels({
                    documentID: targetDocument.id,
                    layerID: layer.id,
                    imageData: photoshopImageData,
                    replace: true,
                    targetBounds: { left: Math.round(normalized.left), top: Math.round(normalized.top) }
                });
                if (useScreen) {
                    await ensureActiveDocument(targetDocument);
                    await host.action.batchPlay([{
                        _obj: 'set',
                        _target: [{ _ref: 'layer', _id: layer.id }],
                        to: {
                            _obj: 'layer',
                            mode: { _enum: 'blendMode', _value: 'screen' },
                            opacity: { _unit: 'percentUnit', _value: 100 }
                        }
                    }], { synchronousExecution: true });
                }
                layer.name = layerName;
                return layer;
            } catch (error) {
                if (layer) {
                    try { await layer.delete(); } catch (ignore) {}
                }
                throw error;
            } finally {
                disposeImageData(photoshopImageData);
            }
        }, opts.commandName || '精确回写图像图层');
    }

    /** 设置当前图层混合模式（'normal' / 'screen' ...）。 */
    async function setActiveLayerBlendMode(mode) {
        var host = requireAvailable();
        var value = String(mode || 'normal').toLowerCase();
        return runInModal(async function () {
            await host.action.batchPlay([{
                _obj: 'set',
                _target: [{ _ref: 'layer', _enum: 'ordinal', _value: 'targetEnum' }],
                to: { _obj: 'layer', mode: { _enum: 'blendMode', _value: value } }
            }], { synchronousExecution: true, modalBehavior: 'execute' });
        }, '设置图层混合模式');
    }

    /**
     * 切换指定图层可见性。
     * 超分切片时用来「贴一块、藏一块」，避免下一块读源像素时读到已贴的结果。
     */
    async function setLayerVisible(layer, visible) {
        requireAvailable();
        if (!layer) return;
        return runInModal(async function () {
            layer.visible = visible !== false;
        }, visible === false ? '隐藏切片图层' : '恢复切片图层');
    }

    /* ---------------- 图层组 / 蒙版（回贴收尾用） ---------------- */

    function messageOf(error) {
        if (!error) return '';
        if (error.message) return String(error.message);
        return String(error);
    }

    /**
     * batchPlay 对「描述符本身无效」会 reject；对「目标不存在/命令无法执行」
     * 会 resolve 一个 {_obj:'error', message, result} 对象。统一转成异常，
     * 这样建组/蒙版流程才能感知失败并回退。
     */
    function checkBatchPlayErrors(result, fallbackMessage) {
        var first = result && result[0];
        if (!first) return result;
        if (first._obj === 'error' || (typeof first.result === 'number' && first.result !== 0)) {
            var error = new Error(first.message || fallbackMessage || 'Photoshop 命令执行失败');
            error.batchPlayResult = first.result;
            throw error;
        }
        return result;
    }

    /** 兼容 DOM Layer（.id）和 batchPlay 返回的图层/组描述符（.layerID / ._id）。 */
    function layerIdOf(target) {
        if (!target) return NaN;
        var raw = target.id;
        if (raw === undefined || raw === null) raw = target.layerID;
        if (raw === undefined || raw === null) raw = target._id;
        var id = Number(raw);
        return isFinite(id) ? id : NaN;
    }

    function collectionToArray(collection) {
        var list = [];
        if (!collection) return list;
        try {
            if (typeof collection.length === 'number') {
                for (var i = 0; i < collection.length; i++) list.push(collection[i]);
                return list;
            }
            if (typeof collection.forEach === 'function') {
                collection.forEach(function (item) { list.push(item); });
            }
        } catch (ignore) {}
        return list;
    }

    /**
     * 读图层/文档的子图层集合。
     * 返回 null 表示「读不出来」（老版本/对象已过期），空数组表示确实是空组——
     * 这个区别很重要：清理空组时不能把「读不出来」当成空。
     */
    function childLayersMaybe(node) {
        if (!node) return null;
        try {
            if (node.layers === undefined || node.layers === null) return null;
            return collectionToArray(node.layers);
        } catch (ignore) {
            return null;
        }
    }

    function childLayers(node) {
        return childLayersMaybe(node) || [];
    }

    /** 按 id 在文档里找 Layer（广度优先，带 guard 防止异常结构死循环）。 */
    function findLayerById(document, layerId) {
        var id = Number(layerId);
        if (!document || !isFinite(id)) return null;
        var roots;
        try { roots = collectionToArray(document.layers); } catch (ignore) { roots = []; }
        var stack = roots.slice();
        var guard = 0;
        while (stack.length > 0 && guard < 5000) {
            guard++;
            var current = stack.shift();
            if (!current) continue;
            if (Number(layerIdOf(current)) === id) return current;
            var children = childLayers(current);
            for (var i = 0; i < children.length; i++) stack.push(children[i]);
        }
        return null;
    }

    function layerParentOf(layer) {
        if (!layer) return null;
        try { return layer.parent || null; } catch (ignore) { return null; }
    }

    /** group 的直接子层里是否有 layerId。 */
    function groupContainsLayer(group, layerId) {
        var id = Number(layerId);
        if (!group || !isFinite(id)) return false;
        var children = childLayers(group);
        for (var i = 0; i < children.length; i++) {
            if (Number(layerIdOf(children[i])) === id) return true;
        }
        return false;
    }

    function readActiveLayer(document) {
        var doc = document || state.app.activeDocument;
        if (!doc) return null;
        try {
            var active = collectionToArray(doc.activeLayers);
            return active.length > 0 ? active[0] : null;
        } catch (ignore) {
            return null;
        }
    }

    /**
     * 读当前活动图层 id。
     * 优先 batchPlay get（刚执行完 select 时最可靠），读不到再退回 DOM。
     */
    async function readActiveLayerId(document) {
        var host = requireAvailable();
        try {
            var result = await host.action.batchPlay([{
                _obj: 'get',
                _target: [{ _property: 'layerID' }, { _ref: 'layer', _enum: 'ordinal', _value: 'targetEnum' }]
            }], { synchronousExecution: true });
            var first = result && result[0];
            if (first && first._obj !== 'error') {
                var id = Number(first.layerID !== undefined ? first.layerID : first.layerId);
                if (isFinite(id)) return id;
            }
        } catch (ignore) {}
        var domId = layerIdOf(readActiveLayer(document));
        return isFinite(domId) ? domId : NaN;
    }

    /** 取目标文档：优先 documentId；否则活动文档；绑定的文档已关闭则抛错。 */
    function resolveDocument(documentId) {
        var id = validPositiveId(documentId);
        if (isFinite(id)) {
            var bound = getDocumentById(id);
            if (!bound) throw new Error('生成时绑定的 Photoshop 文档已关闭');
            return bound;
        }
        var active = getActiveDocument();
        if (!active) throw new Error('没有可用的 Photoshop 文档');
        return active;
    }

    /** 确保目标文档是前台文档（batchPlay 的 layer 引用默认落在活动文档上）。 */
    async function ensureActiveDocument(document) {
        var host = requireAvailable();
        if (!document) throw new Error('目标文档不可用');
        var active = host.app.activeDocument;
        if (active && Number(active.id) === Number(document.id)) return document;
        await host.action.batchPlay([{
            _obj: 'select',
            _target: [{ _ref: 'document', _id: document.id }]
        }], { synchronousExecution: true });
        var current = host.app.activeDocument;
        if (!current || Number(current.id) !== Number(document.id)) {
            throw new Error('无法切换到目标 Photoshop 文档');
        }
        return document;
    }

    /** 确认 candidate 就是「包含 layerId 的新组」；读不出子层时返回 null 表示不确定。 */
    function confirmedGroup(document, candidate, layerId) {
        if (!candidate) return null;
        var candidateId = layerIdOf(candidate);
        if (!isFinite(candidateId) || Number(candidateId) === Number(layerId)) return null;
        if (groupContainsLayer(candidate, layerId)) return candidate;
        var fresh = findLayerById(document, candidateId);
        if (groupContainsLayer(fresh, layerId)) return fresh;
        var source = findLayerById(document, layerId);
        var parent = layerParentOf(source);
        if (parent && Number(layerIdOf(parent)) === candidateId) return candidate;
        return null;
    }

    /** 在顶层按「组名 + 包含该图层」找组（batchPlay 建组后活动层不可靠时兜底）。 */
    function findGroupContaining(document, name, layerId) {
        var roots;
        try { roots = collectionToArray(document.layers); } catch (ignore) { roots = []; }
        for (var i = 0; i < roots.length; i++) {
            var current = roots[i];
            if (!current) continue;
            if (String(current.name || '') !== String(name || '')) continue;
            if (groupContainsLayer(current, layerId)) return current;
        }
        return null;
    }

    /**
     * 删除顶层里「刚建的空组」（建组成功但移入失败时的清理）。
     * 只删「确认子层可读且为空」的组，读不出子层的一律不碰，避免误删/误伤。
     */
    async function removeEmptyGroupByName(document, name) {
        var roots;
        try { roots = collectionToArray(document.layers); } catch (ignore) { roots = []; }
        for (var i = 0; i < roots.length && i < 5; i++) {
            var current = roots[i];
            if (!current) continue;
            if (String(current.name || '') !== String(name || '')) continue;
            var children = childLayersMaybe(current);
            if (!children || children.length > 0) continue;
            var id = layerIdOf(current);
            if (!isFinite(id)) continue;
            try {
                if (typeof current.delete === 'function') { current.delete(); return true; }
            } catch (ignore) {}
            try {
                await requireAvailable().action.batchPlay([{
                    _obj: 'delete',
                    _target: [{ _ref: 'layer', _id: id }]
                }], { synchronousExecution: true });
                return true;
            } catch (ignore) {}
        }
        return false;
    }

    /**
     * 把已放好的普通图层包进一个新图层组，返回组对象（DOM Layer），组名 = name。
     *
     * 为什么优先 DOM：UXP 的 Document.createLayerGroup({ fromLayers }) 从 PS 22.5
     * 起就支持「建组的同时把指定图层放进去」，一次调用完成，不需要
     * Layer.move(..., PLACEINSIDE)。后者在 UXP 上存在版本差异，社区多次报告
     * 会抛 “Cannot read properties of undefined (reading 'id')”，不能作为主路径。
     *
     * DOM 不可用/失败时退回 batchPlay 一次事件：
     *   { _obj:'make', _target:[{_ref:'layerSection'}],
     *     from:{_ref:'layer',_id:图层id},
     *     using:{_obj:'layerSection', name:组名} }
     * make 的 from 直接带上图层，同样避开 Layer.move。
     *
     * 返回值保证：要么图层在新建组里，要么抛错（此时图层尽量保持原样，
     * 组若已建但为空会被删掉）。调用方（place-image.js）失败时按普通图层继续。
     */
    async function createLayerGroupContainingInModal(layer, name, documentId) {
        var host = requireAvailable();
        var layerId = layerIdOf(layer);
        if (!isFinite(layerId)) throw new Error('回贴图层 id 无效，无法建组');
        var groupName = name || 'Aurora Studio 回图';
        var targetDocument = resolveDocument(documentId);
        await ensureActiveDocument(targetDocument);

        var sourceLayer = findLayerById(targetDocument, layerId);
        if (!sourceLayer) throw new Error('回贴图层已不存在，无法建组');

        var parent = layerParentOf(sourceLayer);
        if (parent && isLayerGroupObject(parent) && isFinite(layerIdOf(parent))) return parent;

        var domError = null;
        if (typeof targetDocument.createLayerGroup === 'function') {
            var domCandidates = [[sourceLayer], sourceLayer];
            for (var dc = 0; dc < domCandidates.length; dc++) {
                try {
                    var domGroup = await targetDocument.createLayerGroup({
                        name: groupName,
                        fromLayers: domCandidates[dc]
                    });
                    var domConfirmed = confirmedGroup(targetDocument, domGroup, layerId);
                    if (domConfirmed) return domConfirmed;
                    var domChildren = childLayersMaybe(domGroup);
                    if (domChildren && domChildren.length === 0) {
                        await removeEmptyGroupByName(targetDocument, groupName);
                        domError = new Error('DOM 建组后图层未移入组');
                    } else if (domGroup && isFinite(layerIdOf(domGroup))) {
                        core().log('[ps-host] 建组后无法确认组内图层，按成功处理:', layerId);
                        return domGroup;
                    } else {
                        domError = new Error('DOM 建组未返回有效图层组');
                    }
                } catch (domFailure) {
                    domError = domFailure;
                }
            }
        }

        try {
            await host.action.batchPlay([{
                _obj: 'select',
                _target: [{ _ref: 'layer', _id: layerId }],
                makeVisible: false
            }], { synchronousExecution: true });
            var makeResult = await host.action.batchPlay([{
                _obj: 'make',
                _target: [{ _ref: 'layerSection' }],
                from: { _ref: 'layer', _id: layerId },
                using: { _obj: 'layerSection', name: groupName },
                _isCommand: true,
                _options: { dialogOptions: 'dontDisplay' }
            }], { synchronousExecution: true });
            checkBatchPlayErrors(makeResult, '创建图层组失败');
        } catch (makeError) {
            await removeEmptyGroupByName(targetDocument, groupName);
            throw new Error('创建回贴图层组失败：' + messageOf(makeError));
        }

        var activeId = await readActiveLayerId(targetDocument);
        var active = isFinite(activeId) ? findLayerById(targetDocument, activeId) : null;
        var group = confirmedGroup(targetDocument, active, layerId)
            || findGroupContaining(targetDocument, groupName, layerId);
        if (!group) {
            await removeEmptyGroupByName(targetDocument, groupName);
            var hint = domError ? '（DOM 失败：' + messageOf(domError) + '）' : '';
            throw new Error('创建回贴图层组失败：未确认图层已移入组' + hint);
        }
        return group;
    }

    function isLayerGroupObject(node) {
        if (!node) return false;
        try {
            var kind = node.kind;
            if (kind && typeof kind === 'object' && kind._value !== undefined) kind = kind._value;
            var kStr = String(kind || '').toLowerCase();
            if (kStr.indexOf('group') > -1 || kStr === 'layersection') return true;
            if (node.layers !== undefined && node.layers !== null) return true;
        } catch (ignore) {}
        return false;
    }

    /** 按 groupId（优先）或顶层 groupName 查找已存在的图层组。 */
    function findGroupByIdOrName(document, groupId, groupName) {
        if (!document) return null;
        var gid = validPositiveId(groupId);
        if (isFinite(gid)) {
            var byId = findLayerById(document, gid);
            if (byId && isLayerGroupObject(byId)) return byId;
        }
        var wantName = String(groupName || '').trim();
        if (!wantName) return null;
        var roots;
        try { roots = collectionToArray(document.layers); } catch (ignore) { roots = []; }
        for (var i = 0; i < roots.length; i++) {
            var cur = roots[i];
            if (!cur || !isLayerGroupObject(cur)) continue;
            if (String(cur.name || '').trim() === wantName) return cur;
        }
        return null;
    }

    /**
     * 把新回贴的普通图层移入已存在的图层组最顶部（兼容 PS 22–26 多种 DOM/batchPlay 路径）。
     * 成功返回目标组对象，失败抛错（由调用方降级为新建独立组）。
     */
    async function moveLayerIntoExistingGroupInModal(layer, targetGroupOrId, documentId) {
        var host = requireAvailable();
        var layerId = layerIdOf(layer);
        if (!isFinite(layerId)) throw new Error('回贴图层 id 无效');
        var targetDocument = resolveDocument(documentId);
        await ensureActiveDocument(targetDocument);

        var sourceLayer = findLayerById(targetDocument, layerId);
        if (!sourceLayer) throw new Error('回贴图层不存在');
        var group = (typeof targetGroupOrId === 'object' && targetGroupOrId)
            ? (findLayerById(targetDocument, layerIdOf(targetGroupOrId)) || targetGroupOrId)
            : findGroupByIdOrName(targetDocument, targetGroupOrId, '');
        if (!group || !isLayerGroupObject(group)) throw new Error('目标图层组不存在');

        var groupId = layerIdOf(group);
        if (confirmedGroup(targetDocument, group, layerId)) return group;

        var ep = host.constants && host.constants.ElementPlacement;
        var children = childLayers(group);
        var topChild = children.length > 0 ? children[0] : null;
        var lastErr = null;

        // 策略 1：若组内已有子层，用 DOM PLACEBEFORE 放到首个子层上方（规避空组 PLACEINSIDE 缺陷）
        if (topChild && typeof sourceLayer.move === 'function' && ep && ep.PLACEBEFORE !== undefined) {
            try {
                await sourceLayer.move(topChild, ep.PLACEBEFORE);
                var c1 = confirmedGroup(targetDocument, group, layerId);
                if (c1) return c1;
            } catch (err1) {
                lastErr = err1;
            }
        }

        // 策略 2：DOM moveAbove(topChild)
        if (topChild && typeof sourceLayer.moveAbove === 'function') {
            try {
                await sourceLayer.moveAbove(topChild);
                var c2 = confirmedGroup(targetDocument, group, layerId);
                if (c2) return c2;
            } catch (err2) {
                lastErr = err2;
            }
        }

        // 策略 3：DOM PLACEINSIDE
        if (typeof sourceLayer.move === 'function' && ep && ep.PLACEINSIDE !== undefined) {
            try {
                await sourceLayer.move(group, ep.PLACEINSIDE);
                var c3 = confirmedGroup(targetDocument, group, layerId);
                if (c3) return c3;
            } catch (err3) {
                lastErr = err3;
            }
        }

        // 策略 4：batchPlay 通过目标子层/组的 itemIndex 精确移入
        try {
            var refId = topChild ? layerIdOf(topChild) : groupId;
            var idxRes = await host.action.batchPlay([{
                _obj: 'get',
                _target: [{ _property: 'itemIndex' }, { _ref: 'layer', _id: refId }]
            }], { synchronousExecution: true });
            var targetIdx = idxRes && idxRes[0] && Number(idxRes[0].itemIndex);
            if (isFinite(targetIdx) && targetIdx >= 1) {
                // 当目标为组头且无子层时，组内位置为 targetIdx - 1；当目标为顶层子层时直接落在该子层位置
                var dstIdx = topChild ? targetIdx : Math.max(1, targetIdx - 1);
                await host.action.batchPlay([{
                    _obj: 'move',
                    _target: [{ _ref: 'layer', _id: layerId }],
                    to: { _ref: 'layer', _index: dstIdx },
                    adjustment: false,
                    version: 5
                }], { synchronousExecution: true });
                var c4 = confirmedGroup(targetDocument, group, layerId);
                if (c4) return c4;
            }
        } catch (err4) {
            lastErr = err4;
        }

        throw lastErr || new Error('无法将图层移入已有图层组');
    }

    async function createLayerGroupContaining(layer, name, documentId) {
        return runInModal(async function () {
            return createLayerGroupContainingInModal(layer, name, documentId);
        }, '创建回贴图层组');
    }

    /**
     * 读目标图层「是否有用户图层蒙版」。用于判断蒙版描述符是否真的生效。
     * 注意：Photoshop 对无蒙版的普通像素图层也会返回 userMaskEnabled: true，
     * 因此必须以 hasUserMask 为唯一权威字段，绝不能与 userMaskEnabled 做逻辑或！
     * 返回 true / false / null（null = 当前版本读不出来，不当作已存在）。
     */
    async function readUserMaskState(layerId) {
        var host = requireAvailable();
        var id = Number(layerId);
        if (!isFinite(id)) return null;
        try {
            var result = await host.action.batchPlay([{
                _obj: 'multiGet',
                _target: {
                    _ref: [
                        { _ref: 'layer', _id: id },
                        { _ref: 'document', _enum: 'ordinal', _value: 'targetEnum' }
                    ]
                },
                extendedReference: [['hasUserMask']],
                options: { failOnMissingProperty: false, failOnMissingElement: false }
            }], { synchronousExecution: true });
            var first = result && result[0];
            if (!first || first._obj === 'error') return null;
            if (typeof first.hasUserMask === 'boolean') return first.hasUserMask;
            return null;
        } catch (ignore) {
            return null;
        }
    }

    /**
     * 给普通图层（或图层组）添加「白色 reveal-all 图层蒙版」。
     *
     * 优先使用 Adobe 官方 ActionDescriptor：
     *   make { new: { _class: 'channel' }, at: channel(mask), using: userMaskEnabled(revealAll) }
     * 该写法在 PS 22–26 对普通像素图层直接生效，且**绝不破坏/修改文档当前的选区（marching ants）**！
     * 如遇极少数版本不接受再按顺序尝试兼容写法，并始终通过 readUserMaskState 校验结果。
     *
     * @returns {Promise<{masked:boolean, method:string, verified:boolean}>}
     */
    async function addRevealAllMaskInModal(target, documentId) {
        var host = requireAvailable();
        var targetId = layerIdOf(target);
        if (!isFinite(targetId)) throw new Error('蒙版目标图层 id 无效');

        var targetDocument = resolveDocument(documentId);
        await ensureActiveDocument(targetDocument);

        var alreadyMasked = await readUserMaskState(targetId);
        if (alreadyMasked === true) {
            return { masked: true, method: 'already-exists', verified: true };
        }

        try {
            await host.action.batchPlay([{
                _obj: 'select',
                _target: [{ _ref: 'layer', _id: targetId }],
                makeVisible: false
            }], { synchronousExecution: true });
        } catch (selectError) {
            throw new Error('无法选中回贴图层：' + messageOf(selectError));
        }
        var activeId = await readActiveLayerId(targetDocument);
        if (activeId !== targetId) {
            throw new Error('无法选中回贴图层，未添加蒙版');
        }

        var attempts = [
            {
                label: 'make-channel-mask-reveal-all',
                descriptor: {
                    _obj: 'make',
                    new: { _class: 'channel' },
                    at: { _ref: 'channel', _enum: 'channel', _value: 'mask' },
                    using: { _enum: 'userMaskEnabled', _value: 'revealAll' },
                    _options: { dialogOptions: 'dontDisplay' }
                }
            },
            {
                label: 'make-target-channel-mask-reveal-all',
                descriptor: {
                    _obj: 'make',
                    _target: [{ _ref: 'channel' }],
                    at: { _ref: 'channel', _enum: 'channel', _value: 'mask' },
                    using: { _enum: 'userMaskEnabled', _value: 'revealAll' },
                    _options: { dialogOptions: 'dontDisplay' }
                }
            },
            {
                label: 'set-channel-selection-reveal-all',
                descriptor: {
                    _obj: 'set',
                    _target: [{ _ref: 'channel', _property: 'selection' }],
                    to: {
                        _obj: 'channel',
                        userMask: { _enum: 'userMask', _value: 'revealAll' }
                    },
                    _options: { dialogOptions: 'dontDisplay' }
                }
            }
        ];

        var lastError = null;
        for (var i = 0; i < attempts.length; i++) {
            try {
                var result = await host.action.batchPlay([attempts[i].descriptor], {
                    synchronousExecution: true
                });
                checkBatchPlayErrors(result, '添加图层蒙版失败');
                var hasMask = await readUserMaskState(targetId);
                if (hasMask === false) {
                    lastError = new Error('蒙版描述符被接受但未生成蒙版（' + attempts[i].label + '）');
                    continue;
                }
                return {
                    masked: true,
                    method: attempts[i].label,
                    verified: hasMask === true
                };
            } catch (attemptError) {
                lastError = attemptError;
            }
        }
        throw lastError || new Error('无法给回贴图层添加蒙版');
    }

    async function addRevealAllMask(target, documentId) {
        return runInModal(async function () {
            return addRevealAllMaskInModal(target, documentId);
        }, '添加回贴图层蒙版');
    }

    /** 删掉指定图层上的用户蒙版（回退用，失败静默）。 */
    async function deleteUserMaskOnLayer(host, layerId) {
        var id = Number(layerId);
        if (!host || !isFinite(id)) return false;
        try {
            await host.action.batchPlay([{
                _obj: 'select',
                _target: [{ _ref: 'layer', _id: id }],
                makeVisible: false
            }], { synchronousExecution: true });
            var result = await host.action.batchPlay([{
                _obj: 'delete',
                _target: [{ _ref: 'channel', _enum: 'channel', _value: 'mask' }],
                _options: { dialogOptions: 'dontDisplay' }
            }], { synchronousExecution: true });
            checkBatchPlayErrors(result, '删除图层蒙版失败');
            return true;
        } catch (ignore) {
            return false;
        }
    }

    /**
     * 回退：把已经放进组里的图层还原成普通图层。
     *
     * 做法：选中组 → 取消图层编组（子层提升到组原来的位置）；若组上有蒙版
     * 导致第一次失败，先删蒙版再重试一次。最后校验图层确实不在该组里。
     * 全程不抛错，返回是否回退成功（失败时调用方只能保留现状+记日志）。
     */
    async function ungroupPlacedLayer(layer, group, documentId) {
        var layerId = layerIdOf(layer);
        var groupId = layerIdOf(group);
        if (!isFinite(groupId)) return false;
        try {
            return await runInModal(async function () {
                var host = requireAvailable();
                var targetDocument = resolveDocument(documentId);
                await ensureActiveDocument(targetDocument);

                async function tryUngroup() {
                    await host.action.batchPlay([{
                        _obj: 'select',
                        _target: [{ _ref: 'layer', _id: groupId }],
                        makeVisible: false
                    }], { synchronousExecution: true });
                    var result = await host.action.batchPlay([{
                        _obj: 'ungroupLayersEvent',
                        _target: [{ _ref: 'layer', _id: groupId }],
                        _options: { dialogOptions: 'dontDisplay' }
                    }], { synchronousExecution: true });
                    checkBatchPlayErrors(result, '取消图层编组失败');
                }

                try {
                    await tryUngroup();
                } catch (firstError) {
                    await deleteUserMaskOnLayer(host, groupId);
                    try {
                        await tryUngroup();
                    } catch (retryError) {
                        core().log('[ps-host] 取消图层编组重试失败:', retryError);
                    }
                }

                // 校验：图层不在该组里了
                var freshLayer = findLayerById(targetDocument, layerId);
                var parent = layerParentOf(freshLayer);
                if (parent && Number(layerIdOf(parent)) === groupId) return false;
                // 组若还在（且为空）就顺手删掉
                var groupStill = findLayerById(targetDocument, groupId);
                if (groupStill) {
                    await removeEmptyGroupByName(targetDocument, String(groupStill.name || ''));
                }
                return true;
            }, '回退回贴图层组');
        } catch (error) {
            core().log('[ps-host] 回贴图层组回退失败，保留图层组:', error);
            return false;
        }
    }

    /* ---------------- 临时文件 / 置入 ---------------- */

    /**
     * 直接打开桌面端落盘的本地无损二进制图像文件（0 Base64 传输、0 UXP atob 解码开销、8K 极致保真）。
     * 若当前 UXP 环境不支持 getEntryWithUrl 或路径受限，抛出 LOCAL_FILE_UNAVAILABLE 由桌面端无缝回退 Base64。
     */
    async function openLocalFileForPlace(filePathOrUrl, meta) {
        var host = requireAvailable();
        var fs = host.uxp && host.uxp.storage && host.uxp.storage.localFileSystem;
        if (!fs || typeof fs.getEntryWithUrl !== 'function') {
            throw new Error('LOCAL_FILE_UNAVAILABLE: UXP 不支持 getEntryWithUrl');
        }
        var raw = String(filePathOrUrl || '').trim();
        if (!raw) throw new Error('LOCAL_FILE_UNAVAILABLE: 本地文件路径为空');

        var candidates = [];
        if (/^file:/i.test(raw)) {
            candidates.push(raw);
            // Windows 兼容：部分 UXP 版本偏爱 file:/C:/... 而非 file:///C:/...
            if (/^file:\/\/\/[A-Za-z]:/i.test(raw)) {
                candidates.push(raw.replace(/^file:\/\/\//i, 'file:/'));
            }
        } else {
            var norm = raw.replace(/\\/g, '/');
            candidates.push((norm.charAt(0) === '/' ? 'file://' : 'file:///') + encodeURI(norm));
            candidates.push((norm.charAt(0) === '/' ? 'file://' : 'file:/') + encodeURI(norm));
            candidates.push(raw);
        }

        var entry = null;
        var lastErr = null;
        for (var ci = 0; ci < candidates.length; ci++) {
            try {
                var got = await fs.getEntryWithUrl(candidates[ci]);
                if (got && got.isFile) {
                    entry = got;
                    break;
                }
            } catch (err) {
                lastErr = err;
            }
        }
        if (!entry) {
            throw new Error('LOCAL_FILE_UNAVAILABLE: ' + (lastErr && lastErr.message ? lastErr.message : '无法打开本地文件'));
        }

        var info = meta || {};
        var size = (Number(info.width) > 0 && Number(info.height) > 0)
            ? { width: Number(info.width), height: Number(info.height) }
            : null;
        var mimeType = String(info.mimeType || '').toLowerCase();
        var ext = mimeType.indexOf('jpeg') > -1 ? 'jpg'
            : mimeType.indexOf('webp') > -1 ? 'webp'
            : mimeType.indexOf('gif') > -1 ? 'gif' : 'png';

        // 验证可生成 sessionToken，避免进 modal 后才失败
        var tokenProbe = '';
        try {
            tokenProbe = fs.createSessionToken(entry);
        } catch (tokErr) {
            throw new Error('LOCAL_FILE_UNAVAILABLE: 无法创建文件会话令牌 - ' + (tokErr && tokErr.message ? tokErr.message : tokErr));
        }
        if (!tokenProbe) {
            throw new Error('LOCAL_FILE_UNAVAILABLE: 文件会话令牌为空');
        }

        return {
            file: entry,
            ext: ext,
            mimeType: mimeType || 'image/png',
            size: size,
            directFile: true,
            sessionToken: function () { return fs.createSessionToken(entry); },
            cleanup: async function () { /* 临时文件由桌面端主进程在 RPC 结束后统一清理 */ }
        };
    }

    /** 把 data URL 写入 UXP 临时目录（单次解码同时读出图片尺寸），返回 { file, ext, size, sessionToken(), cleanup() }。 */
    async function writeTempFileFromDataUrl(dataUrl, prefix) {
        var host = requireAvailable();
        var parts = core().dataUrlToParts(dataUrl);
        if (!parts) throw new Error('不是有效的 Base64 图像数据');
        if (!host.uxp || !host.uxp.storage) throw new Error('UXP storage 不可用');
        var bytes = core().base64ToUint8Array(parts.base64);
        // 严格按字节魔数决定真实 MIME 与文件扩展名，彻底杜绝 JPEG/WebP 写成 .png 导致 placeEvent 解析失败
        var realMime = (typeof core().detectImageMimeType === 'function')
            ? core().detectImageMimeType(bytes)
            : parts.mimeType;
        var ext = realMime.indexOf('jpeg') > -1 ? 'jpg'
            : realMime.indexOf('webp') > -1 ? 'webp'
            : realMime.indexOf('gif') > -1 ? 'gif' : 'png';
        var size = getImageSizeFromBytes(bytes);
        var safePrefix = String(prefix || 'aurora').replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 36) || 'aurora';
        var fs = host.uxp.storage.localFileSystem;
        var folder = await fs.getTemporaryFolder();
        var file = await folder.createFile(
            safePrefix + '_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7) + '.' + ext,
            { overwrite: true }
        );
        var binary = host.uxp.storage.formats && host.uxp.storage.formats.binary;
        await file.write(bytes, binary ? { format: binary } : undefined);
        return {
            file: file,
            ext: ext,
            mimeType: realMime,
            size: size,
            sessionToken: function () { return fs.createSessionToken(file); },
            cleanup: async function () { try { await file.delete(); } catch (ignore) {} }
        };
    }

    /** 用 placeEvent 把一个本地文件置入当前文档（不缩放）。 */
    async function placeFile(fileToken) {
        var host = requireAvailable();
        await host.action.batchPlay([{
            _obj: 'placeEvent',
            null: { _path: fileToken, _kind: 'local' },
            linked: false,
            freeTransformCenterState: { _enum: 'quadCenterState', _value: 'QCSAverage' },
            offset: {
                _obj: 'offset',
                horizontal: { _unit: 'pixelsUnit', _value: 0 },
                vertical: { _unit: 'pixelsUnit', _value: 0 }
            }
        }], { synchronousExecution: true });
    }

    /** 读取指定图层 id（或当前活动图层）的实际像素边界（自动换算标尺/DPI 单位）。 */
    async function readLayerBoundsById(layerId, doc) {
        var host = requireAvailable();
        var targetDoc = doc || (host.app && host.app.activeDocument);
        var id = Number(layerId);
        var layerRef = isFinite(id)
            ? { _ref: 'layer', _id: id }
            : { _ref: 'layer', _enum: 'ordinal', _value: 'targetEnum' };
        var result = await host.action.batchPlay([{
            _obj: 'get',
            _target: [{ _property: 'boundsNoEffects' }, layerRef]
        }], { synchronousExecution: true });
        var raw = result && result[0] && (result[0].boundsNoEffects || result[0].bounds);
        if (!raw) throw new Error('无法读取置入图层范围');
        var dpi = getDocumentResolution(targetDoc);
        var docW = targetDoc ? core().toNumber(targetDoc.width) : NaN;
        var docH = targetDoc ? core().toNumber(targetDoc.height) : NaN;
        var left = unitToPixels(raw.left, dpi, docW) || 0;
        var top = unitToPixels(raw.top, dpi, docH) || 0;
        var right = unitToPixels(raw.right, dpi, docW) || 0;
        var bottom = unitToPixels(raw.bottom, dpi, docH) || 0;
        return { left: left, top: top, right: right, bottom: bottom, width: right - left, height: bottom - top };
    }

    /** 读取当前活动图层的实际边界。 */
    async function readActiveLayerBoundsRaw() {
        return readLayerBoundsById(NaN, state.app && state.app.activeDocument);
    }

    /** 把指定图层提升到文档根级最顶层（确保绝不嵌在上一个图层组内或被旧组蒙版裁切）。 */
    async function moveLayerToTopFront(layerId) {
        var host = requireAvailable();
        var id = Number(layerId);
        var layerRef = isFinite(id)
            ? { _ref: 'layer', _id: id }
            : { _ref: 'layer', _enum: 'ordinal', _value: 'targetEnum' };
        await host.action.batchPlay([{
            _obj: 'move',
            _target: [layerRef],
            to: { _ref: 'layer', _enum: 'ordinal', _value: 'front' },
            adjustment: false,
            version: 5
        }], { synchronousExecution: true });
    }

    /**
     * 在 modal 内暂时挂起当前文档选区（保存到临时 Alpha 通道并取消蚂蚁线），
     * 防止 placeEvent / transform / move / rasterizeLayer 期间因活动选区导致像素被裁切错位。
     * 结束后务必配合 restoreDocumentSelection 完整还原用户选区。
     */
    async function suspendDocumentSelection(targetDocument) {
        var host = requireAvailable();
        var doc = targetDocument || (host.app && host.app.activeDocument);
        if (!doc) return null;

        var savedBounds = null;
        try {
            var domBounds = doc.selection && doc.selection.bounds;
            if (domBounds) {
                savedBounds = normalizeBounds({
                    left: domBounds.left, top: domBounds.top,
                    right: domBounds.right, bottom: domBounds.bottom
                }, doc);
            }
        } catch (ignore) {}
        if (!savedBounds) {
            try {
                var selRes = await host.action.batchPlay([{
                    _obj: 'get',
                    _target: [{ _property: 'bounds' }, { _ref: 'selection' }]
                }], { synchronousExecution: true });
                var first = selRes && selRes[0];
                var raw = first && (first.bounds || first.selectionBounds || first);
                if (raw) {
                    savedBounds = normalizeBounds({
                        left: raw.left, top: raw.top, right: raw.right, bottom: raw.bottom
                    }, doc);
                }
            } catch (ignore) {}
        }
        if (!savedBounds) return null;

        var channelName = '__aurora_sel_' + Date.now();
        var savedToChannel = false;
        try {
            var dupRes = await host.action.batchPlay([{
                _obj: 'duplicate',
                _target: [{ _ref: 'channel', _property: 'selection' }],
                name: channelName
            }], { synchronousExecution: true });
            checkBatchPlayErrors(dupRes, '保存临时选区通道失败');
            savedToChannel = true;
        } catch (dupErr) {
            try {
                if (doc.selection && typeof doc.selection.save === 'function') {
                    await doc.selection.save(channelName);
                    savedToChannel = true;
                }
            } catch (ignore) {}
        }

        // 取消当前蚂蚁线选区，保证后续缩放、移动与栅格化作用于完整图层
        try {
            await host.action.batchPlay([{
                _obj: 'set',
                _target: [{ _ref: 'channel', _property: 'selection' }],
                to: { _enum: 'ordinal', _value: 'none' }
            }], { synchronousExecution: true });
        } catch (ignore) {}

        return {
            channelName: savedToChannel ? channelName : '',
            bounds: savedBounds
        };
    }

    /** 还原由 suspendDocumentSelection 暂存的选区并清理临时通道。 */
    async function restoreDocumentSelection(targetDocument, saved) {
        if (!saved) return;
        var host = requireAvailable();
        if (targetDocument) {
            try { await ensureActiveDocument(targetDocument); } catch (ignore) {}
        }
        var restored = false;
        if (saved.channelName) {
            try {
                var loadRes = await host.action.batchPlay([{
                    _obj: 'set',
                    _target: [{ _ref: 'channel', _property: 'selection' }],
                    to: {
                        _ref: [
                            { _ref: 'channel', _name: saved.channelName },
                            { _ref: 'document', _enum: 'ordinal', _value: 'targetEnum' }
                        ]
                    }
                }], { synchronousExecution: true });
                checkBatchPlayErrors(loadRes, '还原选区失败');
                restored = true;
            } catch (ignore) {}
            try {
                await host.action.batchPlay([{
                    _obj: 'delete',
                    _target: [{ _ref: 'channel', _name: saved.channelName }]
                }], { synchronousExecution: true });
            } catch (ignore) {}
        }
        // 若临时通道未能还原，按原始像素矩形兜底恢复选区
        if (!restored && saved.bounds) {
            try {
                await host.action.batchPlay([{
                    _obj: 'set',
                    _target: [{ _ref: 'channel', _property: 'selection' }],
                    to: {
                        _obj: 'rectangle',
                        top: { _unit: 'pixelsUnit', _value: saved.bounds.top },
                        left: { _unit: 'pixelsUnit', _value: saved.bounds.left },
                        bottom: { _unit: 'pixelsUnit', _value: saved.bounds.bottom },
                        right: { _unit: 'pixelsUnit', _value: saved.bounds.right }
                    }
                }], { synchronousExecution: true });
            } catch (ignore) {}
        }
    }

    function isSmartObjectLayer(layer) {
        if (!layer) return false;
        try {
            var kind = layer.kind;
            if (kind && typeof kind === 'object' && kind._value !== undefined) kind = kind._value;
            var s = String(kind || '').toLowerCase();
            return s.indexOf('smartobject') > -1 || s.indexOf('smart_object') > -1;
        } catch (ignore) {
            return false;
        }
    }

    async function rasterizeLayerById(layerId, targetDocument) {
        var host = requireAvailable();
        var id = Number(layerId);
        var doc = targetDocument || (host.app && host.app.activeDocument) || null;
        if (doc) await ensureActiveDocument(doc);

        function currentLayer() {
            if (doc && isFinite(id)) {
                var found = findLayerById(doc, id);
                if (found) return found;
            }
            return readActiveLayer(doc);
        }

        async function selectTarget() {
            if (!isFinite(id)) return;
            await host.action.batchPlay([{
                _obj: 'select',
                _target: [{ _ref: 'layer', _id: id }],
                makeVisible: false
            }], { synchronousExecution: true });
        }

        await selectTarget();
        var lyr = currentLayer();
        if (lyr && !isSmartObjectLayer(lyr)) {
            var k0 = lyr.kind;
            if (k0 && typeof k0 === 'object' && k0._value !== undefined) k0 = k0._value;
            var ks = String(k0 || '').toLowerCase();
            if (ks === 'normal' || ks === 'pixel') return lyr;
        }

        var lastErr = null;
        // 策略 1：先选中图层再以 targetEnum 执行 rasterizeLayer（PS 动作不接受直接传 _id，原版 targetEnum 写法最稳）
        var descriptors = [
            {
                _obj: 'rasterizeLayer',
                _target: [{ _ref: 'layer', _enum: 'ordinal', _value: 'targetEnum' }]
            },
            {
                _obj: 'rasterizeLayer',
                _target: [{ _ref: 'layer', _enum: 'ordinal', _value: 'targetEnum' }],
                what: { _enum: 'rasterizeItem', _value: 'placed' }
            }
        ];
        for (var di = 0; di < descriptors.length; di++) {
            try {
                await selectTarget();
                var res = await host.action.batchPlay([descriptors[di]], { synchronousExecution: true });
                checkBatchPlayErrors(res, '栅格化图层失败');
                var check1 = currentLayer();
                if (!check1 || !isSmartObjectLayer(check1)) return check1 || lyr;
            } catch (e1) {
                lastErr = e1;
            }
        }

        // 策略 2：DOM layer.rasterize(...) 兜底
        lyr = currentLayer();
        if (lyr && typeof lyr.rasterize === 'function') {
            var rt = host.constants && host.constants.RasterizeType;
            var modes = [];
            if (rt && rt.ENTIRELAYER !== undefined) modes.push(rt.ENTIRELAYER);
            if (rt && rt.CONTENTS !== undefined) modes.push(rt.CONTENTS);
            modes.push('entire');
            for (var mi = 0; mi < modes.length; mi++) {
                try {
                    await lyr.rasterize(modes[mi]);
                    var check2 = currentLayer();
                    if (!check2 || !isSmartObjectLayer(check2)) return check2 || lyr;
                } catch (e2) {
                    lastErr = e2;
                }
            }
        }

        if (lastErr) {
            core().log('[ps-host] rasterizeLayerById 所有策略未完全确认:', lastErr);
        }
        return currentLayer() || lyr;
    }

    async function rasterizeActiveLayer() {
        return rasterizeLayerById(NaN);
    }

    /** 打开一个临时文件为文档（生成结果另开画布时用）。 */
    async function openFileAsDocument(file) {
        var host = requireAvailable();
        return runInModal(async function () {
            return host.app.open(file);
        }, '打开 AI 生成图像');
    }

    /* ---------------- 图层包：按 manifest 建层 + 导出 PSD ---------------- */

    var BLEND_MODE_MAP = {
        normal: 'normal', passThrough: 'passThrough', passthrough: 'passThrough',
        multiply: 'multiply', screen: 'screen', overlay: 'overlay',
        softlight: 'softLight', soft_light: 'softLight', hardlight: 'hardLight', hard_light: 'hardLight',
        darken: 'darken', lighten: 'lighten', colordodge: 'colorDodge', color_dodge: 'colorDodge',
        colorburn: 'colorBurn', color_burn: 'colorBurn', linearburn: 'linearBurn',
        lineardodge: 'linearDodge', linear_dodge: 'linearDodge',
        difference: 'difference', exclusion: 'exclusion', hue: 'hue', saturation: 'saturation',
        color: 'color', luminosity: 'luminosity', vividlight: 'vividLight', vivid_light: 'vividLight',
        linearlight: 'linearLight', linear_light: 'linearLight', pinlight: 'pinLight', pin_light: 'pinLight',
        hardmix: 'hardMix', hard_mix: 'hardMix', dissolve: 'dissolve',
        darkercolor: 'darkerColor', lightercolor: 'lighterColor',
        add: 'linearDodge', subtract: 'blendSubtract', divide: 'blendDivide'
    };

    function normalizeBlendMode(mode) {
        var raw = String(mode || 'normal').trim().replace(/[\s_-]+/g, '').toLowerCase();
        if (!raw) return 'normal';
        return BLEND_MODE_MAP[raw] || BLEND_MODE_MAP[String(mode || '').trim().toLowerCase()] || 'normal';
    }

    function normalizeOpacity(value) {
        var n = Number(value);
        if (!isFinite(n)) return 100;
        if (n > 0 && n <= 1) n = n * 100;
        return Math.max(0, Math.min(100, Math.round(n * 100) / 100));
    }

    function fileTokenFromLocalPath(filePathOrUrl, meta) {
        var host = requireAvailable();
        var fs = host.uxp && host.uxp.storage && host.uxp.storage.localFileSystem;
        if (!fs || typeof fs.getEntryWithUrl !== 'function') return Promise.reject(new Error('UXP 不支持本地文件读取'));
        var raw = String(filePathOrUrl || '').trim();
        if (!raw) return Promise.reject(new Error('图层文件路径为空'));
        var candidates = [];
        if (/^file:/i.test(raw)) {
            candidates.push(raw);
            if (/^file:\/\/\/[A-Za-z]:/i.test(raw)) candidates.push(raw.replace(/^file:\/\/\//i, 'file:/'));
        } else {
            var norm = raw.replace(/\\/g, '/');
            candidates.push((norm.charAt(0) === '/' ? 'file://' : 'file:///') + encodeURI(norm));
            candidates.push((norm.charAt(0) === '/' ? 'file://' : 'file:/') + encodeURI(norm));
            candidates.push(raw);
        }
        var idx = 0;
        var lastErr = null;
        function attempt() {
            if (idx >= candidates.length) return Promise.reject(lastErr || new Error('无法打开本地图层文件：' + raw));
            var url = candidates[idx++];
            return Promise.resolve().then(function () { return fs.getEntryWithUrl(url); }).then(function (entry) {
                if (!entry || !entry.isFile) throw new Error('不是有效文件');
                return { entry: entry, token: fs.createSessionToken(entry), meta: meta || {} };
            }).catch(function (err) { lastErr = err; return attempt(); });
        }
        return attempt();
    }

    async function selectLayerByIdInModal(layerId) {
        var host = requireAvailable();
        await host.action.batchPlay([{
            _obj: 'select',
            _target: [{ _ref: 'layer', _id: Number(layerId) }],
            makeVisible: false
        }], { synchronousExecution: true });
    }

    async function applyLayerPropsInModal(layerId, node) {
        var host = requireAvailable();
        var id = Number(layerId);
        if (!isFinite(id)) return;
        var blend = normalizeBlendMode(node && node.blendMode);
        var opacity = normalizeOpacity(node && node.opacity != null ? node.opacity : 100);
        await host.action.batchPlay([{
            _obj: 'set',
            _target: [{ _ref: 'layer', _id: id }],
            to: {
                _obj: 'layer',
                mode: { _enum: 'blendMode', _value: blend },
                opacity: { _unit: 'percentUnit', _value: opacity }
            }
        }], { synchronousExecution: true });
        if (node && node.visible === false) {
            await host.action.batchPlay([{
                _obj: 'set',
                _target: [{ _ref: 'layer', _id: id }],
                to: { _obj: 'layer', visible: false }
            }], { synchronousExecution: true });
        }
    }

    async function positionLayerInModal(layerId, doc, targetX, targetY) {
        var host = requireAvailable();
        var bounds = await readLayerBoundsById(layerId, doc);
        var dx = Number(targetX) - bounds.left;
        var dy = Number(targetY) - bounds.top;
        if (Math.abs(dx) > 0.2 || Math.abs(dy) > 0.2) {
            await host.action.batchPlay([{
                _obj: 'move',
                _target: [{ _ref: 'layer', _id: Number(layerId) }],
                to: {
                    _obj: 'offset',
                    horizontal: { _unit: 'pixelsUnit', _value: dx },
                    vertical: { _unit: 'pixelsUnit', _value: dy }
                }
            }], { synchronousExecution: true });
        }
        return { dx: dx, dy: dy, bounds: bounds };
    }

    async function createGroupInModal(doc, name) {
        var host = requireAvailable();
        var groupName = String(name || '图层组').slice(0, 200);
        if (typeof doc.createLayerGroup === 'function') {
            try {
                var g = await doc.createLayerGroup({ name: groupName });
                if (g && isFinite(Number(g.id))) {
                    await selectLayerByIdInModal(g.id);
                    return g;
                }
            } catch (ignore) {}
        }
        var res = await host.action.batchPlay([{
            _obj: 'make',
            _target: [{ _ref: 'layerSection' }],
            using: { _obj: 'layerSection', name: groupName }
        }], { synchronousExecution: true });
        checkBatchPlayErrors(res, '创建图层组失败');
        var gid = layerIdOf(res && res[0]);
        if (!isFinite(gid)) gid = await readActiveLayerId(doc);
        var grp = isFinite(gid) ? findLayerById(doc, gid) : null;
        if (!grp) throw new Error('创建图层组后找不到组：' + groupName);
        await selectLayerByIdInModal(gid);
        return grp;
    }

    async function placePackLeafInModal(doc, node, parentGroup, stats) {
        var host = requireAvailable();
        var fileInfo = await fileTokenFromLocalPath(node.filePath || node.fileUrl, node);
        try { await host.action.batchPlay([{ _obj: 'deselect', _target: [{ _ref: 'document', _id: doc.id }], _isCommand: true }], { synchronousExecution: true }); } catch (ignore) {}
        var beforeId = await readActiveLayerId(doc);
        var placeRes = await host.action.batchPlay([{
            _obj: 'placeEvent',
            null: { _path: fileInfo.token, _kind: 'local' },
            linked: false,
            freeTransformCenterState: { _enum: 'quadCenterState', _value: 'QCSAverage' },
            offset: {
                _obj: 'offset',
                horizontal: { _unit: 'pixelsUnit', _value: 0 },
                vertical: { _unit: 'pixelsUnit', _value: 0 }
            }
        }], { synchronousExecution: true });
        checkBatchPlayErrors(placeRes, '置入图层失败：' + (node.name || ''));
        var layerId = await readActiveLayerId(doc);
        if (!isFinite(layerId) || layerId === beforeId) {
            var after = await readActiveLayerId(doc);
            if (isFinite(after)) layerId = after;
        }
        if (!isFinite(layerId)) throw new Error('置入后无法取得图层 ID：' + (node.name || ''));
        await selectLayerByIdInModal(layerId);

        var layer = findLayerById(doc, layerId);
        if (layer) {
            try { layer.name = String(node.name || ('图层' + (stats.count + 1))).slice(0, 200); } catch (ignore) {}
        }
        if (node.rasterize !== false) {
            try { await rasterizeLayerById(layerId, doc); } catch (ignore) {}
            try {
                var refreshed = await readActiveLayerId(doc);
                if (isFinite(refreshed) && refreshed > 0) layerId = refreshed;
            } catch (ignore) {}
            try { await selectLayerByIdInModal(layerId); } catch (ignore) {}
        }
        var px = Number(node.x != null ? node.x : (node.left != null ? node.left : 0));
        var py = Number(node.y != null ? node.y : (node.top != null ? node.top : 0));
        if (!isFinite(px)) px = 0;
        if (!isFinite(py)) py = 0;
        await positionLayerInModal(layerId, doc, px, py);

        await applyLayerPropsInModal(layerId, node);
        if (parentGroup) {
            var grp = (typeof parentGroup === 'number') ? findLayerById(doc, parentGroup) : (parentGroup.group || parentGroup);
            if (grp) {
                try { await moveLayerIntoExistingGroupInModal({ id: layerId }, grp, doc.id); }
                catch (moveErr) {
                    core().log('[ps-host] 图层移入分组失败:', node.name, moveErr && moveErr.message);
                }
            }
        }
        stats.count += 1;
        stats.placed.push({
            name: node.name || '', id: layerId, x: px, y: py,
            visible: node.visible !== false, opacity: normalizeOpacity(node.opacity),
            blendMode: normalizeBlendMode(node.blendMode), grouped: !!parentGroup
        });
        return layerId;
    }

    async function buildNodeTreeInModal(doc, nodes, parentGroup, stats) {
        var list = Array.isArray(nodes) ? nodes : [];
        for (var i = 0; i < list.length; i++) {
            var node = list[i] || {};
            var isGroup = node.type === 'group' || node.isGroup === true || Array.isArray(node.children);
            if (isGroup) {
                var grp = await createGroupInModal(doc, node.name || ('图层组' + (i + 1)));
                stats.groups += 1;
                var gid = Number(grp.id);
                await buildNodeTreeInModal(doc, node.children || [], { id: gid, group: grp }, stats);
                grp = findLayerById(doc, gid) || grp;
                await applyLayerPropsInModal(gid, node);
                if (parentGroup) {
                    var pg = (typeof parentGroup === 'number') ? findLayerById(doc, parentGroup) : (parentGroup.group || parentGroup);
                    if (pg) {
                        try { await moveLayerIntoExistingGroupInModal({ id: gid }, pg, doc.id); } catch (ignore) {}
                        try { await selectLayerByIdInModal(pg.id || gid); } catch (ignore) {}
                    }
                }
            } else if (node.filePath || node.fileUrl) {
                await placePackLeafInModal(doc, node, parentGroup, stats);
            }
        }
    }

    async function buildLayerPackInModal(manifest) {
        var host = requireAvailable();
        var m = manifest || {};
        var width = Math.max(1, Math.round(Number(m.width) || 0));
        var height = Math.max(1, Math.round(Number(m.height) || 0));
        if (!width || !height) throw new Error('layer_pack.json 缺少有效的画布 width/height');
        var resolution = Number(m.resolution) > 0 ? Number(m.resolution) : 72;
        var docName = String(m.name || '图层包').slice(0, 160) || '图层包';
        var NewMode = host.constants && host.constants.NewDocumentMode ? host.constants.NewDocumentMode.RGB : 'RGB';
        var Fill = host.constants && host.constants.DocumentFill ? host.constants.DocumentFill.TRANSPARENT : 'TRANSPARENT';
        var doc = null;
        try {
            doc = await host.app.documents.add(width, height, resolution, docName, NewMode, Fill);
        } catch (addErr) {
            doc = await host.app.documents.add({
                width: width, height: height, resolution: resolution,
                name: docName, mode: NewMode, fill: Fill
            });
        }
        if (!doc) throw new Error('Photoshop 未能创建新文档');
        await host.action.batchPlay([{ _obj: 'select', _target: [{ _ref: 'document', _id: doc.id }] }], { synchronousExecution: true });
        var stats = { count: 0, groups: 0, placed: [] };
        await buildNodeTreeInModal(doc, m.layers || m.children || [], null, stats);
        try { await host.action.batchPlay([{ _obj: 'deselect', _target: [{ _ref: 'document', _id: doc.id }], _isCommand: true }], { synchronousExecution: true }); } catch (ignore) {}
        return {
            ok: true,
            docId: Number(doc.id),
            name: doc.name || docName,
            width: width,
            height: height,
            resolution: resolution,
            layerCount: stats.count,
            groupCount: stats.groups,
            placed: stats.placed
        };
    }

    async function buildLayerPack(manifest) {
        return runInModal(async function () { return buildLayerPackInModal(manifest); }, '导入图层包并建立分层');
    }

    async function saveDocumentAsPsdInModal(documentId, outPath) {
        var host = requireAvailable();
        var doc = resolveDocument(documentId);
        if (!doc) throw new Error('找不到要导出的 Photoshop 文档');
        await ensureActiveDocument(doc);
        var raw = String(outPath || '').trim();
        if (!raw) throw new Error('导出 PSD 路径为空');
        var fsApi = host.uxp && host.uxp.storage && host.uxp.storage.localFileSystem;
        var entry = null;
        try {
            var norm = raw.replace(/\\/g, '/');
            entry = await fsApi.getEntryWithUrl((norm.charAt(0) === '/' ? 'file://' : 'file:///') + encodeURI(norm));
        } catch (ignore) { entry = null; }
        var saved = false;
        var lastError = null;
        if (entry && typeof doc.saveAs === 'function') {
            try {
                await doc.saveAs(entry, { embedColorProfile: true, layers: true, annotations: false, alphaChannels: true });
                saved = true;
            } catch (err1) { lastError = err1; }
        }
        if (!saved) {
            try {
                var token = entry && fsApi && typeof fsApi.createSessionToken === 'function' ? fsApi.createSessionToken(entry) : '';
                var inTarget = token ? { _path: token, _kind: 'local' } : { _path: raw, _kind: 'local' };
                var res = await host.action.batchPlay([{
                    _obj: 'save',
                    _target: [{ _ref: 'document', _id: doc.id }],
                    as: { _obj: 'photoshopSaveOptions', annotations: false, embedColorProfile: true, layers: true, alphaChannels: true },
                    in: inTarget,
                    copying: false,
                    lowerCase: true
                }], { synchronousExecution: true });
                checkBatchPlayErrors(res, '保存 PSD 失败');
                saved = true;
            } catch (err2) { lastError = err2; }
        }
        if (!saved) throw new Error('PSD 导出失败：' + messageOf(lastError || '未知错误'));
        return { ok: true, path: raw, docId: Number(doc.id), name: doc.name || '' };
    }

    async function exportDocumentPsd(documentId, outPath) {
        return runInModal(async function () {
            return saveDocumentAsPsdInModal(documentId, outPath);
        }, '导出 PSD');
    }

    /* ---------------- 纯几何 ---------------- */

    /** 双线性缩放 RGBA。 */
    function resizeRgba(sourceImageData, targetWidth, targetHeight) {
        var sourceWidth = Math.max(1, Number(sourceImageData && sourceImageData.width) || 1);
        var sourceHeight = Math.max(1, Number(sourceImageData && sourceImageData.height) || 1);
        var width = Math.max(1, Math.round(targetWidth));
        var height = Math.max(1, Math.round(targetHeight));
        if (sourceWidth === width && sourceHeight === height) return sourceImageData;
        var source = sourceImageData.data;
        var output = new Uint8ClampedArray(width * height * 4);
        var xScale = sourceWidth / width;
        var yScale = sourceHeight / height;
        for (var y = 0; y < height; y++) {
            var sy = Math.max(0, Math.min(sourceHeight - 1, (y + 0.5) * yScale - 0.5));
            var y0 = Math.floor(sy);
            var y1 = Math.min(sourceHeight - 1, y0 + 1);
            var fy = sy - y0;
            for (var x = 0; x < width; x++) {
                var sx = Math.max(0, Math.min(sourceWidth - 1, (x + 0.5) * xScale - 0.5));
                var x0 = Math.floor(sx);
                var x1 = Math.min(sourceWidth - 1, x0 + 1);
                var fx = sx - x0;
                var p00 = (y0 * sourceWidth + x0) * 4;
                var p10 = (y0 * sourceWidth + x1) * 4;
                var p01 = (y1 * sourceWidth + x0) * 4;
                var p11 = (y1 * sourceWidth + x1) * 4;
                var dst = (y * width + x) * 4;
                for (var c = 0; c < 4; c++) {
                    var topPixel = source[p00 + c] + (source[p10 + c] - source[p00 + c]) * fx;
                    var bottomPixel = source[p01 + c] + (source[p11 + c] - source[p01 + c]) * fx;
                    output[dst + c] = Math.round(topPixel + (bottomPixel - topPixel) * fy);
                }
            }
        }
        return { width: width, height: height, data: output };
    }

    /** 等比内接矩形（放回时「不拉伸、居中」用）。 */
    function fitRectInside(sourceWidth, sourceHeight, targetBounds) {
        var tw = Number(targetBounds && targetBounds.width);
        var th = Number(targetBounds && targetBounds.height);
        if (!(tw > 0) || !(th > 0) || !(sourceWidth > 0) || !(sourceHeight > 0)) return null;
        var scale = Math.min(tw / sourceWidth, th / sourceHeight);
        var width = Math.round(sourceWidth * scale);
        var height = Math.round(sourceHeight * scale);
        var left = Number(targetBounds.left) + Math.round((tw - width) / 2);
        var top = Number(targetBounds.top) + Math.round((th - height) / 2);
        return { left: left, top: top, right: left + width, bottom: top + height, width: width, height: height };
    }

    /** 从图像字节头精确读出宽高（支持 PNG / 规范 JPEG 含 0xFF 填充与无长度段 / WebP）。 */
    function getImageSizeFromBytes(bytes) {
        if (!bytes || bytes.length < 16) return null;
        try {
            // PNG
            if (bytes.length >= 24 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
                var view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
                var pw = view.getUint32(16);
                var ph = view.getUint32(20);
                if (pw > 0 && ph > 0) return { width: pw, height: ph };
            }
            // JPEG（严格按 ITU-T T.81 解析：跳过连续 0xFF 填充字节与独立无长度标记段）
            if (bytes[0] === 0xff && bytes[1] === 0xd8) {
                var offset = 2;
                while (offset < bytes.length) {
                    if (bytes[offset] !== 0xff) { offset++; continue; }
                    while (offset < bytes.length && bytes[offset] === 0xff) offset++;
                    if (offset >= bytes.length) break;
                    var marker = bytes[offset++];
                    // 无长度独立标记：0x00（转义）、0x01（TEM）、0xD0-0xD7（RSTn）、0xD8（SOI）
                    if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
                    // SOS (0xDA) / EOI (0xD9) 后即进入熵编码扫描流，不再有 SOF 头
                    if (marker === 0xda || marker === 0xd9) break;
                    if (offset + 2 > bytes.length) break;
                    var length = (bytes[offset] << 8) + bytes[offset + 1];
                    if (length < 2 || offset + length > bytes.length) break;
                    if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7)
                        || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf)) {
                        if (offset + 7 <= bytes.length) {
                            var jh = (bytes[offset + 3] << 8) + bytes[offset + 4];
                            var jw = (bytes[offset + 5] << 8) + bytes[offset + 6];
                            if (jw > 0 && jh > 0) return { width: jw, height: jh };
                        }
                        break;
                    }
                    offset += length;
                }
            }
            // WebP（兼容 VP8 / VP8L / VP8X）
            if (bytes.length >= 30 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
                && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
                var chunk = String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15]);
                var webp = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
                if (chunk === 'VP8 ' && bytes.length >= 30) {
                    return { width: webp.getUint16(26, true) & 0x3fff, height: webp.getUint16(28, true) & 0x3fff };
                }
                if (chunk === 'VP8L' && bytes.length >= 25) {
                    var bits = webp.getUint32(21, true);
                    return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
                }
                if (chunk === 'VP8X' && bytes.length >= 30) {
                    var w24 = (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16)) + 1;
                    var h24 = (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16)) + 1;
                    return { width: w24, height: h24 };
                }
            }
        } catch (ignore) {}
        return null;
    }

    /** 仅解码前 ~96KB Base64 头部读取图片尺寸，避免重复完整解码整张大图。 */
    function getImageSizeFromDataUrl(dataUrl) {
        var parts = core().dataUrlToParts(dataUrl);
        if (!parts || !parts.base64) return null;
        var clean = String(parts.base64).replace(/\s+/g, '');
        var headLen = Math.min(clean.length, 131072);
        headLen = headLen - (headLen % 4);
        if (headLen < 16) return null;
        var headBytes = core().base64ToUint8Array(clean.slice(0, headLen));
        var parsed = getImageSizeFromBytes(headBytes);
        if (parsed || headLen >= clean.length) return parsed;
        // 极少数带超大 EXIF/ICC 段的 JPEG 头部超过 96KB 时才退回完整解析
        return getImageSizeFromBytes(core().base64ToUint8Array(clean));
    }

    return {
        init: init,
        isAvailable: isAvailable,
        getError: getError,
        modules: modules,
        requireAvailable: requireAvailable,

        runInModal: runInModal,
        getActiveDocument: getActiveDocument,
        getDocumentById: getDocumentById,
        selectDocument: selectDocument,
        unitToPixels: unitToPixels,
        normalizeBounds: normalizeBounds,
        getSelectionBounds: getSelectionBounds,
        getSelectionBoundsInModal: getSelectionBoundsInModal,
        getCanvasBounds: getCanvasBounds,
        getTargetBounds: getTargetBounds,
        getActiveLayerBounds: getActiveLayerBounds,
        deselectAll: deselectAll,
        suspendDocumentSelection: suspendDocumentSelection,
        restoreDocumentSelection: restoreDocumentSelection,

        captureImageData: captureImageData,
        captureImageDataInModal: captureImageDataInModal,
        captureSelectionBase64: captureSelectionBase64,
        capturePreviewDataUrl: capturePreviewDataUrl,
        encodeRgbaToJpegDataUrl: encodeRgbaToJpegDataUrl,
        rgbaFromBuffer: rgbaFromBuffer,
        isSixteenBitDocument: isSixteenBitDocument,
        disposeImageData: disposeImageData,

        putImageDataToLayer: putImageDataToLayer,
        putImageDataToLayerInModal: putImageDataToLayerInModal,
        createPixelLayerWithImage: createPixelLayerWithImage,
        setActiveLayerBlendMode: setActiveLayerBlendMode,
        setLayerVisible: setLayerVisible,

        createLayerGroupContaining: createLayerGroupContaining,
        createLayerGroupContainingInModal: createLayerGroupContainingInModal,
        moveLayerIntoExistingGroupInModal: moveLayerIntoExistingGroupInModal,
        findGroupByIdOrName: findGroupByIdOrName,
        clampRectToDocument: clampRectToDocument,
        addRevealAllMask: addRevealAllMask,
        addRevealAllMaskInModal: addRevealAllMaskInModal,
        readUserMaskState: readUserMaskState,
        ungroupPlacedLayer: ungroupPlacedLayer,
        findLayerById: findLayerById,
        layerIdOf: layerIdOf,
        readActiveLayerId: readActiveLayerId,
        moveLayerToTopFront: moveLayerToTopFront,

        openLocalFileForPlace: openLocalFileForPlace,
        writeTempFileFromDataUrl: writeTempFileFromDataUrl,
        placeFile: placeFile,
        readLayerBoundsById: readLayerBoundsById,
        readActiveLayerBoundsRaw: readActiveLayerBoundsRaw,
        rasterizeLayerById: rasterizeLayerById,
        rasterizeActiveLayer: rasterizeActiveLayer,
        isSmartObjectLayer: isSmartObjectLayer,
        openFileAsDocument: openFileAsDocument,
        buildLayerPack: buildLayerPack,
        buildLayerPackInModal: buildLayerPackInModal,
        exportDocumentPsd: exportDocumentPsd,
        saveDocumentAsPsdInModal: saveDocumentAsPsdInModal,

        resizeRgba: resizeRgba,
        fitRectInside: fitRectInside,
        getImageSizeFromBytes: getImageSizeFromBytes,
        getImageSizeFromDataUrl: getImageSizeFromDataUrl,
        checkBatchPlayErrors: checkBatchPlayErrors,
        validPositiveId: validPositiveId
    };
});
