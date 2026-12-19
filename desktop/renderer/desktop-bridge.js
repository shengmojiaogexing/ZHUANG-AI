/* ============================================================
 * desktop-bridge.js — Electron 桌面端融合桥接代理
 *
 * 1. 代理 HuanmengPS / HuanmengPlace / ZhuangNeutralGray → PS Bridge WebSocket
 * 2. 联动内置 Flow 侧展弹出工作区（左侧栏按钮 + 标题栏展开开关 + 实时状态同步）
 * 3. 联动内置快捷圆环（预设库实时同步 + Alt+右键轻点/热键唤出 + 套用到输入框）
 * ============================================================ */
(function (root) {
    'use strict';

    var desk = root.ZhuangDesktop;
    if (!desk || !desk.isDesktop) return;

    var EXPECTED_BRIDGE_VERSION = '1.2.6';
    var bridgeConnected = false;
    var bridgeVersion = '';
    var bridgeHasNeutralGray = true;
    var cachedDoc = null;
    var cachedDocIds = [];
    var alwaysOnTop = true;
    var flowState = { drawerOpen: false, embedded: {}, busy: false };
    var ringStatus = { ready: true, hotkey: 'Ctrl+Alt+R', altRightScope: 'global', altRightActive: false };
    var progressHandlers = {};
    var rpcSeq = 0;

    function isBridgeOutdated(ver) {
        if (!ver) return false;
        var a = String(ver).split('.').map(function (n) { return parseInt(n, 10) || 0; });
        var b = EXPECTED_BRIDGE_VERSION.split('.').map(function (n) { return parseInt(n, 10) || 0; });
        for (var i = 0; i < 3; i++) {
            if ((a[i] || 0) < (b[i] || 0)) return true;
            if ((a[i] || 0) > (b[i] || 0)) return false;
        }
        return false;
    }

    function log(level, scope, msg, detail) {
        if (root.ZhuangLogger && typeof root.ZhuangLogger.push === 'function') {
            root.ZhuangLogger.push(level, scope, msg, { detail: detail || '' });
        }
    }

    function parseImageSizeFromBytes(bytes) {
        if (!bytes || bytes.length < 16) return null;
        // PNG
        if (bytes.length >= 24 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4E && bytes[3] === 0x47) {
            var pw = (bytes[16] << 24) | (bytes[17] << 16) | (bytes[18] << 8) | bytes[19];
            var ph = (bytes[20] << 24) | (bytes[21] << 16) | (bytes[22] << 8) | bytes[23];
            if (pw > 0 && ph > 0) return { width: pw, height: ph };
        }
        // WebP (RIFF....WEBP + VP8 / VP8L / VP8X)
        if (bytes.length >= 30 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
            && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
            var tag = String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15]);
            if (tag === 'VP8X' && bytes.length >= 30) {
                var vw = 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16));
                var vh = 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16));
                if (vw > 0 && vh > 0) return { width: vw, height: vh };
            } else if (tag === 'VP8L' && bytes.length >= 25 && bytes[20] === 0x2F) {
                var bits = bytes[21] | (bytes[22] << 8) | (bytes[23] << 16) | (bytes[24] << 24);
                var lw = (bits & 0x3FFF) + 1;
                var lh = ((bits >> 14) & 0x3FFF) + 1;
                if (lw > 0 && lh > 0) return { width: lw, height: lh };
            } else if (tag === 'VP8 ' && bytes.length >= 30 && bytes[23] === 0x9D && bytes[24] === 0x01 && bytes[25] === 0x2A) {
                var sw = (bytes[26] | (bytes[27] << 8)) & 0x3FFF;
                var sh = (bytes[28] | (bytes[29] << 8)) & 0x3FFF;
                if (sw > 0 && sh > 0) return { width: sw, height: sh };
            }
        }
        // JPEG（跳过连续 0xFF 填充与无长度标记段）
        if (bytes[0] === 0xFF && bytes[1] === 0xD8) {
            var off = 2;
            while (off + 3 < bytes.length) {
                while (off < bytes.length && bytes[off] !== 0xFF) off++;
                while (off < bytes.length && bytes[off] === 0xFF) off++;
                if (off >= bytes.length) break;
                var marker = bytes[off++];
                if (marker === 0xD9 || marker === 0xDA) break;
                if (marker === 0x00 || marker === 0x01 || (marker >= 0xD0 && marker <= 0xD8)) continue;
                if (off + 1 >= bytes.length) break;
                var segLen = (bytes[off] << 8) | bytes[off + 1];
                if (segLen < 2) break;
                if (marker >= 0xC0 && marker <= 0xCF && marker !== 0xC4 && marker !== 0xC8 && marker !== 0xCC) {
                    if (off + 6 < bytes.length) {
                        var jh = (bytes[off + 3] << 8) | bytes[off + 4];
                        var jw = (bytes[off + 5] << 8) | bytes[off + 6];
                        if (jw > 0 && jh > 0) return { width: jw, height: jh };
                    }
                    break;
                }
                off += segLen;
            }
        }
        return null;
    }

    function parseImageSizeFromDataUrl(dataUrl) {
        if (typeof dataUrl !== 'string') return null;
        var m = dataUrl.match(/^data:image\/[a-zA-Z0-9.+-]+;base64,([A-Za-z0-9+/=\s]+)/i);
        if (!m) return null;
        try {
            var b64 = m[1].replace(/\s+/g, '');
            // 先读前 128KB Base64（支持大 EXIF/ICC），未命中再全量解码一次
            var headLen = Math.min(b64.length, 131072);
            headLen -= headLen % 4;
            var bin = atob(b64.slice(0, headLen));
            var bytes = new Uint8Array(bin.length);
            for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
            var size = parseImageSizeFromBytes(bytes);
            if (size || headLen >= b64.length) return size;
            var fullBin = atob(b64);
            var fullBytes = new Uint8Array(fullBin.length);
            for (var j = 0; j < fullBin.length; j++) fullBytes[j] = fullBin.charCodeAt(j);
            return parseImageSizeFromBytes(fullBytes);
        } catch (ignore) {}
        return null;
    }

    function updateDesktopTitlebarUi() {
        var pinBtn = document.getElementById('deskPinBtn');
        var pinTxt = document.getElementById('deskPinText');
        if (pinBtn) pinBtn.classList.toggle('is-pinned', alwaysOnTop);
        if (pinTxt) pinTxt.textContent = alwaysOnTop ? '已置顶' : '置顶';

        var bBadge = document.getElementById('deskBridgeBadge');
        var bDot = document.getElementById('deskBridgeDot');
        var bTxt = document.getElementById('deskBridgeText');
        var outdated = bridgeConnected && isBridgeOutdated(bridgeVersion);
        if (bBadge) {
            bBadge.classList.toggle('is-online', bridgeConnected && !outdated);
            bBadge.title = !bridgeConnected
                ? '未连接 Photoshop 桥接：点击一键安装 PS 桥接插件'
                : (outdated
                    ? ('当前 PS 桥接端为旧版 v' + bridgeVersion + '，点击一键升级至 v' + EXPECTED_BRIDGE_VERSION + ' 并重启 PS')
                    : ('Photoshop 桥接已连接 v' + (bridgeVersion || EXPECTED_BRIDGE_VERSION) + ' (127.0.0.1:19876)'));
            bBadge.style.cursor = (!bridgeConnected || outdated) ? 'pointer' : 'default';
            bBadge.style.borderColor = outdated ? '#e59a24' : '';
            bBadge.style.color = outdated ? '#e59a24' : '';
        }
        if (bDot) bDot.className = 'wx-dot ' + (outdated ? 'is-warn' : (bridgeConnected ? 'is-green' : ''));
        if (bTxt) {
            bTxt.textContent = !bridgeConnected
                ? '安装 PS 桥接'
                : (outdated ? ('升级桥接 v' + EXPECTED_BRIDGE_VERSION) : 'PS 桥接已连');
        }

        var flowBtn = document.getElementById('deskFlowBtn');
        var flowTxt = document.getElementById('deskFlowText');
        if (flowBtn) flowBtn.classList.toggle('is-open', !!flowState.drawerOpen);
        if (flowTxt) flowTxt.textContent = flowState.drawerOpen ? '收起 Flow' : '展开 Flow';

        var railFlow = document.getElementById('btnRailFlowToggle');
        var railDot = document.getElementById('railFlowDot');
        if (railFlow) railFlow.classList.toggle('is-open', !!flowState.drawerOpen);
        if (railDot) {
            var emb = flowState.embedded || {};
            railDot.className = 'wx-flow-rail-dot' + (flowState.busy ? ' is-busy' : ((emb.ready || emb.onProject) ? ' is-ready' : ''));
        }

        if (root.ZhuangAppHooks && typeof root.ZhuangAppHooks.renderPsStatus === 'function') {
            root.ZhuangAppHooks.renderPsStatus();
        }
    }

    function pushPresetsToBuiltinRing() {
        if (!root.MalouStore || typeof root.MalouStore.ringPresetGroups !== 'function') return;
        try {
            var groups = root.MalouStore.ringPresetGroups();
            desk.syncRingPresets(groups).then(function (st) {
                if (st) ringStatus = st;
            }).catch(function () {});
        } catch (ignore) {}
    }

    /* ---------------- 代理 HuanmengPS ---------------- */

    root.HuanmengPS = {
        init: function () { return bridgeConnected; },
        isAvailable: function () { return bridgeConnected; },
        getActiveDocument: function () { return bridgeConnected ? cachedDoc : null; },
        getDocumentById: function (docId) {
            if (!bridgeConnected) return null;
            var id = (docId !== null && docId !== undefined && docId !== '') ? Number(docId) : NaN;
            if (!isFinite(id) || id <= 0) return cachedDoc;
            if (cachedDoc && Number(cachedDoc.id) === id) return cachedDoc;
            if (Array.isArray(cachedDocIds) && cachedDocIds.indexOf(id) >= 0) return { id: id };
            return null;
        },
        hasDocument: async function (docId) {
            if (!bridgeConnected) return false;
            var id = (docId !== null && docId !== undefined && docId !== '') ? Number(docId) : NaN;
            if (!isFinite(id) || id <= 0) return false;
            try {
                var res = await desk.callBridge('hasDocument', { documentId: id }, 10000);
                return !!(res && res.exists);
            } catch (ignore) {
                return false;
            }
        },
        fetchFullContext: async function () {
            if (!bridgeConnected) {
                return { available: false, doc: null, bounds: null, canvasBounds: null, hasSelection: false, docName: '' };
            }
            var res = await desk.callBridge('getContext', {}, 30000);
            if (res && res.doc !== undefined) cachedDoc = res.doc;
            if (res && Array.isArray(res.docIds)) cachedDocIds = res.docIds;
            return res || { available: true, doc: null, bounds: null, canvasBounds: null, hasSelection: false, docName: '' };
        },
        getSelectionBounds: async function () {
            var full = await root.HuanmengPS.fetchFullContext();
            return full.hasSelection ? full.bounds : null;
        },
        getCanvasBounds: async function () {
            var full = await root.HuanmengPS.fetchFullContext();
            return full.canvasBounds || full.bounds || null;
        },
        selectDocument: async function (docId) {
            if (!bridgeConnected) return;
            await desk.callBridge('selectDocument', { documentId: docId }, 20000);
        },
        captureSelectionBase64: async function (bounds, options) {
            var opts = options || {};
            var payload = {
                bounds: bounds,
                documentId: opts.documentId || (cachedDoc ? cachedDoc.id : undefined)
            };
            if (Number(opts.maxDimension) > 0) payload.maxDimension = Number(opts.maxDimension);
            var res = await desk.callBridge('captureSelectionBase64', payload, 90000);
            return (res && res.base64) || '';
        },
        capturePreviewDataUrl: async function (bounds, options) {
            var opts = options || {};
            var res = await desk.callBridge('capturePreviewDataUrl', {
                bounds: bounds,
                documentId: opts.documentId || (cachedDoc ? cachedDoc.id : undefined),
                maxDimension: opts.maxDimension || 480
            }, 60000);
            return (res && res.dataUrl) || '';
        },
        getImageSizeFromDataUrl: parseImageSizeFromDataUrl
    };

    /* ---------------- 代理 HuanmengPlace ---------------- */

    root.HuanmengPlace = {
        placeOrOpen: async function (dataUrl, options) {
            if (!bridgeConnected) {
                throw new Error('Photoshop 桥接端未连接，请在 Photoshop 中打开「Aurora 桥接」面板');
            }
            var res = await desk.callBridge('placeOrOpen', {
                dataUrl: dataUrl,
                options: options || {}
            }, 180000);
            if (res && res.transport === 'local-file') {
                var detailTags = ['0 Base64 落盘直读'];
                if (res.smartObject) detailTags.push('智能对象保真');
                if (res.layerMasked) detailTags.push('单图层独立蒙版');
                if (res.grouped && res.groupName) detailTags.push('组：' + res.groupName);
                log('ok', '回贴', '已通过本地无损二进制直传置入 PS', detailTags.join(' · '));
            }
            if (res && res.colorMatch && res.colorMatch.requested && !res.colorMatch.applied) {
                log('warn', '校色', '自动融合校色未生效（已保留未校色回贴）', res.colorMatch.error || '');
            } else if (res && res.colorMatch && res.colorMatch.applied) {
                log('ok', '校色', '自动融合校色已应用', res.grouped && res.groupName ? ('图层组：' + res.groupName) : '');
            }
            return res;
        }
    };

    /* ---------------- 代理 ZhuangNeutralGray ---------------- */

    var existingNgModes = (root.ZhuangNeutralGray && root.ZhuangNeutralGray.MODES) || {
        even: {
            id: 'even',
            label: '微观匀光',
            blendLabel: '柔光',
            actionLabel: '生成匀光层',
            layerName: '中性灰 · 选区匀光',
            description: '柔化局部亮斑和浅阴影，保留脸部轮廓。',
            defaultOpacity: 75
        },
        lighting: {
            id: 'lighting',
            label: '光影强化',
            blendLabel: '叠加',
            actionLabel: '生成光影层',
            layerName: '中性灰 · 选区光影强化',
            description: '拉开受光面与阴影的层次，向选区边缘逐渐减弱。',
            defaultOpacity: 75
        }
    };

    root.ZhuangNeutralGray = {
        MODES: existingNgModes,
        isSupported: function () {
            return bridgeConnected ? bridgeHasNeutralGray : true;
        },
        generate: async function (mode, options) {
            if (!bridgeConnected) {
                throw new Error('Photoshop 桥接端未连接，请先在 Photoshop 中打开「Aurora 桥接」面板。');
            }
            if (!bridgeHasNeutralGray) {
                throw new Error('当前 Photoshop 桥接端未加载 TartTone 原生中性灰引擎（仅 Windows x64 支持）。');
            }
            var opts = options || {};
            var rpcId = 'ng_' + (++rpcSeq) + '_' + Date.now();
            if (typeof opts.onProgress === 'function') {
                progressHandlers[rpcId] = opts.onProgress;
            }
            try {
                return await desk.callBridge('neutralGray', {
                    mode: mode === 'lighting' ? 'lighting' : 'even',
                    opacity: opts.opacity || 75
                }, 240000, rpcId);
            } finally {
                delete progressHandlers[rpcId];
            }
        }
    };

    /* ---------------- 暴露内置圆环与 Flow 状态给 app.js ---------------- */

    root.ZhuangDesktopRuntime = {
        getFlowState: function () { return flowState; },
        getRingStatus: function () { return ringStatus; },
        syncRingPresets: pushPresetsToBuiltinRing,
        toggleFlow: function (open) { return desk.toggleFlowDrawer(open); },
        showRing: function () { return desk.showRing(); },
        setRingAltRightScope: function (scope) {
            return desk.setRingAltRightScope(scope).then(function (st) {
                if (st) ringStatus = st;
                return st;
            });
        },
        requestMacRingPermission: function () {
            if (typeof desk.requestMacRingPermission !== 'function') return Promise.resolve(ringStatus);
            return desk.requestMacRingPermission().then(function (st) {
                if (st) ringStatus = st;
                return st;
            });
        },
        saveFlowConfig: function (patch) {
            return desk.saveFlowConfig(patch);
        }
    };

    /* ---------------- 订阅主进程事件 ---------------- */

    desk.onBridgeStatus(function (st) {
        var was = bridgeConnected;
        bridgeConnected = !!(st && st.connected);
        bridgeVersion = String((st && st.clientVersion) || '');
        bridgeHasNeutralGray = !!(st && st.hasNeutralGray);
        cachedDoc = (st && st.doc) || null;
        cachedDocIds = (st && Array.isArray(st.docIds)) ? st.docIds : (cachedDoc ? [Number(cachedDoc.id)] : []);
        updateDesktopTitlebarUi();
        if (bridgeConnected && !was && root.ZhuangAppHooks && root.ZhuangAppHooks.refreshPsContext) {
            root.ZhuangAppHooks.refreshPsContext(true);
        }
    });

    desk.onBridgeDoc(function (payload) {
        if (payload && typeof payload === 'object' && ('doc' in payload || 'docIds' in payload)) {
            cachedDoc = payload.doc || null;
            if (Array.isArray(payload.docIds)) cachedDocIds = payload.docIds;
        } else {
            cachedDoc = payload || null;
        }
        if (root.ZhuangAppHooks && root.ZhuangAppHooks.refreshPsContext) {
            root.ZhuangAppHooks.refreshPsContext(true);
        }
    });

    desk.onBridgeProgress(function (ev) {
        if (!ev || !ev.id) return;
        var fn = progressHandlers[ev.id];
        if (typeof fn === 'function') {
            try { fn(ev.progress || {}); } catch (ignore) {}
        }
    });

    desk.onMainLog(function (entry) {
        if (!entry) return;
        log(entry.level || 'info', entry.scope || '桥接', entry.message || '', entry.detail || '');
    });

    desk.onTopChanged(function (ev) {
        alwaysOnTop = !!(ev && ev.alwaysOnTop);
        updateDesktopTitlebarUi();
    });

    desk.onFlowState(function (st) {
        flowState = st || flowState;
        updateDesktopTitlebarUi();
        if (root.ZhuangAppHooks && typeof root.ZhuangAppHooks.onDesktopStateChanged === 'function') {
            root.ZhuangAppHooks.onDesktopStateChanged();
        }
    });

    desk.onRingStatus(function (st) {
        ringStatus = st || ringStatus;
        if (root.ZhuangAppHooks && typeof root.ZhuangAppHooks.onDesktopStateChanged === 'function') {
            root.ZhuangAppHooks.onDesktopStateChanged();
        }
    });

    desk.onRingApplyPreset(function (payload) {
        if (root.ZhuangAppHooks && typeof root.ZhuangAppHooks.applyRingPreset === 'function') {
            root.ZhuangAppHooks.applyRingPreset(payload);
        }
    });

    function initDesktopUi() {
        document.documentElement.classList.add('is-desktop-app');
        if (desk.platform === 'darwin') document.documentElement.classList.add('is-macos');

        // 展示桌面端专属左侧栏入口（Flow 侧展）
        var sep = document.getElementById('railDeskSep');
        var tools = document.getElementById('railDeskTools');
        if (sep) sep.classList.remove('hidden');
        if (tools) tools.classList.remove('hidden');

        var railFlowBtn = document.getElementById('btnRailFlowToggle');
        if (railFlowBtn) {
            railFlowBtn.addEventListener('click', function () { desk.toggleFlowDrawer(); });
        }

        // 侧栏修图入口（人像精修 / 节点图 / 图层包 / 自动修图 四合一工作台）
        var panelBindings = [
            ['btnRailRetouch', 'suite']
        ];
        panelBindings.forEach(function (pair) {
            var btn = document.getElementById(pair[0]);
            if (btn && typeof desk.togglePanel === 'function') {
                btn.addEventListener('click', function () { desk.togglePanel(pair[1]); });
            }
        });
        if (typeof desk.getPanelStates === 'function') {
            function applyPanelState(states) {
                var map = states || {};
                panelBindings.forEach(function (pair) {
                    var btn = document.getElementById(pair[0]);
                    if (!btn) return;
                    var st = map[pair[1]];
                    btn.classList.toggle('is-open', !!(st && st.open));
                });
            }
            desk.getPanelStates().then(applyPanelState).catch(function () {});
            desk.onPanelState(applyPanelState);
        }

        var deskFlowBtn = document.getElementById('deskFlowBtn');
        if (deskFlowBtn) {
            deskFlowBtn.addEventListener('click', function () { desk.toggleFlowDrawer(); });
        }

        var bridgeBadge = document.getElementById('deskBridgeBadge');
        if (bridgeBadge) {
            bridgeBadge.addEventListener('click', function () {
                var outdated = bridgeConnected && isBridgeOutdated(bridgeVersion);
                if ((!bridgeConnected || outdated) && typeof desk.installPsBridge === 'function') {
                    desk.installPsBridge().catch(function () {});
                }
            });
        }

        var pinBtn = document.getElementById('deskPinBtn');
        if (pinBtn) {
            pinBtn.addEventListener('click', async function () {
                var res = await desk.setAlwaysOnTop(!alwaysOnTop);
                alwaysOnTop = !!(res && res.alwaysOnTop);
                updateDesktopTitlebarUi();
            });
        }
        var minBtn = document.getElementById('deskMinBtn');
        if (minBtn) minBtn.addEventListener('click', function () { desk.minimize(); });
        var closeBtn = document.getElementById('deskCloseBtn');
        if (closeBtn) closeBtn.addEventListener('click', function () { desk.close(); });

        desk.getWindowState().then(function (ws) {
            alwaysOnTop = !(ws && ws.alwaysOnTop === false);
            updateDesktopTitlebarUi();
        }).catch(function () {});

        desk.getBridgeStatus().then(function (st) {
            bridgeConnected = !!(st && st.connected);
            bridgeVersion = String((st && st.clientVersion) || '');
            bridgeHasNeutralGray = !!(st && st.hasNeutralGray);
            cachedDoc = (st && st.doc) || null;
            cachedDocIds = (st && Array.isArray(st.docIds)) ? st.docIds : (cachedDoc ? [Number(cachedDoc.id)] : []);
            updateDesktopTitlebarUi();
            if (bridgeConnected && root.ZhuangAppHooks && root.ZhuangAppHooks.refreshPsContext) {
                root.ZhuangAppHooks.refreshPsContext(true);
            }
        }).catch(function () {});

        desk.getFlowState().then(function (st) {
            if (st) flowState = st;
            updateDesktopTitlebarUi();
        }).catch(function () {});

        desk.getRingStatus().then(function (st) {
            if (st) ringStatus = st;
        }).catch(function () {});

        // 同步预设库到内置快捷圆环
        setTimeout(pushPresetsToBuiltinRing, 200);
    }

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initDesktopUi);
    else initDesktopUi();
})(window);
