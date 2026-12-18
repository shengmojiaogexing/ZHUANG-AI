'use strict';

/**
 * nodegraph/engine.js — 节点图执行引擎（对齐 auto_pipeline/graph.py 的拓扑执行语义）
 *
 * 运行对象：Photoshop 当前打开的文档（底图由 PS 脚本导出；回贴/调色/导出均落回 PS 文档分层）。
 * 模型部分：识图/生图走插件自带渠道配置（autofix/ctx）；蒙版走插件内置 ONNX 人像模型；
 *           裁剪/回贴/颜色匹配/羽化等像素计算在本地完成。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { nativeImage } = require('electron');
const { PNG } = require('pngjs');
const adapter = require('./adapter');
const psOps = require('./ps-ops');
const masksMod = require('./masks');
const portraitMod = require('./portrait');
const { nearestRatio } = require('../autofix/eff-ratio');

const PART_CN = { full: '全图', face: '脸部', hair: '头发', upper: '上半身', chest: '胸部', lower: '下半身', top: '竖构图-上', bottom: '竖构图-下', left: '横构图-左', center: '横构图-中', right: '横构图-右', bg: '背景' };
const PART_DEF_TEXT = {
    face: 'face(脸部)：从发际线上方一点点到下巴下方一点点，只框面部本身（不包含头发主体，不含脖子以下）',
    hair: 'hair(头发)：全部头发，长发要框到发梢（及腰长发框到腰部）',
    upper: 'upper(上半身)：从脖子中间到大腿根（胯部）',
    chest: 'chest(胸部)：从脖子中间到腰部中间（锁骨到腰，胸腔区域）',
    lower: 'lower(下半身)：从胯部到脚跟（完整的腿，不含腰腹）'
};
const GEO_PARTS = ['top', 'bottom', 'left', 'center', 'right'];
const GEO_TALL = ['top', 'bottom'];
const GEO_WIDE = ['left', 'center', 'right'];
const REGION_PARTS = ['face', 'hair', 'upper', 'chest', 'lower'];
const PART_CN_SEQ = '①②③④⑤⑥⑦⑧⑨';

class NodeFailure extends Error {}

/* ==================== 图像基础工具 ==================== */

function cloneImg(img) {
    return { width: img.width, height: img.height, data: new Uint8ClampedArray(img.data) };
}

function fromNative(ni) {
    const sz = ni.getSize();
    const bmp = ni.toBitmap();
    const data = new Uint8ClampedArray(sz.width * sz.height * 4);
    for (let i = 0; i < data.length; i += 4) {
        data[i] = bmp[i + 2];
        data[i + 1] = bmp[i + 1];
        data[i + 2] = bmp[i];
        data[i + 3] = bmp[i + 3] == null ? 255 : bmp[i + 3];
    }
    return { width: sz.width, height: sz.height, data };
}

function toNative(img) {
    const buf = Buffer.alloc(img.width * img.height * 4);
    const d = img.data;
    for (let i = 0; i < d.length; i += 4) {
        buf[i] = d[i + 2];
        buf[i + 1] = d[i + 1];
        buf[i + 2] = d[i];
        buf[i + 3] = d[i + 3] == null ? 255 : d[i + 3];
    }
    return nativeImage.createFromBitmap(buf, { width: img.width, height: img.height });
}

function decodeFile(filePath) {
    if (!fs.existsSync(filePath)) throw new Error('图片文件不存在: ' + filePath);
    const ni = nativeImage.createFromPath(filePath);
    if (!ni || ni.isEmpty()) throw new Error('图片解码失败: ' + filePath);
    const img = fromNative(ni);
    // 保证不透明背景
    for (let i = 3; i < img.data.length; i += 4) if (img.data[i] === 0) img.data[i] = 255;
    return img;
}

function resizeImg(img, nw, nh) {
    nw = Math.max(1, Math.round(nw)); nh = Math.max(1, Math.round(nh));
    if (nw === img.width && nh === img.height) return img;
    const ni = toNative(img).resize({ width: nw, height: nh, quality: 'best' });
    return fromNative(ni);
}

function cropImg(img, box) {
    if (!box) return img;
    const x = Math.max(0, Math.min(img.width - 1, Math.round(box.x)));
    const y = Math.max(0, Math.min(img.height - 1, Math.round(box.y)));
    const w = Math.max(1, Math.min(img.width - x, Math.round(box.width)));
    const h = Math.max(1, Math.min(img.height - y, Math.round(box.height)));
    const ni = toNative(img).crop({ x, y, width: w, height: h });
    return fromNative(ni);
}

function writePng(img, filePath, opts) {
    const o = opts || {};
    const png = new PNG({ width: img.width, height: img.height });
    const src = img.data;
    const dst = png.data;
    dst.set(src);
    if (o.opaque) for (let i = 3; i < dst.length; i += 4) dst[i] = 255;
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, PNG.sync.write(png));
    return filePath;
}

function writeGrayPng(mask, w, h, filePath) {
    return masksMod.saveGrayPng(filePath, mask, w, h);
}

function encodeJpegBase64(img, maxSide, quality) {
    let work = img;
    const mx = Math.max(img.width, img.height);
    if (maxSide && mx > maxSide) {
        const s = maxSide / mx;
        work = resizeImg(img, img.width * s, img.height * s);
    }
    return toNative(work).toJPEG(quality || 92).toString('base64');
}

function saveJpegFromImg(img, filePath, quality) {
    const ni = toNative(img);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, ni.toJPEG(quality || 94));
    return filePath;
}

function alphaBounds(alphaCanvas, W, H) {
    let x0 = W, y0 = H, x1 = -1, y1 = -1;
    for (let y = 0; y < H; y++) {
        const row = y * W;
        for (let x = 0; x < W; x++) {
            if (alphaCanvas[row + x] > 0.002) {
                if (x < x0) x0 = x;
                if (x > x1) x1 = x;
                if (y < y0) y0 = y;
                if (y > y1) y1 = y;
            }
        }
    }
    if (x1 < x0) return null;
    return { x: x0, y: y0, width: x1 - x0 + 1, height: y1 - y0 + 1 };
}

/* ==================== 几何（对齐 backend geometry.py） ==================== */

function ratioOf(ratio) {
    const m = /^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/.exec(String(ratio || '').trim());
    return m && Number(m[1]) > 0 && Number(m[2]) > 0 ? Number(m[1]) / Number(m[2]) : 0;
}
function geoDefined(part, W, H) {
    if (GEO_TALL.includes(part)) return W < H;
    if (GEO_WIDE.includes(part)) return W > H;
    return true;
}
function geoBox(part, W, H) {
    if (GEO_TALL.includes(part)) {
        if (W >= H) return null;
        const s = W & ~1;
        return { x: 0, y: part === 'top' ? 0 : Math.max(0, H - s), width: s, height: s };
    }
    if (H >= W) return null;
    const s = H & ~1;
    const x = part === 'left' ? 0 : part === 'right' ? Math.max(0, W - s) : Math.max(0, Math.round((W - s) / 2)) & ~1;
    return { x, y: 0, width: s, height: s };
}
function squarify(b, W, H, padPct) {
    if (!b) return null;
    const g = 1 + (Number(padPct) || 0) / 100;
    let fw = Math.min(W, Math.max(64, b.w * g)), fh = Math.min(H, Math.max(64, b.h * g));
    const r = nearestRatio(Math.round(fw), Math.round(fh));
    const R = ratioOf(r);
    if (R > 0) {
        if (fw / fh < R) fw = Math.min(W, fh * R);
        else fh = Math.min(H, fw / R);
    }
    const w = Math.max(64, Math.round(fw)) & ~1;
    const h = Math.max(64, Math.round(fh)) & ~1;
    if (w > W || h > H) return { x: 0, y: 0, width: Math.min(w, W) & ~1, height: Math.min(h, H) & ~1 };
    let x = Math.round(b.x + b.w / 2 - w / 2);
    let y = Math.round(b.y + b.h / 2 - h / 2);
    x = Math.max(0, Math.min(W - w, x));
    y = Math.max(0, Math.min(H - h, y));
    return { x, y, width: w, height: h };
}
function normalizeBBoxToPixels(bbox, W, H) {
    if (!Array.isArray(bbox) || bbox.length !== 4) return null;
    let [y1, x1, y2, x2] = bbox.map(Number);
    if (![y1, x1, y2, x2].every(Number.isFinite)) return null;
    if (y2 < y1) { const t = y1; y1 = y2; y2 = t; }
    if (x2 < x1) { const t = x1; x1 = x2; x2 = t; }
    x1 = Math.max(0, Math.min(1000, x1)); x2 = Math.max(0, Math.min(1000, x2));
    y1 = Math.max(0, Math.min(1000, y1)); y2 = Math.max(0, Math.min(1000, y2));
    return {
        x: Math.round(x1 / 1000 * W),
        y: Math.round(y1 / 1000 * H),
        w: Math.round((x2 - x1) / 1000 * W),
        h: Math.round((y2 - y1) / 1000 * H)
    };
}
function stepBox(step, boxes, W, H) {
    const part = step.part || 'full';
    if (REGION_PARTS.includes(part) && boxes[part]) {
        const pad = step.pad != null ? step.pad : 30;
        return squarify(boxes[part], W, H, pad);
    }
    if (part === 'bg') {
        let raw = boxes.bg;
        if (!raw && step.bbox) raw = normalizeBBoxToPixels(step.bbox, W, H);
        if (!raw) return null;
        const pad = step.pad != null ? step.pad : 0;
        const g = 1 + Number(pad) / 100;
        const bw = Math.max(32, raw.w * g), bh = Math.max(32, raw.h * g);
        let w = Math.max(32, Math.round(bw)) & ~1, h = Math.max(32, Math.round(bh)) & ~1;
        w = Math.min(w, W & ~1); h = Math.min(h, H & ~1);
        const cx = raw.x + raw.w / 2, cy = raw.y + raw.h / 2;
        let x = Math.round(cx - w / 2), y = Math.round(cy - h / 2);
        x = Math.max(0, Math.min(W - w, x)); y = Math.max(0, Math.min(H - h, y));
        return { x, y, width: w, height: h };
    }
    if (GEO_PARTS.includes(part)) return geoBox(part, W, H);
    if (step.bbox) {
        const raw = normalizeBBoxToPixels(step.bbox, W, H);
        if (raw) return squarify(raw, W, H, step.pad != null ? step.pad : 0);
    }
    return null;
}
function stepRatio(step, box, W, H) {
    if (box) return nearestRatio(box.width, box.height);
    if (REGION_PARTS.includes(step.part)) return nearestRatio(W, H);
    const r = step.ratio;
    if (r && r !== '跟原图' && r !== 'Auto') return r;
    return nearestRatio(W, H);
}
function stepSize(step) {
    return ['1K', '2K', '4K'].includes(step.tier) ? step.tier : '2K';
}
function mockBoxes(parts, W, H) {
    const S = Math.min(W, H);
    const at = { face: [0.5, 0.22, 0.28], hair: [0.5, 0.28, 0.42], upper: [0.5, 0.5, 0.5], chest: [0.5, 0.4, 0.36], lower: [0.5, 0.78, 0.5] };
    const boxes = {};
    for (const p of parts) {
        const a = at[p] || [0.5, 0.5, 0.5];
        const side = Math.round(S * a[2]);
        boxes[p] = { x: Math.round(W * a[0] - side / 2), y: Math.round(H * a[1] - side / 2), w: side, h: side };
    }
    return boxes;
}

