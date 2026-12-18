/* ============================================================
 * flow/flow-drawer.js — 融合 Aurora Flow Studio 侧展弹出面板
 *
 * 特性：
 *   · 内置 127.0.0.1:18765 HTTP Bridge（无需另开 Aurora Flow Studio）
 *   · 智能屏幕方向判定：主窗靠右时向左弹出，主窗靠左时向右弹出，磁性跟随主窗移动
 *   · 独立持久化 Google 登录态 (persist:google-flow) 与代理配置
 *   · 隐藏时不压扁 WebContentsView，避免 Google Flow Angular 输入框塌陷
 * ============================================================ */
'use strict';

const fs = require('fs');
const path = require('path');
const {
    app,
    BrowserWindow,
    WebContentsView,
    session,
    screen,
    clipboard,
    nativeImage,
    shell
} = require('electron');
const { createConfigStore } = require('./config-store');
const { createBridgeServer } = require('./bridge-server');
const {
    inspectFlowPage,
    captureLatestImageFromPage,
    runAssistedFlowWorkflow
} = require('./flow-automation');

const HEADER_HEIGHT = 44;
const BANNER_HEIGHT = 42;
const DEFAULT_DRAWER_WIDTH = 900;
const DRAWER_GAP = 4;

class FlowDrawerController {
    constructor(options = {}) {
        this.getMainWindow = typeof options.getMainWindow === 'function' ? options.getMainWindow : () => null;
        this.getPsBounds = typeof options.getPsBounds === 'function' ? options.getPsBounds : () => null;
        this.getAlwaysOnTop = typeof options.getAlwaysOnTop === 'function' ? options.getAlwaysOnTop : () => true;
        this.onLog = typeof options.onLog === 'function' ? options.onLog : () => {};
        this.onStateChange = typeof options.onStateChange === 'function' ? options.onStateChange : () => {};

        this.configStore = null;
        this.bridgeServer = null;
        this.flowSession = null;
        this.drawerWindow = null;
        this.flowView = null;

        this.activePort = 18765;
        this.activeHost = '127.0.0.1';
        this.drawerOpen = false;
        this.detached = false;
        this.drawerWidth = DEFAULT_DRAWER_WIDTH;
        this.currentSide = 'left';
        this.preferredSide = 'auto'; // 'auto' | 'left' | 'right'
        this.hasFlowCookie = false;
        this.completedReturns = 0;
        this.currentStatusText = '就绪';
        this.currentBusy = false;
        this.stagedTask = null;
        this.isSyncingBounds = false;
        this._builtinClashProxy = { enabled: false, port: 0 };
    }

    emitLog(level, message) {
        const lv = level === 'error' ? 'err' : (level === 'success' ? 'ok' : (level || 'info'));
        this.onLog({ level: lv, scope: 'Flow', message: String(message || '') });
    }

    importLegacyProxyConfigIfNeeded() {
        try {
            const targetCfgPath = this.configStore.filePath;
            if (fs.existsSync(targetCfgPath)) return;
            const legacyPath = path.join(app.getPath('appData'), 'Aurora Flow Studio', 'bridge-config.json');
            if (!fs.existsSync(legacyPath)) return;
            const raw = JSON.parse(fs.readFileSync(legacyPath, 'utf8'));
            if (raw && typeof raw === 'object') {
                this.configStore.save({
                    proxyMode: raw.proxyMode || 'system',
                    proxyUrl: raw.proxyUrl || 'http://127.0.0.1:7890',
                    flowUrl: raw.flowUrl || 'https://labs.google/fx/tools/flow'
                });
                this.emitLog('info', '已自动沿用原 Aurora Flow Studio 代理配置');
            }
        } catch (ignore) {}
    }

