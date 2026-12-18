/* ============================================================
 * scripts/sync-ui.js — 同步 Aurora Studio 前端资源到桌面端并生成应用图标
 * ============================================================ */
'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const desktopRoot = path.resolve(__dirname, '..');
const pluginRoot = path.resolve(desktopRoot, '..', 'zhuang-ai 4.1.2');
const rendererRoot = path.join(desktopRoot, 'renderer');
const buildDir = path.join(desktopRoot, 'build');

// 桌面端由 desktop-bridge.js 通过 WS 代理 PS 与内置圆环，以下 UXP 专用脚本无需打包到 renderer
const SKIP_JS_FILES = new Set(['ring-bridge.js']);
const SKIP_LIB_FILES = new Set([
    'ps-host.js',
    'color-match.service.js',
    'place-image.js',
    'neutral-gray.js'
]);

function copyDirClean(src, dst, skipSet) {
    fs.rmSync(dst, { recursive: true, force: true });
    fs.mkdirSync(dst, { recursive: true });
    for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
        if (skipSet && skipSet.has(ent.name)) continue;
        const s = path.join(src, ent.name);
        const d = path.join(dst, ent.name);
        if (ent.isDirectory()) copyDirClean(s, d, null);
        else fs.copyFileSync(s, d);
    }
}

function replaceRequired(text, target, replacement, label) {
    if (!text.includes(target)) {
        throw new Error('sync-ui.js 模板替换失败，未找到锚点：' + label + ' (' + target + ')');
    }
    return text.replace(target, replacement);
}

// 1. 桌面端 renderer 现已独立维护（含快速页、新手引导、桌面专属面板与桥接逻辑），
//    不再从 UXP 插件目录覆盖同步，避免把桌面端 UI 回退成 UXP 版本；这里仅保留图标生成。
if (false) {
fs.mkdirSync(rendererRoot, { recursive: true });
copyDirClean(path.join(pluginRoot, 'assets'), path.join(rendererRoot, 'assets'));
copyDirClean(path.join(pluginRoot, 'js'), path.join(rendererRoot, 'js'), SKIP_JS_FILES);
copyDirClean(path.join(pluginRoot, 'lib'), path.join(rendererRoot, 'lib'), SKIP_LIB_FILES);
fs.copyFileSync(path.join(pluginRoot, 'wechat-v5.css'), path.join(rendererRoot, 'wechat-v5.css'));

// 2. 生成桌面端 index.html（注入无边框置顶标题栏 + desktop.css + desktop-bridge.js，并剥离 UXP 专用脚本）
let html = fs.readFileSync(path.join(pluginRoot, 'index.html'), 'utf8');

html = replaceRequired(
    html,
    '<link rel="stylesheet" href="wechat-v5.css">',
    '<link rel="stylesheet" href="wechat-v5.css">\n    <link rel="stylesheet" href="desktop.css">',
    'wechat-v5.css'
);

const titleBarHtml = [
    '    <div class="desk-titlebar" id="deskTitlebar">',
    '        <div class="desk-title-left">',
    '            <span class="desk-app-name">Aurora Studio</span>',
    '            <div class="desk-bridge-badge" id="deskBridgeBadge" title="本地 Photoshop 桥接连接状态 (127.0.0.1:19876)">',
    '                <span class="wx-dot" id="deskBridgeDot"></span>',
    '                <span id="deskBridgeText">等待 PS 桥接</span>',
    '            </div>',
    '        </div>',
    '        <div class="desk-title-right">',
    '            <div class="desk-flow-btn" id="deskFlowBtn" role="button" tabindex="0" title="侧向展开 / 收起 Flow 工作区">',
    '                <span class="wx-ico-sm" data-icon="flowDrawer"></span>',
    '                <span id="deskFlowText">展开 Flow</span>',
    '            </div>',
    '            <div class="desk-pin-btn is-pinned" id="deskPinBtn" role="button" tabindex="0" title="点击切换始终置顶于所有应用上方">',
    '                <span class="wx-ico-sm" data-icon="pin"></span>',
    '                <span id="deskPinText">已置顶</span>',
    '            </div>',
    '            <div class="desk-win-btn" id="deskMinBtn" role="button" tabindex="0" title="最小化">',
    '                <span class="wx-ico-sm" data-icon="minus"></span>',
    '            </div>',
    '            <div class="desk-win-btn is-close" id="deskCloseBtn" role="button" tabindex="0" title="关闭">',
    '                <span class="wx-ico-sm" data-icon="close"></span>',
    '            </div>',
    '        </div>',
    '    </div>',
    '    <div class="wx-app">'
].join('\n');

html = replaceRequired(html, '    <div class="wx-app">', titleBarHtml, 'wx-app root');

// 剥离桌面端无需加载的 UXP 专用脚本标签
const uxpScriptTags = [
    'lib/ps-host.js',
    'lib/color-match.service.js',
    'lib/place-image.js',
    'lib/neutral-gray.js',
    'js/ring-bridge.js'
];
for (const src of uxpScriptTags) {
    const re = new RegExp(`^[ \\t]*<script\\s+src="${src.replace('.', '\\.')}"><\\/script>\\r?\\n?`, 'gm');
    html = html.replace(re, '');
}

html = replaceRequired(
    html,
    '    <script src="js/app.js"></script>',
    '    <script src="desktop-bridge.js"></script>\n    <script src="js/app.js"></script>',
    'js/app.js'
);

// 注入桌面端新增入口（图层包 / 自动修图 / 人像精修），保持与现有侧栏同一套控件样式
if (!html.includes('id="btnRailLayerPack"')) {
    const flowBlockRe = /(<div class="wx-nav-item wx-nav-flow" id="btnRailFlowToggle"[\s\S]*?<\/div>)(\s*<\/div>)/;
    const extraEntries = `$1
                    <div class="wx-nav-item" id="btnRailLayerPack" role="button" tabindex="0" title="图层包 → PS 分层文档 → 导出 PSD">
                        <span class="wx-nav-ico" data-icon="layers"></span>
                        <span class="wx-nav-txt">图层包</span>
                    </div>
                    <div class="wx-nav-item" id="btnRailAutofix" role="button" tabindex="0" title="自动修图（部位定框 / 比例吸附 / 候选 / 盖印链）">
                        <span class="wx-nav-ico" data-icon="sparkle"></span>
                        <span class="wx-nav-txt">自动修图</span>
                    </div>
                    <div class="wx-nav-item" id="btnRailNodeGraph" role="button" tabindex="0" title="节点图执行（导入中控台节点图 JSON → 对当前 PS 图执行 → 分层留在 PS）">
                        <span class="wx-nav-ico" data-icon="workflow"></span>
                        <span class="wx-nav-txt">节点图</span>
                    </div>
                    <div class="wx-nav-item" id="btnRailPortrait" role="button" tabindex="0" title="人像精修（本地模型：磨皮 / 祛瑕疵 / 中性灰）">
                        <span class="wx-nav-ico" data-icon="person"></span>
                        <span class="wx-nav-txt">人像精修</span>
                    </div>$2`;
    if (flowBlockRe.test(html)) {
        html = html.replace(flowBlockRe, extraEntries);
    } else {
        console.warn('[sync-ui] 未找到 Flow 侧栏入口，跳过新增入口注入');
    }
}

fs.writeFileSync(path.join(rendererRoot, 'index.html'), html, 'utf8');
}
console.log('[sync-ui] 保留桌面端独立 renderer（快速页/新手引导/桌面面板），跳过 UXP 覆盖同步');

