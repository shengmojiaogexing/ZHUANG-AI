'use strict';

/**
 * nodegraph/portrait.js — 节点图「人像精修」节点执行模块
 *
 * 使用插件自带 ONNX 模型（face_detect / face_mesh / selfie_multiclass / pose_landmark）
 * 与本地像素处理执行中控台 11 组人像参数 + RAW 组：
 *   - 通过 portrait/service.js 的独立工作线程执行，不抢占人像精修弹窗的交互会话
 *   - 按参数组产出「生效 / 占位」分类，占位组带上原因（未检出人脸、未检出人体姿态等）
 *   - 产出前后对比图（before/after/compare）与报告 JSON
 */

const fs = require('fs');
const path = require('path');
const { nativeImage } = require('electron');
const { PNG } = require('pngjs');

const adapter = require('./adapter');
const { PortraitService } = require('../portrait/service');
const RD = require('../portrait/renderer/raw-develop');

const MODEL_DIR = path.join(__dirname, '..', 'portrait', 'models');
const FACE_GROUPS = new Set(['blem', 'line', 'jaw', 'mkup', 'eye', 'nose', 'mouth', 'face']);

let sharedService = null;
function getService(onLog) {
    if (!sharedService) {
        sharedService = new PortraitService({ modelDir: MODEL_DIR, onLog: () => {} });
    }
    sharedService.onLog = (ev) => {
        if (typeof onLog !== 'function') return;
        if (ev && typeof ev === 'object') onLog(String(ev.message || ''), ev.level || 'info');
        else onLog(String(ev), 'info');
    };
    return sharedService;
}

function disposePortraitService() {
    if (sharedService) {
        try { sharedService.dispose(); } catch (_) {}
        sharedService = null;
    }
}

/* ==================== 图像工具 ==================== */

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
    const ni = nativeImage.createFromPath(filePath);
    if (!ni || ni.isEmpty()) throw new Error('图片解码失败: ' + filePath);
    const img = fromNative(ni);
    for (let i = 3; i < img.data.length; i += 4) if (img.data[i] === 0) img.data[i] = 255;
    return img;
}

function resizeTo(img, w, h) {
    if (img.width === w && img.height === h) return img;
    return fromNative(toNative(img).resize({ width: w, height: h, quality: 'best' }));
}

function writePng(img, filePath) {
    const png = new PNG({ width: img.width, height: img.height });
    png.data.set(img.data);
    for (let i = 3; i < png.data.length; i += 4) png.data[i] = 255;
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, PNG.sync.write(png));
    return filePath;
}

function saveJpeg(img, filePath, quality) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, toNative(img).toJPEG(quality || 88));
    return filePath;
}

/* ==================== 本地像素处理（RAW 组的清晰度 / 自然饱和度） ==================== */

function boxBlurLuma(src, w, h, r) {
    const tmp = new Float32Array(w * h);
    const dst = new Float32Array(w * h);
    const rad = Math.max(0, Math.round(r));
    if (!rad) { dst.set(src); return dst; }
    const win = rad * 2 + 1;
    for (let y = 0; y < h; y++) {
        const row = y * w;
        let sum = 0;
        for (let i = -rad; i <= rad; i++) sum += src[row + Math.max(0, Math.min(w - 1, i))];
        for (let x = 0; x < w; x++) {
            tmp[row + x] = sum / win;
            sum -= src[row + Math.max(0, Math.min(w - 1, x - rad))];
            sum += src[row + Math.max(0, Math.min(w - 1, x + rad + 1))];
        }
    }
    for (let x = 0; x < w; x++) {
        let sum = 0;
        for (let i = -rad; i <= rad; i++) sum += tmp[Math.max(0, Math.min(h - 1, i)) * w + x];
        for (let y = 0; y < h; y++) {
            dst[y * w + x] = sum / win;
            sum -= tmp[Math.max(0, Math.min(h - 1, y - rad)) * w + x];
            sum += tmp[Math.max(0, Math.min(h - 1, y + rad + 1)) * w + x];
        }
    }
    return dst;
}

