'use strict';

/**
 * portrait/service.js — 主进程侧人像精修服务
 * 负责解码输入图片、调度本地推理线程、构造参数并输出 JPG/PNG/PSD。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { Worker } = require('worker_threads');
const { nativeImage } = require('electron');

const PE = require('./renderer/portrait-engine');
const RD = require('./renderer/raw-develop');

/** 把 app.asar 内的路径映射到 app.asar.unpacked（onnxruntime 原生模块无法从 asar 内读取模型） */
function toUnpackedPath(p) {
    return String(p || '').replace(/app\.asar([\\/])/g, 'app.asar.unpacked$1');
}

class PortraitService {
    constructor(options = {}) {
        const defaultModelDir = path.join(__dirname, 'models');
        const candidates = [];
        if (options.modelDir) candidates.push(toUnpackedPath(options.modelDir), options.modelDir);
        candidates.push(toUnpackedPath(defaultModelDir), defaultModelDir);
        this.modelDir = candidates.find((p) => p && fs.existsSync(p)) || toUnpackedPath(defaultModelDir);
        this.onLog = typeof options.onLog === 'function' ? options.onLog : () => {};
        this.worker = null;
        this.seq = 0;
        this.pending = new Map();
        this.session = null;
        this.tmpRoot = path.join(os.tmpdir(), 'aurora-portrait');
        fs.mkdirSync(this.tmpRoot, { recursive: true });
        this._initPromise = null;
    }

    log(level, message) {
        try { this.onLog({ level: level || 'info', scope: '人像精修', message: String(message || '') }); } catch (_) {}
    }

    ensureWorker() {
        if (this.worker) return Promise.resolve();
        if (this._initPromise) return this._initPromise;
        this._initPromise = (async () => {
            this.worker = new Worker(path.join(__dirname, 'worker.js'), {
                resourceLimits: { maxOldGenerationSizeMb: 4096 }
            });
            this.worker.on('message', (msg) => {
                const item = this.pending.get(msg && msg.id);
                if (!item) return;
                this.pending.delete(msg.id);
                if (msg.ok) item.resolve(msg.result);
                else item.reject(new Error(msg.error || '人像推理失败'));
            });
            this.worker.on('error', (err) => {
                this.log('err', '人像工作线程异常：' + (err && err.message ? err.message : err));
                for (const [, item] of this.pending) item.reject(err);
                this.pending.clear();
                this.worker = null;
            });
            this.worker.on('exit', () => {
                this.worker = null;
            });
            const info = await this.callRaw('init', { modelDir: this.modelDir });
            this.log('ok', '本地人像模型已加载：人脸=' + (info && info.face ? '就绪' : '缺失') + '，人像分割=' + (info && info.seg ? '就绪' : '缺失') + '，姿态=' + (info && info.pose ? '就绪' : '未启用'));
            return info;
        })();
        try { return this._initPromise; } finally { this._initPromise = null; }
    }

    callRaw(op, args) {
        if (!this.worker) return Promise.reject(new Error('人像工作线程未启动'));
        const id = ++this.seq;
        return new Promise((resolve, reject) => {
            this.pending.set(id, { resolve, reject });
            this.worker.postMessage({ id, op, args: args || {} });
        });
    }

    async call(op, args) {
        await this.ensureWorker();
        return this.callRaw(op, args);
    }

    decodeToRaw(filePath) {
        const img = nativeImage.createFromPath(filePath);
        if (img.isEmpty()) throw new Error('无法解码图片（支持 jpg / png / webp）：' + path.basename(filePath));
        const size = img.getSize();
        const w = size.width, h = size.height;
        if (!w || !h) throw new Error('图片尺寸无效');
        const bmp = img.toBitmap(); // BGRA
        const rgba = Buffer.alloc(w * h * 4);
        for (let i = 0; i < bmp.length; i += 4) {
            rgba[i] = bmp[i + 2];
            rgba[i + 1] = bmp[i + 1];
            rgba[i + 2] = bmp[i];
            rgba[i + 3] = bmp[i + 3];
        }
        return { width: w, height: h, rgba };
    }

    async loadImage(filePath, options = {}) {
        await this.ensureWorker();
        const abs = path.resolve(String(filePath || ''));
        if (!fs.existsSync(abs)) throw new Error('图片不存在：' + abs);
        const decoded = this.decodeToRaw(abs);
        return this.startSession(decoded, abs, path.basename(abs), options);
    }

