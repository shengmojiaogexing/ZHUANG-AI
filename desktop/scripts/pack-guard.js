/* ============================================================
 * pack-guard.js — 发布包保护流水线（预加密 + JS 混淆 + 封装）
 *
 * 做法：
 *   1. 把源码白名单复制到 .pack/app 舞台目录，绝不修改仓库源文件；
 *   2. 把 Lumina 快速预设编译产物加密成 AES-256-GCM 二进制，删掉明文 JS；
 *   3. 对舞台里全部自有 JS 做混淆（字符串数组 base64 + 十六进制标识符 + 自防御）；
 *   4. 链接 node_modules 后用 electron-builder 出 exe，产物回拷到 dist/。
 *
 * 用法：npm run build:win:guard
 * ============================================================ */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const JavaScriptObfuscator = require('javascript-obfuscator');

const ROOT = path.resolve(__dirname, '..');
const PACK_DIR = path.join(ROOT, '.pack');
const APP_DIR = path.join(PACK_DIR, 'app');
const DIST_OUT = path.join(ROOT, 'dist');
const BRIDGE_SRC = path.resolve(ROOT, '..', 'ZHUANG-AI-Bridge');

/* 与 preload.js 中 ENC_KEY 保持一致 */
const ENC_KEY_HEX = '9f2c7a41d8b3e6504c1fa7d29e83b5470a6d5c1e8f4b2739d0c6a5e1b8f34d27';

const COPY_ENTRIES = ['main.js', 'preload.js', 'preload-panel.js', 'bridge-server.js', 'clash-proxy.js', 'layer-pack.js', 'ps-script.js', 'popup-dock.js', 'image-options.js', 'package.json', 'build', 'flow', 'ring', 'renderer', 'scripts', 'autofix', 'portrait', 'nodegraph'];

function log(step, msg) {
    console.log('[' + step + '] ' + msg);
}

function rmrf(target) {
    fs.rmSync(target, { recursive: true, force: true });
}

function copyEntry(src, dst) {
    fs.cpSync(src, dst, { recursive: true, dereference: true });
}

function collectJs(dir, out) {
    out = out || [];
    if (!fs.existsSync(dir)) return out;
    for (const name of fs.readdirSync(dir)) {
        const full = path.join(dir, name);
        const st = fs.lstatSync(full);
        if (st.isDirectory()) {
            if (name === 'node_modules' || name === 'dist') continue;
            collectJs(full, out);
        } else if (/\.js$/i.test(name)) {
            out.push(full);
        }
    }
    return out;
}

/* ---------------- 1. 舞台准备 ---------------- */
rmrf(PACK_DIR);
fs.mkdirSync(APP_DIR, { recursive: true });
for (const entry of COPY_ENTRIES) {
    const src = path.join(ROOT, entry);
    if (!fs.existsSync(src)) continue;
    copyEntry(src, path.join(APP_DIR, entry));
}
if (fs.existsSync(BRIDGE_SRC)) {
    copyEntry(BRIDGE_SRC, path.join(PACK_DIR, 'ZHUANG-AI-Bridge'));
}
log('1/5', '舞台目录已就绪 → .pack/app');

/* 教程版：开启新手引导开关，并把产物名加上 -Tutorial 后缀（源码保持普通版） */
if (process.env.AURORA_TOUR === '1') {
    const idxPath = path.join(APP_DIR, 'renderer', 'index.html');
    if (fs.existsSync(idxPath)) {
        /* 构建戳：引导的「已完成」标记按构建区分，装了新包第一次打开会再自动走一遍 */
        const buildId = new Date().toISOString().replace(/[^0-9]/g, '').slice(0, 14);
        const html = fs.readFileSync(idxPath, 'utf8')
            .replace(/window\.AURORA_TUTORIAL\s*=\s*(true|false)/,
                "window.AURORA_TUTORIAL = true; window.AURORA_BUILD = '" + buildId + "'");
        fs.writeFileSync(idxPath, html, 'utf8');
    }
    const pkgPath = path.join(APP_DIR, 'package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    const rename = function (name) {
        return typeof name === 'string'
            ? name.replace('Aurora-Studio-${version}', 'Aurora-Studio-${version}-Tutorial')
            : name;
    };
    if (pkg.build) {
        ['win', 'nsis', 'portable', 'mac', 'dmg'].forEach(function (key) {
            const sec = pkg.build[key];
            if (!sec) return;
            if (sec.artifactName) sec.artifactName = rename(sec.artifactName);
            if (key === 'dmg' && typeof sec.title === 'string') {
                sec.title = sec.title.replace('Aurora Studio', 'Aurora Studio 教程版');
            }
        });
    }
    fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2), 'utf8');
    log('1/5', '教程版：已开启新手引导，产物名追加 -Tutorial');
}

