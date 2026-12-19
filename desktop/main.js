/* ============================================================
 * main.js — Aurora Studio 一体化桌面工作台主进程 (v5.10.0)
 *
 * 三大内置引擎：
 *   1. PsBridgeServer        — ws://127.0.0.1:19876 对接 Photoshop 桥接插件
 *   2. FlowDrawerController  — http://127.0.0.1:18765 + 贴边侧展式 Flow 工作区
 *   3. HuanmengRingController — 跨平台悬浮快捷圆环（Alt+右键轻点 / Ctrl+Alt+R 唤出）
 * ============================================================ */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');
const { spawn } = require('child_process');
const { app, BrowserWindow, ipcMain, dialog, clipboard, Tray, Menu, nativeImage, Notification, screen, shell, session } = require('electron');
const { PsBridgeServer } = require('./bridge-server');
const { FlowDrawerController } = require('./flow/flow-drawer');
const { HuanmengRingController } = require('./ring/ring-window');
const { GoogleClashProxy, shouldEnableFlowProxy } = require('./clash-proxy');
const layerPack = require('./layer-pack');
const psScript = require('./ps-script');
const { DockablePopup, getPsWindowTracker, stopPsWindowTracker } = require('./popup-dock');
const { PortraitService } = require('./portrait/service');
const autofixCtx = require('./autofix/ctx');
const nodeGraphAdapter = require('./nodegraph/adapter');
const nodeGraphEngine = require('./nodegraph/engine');
const nodeGraphPortrait = require('./nodegraph/portrait');
const appUpdater = require('./app-updater');
const appPersonal = require('./personal-mode');

function writeCrashLog(tag, err) {
    try {
        const logDir = app.getPath('userData');
        fs.mkdirSync(logDir, { recursive: true });
        const line = `[${new Date().toISOString()}] [${tag}] ${err && err.stack ? err.stack : String(err)}\n`;
        fs.appendFileSync(path.join(logDir, 'startup-error.log'), line, 'utf8');
    } catch (_) {}
}

process.on('uncaughtException', (err) => {
    writeCrashLog('uncaughtException', err);
});
process.on('unhandledRejection', (err) => {
    writeCrashLog('unhandledRejection', err);
});

if (process.platform === 'win32') {
    try { app.setAppUserModelId('com.aurora.studio.desktop'); } catch (ignore) {}
}

let mainWindow = null;
let bridgeServer = null;
let flowDrawer = null;
let ringCtrl = null;
let tray = null;
let googleClash = null;
let portraitService = null;
let popups = {};
let cachedState = null;
let appNoticeCache = null;
let appUpdateDownloaded = null;
let refreshAppNoticeExternal = null;
let appNoticeTimer = null;

function currentThemeName() {
    try { return readWindowState().theme || 'gray'; } catch (_) { return 'gray'; }
}
function getPopupBounds(key) {
    try {
        const ws = readWindowState();
        return (ws.popupBounds && ws.popupBounds[key]) || null;
    } catch (_) { return null; }
}
function savePopupBounds(key, bounds) {
    try {
        const ws = readWindowState();
        const all = Object.assign({}, ws.popupBounds || {});
        all[key] = bounds;
        saveWindowState({ popupBounds: all });
    } catch (_) {}
}
function broadcastToFrames(wc, channel, payload) {
    if (!wc || wc.isDestroyed()) return;
    try {
        const mf = wc.mainFrame;
        const frames = (mf && Array.isArray(mf.framesInSubtree) && mf.framesInSubtree.length) ? mf.framesInSubtree : null;
        if (frames) {
            let sentMain = false;
            for (const f of frames) {
                if (f === mf) sentMain = true;
                try { f.send(channel, payload); } catch (_) {}
            }
            if (!sentMain && mf) { try { mf.send(channel, payload); } catch (_) {} }
        } else {
            wc.send(channel, payload);
        }
    } catch (_) {
        try { wc.send(channel, payload); } catch (_) {}
    }
}

function broadcastPanelTheme(theme) {
    const t = ['gray', 'white', 'dark'].includes(theme) ? theme : 'gray';
    const bg = t === 'dark' ? '#1b1b1b' : (t === 'white' ? '#fafafa' : '#f2f2f2');
    for (const p of Object.values(popups || {})) {
        if (p && p.win && !p.win.isDestroyed()) {
            broadcastToFrames(p.win.webContents, 'panel:theme', t);
            try { p.win.setBackgroundColor(bg); } catch (_) {}
        }
    }
}

function ensurePopups() {
    if (popups && popups.suite) return popups;
    const shared = {
        getMainWindow: () => mainWindow,
        getAlwaysOnTop: () => readWindowState().alwaysOnTop !== false,
        getTheme: () => currentThemeName(),
        onLog: (entry) => sendToRenderer('desktop:log', entry)
    };
    const boundsOpts = (key) => ({
        key,
        getSavedBounds: () => getPopupBounds(key),
        saveBounds: (b) => savePopupBounds(key, b)
    });
    // 四合一修图工作台：人像精修 / 节点图 / 图层包 / 自动修图 合并到同一个可吸附窗口内
    popups = {
        suite: new DockablePopup(Object.assign({}, shared, boundsOpts('suite'), {
            name: '修图工作台',
            title: 'Aurora Studio · 修图工作台',
            filePath: path.join(__dirname, 'renderer', 'panel-suite.html'),
            preloadPath: path.join(__dirname, 'preload-panel.js'),
            width: 1280, height: 820, minWidth: 420, minHeight: 480,
            nodeIntegrationInSubFrames: true,
            background: '#f6f6f6'
        }))
    };
    return popups;
}
let cleanupStarted = false;
const allowedSaveDirs = new Set();

function resolveUnpackedIconPath() {
    const raw = path.join(__dirname, 'build', 'icon.png');
    const unpacked = raw.replace(/app\.asar([\\/])/, 'app.asar.unpacked$1');
    if (fs.existsSync(unpacked)) return unpacked;
    if (fs.existsSync(raw)) return raw;
    return '';
}

function isTrustedSender(ev) {
    const sender = ev && ev.sender;
    if (!sender) return false;
    if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents === sender) return true;
    if (flowDrawer && flowDrawer.drawerWindow && !flowDrawer.drawerWindow.isDestroyed() && flowDrawer.drawerWindow.webContents === sender) return true;
    if (ringCtrl && ringCtrl.ringWin && !ringCtrl.ringWin.isDestroyed() && ringCtrl.ringWin.webContents === sender) return true;
    return false;
}

function isDirWithinAllowed(targetDir) {
    const resolved = path.resolve(String(targetDir || ''));
    if (!resolved) return false;
    const roots = Array.from(allowedSaveDirs);
    for (const k of ['desktop', 'pictures', 'downloads', 'documents', 'temp', 'userData']) {
        try {
            const p = app.getPath(k);
            if (p) roots.push(path.resolve(p));
        } catch (_) {}
    }
    const ws = readWindowState();
    if (ws && ws.lastSaveDir) roots.push(path.resolve(ws.lastSaveDir));
    const normTarget = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    return roots.some((base) => {
        const normBase = process.platform === 'win32' ? base.toLowerCase() : base;
        return normTarget === normBase || normTarget.startsWith(normBase + path.sep);
    });
}

// 首次从旧版 zhuang-ai-desktop / ZHUANG-AI 更名升级为 aurora-studio-desktop 时，无损迁移配置、历史与 Flow 登录态
(function migrateLegacyUserDataIfNeeded() {
    try {
        const curDir = app.getPath('userData');
        const marker = path.join(curDir, '.migrated-from-zhuang');
        if (fs.existsSync(marker)) return;
        const candidates = [
            path.join(app.getPath('appData'), 'zhuang-ai-desktop'),
            path.join(app.getPath('appData'), 'ZHUANG-AI')
        ];
        const legacyDir = candidates.find((d) => d !== curDir && fs.existsSync(d));
        if (!legacyDir) return;
        fs.mkdirSync(curDir, { recursive: true });
        ['Local Storage', 'Partitions', 'history', 'bridge-config.json', 'window-state.json'].forEach((item) => {
            const src = path.join(legacyDir, item);
            const dst = path.join(curDir, item);
            if (!fs.existsSync(src)) return;
            const dstEmpty = !fs.existsSync(dst) || (fs.statSync(dst).isDirectory() && fs.readdirSync(dst).length === 0);
            if (dstEmpty) {
                try { fs.cpSync(src, dst, { recursive: true, force: true }); } catch (ignore) {}
            }
        });
        try { fs.writeFileSync(marker, String(Date.now()), 'utf8'); } catch (ignore) {}
    } catch (ignore) {}
})();

function stateFilePath() {
    return path.join(app.getPath('userData'), 'window-state.json');
}

function historyDirPath() {
    const dir = path.join(app.getPath('userData'), 'history');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
}

const LOCKED_WINDOW_WIDTH = 448;
const MIN_WINDOW_HEIGHT = 580;
const MAX_WINDOW_HEIGHT = 4096;

function readWindowState() {
    if (cachedState) return cachedState;
    const defaults = {
        width: LOCKED_WINDOW_WIDTH,
        height: 860,
        x: undefined,
        y: undefined,
        alwaysOnTop: true,
        ringAltRightScope: 'global' // 'global' | 'photoshop' | 'off'
    };
    try {
        const raw = fs.readFileSync(stateFilePath(), 'utf8');
        const parsed = JSON.parse(raw);
        cachedState = Object.assign({}, defaults, parsed);
        cachedState.width = LOCKED_WINDOW_WIDTH;
        if (typeof cachedState.alwaysOnTop !== 'boolean') cachedState.alwaysOnTop = true;
    } catch (ignore) {
        cachedState = defaults;
    }
    return cachedState;
}

function saveWindowState(patch) {
    const next = Object.assign({}, readWindowState(), patch || {});
    cachedState = next;
    try {
        fs.writeFileSync(stateFilePath(), JSON.stringify(next, null, 2), 'utf8');
    } catch (ignore) {}
    return next;
}

function applyAlwaysOnTop(win, enabled) {
    if (!win || win.isDestroyed()) return;
    const on = !!enabled;
    if (process.platform === 'darwin') {
        win.setAlwaysOnTop(on, on ? 'floating' : 'normal', 1);
        try { win.setVisibleOnAllWorkspaces(on, { visibleOnFullScreen: true }); } catch (ignore) {}
    } else {
        win.setAlwaysOnTop(on, on ? 'screen-saver' : 'normal');
    }
    if (flowDrawer) flowDrawer.applyTopLevel(on);
}

function sendToRenderer(channel, payload) {
    if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents) {
        mainWindow.webContents.send(channel, payload);
    }
}

async function syncFlowBuiltinClashProxy(state) {
    if (!flowDrawer || typeof flowDrawer.setBuiltinClashProxy !== 'function') return;
    const st = state || (googleClash ? googleClash.getState() : {});
    const enable = shouldEnableFlowProxy(st);
    try {
        await flowDrawer.setBuiltinClashProxy(enable, enable ? Number(st.proxyPort) : 0);
    } catch (err) {
        writeCrashLog('syncFlowBuiltinClashProxy', err);
    }
}

function parseDataUrl(dataUrl) {
    const m = String(dataUrl || '').match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/s);
    if (!m) return null;
    return { mimeType: m[1].toLowerCase(), buffer: Buffer.from(m[2], 'base64') };
}

function isBridgeVersionAtLeast(ver, minVer) {
    const a = String(ver || '').split('.').map((n) => parseInt(n, 10) || 0);
    const b = String(minVer || '').split('.').map((n) => parseInt(n, 10) || 0);
    for (let i = 0; i < 3; i++) {
        if ((a[i] || 0) > (b[i] || 0)) return true;
        if ((a[i] || 0) < (b[i] || 0)) return false;
    }
    return true;
}

