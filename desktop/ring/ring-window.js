/* ============================================================
 * ring/ring-window.js — 内置跨平台「快捷圆环」控制器
 *
 * 支持：
 *   · 透明无边框置顶径向圆环窗，在光标位置瞬时弹出
 *   · 全局热键 Ctrl+Alt+R（macOS 为 Command+Alt+R，被占用自动切备用热键）
 *   · Windows 原生 Alt + 鼠标右键轻点 / macOS 原生 ⌘ Command + 鼠标右键轻点唤出
 *   · 与 Aurora Studio 预设库实时双向同步（选中后自动复制 + 填入输入框）
 * ============================================================ */
'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { app, BrowserWindow, screen, globalShortcut, clipboard, systemPreferences, shell } = require('electron');

const RING_SIZE = 540;
const FALLBACK_HOTKEYS = [
    'CommandOrControl+Alt+R',
    'CommandOrControl+Alt+Shift+R',
    'CommandOrControl+Shift+Alt+F9'
];

class HuanmengRingController {
    constructor(options = {}) {
        this.onApplyPreset = typeof options.onApplyPreset === 'function' ? options.onApplyPreset : () => {};
        this.onLog = typeof options.onLog === 'function' ? options.onLog : () => {};
        this.onStatusChange = typeof options.onStatusChange === 'function' ? options.onStatusChange : () => {};

        this.ringWin = null;
        this.hookProc = null;
        this.macPermPollTimer = null;
        this.presetGroups = [];
        this.activeHotkey = '';
        this.altRightScope = 'global'; // 'global' | 'photoshop' | 'off'
        this.altRightActive = false;
        this.needsMacPermission = false;
        this.lastShowTs = 0;
    }

    emitLog(level, message) {
        this.onLog({ level: level || 'info', scope: '圆环', message: String(message || '') });
    }

    getMouseTriggerLabel() {
        return process.platform === 'darwin' ? '⌘+鼠标右键' : 'Alt+鼠标右键';
    }

    getStatus() {
        return {
            ready: true,
            platform: process.platform,
            hotkey: this.activeHotkey || '未注册',
            mouseHotkey: this.getMouseTriggerLabel(),
            altRightScope: this.altRightScope,
            altRightActive: this.altRightActive,
            needsMacPermission: this.needsMacPermission,
            groupCount: this.presetGroups.length
        };
    }

    setPresets(groups) {
        if (Array.isArray(groups)) {
            this.presetGroups = groups;
        }
    }

    resolveHookExePath() {
        const binName = process.platform === 'darwin' ? 'mac-cmd-right-hook' : 'win-alt-right-hook.exe';
        const candidates = [
            path.join(process.resourcesPath || '', binName),
            path.join(__dirname, '..', 'build', binName)
        ];
        for (const p of candidates) {
            if (p && fs.existsSync(p)) return p;
        }
        return '';
    }

    stopMacPermPoll() {
        if (this.macPermPollTimer) {
            clearInterval(this.macPermPollTimer);
            this.macPermPollTimer = null;
        }
    }

    startMacPermPoll() {
        if (process.platform !== 'darwin' || this.altRightScope === 'off') return;
        this.stopMacPermPoll();
        let tries = 0;
        this.macPermPollTimer = setInterval(() => {
            tries += 1;
            if (tries > 60 || this.altRightActive || this.altRightScope === 'off') {
                this.stopMacPermPoll();
                return;
            }
            try {
                if (systemPreferences && typeof systemPreferences.isTrustedAccessibilityClient === 'function'
                    && systemPreferences.isTrustedAccessibilityClient(false)) {
                    this.stopMacPermPoll();
                    this.needsMacPermission = false;
                    this.startAltRightHook();
                }
            } catch (_) {}
        }, 2000);
    }

    async requestMacAccessibilityPermission() {
        if (process.platform !== 'darwin') return this.getStatus();
        try {
            if (systemPreferences && typeof systemPreferences.isTrustedAccessibilityClient === 'function') {
                const trusted = systemPreferences.isTrustedAccessibilityClient(true);
                if (trusted) {
                    this.needsMacPermission = false;
                    this.startAltRightHook();
                    return this.getStatus();
                }
            }
        } catch (_) {}
        try {
            await shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility');
        } catch (_) {}
        this.startMacPermPoll();
        this.emitLog('info', '请在「系统设置 → 隐私与安全性 → 辅助功能」勾选 Aurora Studio，勾选后 ⌘+鼠标右键 将自动生效');
        return this.getStatus();
    }

