'use strict';

/**
 * layer-pack.js — 图层包读取 / 规范化 / 演示包生成
 *
 * 图层包 = 一个目录，包含 layer_pack.json 以及按顺序命名的图层文件夹/图片。
 * 本模块负责把服务端产出的清单解析成 Photoshop 桥接端可执行的 manifest，
 * 真正建层与导出 PSD 由 ZHUANG-AI-Bridge 在 Photoshop 内完成。
 */

const fs = require('fs');
const path = require('path');

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.tif', '.tiff', '.psd', '.bmp']);

function naturalCompare(a, b) {
    return String(a).localeCompare(String(b), 'zh-CN', { numeric: true, sensitivity: 'base' });
}

function isImageFile(name) {
    return IMAGE_EXTS.has(path.extname(String(name || '')).toLowerCase());
}

function listImages(dir) {
    try {
        return fs.readdirSync(dir, { withFileTypes: true })
            .filter((ent) => ent.isFile() && isImageFile(ent.name) && !ent.name.startsWith('.'))
            .map((ent) => ent.name)
            .sort(naturalCompare);
    } catch (_) {
        return [];
    }
}

function readImageSize(filePath) {
    try {
        const fd = fs.openSync(filePath, 'r');
        const buf = Buffer.alloc(64 * 1024);
        const n = fs.readSync(fd, buf, 0, buf.length, 0);
        fs.closeSync(fd);
        if (n < 16) return null;
        // PNG
        if (n >= 24 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
            return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
        }
        // JPEG
        if (buf[0] === 0xff && buf[1] === 0xd8) {
            let off = 2;
            while (off + 9 < n) {
                if (buf[off] !== 0xff) { off++; continue; }
                while (off < n && buf[off] === 0xff) off++;
                if (off >= n) break;
                const marker = buf[off++];
                if (marker === 0xd9 || marker === 0xda) break;
                if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
                if (off + 1 >= n) break;
                const len = buf.readUInt16BE(off);
                if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
                    if (off + 7 < n) {
                        return { height: buf.readUInt16BE(off + 3), width: buf.readUInt16BE(off + 5) };
                    }
                }
                if (len < 2) break;
                off += len;
            }
        }
        // WebP VP8X / VP8L / VP8
        if (n >= 30 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
            const tag = buf.toString('ascii', 12, 16);
            if (tag === 'VP8X') {
                return { width: 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16)), height: 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16)) };
            }
            if (tag === 'VP8L' && buf[20] === 0x2f) {
                const bits = buf.readUInt32LE(21);
                return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
            }
            if (tag === 'VP8 ' && buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
                return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
            }
        }
    } catch (_) {}
    return null;
}

function resolveImageRef(entry, baseDir, rootDir) {
    const candidates = [];
    if (typeof entry === 'string') candidates.push(entry);
    else if (entry && typeof entry === 'object') {
        for (const key of ['file', 'filePath', 'path', 'image', 'src', 'filename', 'file_name', 'url']) {
            if (typeof entry[key] === 'string' && entry[key].trim()) candidates.push(entry[key].trim());
        }
    }
    for (const cand of candidates) {
        if (/^file:/i.test(cand)) {
            try { return path.normalize(require('url').fileURLToPath(cand)); } catch (_) {}
        }
        const abs = path.isAbsolute(cand) ? cand : path.resolve(baseDir, cand);
        if (fs.existsSync(abs) && fs.statSync(abs).isFile()) return abs;
        const relRoot = path.resolve(rootDir, cand);
        if (fs.existsSync(relRoot) && fs.statSync(relRoot).isFile()) return relRoot;
    }
    return '';
}

function parseBlendMode(raw, fallback) {
    if (!raw) return fallback || 'normal';
    const s = String(raw).trim();
    if (!s) return fallback || 'normal';
    const compact = s.replace(/[\s_-]+/g, '').toLowerCase();
    const map = {
        normal: 'normal', passthrough: 'passThrough', multiply: 'multiply', screen: 'screen', overlay: 'overlay',
        softlight: 'softLight', hardlight: 'hardLight', darken: 'darken', lighten: 'lighten',
        colordodge: 'colorDodge', colorburn: 'colorBurn', linearburn: 'linearBurn', lineardodge: 'linearDodge',
        add: 'linearDodge', difference: 'difference', exclusion: 'exclusion', hue: 'hue',
        saturation: 'saturation', color: 'color', luminosity: 'luminosity', vividlight: 'vividLight',
        linearlight: 'linearLight', pinlight: 'pinLight', hardmix: 'hardMix',
        subtract: 'blendSubtract', divide: 'blendDivide', darkercolor: 'darkerColor', lightercolor: 'lighterColor'
    };
    return map[compact] || (['正常', 'normal'].includes(s) ? 'normal' : s);
}

