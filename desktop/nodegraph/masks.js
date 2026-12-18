'use strict';

/**
 * nodegraph/masks.js — 用插件自带 ONNX 人像模型生成节点图“蒙版”节点所需语义蒙版
 *
 * 模型：portrait/models/selfie_multiclass_256.onnx（6 类：背景/头发/身体皮肤/面部皮肤/衣服/其他）
 * 复用插件现有人像引擎的推理封装（seg.js / face.js），输出全尺寸浮点蒙版：
 *   bg / person / skin / hair / clothes / face_skin
 * 说明：face_skin 在检出人脸时用皮肤掩码×人脸区域约束近似，无脸时退化为 skin；
 *       ·light 模式在 ~512 边长推理，·full 模式在 ~1024 边长推理；·off 直接降级。
 */

const fs = require('fs');
const path = require('path');
const { PNG } = require('pngjs');
const imgops = require('../portrait/core/split/imgops');
const seg = require('../portrait/core/portrait/seg');
const face = require('../portrait/core/portrait/face');

const MODEL_DIR = path.join(__dirname, '..', 'portrait', 'models');

function saveGrayPng(file, data, w, h) {
    const png = new PNG({ width: w, height: h });
    for (let i = 0; i < w * h; i++) {
        const v = Math.max(0, Math.min(255, Math.round((data[i] || 0) * 255)));
        const o = i * 4;
        png.data[o] = v; png.data[o + 1] = v; png.data[o + 2] = v; png.data[o + 3] = 255;
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, PNG.sync.write(png));
}

function buildMasks(w, h, skin, person, hair, cloth, faces) {
    const n = w * h;
    const out = {};
    out.person = new Float32Array(n);
    out.bg = new Float32Array(n);
    out.skin = new Float32Array(n);
    out.hair = new Float32Array(n);
    out.clothes = new Float32Array(n);
    out.face_skin = new Float32Array(n);

    // 人脸区域软约束（椭圆羽化）
    let faceMask = null;
    if (faces && faces.length) {
        faceMask = new Float32Array(n);
        for (const f of faces) {
            let [x0, y0, x1, y1] = f.box;
            const bw = x1 - x0, bh = y1 - y0;
            x0 -= bw * 0.06; x1 += bw * 0.06; y0 -= bh * 0.08; y1 += bh * 0.08;
            const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2, rx = Math.max(1, (x1 - x0) / 2), ry = Math.max(1, (y1 - y0) / 2);
            const xa = Math.max(0, Math.floor(x0)), xb = Math.min(w, Math.ceil(x1));
            const ya = Math.max(0, Math.floor(y0)), yb = Math.min(h, Math.ceil(y1));
            for (let y = ya; y < yb; y++) {
                for (let x = xa; x < xb; x++) {
                    const dx = (x + 0.5 - cx) / rx, dy = (y + 0.5 - cy) / ry;
                    const d = dx * dx + dy * dy;
                    if (d >= 1.25) continue;
                    const v = d <= 0.75 ? 1 : Math.max(0, (1.25 - d) / 0.5);
                    const k = y * w + x;
                    if (v > faceMask[k]) faceMask[k] = v;
                }
            }
        }
    }
    for (let i = 0; i < n; i++) {
        const p = Math.max(0, Math.min(1, person[i]));
        const s = Math.max(0, Math.min(1, skin[i]));
        out.person[i] = p;
        out.bg[i] = 1 - p;
        out.skin[i] = s;
        out.hair[i] = Math.max(0, Math.min(1, hair[i]));
        out.clothes[i] = Math.max(0, Math.min(1, cloth[i]));
        out.face_skin[i] = faceMask ? s * faceMask[i] : s;
    }
    return out;
}

/**
 * @param {{width:number,height:number,data:Uint8ClampedArray|Buffer}} img 全尺寸 RGBA
 * @param {string} outDir 蒙版输出目录
 * @param {{mode?:string}} params
 * @returns {Promise<{ok:boolean,enabled:boolean,degraded:boolean,mode:string,reason:string,paths:Object,masks:Object,w:number,h:number,workW:number,workH:number,face_box:?Object,masksWork:Object}>}
 */