    /** 直接从内存 RGBA 载入（节点图执行引擎使用，避免落盘解码额外 PNG/JPG） */
    async loadRawImage(raw, options = {}) {
        await this.ensureWorker();
        const r = raw || {};
        const w = Math.round(Number(r.width) || 0);
        const h = Math.round(Number(r.height) || 0);
        if (!(w > 0 && h > 0) || !r.rgba || r.rgba.length < w * h * 4) throw new Error('无效的 RGBA 图像数据');
        const rgba = Buffer.isBuffer(r.rgba)
            ? r.rgba
            : Buffer.from(r.rgba.buffer, r.rgba.byteOffset, w * h * 4);
        const name = String(options.name || 'nodegraph-input');
        return this.startSession({ width: w, height: h, rgba }, '', name, options);
    }

    async startSession(decoded, absFilePath, name, options = {}) {
        const t0 = Date.now();
        const token = 'p_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7);
        const sessionDir = path.join(this.tmpRoot, token);
        fs.mkdirSync(sessionDir, { recursive: true });
        const rawPath = path.join(sessionDir, 'input.rgba');
        fs.writeFileSync(rawPath, decoded.rgba);
        const previewPath = path.join(sessionDir, 'preview.png');
        const mapsPath = path.join(sessionDir, 'maps.png');
        const workEdge = [2048, 3072, 4096].includes(Number(options.workEdge)) ? Number(options.workEdge) : 3072;
        const info = await this.call('prep', {
            rawPath,
            w: decoded.width,
            h: decoded.height,
            comp: 4,
            isFull: true,
            display: true,
            previewPath,
            mapsPath,
            previewMax: Number(options.previewMax) || 1200,
            workEdge,
            token,
            name
        });
        if (this.session && this.session.dir && this.session.dir !== sessionDir) {
            try { fs.rmSync(this.session.dir, { recursive: true, force: true }); } catch (_) {}
        }
        this.session = { token, filePath: absFilePath || '', dir: sessionDir, rawPath, previewPath, mapsPath, info, params: null };
        this.log('ok', '已读入 ' + name + ' ' + decoded.width + '×' + decoded.height + '，人脸 ' + ((info && info.faces && info.faces.length) || 0) + ' 张，用时 ' + (info && info.ms ? info.ms : (Date.now() - t0)) + 'ms');
        return this.getState(info);
    }

    getState(extra) {
        const s = this.session;
        if (!s) return { loaded: false };
        return {
            loaded: true,
            filePath: s.filePath,
            name: path.basename(s.filePath),
            width: s.info.W,
            height: s.info.H,
            fullWidth: s.info.fullW || s.info.W,
            fullHeight: s.info.fullH || s.info.H,
            pw: s.info.pw,
            ph: s.info.ph,
            faces: (s.info.faces || []).length,
            person: !!s.info.person,
            hasP: !!s.info.hasP,
            skinSeg: !!s.info.skinSeg,
            faceErr: s.info.faceErr || '',
            personErr: s.info.personErr || '',
            previewUrl: '',
            mapsUrl: '',
            previewPath: s.previewPath,
            mapsPath: s.mapsPath,
            params: s.params,
            info: extra || s.info
        };
    }

    /** 把面板的简化控制项转换成橙子AI人像引擎参数。 */
    buildParams(ui) {
        const u = ui || {};
        const rt = {};
        const rtKeys = ['smooth', 'even', 'tone', 'bsmooth', 'spot', 'shine', 'darkc', 'bags', 'fore', 'lip', 'crow', 'bunny', 'naso', 'cheekl', 'mario', 'peri', 'neck', 'sidef', 'jawLift', 'jawLine', 'neckSoft', 'basecoat', 'shadow', 'liner', 'lashes', 'lipc', 'blush', 'contour', 'hilite', 'brow', 'aegyo', 'eyeb', 'bodyb', 'stretch'];
        for (const k of rtKeys) if (u.rt && u.rt[k] != null) rt[k] = Number(u.rt[k]) || 0;
        if (u.preset) applyPresetTo(u.preset, rt, u);
        const ng = {
            amt: Number(u.ng && u.ng.amt != null ? u.ng.amt : (u.ngAmt != null ? u.ngAmt : 0)) || 0,
            body: Number(u.ng && u.ng.body != null ? u.ng.body : (u.ngBody != null ? u.ngBody : 0)) || 0,
            depth: Number(u.ng && u.ng.depth != null ? u.ng.depth : (u.ngDepth != null ? u.ngDepth : 0)) || 0,
            depthB: Number(u.ng && u.ng.depthB != null ? u.ng.depthB : (u.ngDepthB != null ? u.ngDepthB : 0)) || 0,
            size: Number(u.ng && u.ng.size != null ? u.ng.size : 50) || 50,
            tol: 50
        };
        const face = {};
        if (u.face && typeof u.face === 'object') {
            for (const k of ['eyeSizeL', 'eyeSizeR', 'eyeH', 'faceW', 'jaw', 'vface', 'chin', 'noseW', 'mouthW', 'smile', 'cheek', 'small']) {
                if (u.face[k] != null) face[k] = Number(u.face[k]) || 0;
            }
        }
        const shape = {};
        if (u.shape && typeof u.shape === 'object') {
            for (const k of ['slim', 'height', 'head', 'faceS', 'neckLen', 'neckW', 'waist', 'thigh', 'calf', 'legs']) {
                if (u.shape[k] != null) shape[k] = Number(u.shape[k]) || 0;
            }
        }
        return {
            ng,
            rt,
            face,
            shape,
            link: {},
            mkc: PE.normMkc(null),
            faces: null,
            tpl: PE.zeroFace(),
            strokes: Array.isArray(u.strokes) ? u.strokes : [],
            dev: RD.zeroDev()
        };
    }

