'use strict';

/**
 * nodegraph/adapter.js — 中控台节点图 JSON 兼容读取 + 适配层
 *
 * 对齐 ZeroStudio-后端工作树 auto_pipeline/graph.py（version=1）：
 *   { version, id, name, description, nodes:[{id,type,label,x,y,params}],
 *     edges:[{id,from,fromPort,to,toPort}], settings:{...}, meta:{...} }
 * 兼容读取（字段缺失/命名差异容错）：
 *   - 顶层可包在 graph / workflow / data 下
 *   - nodes 可为数组或 {id:node} 映射；type 支持中英文别名
 *   - params 可为 params/data/config/options/props，或与节点结构字段同层
 *   - edges 支持 from/source/src/fromNode、to/target/dst/toNode、
 *     fromPort/sourcePort/fromHandle/sourceHandle、toPort/targetPort/toHandle/targetHandle
 *   - 端口缺省时按节点端口类型自动推断
 *   - 未知节点类型保留为占位节点（不阻塞整图解析），执行时跳过并记录
 */

const GRAPH_VERSION = 1;
const MAX_NODES = 120;

const ALLOWED_PARTS = ['full', 'face', 'hair', 'upper', 'chest', 'lower', 'top', 'bottom', 'left', 'center', 'right', 'bg'];
const REGION_PARTS = new Set(['face', 'hair', 'upper', 'chest', 'lower']);
const IMAGE_LIKE = new Set(['image', 'canvas', 'graded']);

// 中控台「人像精修」11 组参数 + RAW 组（与 ZeroStudio PtSections / PtRawRows 一致）
// 范围为 [min, max, paired?]；paired 表示左右成对（L/R），引擎侧按左右或整值处理
const PORTRAIT_GROUPS = {
    ng: {
        label: '中性灰',
        keys: { amt: [0, 200], body: [0, 200], depth: [0, 100], depthB: [0, 100], size: [0, 100] }
    },
    skin: {
        label: '磨皮·肤色',
        keys: { smooth: [0, 100], tone: [0, 100], pores: [0, 100], oil: [0, 100] }
    },
    blem: {
        label: '祛瑕疵',
        keys: { spot: [0, 100], bodySpot: [0, 100] }
    },
    line: {
        label: '祛皱纹',
        keys: { wrinkle: [0, 100], eyeBag: [0, 100] }
    },
    jaw: {
        label: '双下巴·下颌线',
        keys: { jawLine: [-100, 100], chin: [-100, 100] }
    },
    mkup: {
        label: '妆容',
        keys: { lip: [0, 100], blush: [0, 100], brow: [0, 100] }
    },
    eye: {
        label: '眼睛',
        keys: { eyeSize: [-100, 100, true], eyeDist: [-100, 100], eyeTilt: [-100, 100, true] }
    },
    nose: {
        label: '鼻子',
        keys: { noseW: [-100, 100, true], noseH: [-100, 100] }
    },
    mouth: {
        label: '嘴巴',
        keys: { lipShape: [-100, 100], smile: [-100, 100, true] }
    },
    face: {
        label: '脸型',
        keys: { faceW: [-100, 100, true], jawW: [-100, 100, true], chinLen: [-100, 100] }
    },
    shape: {
        label: '全身美型',
        keys: { bodyHi: [-100, 100], waist: [-100, 100, true], legLen: [-100, 100] }
    }
};
const PORTRAIT_GROUP_IDS = Object.keys(PORTRAIT_GROUPS);
const PORTRAIT_RAW_KEYS = {
    temp: [-100, 100], tint: [-100, 100], expo: [-100, 100], hl: [-100, 100], sh: [-100, 100],
    white: [-100, 100], black: [-100, 100], contrast: [-100, 100], sat: [-100, 100],
    vibrance: [-100, 100], clarity: [-100, 100]
};