async function ensureMasks(img, outDir, params) {
    const p = params || {};
    const W = img.width, H = img.height;
    const mode = ['light', 'full', 'off'].includes(String(p.mode || 'light').toLowerCase()) ? String(p.mode || 'light').toLowerCase() : 'light';
    fs.mkdirSync(outDir, { recursive: true });
    if (mode === 'off') {
        return { ok: false, enabled: false, degraded: true, mode, reason: 'AUTO_RETOUCH_MASKS=off', paths: {}, masks: {}, w: W, h: H };
    }
    if (!fs.existsSync(path.join(MODEL_DIR, 'selfie_multiclass_256.onnx'))) {
        return { ok: false, enabled: false, degraded: true, mode, reason: '缺少人像分割模型 selfie_multiclass_256.onnx', paths: {}, masks: {}, w: W, h: H };
    }
    const maxSide = mode === 'full' ? 1024 : 512;
    const scale = Math.min(1, maxSide / Math.max(W, H));
    let ww = Math.max(64, Math.round(W * scale));
    let wh = Math.max(64, Math.round(H * scale));
    ww = Math.min(W, ww & ~1) || 2;
    wh = Math.min(H, wh & ~1) || 2;

    // 下采样 RGBA
    const srcF = new Float32Array(W * H * 4);
    const sd = img.data;
    for (let i = 0; i < W * H; i++) {
        const o = i * 4;
        srcF[o] = sd[o] || 0; srcF[o + 1] = sd[o + 1] || 0; srcF[o + 2] = sd[o + 2] || 0; srcF[o + 3] = 255;
    }
    const smallF = imgops.resize(srcF, W, H, 4, ww, wh);
    const smallU8 = new Uint8ClampedArray(ww * wh * 4);
    for (let i = 0; i < ww * wh * 4; i++) smallU8[i] = smallF[i];

    face.init(MODEL_DIR);
    seg.init(MODEL_DIR, 2);
    let faces = [];
    try {
        if (face.has()) faces = await face.faces(smallU8, ww, wh);
    } catch (e) {
        faces = [];
    }
    let pyr;
    try {
        pyr = face._test.pyramid(smallU8, ww, wh);
    } catch (e) {
        return { ok: false, enabled: false, degraded: true, mode, reason: '构图金字塔失败: ' + (e && e.message || e), paths: {}, masks: {}, w: W, h: H };
    }
    let raw;
    try {
        raw = await seg.skinMap(pyr, ww, wh, faces, false);
    } catch (e) {
        return { ok: false, enabled: false, degraded: true, mode, reason: '蒙版推理失败: ' + (e && e.message || e), paths: {}, masks: {}, w: W, h: H };
    }

    const workMasks = buildMasks(ww, wh, raw.skin, raw.person, raw.hair, raw.cloth, faces);
    // 上采样到全尺寸
    const fullMasks = {};
    const paths = {};
    const names = ['bg', 'person', 'skin', 'hair', 'clothes', 'face_skin'];
    for (const name of names) {
        const up = imgops.resize(workMasks[name], ww, wh, 1, W, H);
        fullMasks[name] = up;
        const file = path.join(outDir, name + '_mask.png');
        saveGrayPng(file, up, W, H);
        paths[name] = file;
    }
    let face_box = null;
    if (faces.length) {
        const b = faces[0].box;
        face_box = {
            x: Math.round(b[0] / ww * W),
            y: Math.round(b[1] / wh * H),
            width: Math.round((b[2] - b[0]) / ww * W),
            height: Math.round((b[3] - b[1]) / wh * H)
        };
        paths.face_box_file = path.join(outDir, 'face_box.json');
        try { fs.writeFileSync(paths.face_box_file, JSON.stringify(face_box, null, 2), 'utf8'); } catch (_) {}
    }
    const manifest = {
        enabled: true, mode, degraded: false,
        engine: 'electron-onnxruntime-node', model: 'selfie_multiclass_256.onnx',
        width: W, height: H, workWidth: ww, workHeight: wh,
        face_box, outputs: Object.keys(paths).reduce((o, k) => { o[k] = path.basename(paths[k]); return o; }, {})
    };
    try { fs.writeFileSync(path.join(outDir, 'mask_manifest.json'), JSON.stringify(manifest, null, 2), 'utf8'); } catch (_) {}
    return {
        ok: true, enabled: true, degraded: false, mode, reason: '',
        paths, masks: fullMasks, masksWork: workMasks, w: W, h: H, workW: ww, workH: wh,
        face_box, manifest
    };
}

module.exports = { ensureMasks, saveGrayPng, MODEL_DIR };