/* ---------------- 2. Lumina 预设引擎加密 ---------------- */
const luminaDir = path.join(APP_DIR, 'renderer', 'lumina');
const ENC_TARGETS = [
    { src: 'nb3-presets-data.js', out: 'nb3.enc', label: '预设数据' },
    { src: 'presets.js', out: 'presets.enc', label: '预设引擎' }
];
for (const target of ENC_TARGETS) {
    const srcPath = path.join(luminaDir, target.src);
    if (!fs.existsSync(srcPath)) {
        log('2/5', '未找到 ' + target.label + ' 明文，跳过加密');
        continue;
    }
    const plain = fs.readFileSync(srcPath, 'utf8');
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', Buffer.from(ENC_KEY_HEX, 'hex'), iv);
    const body = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
    const outPath = path.join(luminaDir, target.out);
    fs.writeFileSync(outPath, Buffer.concat([iv, cipher.getAuthTag(), body]));
    fs.unlinkSync(srcPath);
    log('2/5', target.label + '已加密 → renderer/lumina/' + target.out +
        ' (' + (fs.statSync(outPath).size / 1024).toFixed(1) + ' KB)，明文已移除');
}

/* ---------------- 3. JS 混淆 ---------------- */
const obfuscateOptions = {
    compact: true,
    identifierNamesGenerator: 'hexadecimal',
    renameGlobals: false,
    stringArray: true,
    stringArrayThreshold: 0.75,
    stringArrayRotate: true,
    stringArrayShuffle: true,
    stringArrayEncoding: ['base64'],
    stringArrayWrappersCount: 2,
    selfDefending: true,
    controlFlowFlattening: false,
    deadCodeInjection: false,
    debugProtection: false,
    disableConsoleOutput: false,
    splitStrings: false,
    simplify: true
};

const jsFiles = collectJs(APP_DIR).filter(function (file) {
    const rel = path.relative(APP_DIR, file).replace(/\\/g, '/');
    if (rel.indexOf('scripts/') === 0) return false;
    return fs.statSync(file).size >= 400;
});

let done = 0;
for (const file of jsFiles) {
    const rel = path.relative(APP_DIR, file).replace(/\\/g, '/');
    const isRenderer = rel.indexOf('renderer/') === 0;
    try {
        const source = fs.readFileSync(file, 'utf8');
        const result = JavaScriptObfuscator.obfuscate(source, Object.assign({}, obfuscateOptions, {
            target: isRenderer ? 'browser' : 'node'
        }));
        fs.writeFileSync(file, result.getObfuscatedCode(), 'utf8');
        done += 1;
    } catch (err) {
        log('3/5', '跳过（混淆失败）：' + rel + ' — ' + (err && err.message ? err.message : err));
    }
}
log('3/5', '已混淆 ' + done + '/' + jsFiles.length + ' 个脚本');

/* ---------------- 4. 依赖链接 ---------------- */
const IS_MAC = process.platform === 'darwin';
const stageModules = path.join(APP_DIR, 'node_modules');
if (!fs.existsSync(stageModules)) {
    fs.symlinkSync(path.join(ROOT, 'node_modules'), stageModules, IS_MAC ? 'dir' : 'junction');
}
log('4/5', 'node_modules 已链接');

/* ---------------- 5. 封装安装包 ---------------- */
const cliPath = path.join(ROOT, 'node_modules', 'electron-builder', 'cli.js');
const targetArgs = IS_MAC ? ['--mac', 'dmg', 'zip', '--arm64'] : ['--win', '--x64'];
/* 本地封装不发布：清掉外部环境带进来的发布凭据，否则 electron-builder 会去 .git/package.json 找仓库信息并中断 */
const buildEnv = Object.assign({}, process.env, IS_MAC ? { CSC_IDENTITY_AUTO_DISCOVERY: 'false' } : {});
['GH_TOKEN', 'GITHUB_TOKEN', 'KEYGEN_TOKEN', 'BITBUCKET_TOKEN', 'BT_TOKEN'].forEach(function (key) {
    delete buildEnv[key];
});
const build = spawnSync(process.execPath, [cliPath].concat(targetArgs), {
    cwd: APP_DIR,
    stdio: 'inherit',
    env: buildEnv
});
if (build.status !== 0) {
    console.error('[5/5] electron-builder 失败，退出码 ' + build.status);
    process.exit(build.status || 1);
}

const stagedDist = path.join(APP_DIR, 'dist');
if (fs.existsSync(stagedDist)) {
    fs.mkdirSync(DIST_OUT, { recursive: true });
    for (const name of fs.readdirSync(stagedDist)) {
        const src = path.join(stagedDist, name);
        if (fs.statSync(src).isDirectory()) continue;
        if (!/\.(exe|dmg|zip|blockmap|yml)$/i.test(name)) continue;
        copyEntry(src, path.join(DIST_OUT, name));
    }
}
log('5/5', '产物已回拷到 dist/');