// 与后端 NODE_DEFS 对齐；输入/输出端口 id 与类型保持一致
const NODE_DEFS = {
    input: {
        label: '输入',
        desc: '读取 Photoshop 当前打开的文档（或显式本地图片）作为工作底图',
        inputs: [],
        outputs: [{ id: 'image', label: '图像', type: 'image' }],
        defaults: { source: 'upload', note: '' }
    },
    detect: {
        label: '识图定框',
        desc: '调用插件识图渠道输出部位框；mock 时使用占位框',
        inputs: [{ id: 'image', label: '图像', type: 'image', required: true }],
        outputs: [{ id: 'boxes', label: '定框', type: 'boxes' }],
        defaults: { parts: [], use_mock: null, det_model: '', retries: 1 }
    },
    crop: {
        label: '裁剪吸附',
        desc: '按部位/外扩/比例吸附计算裁剪框与尺寸档',
        inputs: [{ id: 'boxes', label: '定框', type: 'boxes', required: true }],
        outputs: [{ id: 'crop', label: '裁剪框', type: 'crop' }],
        defaults: { part: 'bg', pad: 30, ratio: '跟原图', tier: '2K', bbox: null }
    },
    generate: {
        label: '生成候选',
        desc: '裁图编码并调用插件自带生图渠道生成 n 个候选',
        inputs: [
            { id: 'image', label: '图像', type: 'image', required: true },
            { id: 'crop', label: '裁剪框', type: 'crop', required: true }
        ],
        outputs: [{ id: 'candidates', label: '候选', type: 'candidates' }],
        defaults: {
            part: 'bg', label: '', prompt: '', provider: '', model: '',
            ratio: '跟原图', pad: 30, tier: '2K', n: 1, ctl: {}, allow_empty_prompt: false
        }
    },
    mask: {
        label: '蒙版',
        desc: '使用插件内置 ONNX 人像分割模型生成语义蒙版（人物/皮肤/头发/衣服/背景/脸部皮肤）',
        inputs: [{ id: 'image', label: '图像', type: 'image', required: true }],
        outputs: [{ id: 'mask', label: '蒙版', type: 'mask' }],
        defaults: { mode: 'light', protect_person: true, dilate_px: 12 }
    },
    composite: {
        label: '回贴合成',
        desc: '候选缩放/颜色匹配/接缝检查/羽化回贴，并在 PS 文档中写入分层',
        inputs: [
            { id: 'candidates', label: '候选', type: 'candidates', required: true },
            { id: 'mask', label: '蒙版', type: 'mask', required: false },
            { id: 'canvas', label: '画布', type: 'canvas', required: false }
        ],
        outputs: [{ id: 'canvas', label: '画布', type: 'canvas' }],
        defaults: {
            part: '', label: '', feather_px: 16, strength: 1.0,
            color_match: true, max_patch_area_ratio: 0.35, stamp: true
        }
    },
    grade: {
        label: '调色',
        desc: '在 Photoshop 中对成片执行 PS 调色（本地预设/显式参数；后端 XMP+Gemini Colorist 在插件内降级为本地方案）',
        inputs: [{ id: 'canvas', label: '画布', type: 'canvas', required: true }],
        outputs: [{ id: 'graded', label: '成片', type: 'graded' }],
        defaults: { preset_code: '', order: 'retouch_then_color' }
    },
    portrait: {
        label: '人像精修',
        desc: '使用插件内置 ONNX 人像模型 + 本地像素处理执行 11 组人像参数 + RAW 组（对当前 PS 文档或上游画布生效，产出前后对比与生效/占位分组）',
        inputs: [
            { id: 'image', label: '图像', type: 'image', required: false },
            { id: 'canvas', label: '画布', type: 'canvas', required: false },
            { id: 'graded', label: '成片', type: 'graded', required: false }
        ],
        outputs: [{ id: 'canvas', label: '画布', type: 'canvas' }],
        defaults: { groups: {}, raw: {}, preset: '' }
    },
    output: {
        label: '输出',
        desc: '导出成片 JPG / 分层 PSD 副本 / 清单清单',
        inputs: [{ id: 'graded', label: '成片', type: 'graded', required: true }],
        outputs: [],
        defaults: { graded_name: 'graded.jpg', write_layer_pack: true }
    }
};

const TYPE_ALIASES = {
    '输入': 'input', '原图': 'input', 'source': 'input', 'image': 'input', 'upload': 'input', 'load': 'input',
    '识图定框': 'detect', '识图': 'detect', 'detect': 'detect', 'detection': 'detect', 'vision': 'detect',
    'vision_box': 'detect', 'identify': 'detect', 'recognize': 'detect', 'box': 'detect', 'boxes': 'detect',
    '裁剪吸附': 'crop', '裁剪': 'crop', 'crop': 'crop', 'crop_snap': 'crop', 'snap': 'crop', 'snap_crop': 'crop',
    '生成候选': 'generate', '生成': 'generate', 'generate': 'generate', 'gen': 'generate', 'generation': 'generate',
    'img2img': 'generate', 'candidate': 'generate', 'candidates': 'generate', 'inpaint': 'generate',
    '蒙版': 'mask', '语义蒙版': 'mask', 'mask': 'mask', 'masks': 'mask', 'segmentation': 'mask', 'segment': 'mask', 'matte': 'mask',
    '回贴': 'composite', '回贴合成': 'composite', '合成': 'composite', 'composite': 'composite', 'paste': 'composite',
    'paste_region': 'composite', 'blend': 'composite', 'merge': 'composite',
    '调色': 'grade', 'color': 'grade', 'colour': 'grade', 'grade': 'grade', 'grading': 'grade', 'color_grade': 'grade', 'color-grade': 'grade',
    '人像精修': 'portrait', '人像': 'portrait', '肖像': 'portrait', 'portrait': 'portrait', 'portrait_retouch': 'portrait',
    'portrait-retouch': 'portrait', 'retouch_portrait': 'portrait', 'beauty': 'portrait', '人像美颜': 'portrait',
    '输出': 'output', 'export': 'output', 'output': 'output', 'save': 'output', 'result': 'output'
};

const DEFAULT_SETTINGS = {
    fail_policy: 'continue',
    preset_code: '',
    recipe_code: '',
    mock: false,
    skip_color: false,
    no_ps: true,
    forbid_parts: [],
    safety: 'safe',
    max_patch_area_ratio: 0.35,
    default_feather_px: 16,
    default_strength: 1.0,
    color_order: 'retouch_then_color'
};

