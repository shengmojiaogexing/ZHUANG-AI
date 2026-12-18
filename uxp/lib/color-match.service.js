// ============================================================
// color-match.service.js — AI 回图颜色校准（UXP / 桌面通用高性能版）
//
// 职责：将回传图像匹配到原图低频色彩（支持 Wavelet 与 Reinhard）。
// 优化亮点：
//   1. 对齐平移增加置信度门槛（默认 >= 0.45），大幅重绘时绝不误平移错色；
//   2. Reinhard 通道缩放比例做 [0.35, 2.8] 安全裁剪，杜绝低方差区域色彩爆表；
//   3. 4K-8K 超大图自动降采样到 <= 1024px 代理分辨率计算低频色偏场与共享蒙版，
//      再双线性上采样流式叠加回全分辨率原图，彻底杜绝单线程 UXP OOM 与卡死；
//   4. 清理掉 UXP 不支持的 <canvas> 死代码，纯 TypedArray 零外部依赖。
// ============================================================

(function (global) {
    'use strict';

    var srgbToLinear = null;
    var crcTable = null;
    var ALIGNMENT_DEFAULT_MIN_CONFIDENCE = 0.45;
    var PROXY_MAX_EDGE = 1024;
    var PROXY_PIXEL_THRESHOLD = 1024 * 1024;

    function initSrgbLut() {
        if (srgbToLinear) return;
        srgbToLinear = new Float32Array(256);
        for (var i = 0; i < 256; i++) {
            var c = i / 255;
            srgbToLinear[i] = c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
        }
    }

    function labCurve(value) {
        return value > 0.008856 ? Math.cbrt(value) : 7.787 * value + 16 / 116;
    }

    function inverseLabCurve(value) {
        var cubed = value * value * value;
        return cubed > 0.008856 ? cubed : (value - 16 / 116) / 7.787;
    }

    function linearToSrgb(value) {
        if (value <= 0) return 0;
        var result = value <= 0.0031308 ? value * 12.92 : 1.055 * Math.pow(value, 1 / 2.4) - 0.055;
        return Math.max(0, Math.min(255, Math.round(result * 255)));
    }

    function rgbaToLab(data, count) {
        initSrgbLut();
        var lightness = new Float32Array(count);
        var channelA = new Float32Array(count);
        var channelB = new Float32Array(count);
        for (var i = 0, p = 0; i < count; i++, p += 4) {
            var r = srgbToLinear[data[p]];
            var g = srgbToLinear[data[p + 1]];
            var b = srgbToLinear[data[p + 2]];
            var x = (0.4124 * r + 0.3576 * g + 0.1805 * b) / 0.95047;
            var y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
            var z = (0.0193 * r + 0.1192 * g + 0.9505 * b) / 1.08883;
            var fx = labCurve(x);
            var fy = labCurve(y);
            var fz = labCurve(z);
            lightness[i] = 116 * fy - 16;
            channelA[i] = 500 * (fx - fy);
            channelB[i] = 200 * (fy - fz);
        }
        return { L: lightness, a: channelA, b: channelB };
    }

    function meanAndStd(values, count, weights) {
        var sum = 0;
        var totalWeight = 0;
        var i;
        for (i = 0; i < count; i++) {
            var weight = weights ? weights[i] : 1;
            sum += values[i] * weight;
            totalWeight += weight;
        }
        if (totalWeight < 1e-6) {
            // 权重几乎全零时退回无权重统计，避免 sum=0 导致 Lab 均值归零拉黑画面
            sum = 0;
            for (i = 0; i < count; i++) sum += values[i];
            var rawMean = sum / Math.max(1, count);
            var rawSq = 0;
            for (i = 0; i < count; i++) {
                var d = values[i] - rawMean;
                rawSq += d * d;
            }
            return { mean: rawMean, std: Math.max(1e-4, Math.sqrt(rawSq / Math.max(1, count))) };
        }
        var mean = sum / totalWeight;
        var squared = 0;
        for (i = 0; i < count; i++) {
            var delta = values[i] - mean;
            squared += delta * delta * (weights ? weights[i] : 1);
        }
        return { mean: mean, std: Math.max(1e-4, Math.sqrt(squared / totalWeight)) };
    }

    function writeLabToRgba(lightness, channelA, channelB, data, count) {
        for (var i = 0, p = 0; i < count; i++, p += 4) {
            var fy = (lightness[i] + 16) / 116;
            var fx = fy + channelA[i] / 500;
            var fz = fy - channelB[i] / 200;
            var x = inverseLabCurve(fx) * 0.95047;
            var y = inverseLabCurve(fy);
            var z = inverseLabCurve(fz) * 1.08883;
            data[p] = linearToSrgb(3.2406 * x - 1.5372 * y - 0.4986 * z);
            data[p + 1] = linearToSrgb(-0.9689 * x + 1.8758 * y + 0.0415 * z);
            data[p + 2] = linearToSrgb(0.0557 * x - 0.204 * y + 1.057 * z);
        }
    }

    function applyReinhard(output, input, count, weights) {
        var outLab = rgbaToLab(output, count);
        var inLab = rgbaToLab(input, count);
        ['L', 'a', 'b'].forEach(function (key) {
            var outputStats = meanAndStd(outLab[key], count, weights);
            var inputStats = meanAndStd(inLab[key], count, weights);
            // 安全裁剪缩放比例，避免平坦纯色区域方差极小导致色彩爆表溢出
            var rawScale = inputStats.std / Math.max(1e-4, outputStats.std);
            var scale = Math.max(0.35, Math.min(2.8, isFinite(rawScale) ? rawScale : 1));
            for (var i = 0; i < count; i++) {
                outLab[key][i] = (outLab[key][i] - outputStats.mean) * scale + inputStats.mean;
            }
        });
        writeLabToRgba(outLab.L, outLab.a, outLab.b, output, count);
    }

    function blurHorizontal(source, target, width, height, radius) {
        for (var y = 0; y < height; y++) {
            var offset = y * width;
            var sum = 0;
            var count = 0;
            var x;
            var lead = Math.min(radius + 1, width);
            for (x = 0; x < lead; x++) { sum += source[offset + x]; count++; }
            target[offset] = sum / count;
            for (x = 1; x < width; x++) {
                var add = x + radius;
                var remove = x - radius - 1;
                if (add < width) { sum += source[offset + add]; count++; }
                if (remove >= 0) { sum -= source[offset + remove]; count--; }
                target[offset + x] = sum / count;
            }
        }
    }

    function blurVertical(source, target, width, height, radius) {
        for (var x = 0; x < width; x++) {
            var sum = 0;
            var count = 0;
            var y;
            var lead = Math.min(radius + 1, height);
            for (y = 0; y < lead; y++) { sum += source[y * width + x]; count++; }
            target[x] = sum / count;
            for (y = 1; y < height; y++) {
                var add = y + radius;
                var remove = y - radius - 1;
                if (add < height) { sum += source[add * width + x]; count++; }
                if (remove >= 0) { sum -= source[remove * width + x]; count--; }
                target[y * width + x] = sum / count;
            }
        }
    }

    function boxBlurThreePasses(buffer, temporary, width, height, radius) {
        for (var i = 0; i < 3; i++) {
            blurHorizontal(buffer, temporary, width, height, radius);
            blurVertical(temporary, buffer, width, height, radius);
        }
    }

    function computeWaveletDelta(output, input, width, height) {
        var count = width * height;
        var radius = Math.max(4, Math.round(Math.min(width, height) / 16));
        var outputLow = new Float32Array(count);
        var inputLow = new Float32Array(count);
        var temporary = new Float32Array(count);
        var deltas = [new Float32Array(count), new Float32Array(count), new Float32Array(count)];
        for (var channel = 0; channel < 3; channel++) {
            for (var i = 0, p = channel; i < count; i++, p += 4) {
                outputLow[i] = output[p];
                inputLow[i] = input[p];
            }
            boxBlurThreePasses(outputLow, temporary, width, height, radius);
            boxBlurThreePasses(inputLow, temporary, width, height, radius);
            var delta = deltas[channel];
            for (var j = 0; j < count; j++) {
                delta[j] = inputLow[j] - outputLow[j];
            }
        }
        return deltas;
    }

    function applyWavelet(output, input, width, height) {
        var deltas = computeWaveletDelta(output, input, width, height);
        var count = width * height;
        for (var channel = 0; channel < 3; channel++) {
            var delta = deltas[channel];
            for (var j = 0, q = channel; j < count; j++, q += 4) {
                output[q] = Math.max(0, Math.min(255, Math.round(output[q] + delta[j])));
            }
        }
    }

    function downsampleRgba(srcData, srcW, srcH, dstW, dstH) {
        var out = new Uint8ClampedArray(dstW * dstH * 4);
        var xRatio = srcW / dstW;
        var yRatio = srcH / dstH;
        for (var y = 0; y < dstH; y++) {
            var sy = Math.max(0, Math.min(srcH - 1, (y + 0.5) * yRatio - 0.5));
            var y0 = Math.floor(sy);
            var y1 = Math.min(srcH - 1, y0 + 1);
            var fy = sy - y0;
            for (var x = 0; x < dstW; x++) {
                var sx = Math.max(0, Math.min(srcW - 1, (x + 0.5) * xRatio - 0.5));
                var x0 = Math.floor(sx);
                var x1 = Math.min(srcW - 1, x0 + 1);
                var fx = sx - x0;
                var p00 = (y0 * srcW + x0) * 4;
                var p10 = (y0 * srcW + x1) * 4;
                var p01 = (y1 * srcW + x0) * 4;
                var p11 = (y1 * srcW + x1) * 4;
                var dst = (y * dstW + x) * 4;
                for (var c = 0; c < 4; c++) {
                    var top = srcData[p00 + c] + (srcData[p10 + c] - srcData[p00 + c]) * fx;
                    var bottom = srcData[p01 + c] + (srcData[p11 + c] - srcData[p01 + c]) * fx;
                    out[dst + c] = Math.round(top + (bottom - top) * fy);
                }
            }
        }
        return out;
    }

    function sampleBilinearScalar(grid, w, h, sx, sy) {
        var x = Math.max(0, Math.min(w - 1, sx));
        var y = Math.max(0, Math.min(h - 1, sy));
        var x0 = Math.floor(x);
        var y0 = Math.floor(y);
        var x1 = Math.min(w - 1, x0 + 1);
        var y1 = Math.min(h - 1, y0 + 1);
        var fx = x - x0;
        var fy = y - y0;
        var v00 = grid[y0 * w + x0];
        var v10 = grid[y0 * w + x1];
        var v01 = grid[y1 * w + x0];
        var v11 = grid[y1 * w + x1];
        var top = v00 + (v10 - v00) * fx;
        var bottom = v01 + (v11 - v01) * fx;
        return top + (bottom - top) * fy;
    }

    function pixelLuma(data, offset) {
        return data[offset] * 0.2126 + data[offset + 1] * 0.7152 + data[offset + 2] * 0.0722;
    }

    function buildEdgeProxy(imageData, maxEdge) {
        var width = imageData.width;
        var height = imageData.height;
        var scale = Math.min(1, (maxEdge || 128) / Math.max(width, height));
        var proxyWidth = Math.max(8, Math.round(width * scale));
        var proxyHeight = Math.max(8, Math.round(height * scale));
        var gray = new Float32Array(proxyWidth * proxyHeight);
        var edge = new Float32Array(proxyWidth * proxyHeight);
        var data = imageData.data;
        for (var y = 0; y < proxyHeight; y++) {
            var sourceY = Math.min(height - 1, Math.floor((y + 0.5) * height / proxyHeight));
            for (var x = 0; x < proxyWidth; x++) {
                var sourceX = Math.min(width - 1, Math.floor((x + 0.5) * width / proxyWidth));
                gray[y * proxyWidth + x] = pixelLuma(data, (sourceY * width + sourceX) * 4);
            }
        }
        for (var py = 1; py < proxyHeight - 1; py++) {
            for (var px = 1; px < proxyWidth - 1; px++) {
                var tl = gray[(py - 1) * proxyWidth + px - 1];
                var tc = gray[(py - 1) * proxyWidth + px];
                var tr = gray[(py - 1) * proxyWidth + px + 1];
                var ml = gray[py * proxyWidth + px - 1];
                var mr = gray[py * proxyWidth + px + 1];
                var bl = gray[(py + 1) * proxyWidth + px - 1];
                var bc = gray[(py + 1) * proxyWidth + px];
                var br = gray[(py + 1) * proxyWidth + px + 1];
                var gx = -tl - 2 * ml - bl + tr + 2 * mr + br;
                var gy = -tl - 2 * tc - tr + bl + 2 * bc + br;
                edge[py * proxyWidth + px] = Math.min(255, Math.sqrt(gx * gx + gy * gy) * 0.25);
            }
        }
        return { gray: gray, edge: edge, width: proxyWidth, height: proxyHeight, scaleX: proxyWidth / width, scaleY: proxyHeight / height };
    }

    function estimateTranslation(outputImageData, referenceImageData, maxOffset) {
        var source = buildEdgeProxy(outputImageData, 128);
        var reference = buildEdgeProxy(referenceImageData, 128);
        var width = Math.min(source.width, reference.width);
        var height = Math.min(source.height, reference.height);
        // 检测纹理能量：纯色或极平滑背景缺少可对齐结构，直接不平移
        var edgeSum = 0;
        var edgeCount = 0;
        for (var ey = 2; ey < height - 2; ey += 2) {
            for (var ex = 2; ex < width - 2; ex += 2) {
                edgeSum += Math.max(source.edge[ey * source.width + ex], reference.edge[ey * reference.width + ex]);
                edgeCount++;
            }
        }
        var meanEdge = edgeCount > 0 ? edgeSum / edgeCount : 0;
        if (meanEdge < 1.5) {
            return { dx: 0, dy: 0, confidence: 0, score: 1, samples: edgeCount, backend: 'cpu-sobel-flat-skip' };
        }

        var rangeX = Math.max(0, Math.min(18, Math.round((Number(maxOffset) || 0) * source.scaleX)));
        var rangeY = Math.max(0, Math.min(18, Math.round((Number(maxOffset) || 0) * source.scaleY)));
        var best = { score: Infinity, dx: 0, dy: 0, samples: 0, dist2: 0 };
        var second = Infinity;
        var zeroScore = Infinity;
        for (var dy = -rangeY; dy <= rangeY; dy++) {
            for (var dx = -rangeX; dx <= rangeX; dx++) {
                var total = 0;
                var weight = 0;
                var samples = 0;
                for (var y = 2; y < height - 2; y += 2) {
                    var ry = y + dy;
                    if (ry < 1 || ry >= height - 1) continue;
                    for (var x = 2; x < width - 2; x += 2) {
                        var rx = x + dx;
                        if (rx < 1 || rx >= width - 1) continue;
                        var a = source.edge[y * source.width + x];
                        var b = reference.edge[ry * reference.width + rx];
                        var localWeight = 8 + Math.max(a, b);
                        total += Math.abs(a - b) * localWeight;
                        weight += localWeight;
                        samples++;
                    }
                }
                var score = weight > 0 ? total / weight / 255 : Infinity;
                var dist2 = dx * dx + dy * dy;
                if (dx === 0 && dy === 0) zeroScore = score;
                var isBetter = score < best.score - 1e-6 || (Math.abs(score - best.score) <= 1e-6 && dist2 < best.dist2);
                if (isBetter) {
                    if (best.score < second) second = best.score;
                    best = { score: score, dx: dx, dy: dy, samples: samples, dist2: dist2 };
                } else if (score < second) {
                    second = score;
                }
            }
        }
        // 若非零偏移相比 (0,0) 没有显著更优，宁可保持不平移，避免纯色/重绘区域漂移
        var zeroGain = Number.isFinite(zeroScore) ? Math.max(0, zeroScore - best.score) : 0;
        if ((best.dx !== 0 || best.dy !== 0) && zeroGain < 0.003) {
            best = { score: zeroScore, dx: 0, dy: 0, samples: best.samples, dist2: 0 };
        }
        var gap = Number.isFinite(second) ? Math.max(0, second - best.score) : 0;
        var distinctiveness = (best.dx === 0 && best.dy === 0) ? 1 : Math.min(1, zeroGain * 35 + gap * 12);
        var confidence = Math.max(0, Math.min(1, ((1 - best.score * 2.2) * 0.75 + Math.min(0.25, gap * 8)) * (0.4 + 0.6 * distinctiveness)));
        return {
            dx: best.dx / Math.max(1e-6, source.scaleX),
            dy: best.dy / Math.max(1e-6, source.scaleY),
            confidence: confidence,
            score: best.score,
            samples: best.samples,
            backend: 'cpu-sobel-translation'
        };
    }

    function sampleBilinearRgba(data, width, height, x, y, target, offset) {
        var safeX = Math.max(0, Math.min(width - 1, x));
        var safeY = Math.max(0, Math.min(height - 1, y));
        var x0 = Math.floor(safeX);
        var y0 = Math.floor(safeY);
        var x1 = Math.min(width - 1, x0 + 1);
        var y1 = Math.min(height - 1, y0 + 1);
        var fx = safeX - x0;
        var fy = safeY - y0;
        var p00 = (y0 * width + x0) * 4;
        var p10 = (y0 * width + x1) * 4;
        var p01 = (y1 * width + x0) * 4;
        var p11 = (y1 * width + x1) * 4;
        for (var channel = 0; channel < 4; channel++) {
            var top = data[p00 + channel] + (data[p10 + channel] - data[p00 + channel]) * fx;
            var bottom = data[p01 + channel] + (data[p11 + channel] - data[p01 + channel]) * fx;
            target[offset + channel] = Math.round(top + (bottom - top) * fy);
        }
    }

    function alignReference(referenceImageData, dx, dy) {
        var width = referenceImageData.width;
        var height = referenceImageData.height;
        var aligned = new Uint8ClampedArray(referenceImageData.data.length);
        for (var y = 0; y < height; y++) {
            for (var x = 0; x < width; x++) {
                sampleBilinearRgba(referenceImageData.data, width, height, x + dx, y + dy, aligned, (y * width + x) * 4);
            }
        }
        return aligned;
    }

    function computeSharedContentMask(output, reference, width, height, featherRadius) {
        var count = width * height;
        var mask = new Float32Array(count);
        var shared = 0;
        for (var y = 1; y < height - 1; y++) {
            for (var x = 1; x < width - 1; x++) {
                var index = y * width + x;
                var offset = index * 4;
                if (output[offset + 3] < 12 || reference[offset + 3] < 12) continue;
                var outDx = Math.abs(pixelLuma(output, offset + 4) - pixelLuma(output, offset - 4));
                var refDx = Math.abs(pixelLuma(reference, offset + 4) - pixelLuma(reference, offset - 4));
                var outDy = Math.abs(pixelLuma(output, offset + width * 4) - pixelLuma(output, offset - width * 4));
                var refDy = Math.abs(pixelLuma(reference, offset + width * 4) - pixelLuma(reference, offset - width * 4));
                var structuralDelta = Math.abs(outDx - refDx) + Math.abs(outDy - refDy);
                var value = Math.max(0, Math.min(1, 1 - structuralDelta / 96));
                mask[index] = value;
                if (value > 0.25) shared++;
            }
        }
        var sharedRatio = shared / Math.max(1, count);
        // 局部人像精修（锐化五官/发丝/皮肤）边缘梯度变化较大，若把权重压到 0 会导致校色几乎看不出效果；
        // 当画面整体与原图结构相近时，为边缘保留平滑的保底校色权重（0.45~1.0），既防大改重绘串色又确保色温曝光完整对齐。
        if (sharedRatio >= 0.12) {
            for (var fi = 0; fi < count; fi++) {
                mask[fi] = 0.45 + 0.55 * mask[fi];
            }
        }
        var radius = Math.max(0, Math.min(24, Math.round(Number(featherRadius) || 0)));
        if (radius > 0) {
            var temporary = new Float32Array(count);
            blurHorizontal(mask, temporary, width, height, radius);
            blurVertical(temporary, mask, width, height, radius);
        }
        return { mask: mask, sharedRatio: sharedRatio };
    }

    function normalizeMatchOptions(methodOrOptions) {
        var source = methodOrOptions && typeof methodOrOptions === 'object'
            ? methodOrOptions
            : { method: methodOrOptions };
        var strength = Number(source.strength == null ? source.totalStrength : source.strength);
        if (!Number.isFinite(strength)) strength = 100;
        var minConf = Number(source.alignmentMinConfidence);
        if (!Number.isFinite(minConf)) minConf = ALIGNMENT_DEFAULT_MIN_CONFIDENCE;
        return {
            method: source.method === 'reinhard' ? 'reinhard' : 'wavelet',
            strength: Math.max(0, Math.min(100, strength)),
            preserveAlpha: source.preserveAlpha !== false,
            alignmentEnabled: source.alignmentEnabled !== false,
            alignmentMaxOffset: Math.max(0, Math.min(160, Number(source.alignmentMaxOffset == null ? 120 : source.alignmentMaxOffset) || 0)),
            alignmentMinConfidence: Math.max(0, Math.min(1, minConf)),
            featherRadius: Math.max(0, Math.min(128, Number(source.featherRadius == null ? 16 : source.featherRadius) || 0)),
            sharedMaskEnabled: source.sharedMaskEnabled !== false
        };
    }

    function blendCorrection(output, original, options, weights) {
        var amount = options.strength / 100;
        if (amount >= 1 && !weights && !options.preserveAlpha) return;
        for (var i = 0; i < output.length; i += 4) {
            var alphaWeight = options.preserveAlpha ? original[i + 3] / 255 : 1;
            var mixAmount = amount * alphaWeight * (weights ? weights[i / 4] : 1);
            output[i] = Math.round(original[i] + (output[i] - original[i]) * mixAmount);
            output[i + 1] = Math.round(original[i + 1] + (output[i + 1] - original[i + 1]) * mixAmount);
            output[i + 2] = Math.round(original[i + 2] + (output[i + 2] - original[i + 2]) * mixAmount);
            output[i + 3] = original[i + 3];
        }
    }

    function createImageDataLike(data, width, height) {
        if (typeof ImageData === 'function') return new ImageData(data, width, height);
        return { data: data, width: width, height: height };
    }

    function matchImageData(inputImageData, outputImageData, methodOrOptions) {
        if (!inputImageData || !inputImageData.data || !outputImageData || !outputImageData.data) {
            throw new Error('融合校色图像数据无效');
        }
        var width = Number(outputImageData.width) || 0;
        var height = Number(outputImageData.height) || 0;
        if (!width || !height || width !== Number(inputImageData.width) || height !== Number(inputImageData.height)) {
            throw new Error('融合校色图像尺寸不一致');
        }

        var options = normalizeMatchOptions(methodOrOptions);
        var useProxy = (width * height > PROXY_PIXEL_THRESHOLD) || Math.max(width, height) > 1280;

        // 高分辨率大图走 <=1024px 低频代理场计算，再双线性上采样流式写回全分辨率（保留 100% 锐度纹理，避免 4K-8K 内存溢出与卡顿）
        if (useProxy) {
            var pScale = Math.min(1, PROXY_MAX_EDGE / Math.max(width, height));
            var pw = Math.max(32, Math.round(width * pScale));
            var ph = Math.max(32, Math.round(height * pScale));
            var proxyInData = downsampleRgba(inputImageData.data, width, height, pw, ph);
            var proxyOutData = downsampleRgba(outputImageData.data, width, height, pw, ph);
            var proxyIn = { data: proxyInData, width: pw, height: ph };
            var proxyOut = { data: proxyOutData, width: pw, height: ph };

            var pAlign = options.alignmentEnabled
                ? estimateTranslation(proxyOut, proxyIn, Math.round(options.alignmentMaxOffset * pScale))
                : { dx: 0, dy: 0, confidence: 1, score: 0, samples: 0, backend: 'disabled' };
            var applyShift = options.alignmentEnabled
                && pAlign.confidence >= options.alignmentMinConfidence
                && (Math.abs(pAlign.dx) >= 0.5 || Math.abs(pAlign.dy) >= 0.5);
            pAlign.applied = applyShift;
            if (!applyShift) { pAlign.dx = 0; pAlign.dy = 0; }

            var alignedProxyIn = applyShift ? alignReference(proxyIn, pAlign.dx, pAlign.dy) : proxyInData;
            var pFeather = Math.max(2, Math.round(options.featherRadius * pScale));
            var pShared = options.sharedMaskEnabled
                ? computeSharedContentMask(proxyOutData, alignedProxyIn, pw, ph, pFeather)
                : { mask: null, sharedRatio: 1 };

            var deltas;
            if (options.method === 'reinhard') {
                var reinhardWork = new Uint8ClampedArray(proxyOutData);
                applyReinhard(reinhardWork, alignedProxyIn, pw * ph, pShared.mask);
                deltas = [new Float32Array(pw * ph), new Float32Array(pw * ph), new Float32Array(pw * ph)];
                for (var pi = 0, pp = 0; pi < pw * ph; pi++, pp += 4) {
                    deltas[0][pi] = reinhardWork[pp] - proxyOutData[pp];
                    deltas[1][pi] = reinhardWork[pp + 1] - proxyOutData[pp + 1];
                    deltas[2][pi] = reinhardWork[pp + 2] - proxyOutData[pp + 2];
                }
            } else {
                deltas = computeWaveletDelta(proxyOutData, alignedProxyIn, pw, ph);
            }

            var fullOut = new Uint8ClampedArray(outputImageData.data);
            var amount = options.strength / 100;
            var xScale = pw / width;
            var yScale = ph / height;
            var dR = deltas[0], dG = deltas[1], dB = deltas[2];
            var pMask = pShared.mask;
            // 在低分代理图上预乘 sharedMask * amount，全分辨率热循环只需做 1 次双线性坐标计算
            var pTotal = pw * ph;
            for (var k = 0; k < pTotal; k++) {
                var w = amount * (pMask ? pMask[k] : 1);
                dR[k] *= w;
                dG[k] *= w;
                dB[k] *= w;
            }
            var preserveAlpha = options.preserveAlpha;
            var pwMax = pw - 1;
            var phMax = ph - 1;

            for (var y = 0; y < height; y++) {
                var sy = (y + 0.5) * yScale - 0.5;
                if (sy < 0) sy = 0; else if (sy > phMax) sy = phMax;
                var y0 = sy | 0;
                var y1 = y0 < phMax ? y0 + 1 : phMax;
                var fy = sy - y0;
                var invFy = 1 - fy;
                var row0 = y0 * pw;
                var row1 = y1 * pw;
                var outRow = y * width * 4;
                for (var x = 0; x < width; x++) {
                    var idx = outRow + (x << 2);
                    var alphaW = preserveAlpha ? fullOut[idx + 3] * (1 / 255) : 1;
                    if (alphaW <= 1e-4) continue;
                    var sx = (x + 0.5) * xScale - 0.5;
                    if (sx < 0) sx = 0; else if (sx > pwMax) sx = pwMax;
                    var x0 = sx | 0;
                    var x1 = x0 < pwMax ? x0 + 1 : pwMax;
                    var fx = sx - x0;
                    var invFx = 1 - fx;
                    var w00 = invFx * invFy;
                    var w10 = fx * invFy;
                    var w01 = invFx * fy;
                    var w11 = fx * fy;
                    var i00 = row0 + x0;
                    var i10 = row0 + x1;
                    var i01 = row1 + x0;
                    var i11 = row1 + x1;
                    var dr = (dR[i00] * w00 + dR[i10] * w10 + dR[i01] * w01 + dR[i11] * w11) * alphaW;
                    var dg = (dG[i00] * w00 + dG[i10] * w10 + dG[i01] * w01 + dG[i11] * w11) * alphaW;
                    var db = (dB[i00] * w00 + dB[i10] * w10 + dB[i01] * w01 + dB[i11] * w11) * alphaW;
                    var nr = (fullOut[idx] + dr + 0.5) | 0;
                    var ng = (fullOut[idx + 1] + dg + 0.5) | 0;
                    var nb = (fullOut[idx + 2] + db + 0.5) | 0;
                    fullOut[idx] = nr < 0 ? 0 : (nr > 255 ? 255 : nr);
                    fullOut[idx + 1] = ng < 0 ? 0 : (ng > 255 ? 255 : ng);
                    fullOut[idx + 2] = nb < 0 ? 0 : (nb > 255 ? 255 : nb);
                }
            }

            var proxyResult = createImageDataLike(fullOut, width, height);
            try {
                proxyResult.analysis = {
                    alignment: {
                        dx: pAlign.dx / Math.max(1e-6, pScale),
                        dy: pAlign.dy / Math.max(1e-6, pScale),
                        confidence: pAlign.confidence,
                        applied: applyShift,
                        backend: pAlign.backend + '-proxy'
                    },
                    sharedRatio: pShared.sharedRatio,
                    method: options.method,
                    strength: options.strength,
                    featherRadius: options.featherRadius,
                    proxySize: pw + 'x' + ph
                };
            } catch (ignore) {}
            return proxyResult;
        }

        // 常规尺寸直接全分辨率精确计算
        var output = new Uint8ClampedArray(outputImageData.data);
        var original = new Uint8ClampedArray(output);
        var alignment = options.alignmentEnabled
            ? estimateTranslation(outputImageData, inputImageData, options.alignmentMaxOffset)
            : { dx: 0, dy: 0, confidence: 1, score: 0, samples: 0, backend: 'disabled' };
        var shouldAlign = options.alignmentEnabled
            && alignment.confidence >= options.alignmentMinConfidence
            && (Math.abs(alignment.dx) >= 0.5 || Math.abs(alignment.dy) >= 0.5);
        alignment.applied = shouldAlign;
        if (!shouldAlign) {
            alignment.dx = 0;
            alignment.dy = 0;
        }
        var input = shouldAlign
            ? alignReference(inputImageData, alignment.dx, alignment.dy)
            : new Uint8ClampedArray(inputImageData.data);
        var shared = options.sharedMaskEnabled
            ? computeSharedContentMask(original, input, width, height, options.featherRadius)
            : { mask: null, sharedRatio: 1 };
        if (options.method === 'reinhard') applyReinhard(output, input, width * height, shared.mask);
        else applyWavelet(output, input, width, height);
        blendCorrection(output, original, options, shared.mask);
        var result = createImageDataLike(output, width, height);
        try {
            result.analysis = {
                alignment: alignment,
                sharedRatio: shared.sharedRatio,
                method: options.method,
                strength: options.strength,
                featherRadius: options.featherRadius
            };
        } catch (ignore) {}
        return result;
    }

    function crc32(bytes, start, length) {
        if (!crcTable) {
            crcTable = new Uint32Array(256);
            for (var n = 0; n < 256; n++) {
                var c = n;
                for (var k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
                crcTable[n] = c;
            }
        }
        var crc = 0xFFFFFFFF;
        for (var i = start; i < start + length; i++) crc = crcTable[(crc ^ bytes[i]) & 0xFF] ^ (crc >>> 8);
        return (crc ^ 0xFFFFFFFF) >>> 0;
    }

    function injectSrgbChunk(png) {
        if (!png || png.length < 33) return png;
        var signature = [137, 80, 78, 71, 13, 10, 26, 10];
        for (var i = 0; i < 8; i++) if (png[i] !== signature[i]) return png;
        var ihdrLength = ((png[8] << 24) | (png[9] << 16) | (png[10] << 8) | png[11]) >>> 0;
        var ihdrEnd = 8 + 4 + 4 + ihdrLength + 4;
        for (var offset = ihdrEnd; offset + 12 <= png.length;) {
            var length = ((png[offset] << 24) | (png[offset + 1] << 16) | (png[offset + 2] << 8) | png[offset + 3]) >>> 0;
            var type = String.fromCharCode(png[offset + 4], png[offset + 5], png[offset + 6], png[offset + 7]);
            if (type === 'sRGB' || type === 'iCCP') return png;
            if (type === 'IDAT' || type === 'IEND') break;
            offset += 12 + length;
        }
        var chunk = new Uint8Array(13);
        chunk.set([0, 0, 0, 1, 115, 82, 71, 66, 0]);
        var crc = crc32(chunk, 4, 5);
        chunk[9] = (crc >>> 24) & 255;
        chunk[10] = (crc >>> 16) & 255;
        chunk[11] = (crc >>> 8) & 255;
        chunk[12] = crc & 255;
        var result = new Uint8Array(png.length + chunk.length);
        result.set(png.subarray(0, ihdrEnd), 0);
        result.set(chunk, ihdrEnd);
        result.set(png.subarray(ihdrEnd), ihdrEnd + chunk.length);
        return result;
    }

    function dataUrlToBytes(dataUrl) {
        var comma = dataUrl.indexOf(',');
        var binary = atob(dataUrl.slice(comma + 1));
        var bytes = new Uint8Array(binary.length);
        for (var i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        return bytes;
    }

    function bytesToPngDataUrl(bytes) {
        var chunks = [];
        for (var i = 0; i < bytes.length; i += 8192) {
            chunks.push(String.fromCharCode.apply(null, bytes.subarray(i, i + 8192)));
        }
        return 'data:image/png;base64,' + btoa(chunks.join(''));
    }

    function addSrgbProfile(dataUrl) {
        if (!/^data:image\/png;base64,/i.test(dataUrl || '')) return dataUrl;
        return bytesToPngDataUrl(injectSrgbChunk(dataUrlToBytes(dataUrl)));
    }

    global.HuanmengColorMatch = {
        matchImageData: matchImageData,
        normalizeMatchOptions: normalizeMatchOptions,
        addSrgbProfile: addSrgbProfile,
        injectSrgbChunk: injectSrgbChunk,
        estimateTranslation: estimateTranslation,
        computeSharedContentMask: computeSharedContentMask
    };
})(typeof globalThis !== 'undefined' ? globalThis : window);