function parsePoint(entry) {
    const m = entry || {};
    let x = 0, y = 0;
    const off = m.offset || m.position || m.pos || m.translate || m.location;
    if (Array.isArray(off) && off.length >= 2) {
        x = Number(off[0]) || 0; y = Number(off[1]) || 0;
    } else if (off && typeof off === 'object') {
        x = Number(off.x != null ? off.x : (off.left != null ? off.left : (off.dx != null ? off.dx : 0))) || 0;
        y = Number(off.y != null ? off.y : (off.top != null ? off.top : (off.dy != null ? off.dy : 0))) || 0;
    }
    for (const kx of ['x', 'left', 'dx']) {
        if (m[kx] != null && !isNaN(Number(m[kx]))) { x = Number(m[kx]); break; }
    }
    for (const ky of ['y', 'top', 'dy']) {
        if (m[ky] != null && !isNaN(Number(m[ky]))) { y = Number(m[ky]); break; }
    }
    return { x, y };
}

function entryOpacity(entry, fallback = 1) {
    const raw = entry && (entry.opacity != null ? entry.opacity : entry.alpha);
    if (raw == null) return fallback;
    const n = Number(raw);
    if (!isFinite(n)) return fallback;
    if (n > 1) return Math.max(0, Math.min(1, n / 100));
    return Math.max(0, Math.min(1, n));
}

function isHiddenEntry(entry) {
    if (!entry || typeof entry !== 'object') return false;
    if (entry.visible === false || entry.hidden === true || entry.isVisible === false) return true;
    if (entry.candidate === true || entry.isCandidate === true || entry.is_candidate === true || entry.is_alternate === true) {
        return entry.visible !== true;
    }
    return false;
}

function makeLeaf(entry, filePath, rootDir, extra = {}) {
    const { x, y } = parsePoint(entry);
    const name = (extra.name || (entry && (entry.name || entry.title || entry.label))
        || path.basename(filePath, path.extname(filePath))).toString();
    const hidden = extra.hidden != null ? !!extra.hidden : isHiddenEntry(entry);
    return {
        type: 'layer',
        name,
        filePath: path.resolve(filePath),
        x: extra.x != null ? extra.x : x,
        y: extra.y != null ? extra.y : y,
        visible: entry && entry.visible === true ? true : !hidden,
        opacity: entryOpacity(entry, extra.opacity != null ? extra.opacity : 1),
        blendMode: parseBlendMode((entry && (entry.blendMode || entry.blend || entry.blendingMode || entry.mode)), extra.blendMode || 'normal'),
        rasterize: true
    };
}