function clampNum(v, lo, hi, def) {
    const n = Number(v);
    if (!Number.isFinite(n)) return def;
    return Math.max(lo, Math.min(hi, n));
}
function clampInt(v, lo, hi, def) {
    const n = Number(v);
    if (!Number.isFinite(n)) return def;
    return Math.max(lo, Math.min(hi, Math.round(n)));
}
function boolOf(v, def) {
    if (v === undefined || v === null || v === '') return def;
    if (typeof v === 'string') {
        const s = v.trim().toLowerCase();
        if (['1', 'true', 'yes', 'on', 'y'].includes(s)) return true;
        if (['0', 'false', 'no', 'off', 'n'].includes(s)) return false;
    }
    return !!v;
}
function normPart(v, def) {
    let s = String(v || '').trim().toLowerCase();
    if (s === 'body') s = 'upper';
    return ALLOWED_PARTS.includes(s) ? s : def;
}
function canonicalType(rawType) {
    const s = String(rawType || '').trim();
    if (!s) return '';
    const lower = s.toLowerCase();
    if (NODE_DEFS[lower]) return lower;
    if (TYPE_ALIASES[s]) return TYPE_ALIASES[s];
    if (TYPE_ALIASES[lower]) return TYPE_ALIASES[lower];
    // 形如 aurora.detect / node/generate 的后缀匹配
    const tail = lower.split(/[\s/.:-]+/).pop();
    if (TYPE_ALIASES[tail]) return TYPE_ALIASES[tail];
    return '';
}

function isPlainObj(v) {
    return !!(v && typeof v === 'object' && !Array.isArray(v));
}

function portraitInt(v, min, max, def) {
    const n = Number(v);
    if (!Number.isFinite(n)) return def;
    return Math.max(min, Math.min(max, Math.round(n)));
}

function firstObj(list) {
    for (const x of list) if (isPlainObj(x)) return x;
    return null;
}

/**
 * 归一化 portrait 节点参数：兼容中控台多种可能结构
 *   1) { groups:{ng:{...},...}, raw:{temp:...} }
 *   2) { portrait:{flat 导出键...}, raw:{...} }（portrait_params.json 导出格式）
 *   3) { ng:{...}, skin:{...}, ..., raw:{...} } 顶层分组
 *   4) 扁平的 11 组参数键 + raw 键直接放在 params 下
 */
function normPortraitParams(raw) {
    const p = isPlainObj(raw) ? raw : {};
    const flat = {};
    const flatSources = [];
    for (const k of ['portrait', 'values', 'params', 'p']) if (isPlainObj(p[k])) flatSources.push(p[k]);
    flatSources.push(p);
    for (const src of flatSources) {
        for (const k of Object.keys(src)) {
            if (flat[k] === undefined || flat[k] === null || flat[k] === '') flat[k] = src[k];
        }
    }
    const rawObj = firstObj([p.raw, p.rawDev, p.raw_dev, p.develop, p.groups && p.groups.raw, p.portrait && p.portrait.raw]) || {};
    const groups = {};
    const used = new Set(['portrait', 'values', 'params', 'p', 'groups', 'raw', 'rawDev', 'raw_dev', 'develop', 'preset']);
    // 预先标记所有扁平参数键，避免它们落入 _extra
    for (const gid of PORTRAIT_GROUP_IDS) {
        for (const key of Object.keys(PORTRAIT_GROUPS[gid].keys)) {
            used.add(key);
            if (PORTRAIT_GROUPS[gid].keys[key][2]) {
                used.add(key + 'L'); used.add(key + 'R'); used.add(key + '_L'); used.add(key + '_R');
            }
        }
    }
    for (const key of Object.keys(PORTRAIT_RAW_KEYS)) used.add(key);
    for (const gid of PORTRAIT_GROUP_IDS) {
        const def = PORTRAIT_GROUPS[gid];
        const groupObj = firstObj([
            p[gid],
            isPlainObj(p.groups) ? p.groups[gid] : null,
            isPlainObj(p.portrait) ? p.portrait[gid] : null,
            isPlainObj(p.params) ? p.params[gid] : null
        ]);
        if (groupObj) used.add(gid);
        const pick = (k) => {
            if (groupObj && groupObj[k] !== undefined && groupObj[k] !== null && groupObj[k] !== '') return groupObj[k];
            return flat[k];
        };
        const out = {};
        for (const key of Object.keys(def.keys)) {
            const range = def.keys[key];
            const min = range[0], max = range[1], paired = !!range[2];
            if (paired) {
                const base = pick(key);
                const pickSide = (sfx) => {
                    for (const k of [key + sfx, key + '_' + sfx]) {
                        const v = pick(k);
                        if (v !== undefined && v !== null && v !== '') return v;
                    }
                    return undefined;
                };
                const lRaw = pickSide('L');
                const rRaw = pickSide('R');
                const l = portraitInt(lRaw !== undefined && lRaw !== null && lRaw !== '' ? lRaw : base, min, max, 0);
                const r = portraitInt(rRaw !== undefined && rRaw !== null && rRaw !== '' ? rRaw : base, min, max, 0);
                out[key] = base !== undefined && base !== null && base !== '' ? portraitInt(base, min, max, 0) : Math.round((l + r) / 2);
                out[key + 'L'] = l;
                out[key + 'R'] = r;
            } else {
                out[key] = portraitInt(pick(key), min, max, key === 'size' ? 50 : 0);
            }
        }
        groups[gid] = out;
    }
    const rawOut = {};
    for (const key of Object.keys(PORTRAIT_RAW_KEYS)) {
        const range = PORTRAIT_RAW_KEYS[key];
        const v = rawObj[key] !== undefined && rawObj[key] !== null && rawObj[key] !== '' ? rawObj[key] : flat[key];
        rawOut[key] = portraitInt(v, range[0], range[1], 0);
    }
    const extra = {};
    for (const k of Object.keys(p)) {
        if (used.has(k)) continue;
        if (isPlainObj(p[k]) && (k === 'portrait' || k === 'params' || k === 'values' || k === 'p' || k === 'groups')) continue;
        extra[k] = p[k];
    }
    const out = { groups, raw: rawOut };
    const preset = p.preset !== undefined ? p.preset : flat.preset;
    if (preset !== undefined && preset !== null && preset !== '') out.preset = String(preset).slice(0, 40);
    if (Object.keys(extra).length) out._extra = extra;
    return out;
}