/** 对 RGBA 图像应用 RAW 组中标签页的后处理（vibrance / clarity），原地修改 */
function applyLocalRawOps(img, raw) {
    const vibrance = Number(raw && raw.vibrance) || 0;
    const clarity = Number(raw && raw.clarity) || 0;
    if (!vibrance && !clarity) return false;
    const W = img.width, H = img.height, d = img.data;
    if (clarity) {
        const lum = new Float32Array(W * H);
        for (let i = 0, p = 0; i < W * H; i++, p += 4) {
            lum[i] = 0.299 * d[p] + 0.587 * d[p + 1] + 0.114 * d[p + 2];
        }
        const radius = Math.max(2, Math.round(Math.min(W, H) / 96));
        const blur = boxBlurLuma(lum, W, H, radius);
        const k = (clarity / 100) * 0.75;
        for (let i = 0, p = 0; i < W * H; i++, p += 4) {
            const diff = (lum[i] - blur[i]) * k;
            const base = Math.max(4, lum[i]);
            const scale = (base + diff) / base;
            d[p] = Math.max(0, Math.min(255, d[p] * scale));
            d[p + 1] = Math.max(0, Math.min(255, d[p + 1] * scale));
            d[p + 2] = Math.max(0, Math.min(255, d[p + 2] * scale));
        }
    }
    if (vibrance) {
        const v = vibrance / 100;
        for (let p = 0; p < d.length; p += 4) {
            const r = d[p], g = d[p + 1], b = d[p + 2];
            const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
            const lum = 0.299 * r + 0.587 * g + 0.114 * b;
            const sat = mx > 1 ? (mx - mn) / mx : 0;
            const factor = 1 + v * 0.75 * (1 - sat);
            d[p] = Math.max(0, Math.min(255, lum + (r - lum) * factor));
            d[p + 1] = Math.max(0, Math.min(255, lum + (g - lum) * factor));
            d[p + 2] = Math.max(0, Math.min(255, lum + (b - lum) * factor));
        }
    }
    return true;
}

/* ==================== 参数映射：中控台 11 组 + RAW → 插件人像引擎 ==================== */

function clampI(v, lo, hi) {
    return Math.max(lo, Math.min(hi, Math.round(Number(v) || 0)));
}
function pairAvg(obj, key) {
    const l = Number(obj[key + 'L']) || 0;
    const r = Number(obj[key + 'R']) || 0;
    if (l || r) return Math.round((l + r) / 2);
    return Number(obj[key]) || 0;
}
function hasAnyValue(obj) {
    return Object.keys(obj || {}).some((k) => k !== 'size' && Number(obj[k]));
}

function groupIsActive(gid, g) {
    if (!g) return false;
    if (gid === 'ng') return !!(g.amt || g.body || g.depth || g.depthB);
    return Object.keys(adapter.PORTRAIT_GROUPS[gid].keys).some((k) => Number(g[k]) || Number(g[k + 'L']) || Number(g[k + 'R']));
}
function rawIsActive(r) {
    return !!r && Object.keys(r).some((k) => Number(r[k]));
}