function normalizeEntry(entry, ctx) {
    const rootDir = ctx.rootDir;
    const dir = ctx.dir;
    if (typeof entry === 'string') {
        const abs = resolveImageRef(entry, dir, rootDir);
        if (!abs) {
            ctx.warnings.push('找不到图片：' + entry);
            return null;
        }
        return makeLeaf({}, abs, rootDir);
    }
    if (!entry || typeof entry !== 'object') return null;
    const type = String(entry.type || entry.kind || '').toLowerCase();
    if (type === 'group' || Array.isArray(entry.children)) {
        const base = entry.dir || entry.folder || entry.directory;
        const baseDir = base ? path.resolve(dir, base) : dir;
        const children = [];
        for (const ch of (entry.children || [])) {
            const node = normalizeEntry(ch, Object.assign({}, ctx, { dir: baseDir }));
            if (node) children.push(node);
        }
        if (!children.length && baseDir && fs.existsSync(baseDir)) {
            for (const img of listImages(baseDir)) {
                children.push(makeLeaf({ name: path.basename(img, path.extname(img)), visible: children.length === 0 }, path.join(baseDir, img), rootDir));
            }
        }
        const { x, y } = parsePoint(entry);
        return {
            type: 'group',
            name: String(entry.name || entry.title || (base ? path.basename(String(base)) : '图层组')),
            x, y,
            visible: !isHiddenEntry(entry),
            opacity: entryOpacity(entry, 1),
            blendMode: parseBlendMode(entry.blendMode || entry.blend || entry.blendingMode, 'passThrough'),
            children
        };
    }

    // 显式候选列表：candidates / alternatives / variants
    const candList = entry.candidates || entry.alternatives || entry.variants;
    if (Array.isArray(candList) && candList.length) {
        const children = [];
        candList.forEach((c, idx) => {
            const cObj = (typeof c === 'string') ? { file: c } : (c || {});
            const abs = resolveImageRef(cObj, dir, rootDir);
            if (!abs) { ctx.warnings.push('找不到候选图层：' + JSON.stringify(c)); return; }
            const chosen = cObj.visible === true || cObj.chosen === true || cObj.selected === true || cObj.picked === true
                || (idx === 0 && entry.candidatesHidden !== true && !isHiddenEntry(entry));
            const hidden = !chosen;
            const child = makeLeaf(cObj, abs, rootDir, { hidden });
            child.name = String(cObj.name || child.name);
            children.push(child);
        });
        const { x, y } = parsePoint(entry);
        return {
            type: 'group',
            name: String(entry.name || entry.title || '候选图层'),
            x, y,
            visible: !isHiddenEntry(entry) || entry.candidateGroupVisible === true,
            opacity: entryOpacity(entry, 1),
            blendMode: parseBlendMode(entry.blendMode || entry.blend, 'passThrough'),
            children
        };
    }

    // 图层文件夹：dir/folder/directory
    const folderRel = entry.dir || entry.folder || entry.directory || entry.layerDir;
    if (folderRel && typeof folderRel === 'string') {
        const absDir = path.isAbsolute(folderRel) ? folderRel : path.resolve(dir, folderRel);
        const imgs = fs.existsSync(absDir) ? listImages(absDir) : [];
        if (!imgs.length) {
            ctx.warnings.push('图层文件夹为空或不存在：' + folderRel);
            return null;
        }
        const { x, y } = parsePoint(entry);
        if (imgs.length === 1 && entry.group !== true && entry.asGroup !== true) {
            return makeLeaf(entry, path.join(absDir, imgs[0]), rootDir, { x, y });
        }
        const children = imgs.map((imgName, idx) => {
            const hidden = idx === 0 ? isHiddenEntry(entry) : true;
            return makeLeaf({}, path.join(absDir, imgName), rootDir, {
                name: path.basename(imgName, path.extname(imgName)),
                hidden,
                x: 0, y: 0,
                opacity: 1, blendMode: 'normal'
            });
        });
        return {
            type: 'group',
            name: String(entry.name || entry.title || path.basename(absDir)),
            x, y,
            visible: !isHiddenEntry(entry),
            opacity: entryOpacity(entry, 1),
            blendMode: parseBlendMode(entry.blendMode || entry.blend, 'passThrough'),
            children
        };
    }

    // 单个图层
    const abs = resolveImageRef(entry, dir, rootDir);
    if (!abs) {
        ctx.warnings.push('找不到图层文件：' + (entry.name || entry.file || entry.path || JSON.stringify(entry).slice(0, 80)));
        return null;
    }
    return makeLeaf(entry, abs, rootDir);
}

function findManifestFile(packPath) {
    const p = path.resolve(String(packPath || ''));
    if (!fs.existsSync(p)) throw new Error('图层包路径不存在：' + p);
    const st = fs.statSync(p);
    if (st.isFile()) return p;
    const names = ['layer_pack.json', 'layer-pack.json', 'layers.json', 'manifest.json', 'pack.json'];
    for (const n of names) {
        const cand = path.join(p, n);
        if (fs.existsSync(cand)) return cand;
    }
    // 找不到约定清单时，尝试任意 *pack*.json
    const jsonFiles = fs.readdirSync(p).filter((f) => /\.json$/i.test(f));
    if (jsonFiles.length === 1) return path.join(p, jsonFiles[0]);
    throw new Error('目录中未找到 layer_pack.json：' + p);
}

