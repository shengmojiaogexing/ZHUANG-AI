/* ============================================================
 * Aurora Studio Bridge v1.2.0 — 极简 Photoshop UXP 桥接客户端
 * 连接桌面端 ws://127.0.0.1:19876，代理 PS 选区采集、精确回贴、校色与一键中性灰。
 * ============================================================ */
(function (root) {
    'use strict';

    var BRIDGE_VERSION = '1.2.6';
    var BRIDGE_TOKEN = 'aurora-bridge-v1-local';
    var ENDPOINT = 'ws://127.0.0.1:19876';
    var RETRY_MIN = 1200;
    var RETRY_MAX = 6000;

    var ws = null;
    var retryTimer = null;
    var retryDelay = RETRY_MIN;
    var connected = false;
    var rpcCount = 0;
    var logs = [];
    var lastDocSig = '';
    var neutralGrayReady = null;

    function $(id) { return document.getElementById(id); }

    function nowText() {
        var d = new Date();
        return String(d.getHours()).padStart(2, '0') + ':' +
            String(d.getMinutes()).padStart(2, '0') + ':' +
            String(d.getSeconds()).padStart(2, '0');
    }

    function pushLog(msg, kind) {
        logs.push({ time: nowText(), msg: String(msg || ''), kind: kind || '' });
        if (logs.length > 40) logs.shift();
        renderLogs();
    }

    function esc(s) {
        return String(s == null ? '' : s)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    }

    function renderLogs() {
        var box = $('logList');
        if (!box) return;
        if (!logs.length) {
            box.innerHTML = '<div class="br-log-empty">打开桌面版 Aurora Studio 后将自动连接。</div>';
            return;
        }
        box.innerHTML = logs.map(function (it) {
            return '<div class="br-log-item' + (it.kind ? (' is-' + it.kind) : '') + '">' +
                '<span class="br-log-t">' + esc(it.time) + '</span>' + esc(it.msg) + '</div>';
        }).join('');
        box.scrollTop = box.scrollHeight;
    }

    function setConnectedUi(on, note) {
        connected = !!on;
        var card = $('statusCard');
        var dot = $('statusDot');
        var text = $('statusText');
        if (card) card.classList.toggle('is-online', connected);
        if (dot) dot.classList.toggle('is-on', connected);
        if (text) text.textContent = connected ? '已连接桌面端 Aurora Studio' : (note || '等待桌面端连接…');
    }

    function sendMsg(obj) {
        if (!ws || ws.readyState !== 1) return false;
        try {
            ws.send(JSON.stringify(obj));
            return true;
        } catch (err) {
            return false;
        }
    }

    function serializeDoc(doc) {
        if (!doc) return null;
        return {
            id: Number(doc.id),
            name: String(doc.name || '未命名文档'),
            width: root.HuanmengCore ? (root.HuanmengCore.toNumber(doc.width) || 0) : Number(doc.width || 0),
            height: root.HuanmengCore ? (root.HuanmengCore.toNumber(doc.height) || 0) : Number(doc.height || 0)
        };
    }

    function readOpenDocIds() {
        try {
            var ps = typeof require === 'function' ? require('photoshop') : null;
            var docs = ps && ps.app && ps.app.documents;
            if (!docs) return [];
            var ids = [];
            for (var i = 0; i < docs.length; i++) {
                var id = Number(docs[i] && docs[i].id);
                if (isFinite(id) && id > 0) ids.push(id);
            }
            return ids;
        } catch (ignore) {
            return [];
        }
    }

    function readDocLight() {
        if (!root.HuanmengPS || !root.HuanmengPS.isAvailable()) {
            return { available: false, doc: null, docIds: [] };
        }
        try {
            var doc = root.HuanmengPS.getActiveDocument();
            return { available: true, doc: serializeDoc(doc), docIds: readOpenDocIds() };
        } catch (err) {
            return { available: true, doc: null, docIds: [] };
        }
    }

    function updateDocUi(pushIfChanged) {
        var info = readDocLight();
        var el = $('docText');
        var doc = info.doc;
        if (el) {
            el.textContent = doc
                ? ('当前文档：' + doc.name + ' (' + Math.round(doc.width) + '×' + Math.round(doc.height) + ')')
                : '当前文档：无打开文档';
        }
        var sig = (doc ? (doc.id + '|' + doc.name + '|' + Math.round(doc.width) + 'x' + Math.round(doc.height)) : 'none')
            + '|' + (info.docIds || []).join(',');
        if (pushIfChanged && connected && sig !== lastDocSig) {
            lastDocSig = sig;
            sendMsg({ type: 'doc_state', doc: doc, docIds: info.docIds || [] });
        } else if (!pushIfChanged) {
            lastDocSig = sig;
        }
        return info;
    }

    async function detectNeutralGraySupport() {
        if (neutralGrayReady !== null) return neutralGrayReady;
        if (!root.ZhuangNeutralGray || typeof root.ZhuangNeutralGray.generate !== 'function') {
            neutralGrayReady = false;
            return false;
        }
        if (typeof root.ZhuangNeutralGray.probeSupported === 'function') {
            try {
                neutralGrayReady = !!(await root.ZhuangNeutralGray.probeSupported());
                return neutralGrayReady;
            } catch (ignore) {
                neutralGrayReady = false;
                return false;
            }
        }
        neutralGrayReady = typeof root.ZhuangNeutralGray.isSupported === 'function'
            ? !!root.ZhuangNeutralGray.isSupported()
            : false;
        return neutralGrayReady;
    }

    async function handleRpc(req) {
        var id = req.id;
        var method = String(req.method || '');
        var p = req.params || {};
        var t0 = Date.now();
        rpcCount += 1;
        var cntEl = $('rpcCount');
        if (cntEl) cntEl.textContent = rpcCount + ' 次调用';

        try {
            var result = null;
            if (method === 'ping') {
                result = { ok: true, ts: Date.now() };
            } else if (method === 'getDocLight') {
                result = readDocLight();
            } else if (method === 'getContext') {
                if (!root.HuanmengPS || !root.HuanmengPS.isAvailable()) {
                    result = { available: false, doc: null, bounds: null, hasSelection: false, docName: '' };
                } else {
                    var doc = root.HuanmengPS.getActiveDocument();
                    if (!doc) {
                        result = { available: true, doc: null, bounds: null, hasSelection: false, docName: '' };
                    } else {
                        var sel = await root.HuanmengPS.getSelectionBounds(doc.id);
                        var canvas = await root.HuanmengPS.getCanvasBounds(doc.id);
                        result = {
                            available: true,
                            doc: serializeDoc(doc),
                            docIds: readOpenDocIds(),
                            bounds: sel || canvas,
                            canvasBounds: canvas,
                            hasSelection: !!sel,
                            docName: doc.name || '未命名文档'
                        };
                    }
                }
            } else if (method === 'hasDocument') {
                var reqDocId = (p.documentId !== null && p.documentId !== undefined && p.documentId !== '')
                    ? Number(p.documentId) : NaN;
                var found = (isFinite(reqDocId) && reqDocId > 0 && root.HuanmengPS)
                    ? root.HuanmengPS.getDocumentById(reqDocId) : null;
                result = { exists: !!found };
            } else if (method === 'selectDocument') {
                await root.HuanmengPS.selectDocument(p.documentId);
                result = { ok: true };
            } else if (method === 'captureSelectionBase64') {
                var capOpts = { documentId: p.documentId };
                if (Number(p.maxDimension) > 0) capOpts.maxDimension = Number(p.maxDimension);
                var b64 = await root.HuanmengPS.captureSelectionBase64(p.bounds, capOpts);
                pushLog('采集选区 ' + Math.round((p.bounds && p.bounds.width) || 0) + '×' + Math.round((p.bounds && p.bounds.height) || 0) + ' (' + (Date.now() - t0) + 'ms)', 'ok');
                result = { base64: b64 || '' };
            } else if (method === 'capturePreviewDataUrl') {
                var dataUrl = await root.HuanmengPS.capturePreviewDataUrl(p.bounds, {
                    maxDimension: p.maxDimension || 480,
                    documentId: p.documentId
                });
                result = { dataUrl: dataUrl || '' };
            } else if (method === 'placeOrOpen') {
                var placeOpts = Object.assign({}, p.options || {});
                if (p.fileUrl || p.filePath) {
                    placeOpts.localFileUrl = p.fileUrl || '';
                    placeOpts.localFilePath = p.filePath || '';
                    placeOpts.localFileMeta = {
                        width: Number(p.width) || 0,
                        height: Number(p.height) || 0,
                        mimeType: String(p.mimeType || '')
                    };
                }
                var placeRes = await root.HuanmengPlace.placeOrOpen(p.dataUrl || '', placeOpts);
                var cm = placeRes && placeRes.colorMatch ? placeRes.colorMatch : null;
                var notes = [];
                if (placeRes && placeRes.transport === 'local-file') notes.push('本地无损直传');
                if (placeRes && placeRes.smartObject) notes.push('智能对象保真');
                if (placeRes && placeRes.grouped) notes.push('已分组');
                if (placeRes && placeRes.layerMasked) notes.push('独立蒙版');
                else if (placeRes && placeRes.masked) notes.push('带蒙版');
                if (cm && cm.requested) {
                    notes.push(cm.applied ? '已校色' : ('校色未生效:' + (cm.error || '跳过')));
                }
                var noteTxt = notes.length ? (' · ' + notes.join(' · ')) : '';
                pushLog('精确回贴完成' + noteTxt + ' (' + ((Date.now() - t0) / 1000).toFixed(1) + 's)', (cm && cm.requested && !cm.applied) ? 'err' : 'ok');
                var placedLayerIdOut = null;
                try {
                    var rawLayerId = (placeRes && placeRes.layer && typeof root.HuanmengPS.layerIdOf === 'function')
                        ? root.HuanmengPS.layerIdOf(placeRes.layer) : NaN;
                    if (isFinite(rawLayerId) && rawLayerId > 0) placedLayerIdOut = rawLayerId;
                } catch (ignoreLayerId) {}
                result = {
                    ok: true,
                    mode: placeRes && placeRes.mode ? placeRes.mode : 'placed',
                    masked: !!(placeRes && placeRes.masked),
                    layerMasked: !!(placeRes && placeRes.layerMasked),
                    groupMasked: !!(placeRes && placeRes.groupMasked),
                    smartObject: !!(placeRes && placeRes.smartObject),
                    transport: (placeRes && placeRes.transport) || 'base64',
                    grouped: !!(placeRes && placeRes.grouped),
                    groupId: placeRes && placeRes.groupId ? placeRes.groupId : null,
                    groupName: placeRes && placeRes.groupName ? placeRes.groupName : '',
                    layerId: placedLayerIdOut,
                    targetRect: placeRes && placeRes.targetRect ? placeRes.targetRect : null,
                    colorMatch: cm
                };
            } else if (method === 'removeLayer') {
                if (!root.HuanmengPS || !root.HuanmengPS.isAvailable()) {
                    result = { ok: false, removed: false, error: 'Photoshop 暂不可用' };
                } else {
                    var rmDocId = Number(p.documentId) || 0;
                    var rmDoc = rmDocId > 0 ? root.HuanmengPS.getDocumentById(rmDocId) : root.HuanmengPS.getActiveDocument();
                    var rmLayerId = Number(p.layerId) || 0;
                    var rmLayer = (rmDoc && rmLayerId > 0 && typeof root.HuanmengPS.findLayerById === 'function')
                        ? root.HuanmengPS.findLayerById(rmDoc, rmLayerId) : null;
                    if (!rmLayer) {
                        result = { ok: true, removed: false };
                    } else {
                        await root.HuanmengPS.runInModal(async function () {
                            await rmLayer.delete();
                        }, '移除修图工作台回贴图层');
                        result = { ok: true, removed: true };
                    }
                }
            } else if (method === 'importLayerPack') {
                if (!root.HuanmengPS || !root.HuanmengPS.isAvailable()) {
                    throw new Error('Photoshop 暂不可用，无法导入图层包');
                }
                pushLog('开始导入图层包：' + ((p.manifest && p.manifest.name) || p.name || '未命名'));
                result = await root.HuanmengPS.buildLayerPack(p.manifest || p);
                pushLog('图层包已建层：' + result.layerCount + ' 层 / ' + result.groupCount + ' 组 (' + ((Date.now() - t0) / 1000).toFixed(1) + 's)', 'ok');
            } else if (method === 'exportPsd') {
                if (!root.HuanmengPS || !root.HuanmengPS.isAvailable()) {
                    throw new Error('Photoshop 暂不可用，无法导出 PSD');
                }
                result = await root.HuanmengPS.exportDocumentPsd(p.documentId, p.outPath);
                pushLog('PSD 已导出：' + result.path + ' (' + ((Date.now() - t0) / 1000).toFixed(1) + 's)', 'ok');
            } else if (method === 'neutralGray') {
                var supported = await detectNeutralGraySupport();
                if (!supported) {
                    throw new Error('当前平台未包含 TartTone 原生中性灰模块（仅 Windows x64 支持）');
                }
                pushLog('执行一键中性灰：' + (p.mode === 'lighting' ? '光影强化' : '微观匀光'));
                result = await root.ZhuangNeutralGray.generate(p.mode || 'even', {
                    opacity: p.opacity || 75,
                    onProgress: function (info) {
                        sendMsg({ type: 'rpc_progress', id: id, progress: info });
                    }
                });
                pushLog('中性灰完成：' + (result && result.name ? result.name : '') + ' (' + ((Date.now() - t0) / 1000).toFixed(1) + 's)', 'ok');
            } else {
                throw new Error('未知桥接指令：' + method);
            }
            sendMsg({ type: 'rpc_result', id: id, ok: true, result: result });
        } catch (err) {
            var msg = err && err.message ? err.message : String(err);
            pushLog('指令 ' + method + ' 失败：' + msg, 'err');
            sendMsg({ type: 'rpc_result', id: id, ok: false, error: msg });
        }
    }

    function scheduleRetry() {
        if (retryTimer) return;
        retryTimer = setTimeout(function () {
            retryTimer = null;
            connect();
        }, retryDelay);
        retryDelay = Math.min(RETRY_MAX, Math.round(retryDelay * 1.4));
    }

    function connect() {
        if (ws) return;
        if (typeof root.WebSocket !== 'function') {
            setConnectedUi(false, '当前 UXP 不支持 WebSocket');
            return;
        }
        var sock;
        try {
            sock = new root.WebSocket(ENDPOINT);
        } catch (err) {
            var cErr = err && err.message ? err.message : String(err);
            pushLog('创建连接异常：' + cErr, 'err');
            setConnectedUi(false, '连接失败，稍后重试…');
            scheduleRetry();
            return;
        }
        ws = sock;

        sock.onopen = async function () {
            if (ws !== sock) return;
            retryDelay = RETRY_MIN;
            var info = updateDocUi(false);
            var hasNg = await detectNeutralGraySupport();
            if (ws !== sock || sock.readyState !== 1) return;
            sendMsg({
                type: 'hello',
                client: 'ps-bridge',
                version: BRIDGE_VERSION,
                token: BRIDGE_TOKEN,
                hasNeutralGray: hasNg,
                doc: info.doc,
                docIds: info.docIds || []
            });
            setConnectedUi(true);
            pushLog('已连接到桌面端 Aurora Studio (v' + BRIDGE_VERSION + ')', 'ok');
        };

        sock.onmessage = function (ev) {
            var msg = null;
            try { msg = JSON.parse(String((ev && ev.data) || '{}')); } catch (ignore) { return; }
            if (!msg) return;
            if (msg.type === 'rpc') {
                handleRpc(msg);
            } else if (msg.type === 'ping') {
                sendMsg({ type: 'pong', ts: Date.now() });
            }
        };

        sock.onerror = function () {
            try { sock.close(); } catch (ignore) {}
        };

        sock.onclose = function (ev) {
            if (ws !== sock) return;
            ws = null;
            var code = ev && ev.code ? ev.code : 0;
            var reason = ev && ev.reason ? (' ' + ev.reason) : '';
            if (connected) pushLog('桌面端连接已断开 (' + code + reason + ')，自动重连…', 'err');
            else if (code && code !== 1006) pushLog('握手被拒绝 (' + code + reason + ')', 'err');
            setConnectedUi(false, '等待桌面端连接…');
            scheduleRetry();
        };
    }

    function reconnect() {
        if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
        retryDelay = RETRY_MIN;
        // 立刻刷新 UI 为“重连中”，避免旧连接 onclose 被过滤导致界面短暂残留绿色“已连接”
        setConnectedUi(false, '正在重连桌面端…');
        if (ws) {
            var old = ws;
            ws = null;
            try { old.close(); } catch (ignore) {}
        }
        pushLog('手动重连桌面端…');
        connect();
    }

    function init() {
        if (root.HuanmengPS && root.HuanmengPS.init) {
            try { root.HuanmengPS.init(); } catch (ignore) {}
        }
        var btn = $('btnReconnect');
        if (btn) btn.addEventListener('click', reconnect);
        updateDocUi(false);
        connect();
        setInterval(function () { updateDocUi(true); }, 2500);
    }

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
    else init();
})(window);