    stopAltRightHook() {
        this.stopMacPermPoll();
        this.altRightActive = false;
        if (this.hookProc) {
            try { this.hookProc.stdin.end(); } catch (ignore) {}
            try { this.hookProc.kill(); } catch (ignore) {}
            this.hookProc = null;
        }
    }

    startAltRightHook() {
        this.stopAltRightHook();
        this.needsMacPermission = false;
        const isWin = process.platform === 'win32';
        const isMac = process.platform === 'darwin';
        if ((!isWin && !isMac) || this.altRightScope === 'off') {
            this.onStatusChange(this.getStatus());
            return;
        }
        const label = this.getMouseTriggerLabel();
        const exePath = this.resolveHookExePath();
        if (!exePath) {
            this.emitLog('warn', '未找到 ' + label + ' 钩子程序，请使用快捷键 ' + (this.activeHotkey || (isMac ? 'Cmd+Alt+R' : 'Ctrl+Alt+R')) + ' 唤出圆环');
            this.onStatusChange(this.getStatus());
            return;
        }
        if (isMac) {
            try { fs.chmodSync(exePath, 0o755); } catch (_) {}
        }
        try {
            const child = spawn(exePath, [this.altRightScope], {
                windowsHide: true,
                stdio: ['pipe', 'pipe', 'pipe']
            });
            this.hookProc = child;
            let buf = '';
            child.stdout.on('data', (chunk) => {
                buf += chunk.toString('utf8');
                let idx;
                while ((idx = buf.indexOf('\n')) >= 0) {
                    const line = buf.slice(0, idx).trim();
                    buf = buf.slice(idx + 1);
                    if (line === 'READY' || line.indexOf('READY:') === 0) {
                        this.altRightActive = true;
                        this.needsMacPermission = false;
                        const scopeText = this.altRightScope === 'photoshop' ? '仅 Photoshop' : '全局';
                        const extraHint = isMac
                            ? (line === 'READY:listen' ? ' · 监听模式' : ' · 已拦截右键菜单')
                            : ' · 拖拽自动放行调笔刷';
                        this.emitLog('ok', '快捷圆环 ' + label + '轻点唤出已就绪（范围：' + scopeText + extraHint + '）');
                        this.onStatusChange(this.getStatus());
                    } else if (line === 'ERR:ACCESSIBILITY') {
                        this.altRightActive = false;
                        this.needsMacPermission = true;
                        this.emitLog('warn', 'macOS 启用「⌘ + 鼠标右键」唤出圆环需开启系统「辅助功能」权限（可在「设置 → 内置快捷圆环」一键前往授权），期间仍可用 ' + (this.activeHotkey || 'Cmd+Alt+R') + ' 唤出');
                        this.startMacPermPoll();
                        this.onStatusChange(this.getStatus());
                    } else if (line.indexOf('ERR:') === 0) {
                        this.emitLog('warn', label + ' 钩子注册失败（' + line.slice(4) + '）');
                    } else if (line === 'TRIGGER') {
                        // 延后 25ms 确保底层 MouseUp 完全结束，避免落到圆环触发 contextmenu 秒关
                        setTimeout(() => { this.toggleAtCursor().catch(() => {}); }, 25);
                    }
                }
            });
            child.stderr.on('data', (chunk) => {
                const msg = String(chunk || '').trim();
                if (msg) this.emitLog('warn', label + ' 钩子输出：' + msg.slice(0, 140));
            });
            child.on('exit', () => {
                if (this.hookProc === child) {
                    this.hookProc = null;
                    this.altRightActive = false;
                    this.onStatusChange(this.getStatus());
                }
            });
        } catch (err) {
            this.emitLog('warn', '启动 ' + label + ' 钩子失败：' + (err && err.message ? err.message : err));
        }
    }

    setAltRightScope(scope) {
        const next = ['global', 'photoshop', 'off'].indexOf(scope) >= 0 ? scope : 'global';
        this.altRightScope = next;
        this.startAltRightHook();
        return this.getStatus();
    }

    registerHotkeys() {
        this.activeHotkey = '';
        for (const acc of FALLBACK_HOTKEYS) {
            try {
                const ok = globalShortcut.register(acc, () => {
                    this.toggleAtCursor();
                });
                if (ok) {
                    this.activeHotkey = acc.replace('CommandOrControl', process.platform === 'darwin' ? 'Cmd' : 'Ctrl');
                    this.emitLog('ok', '快捷圆环全局快捷键已注册：' + this.activeHotkey);
                    break;
                }
            } catch (ignore) {}
        }
        if (!this.activeHotkey) {
            this.emitLog('warn', '默认圆环全局快捷键被占用，可在「设置 → 快捷圆环」或托盘菜单唤出');
        }
    }