function parseLayerPack(packPath) {
    const manifestPath = findManifestFile(packPath);
    const rootDir = path.dirname(manifestPath);
    let raw;
    try {
        raw = JSON.parse(fs.readFileSync(manifestPath, 'utf8').replace(/^\uFEFF/, ''));
    } catch (err) {
        throw new Error('layer_pack.json 解析失败：' + (err && err.message ? err.message : err));
    }
    let root = raw || {};
    let entries = [];
    if (Array.isArray(root)) {
        entries = root;
        root = { layers: entries };
    } else {
        for (const key of ['layers', 'items', 'nodes', 'layerPack', 'layer_pack', 'children']) {
            if (Array.isArray(root[key])) { entries = root[key]; break; }
        }
        if (!entries.length && Array.isArray(root.data && root.data.layers)) entries = root.data.layers;
    }
    // 顶层可能是 { layers: [...] } 或 { pack: { layers: [...] } }
    if (!entries.length && root.pack && Array.isArray(root.pack.layers)) {
        root = root.pack;
        entries = root.layers;
    }
    if (!entries.length) {
        // 目录约定：按顺序命名的图层文件夹
        const dirs = fs.readdirSync(rootDir, { withFileTypes: true })
            .filter((ent) => ent.isDirectory() && listImages(path.join(rootDir, ent.name)).length > 0)
            .map((ent) => ent.name)
            .sort(naturalCompare);
        entries = dirs.map((name) => ({ name, folder: name }));
    }
    const ctx = { rootDir, dir: rootDir, warnings: [] };
    const layers = [];
    for (const entry of entries) {
        const node = normalizeEntry(entry, ctx);
        if (node) layers.push(node);
    }
    if (!layers.length) throw new Error('图层包内没有可用图层（空清单或图片缺失）');

    // 画布尺寸
    let width = Number(root.width || root.canvasWidth || (root.canvas && root.canvas.width) || (root.size && root.size.width) || 0);
    let height = Number(root.height || root.canvasHeight || (root.canvas && root.canvas.height) || (root.size && root.size.height) || 0);
    if ((!width || !height) && Array.isArray(root.size) && root.size.length >= 2) {
        width = Number(root.size[0]) || width;
        height = Number(root.size[1]) || height;
    }
    const firstImage = findFirstLeaf(layers);
    if ((!width || !height) && firstImage) {
        const sz = readImageSize(firstImage.filePath);
        if (sz) { width = width || sz.width; height = height || sz.height; }
    }
    if (!width || !height) {
        width = width || 1024; height = height || 1024;
        ctx.warnings.push('清单未提供画布尺寸，已按 1024×1024 兜底');
    }
    const resolution = Number(root.resolution || root.dpi || 72) || 72;
    const stackOrder = String(root.stackOrder || root.order || 'bottom-up').toLowerCase();
    // stackOrder=top-down 时反转成桥接端需要的 bottom-up
    if (/top-?down/.test(stackOrder)) layers.reverse();

    const stats = countStats(layers);
    return {
        manifestPath,
        rootDir,
        name: String(root.name || root.title || root.packName || path.basename(rootDir)),
        width: Math.round(width),
        height: Math.round(height),
        resolution,
        stackOrder: /top-?down/.test(stackOrder) ? 'top-down' : 'bottom-up',
        layers,
        stats,
        warnings: ctx.warnings
    };
}

function findFirstLeaf(nodes) {
    for (const n of (nodes || [])) {
        if (n.type === 'group') {
            const f = findFirstLeaf(n.children);
            if (f) return f;
        } else if (n.filePath) return n;
    }
    return null;
}

function countStats(nodes, acc) {
    const s = acc || { layers: 0, groups: 0, hidden: 0 };
    for (const n of (nodes || [])) {
        if (n.type === 'group') {
            s.groups += 1;
            if (n.visible === false) s.hidden += 1;
            countStats(n.children, s);
        } else {
            s.layers += 1;
            if (n.visible === false) s.hidden += 1;
        }
    }
    return s;
}

/* ---------------- 演示图层包（验证 / 首次体验） ---------------- */