/** 返回 portrait 节点中非零（被启用）的参数组中文名列表，用于 UI 摘要 */
function portraitActiveGroups(params) {
    const p = isPlainObj(params) ? params : {};
    const g = isPlainObj(p.groups) ? p.groups : {};
    const names = [];
    for (const gid of PORTRAIT_GROUP_IDS) {
        const def = PORTRAIT_GROUPS[gid];
        const obj = isPlainObj(g[gid]) ? g[gid] : {};
        let active = false;
        if (gid === 'ng') {
            active = !!(obj.amt || obj.body || obj.depth || obj.depthB);
        } else {
            for (const key of Object.keys(def.keys)) {
                const paired = !!def.keys[key][2];
                if (paired ? (obj[key] || obj[key + 'L'] || obj[key + 'R']) : obj[key]) { active = true; break; }
            }
        }
        if (active) names.push(def.label);
    }
    const raw = isPlainObj(p.raw) ? p.raw : {};
    if (Object.keys(raw).some((k) => Number(raw[k]))) names.push('RAW');
    return names;
}

function normParams(type, raw, warnings, nid) {
    const p = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};
    const out = {};
    const extra = {};
    const allowed = NODE_DEFS[type] ? NODE_DEFS[type].defaults : {};
    for (const k of Object.keys(p)) {
        if (!(k in allowed)) extra[k] = p[k];
    }
    if (type === 'input') {
        out.source = String(p.source || 'upload').slice(0, 100);
        out.note = String(p.note || '').slice(0, 200);
        // 兼容本地文件输入（可选）
        const fp = p.file || p.filePath || p.path;
        if (fp) out.file = String(fp);
    } else if (type === 'detect') {
        let parts = p.parts;
        if (typeof parts === 'string') parts = parts.split(/[,\s]+/).filter(Boolean);
        if (!Array.isArray(parts)) parts = [];
        const clean = [];
        for (const x of parts) {
            const s = normPart(x, '');
            if (s && !clean.includes(s)) clean.push(s);
        }
        out.parts = clean;
        out.use_mock = (p.use_mock === undefined || p.use_mock === null || p.use_mock === '') ? null : boolOf(p.use_mock, false);
        out.det_model = String(p.det_model || '').slice(0, 120);
        out.retries = clampInt(p.retries, 1, 5, 1);
    } else if (type === 'crop') {
        const part = normPart(p.part, 'bg');
        out.part = part;
        out.pad = clampNum(p.pad, 0, 200, REGION_PARTS.has(part) ? 30 : 0);
        out.ratio = String(p.ratio || '跟原图').slice(0, 20);
        const tier = String(p.tier || '2K');
        out.tier = ['1K', '2K', '4K'].includes(tier) ? tier : '2K';
        if (Array.isArray(p.bbox) && p.bbox.length === 4 && p.bbox.every((v) => Number.isFinite(Number(v)))) {
            out.bbox = p.bbox.map(Number);
        } else if (p.bbox && typeof p.bbox === 'object' && !Array.isArray(p.bbox)) {
            // 兼容对象形式 {x,y,w,h} 或 {x,y,width,height}
            const x = Number(p.bbox.x), y = Number(p.bbox.y);
            const w = Number(p.bbox.w != null ? p.bbox.w : p.bbox.width);
            const h = Number(p.bbox.h != null ? p.bbox.h : p.bbox.height);
            if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(w) && Number.isFinite(h)) {
                out.bbox = [y, x, y + h, x + w];
            }
        } else {
            out.bbox = null;
        }
    } else if (type === 'generate') {
        const part = normPart(p.part, 'bg');
        out.part = part;
        out.label = String(p.label || '').slice(0, 60);
        out.prompt = String(p.prompt || '').slice(0, 4000);
        out.provider = String(p.provider || '').slice(0, 60);
        out.model = String(p.model || '').slice(0, 120);
        out.ratio = String(p.ratio || '跟原图').slice(0, 20);
        out.pad = clampNum(p.pad, 0, 200, REGION_PARTS.has(part) ? 30 : 0);
        const tier = String(p.tier || '2K');
        out.tier = ['1K', '2K', '4K'].includes(tier) ? tier : '2K';
        out.n = clampInt(p.n, 1, 3, 1);
        out.ctl = (p.ctl && typeof p.ctl === 'object' && !Array.isArray(p.ctl)) ? p.ctl : {};
        out.allow_empty_prompt = boolOf(p.allow_empty_prompt, false);
    } else if (type === 'mask') {
        const mode = String(p.mode || 'light').trim().toLowerCase();
        out.mode = ['light', 'full', 'off'].includes(mode) ? mode : 'light';
        out.protect_person = boolOf(p.protect_person, true);
        out.dilate_px = clampNum(p.dilate_px, 0, 100, 12);
    } else if (type === 'composite') {
        const part = String(p.part || '').trim().toLowerCase();
        out.part = part ? normPart(part, '') : '';
        out.label = String(p.label || '').slice(0, 60);
        out.feather_px = clampInt(p.feather_px, 0, 200, 16);
        out.strength = clampNum(p.strength, 0, 1, 1);
        out.color_match = boolOf(p.color_match, true);
        out.max_patch_area_ratio = clampNum(p.max_patch_area_ratio, 0.01, 1, 0.35);
        out.stamp = boolOf(p.stamp, true);
    } else if (type === 'grade') {
        out.preset_code = String(p.preset_code || '').slice(0, 64);
        const order = String(p.order || 'retouch_then_color');
        out.order = ['retouch_then_color', 'color_then_retouch'].includes(order) ? order : 'retouch_then_color';
        // 插件扩展：显式调色参数（网页端当前未使用，但适配层前向兼容）
        const ctl = p.controls || p.adjust || p.color_params || extra.controls || null;
        const src = (ctl && typeof ctl === 'object') ? ctl : p;
        const keys = ['exposure', 'contrast', 'highlights', 'shadows', 'temperature', 'tint',
            'vibrance', 'saturation', 'clarity', 'brightness', 'hue', 'gamma', 'curves', 'levels', 'colorBalance'];
        const c = {};
        for (const k of keys) {
            if (src[k] !== undefined && src[k] !== null && src[k] !== '') c[k] = src[k];
        }
        if (Object.keys(c).length) out.controls = c;
    } else if (type === 'portrait') {
        const pp = normPortraitParams(p);
        out.groups = pp.groups;
        out.raw = pp.raw;
        if (pp.preset) out.preset = pp.preset;
        if (pp._extra) out._extra = pp._extra;
    } else if (type === 'output') {
        const name = String(p.graded_name || 'graded.jpg').trim() || 'graded.jpg';
        out.graded_name = name.replace(/^.*[\\/]/, '');
        out.write_layer_pack = boolOf(p.write_layer_pack, true);
    } else {
        // 占位节点：保留原始 params 透传
        Object.assign(out, p);
    }
    if (Object.keys(extra).length && type !== 'grade' && type !== 'portrait') out._extra = extra;
    if (!NODE_DEFS[type] && nid) warnings.push('节点 ' + nid + ' 类型未知（' + (raw && raw.__rawType || '') + '），已作为占位节点');
    return out;
}