/** 将生效的参数组映射为 portrait-engine 的 params（ng / rt / face / shape / dev） */
function buildEngineParams(groups, raw, effectiveSet) {
    const ng = { amt: 0, body: 0, depth: 0, depthB: 0, size: 50 };
    const rt = {};
    const face = {};
    const shape = {};
    const notes = [];
    const used = {};

    if (effectiveSet.has('ng')) {
        const g = groups.ng || {};
        ng.amt = clampI(g.amt, 0, 200); ng.body = clampI(g.body, 0, 200);
        ng.depth = clampI(g.depth, 0, 100); ng.depthB = clampI(g.depthB, 0, 100);
        ng.size = clampI(g.size != null ? g.size : 50, 0, 100);
        used.ng = ng.amt || ng.body || ng.depth || ng.depthB ? { amt: ng.amt, body: ng.body, depth: ng.depth, depthB: ng.depthB, size: ng.size } : null;
    }
    if (effectiveSet.has('skin')) {
        const g = groups.skin || {};
        // pores=保留纹理：值越高越保留纹理，等效降低磨皮强度
        const smoothEff = clampI((Number(g.smooth) || 0) * (1 - Math.max(0, Math.min(100, Number(g.pores) || 0)) / 100 * 0.5), 0, 100);
        rt.smooth = smoothEff;
        rt.tone = clampI(g.tone, 0, 100);
        rt.shine = clampI(g.oil, 0, 100);
        const eff = {};
        if (smoothEff) eff.smooth = smoothEff;
        if (rt.tone) eff.tone = rt.tone;
        if (rt.shine) eff.shine = rt.shine;
        if (Object.keys(eff).length) {
            used.skin = eff;
            if (Number(g.pores)) notes.push('skin.pores→磨皮纹理保留系数（等效磨皮强度 ' + smoothEff + '）');
        }
    }
    if (effectiveSet.has('blem')) {
        const g = groups.blem || {};
        rt.spot = clampI(g.spot, 0, 100);
        rt.bodyb = clampI(g.bodySpot, 0, 100);
        const eff = {};
        if (rt.spot) eff.spot = rt.spot;
        if (rt.bodyb) eff.bodyb = rt.bodyb;
        if (Object.keys(eff).length) used.blem = eff;
    }
    if (effectiveSet.has('line')) {
        const g = groups.line || {};
        const wr = clampI(g.wrinkle, 0, 100);
        // wrinkle 为综合淡化纹路：映射到抬头纹/眼周纹/法令纹/木偶纹/颈纹
        rt.fore = wr; rt.crow = wr; rt.naso = wr; rt.mario = wr; rt.neck = wr;
        rt.bags = clampI(g.eyeBag, 0, 100);
        const eff = {};
        if (wr) { eff.fore = wr; eff.crow = wr; eff.naso = wr; eff.mario = wr; eff.neck = wr; }
        if (rt.bags) eff.bags = rt.bags;
        if (Object.keys(eff).length) {
            used.line = eff;
            if (wr) notes.push('line.wrinkle→抬头纹/眼周纹/法令纹/木偶纹/颈纹');
        }
    }
    if (effectiveSet.has('jaw')) {
        const g = groups.jaw || {};
        rt.jawLine = clampI(g.jawLine, -100, 100);
        const chinV = clampI(g.chin, -100, 100);
        if (chinV) face.chin = clampI((face.chin || 0) + chinV, -100, 100);
        const eff = {};
        if (rt.jawLine) eff.jawLine = rt.jawLine;
        if (chinV) eff.chin = chinV;
        if (Object.keys(eff).length) used.jaw = eff;
    }
    if (effectiveSet.has('mkup')) {
        const g = groups.mkup || {};
        rt.lipc = clampI(g.lip, 0, 100);
        rt.blush = clampI(g.blush, 0, 100);
        rt.brow = clampI(g.brow, 0, 100);
        const eff = {};
        if (rt.lipc) eff.lipc = rt.lipc;
        if (rt.blush) eff.blush = rt.blush;
        if (rt.brow) eff.brow = rt.brow;
        if (Object.keys(eff).length) used.mkup = eff;
    }
    if (effectiveSet.has('eye')) {
        const g = groups.eye || {};
        const sizeL = clampI(g.eyeSizeL != null ? g.eyeSizeL : g.eyeSize, -100, 100);
        const sizeR = clampI(g.eyeSizeR != null ? g.eyeSizeR : g.eyeSize, -100, 100);
        face.eyeSizeL = sizeL; face.eyeSizeR = sizeR;
        face.eyeDist = clampI(g.eyeDist, -100, 100);
        const tiltL = clampI(g.eyeTiltL != null ? g.eyeTiltL : g.eyeTilt, -100, 100);
        const tiltR = clampI(g.eyeTiltR != null ? g.eyeTiltR : g.eyeTilt, -100, 100);
        face.eyeTiltL = tiltL; face.eyeTiltR = tiltR;
        const eff = {};
        if (sizeL || sizeR) { eff.eyeSizeL = sizeL; eff.eyeSizeR = sizeR; }
        if (face.eyeDist) eff.eyeDist = face.eyeDist;
        if (tiltL || tiltR) { eff.eyeTiltL = tiltL; eff.eyeTiltR = tiltR; }
        if (Object.keys(eff).length) used.eye = eff;
    }
    if (effectiveSet.has('nose')) {
        const g = groups.nose || {};
        face.noseW = clampI(pairAvg(g, 'noseW'), -100, 100);
        face.noseH = clampI(g.noseH, -100, 100);
        const eff = {};
        if (face.noseW) eff.noseW = face.noseW;
        if (face.noseH) eff.noseH = face.noseH;
        if (Object.keys(eff).length) used.nose = eff;
    }
    if (effectiveSet.has('mouth')) {
        const g = groups.mouth || {};
        const lipShape = clampI(g.lipShape, -100, 100);
        const smile = clampI(g.smile, -100, 100);
        // lipShape 为唇形整体大小：近似映射到唇高 + 半幅唇宽
        face.mouthH = lipShape;
        face.mouthW = clampI(lipShape * 0.5, -100, 100);
        face.smile = smile;
        const eff = {};
        if (lipShape) { eff.mouthH = face.mouthH; eff.mouthW = face.mouthW; }
        if (smile) eff.smile = smile;
        if (Object.keys(eff).length) {
            used.mouth = eff;
            if (lipShape) notes.push('mouth.lipShape→唇高/唇宽');
        }
    }
    if (effectiveSet.has('face')) {
        const g = groups.face || {};
        face.faceWL = clampI(g.faceWL != null ? g.faceWL : g.faceW, -100, 100);
        face.faceWR = clampI(g.faceWR != null ? g.faceWR : g.faceW, -100, 100);
        const jawW = clampI(pairAvg(g, 'jawW'), -100, 100);
        const chinLen = clampI(g.chinLen, -100, 100);
        face.jaw = jawW;
        if (chinLen) face.chin = clampI((face.chin || 0) + chinLen, -100, 100);
        const eff = {};
        if (face.faceWL || face.faceWR) { eff.faceWL = face.faceWL; eff.faceWR = face.faceWR; }
        if (jawW) eff.jaw = jawW;
        if (chinLen) eff.chinLen = chinLen;
        if (Object.keys(eff).length) used.face = eff;
    }
    if (effectiveSet.has('shape')) {
        const g = groups.shape || {};
        shape.height = clampI(g.bodyHi, -100, 100);
        shape.waist = clampI(pairAvg(g, 'waist'), -100, 100);
        shape.legs = clampI(g.legLen, -100, 100);
        const eff = {};
        if (shape.height) eff.height = shape.height;
        if (shape.waist) eff.waist = shape.waist;
        if (shape.legs) eff.legs = shape.legs;
        if (Object.keys(eff).length) used.shape = eff;
    }

    let dev = RD.zeroDev();
    const rawEffective = {};
    if (effectiveSet.has('raw') && raw) {
        const r = raw;
        if (Number(r.temp) || Number(r.tint)) {
            dev.wb = {
                mode: 'custom',
                temp: clampI(5500 + (Number(r.temp) || 0) * 30, 1700, 14000),
                tint: clampI((Number(r.tint) || 0) * 0.4, -50, 50)
            };
            rawEffective.wb = { temp: dev.wb.temp, tint: dev.wb.tint };
        }
        if (Number(r.expo)) { dev.ev = Math.round(Math.max(-4, Math.min(4, (Number(r.expo) / 100) * 2)) * 100) / 100; rawEffective.ev = dev.ev; }
        if (Number(r.contrast)) { dev.contrast = clampI(Number(r.contrast) / 2, -50, 50); rawEffective.contrast = dev.contrast; }
        if (Number(r.sat)) { dev.sat = clampI(r.sat, -100, 100); rawEffective.sat = dev.sat; }
        for (const k of ['hl', 'sh', 'white', 'black']) {
            if (Number(r[k])) { dev[k] = clampI(r[k], -100, 100); rawEffective[k] = dev[k]; }
        }
        if (Number(r.vibrance)) rawEffective.local_vibrance = clampI(r.vibrance, -100, 100);
        if (Number(r.clarity)) rawEffective.local_clarity = clampI(r.clarity, -100, 100);
    }

    const params = {
        ng, rt, face, shape,
        mkc: null,
        link: {},
        faces: null,
        tpl: {},
        strokes: [],
        dev
    };
    return { params, used, notes, rawEffective, dev };
}