    async preview(params, options = {}) {
        if (!this.session) throw new Error('请先载入人像图片');
        const p = params || this.buildParams(this.session.params || {});
        this.session.params = p;
        const outPath = path.join(this.session.dir, 'retouched_preview.jpg');
        const t0 = Date.now();
        const maxEdge = Number(options.maxEdge) > 0 ? Math.round(Number(options.maxEdge)) : 1400;
        const r = await this.call('exportImg', { params: p, fmt: 'jpg', outPath, quality: 86, space: 'srgb', noIcc: true, maxEdge });
        if (!r || !r.ok) throw new Error('精修预览失败');
        const ms = Date.now() - t0;
        if (options.log !== false) this.log('ok', '精修预览完成（' + ms + 'ms）');
        return {
            ok: true,
            previewPath: outPath,
            previewUrl: 'file:///' + outPath.replace(/\\/g, '/') + '?t=' + Date.now(),
            width: r.w,
            height: r.h,
            ms
        };
    }

    async exportResult(params, outPath, format = 'jpg', quality = 95) {
        if (!this.session) throw new Error('请先载入人像图片');
        const p = params || this.session.params || this.buildParams({});
        this.session.params = p;
        const fmt = String(format || 'jpg').toLowerCase() === 'psd' ? 'psd' : 'jpg';
        const abs = path.resolve(String(outPath || path.join(this.session.dir, 'retouched.' + fmt)));
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        const t0 = Date.now();
        let r;
        if (fmt === 'psd') {
            r = await this.call('exportImg', { params: p, fmt: 'psd', outPath: abs, bits: 16, space: 'srgb' });
        } else {
            r = await this.call('exportImg', { params: p, fmt: 'jpg', outPath: abs, quality: Math.max(60, Math.min(100, Number(quality) || 95)), space: 'srgb' });
        }
        if (!r || !r.ok) throw new Error('导出精修结果失败');
        this.log('ok', '精修结果已导出：' + abs + '（' + (Date.now() - t0) + 'ms）');
        return { ok: true, path: abs, format: fmt, width: r.w, height: r.h, ms: Date.now() - t0 };
    }

    dispose() {
        if (this.worker) {
            try { this.worker.terminate(); } catch (_) {}
            this.worker = null;
        }
        this.session = null;
    }
}

function applyPresetTo(preset, rt, u) {
    if (preset === 'daily') {
        Object.assign(rt, { smooth: 20, even: 30, tone: 25, spot: 70, shine: 35, darkc: 45, bags: 30, lip: 25, fore: 45, crow: 45, bunny: 35, naso: 35, cheekl: 35, mario: 35, peri: 35, neck: 40, bodyb: 50 });
    } else if (preset === 'pro') {
        Object.assign(rt, { even: 25, tone: 35, spot: 60, darkc: 40, bags: 25, hilite: 20, contour: 20 });
        u.ngDepth = 35; u.ngBody = 60; if (!u.ngAmt) u.ngAmt = 100;
    } else if (preset === 'makeup') {
        Object.assign(rt, { spot: 50, lipc: 35, blush: 30, contour: 25, hilite: 25, brow: 30, aegyo: 30, eyeb: 30 });
        if (!u.ngAmt) u.ngAmt = 100;
    }
}

module.exports = { PortraitService };