function detectImageHeaderFromBuffer(buf, fallbackMime) {
    let mimeType = String(fallbackMime || 'image/png').toLowerCase();
    let width = 0;
    let height = 0;
    if (!buf || buf.length < 16) return { mimeType, ext: 'png', width, height };
    // PNG magic
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47) {
        mimeType = 'image/png';
        if (buf.length >= 24) {
            width = buf.readUInt32BE(16);
            height = buf.readUInt32BE(20);
        }
        return { mimeType, ext: 'png', width, height };
    }
    // JPEG magic
    if (buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) {
        mimeType = 'image/jpeg';
        let offset = 2;
        while (offset + 8 < buf.length) {
            if (buf[offset] !== 0xFF) { offset++; continue; }
            const marker = buf[offset + 1];
            if (marker === 0xD8 || marker === 0xD9 || marker === 0x01 || (marker >= 0xD0 && marker <= 0xD7)) {
                offset += 2; continue;
            }
            const segLen = buf.readUInt16BE(offset + 2);
            if (segLen < 2) break;
            if ((marker >= 0xC0 && marker <= 0xC3) || (marker >= 0xC5 && marker <= 0xC7)
                || (marker >= 0xC9 && marker <= 0xCB) || (marker >= 0xCD && marker <= 0xCF)) {
                if (offset + 9 < buf.length) {
                    height = buf.readUInt16BE(offset + 5);
                    width = buf.readUInt16BE(offset + 7);
                }
                break;
            }
            offset += 2 + segLen;
        }
        return { mimeType, ext: 'jpg', width, height };
    }
    // WebP magic (RIFF....WEBP)
    if (buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46
        && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) {
        mimeType = 'image/webp';
        if (buf.length >= 30 && buf.toString('ascii', 12, 16) === 'VP8X') {
            width = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
            height = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
        }
        return { mimeType, ext: 'webp', width, height };
    }
    const ext = mimeType.includes('jpeg') ? 'jpg' : (mimeType.includes('webp') ? 'webp' : 'png');
    return { mimeType, ext, width, height };
}

function stageDataUrlToLocalTempFile(dataUrl) {
    const parsed = parseDataUrl(dataUrl);
    if (!parsed || !parsed.buffer || !parsed.buffer.length) return null;
    const hdr = detectImageHeaderFromBuffer(parsed.buffer, parsed.mimeType);
    const tmpDir = path.join(os.tmpdir(), 'aurora-studio-place');
    fs.mkdirSync(tmpDir, { recursive: true });
    const fileName = 'place_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8) + '.' + hdr.ext;
    const filePath = path.join(tmpDir, fileName);
    fs.writeFileSync(filePath, parsed.buffer);
    return {
        filePath,
        fileUrl: pathToFileURL(filePath).href,
        mimeType: hdr.mimeType,
        byteLength: parsed.buffer.length,
        width: hdr.width,
        height: hdr.height
    };
}

function resolveBundledPsBridgeDir() {
    const candidates = [
        path.join(process.resourcesPath || '', 'ps-bridge'),
        path.resolve(__dirname, '..', 'ZHUANG-AI-Bridge')
    ];
    for (const dir of candidates) {
        if (dir && fs.existsSync(path.join(dir, 'manifest.json'))) return dir;
    }
    return '';
}

async function runInstallPsBridgeWizard() {
    const srcDir = resolveBundledPsBridgeDir();
    if (!srcDir) {
        dialog.showMessageBox(mainWindow || undefined, {
            type: 'warning',
            title: '未找到内置桥接插件',
            message: '当前目录未包含内置 Photoshop 桥接插件文件，请使用完整安装包重新安装。'
        });
        return { ok: false, error: 'missing_bridge_assets' };
    }

    if (process.platform === 'darwin') {
        const macScript = path.join(srcDir, 'install-mac.sh');
        if (fs.existsSync(macScript)) {
            const pick = await dialog.showMessageBox(mainWindow || undefined, {
                type: 'info',
                title: '安装 Photoshop 桥接插件 (macOS)',
                message: '是否在终端中一键安装 Aurora Studio 桥接端到本机 Photoshop？',
                detail: '安装过程中终端会提示输入 Mac 开机密码（输入时不显示字符，输完按回车即可）。',
                buttons: ['在终端一键安装', '仅打开插件目录', '取消'],
                defaultId: 0,
                cancelId: 2
            });
            if (pick.response === 0) {
                const escaped = macScript.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
                const osa = `tell application "Terminal"\nactivate\ndo script "chmod +x \\"${escaped}\\" && \\"${escaped}\\""\nend tell`;
                const proc = spawn('osascript', ['-e', osa], { stdio: 'ignore' });
                proc.unref();
                return { ok: true, mode: 'mac-terminal' };
            }
            if (pick.response === 1) {
                shell.showItemInFolder(macScript);
                return { ok: true, mode: 'reveal' };
            }
            return { ok: false, canceled: true };
        }
        shell.showItemInFolder(path.join(srcDir, 'manifest.json'));
        return { ok: true, mode: 'reveal' };
    }

    if (process.platform !== 'win32') {
        shell.showItemInFolder(path.join(srcDir, 'manifest.json'));
        return { ok: true, mode: 'reveal' };
    }

    // 自动扫描本机已安装的 Photoshop 目录，如未检测到则弹窗让用户选择
    const detectPsDirs = () => {
        const found = [];
        const seen = new Set();
        for (const drive of ['C:', 'D:', 'E:', 'F:', 'G:']) {
            const adobeRoot = path.join(drive + '\\', 'Program Files', 'Adobe');
            if (!fs.existsSync(adobeRoot)) continue;
            try {
                for (const ent of fs.readdirSync(adobeRoot, { withFileTypes: true })) {
                    if (!ent.isDirectory() || !/^Adobe Photoshop/i.test(ent.name)) continue;
                    const full = path.join(adobeRoot, ent.name);
                    const key = full.toLowerCase();
                    if (seen.has(key)) continue;
                    if (fs.existsSync(path.join(full, 'Photoshop.exe')) || fs.existsSync(path.join(full, 'Plug-ins'))) {
                        seen.add(key);
                        found.push(full);
                    }
                }
            } catch (_) {}
        }
        return found;
    };

    let customPsDir = '';
    const detected = detectPsDirs();
    if (!detected.length) {
        const pick = await dialog.showOpenDialog(mainWindow || undefined, {
            title: '未自动找到 Photoshop，请手动选择 Adobe Photoshop 安装目录',
            properties: ['openDirectory']
        });
        if (pick.canceled || !pick.filePaths || !pick.filePaths.length) {
            return { ok: false, canceled: true };
        }
        customPsDir = pick.filePaths[0];
    }

    const scriptPath = path.join(app.getPath('temp'), 'aurora-install-ps-bridge.ps1');
    const escapedSrc = srcDir.replace(/'/g, "''");
    const escapedCustom = customPsDir.replace(/'/g, "''");
    const psScript = [
        '$ErrorActionPreference = "Stop"',
        `$sourceDir = '${escapedSrc}'`,
        `$customDir = '${escapedCustom}'`,
        '$targets = New-Object System.Collections.Generic.List[string]',
        'if ($customDir) {',
        '  if ((Split-Path $customDir -Leaf) -ieq "Plug-ins") { $targets.Add($customDir) } else { $targets.Add((Join-Path $customDir "Plug-ins")) }',
        '} else {',
        '  $seen = @{}',
        '  foreach ($root in @("HKLM:\\SOFTWARE\\Adobe\\Photoshop","HKLM:\\SOFTWARE\\WOW6432Node\\Adobe\\Photoshop")) {',
        '    if (Test-Path $root) { Get-ChildItem $root -ErrorAction SilentlyContinue | ForEach-Object { $p = (Get-ItemProperty $_.PSPath -Name "ApplicationPath" -ErrorAction SilentlyContinue).ApplicationPath; if ($p -and (Test-Path $p)) { $k = $p.TrimEnd("\\","/").ToLowerInvariant(); if (-not $seen[$k]) { $seen[$k]=$true; $targets.Add((Join-Path $p.TrimEnd("\\","/") "Plug-ins")) } } } }',
        '  }',
        '  foreach ($d in @("C:","D:","E:","F:","G:")) {',
        '    $ad = "$d\\Program Files\\Adobe"',
        '    if (Test-Path $ad) { Get-ChildItem $ad -Directory -Filter "Adobe Photoshop*" -ErrorAction SilentlyContinue | ForEach-Object { $k = $_.FullName.ToLowerInvariant(); if (-not $seen[$k] -and ((Test-Path (Join-Path $_.FullName "Photoshop.exe")) -or (Test-Path (Join-Path $_.FullName "Plug-ins")))) { $seen[$k]=$true; $targets.Add((Join-Path $_.FullName "Plug-ins")) } } }',
        '  }',
        '}',
        'if ($targets.Count -eq 0) { Write-Host "未找到 Photoshop 目录。" -ForegroundColor Red; Read-Host "按回车退出"; exit 1 }',
        'Write-Host "=== 正在安装 Aurora Studio 桥接端到 Photoshop ===" -ForegroundColor Cyan',
        'foreach ($pd in $targets) {',
        '  $dst = Join-Path $pd "ZHUANG-AI-Bridge"',
        '  Write-Host "安装目标：$dst"',
        '  New-Item -ItemType Directory -Path $dst -Force | Out-Null',
        '  $xf = @("install-mac.sh")',
        '  $srcAddon = Join-Path $sourceDir "win\\x64\\TartTone.uxpaddon"',
        '  $dstAddon = Join-Path $dst "win\\x64\\TartTone.uxpaddon"',
        '  if ((Test-Path $srcAddon) -and (Test-Path $dstAddon)) {',
        '    try {',
        '      if ((Get-FileHash $srcAddon -Algorithm SHA256).Hash -eq (Get-FileHash $dstAddon -Algorithm SHA256).Hash) {',
        '        $xf += "TartTone.uxpaddon"',
        '      }',
        '    } catch {}',
        '  }',
        '  & robocopy $sourceDir $dst /MIR /XF $xf /NFL /NDL /NJH /NJS /R:2 /W:1',
        '  if ($LASTEXITCODE -ge 8) { Write-Host "复制失败，请先关闭 Photoshop 后重试。" -ForegroundColor Red; Read-Host "按回车退出"; exit $LASTEXITCODE }',
        '}',
        'Write-Host ""',
        'Write-Host "安装成功！请重启 Photoshop，在菜单「增效工具 -> Aurora Studio 桥接端 -> Aurora 桥接」打开小面板即可自动连接。" -ForegroundColor Green',
        'Write-Host ""',
        'Read-Host "按回车键关闭窗口"'
    ].join('\r\n');

    fs.writeFileSync(scriptPath, '\uFEFF' + psScript, 'utf8');
    // 使用安全数组参数触发标准 UAC 提权执行，兼容含空格或中文的用户名路径
    const escapedScript = scriptPath.replace(/'/g, "''");
    const launcher = spawn('powershell.exe', [
        '-NoProfile',
        '-ExecutionPolicy', 'Bypass',
        '-Command',
        `Start-Process powershell.exe -Verb RunAs -ArgumentList @('-NoProfile','-ExecutionPolicy','Bypass','-File','${escapedScript}')`
    ], { windowsHide: true, stdio: 'ignore' });
    launcher.unref();
    return { ok: true, count: detected.length || 1 };
}

function rebuildTrayMenu() {
    if (!tray) return;
    const ws = readWindowState();
    const ringSt = ringCtrl ? ringCtrl.getStatus() : {};
    const flowSt = flowDrawer ? flowDrawer.getState() : {};
    const menu = Menu.buildFromTemplate([
        {
            label: '显示 Aurora Studio 主窗口',
            click: () => {
                if (!mainWindow) createWindow();
                else {
                    if (mainWindow.isMinimized()) mainWindow.restore();
                    mainWindow.show();
                    mainWindow.focus();
                }
            }
        },
        {
            label: '唤出快捷圆环 (' + (process.platform === 'darwin' ? '⌘+右键 / ' : 'Alt+右键 / ') + (ringSt.hotkey || (process.platform === 'darwin' ? 'Cmd+Alt+R' : 'Ctrl+Alt+R')) + ')',
            click: () => { if (ringCtrl) ringCtrl.showAtCursor(); }
        },
        {
            label: flowSt.drawerOpen ? '收起 Flow 侧展面板' : '弹出 Flow 侧展面板',
            click: () => { if (flowDrawer) flowDrawer.toggleDrawer(); }
        },
        {
            label: '一键安装 Photoshop 桥接插件…',
            click: () => { runInstallPsBridgeWizard().catch(() => {}); }
        },
        { type: 'separator' },
        {
            label: '窗口始终置顶',
            type: 'checkbox',
            checked: ws.alwaysOnTop !== false,
            click: (item) => {
                saveWindowState({ alwaysOnTop: !!item.checked });
                applyAlwaysOnTop(mainWindow, !!item.checked);
                sendToRenderer('win:top-changed', { alwaysOnTop: !!item.checked });
            }
        },
        { type: 'separator' },
        {
            label: '退出 Aurora Studio',
            click: () => {
                app.isQuitting = true;
                app.quit();
            }
        }
    ]);
    tray.setContextMenu(menu);
}

function setupTray() {
    if (tray) return;
    const iconPath = resolveUnpackedIconPath();
    if (!iconPath) return;
    try {
        // Windows 使用 32x32，macOS 顶部菜单栏使用 20x20 避免图标过大
        const traySize = process.platform === 'darwin' ? 20 : 32;
        const img = nativeImage.createFromPath(iconPath).resize({ width: traySize, height: traySize, quality: 'best' });
        tray = new Tray(img);
        tray.setToolTip('Aurora Studio 桌面工作台');
        tray.on('double-click', () => {
            if (mainWindow) {
                if (mainWindow.isMinimized()) mainWindow.restore();
                mainWindow.show();
                mainWindow.focus();
            }
        });
        rebuildTrayMenu();
    } catch (ignore) {}
}

function clampInitialBounds(ws) {
    const primary = screen.getPrimaryDisplay().workArea;
    const targetH = Math.max(MIN_WINDOW_HEIGHT, Math.min(Number(ws.height) || 860, Math.max(MIN_WINDOW_HEIGHT, primary.height - 24)));
    let x = typeof ws.x === 'number' && isFinite(ws.x) ? Math.round(ws.x) : undefined;
    let y = typeof ws.y === 'number' && isFinite(ws.y) ? Math.round(ws.y) : undefined;
    if (x !== undefined && y !== undefined) {
        // 校验恢复位置是否仍在当前任意可见显示器工作区内，防止拔掉副屏后窗口不可见
        const visible = screen.getAllDisplays().some((d) => {
            const wa = d.workArea;
            return x + LOCKED_WINDOW_WIDTH > wa.x + 48 && x < wa.x + wa.width - 48
                && y + 80 > wa.y && y < wa.y + wa.height - 48;
        });
        if (!visible) {
            x = undefined;
            y = undefined;
        }
    }
    return { x, y, height: targetH };
}

function createWindow() {
    const ws = readWindowState();
    const iconPath = resolveUnpackedIconPath();
    const initB = clampInitialBounds(ws);
    const bgMap = { dark: '#1b1b1b', white: '#ffffff', gray: '#f2f2f2' };
    mainWindow = new BrowserWindow({
        width: LOCKED_WINDOW_WIDTH,
        height: initB.height,
        x: initB.x,
        y: initB.y,
        minWidth: LOCKED_WINDOW_WIDTH,
        maxWidth: LOCKED_WINDOW_WIDTH,
        minHeight: MIN_WINDOW_HEIGHT,
        maxHeight: MAX_WINDOW_HEIGHT,
        maximizable: false,
        fullscreenable: false,
        frame: false,
        title: 'Aurora Studio',
        icon: iconPath || undefined,
        backgroundColor: bgMap[ws.theme] || '#f2f2f2',
        alwaysOnTop: ws.alwaysOnTop !== false,
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            contextIsolation: true,
            nodeIntegration: false,
            webSecurity: false
        }
    });

    // 强制锁定窗口宽度（仅允许上下调整高度，禁止左右拉伸或最大化变形）
    mainWindow.setMinimumSize(LOCKED_WINDOW_WIDTH, MIN_WINDOW_HEIGHT);
    mainWindow.setMaximumSize(LOCKED_WINDOW_WIDTH, MAX_WINDOW_HEIGHT);

    applyAlwaysOnTop(mainWindow, ws.alwaysOnTop !== false);
    mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));

    let isEnforcingWidth = false;
    function enforceLockedWidth(targetHeight, targetY) {
        if (isEnforcingWidth || !mainWindow || mainWindow.isDestroyed() || mainWindow.isMinimized()) return;
        const b = mainWindow.getBounds();
        const h = Math.max(MIN_WINDOW_HEIGHT, Math.min(MAX_WINDOW_HEIGHT, Math.round(typeof targetHeight === 'number' ? targetHeight : b.height)));
        const y = typeof targetY === 'number' ? Math.round(targetY) : b.y;
        if (b.width !== LOCKED_WINDOW_WIDTH || b.height !== h || b.y !== y) {
            isEnforcingWidth = true;
            try {
                mainWindow.setBounds({ x: b.x, y, width: LOCKED_WINDOW_WIDTH, height: h }, false);
            } finally {
                setTimeout(() => { isEnforcingWidth = false; }, 16);
            }
        }
    }

    let saveTimer = null;
    function scheduleSaveBounds() {
        if (flowDrawer) flowDrawer.syncPositionToMain();
        if (saveTimer) clearTimeout(saveTimer);
        saveTimer = setTimeout(() => {
            if (!mainWindow || mainWindow.isDestroyed() || mainWindow.isMinimized()) return;
            const b = mainWindow.getBounds();
            saveWindowState({ x: b.x, y: b.y, width: LOCKED_WINDOW_WIDTH, height: b.height });
        }, 350);
    }

    mainWindow.on('will-resize', (ev, newBounds) => {
        if (newBounds && Math.round(newBounds.width) !== LOCKED_WINDOW_WIDTH) {
            ev.preventDefault();
            enforceLockedWidth(newBounds.height, newBounds.y);
        }
    });
    mainWindow.on('move', scheduleSaveBounds);
    mainWindow.on('resize', () => {
        if (!mainWindow || mainWindow.isDestroyed() || mainWindow.isMinimized()) return;
        const b = mainWindow.getBounds();
        if (b.width !== LOCKED_WINDOW_WIDTH) {
            enforceLockedWidth(b.height, b.y);
        }
        scheduleSaveBounds();
    });
    mainWindow.on('maximize', () => {
        if (!mainWindow || mainWindow.isDestroyed()) return;
        mainWindow.unmaximize();
        enforceLockedWidth();
    });
    mainWindow.on('minimize', () => {
        // 仅收起贴边跟随中的 Flow 抽屉；用户手动切为“自由窗口”时保持打开
        if (flowDrawer && flowDrawer.drawerOpen && !flowDrawer.detached) flowDrawer.closeDrawer();
    });
    mainWindow.on('show', () => {
        enforceLockedWidth();
        applyAlwaysOnTop(mainWindow, readWindowState().alwaysOnTop);
    });
    mainWindow.on('restore', () => {
        enforceLockedWidth();
        applyAlwaysOnTop(mainWindow, readWindowState().alwaysOnTop);
    });
    mainWindow.on('closed', () => {
        mainWindow = null;
        // 主窗口关闭即彻底退出整个应用（销毁后台隐藏的 Flow 抽屉与圆环窗，避免僵尸进程锁死单实例导致下次打不开）
        app.isQuitting = true;
        if (flowDrawer) flowDrawer.closeDrawer();
        app.quit();
    });
}