    async refreshFlowCookieState() {
        if (!this.flowSession || !this.flowSession.cookies) return this.hasFlowCookie;
        try {
            const [googleCookies, labsCookies] = await Promise.all([
                this.flowSession.cookies.get({ domain: '.google.com' }).catch(() => []),
                this.flowSession.cookies.get({ domain: 'labs.google' }).catch(() => [])
            ]);
            const all = [].concat(googleCookies || [], labsCookies || []);
            this.hasFlowCookie = all.some((c) => /^(SID|__Secure-1PSID|SAPISID|__Secure-next-auth\.session-token)$/i.test(c.name) && c.value);
        } catch (ignore) {}
        return this.hasFlowCookie;
    }

    getEmbeddedStatus() {
        const url = (this.flowView && !this.flowView.webContents.isDestroyed())
            ? this.flowView.webContents.getURL()
            : '';
        const onFlow = /flow\.google\.com|labs\.google\/fx\/tools\/flow/i.test(url);
        const onProject = /flow\.google\.com\/project\/|labs\.google\/fx\/tools\/flow\/project/i.test(url);
        return {
            ready: onFlow && (this.hasFlowCookie || onProject),
            onFlow,
            onProject,
            url,
            hasSession: this.hasFlowCookie
        };
    }

    getState() {
        const cfg = this.configStore ? this.configStore.load() : {};
        const embedded = this.getEmbeddedStatus();
        return {
            host: this.activeHost,
            port: this.activePort,
            drawerOpen: this.drawerOpen,
            detached: this.detached,
            side: this.currentSide,
            preferredSide: this.preferredSide,
            psAnchored: !!this.getPsBounds(),
            embedded,
            completedReturns: this.completedReturns,
            busy: this.currentBusy,
            statusText: this.currentStatusText,
            currentUrl: embedded.url || cfg.flowUrl || 'https://labs.google/fx/tools/flow',
            config: cfg,
            builtinClashProxy: Object.assign({}, this._builtinClashProxy),
            stagedTask: this.stagedTask ? {
                taskId: this.stagedTask.taskId,
                promptPreview: String(this.stagedTask.prompt || '').slice(0, 72),
                hasImage: !!this.stagedTask.primaryImage,
                imageCount: this.stagedTask.imageCount,
                contextMode: this.stagedTask.contextMode,
                waitingForClick: !!this.stagedTask.waitingForClick
            } : null,
            canGoBack: !!(this.flowView && !this.flowView.webContents.isDestroyed() && this.flowView.webContents.canGoBack()),
            canGoForward: !!(this.flowView && !this.flowView.webContents.isDestroyed() && this.flowView.webContents.canGoForward())
        };
    }

    broadcastState() {
        const st = this.getState();
        if (this.drawerWindow && !this.drawerWindow.isDestroyed() && this.drawerWindow.webContents) {
            this.drawerWindow.webContents.send('flow:state', st);
        }
        this.onStateChange(st);
    }

    setStatus(text, busy) {
        this.currentStatusText = text;
        if (typeof busy === 'boolean') this.currentBusy = busy;
        this.broadcastState();
    }

    applyTopLevel(enabled) {
        if (!this.drawerWindow || this.drawerWindow.isDestroyed()) return;
        const on = !!enabled;
        if (process.platform === 'darwin') {
            this.drawerWindow.setAlwaysOnTop(on, on ? 'floating' : 'normal', 1);
            try { this.drawerWindow.setVisibleOnAllWorkspaces(on, { visibleOnFullScreen: true }); } catch (ignore) {}
        } else {
            this.drawerWindow.setAlwaysOnTop(on, on ? 'screen-saver' : 'normal');
        }
    }

