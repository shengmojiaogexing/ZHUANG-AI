'use strict';

/**
 * popup-dock.js — 可左右吸附到 Photoshop 窗口的弹窗控制器
 *
 * Windows 下用常驻 PowerShell 轻量轮询 PS 主窗口矩形（user32!GetWindowRect），
 * PS 未运行时回退到主工作台窗口 / 主显示器。
 */

const path = require('path');
const { spawn } = require('child_process');
const {
    BrowserWindow,
    app,
    screen
} = require('electron');

class PsWindowTracker {
    constructor() {
        this.bounds = null; // { x, y, width, height }
        this.proc = null;
        this.started = false;
        this.listeners = new Set();
        this.lastRaw = '';
    }

    onBounds(fn) {
        if (typeof fn === 'function') this.listeners.add(fn);
        return () => this.listeners.delete(fn);
    }

    emit(bounds) {
        this.bounds = bounds;
        for (const fn of this.listeners) {
            try { fn(bounds); } catch (_) {}
        }
    }

    start() {
        if (this.started) return;
        this.started = true;
        if (process.platform !== 'win32') return;
        const script = [
            '$ErrorActionPreference = "SilentlyContinue"',
            'Add-Type @"',
            'using System;',
            'using System.Runtime.InteropServices;',
            'public class AuroraWinRect {',
            '  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L; public int T; public int R; public int B; }',
            '  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT r);',
            '  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);',
            '  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);',
            '}',
            '"@',
            'while ($true) {',
            '  $p = Get-Process Photoshop -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1',
            '  if ($p) {',
            '    $h = $p.MainWindowHandle',
            '    if ([AuroraWinRect]::IsWindowVisible($h) -and -not [AuroraWinRect]::IsIconic($h)) {',
            '      $r = New-Object AuroraWinRect+RECT',
            '      if ([AuroraWinRect]::GetWindowRect($h, [ref]$r)) {',
            '        $w = $r.R - $r.L; $h2 = $r.B - $r.T',
            '        if ($w -gt 200 -and $h2 -gt 120) { Write-Output ("RECT|" + $r.L + "|" + $r.T + "|" + $w + "|" + $h2); Start-Sleep -Milliseconds 250; continue }',
            '      }',
            '    }',
            '  }',
            '  Write-Output "NONE"',
            '  Start-Sleep -Milliseconds 350',
            '}'
        ].join('\n');
        try {
            this.proc = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', script], {
                windowsHide: true,
                stdio: ['ignore', 'pipe', 'ignore']
            });
            let buf = '';
            this.proc.stdout.on('data', (chunk) => {
                buf += chunk.toString('utf8');
                let idx;
                while ((idx = buf.indexOf('\n')) >= 0) {
                    const line = buf.slice(0, idx).trim();
                    buf = buf.slice(idx + 1);
                    if (!line) continue;
                    if (line.startsWith('RECT|')) {
                        const parts = line.split('|').map(Number);
                        if (parts.length >= 5 && parts.slice(1).every((n) => isFinite(n))) {
                            const next = { x: parts[1], y: parts[2], width: parts[3], height: parts[4] };
                            const key = [next.x, next.y, next.width, next.height].join(',');
                            if (key !== this.lastRaw) {
                                this.lastRaw = key;
                                this.emit(next);
                            }
                        }
                    } else if (line === 'NONE' && this.lastRaw !== 'NONE') {
                        this.lastRaw = 'NONE';
                        this.emit(null);
                    }
                }
            });
            this.proc.on('exit', () => {
                this.proc = null;
                this.started = false;
                setTimeout(() => {
                    if (!app.isQuitting) this.start();
                }, 2500);
            });
        } catch (_) {
            this.started = false;
        }
    }

    stop() {
        this.started = false;
        if (this.proc) {
            try { this.proc.kill(); } catch (_) {}
            this.proc = null;
        }
    }

    getBounds() {
        if (!this.bounds) this.start();
        return this.bounds;
    }
}

let sharedTracker = null;
function getPsWindowTracker() {
    if (!sharedTracker) sharedTracker = new PsWindowTracker();
    return sharedTracker;
}

function rectsIntersect(a, b) {
    return !!(a && b && a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y);
}

/**
 * 计算贴边弹出位置：与 Flow 侧展面板（flow/flow-drawer.js computeDockedBounds）保持一致
 * - 默认按左右两侧剩余宽度自动选择空间更大的一侧弹出
 * - 宽度自动适配所在一侧剩余空间：空间足够用期望宽度，不足时收窄（不低于 420）
 * - 高度与目标窗口齐平，上下边不超出工作区
 */
