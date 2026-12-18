/* ============================================================
 * place-image.js — 把生成结果「像素级精确放回」Photoshop（v5.9.5）
 *
 * 核心保障：
 *   1. 单次 Base64 解码：写临时文件时顺带解析 PNG/JPEG/WebP 尺寸；
 *   2. 单次 executeAsModal + ctx.hostControl.suspendHistory 合并历史记录：
 *      置入、顶层提升、精准缩放对齐、栅格化、自动融合校色、添加白色蒙版、
 *      选区暂存与还原全流程合并为 1 条历史记录，一键 Ctrl+Z 即可完整撤销，
 *      绝不留下 8~12 条零碎步骤或暴露临时选区通道；
 *   3. 校色尺寸防失配 + 结果可观测：若最终 targetRect 与预采样不一致，
 *      临时隐藏回贴图层补采精确尺寸原图，并把校色成功/降级详情回传给调用方与桌面端日志。
 * ============================================================ */
(function (root, factory) {
    'use strict';
    var api = factory(root);
    if (typeof module === 'object' && module.exports) module.exports = api;
    if (root) root.HuanmengPlace = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
    'use strict';

    var SMART_STRETCH_TOLERANCE = 0.08;

    function core() {
        if (root.HuanmengCore) return root.HuanmengCore;
        if (typeof require === 'function') {
            try { return require('./core.js'); } catch (ignore) {}
        }
        throw new Error('HuanmengCore 未加载');
    }

    function ps() {
        if (root.HuanmengPS) return root.HuanmengPS;
        if (typeof require === 'function') {
            try { return require('./ps-host.js'); } catch (ignore) {}
        }
        throw new Error('HuanmengPS 未加载');
    }

    function colorMatchEngine() {
        if (root.HuanmengColorMatch) return root.HuanmengColorMatch;
        if (typeof require === 'function') {
            try { require('./color-match.service.js'); } catch (ignore) {}
            if (root.HuanmengColorMatch) return root.HuanmengColorMatch;
        }
        return null;
    }

    function fitRectLocal(srcW, srcH, targetBounds) {
        var tw = Number(targetBounds && targetBounds.width);
        var th = Number(targetBounds && targetBounds.height);
        if (!(tw > 0) || !(th > 0) || !(srcW > 0) || !(srcH > 0)) return null;
        var scale = Math.min(tw / srcW, th / srcH);
        var width = Math.max(1, Math.round(srcW * scale));
        var height = Math.max(1, Math.round(srcH * scale));
        var left = Number(targetBounds.left) + Math.round((tw - width) / 2);
        var top = Number(targetBounds.top) + Math.round((th - height) / 2);
        return { left: left, top: top, right: left + width, bottom: top + height, width: width, height: height };
    }

    function computeTargetRect(targetBounds, srcWidth, srcHeight, mode) {
        if (!targetBounds) return null;
        var m = String(mode || 'smart').toLowerCase();
        var sw = Number(srcWidth);
        var sh = Number(srcHeight);
        if (m === 'stretch' || !(sw > 0) || !(sh > 0)) return targetBounds;
        if (m === 'fit') {
            return fitRectLocal(sw, sh, targetBounds) || targetBounds;
        }
        var srcRatio = sw / sh;
        var dstRatio = targetBounds.width / targetBounds.height;
        var ratioDiff = Math.abs(srcRatio / dstRatio - 1);
        if (ratioDiff > SMART_STRETCH_TOLERANCE) {
            return fitRectLocal(sw, sh, targetBounds) || targetBounds;
        }
        return targetBounds;
    }

    function normalizeColorMatchOption(raw) {
        if (!raw) return null;
        if (raw === true) return { method: 'wavelet', strength: 100 };
        if (typeof raw === 'object') return raw;
        return null;
    }

    function reportColorMatch(colorMatch, info) {
        if (!colorMatch || typeof colorMatch.onResult !== 'function') return;
        try { colorMatch.onResult(info); } catch (ignore) {}
    }

    function sameRectSize(a, b) {
        if (!a || !b) return false;
        return Math.round(Number(a.width) || 0) === Math.round(Number(b.width) || 0)
            && Math.round(Number(a.height) || 0) === Math.round(Number(b.height) || 0)
            && Math.round(Number(a.left) || 0) === Math.round(Number(b.left) || 0)
            && Math.round(Number(a.top) || 0) === Math.round(Number(b.top) || 0);
    }

    async function applyColorMatchToLayer(layer, bounds, reference, options, documentId) {
        var engine = colorMatchEngine();
        if (!engine || typeof engine.matchImageData !== 'function') throw new Error('校色引擎未加载');
        var output = await ps().captureImageData(bounds, { layerId: layer.id, documentId: documentId });
        var corrected = engine.matchImageData(reference, output, options || {});
        await replaceLayerPixels(layer, corrected, bounds, documentId);
        return layer;
    }

    function validPositiveId(v) {
        if (v === null || v === undefined || v === '') return NaN;
        var n = Number(v);
        return (isFinite(n) && n > 0) ? n : NaN;
    }

    function checkBatchResult(res, fallbackMsg) {
        if (typeof ps().checkBatchPlayErrors === 'function') {
            ps().checkBatchPlayErrors(res, fallbackMsg);
            return;
        }
        if (Array.isArray(res)) {
            for (var i = 0; i < res.length; i++) {
                var item = res[i];
                if (item && (item._obj === 'error' || item.message)) {
                    throw new Error(String(item.message || fallbackMsg || 'Photoshop 命令执行失败'));
                }
            }
        }
    }

    async function replaceLayerPixels(layer, imageData, bounds, documentId) {
        var psApi = ps();
        var docId = validPositiveId(documentId);
        var doc = isFinite(docId) ? psApi.getDocumentById(docId) : psApi.getActiveDocument();
        var normalized = psApi.normalizeBounds(bounds, doc);
        if (!normalized) throw new Error('回写范围无效');
        return psApi.putImageDataToLayer(layer, imageData, normalized, isFinite(docId) ? docId : undefined);
    }

    function refreshLayerRef(psApi, layer, documentId) {
        if (!layer || typeof psApi.findLayerById !== 'function' || typeof psApi.getDocumentById !== 'function') {
            return layer;
        }
        try {
            var document = psApi.getDocumentById(documentId);
            if (!document) return layer;
            return psApi.findLayerById(document, layer.id) || layer;
        } catch (ignore) {
            return layer;
        }
    }

    async function placeImageAtBounds(dataUrl, bounds, layerName, documentId, options) {
        var opts = options || {};
        var psApi = ps();
        var host = psApi.requireAvailable();
        var documentIdNumber = validPositiveId(documentId);
        var hasDocumentId = isFinite(documentIdNumber);
        var boundDoc = hasDocumentId ? psApi.getDocumentById(documentIdNumber) : psApi.getActiveDocument();
        var normalized = psApi.normalizeBounds(bounds, boundDoc);
        if (!normalized) throw new Error('回图目标范围无效');
        if (!psApi.init()) throw new Error('Photoshop 回图 API 不可用');

        var mode = String(opts.mode || 'smart').toLowerCase();
        var colorMatch = normalizeColorMatchOption(opts.colorMatch);
        var finalLayerName = layerName || 'Aurora Studio 回图';
        var historyName = opts.commandName || 'Aurora Studio 精确回贴';

        // 优先直接读取桌面端落盘的本地无损二进制文件（0 Base64 传输、8K 极致保真）；否则回落 Base64 解码落盘
        var temp = null;
        if ((opts.localFileUrl || opts.localFilePath) && typeof psApi.openLocalFileForPlace === 'function') {
            temp = await psApi.openLocalFileForPlace(opts.localFileUrl || opts.localFilePath, opts.localFileMeta || null);
        } else {
            temp = await psApi.writeTempFileFromDataUrl(dataUrl, 'aurora_return');
        }
        var headerSize = temp.size || null;
        var preTargetRect = headerSize
            ? computeTargetRect(normalized, headerSize.width, headerSize.height, mode)
            : normalized;

        try {
            // 全流程合并进单次 executeAsModal + suspendHistory（一键 Ctrl+Z 完整撤销，不暴露临时通道）
            var outcome = await psApi.runInModal(async function (ctx) {
                var targetDocument = null;
                if (hasDocumentId) {
                    targetDocument = psApi.getDocumentById(documentIdNumber);
                    if (!targetDocument) throw new Error('生成时绑定的 Photoshop 原文档已关闭，为避免错贴已停止');
                }
                if (!targetDocument) targetDocument = host.app.activeDocument;
                if (!targetDocument) throw new Error('没有可用于回图的 Photoshop 文档');

                if (!host.app.activeDocument || Number(host.app.activeDocument.id) !== Number(targetDocument.id)) {
                    await host.action.batchPlay([{
                        _obj: 'select',
                        _target: [{ _ref: 'document', _id: targetDocument.id }]
                    }], { synchronousExecution: true });
                }

                // 挂起历史记录合并为单步撤销
                var suspensionId = null;
                var historyCommitted = false;
                if (ctx && ctx.hostControl && typeof ctx.hostControl.suspendHistory === 'function') {
                    try {
                        suspensionId = await ctx.hostControl.suspendHistory({
                            documentID: targetDocument.id,
                            name: historyName
                        });
                    } catch (histErr) {
                        core().log('[place] suspendHistory 不可用，降级普通模式:', histErr);
                    }
                }

                var savedSelection = null;
                try {
                    // 0) 若指定了已有任务分组（如一次生成多张图陆续/全部回贴），先定位该组；
                    //    采集原画参考图时临时隐藏该组，确保第 2/3 张依然对齐「最底下原图」而非第 1 张 AI 成图！
                    var wantGroup = opts.groupMask !== false;
                    var targetGroupName = String(opts.groupName || finalLayerName || 'Aurora Studio 回图').trim();
                    var existingGroup = (wantGroup && typeof psApi.findGroupByIdOrName === 'function')
                        ? psApi.findGroupByIdOrName(targetDocument, opts.groupId, opts.groupName)
                        : null;

                    // 1) 若需要校色，置入前在预判矩形处读取原画面像素（使用 applyAlpha:true + 原文档原生色域）
                    var reference = null;
                    var preClampedRect = (typeof psApi.clampRectToDocument === 'function')
                        ? psApi.clampRectToDocument(preTargetRect, targetDocument)
                        : preTargetRect;
                    if (colorMatch && preClampedRect) {
                        var prevGroupVis = existingGroup ? existingGroup.visible : null;
                        try {
                            if (existingGroup && prevGroupVis !== false) existingGroup.visible = false;
                            reference = await psApi.captureImageDataInModal(preClampedRect, {
                                documentId: targetDocument.id,
                                applyAlpha: true,
                                useNativeProfile: true
                            });
                        } catch (refErr) {
                            core().log('[place] 自动校色预读原画面失败，置入后将补采:', refErr);
                            reference = null;
                        } finally {
                            if (existingGroup && prevGroupVis !== null && prevGroupVis !== false) {
                                try { existingGroup.visible = true; } catch (ignore) {}
                            }
                        }
                    }

                    // 2) 暂存并取消当前选区，避免缩放/移动/栅格化裁切像素
                    if (typeof psApi.suspendDocumentSelection === 'function') {
                        savedSelection = await psApi.suspendDocumentSelection(targetDocument);
                    }

                    // 3) 置入并校验确实生成了新图层（绝不把原活动图层误当置入图层缩放覆盖）
                    var beforeLayerId = typeof psApi.readActiveLayerId === 'function'
                        ? await psApi.readActiveLayerId(targetDocument)
                        : NaN;
                    var beforeLayerCount = Array.isArray(targetDocument.layers) ? targetDocument.layers.length : -1;

                    var token = temp.sessionToken();
                    var placeRes = await host.action.batchPlay([{
                        _obj: 'placeEvent',
                        null: { _path: token, _kind: 'local' },
                        linked: false,
                        freeTransformCenterState: { _enum: 'quadCenterState', _value: 'QCSAverage' },
                        offset: {
                            _obj: 'offset',
                            horizontal: { _unit: 'pixelsUnit', _value: 0 },
                            vertical: { _unit: 'pixelsUnit', _value: 0 }
                        }
                    }], { synchronousExecution: true });
                    checkBatchResult(placeRes, 'Photoshop 置入图片失败（请确认文档未处于快速蒙版或通道编辑状态）');

                    var placedLayerId = typeof psApi.readActiveLayerId === 'function'
                        ? await psApi.readActiveLayerId(targetDocument)
                        : NaN;
                    var afterLayerCount = Array.isArray(targetDocument.layers) ? targetDocument.layers.length : -1;
                    // 若前后图层 ID 完全未变且层数也没增加（非测试空文档），说明 placeEvent 未产生新图层
                    if (isFinite(beforeLayerId) && isFinite(placedLayerId) && placedLayerId === beforeLayerId
                        && beforeLayerCount > 0 && afterLayerCount === beforeLayerCount) {
                        throw new Error('Photoshop 未创建新置入图层，已中止操作以保护原有图层');
                    }

                    if (typeof psApi.moveLayerToTopFront === 'function') {
                        try {
                            await psApi.moveLayerToTopFront(placedLayerId);
                        } catch (moveTopErr) {
                            core().log('[place] 提升图层到顶层失败，继续对齐:', moveTopErr);
                        }
                    }

                    if (isFinite(placedLayerId)) {
                        await host.action.batchPlay([{
                            _obj: 'select',
                            _target: [{ _ref: 'layer', _id: placedLayerId }],
                            makeVisible: false
                        }], { synchronousExecution: true });
                    }

                    var layerRef = isFinite(placedLayerId)
                        ? { _ref: 'layer', _id: placedLayerId }
                        : { _ref: 'layer', _enum: 'ordinal', _value: 'targetEnum' };

                    var placedBounds = typeof psApi.readLayerBoundsById === 'function'
                        ? await psApi.readLayerBoundsById(placedLayerId, targetDocument)
                        : await psApi.readActiveLayerBoundsRaw();

                    if (placedBounds.width <= 0 || placedBounds.height <= 0) {
                        throw new Error('Photoshop 返回的置入图层尺寸无效');
                    }

                    // 4) 按真实解码宽高确定目标矩形并一次性中心缩放对齐
                    var targetRect = computeTargetRect(normalized, placedBounds.width, placedBounds.height, mode);
                    var scaleX = (targetRect.width / placedBounds.width) * 100;
                    var scaleY = (targetRect.height / placedBounds.height) * 100;
                    var offsetX = (targetRect.left + targetRect.width / 2) - (placedBounds.left + placedBounds.width / 2);
                    var offsetY = (targetRect.top + targetRect.height / 2) - (placedBounds.top + placedBounds.height / 2);

                    if (Math.abs(scaleX - 100) > 0.01 || Math.abs(scaleY - 100) > 0.01
                        || Math.abs(offsetX) > 0.05 || Math.abs(offsetY) > 0.05) {
                        await host.action.batchPlay([{
                            _obj: 'transform',
                            _target: [layerRef],
                            freeTransformCenterState: { _enum: 'quadCenterState', _value: 'QCSAverage' },
                            offset: {
                                _obj: 'offset',
                                horizontal: { _unit: 'pixelsUnit', _value: offsetX },
                                vertical: { _unit: 'pixelsUnit', _value: offsetY }
                            },
                            width: { _unit: 'percentUnit', _value: scaleX },
                            height: { _unit: 'percentUnit', _value: scaleY },
                            linked: false,
                            interfaceIconFrameDimmed: { _enum: 'interpolationType', _value: 'bicubicAutomatic' }
                        }], { synchronousExecution: true });
                    }

                    var afterScale = typeof psApi.readLayerBoundsById === 'function'
                        ? await psApi.readLayerBoundsById(placedLayerId, targetDocument)
                        : await psApi.readActiveLayerBoundsRaw();

                    if (Math.abs(afterScale.width - targetRect.width) > 1.2
                        || Math.abs(afterScale.height - targetRect.height) > 1.2) {
                        var fixSX = (targetRect.width / Math.max(1, afterScale.width)) * 100;
                        var fixSY = (targetRect.height / Math.max(1, afterScale.height)) * 100;
                        await host.action.batchPlay([{
                            _obj: 'transform',
                            _target: [layerRef],
                            freeTransformCenterState: { _enum: 'quadCenterState', _value: 'QCSAverage' },
                            width: { _unit: 'percentUnit', _value: fixSX },
                            height: { _unit: 'percentUnit', _value: fixSY },
                            linked: false,
                            interfaceIconFrameDimmed: { _enum: 'interpolationType', _value: 'bicubicAutomatic' }
                        }], { synchronousExecution: true });
                        afterScale = typeof psApi.readLayerBoundsById === 'function'
                            ? await psApi.readLayerBoundsById(placedLayerId, targetDocument)
                            : await psApi.readActiveLayerBoundsRaw();
                    }

                    var moveX = targetRect.left - afterScale.left;
                    var moveY = targetRect.top - afterScale.top;
                    if (Math.abs(moveX) > 0.2 || Math.abs(moveY) > 0.2) {
                        await host.action.batchPlay([{
                            _obj: 'move',
                            _target: [layerRef],
                            to: {
                                _obj: 'offset',
                                horizontal: { _unit: 'pixelsUnit', _value: moveX },
                                vertical: { _unit: 'pixelsUnit', _value: moveY }
                            }
                        }], { synchronousExecution: true });
                    }

                    // 仅在需要像素级校色或调用方显式要求栅格化时才栅格化；
                    // 关闭校色时保留为无损嵌入智能对象，100% 完整保留 4K/8K 原图分辨率不压缩！
                    var needRasterize = !!colorMatch || opts.keepSmartObject === false;
                    if (needRasterize) {
                        if (typeof psApi.rasterizeLayerById === 'function') {
                            await psApi.rasterizeLayerById(placedLayerId, targetDocument);
                        } else {
                            await psApi.rasterizeActiveLayer();
                        }
                        // 栅格化后刷新图层 ID 引用，防止极少数 PS 版本更换 layerID
                        if (typeof psApi.readActiveLayerId === 'function') {
                            try {
                                var afterRastId = await psApi.readActiveLayerId(targetDocument);
                                if (isFinite(afterRastId) && afterRastId > 0) {
                                    placedLayerId = afterRastId;
                                    layerRef = { _ref: 'layer', _id: placedLayerId };
                                }
                            } catch (ignore) {}
                        }

                        try {
                            var finalBounds = typeof psApi.readLayerBoundsById === 'function'
                                ? await psApi.readLayerBoundsById(placedLayerId, targetDocument)
                                : await psApi.readActiveLayerBoundsRaw();
                            var finalX = targetRect.left - finalBounds.left;
                            var finalY = targetRect.top - finalBounds.top;
                            if (Math.abs(finalX) > 0.2 || Math.abs(finalY) > 0.2) {
                                await host.action.batchPlay([{
                                    _obj: 'move',
                                    _target: [layerRef],
                                    to: {
                                        _obj: 'offset',
                                        horizontal: { _unit: 'pixelsUnit', _value: finalX },
                                        vertical: { _unit: 'pixelsUnit', _value: finalY }
                                    }
                                }], { synchronousExecution: true });
                            }
                        } catch (finalError) {
                            core().log('[place] 栅格化后二次对齐跳过:', finalError);
                        }
                    }

                    var activeDocument = host.app.activeDocument;
                    var layer = (isFinite(placedLayerId) && typeof psApi.findLayerById === 'function')
                        ? psApi.findLayerById(activeDocument, placedLayerId)
                        : null;
                    if (!layer) layer = activeDocument && activeDocument.activeLayers && activeDocument.activeLayers[0];
                    if (!layer) throw new Error('Photoshop 未返回回图图层');
                    layer.name = finalLayerName;

                    // 5) 融合校色（在同一次合并历史内完成：同色域采样 + 16/8 位自适应写回 + 多图回贴隐藏同组读真原图）
                    var colorMatchInfo = {
                        requested: !!colorMatch,
                        applied: false,
                        method: colorMatch ? (colorMatch.method || 'wavelet') : '',
                        confidence: null,
                        aligned: false,
                        error: ''
                    };
                    if (colorMatch) {
                        var cmStage = '初始化';
                        try {
                            var engine = colorMatchEngine();
                            if (!engine || typeof engine.matchImageData !== 'function') {
                                throw new Error('校色引擎未加载');
                            }
                            if (typeof psApi.isSmartObjectLayer === 'function' && psApi.isSmartObjectLayer(layer)
                                && typeof psApi.rasterizeLayerById === 'function') {
                                cmStage = '二次栅格化';
                                var rastLayer = await psApi.rasterizeLayerById(layer.id, activeDocument);
                                if (rastLayer) layer = rastLayer;
                            }
                            var matchRect = (typeof psApi.clampRectToDocument === 'function')
                                ? (psApi.clampRectToDocument(targetRect, activeDocument) || targetRect)
                                : targetRect;
                            cmStage = '读取回贴图层像素';
                            var layerPixels = null;
                            try {
                                layerPixels = await psApi.captureImageDataInModal(matchRect, {
                                    layerId: layer.id,
                                    documentId: activeDocument.id,
                                    applyAlpha: false,
                                    useNativeProfile: true
                                });
                            } catch (lpErr1) {
                                try {
                                    // 兜底 1：省略 sourceBounds 读整层实际范围
                                    layerPixels = await psApi.captureImageDataInModal(null, {
                                        layerId: layer.id,
                                        documentId: activeDocument.id,
                                        omitSourceBounds: true,
                                        applyAlpha: false,
                                        useNativeProfile: true
                                    });
                                } catch (lpErr2) {
                                    // 兜底 2：图层已在最顶层且无蒙版、100% 不透明，直接采合成画面绕过单层栅格化限制
                                    layerPixels = await psApi.captureImageDataInModal(matchRect, {
                                        documentId: activeDocument.id,
                                        applyAlpha: true,
                                        useNativeProfile: true
                                    });
                                }
                            }
                            var effectiveRect = (layerPixels && layerPixels.sourceBounds && layerPixels.sourceBounds.width > 0 && layerPixels.sourceBounds.height > 0)
                                ? layerPixels.sourceBounds
                                : matchRect;
                            if (!reference || !preClampedRect || !sameRectSize(preClampedRect, effectiveRect)) {
                                cmStage = '读取原画参考像素';
                                // 精确补采：临时隐藏新置入图层与同任务旧分组，读取完全匹配的原画参考图
                                var prevVis = layer.visible;
                                var prevGrpVis2 = existingGroup ? existingGroup.visible : null;
                                layer.visible = false;
                                if (existingGroup && prevGrpVis2 !== false) existingGroup.visible = false;
                                try {
                                    reference = await psApi.captureImageDataInModal(effectiveRect, {
                                        documentId: activeDocument.id,
                                        applyAlpha: true,
                                        useNativeProfile: true
                                    });
                                } finally {
                                    layer.visible = prevVis !== false;
                                    if (existingGroup && prevGrpVis2 !== null && prevGrpVis2 !== false) {
                                        try { existingGroup.visible = true; } catch (ignore) {}
                                    }
                                }
                            }
                            // 兜底防 1px 取整差
                            if (reference.width !== layerPixels.width || reference.height !== layerPixels.height) {
                                reference = psApi.resizeRgba(reference, layerPixels.width, layerPixels.height);
                            }
                            cmStage = '小波融合校色计算';
                            var corrected = engine.matchImageData(reference, layerPixels, colorMatch);
                            if (layerPixels && layerPixels.colorProfile) {
                                try { corrected.colorProfile = layerPixels.colorProfile; } catch (ignore) {}
                            }
                            cmStage = '回写校色像素';
                            try {
                                await psApi.putImageDataToLayerInModal(layer, corrected, effectiveRect, activeDocument.id);
                            } catch (putErr) {
                                // 终极兜底：若 PS 仍拒绝对该置入层直接 putPixels（如残留智能对象限制），
                                // 新建纯净像素层写入校色结果并替换原图层，保证 100% 生效！
                                var freshLayer = null;
                                try {
                                    freshLayer = typeof activeDocument.createPixelLayer === 'function'
                                        ? await activeDocument.createPixelLayer({ name: finalLayerName })
                                        : await activeDocument.createLayer({ name: finalLayerName });
                                    if (!freshLayer) throw putErr;
                                    if (typeof psApi.moveLayerToTopFront === 'function') {
                                        try { await psApi.moveLayerToTopFront(freshLayer.id); } catch (ignore) {}
                                    }
                                    await psApi.putImageDataToLayerInModal(freshLayer, corrected, effectiveRect, activeDocument.id);
                                    freshLayer.name = finalLayerName;
                                    var oldLayerId = psApi.layerIdOf(layer);
                                    try {
                                        if (typeof layer.delete === 'function') await layer.delete();
                                        else if (isFinite(oldLayerId)) {
                                            await host.action.batchPlay([{
                                                _obj: 'delete',
                                                _target: [{ _ref: 'layer', _id: oldLayerId }]
                                            }], { synchronousExecution: true });
                                        }
                                    } catch (delErr) {
                                        if (isFinite(oldLayerId)) {
                                            try {
                                                await host.action.batchPlay([{
                                                    _obj: 'delete',
                                                    _target: [{ _ref: 'layer', _id: oldLayerId }]
                                                }], { synchronousExecution: true });
                                            } catch (ignore) {}
                                        }
                                    }
                                    layer = freshLayer;
                                    placedLayerId = psApi.layerIdOf(freshLayer);
                                } catch (swapErr) {
                                    if (freshLayer) {
                                        try { if (typeof freshLayer.delete === 'function') await freshLayer.delete(); } catch (ignore) {}
                                    }
                                    throw putErr;
                                }
                            }
                            colorMatchInfo.applied = true;
                            if (corrected && corrected.analysis && corrected.analysis.alignment) {
                                colorMatchInfo.confidence = Number(corrected.analysis.alignment.confidence);
                                colorMatchInfo.aligned = !!corrected.analysis.alignment.applied;
                            }
                            reportColorMatch(colorMatch, { applied: true, reason: '', message: '', analysis: corrected && corrected.analysis });
                        } catch (cmErr) {
                            var cmMsg = cmErr && cmErr.message ? cmErr.message : String(cmErr);
                            colorMatchInfo.error = '[' + cmStage + '] ' + cmMsg;
                            core().log('[place] 自动校色失败，保留未校色回图:', cmStage, cmErr);
                            reportColorMatch(colorMatch, { applied: false, reason: 'failed', message: colorMatchInfo.error });
                        }
                    }

                    // 6) 回贴收尾：确保每个回贴图层自身都拥有独立的白色蒙版，并自动打入任务图层分组（同任务多张图归入同一组！）
                    var wantMask = opts.layerMask !== false;
                    var layerMasked = false;
                    var groupMasked = false;
                    var grouped = false;
                    var groupIdOut = null;
                    var groupNameOut = '';

                    if (wantMask) {
                        try {
                            await psApi.addRevealAllMaskInModal(layer, activeDocument.id);
                            layerMasked = true;
                        } catch (maskErr) {
                            core().log('[place] 添加单图层独立蒙版失败，建组后将二次补加:', maskErr);
                        }
                    }

                    if (wantGroup) {
                        var group = null;
                        if (existingGroup && typeof psApi.moveLayerIntoExistingGroupInModal === 'function') {
                            try {
                                group = await psApi.moveLayerIntoExistingGroupInModal(layer, existingGroup, activeDocument.id);
                            } catch (moveGrpErr) {
                                core().log('[place] 移入已有图层组失败，改建新组:', moveGrpErr);
                                group = null;
                            }
                        }
                        if (!group) {
                            try {
                                group = await psApi.createLayerGroupContainingInModal(layer, targetGroupName, activeDocument.id);
                                // 首次建组时给组本身也补一个白色蒙版（方便整组统一擦拭，与子图层各自独立蒙版互不冲突）
                                if (group && opts.addGroupMask !== false) {
                                    try {
                                        await psApi.addRevealAllMaskInModal(group, activeDocument.id);
                                        groupMasked = true;
                                    } catch (gMaskErr) {
                                        core().log('[place] 给图层组加蒙版跳过:', gMaskErr);
                                    }
                                }
                            } catch (grpErr) {
                                core().log('[place] 图层组创建失败，保留普通图层:', grpErr);
                            }
                        }
                        if (group) {
                            grouped = true;
                            groupIdOut = typeof psApi.layerIdOf === 'function' ? psApi.layerIdOf(group) : Number(group.id);
                            if (!isFinite(groupIdOut)) groupIdOut = null;
                            groupNameOut = String(group.name || targetGroupName);

                            // 建组后二次核验：确保组内这个回贴图层本身一定带有独立蒙版
                            if (wantMask) {
                                var needLayerMaskRetry = !layerMasked;
                                if (!needLayerMaskRetry && typeof psApi.readUserMaskState === 'function') {
                                    try {
                                        var verifiedMask = await psApi.readUserMaskState(layer.id);
                                        if (verifiedMask === false) needLayerMaskRetry = true;
                                    } catch (ignore) {}
                                }
                                if (needLayerMaskRetry) {
                                    try {
                                        await psApi.addRevealAllMaskInModal(layer, activeDocument.id);
                                        layerMasked = true;
                                    } catch (retryMaskErr) {
                                        core().log('[place] 组内补加单图层独立蒙版失败:', retryMaskErr);
                                    }
                                }
                            }

                            // 保持焦点回到新回贴的图层，方便用户直接画该图层的独立蒙版
                            try {
                                await host.action.batchPlay([{
                                    _obj: 'select',
                                    _target: [{ _ref: 'layer', _id: layer.id }],
                                    makeVisible: false
                                }], { synchronousExecution: true });
                            } catch (ignore) {}
                        }
                    }

                    // 7) 还原用户原始选区
                    if (savedSelection && typeof psApi.restoreDocumentSelection === 'function') {
                        await psApi.restoreDocumentSelection(targetDocument, savedSelection);
                        savedSelection = null;
                    }

                    var finalLayerObj = refreshLayerRef(psApi, layer, activeDocument.id);
                    var keptSmartObject = !!(typeof psApi.isSmartObjectLayer === 'function' && psApi.isSmartObjectLayer(finalLayerObj));

                    historyCommitted = true;
                    return {
                        layer: finalLayerObj,
                        documentId: activeDocument.id,
                        targetRect: targetRect,
                        masked: layerMasked,
                        layerMasked: layerMasked,
                        groupMasked: groupMasked,
                        smartObject: keptSmartObject,
                        transport: temp.directFile ? 'local-file' : 'base64',
                        grouped: grouped,
                        groupId: groupIdOut,
                        groupName: groupNameOut,
                        colorMatch: colorMatchInfo
                    };
                } finally {
                    if (savedSelection && typeof psApi.restoreDocumentSelection === 'function') {
                        try { await psApi.restoreDocumentSelection(targetDocument, savedSelection); } catch (ignore) {}
                    }
                    if (suspensionId !== null && ctx && ctx.hostControl && typeof ctx.hostControl.resumeHistory === 'function') {
                        try { await ctx.hostControl.resumeHistory(suspensionId, historyCommitted); } catch (ignore) {}
                    }
                }
            }, historyName);

            return outcome;
        } finally {
            await temp.cleanup();
        }
    }

    async function placeRgbaImage(imageData, bounds, layerName, documentId, options) {
        return ps().createPixelLayerWithImage(imageData, bounds, layerName, documentId, options || {});
    }

    async function createDocumentFromDataUrl(dataUrl, name, options) {
        var psApi = ps();
        psApi.requireAvailable();
        var opts = options || {};
        var docPrefix = String(name || 'Aurora_Studio').trim() || 'Aurora_Studio';
        var temp = ((opts.localFileUrl || opts.localFilePath) && typeof psApi.openLocalFileForPlace === 'function')
            ? await psApi.openLocalFileForPlace(opts.localFileUrl || opts.localFilePath, opts.localFileMeta || null)
            : await psApi.writeTempFileFromDataUrl(dataUrl, docPrefix);
        try {
            var document = await psApi.openFileAsDocument(temp.file);
            if (!document) throw new Error('Photoshop 未返回新文档');
            return document;
        } finally {
            if (opts.cleanup === true) await temp.cleanup();
        }
    }

    async function placeOrOpen(dataUrl, options) {
        var opts = options || {};
        if (opts.bounds) {
            var res = await placeImageAtBounds(
                dataUrl, opts.bounds, opts.layerName, opts.documentId, opts
            );
            return {
                mode: 'placed',
                layer: res.layer,
                documentId: res.documentId,
                targetRect: res.targetRect,
                masked: res.masked,
                layerMasked: res.layerMasked,
                groupMasked: res.groupMasked,
                smartObject: !!res.smartObject,
                transport: res.transport || 'base64',
                grouped: res.grouped,
                groupId: res.groupId || null,
                groupName: res.groupName || '',
                colorMatch: res.colorMatch
            };
        }
        var document = await createDocumentFromDataUrl(dataUrl, opts.name || 'Aurora Studio 生成', opts);
        return { mode: 'document', document: document, transport: (opts.localFileUrl || opts.localFilePath) ? 'local-file' : 'base64' };
    }

    if (typeof root !== 'undefined') {
        root.HuanmengPhotoshopPlace = {
            placeImageAtBounds: placeImageAtBounds
        };
    }

    return {
        computeTargetRect: computeTargetRect,
        placeImageAtBounds: placeImageAtBounds,
        placeRgbaImage: placeRgbaImage,
        replaceLayerPixels: replaceLayerPixels,
        applyColorMatchToLayer: applyColorMatchToLayer,
        createDocumentFromDataUrl: createDocumentFromDataUrl,
        placeOrOpen: placeOrOpen
    };
});