    async applyProxyConfig(cfg) {
        if (!this.flowSession) return;
        const current = cfg || {};
        try {
            const auto = this._builtinClashProxy;
            // 自动内置 Clash 开启且当前为 Flow 渠道时，优先接管 Flow 的浏览器代理；
            // Flow 自身保存的 system/custom/direct 仅在关闭自动内置 Clash 后生效。
            if (auto && auto.enabled && auto.port > 0) {
                const proxyUrl = 'http://127.0.0.1:' + auto.port;
                await this.flowSession.setProxy({ proxyRules: proxyUrl });
                this.emitLog('info', 'Flow 代理：内置 Clash（' + proxyUrl + '）');
            } else if (current.proxyMode === 'custom' && current.proxyUrl && current.proxyUrl.trim()) {
                await this.flowSession.setProxy({ proxyRules: current.proxyUrl.trim() });
                this.emitLog('info', 'Flow 代理：' + current.proxyUrl.trim());
            } else if (current.proxyMode === 'direct') {
                await this.flowSession.setProxy({ mode: 'direct' });
                this.emitLog('info', 'Flow 代理：直连');
            } else {
                await this.flowSession.setProxy({ mode: 'system' });
                this.emitLog('info', 'Flow 代理：系统默认');
            }
        } catch (err) {
            this.emitLog('err', 'Flow 代理配置失败：' + (err && err.message ? err.message : err));
        }
    }

    async setBuiltinClashProxy(enabled, port) {
        const nextPort = Number(port) > 0 ? Math.floor(Number(port)) : 0;
        const nextEnabled = !!enabled && nextPort > 0;
        if (this._builtinClashProxy
            && this._builtinClashProxy.enabled === nextEnabled
            && this._builtinClashProxy.port === nextPort) return;
        this._builtinClashProxy = { enabled: nextEnabled, port: nextPort };
        const cfg = this.configStore ? this.configStore.load() : {};
        await this.applyProxyConfig(cfg);
        // 预热的 Flow 页可能已经按旧代理建立了连接；隐藏时重载一次，确保后续请求走新代理
        if (this.flowView && !this.flowView.webContents.isDestroyed() && !this.drawerOpen) {
            try { this.flowView.webContents.reload(); } catch (ignore) {}
        }
        this.broadcastState();
    }

    layoutFlowView() {
        if (!this.drawerWindow || this.drawerWindow.isDestroyed() || !this.flowView) return;
        const [width, height] = this.drawerWindow.getContentSize();
        const topOffset = HEADER_HEIGHT + (this.stagedTask ? BANNER_HEIGHT : 0);
        const w = Math.max(320, width);
        const h = Math.max(200, height - topOffset);
        this.flowView.setBounds({ x: 0, y: topOffset, width: w, height: h });
        this.flowView.setVisible(true);
    }

    computeDockedBounds() {
        const mainWin = this.getMainWindow();
        // 优先吸附 Photoshop 主窗口；PS 不可见时回退到主工作台窗口
        const psBounds = this.getPsBounds();
        const anchorRect = psBounds || ((mainWin && !mainWin.isDestroyed()) ? mainWin.getBounds() : null);
        if (!anchorRect) {
            const primary = screen.getPrimaryDisplay().workArea;
            return {
                x: Math.round(primary.x + (primary.width - DEFAULT_DRAWER_WIDTH) / 2),
                y: Math.round(primary.y + 40),
                width: Math.min(DEFAULT_DRAWER_WIDTH, Math.max(480, primary.width - 40)),
                height: Math.min(860, primary.height - 60),
                side: 'left'
            };
        }
        const mb = anchorRect;
        const display = screen.getDisplayMatching(mb);
        const wa = display.workArea;
        const spaceLeft = mb.x - wa.x;
        const spaceRight = (wa.x + wa.width) - (mb.x + mb.width);
        const side = (this.preferredSide === 'left' || this.preferredSide === 'right')
            ? this.preferredSide
            : (spaceLeft >= spaceRight ? 'left' : 'right');
        const rawAvail = Math.max(spaceLeft, spaceRight) - DRAWER_GAP - 6;
        // 窄屏时尽量不遮挡目标窗口，最小可收缩到 420px
        const minW = rawAvail >= 540 ? 540 : Math.max(420, rawAvail);
        const targetW = Math.max(minW, Math.min(this.drawerWidth || DEFAULT_DRAWER_WIDTH, Math.max(minW, rawAvail)));
        const targetH = Math.max(500, Math.min(mb.height, wa.height));
        let x = side === 'left'
            ? (mb.x - targetW - DRAWER_GAP)
            : (mb.x + mb.width + DRAWER_GAP);
        x = Math.max(wa.x + 4, Math.min(x, wa.x + wa.width - targetW - 4));
        const y = Math.max(wa.y, Math.min(mb.y, wa.y + wa.height - targetH));
        return { x: Math.round(x), y: Math.round(y), width: Math.round(targetW), height: Math.round(targetH), side };
    }