/* ==================== 主流程 ==================== */

/**
 * 执行 portrait 节点（不含 PS 落层；PS 落层由 engine.js 根据 report 中的文件完成）
 * @param {{img:object, node:object, outDir:string, workDir:string, stepIndex:number, onLog?:Function, checkStop?:Function}} options
 */
async function runPortrait(options) {
    const o = options || {};
    const img = o.img;
    if (!img || !img.width || !img.height) throw new Error('人像精修缺少上游画布');
    const node = o.node || {};
    const params = node.params || {};
    const groups = params.groups || {};
    const raw = params.raw || {};
    const outDir = o.outDir;
    const workDir = o.workDir;
    const stepIndex = o.stepIndex || 1;
    const log = typeof o.onLog === 'function' ? o.onLog : () => {};
    const checkStop = typeof o.checkStop === 'function' ? o.checkStop : () => {};
    const t0 = Date.now();

    // 1) 收集被启用的参数组
    const requested = [];
    for (const gid of adapter.PORTRAIT_GROUP_IDS) {
        if (groupIsActive(gid, groups[gid])) requested.push(gid);
    }
    if (rawIsActive(raw)) requested.push('raw');

    const beforeImg = cloneImg(img);
    const report = {
        node_id: node.id || '',
        step_index: stepIndex,
        engine: 'aurora-portrait-onnx-local',
        applied: false,
        requested_groups: requested.slice(),
        effective_groups: [],
        placeholder_groups: [],
        inactive_groups: adapter.PORTRAIT_GROUP_IDS.filter((id) => !requested.includes(id)),
        notes: [],
        elapsed_ms: 0,
        prep_ms: 0,
        export_ms: 0,
        faces: 0,
        has_person: false,
        has_pose: false,
        before_png: '',
        after_png: '',
        compare_jpg: '',
        report_path: '',
        ps_group_effective: '',
        ps_group_placeholder: ''
    };

    if (!requested.length) {
        report.summary = '未设置人像参数（11 组与 RAW 全为 0），已跳过';
        report.elapsed_ms = Date.now() - t0;
        return { applied: false, report, beforeImg, afterImg: beforeImg };
    }

    const portraitDir = path.join(outDir, 'portrait');
    fs.mkdirSync(portraitDir, { recursive: true });
    const tag = 'step' + String(stepIndex).padStart(2, '0');
    const beforePng = path.join(portraitDir, tag + '_before.png');
    const afterPng = path.join(portraitDir, tag + '_after.png');
    const compareJpg = path.join(portraitDir, tag + '_compare.jpg');

    // 2) RAW 组本地像素处理（自然饱和度 / 清晰度先于模型分析）
    const workImg = cloneImg(img);
    if (requested.includes('raw')) applyLocalRawOps(workImg, raw);
    checkStop();

    // 3) 载入人像引擎（独立工作线程，内置 ONNX 模型）
    const svc = getService(log);
    checkStop();
    const state = await svc.loadRawImage(
        { width: workImg.width, height: workImg.height, rgba: workImg.data },
        { previewMax: 1024, workEdge: 3072, name: path.basename(String(node.label || 'nodegraph')) }
    );
    checkStop();
    const info = (state && state.info) || {};
    const faceCount = Number(state.faces) || ((info.faces || []).length);
    const hasPerson = !!(state.person || state.hasP || info.person);
    const hasPose = Array.isArray(info.pose) && info.pose.length > 0;
    // 全身美型需要胯/膝/踝关键点；仅检出上半身时视为占位
    const hasLowerPose = hasPose && [23, 24, 25, 26, 27, 28].filter((i) => info.pose[i] && Number(info.pose[i][2]) >= 0.3).length >= 2;
    report.faces = faceCount;
    report.has_person = hasPerson;
    report.has_pose = hasPose;
    report.prep_ms = Number(info.ms) || 0;

    // 4) 运行期分组分类：生效 / 占位（未检出人脸、未检出姿态、纯系数无效果等）
    const effectiveSet = new Set();
    for (const gid of requested) {
        if (gid === 'raw') { effectiveSet.add('raw'); continue; }
        const g = groups[gid] || {};
        const label = adapter.PORTRAIT_GROUPS[gid].label;
        if (gid === 'blem' && faceCount <= 0) {
            if (Number(g.bodySpot)) {
                effectiveSet.add('blem');
                report.notes.push('blem.spot 占位：未检出人脸；blem.bodySpot 生效');
            } else {
                report.placeholder_groups.push({ id: gid, label, reason: '未检出人脸（ONNX 人脸检测）' });
            }
            continue;
        }
        if (FACE_GROUPS.has(gid) && gid !== 'blem' && faceCount <= 0) {
            const reason = info.faceErr && /模型/.test(String(info.faceErr))
                ? '人脸模型不可用：' + String(info.faceErr)
                : '未检出人脸（ONNX 人脸检测）';
            report.placeholder_groups.push({ id: gid, label, reason });
            continue;
        }
        if (gid === 'shape' && !hasPose) {
            report.placeholder_groups.push({ id: gid, label, reason: '未检出人体关键点（姿态模型，无法定位腰线/腿部）' });
            continue;
        }
        if (gid === 'shape' && !hasLowerPose) {
            report.placeholder_groups.push({ id: gid, label, reason: '未检出完整下身关键点（胯/膝/踝，无法定位腰线/腿部）' });
            continue;
        }
        effectiveSet.add(gid);
    }

    const built = buildEngineParams(groups, raw, effectiveSet);
    // 若某组映射后无实际数值（例如仅设置 pores 但磨皮为 0），降级为占位说明
    for (const gid of Array.from(effectiveSet)) {
        if (gid === 'raw') {
            if (!Object.keys(built.rawEffective || {}).length) {
                effectiveSet.delete('raw');
                report.placeholder_groups.push({ id: 'raw', label: 'RAW', reason: 'RAW 组数值均为 0' });
            }
            continue;
        }
        if (!built.used || !built.used[gid]) {
            effectiveSet.delete(gid);
            report.placeholder_groups.push({ id: gid, label: adapter.PORTRAIT_GROUPS[gid].label, reason: '参数为 0 或仅设置无实际效果的系数项' });
        }
    }
    for (const n of built.notes || []) report.notes.push(n);

    const effIds = adapter.PORTRAIT_GROUP_IDS.filter((id) => effectiveSet.has(id));
    for (const gid of effIds) {
        report.effective_groups.push({ id: gid, label: adapter.PORTRAIT_GROUPS[gid].label, applied: built.used[gid] });
    }
    if (effectiveSet.has('raw')) {
        report.effective_groups.push({ id: 'raw', label: 'RAW', applied: built.rawEffective });
    }

    // 5) 没有生效组：不运行模型输出，仅返回占位报告
    if (!effIds.length && !effectiveSet.has('raw')) {
        report.summary = '占位 ' + report.placeholder_groups.length + ' 组（' + report.placeholder_groups.map((p) => p.label + '：' + p.reason).join('；') + '），无生效组';
        report.elapsed_ms = Date.now() - t0;
        report.report_path = path.join(portraitDir, tag + '_report.json');
        fs.writeFileSync(report.report_path, JSON.stringify(report, null, 2), 'utf8');
        log('人像精修无生效组：' + report.summary, 'warn');
        return { applied: false, report, beforeImg, afterImg: beforeImg };
    }

    // 6) 执行本地模型精修并导出高质量 JPEG → 解码为 RGBA
    checkStop();
    const tmpAfter = path.join(workDir, 'portrait_' + tag + '_after.jpg');
    let exp;
    try {
        exp = await svc.exportResult(built.params, tmpAfter, 'jpg', 96);
    } catch (err) {
        throw new Error('人像模型执行失败：' + (err && err.message ? err.message : err));
    }
    checkStop();
    report.export_ms = Number(exp && exp.ms) || 0;
    let afterImg = decodeFile(tmpAfter);
    afterImg = resizeTo(afterImg, beforeImg.width, beforeImg.height);

    // 7) 前后对比图与独立源文件
    writePng(beforeImg, beforePng);
    writePng(afterImg, afterPng);
    writeSideBySide(beforeImg, afterImg, compareJpg);
    report.before_png = beforePng;
    report.after_png = afterPng;
    report.compare_jpg = compareJpg;
    report.applied = true;
    report.elapsed_ms = Date.now() - t0;

    const effLabels = report.effective_groups.map((g) => g.label);
    const placeText = report.placeholder_groups.length
        ? ' · 占位 ' + report.placeholder_groups.length + ' 组（' + report.placeholder_groups.map((p) => p.label + '：' + p.reason).join('；') + '）'
        : ' · 无占位组';
    report.summary = '生效 ' + report.effective_groups.length + ' 组（' + effLabels.join(' / ') + '）' + placeText + ' · 耗时 ' + report.elapsed_ms + 'ms';
    report.report_path = path.join(portraitDir, tag + '_report.json');
    fs.writeFileSync(report.report_path, JSON.stringify(report, null, 2), 'utf8');
    log('人像精修完成：' + report.summary, 'ok');
    return { applied: true, report, beforeImg, afterImg };
}

function writeSideBySide(beforeImg, afterImg, outPath) {
    const W = beforeImg.width, H = beforeImg.height;
    const maxSide = 1600;
    let b = beforeImg, a = afterImg;
    if (Math.max(W, H) > maxSide) {
        const k = maxSide / Math.max(W, H);
        const nw = Math.max(2, Math.round(W * k)), nh = Math.max(2, Math.round(H * k));
        b = resizeTo(beforeImg, nw, nh);
        a = resizeTo(afterImg, nw, nh);
    }
    const w = b.width, h = b.height;
    const out = { width: w * 2, height: h, data: new Uint8ClampedArray(w * 2 * h * 4) };
    for (let y = 0; y < h; y++) {
        out.data.set(b.data.subarray(y * w * 4, (y + 1) * w * 4), y * w * 2 * 4);
        out.data.set(a.data.subarray(y * w * 4, (y + 1) * w * 4), (y * w * 2 + w) * 4);
    }
    saveJpeg(out, outPath, 88);
}

module.exports = {
    runPortrait,
    disposePortraitService,
    buildEngineParams,
    applyLocalRawOps,
    _test: { pairAvg, hasAnyValue, cloneImg }
};