// 3. 使用纯 Node.js 生成 512x512 微信绿圆角 A 图标 PNG (Windows/macOS 通用)
function crc32(buf) {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
        c ^= buf[i];
        for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
    return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
    const typeBuf = Buffer.from(type, 'ascii');
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(data.length, 0);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function distToSegment(px, py, x1, y1, x2, y2) {
    const dx = x2 - x1, dy = y2 - y1;
    const len2 = dx * dx + dy * dy;
    let t = len2 ? ((px - x1) * dx + (py - y1) * dy) / len2 : 0;
    t = Math.max(0, Math.min(1, t));
    const nx = x1 + t * dx, ny = y1 + t * dy;
    return Math.hypot(px - nx, py - ny);
}

function generateAppIconPng(outPath) {
    const size = 512;
    const raw = Buffer.alloc((size * 4 + 1) * size);
    const pad = 28;
    const radius = 104;
    const half = size / 2;
    const stroke = 28;

    for (let y = 0; y < size; y++) {
        const rowOff = y * (size * 4 + 1);
        raw[rowOff] = 0;
        for (let x = 0; x < size; x++) {
            // Rounded square SDF
            const qx = Math.abs(x + 0.5 - half) - (half - pad - radius);
            const qy = Math.abs(y + 0.5 - half) - (half - pad - radius);
            const sdf = Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - radius;
            const alphaBg = Math.max(0, Math.min(1, 0.5 - sdf));
            if (alphaBg <= 0) continue;

            // A letter SDF (Aurora Studio)
            const d1 = distToSegment(x, y, 256, 134, 150, 368);
            const d2 = distToSegment(x, y, 256, 134, 362, 368);
            const d3 = distToSegment(x, y, 190, 294, 322, 294);
            const dA = Math.min(d1, d2, d3) - stroke;
            const alphaA = Math.max(0, Math.min(1, 0.5 - dA));

            // Green gradient (#07c160 -> #05a852) blended with white A
            const gy = y / size;
            const br = Math.round(7 + (5 - 7) * gy);
            const bg = Math.round(193 + (168 - 193) * gy);
            const bb = Math.round(96 + (82 - 96) * gy);

            const r = Math.round(br * (1 - alphaA) + 255 * alphaA);
            const g = Math.round(bg * (1 - alphaA) + 255 * alphaA);
            const b = Math.round(bb * (1 - alphaA) + 255 * alphaA);
            const a = Math.round(alphaBg * 255);

            const p = rowOff + 1 + x * 4;
            raw[p] = r;
            raw[p + 1] = g;
            raw[p + 2] = b;
            raw[p + 3] = a;
        }
    }

    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(size, 0);
    ihdr.writeUInt32BE(size, 4);
    ihdr[8] = 8; // bit depth
    ihdr[9] = 6; // RGBA
    const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    const idat = zlib.deflateSync(raw, { level: 6 });
    const png = Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))]);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, png);
}

generateAppIconPng(path.join(buildDir, 'icon.png'));
console.log('SYNC_UI_AND_ICON_OK');