    setSide(side) {
        if (side === 'auto') this.preferredSide = 'auto';
        else if (side === 'left' || side === 'right') this.preferredSide = side;
        if (this.drawerOpen && !this.detached) this.syncPositionToMain();
        this.broadcastState();
        return { side: this.currentSide, preferredSide: this.preferredSide };
    }

    syncPositionToMain() {
        if (!this.drawerWindow || this.drawerWindow.isDestroyed() || !this.drawerOpen || this.detached) return;
        const bounds = this.computeDockedBounds();
        const sideChanged = this.currentSide !== bounds.side;
        this.currentSide = bounds.side;
        this.isSyncingBounds = true;
        if (this._syncBoundsTimer) clearTimeout(this._syncBoundsTimer);
        try {
            this.drawerWindow.setBounds({
                x: bounds.x,
                y: bounds.y,
                width: bounds.width,
                height: bounds.height
            }, false);
            this.layoutFlowView();
        } finally {
            this._syncBoundsTimer = setTimeout(() => {
                this._syncBoundsTimer = null;
                this.isSyncingBounds = false;
            }, 90);
        }
        if (sideChanged) this.broadcastState();
    }

    async ensureDrawerWindow() {
        if (this.drawerWindow && !this.drawerWindow.isDestroyed()) return this.drawerWindow;
        if (this._initPromise) return this._initPromise;
        this._initPromise = (async () => {
            const cfg = this.configStore.load();
            const b = this.computeDockedBounds();
            this.currentSide = b.side;

            const win = new BrowserWindow({
                x: b.x,
                y: b.y,
                width: b.width,
                height: b.height,
                minWidth: 420,
                minHeight: 500,
                frame: false,
                show: false,
                skipTaskbar: true,
                title: 'Aurora Studio · Flow 工作区',
                backgroundColor: '#1a1c20',
                alwaysOnTop: this.getAlwaysOnTop(),
                webPreferences: {
                    preload: path.join(__dirname, 'preload-flow-drawer.js'),
                    contextIsolation: true,
                    nodeIntegration: false
                }
            });
            this.drawerWindow = win;
            this.applyTopLevel(this.getAlwaysOnTop());

            this.flowView = new WebContentsView({
                webPreferences: {
                    session: this.flowSession,
                    preload: path.join(__dirname, 'preload-flow.js'),
                    contextIsolation: true,
                    nodeIntegration: false,
                    sandbox: true,
                    backgroundThrottling: false
                }
            });

            this.flowView.webContents.setWindowOpenHandler(({ url }) => {
                if (/^https?:\/\//i.test(String(url || ''))) {
                    shell.openExternal(url).catch(() => {});
                }
                return { action: 'deny' };
            });

            this.flowView.webContents.on('did-navigate', () => {
                this.refreshFlowCookieState().then(() => this.broadcastState()).catch(() => {});
            });
            this.flowView.webContents.on('did-navigate-in-page', () => this.broadcastState());
            this.flowView.webContents.on('did-finish-load', () => {
                this.refreshFlowCookieState().then(() => this.broadcastState()).catch(() => {});
            });

            win.contentView.addChildView(this.flowView);
            this.layoutFlowView();

            win.on('resize', () => {
                if (!this.drawerWindow || this.drawerWindow.isDestroyed()) return;
                if (!this.isSyncingBounds) {
                    const [w] = this.drawerWindow.getSize();
                    if (w >= 420 && w <= 1500) this.drawerWidth = w;
                }
                this.layoutFlowView();
            });

            // 手动拖动后靠近 Photoshop 左右边缘自动吸附
            win.on('moved', () => {
                if (!this.drawerOpen || this.detached || this.isSyncingBounds) return;
                if (this._snapTimer) clearTimeout(this._snapTimer);
                this._snapTimer = setTimeout(() => {
                    this._snapTimer = null;
                    if (!this.drawerWindow || this.drawerWindow.isDestroyed() || !this.drawerOpen) return;
                    const psBounds = this.getPsBounds();
                    const mainWin = this.getMainWindow();
                    const anchor = psBounds || ((mainWin && !mainWin.isDestroyed()) ? mainWin.getBounds() : null);
                    if (!anchor) return;
                    const cur = this.drawerWindow.getBounds();
                    const threshold = 26;
                    let side = null;
                    if (Math.abs(cur.x - (anchor.x - cur.width - DRAWER_GAP)) <= threshold) side = 'left';
                    else if (Math.abs(cur.x - (anchor.x + anchor.width + DRAWER_GAP)) <= threshold) side = 'right';
                    if (side) {
                        this.preferredSide = side;
                        this.syncPositionToMain();
                        this.emitLog('info', 'Flow 弹窗已吸附到' + (psBounds ? ' Photoshop ' : '主窗口') + (side === 'left' ? '左侧' : '右侧'));
                    }
                }, 160);
            });

            win.on('close', (ev) => {
                if (!app.isQuitting) {
                    ev.preventDefault();
                    this.closeDrawer();
                }
            });

            await win.loadFile(path.join(__dirname, '..', 'renderer', 'flow-drawer.html'));
            this.flowView.webContents.loadURL(cfg.flowUrl || 'https://labs.google/fx/tools/flow').catch(() => {});
            return win;
        })();
        try {
            return await this._initPromise;
        } finally {
            this._initPromise = null;
        }
    }