function computeDockedBounds({ anchor, preferredSide, width, height, gap = 4, workArea, minWidth, minHeight }) {
    const wa = workArea || screen.getPrimaryDisplay().workArea;
    const minW = Math.max(320, Number(minWidth) || 420);
    const minH = Math.max(320, Number(minHeight) || 420);
    const desiredW = Math.max(minW, Math.round(Number(width) || 420));
    const desiredH = Math.max(minH, Math.round(Number(height) || 420));
    if (!anchor) {
        const w = Math.min(desiredW, Math.max(minW, wa.width - 40));
        const h = Math.min(desiredH, Math.max(minH, wa.height - 60));
        return {
            x: Math.round(wa.x + (wa.width - w) / 2),
            y: Math.round(wa.y + Math.max(0, (wa.height - h) / 2)),
            width: Math.round(w),
            height: Math.round(h),
            side: preferredSide === 'right' ? 'right' : 'left'
        };
    }
    const display = screen.getDisplayMatching(anchor);
    const area = display.workArea;
    const spaceLeft = anchor.x - area.x;
    const spaceRight = (area.x + area.width) - (anchor.x + anchor.width);
    const side = (preferredSide === 'left' || preferredSide === 'right')
        ? preferredSide
        : (spaceLeft >= spaceRight ? 'left' : 'right');
    // 与 Flow 一致：自动模式取两侧中更宽的一侧，宽度按所在一侧的剩余空间收缩
    const sideSpace = side === 'left' ? spaceLeft : spaceRight;
    const rawAvail = Math.max(0, sideSpace - gap - 6);
    const floorW = Math.max(420, Math.min(minW, rawAvail >= minW ? minW : rawAvail));
    let targetW = Math.max(floorW, Math.min(desiredW, Math.max(floorW, rawAvail)));
    targetW = Math.min(targetW, Math.max(320, area.width - 8));
    let x = side === 'left'
        ? (anchor.x - targetW - gap)
        : (anchor.x + anchor.width + gap);
    x = Math.max(area.x + 4, Math.min(x, area.x + area.width - targetW - 4));
    // 与 Flow 一致：高度与目标窗口齐平（不低于面板最小高度），并按工作区裁切
    const targetH = Math.min(area.height, Math.max(minH, Math.min(anchor.height, area.height)));
    const y = Math.max(area.y, Math.min(anchor.y, area.y + area.height - targetH));
    return { x: Math.round(x), y: Math.round(y), width: Math.round(targetW), height: Math.round(targetH), side };
}

class DockablePopup {
    constructor(options = {}) {
        this.name = options.name || 'popup';
        this.title = options.title || 'Aurora Studio';
        this.filePath = options.filePath || '';
        this.preloadPath = options.preloadPath || '';
        this.defaultWidth = Number(options.width) || 380;
        this.defaultHeight = Number(options.height) || 720;
        this.minWidth = Number(options.minWidth) || 320;
        this.minHeight = Number(options.minHeight) || 420;
        this.preferredSide = options.side === 'right' ? 'right' : (options.side === 'left' ? 'left' : 'auto');
        this.currentSide = 'left';
        this.gap = Number(options.gap) || 4;
        this.nodeIntegrationInSubFrames = !!options.nodeIntegrationInSubFrames;
        this.getMainWindow = typeof options.getMainWindow === 'function' ? options.getMainWindow : () => null;
        this.getAlwaysOnTop = typeof options.getAlwaysOnTop === 'function' ? options.getAlwaysOnTop : () => true;
        this.onLog = typeof options.onLog === 'function' ? options.onLog : () => {};
        this.onStateChange = typeof options.onStateChange === 'function' ? options.onStateChange : () => {};
        this.background = options.background || '#f6f6f6';
        this.key = options.key || this.name;
        this.getSavedBounds = typeof options.getSavedBounds === 'function' ? options.getSavedBounds : () => null;
        this.saveBounds = typeof options.saveBounds === 'function' ? options.saveBounds : () => {};
        this.getTheme = typeof options.getTheme === 'function' ? options.getTheme : () => 'gray';

        this.win = null;
        this.isOpen = false;
        this.userWidth = this.defaultWidth;
        this.userHeight = this.defaultHeight;
        // 与 Flow 侧展一致：不恢复旧坐标（每次打开都按左右剩余空间自动选边），仅记住用户调整过的宽度
        this.freeMode = false;
        this._syncing = false;
        this._syncTimer = null;
        this._movedTimer = null;
        this._boundsSaveTimer = null;
        this._unsubscribeTracker = null;
        this._anchorInterval = null;
    }