function pickField(obj, names) {
    for (const n of names) {
        if (obj && obj[n] !== undefined && obj[n] !== null && obj[n] !== '') return obj[n];
    }
    return undefined;
}

function unwrapRaw(raw) {
    if (!raw || typeof raw !== 'object') return raw;
    if (Array.isArray(raw.nodes)) return raw;
    for (const k of ['graph', 'workflow', 'data', 'nodeGraph', 'node_graph', 'canvas']) {
        const inner = raw[k];
        if (inner && typeof inner === 'object' && !Array.isArray(inner)) {
            if (Array.isArray(inner.nodes) || (inner.nodes && typeof inner.nodes === 'object')) {
                return Object.assign({}, raw, inner, { settings: inner.settings || raw.settings });
            }
        }
    }
    return raw;
}

function normalizeNodes(rawNodes, warnings) {
    const list = [];
    let entries = [];
    if (Array.isArray(rawNodes)) {
        rawNodes.forEach((n, i) => entries.push([i, n]));
    } else if (rawNodes && typeof rawNodes === 'object') {
        entries = Object.keys(rawNodes).map((k) => [k, rawNodes[k]]);
    }
    const seen = new Set();
    let seq = 0;
    for (const [key, item] of entries) {
        if (!item || typeof item !== 'object') { warnings.push('跳过非法节点 #' + String(key)); continue; }
        seq += 1;
        const rawId = String(pickField(item, ['id', 'nodeId', 'node_id', 'key', 'name']) || (typeof key === 'string' && typeof rawNodes === 'object' && !Array.isArray(rawNodes) ? key : 'node_' + seq)).trim();
        let nid = rawId.replace(/[^\w\-.]+/g, '_').slice(0, 60) || ('node_' + seq);
        while (seen.has(nid)) nid = nid + '_' + seq;
        seen.add(nid);
        const rawType = pickField(item, ['type', 'kind', 'nodeType', 'node_type', 'op', 'operation', 'category', 'def', 'name']);
        const type = canonicalType(rawType) || 'unknown';
        let rawParams = pickField(item, ['params', 'data', 'config', 'options', 'props', 'settings', 'parameters', 'args']);
        if (!rawParams || typeof rawParams !== 'object' || Array.isArray(rawParams)) {
            const structural = new Set(['id', 'nodeId', 'node_id', 'key', 'type', 'kind', 'nodeType', 'node_type', 'op', 'operation', 'category', 'def', 'name', 'label', 'title', 'x', 'y', 'position', 'ui', 'params', 'data', 'config', 'options', 'props', 'settings', 'parameters', 'args']);
            rawParams = {};
            for (const k of Object.keys(item)) if (!structural.has(k)) rawParams[k] = item[k];
        }
        if (type === 'unknown') rawParams.__rawType = String(rawType || '');
        const params = normParams(type, rawParams, warnings, nid);
        const def = NODE_DEFS[type];
        const label = String(pickField(item, ['label', 'title', 'name']) || (def ? def.label : ('占位:' + String(rawType || '未知')))).trim().slice(0, 60);
        list.push({
            id: nid,
            type,
            rawType: String(rawType || ''),
            label: label || nid,
            x: clampInt(pickField(item, ['x']) != null ? item.x : (item.position && item.position.x), -20000, 20000, 0),
            y: clampInt(pickField(item, ['y']) != null ? item.y : (item.position && item.position.y), -20000, 20000, 0),
            params,
            supported: !!def
        });
        if (list.length >= MAX_NODES) { warnings.push('节点数量超过 ' + MAX_NODES + '，已截断'); break; }
    }
    return list;
}