    async openDrawer(focus = true) {
        await this.ensureDrawerWindow();
        if (!this.drawerWindow || this.drawerWindow.isDestroyed()) return false;
        this.drawerOpen = true;
        if (!this.detached) this.syncPositionToMain();
        this.applyTopLevel(this.getAlwaysOnTop());
        this.layoutFlowView();
        this.drawerWindow.setOpacity(0.25);
        if (focus) {
            this.drawerWindow.show();
            this.drawerWindow.focus();
        } else if (typeof this.drawerWindow.showInactive === 'function') {
            this.drawerWindow.showInactive();
        } else {
            this.drawerWindow.show();
        }
        setTimeout(() => {
            if (this.drawerWindow && !this.drawerWindow.isDestroyed()) this.drawerWindow.setOpacity(1);
        }, 45);
        this.broadcastState();
        this.emitLog('info', '已展开 Flow 侧展工作区（' + (this.currentSide === 'left' ? '左侧贴边' : '右侧贴边') + '）');
        return true;
    }

    closeDrawer() {
        this.drawerOpen = false;
        if (this.drawerWindow && !this.drawerWindow.isDestroyed()) {
            this.drawerWindow.hide();
        }
        this.broadcastState();
        return false;
    }

    async toggleDrawer(forceOpen) {
        const want = typeof forceOpen === 'boolean' ? forceOpen : !this.drawerOpen;
        return want ? this.openDrawer(true) : this.closeDrawer();
    }

    /** 随 Photoshop 窗口移动时保持贴边（由主进程定时/追踪器触发）。 */
    followAnchor() {
        if (this.drawerOpen && !this.detached) this.syncPositionToMain();
    }

    setDetached(val) {
        this.detached = !!val;
        if (!this.detached && this.drawerOpen) this.syncPositionToMain();
        this.broadcastState();
        return this.detached;
    }

    copyDataUrlToClipboard(dataUrl) {
        if (!dataUrl) return false;
        try {
            const img = nativeImage.createFromDataURL(String(dataUrl));
            if (!img.isEmpty()) {
                clipboard.writeImage(img);
                return true;
            }
        } catch (ignore) {}
        return false;
    }