function createDemoPack(targetDir) {
    const { PNG } = require('pngjs');
    const dir = path.resolve(String(targetDir || ''));
    fs.mkdirSync(dir, { recursive: true });
    const W = 720, H = 540;

    function writePng(relPath, drawFn) {
        const abs = path.join(dir, relPath);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        const png = new PNG({ width: W, height: H });
        png.data.fill(0);
        drawFn(png, W, H);
        fs.writeFileSync(abs, PNG.sync.write(png));
        return relPath.replace(/\\/g, '/');
    }

    function setPx(png, x, y, r, g, b, a) {
        if (x < 0 || y < 0 || x >= png.width || y >= png.height) return;
        const i = (y * png.width + x) * 4;
        const sa = a / 255;
        const da = png.data[i + 3] / 255;
        const outA = sa + da * (1 - sa);
        if (outA <= 0) return;
        png.data[i] = Math.round((r * sa + png.data[i] * da * (1 - sa)) / outA);
        png.data[i + 1] = Math.round((g * sa + png.data[i + 1] * da * (1 - sa)) / outA);
        png.data[i + 2] = Math.round((b * sa + png.data[i + 2] * da * (1 - sa)) / outA);
        png.data[i + 3] = Math.round(outA * 255);
    }
    function fillRect(png, x0, y0, w, h, r, g, b, a) {
        for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x0 + w; x++) setPx(png, x, y, r, g, b, a);
    }
    function fillCircle(png, cx, cy, rad, r, g, b, a) {
        for (let y = cy - rad; y <= cy + rad; y++) for (let x = cx - rad; x <= cx + rad; x++) {
            if ((x - cx) * (x - cx) + (y - cy) * (y - cy) <= rad * rad) setPx(png, x, y, r, g, b, a);
        }
    }

    // 01 背景：完整画布
    const base = writePng('01_背景/背景.png', (png) => {
        for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
            const t = y / H;
            setPx(png, x, y, Math.round(28 + 30 * t), Math.round(40 + 45 * t), Math.round(70 + 60 * t), 255);
        }
    });
    // 02 主体：全画布透明底上的主体形状
    const subject = writePng('02_主体/主体.png', (png) => {
        fillCircle(png, 360, 255, 150, 232, 188, 152, 255);
        fillRect(png, 210, 400, 300, 140, 70, 130, 190, 255);
    });
    // 03 装饰：局部偏移图（左上角位于 (80, 60)）
    const decoAbs = path.join(dir, '03_装饰', '光斑.png');
    fs.mkdirSync(path.dirname(decoAbs), { recursive: true });
    const deco = new PNG({ width: 220, height: 140 });
    deco.data.fill(0);
    fillCircle(deco, 110, 70, 62, 255, 214, 120, 210);
    fs.writeFileSync(decoAbs, PNG.sync.write(deco));
    // 04 候选：3 个候选调色层（第一条可见，其余候选隐藏）
    const candA = writePng('04_候选/候选A.png', (png) => { fillRect(png, 40, 40, 200, 80, 255, 180, 80, 130); });
    const candB = writePng('04_候选/候选B.png', (png) => { fillRect(png, 40, 40, 200, 80, 120, 220, 255, 130); });
    const candC = writePng('04_候选/候选C.png', (png) => { fillRect(png, 40, 40, 200, 80, 180, 150, 255, 130); });

    const manifest = {
        name: '演示图层包',
        width: W,
        height: H,
        resolution: 72,
        stackOrder: 'bottom-up',
        layers: [
            { name: '背景', file: base, x: 0, y: 0, visible: true, opacity: 1, blendMode: 'normal' },
            { name: '主体', file: subject, x: 0, y: 0, visible: true, opacity: 1, blendMode: 'normal' },
            { name: '装饰·柔光', file: '03_装饰/光斑.png', x: 80, y: 60, visible: true, opacity: 0.7, blendMode: 'screen' },
            {
                name: '候选调色', type: 'group', visible: true, opacity: 1, blendMode: 'passThrough',
                children: [
                    { name: '候选A', file: candA, visible: true, opacity: 0.65, blendMode: 'softLight' },
                    { name: '候选B', file: candB, visible: false, opacity: 0.65, blendMode: 'softLight', candidate: true },
                    { name: '候选C', file: candC, visible: false, opacity: 0.5, blendMode: 'overlay', candidate: true }
                ]
            }
        ]
    };
    fs.writeFileSync(path.join(dir, 'layer_pack.json'), JSON.stringify(manifest, null, 2), 'utf8');
    return { dir, manifestPath: path.join(dir, 'layer_pack.json') };
}

module.exports = {
    parseLayerPack,
    createDemoPack,
    readImageSize,
    listImages,
    findManifestFile,
    countStats
};