/* ==================== 调色/生成控制参数 ==================== */

function applyCtl(text, ctl) {
    const pv = (ctl && ctl.params) || {}, bv = (ctl && ctl.blanks) || {};
    let out = String(text || '');
    out = out.replace(/(@param:([^"\s:]+?)"\s*:\s*)([-\d.]+)/g, (m, pre, name) =>
        (pv[name] != null && !/_(desc|label|note|range)$/.test(name)) ? (pre + (Math.round(pv[name] * 100) / 100)) : m);
    out = out.replace(/【填空:([^=】]+?)(?:=([^】]*))?】/g, (m, name, def) => (bv[name] != null) ? bv[name] : (def || ''));
    return out;
}

function mockEnhance(img) {
    // 离线 mock 生成：温和提对比/饱和/暖色，便于验证候选层与回贴路径
    const out = cloneImg(img);
    const d = out.data;
    for (let i = 0; i < d.length; i += 4) {
        let r = d[i], g = d[i + 1], b = d[i + 2];
        const gray = 0.299 * r + 0.587 * g + 0.114 * b;
        r = gray + (r - gray) * 1.18; g = gray + (g - gray) * 1.18; b = gray + (b - gray) * 1.18;
        r = (r - 128) * 1.1 + 128 + 6; g = (g - 128) * 1.1 + 128 + 3; b = (b - 128) * 1.1 + 128 - 4;
        d[i] = Math.max(0, Math.min(255, r));
        d[i + 1] = Math.max(0, Math.min(255, g));
        d[i + 2] = Math.max(0, Math.min(255, b));
    }
    return out;
}

/* ==================== 蒙版/合成数学工具 ==================== */

function clamp01(v) { return v < 0 ? 0 : (v > 1 ? 1 : v); }

function dilateMask(src, w, h, px) {
    const r = Math.round(px);
    if (r <= 0) return src;
    // 可分离 max filter 近似圆形核
    const tmp = new Float32Array(w * h);
    for (let y = 0; y < h; y++) {
        const row = y * w;
        for (let x = 0; x < w; x++) {
            let mx = 0;
            const xa = Math.max(0, x - r), xb = Math.min(w - 1, x + r);
            for (let xx = xa; xx <= xb; xx++) { const v = src[row + xx]; if (v > mx) mx = v; }
            tmp[row + x] = mx;
        }
    }
    const dst = new Float32Array(w * h);
    for (let y = 0; y < h; y++) {
        const ya = Math.max(0, y - r), yb = Math.min(h - 1, y + r);
        for (let x = 0; x < w; x++) {
            let mx = 0;
            for (let yy = ya; yy <= yb; yy++) { const v = tmp[yy * w + x]; if (v > mx) mx = v; }
            dst[y * w + x] = mx;
        }
    }
    return dst;
}

function boxBlur1D(src, w, h, r, horiz) {
    const dst = new Float32Array(w * h);
    const rad = Math.max(0, Math.round(r));
    if (!rad) { dst.set(src); return dst; }
    const len = horiz ? w : h;
    const outer = horiz ? h : w;
    const win = rad * 2 + 1;
    for (let o = 0; o < outer; o++) {
        const at = (i) => horiz ? src[o * w + i] : src[i * w + o];
        let sum = 0;
        for (let i = -rad; i <= rad; i++) sum += at(Math.max(0, Math.min(len - 1, i)));
        for (let i = 0; i < len; i++) {
            const out = sum / win;
            if (horiz) dst[o * w + i] = out; else dst[i * w + o] = out;
            sum -= at(Math.max(0, Math.min(len - 1, i - rad)));
            sum += at(Math.max(0, Math.min(len - 1, i + rad + 1)));
        }
    }
    return dst;
}

function blurMask(src, w, h, r, passes) {
    let cur = src;
    const rr = Math.max(0, Math.round(r));
    if (!rr) return cur;
    const n = passes || 2;
    for (let i = 0; i < n; i++) {
        cur = boxBlur1D(cur, w, h, rr, true);
        cur = boxBlur1D(cur, w, h, rr, false);
    }
    return cur;
}

function cropMaskRect(mask, W, H, box) {
    if (!box) return mask;
    const x = Math.max(0, Math.round(box.x)), y = Math.max(0, Math.round(box.y));
    const w = Math.max(1, Math.min(W - x, Math.round(box.width)));
    const h = Math.max(1, Math.min(H - y, Math.round(box.height)));
    const out = new Float32Array(w * h);
    for (let yy = 0; yy < h; yy++) {
        const srcOff = (y + yy) * W + x;
        out.set(mask.subarray(srcOff, srcOff + w), yy * w);
    }
    return out;
}

function softAlpha(editCrop, w, h, feather, strength, protectCrop) {
    let a;
    const f = Math.max(0, Math.round(feather));
    if (f <= 0) {
        a = new Float32Array(w * h);
        for (let i = 0; i < w * h; i++) a[i] = editCrop[i] > 0.05 ? 1 : 0;
    } else {
        const blurred = blurMask(editCrop, w, h, Math.max(1, Math.round(f / 2)), 2);
        // 支撑域：只允许向外 feather/2 扩散
        const bin = new Float32Array(w * h);
        for (let i = 0; i < w * h; i++) bin[i] = editCrop[i] > 0.05 ? 1 : 0;
        const support = dilateMask(bin, w, h, Math.max(1, Math.round(f / 2)));
        a = new Float32Array(w * h);
        for (let i = 0; i < w * h; i++) a[i] = clamp01(blurred[i]) * clamp01(support[i]);
    }
    if (protectCrop) {
        for (let i = 0; i < w * h; i++) a[i] = a[i] * (1 - clamp01(protectCrop[i]));
    }
    for (let i = 0; i < w * h; i++) a[i] = clamp01(a[i] * strength);
    return a;
}

// sRGB → Lab（D65）
const LIN = new Float32Array(256);
for (let i = 0; i < 256; i++) { const c = i / 255; LIN[i] = c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); }
const F_MIN = 6 / 29;
const F_T0 = F_MIN * F_MIN * F_MIN;
const F_T1 = F_MIN * F_MIN;
const F_T2 = 1 / (3 * F_MIN * F_MIN);
function fLab(t) { return t > F_T0 ? Math.cbrt(t) : t * F_T2 + 4 / 29; }
function invfLab(t) { return t > F_MIN ? t * t * t : 3 * F_MIN * F_MIN * (t - 4 / 29); }
function rgbToLab(r, g, b) {
    const R = LIN[r | 0], G = LIN[g | 0], B = LIN[b | 0];
    const X = (0.4124 * R + 0.3576 * G + 0.1805 * B) / 0.95047;
    const Y = (0.2126 * R + 0.7152 * G + 0.0722 * B) / 1.0;
    const Z = (0.0193 * R + 0.1192 * G + 0.9505 * B) / 1.08883;
    const fx = fLab(X), fy = fLab(Y), fz = fLab(Z);
    return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}
function labToRgb(L, a, b) {
    const fy = (L + 16) / 116, fx = fy + a / 500, fz = fy - b / 200;
    const X = invfLab(fx) * 0.95047, Y = invfLab(fy), Z = invfLab(fz) * 1.08883;
    let R = 3.2406 * X - 1.5372 * Y - 0.4986 * Z;
    let G = -0.9689 * X + 1.8758 * Y + 0.0415 * Z;
    let B = 0.0557 * X - 0.2040 * Y + 1.0570 * Z;
    const gam = (c) => {
        c = clamp01(c);
        return 255 * (c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055);
    };
    return [gam(R), gam(G), gam(B)];
}

function colorMatchPatch(patch, base, box, editCrop, strength) {
    if (!box || strength <= 0) return patch;
    const W = base.width, H = base.height;
    const x = Math.round(box.x), y = Math.round(box.y), w = Math.round(box.width), h = Math.round(box.height);
    const r = 24;
    const ex0 = Math.max(0, x - r), ey0 = Math.max(0, y - r);
    const ex1 = Math.min(W, x + w + r), ey1 = Math.min(H, y + h + r);
    if (ex1 <= ex0 || ey1 <= ey0) return patch;
    // 背景环 Lab 均值
    let rl = 0, ra = 0, rb = 0, rc = 0;
    const bd = base.data;
    for (let yy = ey0; yy < ey1; yy++) {
        for (let xx = ex0; xx < ex1; xx++) {
            if (xx >= x && xx < x + w && yy >= y && yy < y + h) continue;
            const o = (yy * W + xx) * 4;
            const lab = rgbToLab(bd[o], bd[o + 1], bd[o + 2]);
            rl += lab[0]; ra += lab[1]; rb += lab[2]; rc++;
        }
    }
    if (rc < 50) return patch;
    const ring = [rl / rc, ra / rc, rb / rc];
    // 补丁内编辑区 Lab 均值
    const pd = patch.data;
    let pl = 0, pa = 0, pb = 0, pc = 0;
    const pw = patch.width, ph = patch.height;
    for (let yy = 0; yy < ph; yy++) {
        for (let xx = 0; xx < pw; xx++) {
            if (editCrop && editCrop.width === pw && editCrop.height === ph) {
                if (editCrop.data[yy * pw + xx] <= 0.5) continue;
            }
            const o = (yy * pw + xx) * 4;
            const lab = rgbToLab(pd[o], pd[o + 1], pd[o + 2]);
            pl += lab[0]; pa += lab[1]; pb += lab[2]; pc++;
        }
    }
    if (pc < 30) { pl = 0; pa = 0; pb = 0; pc = 0; for (let i = 0; i < pw * ph; i++) { const o = i * 4; const lab = rgbToLab(pd[o], pd[o + 1], pd[o + 2]); pl += lab[0]; pa += lab[1]; pb += lab[2]; pc++; } }
    if (!pc) return patch;
    const pm = [pl / pc, pa / pc, pb / pc];
    const d = [(ring[0] - pm[0]) * strength, (ring[1] - pm[1]) * strength, (ring[2] - pm[2]) * strength];
    if (Math.abs(d[0]) > 6) d[0] = Math.max(-6, Math.min(6, d[0]));
    d[1] = Math.max(-8, Math.min(8, d[1]));
    d[2] = Math.max(-8, Math.min(8, d[2]));
    const out = cloneImg(patch);
    const od = out.data;
    for (let yy = 0; yy < ph; yy++) {
        for (let xx = 0; xx < pw; xx++) {
            const o = (yy * pw + xx) * 4;
            let lab = rgbToLab(pd[o], pd[o + 1], pd[o + 2]);
            lab = [lab[0] + d[0], lab[1] + d[1], lab[2] + d[2]];
            const rgb = labToRgb(lab[0], lab[1], lab[2]);
            od[o] = rgb[0]; od[o + 1] = rgb[1]; od[o + 2] = rgb[2];
        }
    }
    return out;
}

function measureEdgeDeltaE(patch, base, box, editCrop) {
    if (!box) return 0;
    const W = base.width, H = base.height;
    const x = Math.round(box.x), y = Math.round(box.y), w = Math.round(box.width), h = Math.round(box.height);
    if (w < 6 || h < 6) return 0;
    const r = 16;
    const ex0 = Math.max(0, x - r), ey0 = Math.max(0, y - r);
    const ex1 = Math.min(W, x + w + r), ey1 = Math.min(H, y + h + r);
    let rl = 0, ra = 0, rb = 0, rc = 0;
    const bd = base.data;
    for (let yy = ey0; yy < ey1; yy++) {
        for (let xx = ex0; xx < ex1; xx++) {
            if (xx >= x && xx < x + w && yy >= y && yy < y + h) continue;
            const o = (yy * W + xx) * 4;
            const lab = rgbToLab(bd[o], bd[o + 1], bd[o + 2]);
            rl += lab[0]; ra += lab[1]; rb += lab[2]; rc++;
        }
    }
    if (rc < 20) return 0;
    const ring = [rl / rc, ra / rc, rb / rc];
    const pd = patch.data, pw = patch.width, ph = patch.height;
    // 补丁内边缘带（向内 4px）
    let el = 0, ea = 0, eb = 0, ec = 0;
    const band = 4;
    for (let yy = 0; yy < ph; yy++) {
        for (let xx = 0; xx < pw; xx++) {
            const nearEdge = xx < band || yy < band || xx >= pw - band || yy >= ph - band;
            if (!nearEdge) continue;
            if (editCrop && editCrop.width === pw && editCrop.height === ph && editCrop.data[yy * pw + xx] <= 0.5) continue;
            const o = (yy * pw + xx) * 4;
            const lab = rgbToLab(pd[o], pd[o + 1], pd[o + 2]);
            el += lab[0]; ea += lab[1]; eb += lab[2]; ec++;
        }
    }
    if (ec < 20) return 0;
    const d0 = (el / ec - ring[0]), d1 = (ea / ec - ring[1]), d2 = (eb / ec - ring[2]);
    return Math.sqrt(d0 * d0 + d1 * d1 + d2 * d2);
}

function fitGeneratedToBox(gen, box, W, H, ratio) {
    let work = gen;
    if (box) {
        const R = ratioOf(ratio) || (box.width / box.height);
        if (R > 0) {
            const cur = work.width / work.height;
            if (Math.abs(cur - R) > 1e-3) {
                if (cur > R) {
                    const nw = Math.max(1, Math.min(work.width, Math.round(work.height * R)));
                    const x0 = Math.floor((work.width - nw) / 2);
                    work = cropImg(work, { x: x0, y: 0, width: nw, height: work.height });
                } else {
                    const nh = Math.max(1, Math.min(work.height, Math.round(work.width / R)));
                    const y0 = Math.floor((work.height - nh) / 2);
                    work = cropImg(work, { x: 0, y: y0, width: work.width, height: nh });
                }
            }
        }
        return resizeImg(work, box.width, box.height);
    }
    return resizeImg(work, W, H);
}

function detectRegionsFetch(ctx, img, parts, det, retries) {
    const runOnce = async () => {
        const rc = ctx.chatResolveDet(det);
        if (rc.err) return { ok: false, error: rc.err };
        const base = rc.base;
        const key = ctx.cleanKey ? ctx.cleanKey(rc.key) : String(rc.key || '').replace(/\s+/g, '');
        const model = (det && det.model) || rc.model;
        if (!key) return { ok: false, error: '识图渠道未配置 Key' };
        const b64 = encodeJpegBase64(img, 1024, 85);
        const prompt = '请检测图中主要人物（真人或动漫角色均可）的以下部位，给出每个部位的紧贴边界框：\n'
            + parts.map((p) => '- ' + (PART_DEF_TEXT[p] || p)).join('\n')
            + '\n直接只输出一个JSON对象，不要任何思考过程、解释或代码块标记。格式：{"face":[ymin,xmin,ymax,xmax],...}\n'
            + '坐标为相对整张图的0-1000归一化整数（ymin=框上边,xmin=框左边,ymax=框下边,xmax=框右边）。图中不存在或完全出画的部位值为null。';
        const post = async (url, body, pick) => {
            const ctrl = new AbortController();
            const timer = setTimeout(() => ctrl.abort(), 120000);
            try {
                const resp = await fetch(url, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Authorization': 'Bearer ' + key },
                    body: Buffer.from(JSON.stringify(body), 'utf8'),
                    signal: ctrl.signal
                });
                if (!resp.ok) {
                    let detail = '';
                    try { const j = await resp.json(); detail = (j.error && (j.error.message || j.error.type)) || j.message || ''; } catch (_) {}
                    return { ok: false, error: 'HTTP ' + resp.status + (detail ? ' — ' + String(detail).slice(0, 100) : '') };
                }
                const data = await resp.json();
                const t = pick(data);
                return t ? { ok: true, text: String(t).trim() } : { ok: false, error: '无文本回复' };
            } catch (e) {
                return { ok: false, error: e.name === 'AbortError' ? '超时(120秒)' : (e.message || String(e)) };
            } finally { clearTimeout(timer); }
        };
        const clean = (t) => ctx.cleanModelText ? ctx.cleanModelText(t) : String(t || '');
        let g = await post(base + '/v1beta/models/' + model + ':generateContent', {
            contents: [{ role: 'user', parts: [{ text: prompt }, { inlineData: { mimeType: 'image/jpeg', data: b64 } }] }],
            generationConfig: { temperature: 0.1, topP: 0.9, maxOutputTokens: 8192 }
        }, (data) => {
            const cand = data.candidates && data.candidates[0];
            const ps = (cand && cand.content && cand.content.parts) || [];
            const raw = ps.filter((x) => x && x.text != null && !x.thought).map((x) => x.text).join('');
            return clean(raw);
        });
        let txt = g.ok ? g.text : null;
        if (!txt) {
            const o = await post(base + '/v1/chat/completions', {
                model,
                messages: [{ role: 'user', content: [{ type: 'text', text: prompt }, { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + b64 } }] }],
                temperature: 0.1, max_tokens: 8192
            }, (data) => clean(data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content));
            if (o.ok) txt = o.text;
            else return { ok: false, error: g.error + '；改道OpenAI端点也失败: ' + o.error };
        }
        const mfence = txt.match(/```[a-zA-Z]*\s*\n?([\s\S]*?)```/);
        if (mfence) txt = mfence[1].trim();
        const js = txt.match(/\{[\s\S]*\}/);
        if (!js) return { ok: false, error: '识图返回不含JSON: ' + txt.slice(0, 80) };
        let j;
        try { j = JSON.parse(js[0]); } catch (e) { return { ok: false, error: '识图JSON解析失败: ' + txt.slice(0, 80) }; }
        const sz = img;
        const boxes = {};
        for (const p of parts) {
            const a = j[p];
            if (Array.isArray(a) && a.length === 4 && a.every((v) => typeof v === 'number')) {
                let [y1, x1, y2, x2] = a;
                if (y2 < y1) { const t = y1; y1 = y2; y2 = t; }
                if (x2 < x1) { const t = x1; x1 = x2; x2 = t; }
                const b = {
                    x: Math.max(0, Math.round(x1 / 1000 * sz.width)),
                    y: Math.max(0, Math.round(y1 / 1000 * sz.height)),
                    w: Math.round((x2 - x1) / 1000 * sz.width),
                    h: Math.round((y2 - y1) / 1000 * sz.height)
                };
                boxes[p] = (b.w >= 24 && b.h >= 24) ? b : null;
            } else boxes[p] = null;
        }
        return { ok: true, boxes, model };
    };
    return (async () => {
        const n = Math.max(1, Math.min(5, Number(retries) || 1));
        let last = null;
        for (let a = 1; a <= n; a++) {
            const r = await runOnce();
            if (r.ok) return r;
            last = r;
            if (a < n) await new Promise((res) => setTimeout(res, 1200));
        }
        return last;
    })();
}