    async executeAssistedGeneration(task) {
        const cfg = this.configStore.load();
        const primaryImage = (task.contextMode !== 'text-continue' && Array.isArray(task.images) && task.images[0])
            ? task.images[0]
            : '';

        this.stagedTask = {
            taskId: task.taskId,
            origin: task.origin || task.protocol || 'zhuang-desktop',
            prompt: task.prompt || '',
            primaryImage,
            imageCount: task.contextMode === 'text-continue' ? 0 : (Array.isArray(task.images) ? task.images.length : 0),
            contextMode: task.contextMode || 'image-edit',
            waitingForClick: false
        };

        if (cfg.autoCopyImageToClipboard !== false && primaryImage) {
            this.copyDataUrlToClipboard(primaryImage);
        }

        const wasClosed = !this.drawerOpen;
        await this.openDrawer(true);
        if (wasClosed) {
            await new Promise((r) => setTimeout(r, 260));
        }

        this.setStatus('正在传入选区与提示词…', true);

        try {
            if (!this.flowView || this.flowView.webContents.isDestroyed()) {
                return { success: false, error: '内置 Flow 视图未就绪' };
            }
            const result = await runAssistedFlowWorkflow(this.flowView.webContents, task, cfg, {
                onLog: (lv, msg) => this.emitLog(lv, msg),
                onStatus: (text) => this.setStatus(text, true),
                onReadyForManualClick: () => {
                    if (this.stagedTask && this.stagedTask.taskId === task.taskId) {
                        this.stagedTask.waitingForClick = true;
                        this.layoutFlowView();
                        this.broadcastState();
                    }
                }
            });
            if (result && result.success) {
                this.completedReturns += 1;
                this.setStatus('已抓回成图', false);
            } else {
                this.setStatus('任务未完成', false);
            }
            return result;
        } catch (err) {
            this.setStatus('任务异常', false);
            return { success: false, error: err && err.message ? err.message : String(err) };
        } finally {
            if (this.stagedTask && this.stagedTask.taskId === task.taskId) {
                this.stagedTask = null;
                this.layoutFlowView();
                this.broadcastState();
            }
        }
    }

    async nav(action) {
        await this.ensureDrawerWindow();
        if (!this.flowView || this.flowView.webContents.isDestroyed()) return false;
        const wc = this.flowView.webContents;
        if (action === 'back' && wc.canGoBack()) wc.goBack();
        else if (action === 'forward' && wc.canGoForward()) wc.goForward();
        else if (action === 'reload') wc.reload();
        else if (action === 'home') wc.loadURL(this.configStore.load().flowUrl || 'https://labs.google/fx/tools/flow');
        return true;
    }