    clampToVisibleArea(b) {
        if (!b) return null;
        let x = Number(b.x), y = Number(b.y), width = Number(b.width), height = Number(b.height);
        if (!isFinite(x) || !isFinite(y) || !isFinite(width) || !isFinite(height)) return null;
        width = Math.max(this.minWidth, Math.round(width));
        height = Math.max(this.minHeight, Math.round(height));
        const displays = screen.getAllDisplays();
        const hit = displays.find((d) => {
            const wa = d.workArea;
            return x + width > wa.x + 40 && x < wa.x + wa.width - 40 && y + height > wa.y + 40 && y < wa.y + wa.height - 40;
        }) || screen.getPrimaryDisplay();
        const wa = hit.workArea;
        width = Math.min(width, Math.max(this.minWidth, wa.width - 16));
        height = Math.min(height, Math.max(this.minHeight, wa.height - 16));
        x = Math.max(wa.x + 4, Math.min(x, wa.x + wa.width - width - 4));
        y = Math.max(wa.y + 4, Math.min(y, wa.y + wa.height - height - 4));
        return { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) };
    }

    scheduleSaveBounds() {
        if (!this.win || this.win.isDestroyed()) return;
        if (this._boundsSaveTimer) clearTimeout(this._boundsSaveTimer);
        this._boundsSaveTimer = setTimeout(() => {
            this._boundsSaveTimer = null;
            if (!this.win || this.win.isDestroyed()) return;
            try {
                // 只持久化宽度（参考 Flow 的 drawerWidth），不保存坐标，避免覆盖自动选边
                const [w] = this.win.getSize();
                this.saveBounds({ width: w });
            } catch (_) {}
        }, 220);
    }

    log(level, message) {
        this.onLog({ level: level || 'info', scope: this.name, message: String(message || '') });
    }

    getState() {
        return {
            open: this.isOpen,
            side: this.currentSide,
            preferredSide: this.preferredSide,
            collapsed: false,
            freeMode: false,
            psAnchored: !!getPsWindowTracker().getBounds()
        };
    }

    broadcastState() {
        const st = this.getState();
        if (this.win && !this.win.isDestroyed() && this.win.webContents) {
            this.win.webContents.send('popup:state', st);
        }
        try { this.onStateChange(st); } catch (_) {}
    }

    getAnchorBounds() {
        // 与 Flow 完全一致：优先吸附 Photoshop 主窗口，PS 不可见时回退到主工作台窗口
        const ps = getPsWindowTracker().getBounds();
        if (ps) return ps;
        const mainWin = this.getMainWindow();
        if (mainWin && !mainWin.isDestroyed() && mainWin.isVisible()) return mainWin.getBounds();
        return null;
    }

    computeBounds() {
        const anchor = this.getAnchorBounds();
        const display = anchor ? screen.getDisplayMatching(anchor) : screen.getPrimaryDisplay();
        const workArea = display.workArea;
        const maxW = Math.max(this.minWidth, Math.min(this.userWidth || this.defaultWidth, Math.max(this.minWidth, workArea.width - 24)));
        const maxH = Math.max(this.minHeight, Math.min(this.userHeight || this.defaultHeight, Math.max(this.minHeight, workArea.height - 24)));
        return computeDockedBounds({
            anchor,
            preferredSide: this.preferredSide,
            width: maxW,
            height: maxH,
            gap: this.gap,
            workArea,
            minWidth: this.minWidth,
            minHeight: this.minHeight
        });
    }

    applyTopLevel(enabled) {
        if (!this.win || this.win.isDestroyed()) return;
        const on = !!enabled;
        if (process.platform === 'darwin') {
            this.win.setAlwaysOnTop(on, on ? 'floating' : 'normal', 1);
            try { this.win.setVisibleOnAllWorkspaces(on, { visibleOnFullScreen: true }); } catch (_) {}
        } else {
            this.win.setAlwaysOnTop(on, on ? 'screen-saver' : 'normal');
        }
    }

    syncPosition() {
        if (!this.win || this.win.isDestroyed() || !this.isOpen) return;
        const b = this.computeBounds();
        const sideChanged = this.currentSide !== b.side;
        this.currentSide = b.side;
        this._syncing = true;
        if (this._syncTimer) clearTimeout(this._syncTimer);
        try {
            this.win.setBounds({ x: b.x, y: b.y, width: b.width, height: b.height }, false);
        } finally {
            this._syncTimer = setTimeout(() => {
                this._syncTimer = null;
                this._syncing = false;
            }, 90);
        }
        if (sideChanged) this.broadcastState();
    }

    async ensureWindow() {
        if (this.win && !this.win.isDestroyed()) return this.win;
        // 只沿用上次调整过的宽度（参考 Flow 的 drawerWidth），位置每次按剩余空间重新计算
        const saved = this.getSavedBounds();
        if (saved && Number(saved.width) >= this.minWidth) {
            this.userWidth = Math.max(this.minWidth, Math.min(Number(saved.width), 1600));
        }
        const b = this.computeBounds();
        this.currentSide = b.side || this.currentSide;
        const win = new BrowserWindow({
            x: b.x,
            y: b.y,
            width: b.width,
            height: b.height,
            minWidth: this.minWidth,
            minHeight: this.minHeight,
            frame: false,
            show: false,
            skipTaskbar: true,
            resizable: true,
            thickFrame: true,
            title: this.title,
            backgroundColor: this.background,
            alwaysOnTop: this.getAlwaysOnTop(),
            webPreferences: {
                preload: this.preloadPath || undefined,
                contextIsolation: true,
                nodeIntegration: false,
                nodeIntegrationInSubFrames: this.nodeIntegrationInSubFrames,
                backgroundThrottling: false
            }
        });
        this.win = win;
        this.applyTopLevel(this.getAlwaysOnTop());

        win.on('resize', () => {
            if (!this.win || this.win.isDestroyed() || this._syncing) return;
            const [w, h] = this.win.getSize();
            if (w >= this.minWidth && w <= 1600) this.userWidth = w;
            if (h >= this.minHeight) this.userHeight = h;
            this.scheduleSaveBounds();
        });

        // 手动拖动后靠近 PS/主窗左右边缘自动吸附（与 Flow 一致）；下次打开仍按剩余空间自动选边
        win.on('moved', () => {
            if (this._syncing) return;
            if (this._movedTimer) clearTimeout(this._movedTimer);
            this._movedTimer = setTimeout(() => this.trySnapOnMove(), 160);
        });

        win.on('close', (ev) => {
            if (!app.isQuitting) {
                ev.preventDefault();
                this.close();
            }
        });

        win.webContents.on('did-finish-load', () => {
            this.broadcastState();
            try {
                const theme = this.getTheme();
                win.webContents.send('panel:theme', theme);
                win.setBackgroundColor(theme === 'dark' ? '#1b1b1b' : (theme === 'white' ? '#fafafa' : '#f2f2f2'));
            } catch (_) {}
        });

        await win.loadFile(this.filePath);

        if (!this._unsubscribeTracker) {
            this._unsubscribeTracker = getPsWindowTracker().onBounds(() => {
                if (this.isOpen) this.syncPosition();
            });
        }
        getPsWindowTracker().start();
        return win;
    }

    trySnapOnMove() {
        if (!this.win || this.win.isDestroyed() || !this.isOpen) return;
        const anchor = this.getAnchorBounds();
        if (!anchor) return;
        const cur = this.win.getBounds();
        const threshold = 26;
        let side = null;
        if (Math.abs(cur.x - (anchor.x - cur.width - this.gap)) <= threshold) side = 'left';
        else if (Math.abs(cur.x - (anchor.x + anchor.width + this.gap)) <= threshold) side = 'right';
        if (side) {
            this.preferredSide = side;
            this.syncPosition();
            this.broadcastState();
            this.log('info', (side === 'left' ? '已吸附到左侧' : '已吸附到右侧'));
        }
    }

    async open(focus = true) {
        const win = await this.ensureWindow();
        if (!win || win.isDestroyed()) return false;
        this.isOpen = true;
        // 与 Flow 一致：每次打开都重新按左右剩余空间自动选边并贴合目标窗口
        this.syncPosition();
        this.applyTopLevel(this.getAlwaysOnTop());
        if (focus) {
            win.show();
            win.focus();
        } else if (typeof win.showInactive === 'function') {
            win.showInactive();
        } else {
            win.show();
        }
        this.broadcastState();
        return true;
    }

    close() {
        this.isOpen = false;
        if (this.win && !this.win.isDestroyed()) this.win.hide();
        this.broadcastState();
        return false;
    }

    async toggle(forceOpen) {
        const want = typeof forceOpen === 'boolean' ? forceOpen : !this.isOpen;
        return want ? this.open(true) : this.close();
    }

    setSide(side) {
        if (side === 'auto') this.preferredSide = 'auto';
        else if (side === 'left' || side === 'right') this.preferredSide = side;
        this.freeMode = false;
        if (this.isOpen) this.syncPosition();
        this.broadcastState();
        return this.getState();
    }

    syncPositionToMain() {
        if (this.isOpen) this.syncPosition();
    }

    destroy() {
        if (this._anchorInterval) clearInterval(this._anchorInterval);
        if (this._boundsSaveTimer) clearTimeout(this._boundsSaveTimer);
        if (this._unsubscribeTracker) this._unsubscribeTracker();
        if (this.win && !this.win.isDestroyed()) this.win.destroy();
        this.win = null;
        this.isOpen = false;
    }
}

function stopPsWindowTracker() {
    if (sharedTracker) sharedTracker.stop();
}

module.exports = {
    PsWindowTracker,
    getPsWindowTracker,
    DockablePopup,
    computeDockedBounds,
    rectsIntersect,
    stopPsWindowTracker
};