/* ==================== 主入口 ==================== */

async function runGraph(options) {
    const opts = options || {};
    const rawGraph = typeof opts.rawGraph === 'string' ? JSON.parse(opts.rawGraph) : opts.rawGraph;
    const parsed = adapter.normalizeGraph(rawGraph);
    if (!parsed.ok) {
        return { ok: false, status: 'invalid', error: parsed.error, warnings: parsed.warnings, nodes: {}, logs: [] };
    }
    const graph = parsed.graph;
    const nodes = graph.nodes;
    const edges = graph.edges;
    const byId = {};
    for (const n of nodes) byId[n.id] = n;
    const settings = graph.settings;
    const order = parsed.order;

    const stamp = new Date();
    const pad2 = (x) => String(x).padStart(2, '0');
    const ts = stamp.getFullYear() + pad2(stamp.getMonth() + 1) + pad2(stamp.getDate()) + '_' + pad2(stamp.getHours()) + pad2(stamp.getMinutes()) + pad2(stamp.getSeconds());
    const safeName = (graph.name || 'nodegraph').replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 40) || 'nodegraph';
    const outDir = path.resolve(opts.outDir && String(opts.outDir).trim() ? opts.outDir : path.join(os.homedir(), 'Documents', 'Aurora-NodeGraph', safeName + '_' + ts));
    const workDir = path.join(outDir, '_work');
    const layersDir = path.join(outDir, 'layers');
    const masksDir = path.join(outDir, 'masks');
    const genDir = path.join(outDir, '_gen');
    for (const d of [outDir, workDir, layersDir, masksDir, genDir]) fs.mkdirSync(d, { recursive: true });

    const logLines = [];
    const emitFn = typeof opts.onEvent === 'function' ? opts.onEvent : () => {};
    const emit = (ev) => { try { emitFn(ev); } catch (_) {} };
    const log = (msg, level) => {
        const line = '[' + new Date().toLocaleTimeString('zh-CN', { hour12: false }) + '] ' + msg;
        logLines.push(line);
        emit({ type: 'log', level: level || 'info', message: msg });
    };
    const checkStop = () => {
        if (opts.signal && opts.signal.aborted) throw new NodeFailure('已停止');
        if (typeof opts.isStopped === 'function' && opts.isStopped()) throw new NodeFailure('已停止');
    };

    const useMockOpt = opts.mock;
    const useMock = useMockOpt !== undefined && useMockOpt !== null
        ? !!useMockOpt
        : (settings.mock || adapter.boolOf(opts.configMock, false));
    const skipColor = !!opts.skipColor || !!settings.skip_color;
    const forbidParts = new Set(settings.forbid_parts || []);

    const nodeStates = {};
    for (const n of nodes) {
        nodeStates[n.id] = {
            id: n.id, type: n.type, label: n.label, supported: n.supported,
            status: 'pending', elapsed_ms: 0, summary: '', error: ''
        };
    }
    const emitProgress = (extra) => {
        emit(Object.assign({ type: 'progress', nodes: JSON.parse(JSON.stringify(nodeStates)), logs: logLines.slice(-100) }, extra || {}));
    };

    // 输入端口映射
    const inMap = {};
    edges.forEach((e, idx) => {
        const k = e.to + '.' + e.toPort;
        if (!inMap[k]) inMap[k] = [];
        inMap[k].push({ from: e.from, fromPort: e.fromPort, idx });
    });
    const outputs = {};
    const getOne = (nid, port) => {
        const list = inMap[nid + '.' + port] || [];
        for (const it of list) {
            const o = outputs[it.from];
            if (o && it.fromPort in o) return o[it.fromPort];
        }
        return null;
    };

    const rt = {
        W: 0, H: 0,
        base: null, canvas: null,
        docInfo: null,
        boxes: {}, detectInfo: {},
        masks: null, masksInfo: {}, maskCfg: { protect_person: true, dilate_px: 12 },
        layers: [], steps: [], stamps: [], portraits: [], warnings: [],
        genCalls: 0, genFail: 0,
        colorResult: null, colorPlan: null,
        exportInfo: null, psdPath: '', jpgPath: '',
        workDir, layersDir, masksDir, genDir
    };

    const ctx = opts.ctx;
    const nodeSeq = { n: 0 };

    const handlers = {
        async input(node) {
            const p = node.params;
            let sourceImg = null;
            let sourceDesc = '';
            if (p.file && fs.existsSync(p.file)) {
                sourceImg = decodeFile(p.file);
                sourceDesc = '本地文件 ' + path.basename(p.file);
            } else {
                const capPath = path.join(workDir, 'input_doc.png');
                const rep = await psOps.captureActiveDoc(capPath);
                rt.docInfo = Object.assign({}, rep.info || {});
                sourceImg = decodeFile(capPath);
                sourceDesc = '当前 PS 文档「' + ((rt.docInfo.docName) || '未命名') + '」' + sourceImg.width + '×' + sourceImg.height;
            }
            rt.W = sourceImg.width; rt.H = sourceImg.height;
            rt.base = sourceImg;
            rt.canvas = cloneImg(sourceImg);
            writePng(rt.base, path.join(workDir, 'base.png'), { opaque: true });
            return { out: { image: { width: rt.W, height: rt.H, base: rt.base } }, summary: '底图 ' + rt.W + '×' + rt.H + '（' + sourceDesc + '）' };
        },

        async detect(node) {
            const p = node.params;
            let parts = Array.isArray(p.parts) ? p.parts.slice() : [];
            if (!parts.length) {
                for (const e of edges) {
                    if (e.from === node.id && e.fromPort === 'boxes') {
                        const cn = byId[e.to];
                        if (cn && cn.type === 'crop' && cn.params.part && cn.params.part !== 'full' && cn.params.part !== 'bg' && !parts.includes(cn.params.part)) parts.push(cn.params.part);
                        if (cn && cn.type === 'crop' && cn.params.part === 'bg' && cn.params.bbox && !parts.includes('bg')) parts.push('bg');
                    }
                }
            }
            if (!parts.length) {
                rt.detectInfo = { needed_parts: [], ok: true, model: 'none' };
                return { out: { boxes: { boxes: {}, parts: [], info: rt.detectInfo } }, summary: '未指定识图部位（空框）' };
            }
            const nodeMock = p.use_mock;
            const detMock = nodeMock === null || nodeMock === undefined ? useMock : !!nodeMock;
            let boxes = {};
            let info;
            if (detMock) {
                boxes = mockBoxes(parts, rt.W, rt.H);
                info = { needed_parts: parts, ok: true, model: 'mock', channel: 'mock' };
                log('识图定框使用 mock 占位框（' + parts.join('/') + '）');
            } else {
                if (!ctx || typeof ctx.chatResolveDet !== 'function') throw new NodeFailure('识图渠道未配置（请在渠道设置中配置支持识图的渠道，或开启 mock）');
                const r = await detectRegionsFetch(ctx, rt.canvas, parts, { model: p.det_model || '', provider: '' }, p.retries || 1);
                if (!r.ok) throw new NodeFailure('识图失败: ' + (r.error || '未知错误'));
                boxes = r.boxes || {};
                info = { needed_parts: parts, ok: true, model: r.model || p.det_model || '', channel: ctx.config && ctx.config.autofix && ctx.config.autofix.det ? ctx.config.autofix.det.provider : '' };
            }
            rt.boxes = boxes;
            rt.detectInfo = info;
            return { out: { boxes: { boxes, parts, info } }, summary: '定框 ' + Object.keys(boxes).filter((k) => boxes[k]).length + '/' + parts.length + ' 个部位（' + info.model + '）' };
        },

        async crop(node) {
            const p = node.params;
            const bOut = getOne(node.id, 'boxes') || {};
            const boxes = bOut.boxes || rt.boxes || {};
            const part = p.part;
            const step = { part, pad: p.pad, ratio: p.ratio, tier: p.tier };
            if (p.bbox) step.bbox = p.bbox;
            if (GEO_PARTS.includes(part) && !geoDefined(part, rt.W, rt.H)) {
                throw new NodeFailure('构图不符：' + part + ' 仅适用于' + (GEO_TALL.includes(part) ? '竖构图' : '横构图'));
            }
            let box = stepBox(step, boxes, rt.W, rt.H);
            if (box === null && part !== 'full') throw new NodeFailure('未求得裁剪框（部位 ' + part + ' 无识图框且无显式 bbox）');
            const ratio = stepRatio(step, box, rt.W, rt.H);
            const size = stepSize(step);
            const outCrop = { box, ratio, size, part, pad: p.pad, tier: p.tier };
            return {
                out: { crop: outCrop },
                summary: box ? (PART_CN[part] || part) + ' 裁剪框 ' + box.width + '×' + box.height + '@' + box.x + ',' + box.y + ' · 比例 ' + ratio + ' · ' + size : (PART_CN[part] || part) + ' 整图 · 比例 ' + ratio + ' · ' + size
            };
        },

        async generate(node) {
            const p = node.params;
            const part = p.part;
            if (forbidParts.has(part)) throw new NodeFailure('部位 ' + part + ' 属于禁用部位（forbid_parts 安全红线）');
            const crop = getOne(node.id, 'crop') || {};
            const box = crop.box || null;
            const ratio = crop.ratio || p.ratio || '跟原图';
            const size = crop.size || p.tier || '2K';
            const prompt = applyCtl(p.prompt || '', p.ctl).trim();
            if (!prompt && !p.allow_empty_prompt) throw new NodeFailure('提示词为空（prompt 不能为空）');
            const W = rt.W, H = rt.H;
            const source = rt.canvas;
            const cropImg0 = box ? cropImg(source, box) : source;
            const fullFrame = !box;
            nodeSeq.n += 1;
            const stepTag = String(nodeSeq.n).padStart(2, '0');
            const items = [];
            const n = Math.max(1, Math.min(3, p.n || 1));
            const b64 = encodeJpegBase64(cropImg0, 2048, 92);
            const genOne = async (k) => {
                checkStop();
                const candidateOrdinal = k + 1;
                const t0 = Date.now();
                if (useMock) {
                    const img = mockEnhance(cropImg0);
                    const file = path.join(genDir, 'step' + stepTag + '_' + part + '_cand' + candidateOrdinal + '.png');
                    writePng(img, file, { opaque: true });
                    return { ok: true, file, provider: 'mock', model: 'mock-local', elapsed_ms: Date.now() - t0, candidate_ordinal: candidateOrdinal, error: '' };
                }
                if (!ctx || typeof ctx.generateOne !== 'function') return { ok: false, error: '生成渠道未接入', candidate_ordinal: candidateOrdinal };
                const promptFinal = prompt + (fullFrame ? '\n\n本图画幅比例' + ratio + '，输出保持该画幅与原构图，画面内容不发生位移。' : '');
                let r;
                try {
                    r = await ctx.generateOne({
                        prompt: promptFinal,
                        provider: p.provider || undefined,
                        model: p.model || undefined,
                        ratio,
                        size,
                        inputImage: b64,
                        inputMime: 'image/jpeg',
                        refs: [],
                        timeoutMs: 180000,
                        candidateIndex: k
                    });
                } catch (e) { r = { ok: false, error: e && e.message || String(e) }; }
                if (!r || !r.ok || !r.file) return { ok: false, error: (r && r.error) || '生成失败', provider: r && r.provider, model: r && r.model, elapsed_ms: Date.now() - t0, candidate_ordinal: candidateOrdinal };
                // 拷贝到产物目录，确保结果可追溯
                const ext = path.extname(r.file) || '.png';
                const dest = path.join(genDir, 'step' + stepTag + '_' + part + '_cand' + candidateOrdinal + ext);
                try { fs.copyFileSync(r.file, dest); } catch (_) {}
                return { ok: true, file: dest, provider: r.provider || p.provider || '', model: r.model || p.model || '', elapsed_ms: r.elapsed_ms || (Date.now() - t0), candidate_ordinal: candidateOrdinal, error: '' };
            };
            for (let k = 0; k < n; k++) items.push(await genOne(k));
            rt.genCalls += n;
            const okItems = items.filter((x) => x.ok);
            rt.genFail += (n - okItems.length);
            if (!okItems.length) throw new NodeFailure('全部候选生成失败: ' + items.map((x) => x.error).filter(Boolean).join('; '));
            log('生成候选 ' + part + '：' + okItems.length + '/' + n + '（' + (useMock ? 'mock' : (okItems[0].provider || '渠道')) + '）');
            return {
                out: { candidates: { items, part, label: p.label || '', prompt, box, ratio, size, n } },
                summary: (PART_CN[part] || part) + ' 候选 ' + okItems.length + '/' + n + '（' + (useMock ? 'mock' : (okItems[0].provider || '渠道')) + '）'
            };
        },

        async mask(node) {
            const p = node.params;
            const res = await masksMod.ensureMasks(rt.canvas, masksDir, { mode: p.mode, protect_person: p.protect_person, dilate_px: p.dilate_px });
            rt.masks = res.masks || null;
            rt.masksInfo = {
                enabled: !!res.enabled, degraded: !!res.degraded, mode: res.mode || p.mode || '',
                reason: res.reason || '', paths: res.paths || {}, face_box: res.face_box || null
            };
            rt.maskCfg = { protect_person: p.protect_person !== false, dilate_px: Number(p.dilate_px) || 12 };
            if (res.degraded) {
                rt.warnings.push('蒙版降级（节点 ' + node.id + '）: ' + (res.reason || '未知原因'));
                log('蒙版降级: ' + (res.reason || '未知原因'), 'warn');
                return {
                    out: { mask: { enabled: false, degraded: true, mode: res.mode || '', reason: res.reason || '', paths: {}, protect_person: rt.maskCfg.protect_person, dilate_px: rt.maskCfg.dilate_px } },
                    summary: '蒙版降级：' + (res.reason || '不可用')
                };
            }
            log('语义蒙版生成完成：' + Object.keys(rt.masks).join('/') + '（' + res.mode + '，' + res.workW + '×' + res.workH + ' 推理后上采样）');
            return {
                out: { mask: { enabled: true, degraded: false, mode: res.mode || '', reason: '', paths: res.paths || {}, protect_person: rt.maskCfg.protect_person, dilate_px: rt.maskCfg.dilate_px } },
                summary: '语义蒙版 ' + Object.keys(rt.masks).length + ' 张（' + res.mode + '）'
            };
        },

        async composite(node) {
            checkStop();
            const p = node.params;
            const cand = getOne(node.id, 'candidates');
            if (!cand) throw new NodeFailure('上游候选未就绪');
            const part = p.part || cand.part || 'full';
            const label = p.label || cand.label || '';
            const box = cand.box || null;
            const ratio = cand.ratio || '';
            const size = cand.size || '';
            const feather = p.feather_px != null ? p.feather_px : settings.default_feather_px;
            const strength = p.strength != null ? p.strength : settings.default_strength;
            const doColorMatch = p.color_match !== false;
            const W = rt.W, H = rt.H;
            const masks = rt.masks;
            const maskOut = getOne(node.id, 'mask');
            const maskCfg = rt.maskCfg || { protect_person: true, dilate_px: 12 };
            const protectPerson = !maskOut ? maskCfg.protect_person : maskOut.protect_person !== false;
            const dilatePx = maskOut && maskOut.dilate_px != null ? Number(maskOut.dilate_px) : maskCfg.dilate_px;
            const areaCap = ['bg', 'full', 'top', 'bottom', 'left', 'center', 'right'].includes(part)
                ? Number(p.max_patch_area_ratio || settings.max_patch_area_ratio || 0.35) : 1.0;

            // 1) 编辑蒙版（全画布）
            const full = new Float32Array(W * H);
            if (box) {
                const x0 = Math.max(0, Math.round(box.x)), y0 = Math.max(0, Math.round(box.y));
                const x1 = Math.min(W, x0 + Math.round(box.width)), y1 = Math.min(H, y0 + Math.round(box.height));
                for (let y = y0; y < y1; y++) full.fill(1, y * W + x0, y * W + x1);
                box.x = x0; box.y = y0; box.width = x1 - x0; box.height = y1 - y0;
            } else full.fill(1);
            const edit = new Float32Array(full);
            if (masks) {
                if (part === 'bg') {
                    if (protectPerson && masks.person) {
                        const pd = dilateMask(masks.person, W, H, dilatePx);
                        for (let i = 0; i < edit.length; i++) edit[i] *= (1 - clamp01(pd[i]));
                    }
                    if (masks.face_skin) {
                        const fd = dilateMask(masks.face_skin, W, H, dilatePx);
                        for (let i = 0; i < edit.length; i++) edit[i] *= (1 - clamp01(fd[i]));
                    }
                } else if (part === 'hair') {
                    if (masks.hair) for (let i = 0; i < edit.length; i++) edit[i] *= clamp01(masks.hair[i]);
                } else if (part === 'face') {
                    const fm = masks.face_skin || masks.skin;
                    if (fm) for (let i = 0; i < edit.length; i++) edit[i] *= clamp01(fm[i]);
                } else if (['upper', 'chest', 'lower'].includes(part)) {
                    if (masks.person) for (let i = 0; i < edit.length; i++) edit[i] *= clamp01(masks.person[i]);
                }
            }
            let editSum = 0;
            for (let i = 0; i < edit.length; i++) editSum += edit[i];
            const boxPixels = box ? (box.width * box.height) : (W * H);
            if (editSum < boxPixels * 0.002) throw new NodeFailure('安全门禁未通过: edit_mask_empty');
            const areaRatio = editSum / (W * H);
            if (areaRatio > areaCap + 1e-9) throw new NodeFailure('安全门禁未通过: patch_area_exceeded(' + areaRatio.toFixed(3) + '>' + areaCap + ')');

            // 保护蒙版（框尺寸）
            let protectFull = null;
            if (masks) {
                const personDil = masks.person ? dilateMask(masks.person, W, H, dilatePx) : null;
                const faceDil = masks.face_skin ? dilateMask(masks.face_skin, W, H, dilatePx) : null;
                if (personDil || faceDil) {
                    const wantPerson = part === 'bg' || GEO_PARTS.includes(part) || part === 'full';
                    const wantFace = wantPerson || ['hair', 'upper', 'chest', 'lower'].includes(part);
                    if ((wantPerson && personDil) || (wantFace && faceDil)) {
                        protectFull = new Float32Array(boxPixels);
                        if (box) {
                            const x0 = box.x, y0 = box.y, bw = box.width, bh = box.height;
                            for (let yy = 0; yy < bh; yy++) {
                                for (let xx = 0; xx < bw; xx++) {
                                    const idx = (y0 + yy) * W + (x0 + xx);
                                    const pv = (wantPerson && personDil) ? personDil[idx] : 0;
                                    const fv = (wantFace && faceDil) ? faceDil[idx] : 0;
                                    protectFull[yy * bw + xx] = Math.max(pv, fv);
                                }
                            }
                        }
                    }
                }
            }
            const bw = box ? box.width : W, bh = box ? box.height : H;
            const editCrop = cropMaskRect(edit, W, H, box);
            const protectCrop = protectFull;

            const okItems = (cand.items || []).filter((it) => it.ok && it.file);
            const si = rt.steps.length + 1;
            const seqChar = PART_CN_SEQ[(si - 1) % PART_CN_SEQ.length] || String(si);
            const partCn = PART_CN[part] || part;
            const stepLayerDir = path.join(layersDir, 'step' + String(si).padStart(2, '0'));
            fs.mkdirSync(stepLayerDir, { recursive: true });
            const candRecords = [];
            const failures = [];
            const psGroupChildren = [];
            const candidateAlphaImgs = [];
            let primaryApplied = false;
            let primaryCanvasImg = null;

            for (let ci = 0; ci < okItems.length; ci++) {
                checkStop();
                const r = okItems[ci];
                let genImg;
                try { genImg = decodeFile(r.file); } catch (e) { failures.push('候选' + (ci + 1) + ' 解码失败: ' + e.message); candRecords.push({ candidate: ci + 1, ok: false, error: 'decode: ' + e.message, visible: false }); continue; }
                if (genImg.width < 8 || genImg.height < 8) { failures.push('候选' + (ci + 1) + ' 尺寸过小'); continue; }
                let patch;
                try { patch = fitGeneratedToBox(genImg, box, W, H, box ? ratio : ''); } catch (e) { failures.push('候选' + (ci + 1) + ' 尺寸适配失败: ' + e.message); continue; }
                let edgeAfter = 0;
                let appliedStrength = strength;
                if (box) {
                    if (doColorMatch) {
                        try { patch = colorMatchPatch(patch, rt.canvas, box, { width: bw, height: bh, data: editCrop }, 0.85); } catch (e) { rt.warnings.push('节点 ' + node.id + ' 候选' + (ci + 1) + ' 颜色匹配失败(忽略): ' + e.message); }
                    }
                    try { edgeAfter = measureEdgeDeltaE(patch, rt.canvas, box, { width: bw, height: bh, data: editCrop }); } catch (_) { edgeAfter = 0; }
                    if (edgeAfter > 12.0) {
                        const scale = Math.max(0.25, 12.0 / edgeAfter) * 0.6;
                        appliedStrength = Math.max(0.05, strength * scale);
                        rt.warnings.push('节点 ' + node.id + ' 候选' + (ci + 1) + ' 接缝ΔE=' + edgeAfter.toFixed(1) + ' 超阈值 12.0，强度降至 ' + appliedStrength.toFixed(2));
                    }
                }
                const alphaCrop = softAlpha(editCrop, bw, bh, feather, appliedStrength, protectCrop);
                const alphaCanvas = new Float32Array(W * H);
                if (box) {
                    const x0 = box.x, y0 = box.y;
                    for (let yy = 0; yy < bh; yy++) {
                        const srcOff = yy * bw;
                        const dstOff = (y0 + yy) * W + x0;
                        alphaCanvas.set(alphaCrop.subarray(srcOff, srcOff + bw), dstOff);
                    }
                } else alphaCanvas.set(alphaCrop);
                let cov = 0;
                for (let i = 0; i < alphaCanvas.length; i++) cov += alphaCanvas[i];
                if (cov <= 1e-6) {
                    failures.push('候选' + (ci + 1) + ' 回贴蒙版为空（部位 ' + part + ' 无有效可编辑区域）');
                    candRecords.push({ candidate: ci + 1, ok: false, error: 'alpha_empty', visible: false });
                    continue;
                }
                cov /= (W * H);

                // 导出全画布 RGBA 候选图层（补丁区 RGB + 软 alpha，框外透明）
                const layerImg = { width: W, height: H, data: new Uint8ClampedArray(W * H * 4) };
                const pd = patch.data;
                if (box) {
                    for (let yy = 0; yy < bh; yy++) {
                        for (let xx = 0; xx < bw; xx++) {
                            const po = (yy * bw + xx) * 4;
                            const o = ((box.y + yy) * W + (box.x + xx)) * 4;
                            layerImg.data[o] = pd[po]; layerImg.data[o + 1] = pd[po + 1]; layerImg.data[o + 2] = pd[po + 2];
                            layerImg.data[o + 3] = Math.round(clamp01(alphaChaos(alphaCrop, yy * bw + xx)) * 255);
                        }
                    }
                } else {
                    for (let yy = 0; yy < H; yy++) {
                        for (let xx = 0; xx < W; xx++) {
                            const i = yy * W + xx;
                            const po = i * 4, o = i * 4;
                            layerImg.data[o] = pd[po]; layerImg.data[o + 1] = pd[po + 1]; layerImg.data[o + 2] = pd[po + 2];
                            layerImg.data[o + 3] = Math.round(clamp01(alphaCrop[i]) * 255);
                        }
                    }
                }
                const trim = alphaBounds(alphaCanvas, W, H);
                const layerFile = path.join(stepLayerDir, 'cand' + (ci + 1) + '.png');
                const maskFile = path.join(stepLayerDir, 'cand' + (ci + 1) + '_mask.png');
                writePng(layerImg, layerFile);
                writeGrayPng(alphaCanvas, W, H, maskFile);
                const isPrimary = !primaryApplied;
                const rec = {
                    step: si, node_id: node.id, part, label, candidate: ci + 1,
                    file: path.relative(outDir, layerFile).replace(/\\/g, '/'),
                    mask_file: path.relative(outDir, maskFile).replace(/\\/g, '/'),
                    visible: isPrimary, box, alpha_coverage: Number(cov.toFixed(5)),
                    edge_delta_e: Number(edgeAfter.toFixed(3)), strength: Number(appliedStrength.toFixed(3)),
                    provider: r.provider || '', model: r.model || '', elapsed_ms: r.elapsed_ms || 0,
                    trim
                };
                rt.layers.push(rec);
                candRecords.push({
                    candidate: ci + 1, ok: true,
                    file: rec.file, mask_file: rec.mask_file, visible: isPrimary,
                    alpha_coverage: rec.alpha_coverage, edge_delta_e: rec.edge_delta_e,
                    strength: rec.strength, provider: rec.provider, model: rec.model, elapsed_ms: rec.elapsed_ms
                });
                candidateAlphaImgs.push({ rec, layerImg, layerFile, trim, patch, alphaCanvas, isPrimary });
                if (isPrimary) {
                    // 回贴到工作画布
                    const cd = rt.canvas.data;
                    if (box) {
                        for (let yy = 0; yy < bh; yy++) {
                            for (let xx = 0; xx < bw; xx++) {
                                const a = alphaCrop[yy * bw + xx];
                                if (a <= 0) continue;
                                const po = (yy * bw + xx) * 4;
                                const o = ((box.y + yy) * W + (box.x + xx)) * 4;
                                cd[o] = Math.round(cd[o] * (1 - a) + patch.data[po] * a);
                                cd[o + 1] = Math.round(cd[o + 1] * (1 - a) + patch.data[po + 1] * a);
                                cd[o + 2] = Math.round(cd[o + 2] * (1 - a) + patch.data[po + 2] * a);
                            }
                        }
                    } else {
                        for (let i = 0; i < W * H; i++) {
                            const a = alphaCrop[i];
                            if (a <= 0) continue;
                            const o = i * 4;
                            cd[o] = Math.round(cd[o] * (1 - a) + pd[o] * a);
                            cd[o + 1] = Math.round(cd[o + 1] * (1 - a) + pd[o + 1] * a);
                            cd[o + 2] = Math.round(cd[o + 2] * (1 - a) + pd[o + 2] * a);
                        }
                    }
                    primaryApplied = true;
                    primaryCanvasImg = cloneImg(rt.canvas);
                }
            }
            if (!primaryApplied) throw new NodeFailure('候选均未成功回贴: ' + (failures.join('; ') || '无可用候选'));

            // 2) 在 PS 当前文档落分层：候选组（仅主候选可见）+ 盖印层
            const groupName = '步骤' + si + ' 回贴·' + partCn + (label ? '（' + label + '）' : '');
            // appendLayers 内每个子层依次置顶，所以反向传入使候选1位于组内最上
            const children = [];
            const ordered = candidateAlphaImgs.slice().reverse();
            ordered.forEach((c) => {
                children.push({
                    name: '候选 ' + c.rec.candidate + (c.isPrimary ? '' : '（隐藏）'),
                    filePath: c.layerFile,
                    x: c.trim ? c.trim.x : 0,
                    y: c.trim ? c.trim.y : 0,
                    visible: c.rec.visible,
                    opacity: 100,
                    blendMode: 'normal'
                });
            });
            const specs = [{ type: 'group', name: groupName, children, visible: true }];
            let stampFile = '';
            if (p.stamp !== false) {
                const stampName = 'stamp_' + String(si).padStart(2, '0') + '_' + node.id + '.png';
                const stampPath = path.join(layersDir, stampName);
                writePng(primaryCanvasImg, stampPath, { opaque: true });
                stampFile = 'layers/' + stampName;
                rt.stamps.push({ step: si, node_id: node.id, file: stampFile, part });
                specs.push({ type: 'layer', name: '盖印 ' + si + ' · ' + partCn, filePath: stampPath, x: 0, y: 0, visible: true, opacity: 100, blendMode: 'normal' });
            }
            let psAppend = null;
            try {
                psAppend = await psOps.appendLayers(specs);
                log('PS 文档已写入分层：' + groupName + '（候选 ' + okItems.length + ' 层）' + (p.stamp !== false ? ' + 盖印层' : ''));
            } catch (e) {
                throw new NodeFailure('回贴结果写入 Photoshop 失败: ' + (e && e.message || e));
            }
            rt.lastPsLayers = psAppend.layers || null;

            const recStep = {
                index: si, node_id: node.id, part, label, status: 'applied',
                box, ratio, size, feather_px: feather, requested_strength: strength,
                candidates: candRecords, stamp_file: stampFile, failures: failures.slice(0, 6),
                ps_group: groupName
            };
            rt.steps.push(recStep);
            return {
                out: { canvas: { step_index: si, node_id: node.id, part, box, ratio, layers: candRecords, stamp_file: stampFile } },
                summary: partCn + ' 回贴 ' + (candidateAlphaImgs.length ? '1/' + candidateAlphaImgs.length : '0') + ' 候选生效' + (stampFile ? ' · 已盖印' : '')
            };
        },

        async portrait(node) {
            checkStop();
            const si = rt.steps.length + rt.portraits.length + 1;
            const res = await portraitMod.runPortrait({
                img: rt.canvas,
                node,
                outDir,
                workDir,
                stepIndex: si,
                onLog: (m, lvl) => log(m, lvl),
                checkStop
            });
            const report = res.report || {};
            const placeholderGroupName = report.placeholder_groups && report.placeholder_groups.length
                ? '步骤' + si + ' 人像精修 · 占位（' + report.placeholder_groups.map((g) => g.label).join('/') + '）'
                : '';
            let psAppend = null;
            if (!res.applied) {
                const specs = [];
                if (placeholderGroupName) {
                    // 占位组以空分组明确标注在 PS 图层面板（不改变画面）
                    specs.push({ type: 'group', name: placeholderGroupName, children: [], visible: true });
                }
                if (specs.length) {
                    try {
                        psAppend = await psOps.appendLayers(specs);
                        rt.lastPsLayers = psAppend.layers || null;
                        log('PS 文档已写入人像占位分组：' + placeholderGroupName + '（无生效组）', 'warn');
                    } catch (e) {
                        rt.warnings.push('人像占位分组写入 Photoshop 失败: ' + (e && e.message || e));
                    }
                }
                report.ps_group_placeholder = placeholderGroupName;
                try { if (report.report_path) fs.writeFileSync(report.report_path, JSON.stringify(report, null, 2), 'utf8'); } catch (_) {}
                const recP = {
                    step: si, node_id: node.id, status: 'placeholder_only',
                    report_file: report.report_path ? path.relative(outDir, report.report_path).replace(/\\/g, '/') : '',
                    effective_groups: [], placeholder_groups: report.placeholder_groups || [],
                    elapsed_ms: report.elapsed_ms || 0, ps_group: '', ps_group_placeholder: placeholderGroupName
                };
                rt.portraits.push(recP);
                return {
                    out: { canvas: { step_index: si, node_id: node.id, portrait: report, applied: false } },
                    summary: report.summary || ('占位 ' + (report.placeholder_groups || []).length + ' 组，无生效组')
                };
            }

            // 生效：更新工作画布 + 落 PS 分层（生效组：精修后可见 / 精修前隐藏用于前后对比）
            const effNames = (report.effective_groups || []).map((g) => g.label).join(' / ') || '人像';
            const groupName = ('步骤' + si + ' 人像精修 · 生效（' + effNames + '）').slice(0, 180);
            const children = [
                {
                    name: '精修前（对比）',
                    filePath: report.before_png,
                    x: 0, y: 0, visible: false, opacity: 100, blendMode: 'normal'
                },
                {
                    name: '精修后（生效：' + effNames + '）',
                    filePath: report.after_png,
                    x: 0, y: 0, visible: true, opacity: 100, blendMode: 'normal'
                }
            ];
            const specs = [{ type: 'group', name: groupName, children, visible: true }];
            if (placeholderGroupName) specs.push({ type: 'group', name: placeholderGroupName, children: [], visible: true });
            try {
                psAppend = await psOps.appendLayers(specs);
                rt.lastPsLayers = psAppend.layers || null;
                log('PS 文档已写入人像分组：' + groupName + '（生效 ' + (report.effective_groups || []).length + ' 组）'
                    + (placeholderGroupName ? ' + 占位分组：' + placeholderGroupName : ''), 'ok');
            } catch (e) {
                throw new NodeFailure('人像精修结果写入 Photoshop 失败: ' + (e && e.message || e));
            }
            report.ps_group_effective = groupName;
            report.ps_group_placeholder = placeholderGroupName;
            try { if (report.report_path) fs.writeFileSync(report.report_path, JSON.stringify(report, null, 2), 'utf8'); } catch (_) {}
            rt.canvas = cloneImg(res.afterImg);

            const recP = {
                step: si, node_id: node.id, status: 'applied',
                report_file: report.report_path ? path.relative(outDir, report.report_path).replace(/\\/g, '/') : '',
                before_png: report.before_png ? path.relative(outDir, report.before_png).replace(/\\/g, '/') : '',
                after_png: report.after_png ? path.relative(outDir, report.after_png).replace(/\\/g, '/') : '',
                compare_jpg: report.compare_jpg ? path.relative(outDir, report.compare_jpg).replace(/\\/g, '/') : '',
                effective_groups: report.effective_groups || [],
                placeholder_groups: report.placeholder_groups || [],
                elapsed_ms: report.elapsed_ms || 0,
                ps_group: groupName,
                ps_group_placeholder: placeholderGroupName,
                ps_leaf_layers: psAppend && psAppend.layers ? psAppend.layers : null
            };
            rt.portraits.push(recP);
            return {
                out: { canvas: { step_index: si, node_id: node.id, portrait: report, applied: true } },
                summary: report.summary || ('人像精修完成：生效 ' + (report.effective_groups || []).length + ' 组')
            };
        },

        async grade(node) {
            checkStop();
            const p = node.params;
            const preset = String(p.preset_code || settings.preset_code || '').trim();
            const retouchedPreview = path.join(workDir, 'retouched_preview.jpg');
            try { saveJpegFromImg(rt.canvas, retouchedPreview, 94); } catch (_) {}
            if (skipColor) {
                rt.colorResult = { skipped: true, mode: 'skip', preset_code: preset };
                return {
                    out: { graded: { skipped: true, path: retouchedPreview, preset_code: preset, plan: {} } },
                    summary: '已跳过调色（只精修）'
                };
            }
            // 组装 PS 原生调色方案（对齐后端 XMP+Colorist 的本地降级：显式参数优先，否则内置本地预设）
            const plan = buildColorPlan(p.controls, preset);
            rt.colorPlan = plan;
            let gradeRep;
            try {
                gradeRep = await psOps.applyGradeLayer({ controls: plan.ps_controls, name: plan.layer_name });
            } catch (e) {
                throw new NodeFailure('Photoshop 调色失败: ' + (e && e.message || e));
            }
            // 调色后从 PS 回读当前合成，供后续节点与清单使用
            const gradedPng = path.join(workDir, 'graded_ps.png');
            let cap;
            try { cap = await psOps.captureActiveDoc(gradedPng); } catch (_) { cap = null; }
            if (cap && fs.existsSync(gradedPng)) {
                try { rt.canvas = decodeFile(gradedPng); } catch (_) {}
                rt.lastPsLayers = cap.info && cap.info.layers ? cap.info.layers : rt.lastPsLayers;
            }
            rt.colorResult = {
                ok: true, mode: 'photoshop-native-pixel-layer', preset_code: preset,
                applied: gradeRep.applied || [], layer_name: gradeRep.layerName || plan.layer_name,
                plan, retouched_preview: retouchedPreview
            };
            log('PS 调色完成：' + (gradeRep.applied && gradeRep.applied.length ? gradeRep.applied.join('/') : '无参数') + '，图层「' + (gradeRep.layerName || plan.layer_name) + '」');
            return {
                out: { graded: { path: '', skipped: false, preset_code: preset, plan, color: rt.colorResult } },
                summary: 'PS 调色完成（' + (gradeRep.applied && gradeRep.applied.length ? gradeRep.applied.join('+') : '保持') + '）'
            };
        },

        async output(node) {
            checkStop();
            const p = node.params;
            const graded = getOne(node.id, 'graded');
            if (!graded) throw new NodeFailure('上游成片未就绪');
            const outNodeName = path.basename(p.graded_name || 'graded.jpg') || 'graded.jpg';
            const jpgPath = path.join(outDir, outNodeName);
            const psdPath = path.join(outDir, (graph.name || 'result').replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 40) + '_layered.psd');
            let rep;
            try {
                rep = await psOps.exportCopies({ psdPath, jpgPath });
            } catch (e) {
                throw new NodeFailure('Photoshop 导出失败: ' + (e && e.message || e));
            }
            rt.psdPath = psdPath;
            rt.jpgPath = jpgPath;
            rt.exportInfo = {
                engine: 'photoshop-extendscript',
                psdPath, jpgPath,
                psdBytes: fs.existsSync(psdPath) ? fs.statSync(psdPath).size : 0,
                jpgBytes: fs.existsSync(jpgPath) ? fs.statSync(jpgPath).size : 0,
                layers: rep.layers || []
            };
            // 导出最终分层结构树 & 清单
            writePng(rt.canvas, path.join(outDir, 'final_preview.png'), { opaque: true });
            return {
                out: { bundle: { psdPath, jpgPath, layers: rep.layers || [] } },
                summary: '已导出分层 PSD + 成片 ' + outNodeName
            };
        }
    };

    function alphaChaos(arr, i) { return arr[i]; }

    // 构建调色方案
    function buildColorPlan(explicit, presetCode) {
        const pc = {};
        const appliedControls = {};
        if (explicit && typeof explicit === 'object') {
            Object.assign(appliedControls, explicit);
        }
        let presetName = 'local-neutral';
        const code = String(presetCode || '').toLowerCase();
        // 基础：按 preset_code 关键字做温和映射（兼容后端可能出现的预设编码）
        if (!explicit || !Object.keys(explicit).length) {
            pc.brightness = 2; pc.contrast = 6; pc.saturation = 4;
            pc.curves = [[0, 0], [64, 62], [128, 132], [192, 198], [255, 255]];
            pc.colorBalance = { shadows: [0, 0, 0], midtones: [2, 0, -2], highlights: [1, 0, -1] };
            if (code) presetName = 'local-' + code.slice(0, 24);
            if (/bw|mono|黑白|灰/.test(code)) { pc.saturation = -100; pc.colorBalance = { shadows: [0, 0, 0], midtones: [0, 0, 0], highlights: [0, 0, 0] }; }
            else if (/cool|cold|蓝|冷/.test(code)) { pc.colorBalance.midtones = [-2, 0, 5]; pc.colorBalance.highlights = [-1, 0, 2]; }
            else if (/warm|gold|sunny|暖|金/.test(code)) { pc.colorBalance.midtones = [4, 1, -4]; pc.colorBalance.highlights = [2, 1, -2]; }
            else if (/film|retro|胶|复古/.test(code)) { pc.contrast = 10; pc.saturation = -6; pc.curves = [[0, 8], [64, 60], [128, 128], [192, 200], [255, 246]]; }
            else if (/vivid|fresh|鲜艳|明亮/.test(code)) { pc.saturation = 14; pc.contrast = 8; pc.brightness = 4; }
            else if (/soft|nature|自然|柔和/.test(code)) { pc.contrast = 4; pc.saturation = 2; }
        } else {
            // 显式控制参数 → PS 原生调色方法映射
            const c = explicit;
            const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);
            if (c.brightness !== undefined) pc.brightness = num(c.brightness, 0);
            if (c.exposure !== undefined) pc.brightness = (pc.brightness || 0) + Math.round(num(c.exposure, 0) * 45);
            if (c.contrast !== undefined) {
                let v = num(c.contrast, 0);
                if (Math.abs(v) <= 1 && v !== 0) v = v * 100;
                pc.contrast = Math.max(-100, Math.min(100, v));
            }
            if (c.saturation !== undefined) pc.saturation = Math.max(-100, Math.min(100, num(c.saturation, 0)));
            else if (c.vibrance !== undefined) pc.saturation = Math.max(-100, Math.min(100, num(c.vibrance, 0) * 0.8));
            if (c.hue !== undefined) pc.hue = num(c.hue, 0);
            if (c.temperature !== undefined || c.tint !== undefined) {
                const t = Math.max(-100, Math.min(100, num(c.temperature, 0)));
                const tn = Math.max(-100, Math.min(100, num(c.tint, 0)));
                pc.colorBalance = {
                    shadows: [Math.round(t * 0.25), Math.round(tn * 0.25), -Math.round(t * 0.25)],
                    midtones: [Math.round(t * 0.6), Math.round(tn * 0.5), -Math.round(t * 0.6)],
                    highlights: [Math.round(t * 0.35), Math.round(tn * 0.25), -Math.round(t * 0.35)]
                };
            }
            if (c.curves) pc.curves = c.curves;
            else if (c.contrast !== undefined || c.highlights !== undefined || c.shadows !== undefined) {
                const hl = num(c.highlights, 0) * 0.2, sh = num(c.shadows, 0) * 0.2;
                pc.curves = [[0, Math.max(0, Math.min(255, Math.round(-sh)))], [64, Math.max(0, Math.min(255, Math.round(64 + sh * 0.5)))], [128, 128], [192, Math.max(0, Math.min(255, Math.round(192 + hl * 0.5)))], [255, Math.max(0, Math.min(255, Math.round(255 + hl)))]];
            }
            if (c.levels) pc.levels = c.levels;
            if (c.colorBalance) pc.colorBalance = c.colorBalance;
            if (c.gamma !== undefined && !pc.levels) pc.levels = { inMin: 0, inMax: 255, gamma: num(c.gamma, 1), outMin: 0, outMax: 255 };
            presetName = 'explicit-controls';
        }
        const layerName = '调色·' + (presetCode ? String(presetCode).slice(0, 20) : '本地预设');
        return { preset_code: presetCode, preset_name: presetName, layer_name: layerName, ps_controls: pc, input_controls: appliedControls };
    }

    // 执行主循环
    let aborted = false;
    let failPolicy = settings.fail_policy;
    let doneCount = 0;
    const total = order.length;
    for (const nid of order) {
        const node = byId[nid];
        const st = nodeStates[nid];
        if (!node) continue;
        if (!node.supported) {
            st.status = 'placeholder';
            st.summary = '占位节点（未支持类型：' + (node.rawType || 'unknown') + '），已跳过';
            log('跳过占位节点 ' + nid + '（' + (node.rawType || 'unknown') + '）', 'warn');
            doneCount++;
            emitProgress({ done: doneCount, total, current: nid });
            continue;
        }
        const t0 = Date.now();
        st.status = 'running';
        emitProgress({ done: doneCount, total, current: nid });
        log('▶ 执行节点 ' + nid + '「' + node.label + '」（' + adapter.NODE_DEFS[node.type].label + '）');
        try {
            const handler = handlers[node.type];
            if (!handler) throw new NodeFailure('节点类型暂未实现: ' + node.type);
            const res = await handler(node);
            outputs[nid] = res.out || {};
            st.status = 'done';
            st.summary = res.summary || '';
            st.elapsed_ms = Date.now() - t0;
            log('✓ ' + nid + '：' + st.summary + '（' + st.elapsed_ms + 'ms）', 'ok');
        } catch (err) {
            const abortedStop = opts.signal && opts.signal.aborted || (typeof opts.isStopped === 'function' && opts.isStopped());
            st.status = abortedStop ? 'stopped' : 'failed';
            st.error = err && err.message ? err.message : String(err);
            st.elapsed_ms = Date.now() - t0;
            log('✗ ' + nid + ' 失败：' + st.error, 'err');
            if (abortedStop || failPolicy === 'stop' || opts.failFast) {
                aborted = true;
                if (abortedStop) log('收到停止指令，已中断后续节点', 'warn');
                emitProgress({ done: doneCount, total, current: nid });
                break;
            }
        }
        // 复制节点输出中的大对象（如 base/canvas）不进入节点状态，避免事件过大
        doneCount++;
        emitProgress({ done: doneCount, total, current: nid });
    }

    // 汇总结果
    const outNode = nodes.find((n) => n.type === 'output');
    const ok = !aborted && !!rt.exportInfo && !!rt.psdPath && fs.existsSync(rt.psdPath);
    const manifest = {
        version: 1,
        engine: 'aurora-nodegraph-electron',
        mode: useMock ? 'mock' : 'live',
        graph: { id: graph.id, name: graph.name, description: graph.description, updated_at: graph.updated_at, settings, node_count: nodes.length, edge_count: edges.length },
        input: { width: rt.W, height: rt.H, doc: rt.docInfo, source_file: path.join(workDir, 'base.png') },
        order,
        nodes: nodeStates,
        warnings: rt.warnings,
        logs: logLines,
        masks: { info: rt.masksInfo, paths: rt.masksInfo.paths || {} },
        detect: rt.detectInfo,
        layers: rt.layers,
        steps: rt.steps,
        portraits: rt.portraits,
        stamps: rt.stamps,
        color_plan: rt.colorPlan,
        color_result: rt.colorResult,
        exports: rt.exportInfo ? { psd: rt.psdPath, jpg: rt.jpgPath, psd_bytes: rt.exportInfo.psdBytes, jpg_bytes: rt.exportInfo.jpgBytes, ps_default_layers: rt.exportInfo.layers } : null,
        ps_leaf_layers: rt.lastPsLayers,
        generated_at: new Date().toISOString()
    };
    try {
        fs.writeFileSync(path.join(outDir, 'nodegraph_manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
        fs.writeFileSync(path.join(outDir, 'graph_run.log'), logLines.join('\n') + '\n', 'utf8');
        if (graph.nodes) fs.writeFileSync(path.join(outDir, 'graph_used.json'), JSON.stringify({ version: 1, id: graph.id, name: graph.name, nodes, edges, settings, meta: graph.meta }, null, 2), 'utf8');
    } catch (_) {}

    const failedNodes = Object.values(nodeStates).filter((n) => n.status === 'failed');
    const result = {
        ok,
        status: ok ? 'done' : (aborted ? 'stopped' : 'failed'),
        error: ok ? '' : (failedNodes.length ? failedNodes.map((n) => n.label + '：' + n.error).join('；') : '输出未完成（缺少输出节点或导出失败）'),
        outDir,
        psdPath: rt.psdPath,
        jpgPath: rt.jpgPath,
        manifestPath: path.join(outDir, 'nodegraph_manifest.json'),
        nodes: nodeStates,
        order,
        layers: rt.layers,
        steps: rt.steps,
        portraits: rt.portraits,
        warnings: rt.warnings,
        logs: logLines,
        manifest,
        exports: { psdPath: rt.psdPath, jpgPath: rt.jpgPath }
    };
    emit({ type: 'done', result });
    return result;
}

module.exports = { runGraph, NodeFailure, _internals: { stepBox, squarify, softAlpha, colorMatchPatch, detectRegionsFetch } };