function portOf(node, portId, dir) {
    if (!node || !NODE_DEFS[node.type]) return null;
    const ports = NODE_DEFS[node.type][dir === 'out' ? 'outputs' : 'inputs'];
    for (const p of ports) if (p.id === portId) return p;
    return null;
}

function inferPort(node, dir, wantedType) {
    if (!node || !NODE_DEFS[node.type]) return null;
    const ports = NODE_DEFS[node.type][dir === 'out' ? 'outputs' : 'inputs'];
    if (!ports.length) return null;
    if (wantedType) {
        const byType = ports.find((p) => p.type === wantedType || (IMAGE_LIKE.has(p.type) && IMAGE_LIKE.has(wantedType)));
        if (byType) return byType;
    }
    const req = ports.find((p) => p.required);
    return req || ports[0];
}

function normEdge(raw, idx, byId, warnings) {
    if (!raw || typeof raw !== 'object') { warnings.push('跳过非法连线 #' + (idx + 1)); return null; }
    const unwrapRef = (v) => {
        if (v && typeof v === 'object') return { id: pickField(v, ['id', 'node', 'nodeId', 'node_id']) || '', port: pickField(v, ['port', 'handle', 'portId', 'port_id', 'output', 'input']) || '' };
        return { id: v, port: '' };
    };
    const fRef = unwrapRef(pickField(raw, ['from', 'source', 'src', 'fromNode', 'from_node', 'sourceNode', 'source_node', 'sourceId', 'source_id']));
    const tRef = unwrapRef(pickField(raw, ['to', 'target', 'dst', 'toNode', 'to_node', 'targetNode', 'target_node', 'targetId', 'target_id']));
    const from = String(fRef.id || '').trim();
    const to = String(tRef.id || '').trim();
    if (!byId[from] || !byId[to]) {
        warnings.push('连线 #' + (idx + 1) + ' 引用不存在的节点（' + from + ' -> ' + to + '），已忽略');
        return null;
    }
    const srcNode = byId[from], dstNode = byId[to];
    if (from === to) { warnings.push('节点 ' + from + ' 自连已忽略'); return null; }
    let fromPort = String(fRef.port || pickField(raw, ['fromPort', 'sourcePort', 'from_port', 'source_port', 'fromHandle', 'sourceHandle', 'source_handle']) || '').trim();
    let toPort = String(tRef.port || pickField(raw, ['toPort', 'targetPort', 'to_port', 'target_port', 'toHandle', 'targetHandle', 'target_handle']) || '').trim();

    if (!srcNode.supported || !dstNode.supported) {
        // 占位节点：保留连线，端口使用原值或默认
        return {
            id: String(raw.id || ('e_' + (idx + 1))).slice(0, 60),
            from, to,
            fromPort: fromPort || 'out',
            toPort: toPort || 'in'
        };
    }
    let outDef = portOf(srcNode, fromPort, 'out');
    let inDef = portOf(dstNode, toPort, 'in');
    if (fromPort && !outDef) warnings.push('连线 fromPort ' + fromPort + ' 不存在，已自动匹配');
    if (toPort && !inDef) warnings.push('连线 toPort ' + toPort + ' 不存在，已自动匹配');
    if (!outDef && !fromPort) {
        // 依据目标端口类型反推
        if (!inDef && toPort) inDef = portOf(dstNode, toPort, 'in');
        outDef = inferPort(srcNode, 'out', inDef ? inDef.type : '');
        if (!outDef) outDef = (NODE_DEFS[srcNode.type].outputs || [])[0];
    } else if (!outDef) {
        outDef = inferPort(srcNode, 'out', '');
    }
    if (!inDef && !toPort) {
        inDef = inferPort(dstNode, 'in', outDef ? outDef.type : '');
    } else if (!inDef) {
        inDef = inferPort(dstNode, 'in', '');
    }
    if (!outDef || !inDef) {
        warnings.push('连线 #' + (idx + 1) + ' 无法匹配端口（' + from + ' -> ' + to + '），已忽略');
        return null;
    }
    if (outDef.type !== inDef.type && !(IMAGE_LIKE.has(outDef.type) && IMAGE_LIKE.has(inDef.type))) {
        warnings.push('连线 ' + from + '.' + outDef.id + ' -> ' + to + '.' + inDef.id + ' 类型不匹配（' + outDef.type + ' -> ' + inDef.type + '），已忽略');
        return null;
    }
    return {
        id: String(raw.id || ('e_' + (idx + 1))).slice(0, 60),
        from, to,
        fromPort: outDef.id,
        toPort: inDef.id
    };
}

