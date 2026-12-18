/* ============================================================
 * neutral-gray.js — 一键中性灰引擎（融合蛋挞 TartTone 原生模块）
 *
 * 模式：
 *   · even     — 微观匀光（柔光，柔化局部亮斑和浅阴影，保留脸部轮廓）
 *   · lighting — 光影强化（叠加，拉开受光面与阴影层次，向选区边缘渐变减弱）
 *
 * 依赖：
 *   · Photoshop UXP Hybrid Addon: win/x64/TartTone.uxpaddon
 *   · manifest.json 需声明 manifestVersion: 6、addon.name 与 enableAddon: true
 * ============================================================ */
(function (root, factory) {
    'use strict';
    var api = factory(root);
    if (typeof module === 'object' && module.exports) module.exports = api;
    if (root) root.ZhuangNeutralGray = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
    'use strict';

    var PROFILE = 'sRGB IEC61966-2.1';
    var TILE_SIZE = 512;

    var MODES = {
        even: {
            id: 'even',
            label: '微观匀光',
            blendLabel: '柔光',
            actionLabel: '生成匀光层',
            layerName: '中性灰 · 选区匀光',
            description: '柔化局部亮斑和浅阴影，保留脸部轮廓。',
            defaultOpacity: 75
        },
        lighting: {
            id: 'lighting',
            label: '光影强化',
            blendLabel: '叠加',
            actionLabel: '生成光影层',
            layerName: '中性灰 · 选区光影强化',
            description: '拉开受光面与阴影的层次，向选区边缘逐渐减弱。',
            defaultOpacity: 75
        }
    };

    var cachedAddon = null;
    var loadingAddonPromise = null;
    var cachedSupported = null;
    var probingSupportedPromise = null;

    function detectPlatformSupported() {
        // 当前原生 TartTone.uxpaddon 仅打包了 Windows x64 二进制；macOS 与 Windows ARM64 返回 false
        try {
            if (typeof require === 'function') {
                var uxp = require('uxp');
                var osObj = uxp && uxp.os;
                var osPlatform = osObj && osObj.platform;
                var p = typeof osPlatform === 'function' ? String(osPlatform() || '') : String(osPlatform || '');
                if (p && !/^win/i.test(p)) return false;
                var osArch = osObj && (typeof osObj.arch === 'function' ? osObj.arch() : osObj.arch);
                if (osArch && /arm/i.test(String(osArch))) return false;
            }
        } catch (ignore) {}
        try {
            if (typeof navigator !== 'undefined') {
                if (navigator.platform && /mac|darwin|arm/i.test(navigator.platform)) return false;
                if (navigator.userAgent && /ARM64/i.test(navigator.userAgent)) return false;
            }
        } catch (ignore) {}
        return true;
    }

    async function probeSupported() {
        if (cachedSupported !== null) return cachedSupported;
        if (probingSupportedPromise) return probingSupportedPromise;
        probingSupportedPromise = (async function () {
            if (!detectPlatformSupported()) {
                cachedSupported = false;
                return false;
            }
            try {
                var addon = await loadAddon();
                cachedSupported = !!(addon && typeof addon.render === 'function');
            } catch (ignore) {
                cachedSupported = false;
            }
            return cachedSupported;
        })();
        try {
            return await probingSupportedPromise;
        } finally {
            probingSupportedPromise = null;
        }
    }

    function isSupported() {
        if (cachedSupported !== null) return cachedSupported;
        return detectPlatformSupported();
    }

    async function loadAddon() {
        if (cachedAddon) return cachedAddon;
        if (loadingAddonPromise) return loadingAddonPromise;
        if (typeof require !== 'function') {
            throw new Error('当前环境不支持原生模块加载，请在 Photoshop 面板中运行。');
        }
        loadingAddonPromise = (async function () {
            var loaded;
            try {
                loaded = await require('TartTone.uxpaddon');
            } catch (err) {
                var detail = err && err.message ? ('（' + err.message + '）') : '';
                throw new Error('未能加载中性灰原生引擎 TartTone.uxpaddon，请确认插件文件完整并重启 Photoshop' + detail);
            }
            if (!loaded || typeof loaded.render !== 'function') {
                throw new Error('中性灰原生引擎接口异常，请重启 Photoshop 后重试。');
            }
            cachedAddon = loaded;
            return cachedAddon;
        })();
        try {
            return await loadingAddonPromise;
        } finally {
            loadingAddonPromise = null;
        }
    }

    function geometry(s) {
        return [s.width, s.height, s.left, s.top, s.components];
    }

    function pixelBuffer(s) {
        if (s.data instanceof Float32Array && s.data.byteOffset === 0 &&
            s.data.byteLength === s.data.buffer.byteLength) {
            return s.data.buffer;
        }
        return Float32Array.from(s.data).buffer;
    }

    function maskBuffer(s, maskFn) {
        var weights = new Float64Array(s.width * s.height);
        for (var y = 0; y < s.height; y++) {
            for (var x = 0; x < s.width; x++) {
                weights[y * s.width + x] = maskFn(s.left + x, s.top + y);
            }
        }
        return weights.buffer;
    }

    function measureLight(addon, s, maskFn, meter) {
        if (!meter.nativeBins) meter.nativeBins = new Float64Array(513);
        meter.weight = addon.measure(
            new Float64Array(geometry(s)).buffer,
            pixelBuffer(s),
            maskBuffer(s, maskFn),
            meter.nativeBins.buffer
        );
    }

    function trimmedReference(addon, meter) {
        return addon.reference(meter.nativeBins.buffer);
    }

    function calcHalo(addon, radius, lighting) {
        return addon.padding(new Float64Array([radius, lighting ? 1 : 0]).buffer);
    }

    function renderTile(addon, s, tile, radius, maskFn, sixteen, lightReference, neutralBase) {
        var length = 4 * (tile.right - tile.left) * (tile.bottom - tile.top);
        var output = sixteen ? new Uint16Array(length) : new Uint8Array(length);
        var params = new Float64Array(geometry(s).concat([
            tile.left,
            tile.top,
            tile.right,
            tile.bottom,
            radius,
            sixteen ? 1 : 0,
            lightReference === null ? -1 : lightReference,
            neutralBase ? 1 : 0
        ]));
        var changed = addon.render(params.buffer, pixelBuffer(s), maskBuffer(s, maskFn), output.buffer);
        return { output: output, changed: changed };
    }

    async function readImage(request) {
        var result = await request;
        var image = result.imageData;
        try {
            return {
                data: await image.getData({ chunky: true }),
                width: image.width,
                height: image.height,
                components: image.components,
                componentSize: image.componentSize,
                left: result.sourceBounds.left,
                top: result.sourceBounds.top
            };
        } finally {
            image.dispose();
        }
    }

    async function readRGB(imaging, constants, doc, options) {
        var sixteen = doc.bitsPerChannel === constants.BitsPerChannelType.SIXTEEN;
        var req = Object.assign({
            documentID: doc.id,
            colorSpace: 'RGB',
            colorProfile: PROFILE,
            componentSize: sixteen ? 16 : 8
        }, options || {});
        var image = await readImage(imaging.getPixels(req));
        if (sixteen) {
            image.data = Float32Array.from(image.data, function (value) { return value * 255 / 32768; });
        }
        return image;
    }

    function intersect(a, b) {
        return {
            left: Math.max(a.left, b.left),
            top: Math.max(a.top, b.top),
            right: Math.min(a.right, b.right),
            bottom: Math.min(a.bottom, b.bottom)
        };
    }

    async function maskFor(imaging, doc, tile) {
        var mask = await readImage(imaging.getSelection({ documentID: doc.id, sourceBounds: tile }));
        var divisor = { 8: 255, 16: 32768, 32: 1 }[mask.componentSize] || 255;
        return function (px, py) {
            var x = px - mask.left;
            var y = py - mask.top;
            if (x < 0 || x >= mask.width || y < 0 || y >= mask.height) return 0;
            return mask.data[(y * mask.width + x) * mask.components] / divisor;
        };
    }

    function buildTiles(area) {
        var list = [];
        for (var top = area.top; top < area.bottom; top += TILE_SIZE) {
            for (var left = area.left; left < area.right; left += TILE_SIZE) {
                list.push({
                    left: left,
                    top: top,
                    right: Math.min(area.right, left + TILE_SIZE),
                    bottom: Math.min(area.bottom, top + TILE_SIZE)
                });
            }
        }
        return list;
    }

    function runModal(ps, fn, commandName) {
        if (root.HuanmengPS && typeof root.HuanmengPS.runInModal === 'function') {
            return root.HuanmengPS.runInModal(fn, commandName);
        }
        return ps.core.executeAsModal(fn, { commandName: commandName });
    }

    /**
     * 执行一键中性灰生成
     * @param {'even'|'lighting'} mode
     * @param {{ opacity?: number, onProgress?: function({ value: number, label: string }) }} [options]
     */
    async function generate(mode, options) {
        var modeKey = mode === 'lighting' ? 'lighting' : 'even';
        var cfg = MODES[modeKey];
        var opts = options || {};
        var rawOpacity = (opts.opacity !== undefined && opts.opacity !== null && opts.opacity !== '')
            ? Number(opts.opacity)
            : cfg.defaultOpacity;
        var opacity = Math.max(10, Math.min(100, Math.round(isFinite(rawOpacity) ? rawOpacity : cfg.defaultOpacity)));
        var onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : null;

        if (typeof require !== 'function') {
            throw new Error('Photoshop API 不可用，请在 Photoshop 插件面板中运行。');
        }
        var ps = require('photoshop');
        var app = ps.app;
        var imaging = ps.imaging;
        var constants = ps.constants;

        function notifyProgress(ctx, value, label) {
            var clamped = Math.max(0, Math.min(1, Number(value) || 0));
            try { ctx.reportProgress({ value: clamped, commandName: label }); } catch (ignore) {}
            if (onProgress) {
                try { onProgress({ value: clamped, label: label }); } catch (ignore) {}
            }
        }

        return runModal(ps, async function (ctx) {
            if (!app.documents.length) throw new Error('请先打开一张 RGB 照片。');
            var doc = app.activeDocument;
            var sixteen = doc.bitsPerChannel === constants.BitsPerChannelType.SIXTEEN;
            if (doc.mode !== constants.DocumentMode.RGB ||
                (!sixteen && doc.bitsPerChannel !== constants.BitsPerChannelType.EIGHT)) {
                throw new Error('请使用 RGB 模式的 8 位或 16 位文档。');
            }

            var docW = (root.HuanmengCore && typeof root.HuanmengCore.toNumber === 'function') ? root.HuanmengCore.toNumber(doc.width) : Number(doc.width);
            var docH = (root.HuanmengCore && typeof root.HuanmengCore.toNumber === 'function') ? root.HuanmengCore.toNumber(doc.height) : Number(doc.height);
            var canvas = { left: 0, top: 0, right: Math.max(1, Math.round(docW || 0)), bottom: Math.max(1, Math.round(docH || 0)) };
            var selection = null;
            if (root.HuanmengPS && typeof root.HuanmengPS.getSelectionBoundsInModal === 'function') {
                try {
                    selection = await root.HuanmengPS.getSelectionBoundsInModal(doc);
                } catch (ignore) {}
            }
            if (!selection && doc.selection && doc.selection.bounds) {
                var rawDomSel = doc.selection.bounds;
                selection = (root.HuanmengPS && typeof root.HuanmengPS.normalizeBounds === 'function')
                    ? root.HuanmengPS.normalizeBounds(rawDomSel, doc)
                    : rawDomSel;
            }
            if (!selection) {
                try {
                    var bpSel = await ps.action.batchPlay([{
                        _obj: 'get',
                        _target: [{ _property: 'bounds' }, { _ref: 'selection' }]
                    }], { synchronousExecution: true });
                    var firstSel = bpSel && bpSel[0];
                    var rawSel = firstSel && (firstSel.bounds || firstSel.selectionBounds || firstSel);
                    if (rawSel && root.HuanmengPS && typeof root.HuanmengPS.normalizeBounds === 'function') {
                        selection = root.HuanmengPS.normalizeBounds(rawSel, doc);
                    }
                } catch (ignore) {}
            }
            if (!selection) throw new Error('请先选中要处理的区域。');
            var intSelection = {
                left: Math.floor(Number(selection.left) || 0),
                top: Math.floor(Number(selection.top) || 0),
                right: Math.ceil(Number(selection.right) || 0),
                bottom: Math.ceil(Number(selection.bottom) || 0)
            };
            var area = intersect(canvas, intSelection);
            if (area.right <= area.left || area.bottom <= area.top) {
                throw new Error('选区位于画布外。请重新选择要处理的区域。');
            }

            var addon = await loadAddon();
            var span = Math.min(area.right - area.left, area.bottom - area.top);
            var lighting = modeKey === 'lighting';
            var radius = lighting
                ? Math.max(3, Math.min(96, Math.round(span * 0.035)))
                : Math.max(4, Math.min(64, Math.round(Math.min(doc.width * 0.012, doc.height * 0.012, span * 0.023))));
            var halo = calcHalo(addon, radius, lighting);
            var name = cfg.layerName;
            var tileList = buildTiles(area);
            var total = tileList.length;
            var lightReference = null;
            var done = 0;

            if (lighting) {
                var meter = { weight: 0 };
                for (var mi = 0; mi < tileList.length; mi++) {
                    if (ctx.isCancelled) throw new Error('已取消。');
                    var mtile = tileList[mi];
                    var msrc = await readRGB(imaging, constants, doc, { sourceBounds: mtile, applyAlpha: false });
                    var mmask = await maskFor(imaging, doc, mtile);
                    measureLight(addon, msrc, mmask, meter);
                    done += 1;
                    notifyProgress(ctx, done / (2 * total), '正在测量选区明暗');
                }
                if (!meter.weight) throw new Error('选区内没有可处理的不透明像素。');
                lightReference = trimmedReference(addon, meter);
            }

            var token = null;
            if (ctx && ctx.hostControl && typeof ctx.hostControl.suspendHistory === 'function') {
                token = await ctx.hostControl.suspendHistory({ documentID: doc.id, name: name });
            }
            var commit = false;
            try {
                var first = doc.layers[0];
                var bottom = doc.layers[doc.layers.length - 1];
                var neutralBase = !!(bottom && bottom.isBackgroundLayer && bottom.visible);
                var layer = await doc.createLayer({
                    name: name,
                    blendMode: lighting ? constants.BlendMode.OVERLAY : constants.BlendMode.SOFTLIGHT,
                    opacity: opacity,
                    fillNeutral: neutralBase
                });
                if (first && doc.layers[0].id !== layer.id) {
                    await layer.move(first, constants.ElementPlacement.PLACEBEFORE);
                }
                layer.visible = false;

                var changes = 0;
                for (var ti = 0; ti < tileList.length; ti++) {
                    var tile = tileList[ti];
                    var left = tile.left;
                    var top = tile.top;
                    if (ctx.isCancelled) throw new Error('已取消。');
                    var padded = intersect(canvas, {
                        left: left - halo,
                        top: top - halo,
                        right: tile.right + halo,
                        bottom: tile.bottom + halo
                    });
                    var src = await readRGB(imaging, constants, doc, { sourceBounds: padded, applyAlpha: false });
                    var mask = await maskFor(imaging, doc, padded);
                    var rendered = renderTile(addon, src, tile, radius, mask, sixteen, lightReference, neutralBase);
                    if (rendered.changed) {
                        var image = await imaging.createImageDataFromBuffer(rendered.output, {
                            width: tile.right - left,
                            height: tile.bottom - top,
                            components: 4,
                            colorSpace: 'RGB',
                            colorProfile: ''
                        });
                        try {
                            await imaging.putPixels({
                                documentID: doc.id,
                                layerID: layer.id,
                                imageData: image,
                                replace: false,
                                targetBounds: { left: left, top: top }
                            });
                        } finally {
                            image.dispose();
                        }
                        changes += rendered.changed;
                    }
                    done += 1;
                    notifyProgress(ctx, done / (lighting ? 2 * total : total), '正在生成中性灰');
                }

                if (!changes) throw new Error('所选范围没有检测到可修正的明暗变化。');
                layer.visible = true;
                commit = true;
                return {
                    name: name,
                    mode: modeKey,
                    label: cfg.label,
                    blendLabel: cfg.blendLabel,
                    opacity: opacity,
                    width: Math.round(area.right - area.left),
                    height: Math.round(area.bottom - area.top),
                    bitDepth: sixteen ? 16 : 8,
                    changes: changes
                };
            } finally {
                if (token !== null && ctx && ctx.hostControl && typeof ctx.hostControl.resumeHistory === 'function') {
                    await ctx.hostControl.resumeHistory(token, commit);
                }
            }
        }, 'Aurora Studio · ' + cfg.label);
    }

    return {
        MODES: MODES,
        isSupported: isSupported,
        probeSupported: probeSupported,
        generate: generate
    };
});