    async ensureWindow() {
        if (this.ringWin && !this.ringWin.isDestroyed()) return this.ringWin;
        if (this._initPromise) return this._initPromise;
        this._initPromise = (async () => {
            const win = new BrowserWindow({
                width: RING_SIZE,
                height: RING_SIZE,
                frame: false,
                transparent: true,
                resizable: false,
                movable: false,
                minimizable: false,
                maximizable: false,
                fullscreenable: false,
                skipTaskbar: true,
                hasShadow: false,
                show: false,
                alwaysOnTop: true,
                backgroundColor: '#00000000',
                webPreferences: {
                    preload: path.join(__dirname, 'preload-ring.js'),
                    contextIsolation: true,
                    nodeIntegration: false
                }
            });
            this.ringWin = win;

            if (process.platform === 'darwin') {
                win.setAlwaysOnTop(true, 'floating', 2);
                try { win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true }); } catch (ignore) {}
            } else {
                win.setAlwaysOnTop(true, 'screen-saver', 2);
            }

            win.on('blur', () => {
                if (Date.now() - this.lastShowTs < 180) return;
                this.hide();
            });

            win.on('close', (ev) => {
                if (!app.isQuitting) {
                    ev.preventDefault();
                    this.hide();
                }
            });

            await win.loadFile(path.join(__dirname, '..', 'renderer', 'ring.html'));
            return win;
        })();
        try {
            return await this._initPromise;
        } finally {
            this._initPromise = null;
        }
    }

    async showAtCursor() {
        await this.ensureWindow();
        if (!this.ringWin || this.ringWin.isDestroyed()) return false;
        const pt = screen.getCursorScreenPoint();
        const display = screen.getDisplayNearestPoint(pt);
        const wa = display.workArea;
        let x = Math.round(pt.x - RING_SIZE / 2);
        let y = Math.round(pt.y - RING_SIZE / 2);
        x = Math.max(wa.x, Math.min(x, wa.x + wa.width - RING_SIZE));
        y = Math.max(wa.y, Math.min(y, wa.y + wa.height - RING_SIZE));

        this.lastShowTs = Date.now();
        this.ringWin.setBounds({ x, y, width: RING_SIZE, height: RING_SIZE }, false);
        if (process.platform === 'darwin') {
            this.ringWin.setAlwaysOnTop(true, 'floating', 2);
        } else {
            this.ringWin.setAlwaysOnTop(true, 'screen-saver', 2);
        }
        this.ringWin.webContents.send('ring:open-data', {
            groups: this.presetGroups,
            hotkey: this.activeHotkey
        });
        this.ringWin.show();
        this.ringWin.focus();
        return true;
    }

    hide() {
        if (this.ringWin && !this.ringWin.isDestroyed() && this.ringWin.isVisible()) {
            this.ringWin.hide();
        }
    }

    async toggleAtCursor() {
        if (this.ringWin && !this.ringWin.isDestroyed() && this.ringWin.isVisible()) {
            this.hide();
            return false;
        }
        return await this.showAtCursor();
    }

    handleSelectPreset(payload) {
        const p = payload || {};
        if (p.prompt) {
            try { clipboard.writeText(String(p.prompt)); } catch (ignore) {}
        }
        this.hide();
        this.emitLog('ok', '圆环套用预设：' + (p.category ? (p.category + ' / ') : '') + (p.name || ''));
        this.onApplyPreset(p);
        return true;
    }

    start(initialScope) {
        if (initialScope && ['global', 'photoshop', 'off'].indexOf(initialScope) >= 0) {
            this.altRightScope = initialScope;
        }
        this.registerHotkeys();
        this.startAltRightHook();
        setTimeout(() => { this.ensureWindow().catch(() => {}); }, 600);
    }

    stop() {
        this.stopAltRightHook();
        try { globalShortcut.unregisterAll(); } catch (ignore) {}
        if (this.ringWin && !this.ringWin.isDestroyed()) {
            try { this.ringWin.destroy(); } catch (ignore) {}
            this.ringWin = null;
        }
    }
}

module.exports = { HuanmengRingController };