function normalizeEdges(rawEdges, nodes, warnings) {
    const byId = {};
    for (const n of nodes) byId[n.id] = n;
    let entries = [];
    if (Array.isArray(rawEdges)) entries = rawEdges;
    else if (rawEdges && typeof rawEdges === 'object') entries = Object.values(rawEdges);
    else entries = [];
    const out = [];
    const seen = new Set();
    entries.forEach((e, i) => {
        const edge = normEdge(e, i, byId, warnings);
        if (!edge) return;
        const key = edge.from + '.' + edge.fromPort + '>' + edge.to + '.' + edge.toPort;
        if (seen.has(key)) return;
        seen.add(key);
        // 唯一 id
        let eid = edge.id || ('e_' + (i + 1));
        if (out.some((x) => x.id === eid)) eid = eid + '_' + (i + 1);
        edge.id = eid;
        out.push(edge);
    });
    return out;
}

function topoOrder(nodes, edges) {
    const ids = nodes.map((n) => n.id);
    const indeg = {};
    const adj = {};
    for (const id of ids) { indeg[id] = 0; adj[id] = []; }
    for (const e of edges) {
        if (indeg[e.from] == null || indeg[e.to] == null) continue;
        if (e.from === e.to) continue;
        adj[e.from].push(e.to);
        indeg[e.to] += 1;
    }
    const queue = ids.filter((id) => indeg[id] === 0);
    const order = [];
    while (queue.length) {
        const cur = queue.shift();
        order.push(cur);
        for (const nxt of adj[cur]) {
            indeg[nxt] -= 1;
            if (indeg[nxt] === 0) queue.push(nxt);
        }
    }
    if (order.length === ids.length) return { order, cycle: null };
    // DFS 找环
    const state = {}, stack = [], cycle = [];
    let found = null;
    const dfs = (u) => {
        if (found) return true;
        state[u] = 1; stack.push(u);
        for (const v of adj[u]) {
            if (state[v] === 1) {
                const start = stack.indexOf(v);
                cycle.push(...stack.slice(start), v);
                found = cycle;
                return true;
            }
            if (!state[v] && dfs(v)) return true;
        }
        stack.pop(); state[u] = 2;
        return false;
    };
    for (const id of ids) if (!state[id] && dfs(id)) break;
    return { order, cycle: found || ids.filter((i) => !order.includes(i)) };
}

function normalizeSettings(raw) {
    const s = Object.assign({}, DEFAULT_SETTINGS);
    if (raw && typeof raw === 'object') {
        for (const k of Object.keys(DEFAULT_SETTINGS)) {
            if (raw[k] !== undefined) s[k] = raw[k];
        }
    }
    s.fail_policy = String(s.fail_policy || 'continue').toLowerCase() === 'stop' ? 'stop' : 'continue';
    s.preset_code = String(s.preset_code || '').slice(0, 64);
    s.recipe_code = String(s.recipe_code || '').slice(0, 64);
    s.mock = boolOf(s.mock, false);
    s.skip_color = boolOf(s.skip_color, false);
    s.no_ps = boolOf(s.no_ps, true);
    const fp = [];
    if (Array.isArray(s.forbid_parts)) {
        for (const x of s.forbid_parts) {
            const p = normPart(x, '');
            if (p && !fp.includes(p)) fp.push(p);
        }
    }
    s.forbid_parts = fp;
    s.safety = String(s.safety || 'safe').toLowerCase() === 'pro' ? 'pro' : 'safe';
    s.max_patch_area_ratio = clampNum(s.max_patch_area_ratio, 0.01, 1, 0.35);
    s.default_feather_px = clampInt(s.default_feather_px, 0, 200, 16);
    s.default_strength = clampNum(s.default_strength, 0, 1, 1);
    s.color_order = String(s.color_order || '') === 'color_then_retouch' ? 'color_then_retouch' : 'retouch_then_color';
    return s;
}