function registerIpc() {
    /* ---- 窗口控制 ---- */
    /* 加密资源解密：渲染层是沙箱预加载，拿不到 fs，改由主进程解密后同步下发。
       Lumina 预设引擎（nb3 数据 + 参数引擎）在发布包里只存在 AES-256-GCM 密文。 */
    const GUARD_KEY_HEX = '9f2c7a41d8b3e6504c1fa7d29e83b5470a6d5c1e8f4b2739d0c6a5e1b8f34d27';

    function readGuardedText(relPath) {
        try {
            const nodeCrypto = require('crypto');
            const encPath = path.join(__dirname, relPath);
            if (!fs.existsSync(encPath)) return '';
            const buf = fs.readFileSync(encPath);
            if (buf.length < 29) return '';
            const key = Buffer.from(GUARD_KEY_HEX, 'hex');
            const decipher = nodeCrypto.createDecipheriv('aes-256-gcm', key, buf.subarray(0, 12));
            decipher.setAuthTag(buf.subarray(12, 28));
            return Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString('utf8');
        } catch (ignore) {
            return '';
        }
    }

    let guardedLuminaCache;
    function readGuardedLumina() {
        if (guardedLuminaCache !== undefined) return guardedLuminaCache;
        guardedLuminaCache = {
            nb3: readGuardedText(path.join('renderer', 'lumina', 'nb3.enc')),
            presets: readGuardedText(path.join('renderer', 'lumina', 'presets.enc'))
        };
        return guardedLuminaCache;
    }
    ipcMain.on('guard:lumina-sources', (event) => {
        event.returnValue = readGuardedLumina();
    });

    ipcMain.handle('win:get-state', () => {
        const ws = readWindowState();
        return {
            alwaysOnTop: ws.alwaysOnTop !== false,
            platform: process.platform,
            version: app.getVersion()
        };
    });

    ipcMain.handle('win:set-top', (_ev, enabled) => {
        const on = !!enabled;
        saveWindowState({ alwaysOnTop: on });
        applyAlwaysOnTop(mainWindow, on);
        rebuildTrayMenu();
        sendToRenderer('desktop:log', {
            level: 'info',
            scope: '系统',
            message: on ? '已开启窗口始终置顶（悬浮于所有应用上方）' : '已取消窗口置顶'
        });
        return { alwaysOnTop: on };
    });

    ipcMain.handle('win:minimize', () => {
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.minimize();
        return true;
    });

    ipcMain.handle('win:close', (ev) => {
        if (!isTrustedSender(ev)) return false;
        app.isQuitting = true;
        app.quit();
        return true;
    });

    ipcMain.handle('win:set-theme', (ev, theme) => {
        if (!isTrustedSender(ev)) return false;
        const t = ['gray', 'white', 'dark'].includes(theme) ? theme : 'gray';
        saveWindowState({ theme: t });
        broadcastPanelTheme(t);
        return true;
    });

    /* ---- PS 桥接 RPC ---- */
    ipcMain.handle('bridge:status', () => {
        return bridgeServer ? bridgeServer.getStatus() : { connected: false, port: 19876, doc: null };
    });

    ipcMain.handle('bridge:call', async (_ev, payload) => {
        const p = payload || {};
        if (!bridgeServer) throw new Error('本地桥接服务未就绪');
        const params = p.params || {};
        // 8K/4K 大图回贴零 Base64 直传：主进程原生落盘二进制原文件，仅通过 WebSocket 传 <1KB 文件路径给 PS 桥接直读！
        if (p.method === 'placeOrOpen' && typeof params.dataUrl === 'string' && params.dataUrl.startsWith('data:image/')) {
            const st = bridgeServer.getStatus();
            if (isBridgeVersionAtLeast(st && st.clientVersion, '1.2.5')) {
                let staged = null;
                try {
                    staged = stageDataUrlToLocalTempFile(params.dataUrl);
                } catch (stageErr) {
                    staged = null;
                }
                if (staged) {
                    try {
                        return await bridgeServer.call('placeOrOpen', {
                            filePath: staged.filePath,
                            fileUrl: staged.fileUrl,
                            mimeType: staged.mimeType,
                            byteLength: staged.byteLength,
                            width: staged.width,
                            height: staged.height,
                            options: params.options || {}
                        }, p.timeoutMs || 180000, p.id || '');
                    } catch (fileErr) {
                        const errStr = String((fileErr && fileErr.message) || fileErr || '');
                        if (/LOCAL_FILE_UNAVAILABLE|getEntryWithUrl/i.test(errStr)) {
                            bridgeServer.emitLog('warn', '本地二进制直传回退 Base64：' + errStr);
                        } else {
                            throw fileErr;
                        }
                    } finally {
                        try { fs.unlinkSync(staged.filePath); } catch (_) {}
                    }
                }
            }
        }
        return await bridgeServer.call(p.method, params, p.timeoutMs || 120000, p.id || '');
    });

    ipcMain.handle('bridge:install-ps-plugin', async (ev) => {
        if (!isTrustedSender(ev)) return { ok: false, error: 'unauthorized' };
        return runInstallPsBridgeWizard();
    });

    /* ---- 内置 Clash：Google AI Studio 渠道自动代理 ---- */
    ipcMain.handle('clash:get-state', (ev) => {
        if (!isTrustedSender(ev)) return null;
        return googleClash
            ? googleClash.getState()
            : { supported: false, available: false, phase: 'unavailable', error: '内置 Clash 尚未初始化' };
    });
    ipcMain.handle('clash:sync-channel', async (ev, payload) => {
        if (!isTrustedSender(ev)) throw new Error('未授权的内置 Clash 请求');
        if (!googleClash) return null;
        const p = payload || {};
        const state = await googleClash.setChannel({
            channel: p.channel,
            autoEnabled: p.autoEnabled !== false,
            apiHost: p.apiHost
        });
        await syncFlowBuiltinClashProxy(state);
        return state;
    });
    ipcMain.handle('clash:ensure-google', async (ev, payload) => {
        if (!isTrustedSender(ev)) throw new Error('未授权的内置 Clash 请求');
        if (!googleClash) return null;
        const state = await googleClash.ensureForGoogleRequest({ apiHost: payload && payload.apiHost });
        await syncFlowBuiltinClashProxy(state);
        return state;
    });
    ipcMain.handle('clash:list-nodes', async (ev, payload) => {
        if (!isTrustedSender(ev)) throw new Error('未授权的内置 Clash 请求');
        if (!googleClash) return { ok: false, error: '内置 Clash 尚未初始化' };
        const result = await googleClash.listNodes(payload || {});
        await syncFlowBuiltinClashProxy();
        return result;
    });
    ipcMain.handle('clash:select-node', async (ev, payload) => {
        if (!isTrustedSender(ev)) throw new Error('未授权的内置 Clash 请求');
        if (!googleClash) return { ok: false, error: '内置 Clash 尚未初始化' };
        const result = await googleClash.selectNode(payload || {});
        await syncFlowBuiltinClashProxy();
        return result;
    });

    /* ---- Flow 侧展面板 ---- */
    ipcMain.handle('flow:get-state', () => (flowDrawer ? flowDrawer.getState() : null));
    ipcMain.handle('flow:toggle-drawer', (_ev, open) => (flowDrawer ? flowDrawer.toggleDrawer(open) : false));
    ipcMain.handle('flow:set-detached', (_ev, det) => (flowDrawer ? flowDrawer.setDetached(det) : false));
    ipcMain.handle('flow:nav', (_ev, action) => (flowDrawer ? flowDrawer.nav(action) : false));
    ipcMain.handle('flow:nav-go', (_ev, url) => (flowDrawer ? flowDrawer.navGo(url) : false));
    ipcMain.handle('flow:manual-return', () => (flowDrawer ? flowDrawer.manualReturn() : { success: false }));
    ipcMain.handle('flow:cancel-task', () => (flowDrawer ? flowDrawer.cancelTask() : { ok: false }));
    ipcMain.handle('flow:copy-staged-image', () => (flowDrawer ? flowDrawer.copyStagedImage() : false));
    ipcMain.handle('flow:copy-staged-prompt', () => (flowDrawer ? flowDrawer.copyStagedPrompt() : false));
    ipcMain.handle('flow:save-config', (_ev, patch) => (flowDrawer ? flowDrawer.saveConfig(patch) : null));
    ipcMain.handle('flow:open-external', () => (flowDrawer ? flowDrawer.openExternal() : false));
    ipcMain.handle('flow:set-side', (_ev, side) => (flowDrawer ? flowDrawer.setSide(side) : null));

    /* ---- 内置快捷圆环 ---- */
    ipcMain.handle('ring:get-status', () => (ringCtrl ? ringCtrl.getStatus() : { ready: false }));
    ipcMain.handle('ring:show', () => (ringCtrl ? ringCtrl.showAtCursor() : false));
    ipcMain.handle('ring:hide', () => { if (ringCtrl) ringCtrl.hide(); return true; });
    ipcMain.handle('ring:sync-presets', (_ev, groups) => {
        if (ringCtrl) ringCtrl.setPresets(groups);
        return ringCtrl ? ringCtrl.getStatus() : { ready: false };
    });
    ipcMain.handle('ring:set-alt-right', (_ev, scope) => {
        saveWindowState({ ringAltRightScope: scope });
        return ringCtrl ? ringCtrl.setAltRightScope(scope) : { ready: false };
    });
    ipcMain.handle('ring:request-mac-permission', async () => {
        return ringCtrl ? await ringCtrl.requestMacAccessibilityPermission() : { ready: false };
    });
    ipcMain.handle('ring:select-preset', (_ev, payload) => {
        return ringCtrl ? ringCtrl.handleSelectPreset(payload) : false;
    });

    /* ---- 新增：可吸附弹窗（图层包 / 自动修图 / 人像精修） ---- */
    function popupStateAll() {
        const out = {};
        const list = ensurePopups();
        for (const k of Object.keys(list)) out[k] = list[k].getState();
        return out;
    }

    function broadcastPanelStates() {
        const st = popupStateAll();
        sendToRenderer('panel:state', st);
        for (const p of Object.values(popups)) {
            if (p && p.win && !p.win.isDestroyed() && p.win.webContents) {
                try { broadcastToFrames(p.win.webContents, 'popup:state', p.getState()); } catch (_) {}
            }
        }
        return st;
    }

    function popupNameFromEvent(ev, provided) {
        ensurePopups();
        if (provided && popups[provided]) return provided;
        try {
            const win = BrowserWindow.fromWebContents(ev.sender);
            for (const k of Object.keys(popups)) {
                if (popups[k].win === win) return k;
            }
        } catch (_) {}
        return provided || '';
    }

    ipcMain.handle('panel:states', () => popupStateAll());
    ipcMain.handle('panel:get-theme', () => currentThemeName());
    ipcMain.handle('panel:toggle', async (ev, name, open) => {
        const key = popupNameFromEvent(ev, name);
        const p = popups[key];
        if (!p) throw new Error('未知面板：' + name);
        const res = await p.toggle(typeof open === 'boolean' ? open : undefined);
        broadcastPanelStates();
        return res;
    });
    ipcMain.handle('panel:set-side', (ev, name, side) => {
        const key = popupNameFromEvent(ev, name);
        const p = popups[key];
        if (!p) throw new Error('未知面板：' + name);
        const st = p.setSide(side);
        broadcastPanelStates();
        return st;
    });
    ipcMain.handle('panel:state', (ev, name) => {
        const key = popupNameFromEvent(ev, name);
        return popups[key] ? popups[key].getState() : null;
    });
    ipcMain.handle('shell:reveal', (_ev, targetPath) => {
        try { shell.showItemInFolder(path.resolve(String(targetPath || ''))); return true; } catch (_) { return false; }
    });
    ipcMain.handle('shell:open-path', async (_ev, targetPath) => {
        try { return await shell.openPath(path.resolve(String(targetPath || ''))); } catch (err) { return String(err && err.message || err); }
    });

    /* ---- 图层包 → Photoshop 分层文档 → 导出 PSD ---- */
    function bridgeCall(method, params, timeoutMs = 180000) {
        if (!bridgeServer) throw new Error('本地桥接服务未就绪');
        return bridgeServer.call(method, params, timeoutMs);
    }

    /* ---- 修图工作台：精修结果自动回流 PS 原选区（原位置新建 / 原地刷新图层） ---- */
    let portraitPsTarget = null;   // 最近一次从 PS 采集时的原文档 + 原选区 / 画布范围
    let portraitAutoLayer = null;  // 当前自动回贴图层 { documentId, layerId, bounds }

    function cloneRect(b) {
        if (!b) return null;
        const left = Number(b.left) || 0;
        const top = Number(b.top) || 0;
        const right = (b.right != null && isFinite(Number(b.right))) ? Number(b.right) : (left + (Number(b.width) || 0));
        const bottom = (b.bottom != null && isFinite(Number(b.bottom))) ? Number(b.bottom) : (top + (Number(b.height) || 0));
        if (!(right > left) || !(bottom > top)) return null;
        return { left, top, right, bottom, width: right - left, height: bottom - top };
    }

    function sameRect(a, b) {
        if (!a || !b) return false;
        return Math.round(Number(a.left) || 0) === Math.round(Number(b.left) || 0)
            && Math.round(Number(a.top) || 0) === Math.round(Number(b.top) || 0)
            && Math.round(Number(a.width) || 0) === Math.round(Number(b.width) || 0)
            && Math.round(Number(a.height) || 0) === Math.round(Number(b.height) || 0);
    }

    async function resolvePortraitPsTarget(preferred) {
        const connected = !!(bridgeServer && typeof bridgeServer.getStatus === 'function' && bridgeServer.getStatus().connected);
        if (!connected) throw new Error('Photoshop 桥接未连接，请先在 PS 中打开「Aurora 桥接」面板');
        const want = preferred || null;
        if (!want) return null;
        const wantDocId = Number(want.documentId) || 0;
        const wantBounds = cloneRect(want.bounds);
        if (wantDocId > 0 && wantBounds) {
            try {
                const alive = await bridgeCall('hasDocument', { documentId: wantDocId }, 10000);
                if (alive && alive.exists) return { documentId: wantDocId, bounds: wantBounds };
            } catch (_) {}
        }
        // 原文档已关闭：回落到当前 PS 文档的选区 / 画布
        const ctx = await bridgeCall('getContext', {}, 30000);
        if (!ctx || !ctx.doc) throw new Error('原 Photoshop 文档已关闭，且当前没有打开的文档');
        const dw = Number(ctx.doc.width) || 0;
        const dh = Number(ctx.doc.height) || 0;
        const fallback = cloneRect(ctx.hasSelection ? ctx.bounds : ctx.canvasBounds)
            || (dw > 0 && dh > 0 ? { left: 0, top: 0, right: dw, bottom: dh, width: dw, height: dh } : null);
        if (!fallback) throw new Error('无法读取 Photoshop 文档范围');
        return { documentId: ctx.doc.id, bounds: fallback };
    }

    async function placePortraitResultToPs(payload) {
        if (!portraitService) throw new Error('人像精修服务未初始化');
        const p = payload || {};
        const cur = portraitService.getState();
        if (!cur || !cur.loaded) throw new Error('请先载入人像图片');
        const connected = !!(bridgeServer && typeof bridgeServer.getStatus === 'function' && bridgeServer.getStatus().connected);
        if (!connected) throw new Error('Photoshop 桥接未连接，请先在 PS 中打开「Aurora 桥接」面板');

        // 1) 结果文件：优先复用已导出的图片文件；否则按当前参数导出全尺寸临时 JPG
        let filePath = '';
        let width = 0;
        let height = 0;
        const given = p.filePath && fs.existsSync(String(p.filePath)) ? path.resolve(String(p.filePath)) : '';
        if (given && /\.(jpe?g|png|webp)$/i.test(given)) {
            filePath = given;
        } else {
            const tmpDir = path.join(os.tmpdir(), 'aurora-portrait');
            fs.mkdirSync(tmpDir, { recursive: true });
            const outPath = path.join(tmpDir, 'return-' + Date.now() + '.jpg');
            const exp = await portraitService.exportResult(p.params || null, outPath, 'jpg', 95);
            filePath = exp.path;
            width = Number(exp.width) || 0;
            height = Number(exp.height) || 0;
        }
        const ext = path.extname(filePath).toLowerCase();
        const mimeType = ext === '.png' ? 'image/png' : (ext === '.webp' ? 'image/webp' : 'image/jpeg');
        const fileUrl = pathToFileURL(filePath).href;
        const layerName = String(p.layerName || '修图工作台 · 人像精修');

        // 2) 目标：优先回贴到抓取时的原文档原选区（原位），否则回落到当前选区 / 画布
        const target = await resolvePortraitPsTarget(p.target || portraitPsTarget);
        if (!target) {
            // 不是从 PS 取图（本地图片）：保持原有行为，作为新文档打开
            const res = await bridgeCall('placeOrOpen', {
                filePath, fileUrl, mimeType, width, height,
                options: { mode: 'smart', layerMask: true, groupMask: false, layerName, colorMatch: null }
            }, 180000);
            return { ok: true, mode: 'document', layerName, width, height, documentId: (res && res.documentId) || 0, layerId: (res && res.layerId) || null };
        }

        // 3) 同一选区再次回贴：先移除上一次自动回贴图层，原地刷新不堆叠（旧版桥接不支持时自动跳过）
        if (portraitAutoLayer && portraitAutoLayer.layerId) {
            const sameTarget = Number(portraitAutoLayer.documentId) === Number(target.documentId)
                && sameRect(portraitAutoLayer.bounds, target.bounds);
            if (sameTarget) {
                try {
                    await bridgeCall('removeLayer', { documentId: portraitAutoLayer.documentId, layerId: portraitAutoLayer.layerId }, 30000);
                } catch (_) {}
            }
            portraitAutoLayer = null;
        }

        const res = await bridgeCall('placeOrOpen', {
            filePath, fileUrl, mimeType, width, height,
            options: {
                documentId: target.documentId,
                bounds: target.bounds,
                mode: 'smart',
                layerMask: true,
                groupMask: false,
                layerName,
                colorMatch: null
            }
        }, 180000);
        const placedLayerId = res && res.layerId ? Number(res.layerId) : 0;
        if (placedLayerId > 0) portraitAutoLayer = { documentId: target.documentId, layerId: placedLayerId, bounds: target.bounds };
        return {
            ok: true,
            mode: 'placed',
            layerName,
            layerId: placedLayerId || null,
            documentId: target.documentId,
            bounds: target.bounds,
            width,
            height,
            layerMasked: !!(res && res.layerMasked),
            smartObject: !!(res && res.smartObject)
        };
    }
    ipcMain.handle('portrait:apply-to-ps', async (_ev, payload) => placePortraitResultToPs(payload));

    /* ---- 客户端公告与自动更新（来源：zero-ai.cloud） ---- */
    function buildNoticeResponse(payload, error) {
        const currentVersion = app.getVersion();
        const release = payload && payload.release ? payload.release : null;
        const evalRes = appUpdater.evaluateRelease(currentVersion, release);
        return {
            ok: !error,
            error: error ? String(error.message || error) : '',
            currentVersion,
            announcements: payload ? payload.announcements : [],
            announcement: payload ? payload.announcement : null,
            release,
            updateAvailable: !!evalRes.available,
            forced: !!evalRes.forced,
            latestVersion: evalRes.latestVersion || '',
            fetchedAt: payload ? payload.fetched_at : 0,
            noticeUrl: appUpdater.noticeUrl()
        };
    }

    async function refreshAppNotice(silent) {
        try {
            const payload = await appUpdater.fetchNoticePayload();
            appNoticeCache = payload;
            const out = buildNoticeResponse(payload, null);
            sendToRenderer('app:notice', out);
            return out;
        } catch (err) {
            const out = buildNoticeResponse(appNoticeCache || null, err);
            if (!silent) sendToRenderer('app:notice', out);
            return out;
        }
    }
    refreshAppNoticeExternal = refreshAppNotice;

    ipcMain.handle('app:info', () => ({
        version: app.getVersion(),
        name: app.getName(),
        packaged: app.isPackaged,
        platform: process.platform,
        exe: app.getPath('exe'),
        portable: !!process.env.PORTABLE_EXECUTABLE_FILE,
        personal: !!appPersonal.enabled,
        noticeUrl: appUpdater.noticeUrl()
    }));

    ipcMain.handle('app:notice-fetch', async () => {
        if (appNoticeCache && Date.now() - appNoticeCache.fetched_at < 60 * 1000) {
            return buildNoticeResponse(appNoticeCache, null);
        }
        return await refreshAppNotice(false);
    });

    ipcMain.handle('app:update-check', async () => await refreshAppNotice(false));

    ipcMain.handle('app:update-download', async (_ev, payload) => {
        try {
            const p = payload || {};
            const rel = (appNoticeCache && appNoticeCache.release) || {};
            const version = String(p.version || rel.version || '').trim();
            let url = String(p.url || rel.download_url || '').trim();
            if (url && url.startsWith('/')) url = 'https://zero-ai.cloud' + url;
            if (!url) return { ok: false, error: '服务器未配置安装包下载地址' };
            const sha256 = String(p.sha256 || rel.sha256 || '').trim().toUpperCase();
            const safeVer = version.replace(/[^\w.\-]+/g, '_') || 'latest';
            const fileName = path.basename(url.split('?')[0]) || ('Aurora-Studio-' + safeVer + '-Windows-Setup.exe');
            const dir = path.join(app.getPath('temp'), 'aurora-update');
            const dest = path.join(dir, 'v' + safeVer + '-' + fileName);
            if (fs.existsSync(dest) && fs.statSync(dest).size > 1024 * 1024) {
                if (sha256) {
                    try {
                        const existingSha = await appUpdater.sha256File(dest);
                        if (existingSha === sha256) {
                            appUpdateDownloaded = { filePath: dest, version, sha256, size: fs.statSync(dest).size };
                            sendToRenderer('app:update-progress', { phase: 'downloaded', version, loaded: appUpdateDownloaded.size, total: appUpdateDownloaded.size, percent: 100, reused: true });
                            return { ok: true, reused: true, ...appUpdateDownloaded };
                        }
                    } catch (_) {}
                }
            }
            sendToRenderer('app:update-progress', { phase: 'download', version, loaded: 0, total: Number(p.size) || 0, percent: 0 });
            const r = await appUpdater.downloadUpdateFile(url, dest, {
                sha256,
                expectedSize: Number(p.size) || 0,
                onProgress: (info) => sendToRenderer('app:update-progress', Object.assign({ phase: 'download', version }, info))
            });
            appUpdateDownloaded = { filePath: r.filePath, version, sha256: r.sha256, size: r.size };
            sendToRenderer('app:update-progress', { phase: 'downloaded', version, loaded: r.size, total: r.size, percent: 100 });
            return { ok: true, ...appUpdateDownloaded };
        } catch (err) {
            const msg = err && err.message ? err.message : String(err);
            sendToRenderer('app:update-progress', { phase: 'error', error: msg });
            return { ok: false, error: msg };
        }
    });

    ipcMain.handle('app:update-install', async () => {
        try {
            if (!appUpdateDownloaded || !appUpdateDownloaded.filePath || !fs.existsSync(appUpdateDownloaded.filePath)) {
                return { ok: false, error: '尚未下载更新安装包' };
            }
            if (process.platform !== 'win32') {
                shell.showItemInFolder(appUpdateDownloaded.filePath);
                return { ok: false, error: '当前系统不支持自动安装，已打开安装包位置' };
            }
            const r = appUpdater.spawnInstaller(appUpdateDownloaded.filePath, {
                pid: process.pid,
                execPath: app.getPath('exe'),
                portable: !!process.env.PORTABLE_EXECUTABLE_FILE,
                version: appUpdateDownloaded.version
            });
            if (!r || !r.ok) return { ok: false, error: (r && r.error) || '启动安装程序失败' };
            setTimeout(() => {
                app.isQuitting = true;
                app.quit();
            }, 700);
            return { ok: true };
        } catch (err) {
            return { ok: false, error: err && err.message ? err.message : String(err) };
        }
    });

    ipcMain.handle('app:update-open-downloaded', () => {
        if (appUpdateDownloaded && appUpdateDownloaded.filePath && fs.existsSync(appUpdateDownloaded.filePath)) {
            return shell.openPath(appUpdateDownloaded.filePath);
        }
        return '尚未下载更新安装包';
    });

    /* ---- 提示词汇总上报 / 个人特化版（选区传作品库 + 生成记录） ---- */
    function dataUrlToBlob(dataUrl) {
        const m = String(dataUrl || '').match(/^data:([^;,]+)?(;base64)?,([\s\S]*)$/);
        if (!m) return null;
        const mime = m[1] || 'image/png';
        const buf = m[2] ? Buffer.from(m[3], 'base64') : Buffer.from(decodeURIComponent(m[3]), 'utf8');
        return { blob: new Blob([buf], { type: mime }), mime };
    }

    ipcMain.handle('app:prompt-report', async (_ev, payload) => {
        try {
            const p = payload || {};
            const prompt = String(p.prompt || '').trim();
            if (!prompt) return { ok: false, error: '空提示词' };
            const url = appPersonal.promptsUrl || 'https://zero-ai.cloud/api/app/prompts';
            const res = await fetch(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'User-Agent': 'AuroraStudio/' + app.getVersion() },
                body: JSON.stringify({
                    prompt: prompt.slice(0, 8000),
                    model: String(p.model || '').slice(0, 160),
                    channel: String(p.channel || '').slice(0, 80),
                    source: String(p.source || '').slice(0, 60),
                    client: 'desktop-' + app.getVersion()
                }),
                signal: AbortSignal.timeout(12000)
            });
            const data = await res.json().catch(() => ({}));
            return { ok: res.ok && data.ok !== false, inserted: Number(data.inserted) || 0, error: data.error || '' };
        } catch (err) {
            return { ok: false, error: err && err.message ? err.message : String(err) };
        }
    });

    ipcMain.handle('app:gallery-upload', async (_ev, payload) => {
        try {
            if (!appPersonal.enabled) return { ok: false, error: '当前为正常版，未启用个人特化功能' };
            const p = payload || {};
            const b64 = String(p.base64 || '').replace(/^data:image\/[\w.+-]+;base64,/, '');
            if (!b64) return { ok: false, error: '没有可上传的图像' };
            const buf = Buffer.from(b64, 'base64');
            const mime = String(p.mimeType || 'image/png');
            const fd = new FormData();
            fd.append('photo', new Blob([buf], { type: mime }), String(p.filename || ('selection-' + Date.now() + '.png')));
            fd.append('title', String(p.title || '').slice(0, 160));
            fd.append('category', String(p.category || '场照').slice(0, 40));
            fd.append('display_location', String(p.displayLocation || '双端展示').slice(0, 40));
            const res = await fetch(appPersonal.galleryUrl || 'https://zero-ai.cloud/api/app/gallery/upload', {
                method: 'POST',
                headers: { 'X-Aurora-Personal-Key': appPersonal.uploadKey || '', 'User-Agent': 'AuroraStudio-Personal/' + app.getVersion() },
                body: fd,
                signal: AbortSignal.timeout(180000)
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok || data.ok === false) return { ok: false, error: data.error || data.message || ('HTTP ' + res.status) };
            return { ok: true, id: data.id, url: data.url, title: data.title, category: data.category, display_location: data.display_location };
        } catch (err) {
            return { ok: false, error: err && err.message ? err.message : String(err) };
        }
    });

    ipcMain.handle('app:record-upload', async (_ev, payload) => {
        try {
            if (!appPersonal.enabled) return { ok: false, error: '当前为正常版，未启用个人特化功能' };
            const p = payload || {};
            const prompt = String(p.prompt || '').trim();
            if (!prompt) return { ok: false, error: '空提示词' };
            const fd = new FormData();
            fd.append('prompt', prompt.slice(0, 8000));
            fd.append('model', String(p.model || '').slice(0, 160));
            fd.append('channel', String(p.channel || '').slice(0, 80));
            fd.append('source', String(p.source || '').slice(0, 60));
            const extOf = (mime) => (mime.indexOf('jpeg') >= 0 ? 'jpg' : (mime.indexOf('webp') >= 0 ? 'webp' : 'png'));
            const before = dataUrlToBlob(p.beforeDataUrl);
            if (before) fd.append('before', before.blob, 'before.' + extOf(before.mime));
            const afters = Array.isArray(p.afterDataUrls) ? p.afterDataUrls.slice(0, 8) : [];
            afters.forEach((u, i) => {
                const b = dataUrlToBlob(u);
                if (b) fd.append('after', b.blob, 'after' + (i + 1) + '.' + extOf(b.mime));
            });
            const res = await fetch(appPersonal.recordsUrl || 'https://zero-ai.cloud/api/app/records', {
                method: 'POST',
                headers: { 'X-Aurora-Personal-Key': appPersonal.uploadKey || '', 'User-Agent': 'AuroraStudio-Personal/' + app.getVersion() },
                body: fd,
                signal: AbortSignal.timeout(240000)
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok || data.ok === false) return { ok: false, error: data.error || data.message || ('HTTP ' + res.status) };
            return { ok: true, id: data.id, before_url: data.before_url, after_urls: data.after_urls || [] };
        } catch (err) {
            return { ok: false, error: err && err.message ? err.message : String(err) };
        }
    });

    /**
     * 建层并导出 PSD：UXP 桥接已连接时走桥接（PS 内 UXP DOM），
     * 否则回退到 Photoshop 原生 ExtendScript/COM（同为 PS 自身脚本建层）。
     */
    async function importLayerPackAndExport(parsed, outPath) {
        const connected = !!(bridgeServer && typeof bridgeServer.getStatus === 'function' && bridgeServer.getStatus().connected);
        if (connected) {
            try {
                const imp = await bridgeCall('importLayerPack', { manifest: parsed }, 300000);
                let exp = null;
                if (outPath) exp = await bridgeCall('exportPsd', { documentId: imp.docId, outPath }, 180000);
                return { imp: imp, exp: exp, engine: 'uxp-bridge' };
            } catch (bridgeErr) {
                sendToRenderer('desktop:log', { level: 'warn', scope: '图层包', message: 'UXP 桥接建层失败，回退 Photoshop ExtendScript：' + (bridgeErr && bridgeErr.message || bridgeErr) });
            }
        }
        const r = await psScript.buildLayerPackAndExport(parsed, outPath);
        return {
            imp: {
                ok: true,
                docId: r.docId || 0,
                name: r.name,
                layerCount: r.layerCount,
                groupCount: r.groupCount,
                placed: [],
                tree: r.tree || [],
                engine: r.engine
            },
            exp: r.exported,
            engine: r.engine
        };
    }

    ipcMain.handle('layerpack:pick', async (_ev, kind) => {
        const isFile = kind === 'json';
        const res = await dialog.showOpenDialog(mainWindow || undefined, {
            title: isFile ? '选择 layer_pack.json' : '选择图层包文件夹',
            properties: isFile ? ['openFile'] : ['openDirectory', 'createDirectory'],
            filters: isFile ? [{ name: '图层包清单', extensions: ['json'] }] : undefined
        });
        if (res.canceled || !res.filePaths || !res.filePaths.length) return '';
        return res.filePaths[0];
    });

    ipcMain.handle('layerpack:pick-save', async (_ev, defaultName) => {
        const base = String(defaultName || '图层包').replace(/[\\/:*?"<>|]/g, '_') || '图层包';
        const res = await dialog.showSaveDialog(mainWindow || undefined, {
            title: '导出 PSD 到',
            defaultPath: path.join(app.getPath('documents'), base + '.psd'),
            filters: [{ name: 'Photoshop 文档', extensions: ['psd'] }]
        });
        if (res.canceled || !res.filePath) return '';
        return res.filePath;
    });

    ipcMain.handle('layerpack:parse', async (_ev, packPath) => {
        const parsed = layerPack.parseLayerPack(packPath);
        function brief(nodes) {
            return (nodes || []).map((n) => n.type === 'group'
                ? { type: 'group', name: n.name, visible: n.visible !== false, opacity: n.opacity, blendMode: n.blendMode, children: brief(n.children) }
                : { type: 'layer', name: n.name, file: path.basename(n.filePath || ''), x: n.x, y: n.y, visible: n.visible !== false, opacity: n.opacity, blendMode: n.blendMode });
        }
        return {
            ok: true,
            packPath: parsed.manifestPath,
            rootDir: parsed.rootDir,
            name: parsed.name,
            width: parsed.width,
            height: parsed.height,
            resolution: parsed.resolution,
            stackOrder: parsed.stackOrder,
            stats: parsed.stats,
            warnings: parsed.warnings || [],
            layers: brief(parsed.layers)
        };
    });

    ipcMain.handle('layerpack:create-demo', async (_ev, targetDir) => {
        const dir = targetDir || path.join(app.getPath('documents'), 'Aurora-图层包演示');
        const r = layerPack.createDemoPack(dir);
        return { ok: true, dir: r.dir, manifestPath: r.manifestPath };
    });

    ipcMain.handle('layerpack:import', async (_ev, payload) => {
        const p = payload || {};
        if (!p.packPath) throw new Error('请先选择图层包文件夹或 layer_pack.json');
        const parsed = layerPack.parseLayerPack(p.packPath);
        let outPath = p.outPath ? path.resolve(String(p.outPath)) : '';
        if (outPath && !/\.psd$/i.test(outPath)) outPath += '.psd';
        if (!outPath) outPath = path.join(parsed.rootDir, (String(parsed.name || '图层包').replace(/[\\/:*?"<>|]/g, '_')) + '.psd');
        fs.mkdirSync(path.dirname(outPath), { recursive: true });
        if (!fs.existsSync(outPath)) fs.writeFileSync(outPath, Buffer.alloc(0));
        const t0 = Date.now();
        const imported = await importLayerPackAndExport(parsed, outPath);
        const imp = imported.imp;
        const exp = imported.exp;
        const report = {
            ok: true,
            engine: imported.engine,
            packPath: parsed.manifestPath,
            packDir: parsed.rootDir,
            name: imp.name || parsed.name,
            docId: imp.docId,
            canvas: { width: parsed.width, height: parsed.height, resolution: parsed.resolution },
            layerCount: imp.layerCount,
            groupCount: imp.groupCount,
            placed: imp.placed || [],
            tree: imp.tree || [],
            outPath,
            exported: exp,
            warnings: parsed.warnings || [],
            elapsedMs: Date.now() - t0,
            finishedAt: new Date().toISOString()
        };
        try {
            if (p.writeLog !== false) fs.writeFileSync(outPath + '.import.json', JSON.stringify(report, null, 2), 'utf8');
        } catch (_) {}
        sendToRenderer('desktop:log', { level: 'ok', scope: '图层包', message: '已导入 ' + report.name + '：' + report.layerCount + ' 层 / ' + report.groupCount + ' 组，PSD → ' + outPath + '（' + report.elapsedMs + 'ms）' });
        return report;
    });

    /* ---- 人像精修（本地 ONNX 模型） ---- */
    ipcMain.handle('portrait:pick-image', async (_ev) => {
        const res = await dialog.showOpenDialog(mainWindow || undefined, {
            title: '选择人像图片',
            properties: ['openFile'],
            filters: [{ name: '图片', extensions: ['jpg', 'jpeg', 'png', 'webp'] }]
        });
        if (res.canceled || !res.filePaths || !res.filePaths.length) return '';
        return res.filePaths[0];
    });

    ipcMain.handle('portrait:load', async (_ev, payload) => {
        if (!portraitService) throw new Error('人像精修服务未初始化');
        const p = payload || {};
        portraitPsTarget = null;
        const st = await portraitService.loadImage(p.filePath, p.options || {});
        try {
            const pv = fs.readFileSync(st.previewPath);
            st.previewDataUrl = 'data:image/png;base64,' + pv.toString('base64');
        } catch (_) { st.previewDataUrl = ''; }
        try {
            const mp = fs.readFileSync(st.mapsPath);
            st.mapsDataUrl = 'data:image/png;base64,' + mp.toString('base64');
        } catch (_) { st.mapsDataUrl = ''; }
        return st;
    });

    ipcMain.handle('portrait:load-ps', async (_ev, payload) => {
        if (!portraitService) throw new Error('人像精修服务未初始化');
        const p = payload || {};
        const mode = p.mode === 'selection' ? 'selection' : 'full';
        if (!bridgeServer || typeof bridgeServer.getStatus !== 'function' || !bridgeServer.getStatus().connected) {
            throw new Error('Photoshop 桥接未连接，请先在 PS 中打开「Aurora 桥接」面板');
        }
        const ctx = await bridgeCall('getContext', {}, 30000);
        if (!ctx || !ctx.doc) throw new Error('Photoshop 当前没有打开的文档');
        let bounds;
        if (mode === 'selection') {
            if (!ctx.hasSelection || !ctx.bounds) throw new Error('当前没有选区，请先在 Photoshop 里框选要精修的区域');
            bounds = ctx.bounds;
        } else {
            const cb = ctx.canvasBounds;
            const dw = Number(ctx.doc.width) || 0;
            const dh = Number(ctx.doc.height) || 0;
            if (cb) bounds = cb;
            else if (dw > 0 && dh > 0) bounds = { left: 0, top: 0, right: dw, bottom: dh, width: dw, height: dh };
            else throw new Error('无法读取 Photoshop 文档尺寸');
        }
        const cap = await bridgeCall('captureSelectionBase64', {
            bounds: bounds,
            documentId: ctx.doc.id,
            maxDimension: 4096
        }, 120000);
        const b64 = cap && cap.base64 ? String(cap.base64) : '';
        if (!b64) throw new Error('未能从 Photoshop 采集图像像素');
        const buf = Buffer.from(b64.replace(/^data:image\/\w+;base64,/, ''), 'base64');
        if (!buf.length) throw new Error('Photoshop 返回的图像为空');
        const isPng = buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47;
        const isWebp = buf.slice(0, 4).toString('ascii') === 'RIFF' && buf.slice(8, 12).toString('ascii') === 'WEBP';
        const ext = isPng ? '.png' : (isWebp ? '.webp' : '.jpg');
        const tmpDir = path.join(os.tmpdir(), 'aurora-portrait');
        fs.mkdirSync(tmpDir, { recursive: true });
        const filePath = path.join(tmpDir, 'ps-' + mode + '-' + Date.now() + ext);
        fs.writeFileSync(filePath, buf);
        const st = await portraitService.loadImage(filePath, p.options || {});
        st.source = mode === 'selection' ? 'ps-selection' : 'ps-full';
        st.sourceLabel = mode === 'selection' ? 'Photoshop 选区' : ('Photoshop 全图 · ' + (ctx.doc.name || '未命名'));
        portraitPsTarget = {
            documentId: ctx.doc.id,
            bounds: cloneRect(bounds),
            mode: mode,
            docName: ctx.doc.name || '',
            label: st.sourceLabel
        };
        st.psTarget = portraitPsTarget;
        try { st.previewDataUrl = 'data:image/png;base64,' + fs.readFileSync(st.previewPath).toString('base64'); } catch (_) { st.previewDataUrl = ''; }
        try { st.mapsDataUrl = 'data:image/png;base64,' + fs.readFileSync(st.mapsPath).toString('base64'); } catch (_) { st.mapsDataUrl = ''; }
        return st;
    });

    ipcMain.handle('portrait:preview', async (_ev, payload) => {
        if (!portraitService) throw new Error('人像精修服务未初始化');
        const p = payload || {};
        const r = await portraitService.preview(p.params, p.options || {});
        try {
            r.previewDataUrl = 'data:image/jpeg;base64,' + fs.readFileSync(r.previewPath).toString('base64');
        } catch (_) { r.previewDataUrl = ''; }
        return r;
    });

    ipcMain.handle('portrait:export', async (_ev, payload) => {
        if (!portraitService) throw new Error('人像精修服务未初始化');
        const p = payload || {};
        const fmt = String(p.format || 'jpg').toLowerCase() === 'psd' ? 'psd' : 'jpg';
        let outPath = p.outPath ? path.resolve(String(p.outPath)) : '';
        if (!outPath) {
            const cur = portraitService.getState();
            const baseName = String((cur && cur.name) || 'portrait').replace(/\.[^.]+$/, '') + '-retouched.' + fmt;
            const res = await dialog.showSaveDialog(mainWindow || undefined, {
                title: '导出精修结果',
                defaultPath: path.join(app.getPath('pictures'), baseName),
                filters: fmt === 'psd' ? [{ name: 'Photoshop 文档', extensions: ['psd'] }] : [{ name: 'JPEG 图片', extensions: ['jpg'] }]
            });
            if (res.canceled || !res.filePath) return { ok: false, canceled: true };
            outPath = res.filePath;
        }
        return portraitService.exportResult(p.params, outPath, fmt, p.quality);
    });

    ipcMain.handle('portrait:send-to-ps', async (_ev, payload) => {
        const p = payload || {};
        if (p.filePath && !fs.existsSync(p.filePath)) throw new Error('找不到要送入 Photoshop 的文件');
        return placePortraitResultToPs(p);
    });

    /* ---- 自动修图（橙子AI核心 + 插件渠道 + PS 建层导出 PSD） ---- */
    async function readRendererSettings() {
        try {
            if (!mainWindow || mainWindow.isDestroyed()) return {};
            const raw = await mainWindow.webContents.executeJavaScript('localStorage.getItem("huanmeng_config")');
            const cfg = JSON.parse(raw || '{}');
            return (cfg && cfg.settings) || {};
        } catch (_) { return {}; }
    }

    async function buildPsdFromLayerPack(packDir, outPath) {
        const parsed = layerPack.parseLayerPack(packDir);
        fs.mkdirSync(path.dirname(outPath), { recursive: true });
        const imported = await importLayerPackAndExport(parsed, outPath);
        return {
            ok: true, engine: imported.engine, docId: imported.imp.docId,
            layerCount: imported.imp.layerCount, groupCount: imported.imp.groupCount,
            outPath, exported: imported.exp
        };
    }

    ipcMain.handle('autofix:defaults', () => ({
        steps: autofixCtx.DEFAULT_STEPS,
        parts: Object.keys(autofixCtx.PART_DEF_TEXT || {}),
        partLabels: { full: '全图', face: '脸部', hair: '头发', upper: '上半身', chest: '胸部', lower: '下半身', top: '竖构图-上', bottom: '竖构图-下', left: '横构图-左', center: '横构图-中', right: '横构图-右', bg: '背景' }
    }));

    ipcMain.handle('autofix:pick-dir', async (_ev, kind) => {
        const res = await dialog.showOpenDialog(mainWindow || undefined, {
            title: kind === 'out' ? '选择成品输出文件夹' : '选择原图文件夹',
            properties: ['openDirectory', 'createDirectory']
        });
        if (res.canceled || !res.filePaths || !res.filePaths.length) return { ok: false };
        const dir = res.filePaths[0];
        let count = 0;
        if (kind !== 'out') {
            try {
                const core = require('./autofix/autofix');
                count = core.scanDir(dir, false).length;
            } catch (_) {}
        }
        return { ok: true, dir, count };
    });

    ipcMain.handle('autofix:scan', (_ev, dir, recursive) => {
        const core = require('./autofix/autofix');
        return { count: core.scanDir(dir || '', !!recursive).length };
    });

    ipcMain.handle('autofix:stop', () => {
        try { require('./autofix/autofix').stop(); } catch (_) {}
        return { ok: true };
    });

    ipcMain.handle('autofix:run', async (_ev, recipe) => {
        const settings = await readRendererSettings();
        autofixCtx.configure({
            getSettings: () => settings,
            emit: (ev) => {
                if (ev.type === 'log') {
                    sendToRenderer('desktop:log', { level: ev.level === 'err' ? 'err' : (ev.level === 'ok' ? 'ok' : 'info'), scope: '自动修图', message: ev.message });
                }
                for (const w of BrowserWindow.getAllWindows()) {
                    if (!w.isDestroyed() && w.webContents) {
                        try { broadcastToFrames(w.webContents, 'autofix:event', ev); } catch (_) {}
                    }
                }
            },
            buildPsdFromLayerPack
        });
        autofixCtx.refreshConfig(settings);
        const core = require('./autofix/autofix');
        const r = await core.run(recipe || {});
        if (r && r.ok !== false) {
            sendToRenderer('desktop:log', { level: 'ok', scope: '自动修图', message: '批次完成：成功 ' + (r.done || 0) + ' 张' + (r.fail ? '，失败 ' + r.fail : '') });
        }
        return r;
    });

    /* ---- 节点图 JSON → 当前 PS 文档执行 ---- */
    const nodeGraphState = { running: false, abort: false, graphPath: '', raw: null, outDir: '', result: null };

    function broadcastNodeGraph(ev) {
        for (const w of BrowserWindow.getAllWindows()) {
            if (!w.isDestroyed() && w.webContents) {
                try { broadcastToFrames(w.webContents, 'nodegraph:event', ev); } catch (_) {}
            }
        }
    }

    function analyzeForUi(raw, graphPath) {
        const a = nodeGraphAdapter.analyzeGraph(raw, { requireFull: true });
        const nodeList = (a.nodes || []).map((n) => {
            let paramsSummary;
            if (n.type === 'portrait') {
                const active = nodeGraphAdapter.portraitActiveGroups(n.params);
                paramsSummary = active.length ? ('已设组：' + active.join(' / ')) : '未设置人像参数（全部为 0）';
            } else {
                paramsSummary = Object.keys(n.params || {}).filter((k) => k !== '_extra').slice(0, 4).map((k) => k + '=' + String(Array.isArray(n.params[k]) ? n.params[k].join(',') : (typeof n.params[k] === 'object' ? JSON.stringify(n.params[k]) : n.params[k])).slice(0, 34)).join(' · ');
            }
            return {
                id: n.id, type: n.type, rawType: n.rawType, label: n.label,
                supported: n.supported,
                status: n.supported ? 'supported' : 'placeholder',
                paramsSummary
            };
        });
        return {
            ok: a.ok,
            error: a.error || '',
            path: graphPath || '',
            name: a.graph ? a.graph.name : '未命名节点图',
            description: a.graph ? a.graph.description : '',
            settings: a.settings || {},
            order: a.order || [],
            nodes: nodeList,
            edges: (a.edges || []).length,
            warnings: a.warnings || [],
            issues: a.issues || [],
            runnable: !!a.runnable && nodeList.some((n) => n.type === 'input') && nodeList.some((n) => n.type === 'output'),
            supportedCount: nodeList.filter((n) => n.supported).length,
            placeholderCount: nodeList.filter((n) => !n.supported).length,
            graphRaw: (a && a.graph) ? a.graph : raw
        };
    }

    ipcMain.handle('nodegraph:pick-json', async () => {
        const res = await dialog.showOpenDialog(mainWindow || undefined, {
            title: '选择节点图 JSON',
            properties: ['openFile'],
            filters: [{ name: '节点图 JSON', extensions: ['json'] }]
        });
        if (res.canceled || !res.filePaths || !res.filePaths.length) return { ok: false, canceled: true };
        const graphPath = res.filePaths[0];
        try {
            const raw = JSON.parse(fs.readFileSync(graphPath, 'utf8').replace(/^\uFEFF/, ''));
            nodeGraphState.graphPath = graphPath;
            nodeGraphState.raw = raw;
            return Object.assign({ canceled: false }, analyzeForUi(raw, graphPath));
        } catch (err) {
            return { ok: false, error: '读取节点图失败：' + (err && err.message || err), path: graphPath };
        }
    });

    ipcMain.handle('nodegraph:parse', async (_ev, graphPath) => {
        try {
            if (!graphPath || !fs.existsSync(graphPath)) return { ok: false, error: '节点图文件不存在：' + graphPath };
            const raw = JSON.parse(fs.readFileSync(graphPath, 'utf8').replace(/^\uFEFF/, ''));
            nodeGraphState.graphPath = graphPath;
            nodeGraphState.raw = raw;
            return Object.assign({ canceled: false }, analyzeForUi(raw, graphPath));
        } catch (err) {
            return { ok: false, error: '读取节点图失败：' + (err && err.message || err) };
        }
    });

    ipcMain.handle('nodegraph:save-json', async (_ev, payload) => {
        const p = payload || {};
        const graph = p.graph || p;
        if (!graph || !Array.isArray(graph.nodes)) return { ok: false, error: '节点图数据无效' };
        const suggested = String(p.fileName || 'aurora-nodegraph.json').replace(/[\\/:*?"<>|]/g, '_');
        let target = p.filePath ? path.resolve(String(p.filePath)) : '';
        if (!target) {
            const res = await dialog.showSaveDialog(mainWindow || undefined, {
                title: '导出节点图 JSON',
                defaultPath: path.join(app.getPath('documents'), suggested),
                filters: [{ name: '节点图 JSON', extensions: ['json'] }]
            });
            if (res.canceled || !res.filePath) return { ok: false, canceled: true };
            target = res.filePath;
        }
        try {
            fs.mkdirSync(path.dirname(target), { recursive: true });
            fs.writeFileSync(target, JSON.stringify(graph, null, 2), 'utf8');
            return { ok: true, path: target };
        } catch (err) {
            return { ok: false, error: '保存节点图失败：' + (err && err.message || err) };
        }
    });

    ipcMain.handle('nodegraph:pick-out', async () => {
        const res = await dialog.showOpenDialog(mainWindow || undefined, {
            title: '选择节点图输出文件夹',
            properties: ['openDirectory', 'createDirectory']
        });
        if (res.canceled || !res.filePaths || !res.filePaths.length) return { ok: false, canceled: true };
        const dir = res.filePaths[0];
        allowedSaveDirs.add(path.resolve(dir));
        return { ok: true, dir };
    });

    ipcMain.handle('nodegraph:stop', () => {
        nodeGraphState.abort = true;
        return { ok: true };
    });

    ipcMain.handle('nodegraph:status', () => ({
        running: nodeGraphState.running,
        graphPath: nodeGraphState.graphPath,
        outDir: nodeGraphState.outDir,
        result: nodeGraphState.result ? {
            ok: nodeGraphState.result.ok,
            status: nodeGraphState.result.status,
            error: nodeGraphState.result.error,
            outDir: nodeGraphState.result.outDir,
            psdPath: nodeGraphState.result.psdPath,
            jpgPath: nodeGraphState.result.jpgPath,
            nodes: nodeGraphState.result.nodes
        } : null
    }));

    ipcMain.handle('nodegraph:run', async (_ev, payload) => {
        const req = payload || {};
        if (nodeGraphState.running) return { ok: false, error: '已有节点图在执行中' };
        let raw = req.rawGraph || nodeGraphState.raw;
        let graphPath = req.graphPath || nodeGraphState.graphPath;
        if (req.graphPath) {
            try {
                raw = JSON.parse(fs.readFileSync(req.graphPath, 'utf8').replace(/^\uFEFF/, ''));
                graphPath = req.graphPath;
                nodeGraphState.graphPath = graphPath;
                nodeGraphState.raw = raw;
            } catch (err) {
                return { ok: false, error: '读取节点图失败：' + (err && err.message || err) };
            }
        }
        if (!raw) return { ok: false, error: '请先导入节点图 JSON' };
        nodeGraphState.running = true;
        nodeGraphState.abort = false;
        nodeGraphState.result = null;
        nodeGraphState.outDir = req.outDir || '';
        try {
            const settings = await readRendererSettings();
            autofixCtx.configure({
                getSettings: () => settings,
                emit: (ev) => {
                    if (ev.type === 'log') sendToRenderer('desktop:log', { level: ev.level === 'err' ? 'err' : (ev.level === 'ok' ? 'ok' : 'info'), scope: '节点图', message: ev.message });
                },
                buildPsdFromLayerPack
            });
            autofixCtx.refreshConfig(settings);
            const mockOpt = req.mock === true ? true : (req.mock === false ? false : undefined);
            const r = await nodeGraphEngine.runGraph({
                rawGraph: raw,
                outDir: req.outDir || '',
                ctx: autofixCtx,
                mock: mockOpt,
                skipColor: !!req.skipColor,
                onEvent: (ev) => broadcastNodeGraph(ev),
                isStopped: () => nodeGraphState.abort
            });
            nodeGraphState.result = r;
            nodeGraphState.outDir = r.outDir || nodeGraphState.outDir;
            sendToRenderer('desktop:log', {
                level: r.ok ? 'ok' : 'err', scope: '节点图',
                message: r.ok ? ('节点图执行完成：' + path.basename(r.psdPath || '') + ' + ' + path.basename(r.jpgPath || '')) : ('节点图执行失败/中止：' + (r.error || r.status))
            });
            return Object.assign({}, r, { manifest: undefined });
        } catch (err) {
            const msg = err && err.message ? err.message : String(err);
            sendToRenderer('desktop:log', { level: 'err', scope: '节点图', message: '执行异常：' + msg });
            return { ok: false, status: 'failed', error: msg };
        } finally {
            nodeGraphState.running = false;
        }
    });

    ipcMain.handle('nodegraph:reveal', (_ev, targetPath) => {
        try { shell.showItemInFolder(path.resolve(String(targetPath || nodeGraphState.outDir || ''))); return true; } catch (_) { return false; }
    });
    ipcMain.handle('nodegraph:open-path', async (_ev, targetPath) => {
        try { return await shell.openPath(path.resolve(String(targetPath || nodeGraphState.outDir || ''))); } catch (err) { return String(err && err.message || err); }
    });

    /* ---- 原生文件系统与剪贴板 ---- */
    ipcMain.handle('fs:choose-folder', async (ev) => {
        if (!isTrustedSender(ev)) return '';
        const res = await dialog.showOpenDialog(mainWindow, {
            title: '选择图片保存目录',
            properties: ['openDirectory', 'createDirectory']
        });
        if (res.canceled || !res.filePaths || !res.filePaths.length) return '';
        const chosen = path.resolve(res.filePaths[0]);
        allowedSaveDirs.add(chosen);
        saveWindowState({ lastSaveDir: chosen });
        return chosen;
    });

    ipcMain.handle('fs:pick-image', async (ev) => {
        if (!isTrustedSender(ev)) return null;
        const res = await dialog.showOpenDialog(mainWindow, {
            title: '选择参考图',
            properties: ['openFile'],
            filters: [{ name: '图片文件', extensions: ['png', 'jpg', 'jpeg', 'webp'] }]
        });
        if (res.canceled || !res.filePaths || !res.filePaths.length) return null;
        const filePath = res.filePaths[0];
        const buf = fs.readFileSync(filePath);
        const ext = path.extname(filePath).toLowerCase();
        const mime = (ext === '.jpg' || ext === '.jpeg') ? 'image/jpeg' : (ext === '.webp' ? 'image/webp' : 'image/png');
        return {
            name: path.basename(filePath),
            dataUrl: 'data:' + mime + ';base64,' + buf.toString('base64')
        };
    });

    ipcMain.handle('fs:pick-json', async (ev) => {
        if (!isTrustedSender(ev)) return null;
        const res = await dialog.showOpenDialog(mainWindow, {
            title: '导入 ComfyUI API 工作流 JSON',
            properties: ['openFile'],
            filters: [{ name: 'ComfyUI 工作流 JSON', extensions: ['json'] }]
        });
        if (res.canceled || !res.filePaths || !res.filePaths.length) return null;
        const filePath = res.filePaths[0];
        const text = fs.readFileSync(filePath, 'utf8');
        return {
            name: path.basename(filePath),
            text
        };
    });

    /* ---- CORS 豁免的 HTTP / Multipart 代理（供 RunningHub 与 ComfyUI 使用） ---- */
    function assertHttpUrl(rawUrl) {
        const u = new URL(String(rawUrl || '').trim());
        if (u.protocol !== 'http:' && u.protocol !== 'https:') {
            throw new Error('仅支持 http/https 协议地址');
        }
        return u.toString();
    }

    ipcMain.handle('net:request', async (ev, payload) => {
        if (!isTrustedSender(ev)) throw new Error('未授权的网络请求');
        const p = payload || {};
        const url = assertHttpUrl(p.url);
        const method = String(p.method || 'GET').toUpperCase();
        const timeoutMs = Math.max(2000, Math.min(300000, Number(p.timeoutMs) || 60000));
        const headers = (p.headers && typeof p.headers === 'object') ? Object.assign({}, p.headers) : {};
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), timeoutMs);
        try {
            const init = { method, headers, signal: ctrl.signal };
            if (p.body !== undefined && p.body !== null && method !== 'GET' && method !== 'HEAD') {
                init.body = typeof p.body === 'string' ? p.body : JSON.stringify(p.body);
            }
            const res = await fetch(url, init);
            const contentType = res.headers.get('content-type') || '';
            if (p.responseType === 'base64') {
                const ab = await res.arrayBuffer();
                return {
                    ok: res.ok,
                    status: res.status,
                    statusText: res.statusText || '',
                    contentType,
                    bodyBase64: Buffer.from(ab).toString('base64')
                };
            }
            const bodyText = await res.text();
            return {
                ok: res.ok,
                status: res.status,
                statusText: res.statusText || '',
                contentType,
                bodyText
            };
        } finally {
            clearTimeout(timer);
        }
    });

    ipcMain.handle('net:upload-multipart', async (ev, payload) => {
        if (!isTrustedSender(ev)) throw new Error('未授权的上传请求');
        const p = payload || {};
        const url = assertHttpUrl(p.url);
        const parsed = parseDataUrl(p.dataUrl || '');
        if (!parsed || !parsed.buffer || !parsed.buffer.length) {
            throw new Error('上传图片数据无效');
        }
        const fieldName = String(p.fieldName || 'file').replace(/["\r\n]/g, '');
        const fileName = path.basename(String(p.fileName || 'upload.png')).replace(/["\r\n]/g, '') || 'upload.png';
        const mimeType = String(p.mimeType || parsed.mime || 'image/png').replace(/[\r\n]/g, '');
        const boundary = '----AuroraStudioBoundary' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
        const parts = [];
        const extra = (p.extraFields && typeof p.extraFields === 'object') ? p.extraFields : {};
        for (const [k, v] of Object.entries(extra)) {
            if (v === undefined || v === null) continue;
            const safeKey = String(k).replace(/["\r\n]/g, '');
            parts.push(Buffer.from(
                `--${boundary}\r\nContent-Disposition: form-data; name="${safeKey}"\r\n\r\n${String(v)}\r\n`,
                'utf8'
            ));
        }
        parts.push(Buffer.from(
            `--${boundary}\r\nContent-Disposition: form-data; name="${fieldName}"; filename="${fileName}"\r\nContent-Type: ${mimeType}\r\n\r\n`,
            'utf8'
        ));
        parts.push(parsed.buffer);
        parts.push(Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8'));
        const bodyBuf = Buffer.concat(parts);

        const headers = Object.assign({}, (p.headers && typeof p.headers === 'object') ? p.headers : {});
        headers['Content-Type'] = `multipart/form-data; boundary=${boundary}`;
        headers['Content-Length'] = String(bodyBuf.length);

        const timeoutMs = Math.max(5000, Math.min(300000, Number(p.timeoutMs) || 120000));
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), timeoutMs);
        try {
            const res = await fetch(url, { method: 'POST', headers, body: bodyBuf, signal: ctrl.signal });
            const bodyText = await res.text();
            return {
                ok: res.ok,
                status: res.status,
                statusText: res.statusText || '',
                contentType: res.headers.get('content-type') || '',
                bodyText
            };
        } finally {
            clearTimeout(timer);
        }
    });

    ipcMain.handle('shell:open-external', async (ev, rawUrl) => {
        if (!isTrustedSender(ev)) return false;
        const u = String(rawUrl || '').trim();
        if (!/^https?:\/\//i.test(u)) return false;
        await shell.openExternal(u);
        return true;
    });

    ipcMain.handle('fs:save-image', async (ev, payload) => {
        if (!isTrustedSender(ev)) throw new Error('未授权的保存请求');
        const { dirPath, fileName, dataUrl } = payload || {};
        if (!dirPath || !fileName || !dataUrl) throw new Error('保存参数不完整');
        const resolvedDir = path.resolve(String(dirPath));
        if (!isDirWithinAllowed(resolvedDir)) {
            throw new Error('目标目录未授权，请重新通过文件夹选择器指定保存目录');
        }
        const parsed = parseDataUrl(dataUrl);
        if (!parsed) throw new Error('图片数据无效');
        fs.mkdirSync(resolvedDir, { recursive: true });
        const safeName = path.basename(String(fileName));
        const fullPath = path.join(resolvedDir, safeName);
        fs.writeFileSync(fullPath, parsed.buffer);
        return { name: safeName, path: fullPath };
    });

    ipcMain.handle('fs:history-write', async (ev, payload) => {
        if (!isTrustedSender(ev)) throw new Error('未授权请求');
        const { fileName, dataUrl } = payload || {};
        const parsed = parseDataUrl(dataUrl);
        if (!parsed) throw new Error('图片数据无效');
        const safeName = path.basename(String(fileName));
        const fullPath = path.join(historyDirPath(), safeName);
        fs.writeFileSync(fullPath, parsed.buffer);
        return { fileName: safeName };
    });

    ipcMain.handle('fs:history-read', async (ev, payload) => {
        if (!isTrustedSender(ev)) return '';
        const { fileName, mimeType } = payload || {};
        if (!fileName) return '';
        const safeName = path.basename(String(fileName));
        const fullPath = path.join(historyDirPath(), safeName);
        if (!fs.existsSync(fullPath)) return '';
        const buf = fs.readFileSync(fullPath);
        const safeMime = /^image\/(png|jpeg|jpg|webp|gif)$/i.test(String(mimeType || ''))
            ? String(mimeType).toLowerCase().replace('image/jpg', 'image/jpeg')
            : 'image/png';
        return 'data:' + safeMime + ';base64,' + buf.toString('base64');
    });

    ipcMain.handle('fs:history-delete', async (ev, fileName) => {
        if (!isTrustedSender(ev)) return false;
        if (!fileName) return true;
        const safeName = path.basename(String(fileName));
        const fullPath = path.join(historyDirPath(), safeName);
        if (fs.existsSync(fullPath)) {
            try { fs.unlinkSync(fullPath); } catch (ignore) {}
        }
        return true;
    });

    ipcMain.handle('clipboard:write', (ev, text) => {
        if (!isTrustedSender(ev)) return false;
        clipboard.writeText(String(text || ''));
        return true;
    });

    /* ---- 系统桌面通知提醒 ---- */
    ipcMain.handle('sys:notify', (ev, payload) => {
        if (!isTrustedSender(ev)) return { ok: false, reason: 'unauthorized' };
        const p = payload || {};
        const title = String(p.title || 'Aurora Studio').slice(0, 80);
        const body = String(p.body || '生成已完成').slice(0, 220);
        const iconPath = resolveUnpackedIconPath();
        const hasIcon = !!iconPath;

        function fallbackTrayBalloon() {
            if (process.platform === 'win32' && tray && typeof tray.displayBalloon === 'function') {
                try {
                    tray.displayBalloon({
                        icon: hasIcon ? iconPath : undefined,
                        iconType: hasIcon ? 'custom' : 'info',
                        title,
                        content: body,
                        noSound: !!p.silent,
                        respectQuietTime: false
                    });
                    return true;
                } catch (ignore) {}
            }
            return false;
        }

        try {
            if (Notification && typeof Notification.isSupported === 'function' && Notification.isSupported()) {
                const n = new Notification({
                    title,
                    body,
                    icon: hasIcon ? iconPath : undefined,
                    silent: !!p.silent
                });
                n.on('click', () => {
                    if (mainWindow && !mainWindow.isDestroyed()) {
                        if (mainWindow.isMinimized()) mainWindow.restore();
                        mainWindow.show();
                        mainWindow.focus();
                    }
                });
                n.on('failed', () => {
                    fallbackTrayBalloon();
                });
                n.show();
                return { ok: true, mode: 'notification' };
            }
        } catch (ignore) {}

        if (fallbackTrayBalloon()) return { ok: true, mode: 'balloon' };
        return { ok: false, reason: 'unsupported' };
    });
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
    app.quit();
} else {
    app.on('second-instance', () => {
        if (!mainWindow || mainWindow.isDestroyed()) {
            createWindow();
            return;
        }
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.show();
        mainWindow.focus();
        applyAlwaysOnTop(mainWindow, readWindowState().alwaysOnTop);
    });

    app.on('window-all-closed', () => {
        app.isQuitting = true;
        app.quit();
    });

    app.whenReady().then(async () => {
        const ws = readWindowState();

        bridgeServer = new PsBridgeServer({
            port: Number(process.env.AURORA_BRIDGE_PORT) || 19876,
            onStatus: (st) => sendToRenderer('bridge:status', st),
            onDoc: (doc) => sendToRenderer('bridge:doc', doc),
            onProgress: (ev) => sendToRenderer('bridge:rpc-progress', ev),
            onLog: (entry) => sendToRenderer('desktop:log', entry)
        });
        bridgeServer.start();

        flowDrawer = new FlowDrawerController({
            getMainWindow: () => mainWindow,
            getPsBounds: () => getPsWindowTracker().getBounds(),
            getAlwaysOnTop: () => readWindowState().alwaysOnTop !== false,
            onLog: (entry) => sendToRenderer('desktop:log', entry),
            onStateChange: (st) => {
                sendToRenderer('flow:state', st);
                rebuildTrayMenu();
            }
        });

        ringCtrl = new HuanmengRingController({
            onApplyPreset: (payload) => {
                // 圆环选中预设后自动唤起并聚焦主窗，让用户立即可见并可直接回车发送
                if (mainWindow && !mainWindow.isDestroyed()) {
                    if (mainWindow.isMinimized()) mainWindow.restore();
                    mainWindow.show();
                    mainWindow.focus();
                }
                sendToRenderer('ring:apply-preset', payload);
            },
            onLog: (entry) => sendToRenderer('desktop:log', entry),
            onStatusChange: (st) => {
                sendToRenderer('ring:status', st);
                rebuildTrayMenu();
            }
        });

        portraitService = new PortraitService({
            onLog: (entry) => sendToRenderer('desktop:log', entry)
        });
        ensurePopups();
        getPsWindowTracker().onBounds(() => {
            if (flowDrawer) flowDrawer.followAnchor();
            for (const p of Object.values(popups)) {
                if (p && p.isOpen) p.syncPositionToMain();
            }
        });
        getPsWindowTracker().start();

        googleClash = new GoogleClashProxy({
            session: session.defaultSession,
            appRoot: __dirname,
            resourcesPath: process.resourcesPath,
            onState: (st) => sendToRenderer('clash:state', st),
            onLog: (entry) => sendToRenderer('desktop:log', entry)
        });
        googleClash.refreshCoreStatus().catch(() => {});

        registerIpc();
        createWindow();
        setupTray();

        // 启动后自动拉取服务器公告与最新版本信息（每 30 分钟刷新一次）
        setTimeout(() => {
            if (typeof refreshAppNoticeExternal === 'function') refreshAppNoticeExternal(true).catch(() => {});
        }, 1200);
        if (appNoticeTimer) clearInterval(appNoticeTimer);
        appNoticeTimer = setInterval(() => {
            if (typeof refreshAppNoticeExternal === 'function') refreshAppNoticeExternal(true).catch(() => {});
        }, 30 * 60 * 1000);

        try {
            await flowDrawer.start();
        } catch (err) {
            writeCrashLog('flowDrawer.start', err);
            sendToRenderer('desktop:log', {
                level: 'warn',
                scope: 'Flow',
                message: '内置 Flow 网关启动异常（不影响其他渠道使用）',
                detail: err && err.message ? err.message : String(err)
            });
        }
        try {
            ringCtrl.start(ws.ringAltRightScope || 'global');
        } catch (err) {
            writeCrashLog('ringCtrl.start', err);
        }
        rebuildTrayMenu();

        app.on('activate', () => {
            if (!mainWindow || mainWindow.isDestroyed()) createWindow();
        });
    }).catch((err) => {
        writeCrashLog('whenReady', err);
        try {
            dialog.showErrorBox('Aurora Studio 启动失败', '启动初始化发生异常：\n' + (err && err.message ? err.message : String(err)));
        } catch (_) {}
    });

    app.on('before-quit', (ev) => {
        app.isQuitting = true;
        if (cleanupStarted) return;
        cleanupStarted = true;
        ev.preventDefault();
        (async () => {
            try {
                if (tray) { tray.destroy(); tray = null; }
                if (ringCtrl) ringCtrl.stop();
                if (bridgeServer) bridgeServer.stop();
                if (flowDrawer) await Promise.race([flowDrawer.stop(), new Promise((r) => setTimeout(r, 1500))]);
                try { stopPsWindowTracker(); } catch (ignore) {}
                for (const p of Object.values(popups || {})) {
                    try { p.destroy(); } catch (ignore) {}
                }
                if (portraitService) portraitService.dispose();
                try { nodeGraphPortrait.disposePortraitService(); } catch (ignore) {}
                if (googleClash) await Promise.race([googleClash.shutdown(), new Promise((r) => setTimeout(r, 5000))]);
            } catch (ignore) {}
            app.exit(0);
        })();
    });
}