    async navGo(url) {
        await this.ensureDrawerWindow();
        if (!this.flowView || this.flowView.webContents.isDestroyed()) return false;
        let target = String(url || '').trim();
        if (!target) return false;
        if (!/^https?:\/\//i.test(target)) target = 'https://' + target;
        this.flowView.webContents.loadURL(target);
        return true;
    }

    async manualReturn() {
        const cfg = this.configStore.load();
        const minEdge = Math.min(384, cfg.minImageEdge || 512);
        if (!this.flowView || this.flowView.webContents.isDestroyed()) {
            return { success: false, error: 'Flow 页面未加载' };
        }
        const captured = await captureLatestImageFromPage(this.flowView.webContents, minEdge, (lv, m) => this.emitLog(lv, m));
        if (!captured || !captured.success) {
            this.emitLog('warn', '手动抓图失败：' + ((captured && captured.error) || '未找到大图'));
            return captured || { success: false, error: '未找到大图' };
        }
        const resolved = this.bridgeServer.resolveActiveTaskManually(captured.images);
        if (resolved) {
            this.stagedTask = null;
            this.completedReturns += 1;
            this.layoutFlowView();
            this.emitLog('ok', '已手动抓取 Flow 最新成图并回传');
            this.setStatus('已抓回成图', false);
            return { success: true, resolved: true };
        }
        return { success: false, resolved: false, error: '当前没有等待回传的生成任务' };
    }

    cancelTask() {
        const ok = this.bridgeServer ? this.bridgeServer.cancelActiveTask('手动取消') : false;
        this.stagedTask = null;
        this.layoutFlowView();
        if (ok) this.setStatus('已取消', false);
        else this.broadcastState();
        return { ok };
    }

    async saveConfig(patch) {
        const prev = this.configStore.load();
        const next = this.configStore.save(patch || {});
        if (prev.proxyMode !== next.proxyMode || prev.proxyUrl !== next.proxyUrl) {
            await this.applyProxyConfig(next);
        }
        this.broadcastState();
        return next;
    }

    copyStagedImage() {
        if (!this.stagedTask || !this.stagedTask.primaryImage) return false;
        const ok = this.copyDataUrlToClipboard(this.stagedTask.primaryImage);
        if (ok) this.emitLog('info', '已复制当前选区图到剪贴板，可在 Flow 中 Ctrl+V');
        return ok;
    }

    copyStagedPrompt() {
        if (!this.stagedTask || !this.stagedTask.prompt) return false;
        clipboard.writeText(this.stagedTask.prompt);
        this.emitLog('info', '已复制当前提示词到剪贴板');
        return true;
    }

    async openExternal() {
        const url = String((this.configStore && this.configStore.load().flowUrl) || 'https://labs.google/fx/tools/flow').trim();
        if (!/^https?:\/\//i.test(url)) return false;
        await shell.openExternal(url);
        return true;
    }

    async start() {
        this.configStore = createConfigStore(app.getPath('userData'));
        this.importLegacyProxyConfigIfNeeded();
        const cfg = this.configStore.load();

        this.flowSession = session.fromPartition('persist:google-flow');
        await this.applyProxyConfig(cfg);
        await this.refreshFlowCookieState();

        this.bridgeServer = createBridgeServer({
            onLog: (lv, msg) => this.emitLog(lv, msg),
            onExtUpdate: () => this.broadcastState(),
            getApiKey: () => this.configStore.load().apiKey || '',
            getStatus: () => ({
                mode: 'assisted-manual-generate',
                browserChannel: 'embedded',
                embedded: this.getEmbeddedStatus(),
                completedReturns: this.completedReturns,
                flowUrl: this.getEmbeddedStatus().url,
                statusText: this.currentStatusText
            }),
            onAbort: () => {
                this.stagedTask = null;
                this.layoutFlowView();
                this.setStatus('已取消', false);
            },
            onGenerate: (task) => this.executeAssistedGeneration(task)
        });

        try {
            const started = await this.bridgeServer.start(Number(cfg.port) || 18765, cfg.bindHost || '127.0.0.1');
            this.activePort = started.port;
            this.activeHost = started.host;
            this.emitLog('ok', '内置 Flow 协作服务已启动（http://' + this.activeHost + ':' + this.activePort + '）');
        } catch (err) {
            this.emitLog('warn', '端口 18765 已被外部 Flow 占用，将自动复用外部服务或本地侧展视图');
            this.activePort = Number(cfg.port) || 18765;
        }

        // 后台预热 Flow 侧展窗口（隐藏状态），点击弹出时零延迟秒开
        setTimeout(() => {
            this.ensureDrawerWindow().catch(() => {});
        }, 900);
    }

    async stop() {
        if (this.bridgeServer) {
            try { await this.bridgeServer.stop(); } catch (ignore) {}
            this.bridgeServer = null;
        }
        if (this.drawerWindow && !this.drawerWindow.isDestroyed()) {
            try { this.drawerWindow.destroy(); } catch (ignore) {}
            this.drawerWindow = null;
        }
    }
}

module.exports = { FlowDrawerController };