function normalizeGraph(rawInput, opts) {
    const opts2 = opts || {};
    const warnings = [];
    const raw = unwrapRaw(rawInput);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return { ok: false, error: '节点图 JSON 顶层必须是对象', warnings, nodes: [], edges: [], order: [], settings: normalizeSettings() };
    }
    let rawNodes = raw.nodes;
    if (!rawNodes) rawNodes = raw.vertices || raw.steps;
    if (!rawNodes) {
        return { ok: false, error: '节点图缺少 nodes（节点数组）', warnings, nodes: [], edges: [], order: [], settings: normalizeSettings(raw.settings) };
    }
    const nodes = normalizeNodes(rawNodes, warnings);
    if (!nodes.length) {
        return { ok: false, error: '节点图至少需要一个节点', warnings, nodes: [], edges: [], order: [], settings: normalizeSettings(raw.settings) };
    }
    let rawEdges = raw.edges;
    if (rawEdges === undefined) rawEdges = raw.links || raw.connections || [];
    const edges = normalizeEdges(rawEdges, nodes, warnings);
    const topo = topoOrder(nodes, edges);
    const settings = normalizeSettings(raw.settings);
    const graph = {
        version: clampInt(raw.version, 1, 999, GRAPH_VERSION),
        id: String(raw.id || '').slice(0, 64),
        name: String(raw.name || '未命名节点图').slice(0, 80) || '未命名节点图',
        description: String(raw.description || '').slice(0, 300),
        nodes,
        edges,
        settings,
        meta: (raw.meta && typeof raw.meta === 'object') ? raw.meta : {},
        updated_at: raw.updated_at ? String(raw.updated_at).slice(0, 40) : ''
    };
    if (topo.cycle && topo.cycle.length) {
        return {
            ok: false,
            error: '节点图禁止成环：' + topo.cycle.join(' → '),
            cycle: topo.cycle,
            graph, nodes, edges, order: topo.order, settings, warnings
        };
    }
    graph.order = topo.order;
    return { ok: true, error: '', graph, nodes, edges, order: topo.order, settings, warnings };
}

function analyzeGraph(raw, opts) {
    const requireFull = !opts || opts.requireFull !== false;
    const parsed = normalizeGraph(raw);
    if (!parsed.ok) {
        return Object.assign({}, parsed, { runnable: false, issues: [parsed.error], nodeStatus: {} });
    }
    const { graph, nodes, edges, order } = parsed;
    const issues = [];
    const nodeStatus = {};
    for (const n of nodes) {
        if (n.supported) nodeStatus[n.id] = { status: 'supported', label: (NODE_DEFS[n.type] || {}).label || n.type };
        else nodeStatus[n.id] = { status: 'placeholder', label: '占位（未支持类型：' + (n.rawType || 'unknown') + '）' };
    }
    const inMap = {};
    for (const e of edges) {
        const k = e.to + '.' + e.toPort;
        inMap[k] = (inMap[k] || 0) + 1;
    }
    for (const n of nodes) {
        if (!n.supported) continue;
        const ports = NODE_DEFS[n.type].inputs || [];
        for (const p of ports) {
            if (p.required && !inMap[n.id + '.' + p.id]) {
                issues.push('节点 ' + n.id + '（' + n.label + '）缺少必需输入：' + p.label);
            }
        }
    }
    if (requireFull) {
        if (!nodes.some((n) => n.type === 'input')) issues.push('缺少「输入」节点');
        if (!nodes.some((n) => n.type === 'output')) issues.push('缺少「输出」节点');
    }
    // 占位节点参与下游时给出提示
    for (const n of nodes) {
        if (n.supported) continue;
        const outgoing = edges.filter((e) => e.from === n.id);
        if (outgoing.length) issues.push('占位节点 ' + n.id + '（' + (n.rawType || '未知') + '）下游连线将跳过');
    }
    return {
        ok: parsed.ok,
        error: parsed.error,
        graph,
        nodes,
        edges,
        order,
        settings: parsed.settings,
        warnings: parsed.warnings,
        issues,
        runnable: requireFull ? issues.filter((x) => !/占位节点/.test(x)).length === 0 : issues.length === 0,
        nodeStatus,
        nodeDefs: NODE_DEFS
    };
}

module.exports = {
    GRAPH_VERSION,
    NODE_DEFS,
    DEFAULT_SETTINGS,
    ALLOWED_PARTS,
    REGION_PARTS,
    PORTRAIT_GROUPS,
    PORTRAIT_GROUP_IDS,
    PORTRAIT_RAW_KEYS,
    normalizeGraph,
    analyzeGraph,
    topoOrder,
    canonicalType,
    boolOf,
    normPortraitParams,
    portraitActiveGroups
};
