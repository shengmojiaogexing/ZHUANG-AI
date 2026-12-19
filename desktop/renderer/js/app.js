/* Aurora Studio v5.9 · 微信风格极简旗舰版
 * 生图渠道：Google Flow（可侧展弹出 · 自动判定传选区/续改）· GRS · New API
 * 对话渠道：GRS · New API（支持带选区视觉问答 + 一键发去生图）
 */
(function (root) {
    'use strict';

    var PAGES = {
        create: '生图',
        quick: '快速',
        chat: '对话',
        gray: '中性灰',
        runninghub: 'RunningHub',
        comfyui: 'ComfyUI',
        presets: '预设整理',
        history: '历史',
        logs: '后台日志',
        settings: '设置'
    };

    var state = {
        page: 'quick',
        settings: null,
        ui: null,
        context: { available: false, doc: null, bounds: null, hasSelection: false, docName: '' },
        referenceImages: [],
        results: {},
        createBusy: false,
        capturingSelection: false,
        activeTasks: [],
        taskSeq: 0,
        flowQueue: [],
        flowRunning: false,
        createAbort: null,
        chatBusy: false,
        chatAbort: null,
        polishBusy: false,
        polishAbort: null,
        polishPrevText: null,
        chatVision: true,
        chatSession: null,
        chatModel: '',
        flowOnline: false,
        flowOnProject: false,
        lastFlow: null, // { docId, boundsKey, sentHash, afterPlaceHash, ts }
        activePopover: '',
        settingsTab: '',
        googleToolsOpen: true,
        logFilter: 'all',
        presetMgrCat: '',
        presetMgrQuery: '',
        presetMgrEditId: '',
        presetMgrEditorOpen: false,
        presetMgrRenaming: false,
        presetMgrCollapsed: {},
        grayBusy: false,
        grayMode: 'even',
        grayOpacity: 75,
        grayStatus: { kind: 'idle', text: '先在画布上圈出要处理的区域。', progress: 0 },
        grayLogs: [],
        clash: null,
        clashLastErrorToast: '',
        clashNodes: null,
        clashNodesLoading: false,
        clashNodesError: '',
        appInfo: null,
        appNotice: { announcements: [], announcement: null, release: null, fetchedAt: 0, error: '' },
        appUpdate: {
            checking: false, available: false, forced: false, latestVersion: '', currentVersion: '',
            release: null, phase: 'idle', percent: 0, loaded: 0, total: 0, speed: 0, error: '',
            downloaded: null, installing: false, checkError: '', autoInstallTimer: null
        }
    };

    function logInfo(scope, msg, opts) { if (root.ZhuangLogger) root.ZhuangLogger.info(scope, msg, opts); }
    function logOk(scope, msg, opts) { if (root.ZhuangLogger) root.ZhuangLogger.ok(scope, msg, opts); }
    function logWarn(scope, msg, opts) { if (root.ZhuangLogger) root.ZhuangLogger.warn(scope, msg, opts); }
    function logErr(scope, msg, opts) { if (root.ZhuangLogger) root.ZhuangLogger.err(scope, msg, opts); }

    function sendDesktopNotify(title, body, force) {
        if (!force && state.ui && state.ui.notifyOnComplete === false) return Promise.resolve({ ok: false, reason: 'disabled' });
        if (root.ZhuangDesktop && typeof root.ZhuangDesktop.notify === 'function') {
            return root.ZhuangDesktop.notify({
                title: String(title || 'Aurora Studio'),
                body: String(body || '生成已完成')
            }).catch(function () { return { ok: false }; });
        }
        try {
            if (typeof root.Notification === 'function' && root.Notification.permission === 'granted') {
                new root.Notification(String(title || 'Aurora Studio'), { body: String(body || '生成已完成') });
                return Promise.resolve({ ok: true, mode: 'web' });
            }
        } catch (ignore) {}
        return Promise.resolve({ ok: false, reason: 'unavailable' });
    }

    function formatDuration(ms) {
        var sec = Math.max(0, (Number(ms) || 0) / 1000);
        if (sec < 60) return sec.toFixed(1) + 's';
        var mins = Math.floor(sec / 60);
        var rem = Math.floor(sec % 60);
        return String(mins).padStart(2, '0') + ':' + String(rem).padStart(2, '0');
    }

    function $(id) { return document.getElementById(id); }

    function qAll(scope, selector) {
        var list = (scope || document).querySelectorAll(selector);
        var out = [];
        for (var i = 0; i < list.length; i++) out.push(list[i]);
        return out;
    }

    function esc(text) {
        return String(text == null ? '' : text)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
    }

    function renderInputShell(opts) {
        var o = opts || {};
        var cls = 'wx-input-shell' + (o.compact ? ' is-compact' : '');
        var inputCls = o.inputClass || 'wx-input';
        var type = o.type || 'text';
        var styleAttr = o.style ? (' style="' + esc(o.style) + '"') : '';
        var eyeHtml = o.showEye
            ? '<span class="wx-input-eye" data-eye-for="' + esc(o.id || '') + '" role="button" tabindex="0">显示</span>'
            : '';
        return '<div class="' + cls + '"' + styleAttr + '>' +
            '<div class="wx-input-clip">' +
                '<input class="' + esc(inputCls) + '" id="' + esc(o.id || '') + '" type="' + esc(type) + '" uxp-quiet="true" value="' + esc(o.value || '') + '" placeholder="' + esc(o.placeholder || '') + '" />' +
            '</div>' +
            eyeHtml +
        '</div>';
    }

    function bindInputShells(scope) {
        qAll(scope || document, '.wx-input-shell').forEach(function (shell) {
            var inp = shell.querySelector('input');
            if (!inp) return;
            inp.addEventListener('focus', function () { shell.classList.add('is-focused'); });
            inp.addEventListener('blur', function () { shell.classList.remove('is-focused'); });
            shell.addEventListener('click', function (e) {
                e.stopPropagation();
                if (e.target && typeof e.target.closest === 'function' && e.target.closest('.wx-input-eye')) return;
                if (e.target !== inp) {
                    try { inp.focus(); } catch (ignore) {}
                }
            });
            var eye = shell.querySelector('.wx-input-eye');
            if (eye) {
                eye.addEventListener('click', function (e) {
                    e.stopPropagation();
                    var showing = inp.type === 'text';
                    inp.type = showing ? 'password' : 'text';
                    eye.textContent = showing ? '显示' : '隐藏';
                });
            }
        });
    }

    function toast(msg) {
        var el = $('toast');
        if (!el) return;
        el.textContent = String(msg || '');
        el.classList.add('is-show');
        clearTimeout(toast._t);
        toast._t = setTimeout(function () { el.classList.remove('is-show'); }, 2200);
    }

    function pixelFingerprint(base64) {
        if (!base64 || typeof base64 !== 'string') return '';
        var len = base64.length;
        var mid = Math.floor(len / 2);
        return len + ':' + base64.slice(0, 48) + ':' + base64.slice(mid, mid + 48) + ':' + base64.slice(-48);
    }

    function boundsKeyOf(bounds) {
        if (!bounds) return '';
        return [
            Math.round(bounds.left || 0),
            Math.round(bounds.top || 0),
            Math.round(bounds.width || 0),
            Math.round(bounds.height || 0)
        ].join(',');
    }

    /* ---------------- 设置与外观 ---------------- */

    var SUPPORTED_IMG_PROVIDERS = ['google-flow', 'google', 'vertex-ai', 'grs', 'newapi', 'momo'];
    var SUPPORTED_CHAT_PROVIDERS = ['google', 'vertex-ai', 'grs', 'newapi', 'momo'];

    function channelLabel(ch) {
        var map = {
            'google-flow': 'Flow 本地',
            google: 'AI Studio',
            'vertex-ai': 'Vertex AI',
            grs: 'GRS',
            newapi: 'New API',
            momo: '墨墨API'
        };
        var aliasKey = ch === 'newapi' ? 'newApiLabel' : (ch === 'momo' ? 'momoLabel' : '');
        var alias = aliasKey && state.settings ? String(state.settings[aliasKey] || '').trim() : '';
        return alias || map[ch] || ch || 'Flow 本地';
    }

    /* 自动获取到的模型只放在内存缓存里，不写入设置，避免把临时列表当默认值存下来 */
    var _fetchedModels = {};
    root.AuroraModelCache = {
        get: function (provider, kind) { return fetchedModels(provider, kind); }
    };

    function fetchedModels(provider, kind) {
        var rec = _fetchedModels[provider];
        if (!rec) return [];
        var list = (kind === 'chat' ? rec.chat : rec.image) || [];
        return list.slice();
    }

    function mergeModelIds(base, extra) {
        var out = [];
        var seen = {};
        (base || []).concat(extra || []).forEach(function (id) {
            var key = String(id == null ? '' : id).trim();
            if (!key || seen[key.toLowerCase()]) return;
            seen[key.toLowerCase()] = true;
            out.push(key);
        });
        return out;
    }

    function customModelsForChannel(ch, settingsObj) {
        var s = settingsObj || state.settings || {};
        var base = [];
        if (ch === 'google') base = parseCustomModelList(s.googleCustomModels);
        else if (ch === 'vertex-ai') base = parseCustomModelList(s.vertexCustomModels);
        else if (ch === 'grs') base = parseCustomModelList(s.grsCustomModels);
        else if (ch === 'newapi') base = parseCustomModelList(s.newApiCustomModels);
        else if (ch === 'momo') base = parseCustomModelList(s.momoCustomModels);
        return mergeModelIds(base, fetchedModels(ch, 'image'));
    }

    /* 对话（文字）模型与生图模型分开存放，互不干扰 */
    function chatCustomModelsForChannel(ch, settingsObj) {
        var s = settingsObj || state.settings || {};
        var base = [];
        if (ch === 'momo') base = parseCustomModelList(s.momoChatCustomModels);
        else if (ch === 'newapi') base = parseCustomModelList(s.newApiChatCustomModels);
        return mergeModelIds(base, fetchedModels(ch, 'chat'));
    }

    function defaultImgModelForChannel(ch, settingsObj) {
        var groups = root.MalouData.modelGroups || [];
        for (var i = 0; i < groups.length; i++) {
            if (groups[i].provider === ch && groups[i].models && groups[i].models.length) {
                return groups[i].models[0].value;
            }
        }
        var customs = customModelsForChannel(ch, settingsObj);
        if (customs.length) {
            return customs[0].indexOf('/') > -1 ? customs[0] : (ch + '/' + customs[0]);
        }
        return 'google-flow/flow-auto';
    }

    function defaultChatModelForChannel(ch, settingsObj) {
        var groups = root.MalouData.chatModelGroups || [];
        for (var i = 0; i < groups.length; i++) {
            if (groups[i].provider === ch && groups[i].models && groups[i].models.length) {
                return groups[i].models[0].value;
            }
        }
        var customs = customModelsForChannel(ch, settingsObj);
        if (customs.length) {
            return customs[0].indexOf('/') > -1 ? customs[0] : (ch + '/' + customs[0]);
        }
        return '';
    }

    function chatModelsForChannel(ch) {
        var groups = root.MalouData.chatModelGroups || [];
        for (var i = 0; i < groups.length; i++) {
            if (groups[i].provider === ch && groups[i].models) return groups[i].models;
        }
        return [];
    }

    function polishModelOptionsHtml(settingsObj, ch) {
        var cur = String((settingsObj && settingsObj.polishModel) || '');
        var list = chatModelsForChannel(ch);
        var html = '<option value="">跟随「对话」页当前模型</option>';
        var found = false;
        for (var i = 0; i < list.length; i++) {
            var hit = cur === list[i].value;
            if (hit) found = true;
            html += '<option value="' + esc(list[i].value) + '"' + (hit ? ' selected' : '') + '>' + esc(list[i].name) + '</option>';
        }
        if (cur && !found) {
            html += '<option value="' + esc(cur) + '" selected>' + esc(cur) + '</option>';
        }
        return html;
    }

    function getActiveChannel() {
        var ch = state.settings && state.settings.activeChannel;
        if (ch && SUPPORTED_IMG_PROVIDERS.indexOf(ch) >= 0) return ch;
        var parsed = root.MalouData.parseProvider(state.settings && state.settings.imgModel);
        return SUPPORTED_IMG_PROVIDERS.indexOf(parsed) >= 0 ? parsed : 'google-flow';
    }

    /* ---------------- 内置 Clash（AI Studio / Flow 渠道自动代理） ---------------- */

    var _lastClashSyncSignature = '';
    var _lastClashSyncPromise = null;
    var _clashNodeEpoch = 0;

    function isAutoClashChannel(ch) {
        return ch === 'google' || ch === 'google-flow';
    }

    function clashApiHost() {
        var s = state.settings || {};
        var d = (root.HuanmengCore && root.HuanmengCore.DEFAULTS) || {};
        var raw = s.googleApiUrl || d.googleApiUrl || 'https://generativelanguage.googleapis.com';
        try {
            if (root.HuanmengCore && typeof root.HuanmengCore.hostnameOfUrl === 'function') {
                return root.HuanmengCore.hostnameOfUrl(raw);
            }
        } catch (ignore) {}
        return '';
    }

    function currentFlowProxyMode() {
        try {
            var rt = root.ZhuangDesktopRuntime;
            var st = rt && typeof rt.getFlowState === 'function' ? rt.getFlowState() : null;
            var mode = st && st.config ? String(st.config.proxyMode || 'system') : 'system';
            if (mode === 'custom' || mode === 'direct' || mode === 'system') return mode;
        } catch (ignore) {}
        return 'system';
    }

    function clashFlowModeLabel(mode) {
        if (mode === 'custom') return '自定义代理';
        if (mode === 'direct') return '直连';
        return '系统代理';
    }

    function clashStatusInfo(st) {
        var autoOn = !state.settings || state.settings.googleAutoClash !== false;
        var ch = getActiveChannel();
        var isWin = !!(root.ZhuangDesktop && root.ZhuangDesktop.platform === 'win32');
        if (!autoOn) return { dot: '', text: '已关闭：AI Studio / Flow 不会自动启动内置 Clash', canRetry: false };
        if (!isWin) return { dot: 'is-warn', text: '内置 Clash 仅支持 Windows；当前系统不会自动启动', canRetry: false };
        if (!st) {
            return {
                dot: '',
                text: isAutoClashChannel(ch) ? '正在检查内置 Clash…' : '已开启：仅 AI Studio / Flow 渠道自动启动内置 Clash',
                canRetry: false
            };
        }
        if (st.supported === false) return { dot: 'is-warn', text: '内置 Clash 仅支持 Windows；当前系统不会自动启动', canRetry: false };
        if (st.phase === 'starting') return { dot: 'is-warn', text: '正在启动内置 Clash…（首次可能需要几秒）', canRetry: false };
        if (st.phase === 'error') return { dot: 'is-err', text: '启动失败：' + (st.error || '未知错误'), canRetry: true };
        if (!st.available || st.phase === 'unavailable') {
            return { dot: 'is-err', text: '未找到内置 Clash 启动器（Aurora AI 代理启动器）', canRetry: true };
        }
        if (st.enabled && st.coreRunning) {
            var proxyText = '127.0.0.1:' + (st.proxyPort || 17890);
            if (ch === 'google-flow') {
                return { dot: 'is-green', text: '已自动开启 · ' + proxyText + '（Flow 使用此代理）', canRetry: false };
            }
            return {
                dot: 'is-green',
                text: '已自动开启 · ' + proxyText + '（仅 Google AI Studio 走此代理）',
                canRetry: false
            };
        }
        if (st.coreRunning) {
            return {
                dot: '',
                text: '内置 Clash 内核已在运行，等待绑定 ' + (ch === 'google-flow' ? 'Flow' : 'Google AI Studio'),
                canRetry: true
            };
        }
        if (!isAutoClashChannel(ch)) return { dot: '', text: '已开启：仅切换到 AI Studio / Flow 渠道时自动启动', canRetry: false };
        return { dot: '', text: '内置 Clash 自动待命', canRetry: false };
    }

    function updateGoogleClashStatusUi(st) {
        var info = clashStatusInfo(st);
        var el = $('googleClashStatus');
        if (el) el.innerHTML = '<span class="wx-dot ' + info.dot + '"></span>' + esc(info.text);
        var retryBtn = $('googleClashRetry');
        if (retryBtn) retryBtn.style.display = info.canRetry ? 'inline-flex' : 'none';
        return info;
    }

    function applyClashState(st) {
        if (!st) return;
        var wasRunning = !!(state.clash && state.clash.coreRunning);
        state.clash = st;
        updateGoogleClashStatusUi(st);
        updateFlowAutoClashHintUi();
        var autoOn = !state.settings || state.settings.googleAutoClash !== false;
        var problem = st.phase === 'error'
            ? (st.error || '启动失败')
            : (st.phase === 'unavailable' ? (st.error || '内置 Clash 不可用') : '');
        if (problem && autoOn && st.supported !== false && isAutoClashChannel(getActiveChannel())
            && problem !== state.clashLastErrorToast) {
            state.clashLastErrorToast = problem;
            toast('内置 Clash：' + problem);
        } else if (!problem) {
            state.clashLastErrorToast = '';
        }
        var stopped = !st.coreRunning && (st.phase === 'idle' || st.phase === 'error' || st.phase === 'unavailable');
        if (stopped) {
            if (state.clashNodes || state.clashNodesLoading || state.clashNodesError) _clashNodeEpoch++;
            state.clashNodes = null;
            state.clashNodesError = '';
            state.clashNodesLoading = false;
        } else if (st.coreRunning && !wasRunning) {
            state.clashNodesError = '';
        }
        if (state.page === 'settings' && isAutoClashChannel(getActiveChannel())) {
            updateGoogleClashNodeUi();
            maybeAutoLoadClashNodes();
        }
    }

    function googleClashRowHtml(s) {
        var info = clashStatusInfo(state.clash);
        var autoOn = !s || s.googleAutoClash !== false;
        return '<div class="wx-row-between">' +
            '<div class="wx-row-info">' +
                '<span class="wx-row-title">AI Studio / Flow 自动开启内置 Clash</span>' +
                '<span class="wx-row-sub wx-row-status" id="googleClashStatus">' +
                    '<span class="wx-dot ' + info.dot + '"></span>' + esc(info.text) +
                '</span>' +
            '</div>' +
            '<div class="wx-pm-toolbar-btns">' +
                '<div class="wx-set-btn" id="googleClashRetry" role="button" title="重新检测并启动内置 Clash" style="margin-right:6px;display:' + (info.canRetry ? 'inline-flex' : 'none') + ';">重试</div>' +
                '<div class="wx-switch' + (autoOn ? ' is-on' : '') + '" id="swGoogleAutoClash" role="button" title="AI Studio / Flow 渠道自动启动；其他渠道不启动"></div>' +
            '</div>' +
        '</div>';
    }

    function clashNodeOptionsHtml(nodes, selected) {
        var groups = [];
        var manual = [];
        (nodes || []).forEach(function (n) {
            if (!n || typeof n !== 'object' || !n.name) return;
            if (n.isGroup) groups.push(n);
            else manual.push(n);
        });
        function optionHtml(n) {
            var label = n.name;
            if (n.isGroup && n.now) label += ' → ' + n.now;
            else if (!n.isGroup && Number(n.delay) > 0) label += ' · ' + Math.round(Number(n.delay)) + 'ms';
            var health = state.clashNodes && state.clashNodes.health;
            if (n.name === selected && health && health.ok === false) label += ' · 当前连接失败';
            return '<option value="' + esc(n.name) + '"' + (n.name === selected ? ' selected' : '') + '>' + esc(label) + '</option>';
        }
        var html = '';
        if (groups.length) html += '<optgroup label="自动策略组">' + groups.map(optionHtml).join('') + '</optgroup>';
        if (manual.length) html += '<optgroup label="手动节点（' + manual.length + '）">' + manual.map(optionHtml).join('') + '</optgroup>';
        return html || '<option value="">（暂无可用节点）</option>';
    }

    function clashNodeHintInfo() {
        var st = state.clash || {};
        var isWin = !!(root.ZhuangDesktop && root.ZhuangDesktop.platform === 'win32');
        if (!isWin) return '内置 Clash 仅支持 Windows';
        if (state.clashNodesLoading) return '正在读取节点列表…';
        if (state.clashNodesError) return state.clashNodesError;
        if (!st.coreRunning) {
            if (st.phase === 'error') return '内置 Clash 启动失败：' + (st.error || '未知错误');
            if (st.phase === 'starting') return '正在启动内置 Clash…';
            return '内置 Clash 未运行，点击「读取节点」启动并读取节点列表';
        }
        if (!state.clashNodes || !state.clashNodes.nodes || !state.clashNodes.nodes.length) {
            return '点击「刷新」读取 Clash 节点列表';
        }
        var selected = state.clashNodes.selected || st.selectedNode || '';
        var actual = state.clashNodes.actualNode || '';
        var base = '';
        if (selected && actual && selected !== actual) base = '当前：' + selected + ' → ' + actual;
        else if (selected) base = '当前节点：' + selected;
        else base = '请选择 Clash 节点';
        var health = state.clashNodes.health;
        if (health) {
            if (health.ok) {
                var ms = Math.round(Number(health.delay) || 0);
                base += '；连接测试正常' + (ms > 0 ? '（' + ms + 'ms）' : '');
            } else {
                base += '；连接测试失败' + (health.error ? '（' + health.error + '）' : '')
                    + '，建议换节点或选择「AI自动优选」';
            }
        }
        return base;
    }

    function googleClashNodeFieldHtml() {
        var st = state.clash || {};
        var nodes = state.clashNodes;
        var isWin = !!(root.ZhuangDesktop && root.ZhuangDesktop.platform === 'win32');
        var canPick = !!(isWin && st.coreRunning && nodes && nodes.nodes && nodes.nodes.length && !state.clashNodesLoading);
        var selected = (nodes && nodes.selected) || st.selectedNode || '';
        var options = nodes && nodes.nodes && nodes.nodes.length
            ? clashNodeOptionsHtml(nodes.nodes, selected)
            : '<option value="">（尚未读取节点）</option>';
        return '<div class="wx-field">' +
            '<span class="wx-field-label">内置 Clash 节点</span>' +
            '<div class="wx-set-input-row">' +
                '<select class="wx-set-select" id="setGoogleClashNode" style="flex:1;min-width:0;width:auto;"' + (canPick ? '' : ' disabled') + '>' + options + '</select>' +
                '<div class="wx-set-btn" id="setGoogleClashNodeRefresh" role="button">' + (state.clashNodesLoading ? '读取中…' : (st.coreRunning ? '刷新' : '读取节点')) + '</div>' +
            '</div>' +
            '<div class="wx-set-hint" id="googleClashNodeHint">' + esc(clashNodeHintInfo()) + '</div>' +
        '</div>';
    }

    function updateGoogleClashNodeUi() {
        var selectEl = $('setGoogleClashNode');
        var refreshBtn = $('setGoogleClashNodeRefresh');
        var hintEl = $('googleClashNodeHint');
        if (!selectEl && !refreshBtn && !hintEl) return;
        var st = state.clash || {};
        var nodes = state.clashNodes;
        var isWin = !!(root.ZhuangDesktop && root.ZhuangDesktop.platform === 'win32');
        var canPick = !!(isWin && st.coreRunning && nodes && nodes.nodes && nodes.nodes.length && !state.clashNodesLoading);
        var selected = (nodes && nodes.selected) || st.selectedNode || '';
        if (selectEl) {
            selectEl.innerHTML = nodes && nodes.nodes && nodes.nodes.length
                ? clashNodeOptionsHtml(nodes.nodes, selected)
                : '<option value="">（尚未读取节点）</option>';
            selectEl.disabled = !canPick;
        }
        if (refreshBtn) refreshBtn.textContent = state.clashNodesLoading ? '读取中…' : (st.coreRunning ? '刷新' : '读取节点');
        if (hintEl) hintEl.textContent = clashNodeHintInfo();
    }

    function maybeAutoLoadClashNodes() {
        if (!root.ZhuangDesktop || typeof root.ZhuangDesktop.listClashNodes !== 'function') return;
        if (!isAutoClashChannel(getActiveChannel())) return;
        if (!state.clash || !state.clash.coreRunning) return;
        if (state.clashNodesLoading || state.clashNodes || state.clashNodesError) return;
        loadClashNodes({ ensure: false, silent: true });
    }

    function loadClashNodes(opts) {
        var o = opts || {};
        if (!root.ZhuangDesktop || typeof root.ZhuangDesktop.listClashNodes !== 'function') {
            return Promise.resolve(null);
        }
        if (!isAutoClashChannel(getActiveChannel())) return Promise.resolve(null);
        if (state.clashNodesLoading) return Promise.resolve(null);
        state.clashNodesLoading = true;
        state.clashNodesError = '';
        updateGoogleClashNodeUi();
        var epoch = _clashNodeEpoch;
        return Promise.resolve(root.ZhuangDesktop.listClashNodes({ ensure: !!o.ensure })).then(function (res) {
            if (epoch !== _clashNodeEpoch) return res;
            state.clashNodesLoading = false;
            if (res && res.ok) {
                state.clashNodes = res;
                state.clashNodesError = '';
            } else {
                state.clashNodesError = '读取节点失败：' + ((res && res.error) || '未知错误');
                if (!o.silent) toast(state.clashNodesError);
            }
            updateGoogleClashNodeUi();
            return res;
        }).catch(function (err) {
            if (epoch !== _clashNodeEpoch) return null;
            state.clashNodesLoading = false;
            state.clashNodesError = '读取节点失败：' + ((err && err.message) || String(err || '未知错误'));
            if (!o.silent) toast(state.clashNodesError);
            updateGoogleClashNodeUi();
            return null;
        });
    }

    function selectClashNode(nodeName) {
        if (!nodeName) return;
        if (!root.ZhuangDesktop || typeof root.ZhuangDesktop.selectClashNode !== 'function') return;
        var selectEl = $('setGoogleClashNode');
        if (selectEl) selectEl.disabled = true;
        var hintEl = $('googleClashNodeHint');
        if (hintEl) hintEl.textContent = '正在切换节点：' + nodeName + '…';
        var epoch = _clashNodeEpoch;
        Promise.resolve(root.ZhuangDesktop.selectClashNode({ node: nodeName })).then(function (res) {
            if (epoch !== _clashNodeEpoch) return;
            if (res && res.ok) {
                state.clashNodes = res;
                state.clashNodesError = '';
                if (res.health && res.health.ok === false) {
                    toast(res.warning ? (res.warning + '；节点连接测试失败') : '已切换节点，但连接测试失败，请换一个节点');
                } else if (res.warning) {
                    toast(res.warning);
                } else if (res.health && res.health.ok) {
                    toast('已切换节点：' + nodeName + (Number(res.health.delay) > 0 ? '（' + Math.round(Number(res.health.delay)) + 'ms）' : ''));
                } else {
                    toast('已切换节点：' + nodeName);
                }
            } else {
                state.clashNodesError = '切换节点失败：' + ((res && res.error) || '未知错误');
                toast(state.clashNodesError);
            }
            updateGoogleClashNodeUi();
        }).catch(function (err) {
            if (epoch !== _clashNodeEpoch) return;
            state.clashNodesError = '切换节点失败：' + ((err && err.message) || String(err || '未知错误'));
            toast(state.clashNodesError);
            updateGoogleClashNodeUi();
        });
    }

    function flowAutoClashHintText() {
        var autoOn = !state.settings || state.settings.googleAutoClash !== false;
        var isWin = !!(root.ZhuangDesktop && root.ZhuangDesktop.platform === 'win32');
        var savedMode = clashFlowModeLabel(currentFlowProxyMode());
        if (!isWin) return '内置 Clash 仅支持 Windows；Flow 按上面的「' + savedMode + '」访问。';
        if (!autoOn) return '自动内置 Clash 已关闭：Flow 按上面的「' + savedMode + '」访问。';
        var st = state.clash || {};
        if (st.phase === 'starting') {
            return '正在启动内置 Clash：就绪后 Flow 会自动走内置 Clash（Flow 当前的「' + savedMode + '」设置暂不生效；关闭上方自动开关可改回）。';
        }
        if (!st.coreRunning) {
            return '自动内置 Clash 尚未就绪：就绪后 Flow 会自动走内置 Clash（Flow 当前的「' + savedMode + '」设置暂不生效）。';
        }
        return '内置 Clash 已就绪：使用 Flow 时会自动走内置 Clash（Flow 当前的「' + savedMode + '」设置暂不生效）；关闭上方自动开关后按 Flow 代理设置访问。';
    }

    function updateFlowAutoClashHintUi() {
        var el = $('flowAutoClashHint');
        if (el) el.textContent = flowAutoClashHintText();
    }

    function syncAutoClash(force) {
        if (!root.ZhuangDesktop || typeof root.ZhuangDesktop.syncGoogleClash !== 'function') {
            return Promise.resolve(null);
        }
        var ch = getActiveChannel();
        var autoEnabled = !state.settings || state.settings.googleAutoClash !== false;
        var apiHost = clashApiHost();
        var signature = ch + '|' + (autoEnabled ? '1' : '0') + '|' + apiHost;
        if (!force && signature === _lastClashSyncSignature) {
            return _lastClashSyncPromise || Promise.resolve(state.clash);
        }
        _lastClashSyncSignature = signature;
        _lastClashSyncPromise = Promise.resolve(root.ZhuangDesktop.syncGoogleClash({
            channel: ch,
            autoEnabled: autoEnabled,
            apiHost: apiHost
        })).then(function (st) {
            if (st) applyClashState(st);
            return st;
        }).catch(function (err) {
            applyClashState(Object.assign({}, state.clash || {}, {
                phase: 'error',
                error: (err && err.message) || String(err || '内置 Clash 操作失败')
            }));
            return state.clash;
        });
        return _lastClashSyncPromise;
    }

    function loadStateSettings() {
        var s = root.HuanmengCore.getSettings();
        var ui = root.MalouStore.readUi();
        // 优先以「设置」里选中的 activeChannel 为当前生效渠道
        var rawActive = String(s.activeChannel || '').trim().toLowerCase();
        var activeChannel = SUPPORTED_IMG_PROVIDERS.indexOf(rawActive) >= 0 ? rawActive : '';
        var currentModel = s.imgModel || 'google-flow/flow-auto';
        var parsedProvider = root.MalouData.parseProvider(currentModel);
        if (!activeChannel) {
            activeChannel = SUPPORTED_IMG_PROVIDERS.indexOf(parsedProvider) >= 0 ? parsedProvider : 'google-flow';
        }
        if (parsedProvider !== activeChannel) {
            currentModel = defaultImgModelForChannel(activeChannel, s);
        }
        var found = root.MalouData.findModel(currentModel);
        state.settings = Object.assign({}, s, {
            activeChannel: activeChannel,
            imgModel: found.value
        });
        state.ui = ui;
        state.grayMode = ui.neutralGrayMode === 'lighting' ? 'lighting' : 'even';
        state.grayOpacity = Math.max(10, Math.min(100, Math.round(Number(ui.neutralGrayOpacity) || 75)));
        if (SUPPORTED_CHAT_PROVIDERS.indexOf(activeChannel) >= 0) {
            var chatProv = s.chatModel ? root.MalouData.parseProvider(s.chatModel) : '';
            state.chatModel = (s.chatModel && chatProv === activeChannel)
                ? s.chatModel
                : defaultChatModelForChannel(activeChannel, s);
        } else {
            state.chatModel = '';
        }
        if (state.chatSession && state.chatModel) {
            state.chatSession.setModel(state.chatModel);
        }
        applyAppearance();
        syncAutoClash();
    }

    function saveSettings(patch) {
        root.HuanmengCore.saveSettings(patch || {});
        loadStateSettings();
        renderTopModel();
        renderFlowModeChip();
        renderQuickOpts();
        checkSetupBanner();
        if (root.AuroraQuickLumina && typeof root.AuroraQuickLumina.onSettingsChanged === 'function') {
            root.AuroraQuickLumina.onSettingsChanged();
        }
        if (patch && (patch.momoApiKey !== undefined || patch.momoApiUrl !== undefined)) autoRefreshChannelModels('momo');
        if (patch && (patch.newApiKey !== undefined || patch.newApiUrl !== undefined)) autoRefreshChannelModels('newapi');
    }

    /* ---------------- 渠道模型自动获取 ---------------- */

    var _autoModelRefresh = {};
    var MODEL_CUSTOM_FIELD = {
        momo: 'momoCustomModels',
        newapi: 'newApiCustomModels',
        grs: 'grsCustomModels',
        google: 'googleCustomModels',
        'vertex-ai': 'vertexCustomModels'
    };

    async function refreshChannelModels(provider, silent) {
        var field = MODEL_CUSTOM_FIELD[provider];
        if (!field || !root.HuanmengProviderApi || typeof root.HuanmengProviderApi.listModels !== 'function') {
            if (!silent) toast('该渠道不支持自动拉取模型');
            return { success: false };
        }
        var res = await root.HuanmengProviderApi.listModels({ provider: provider, settings: state.settings });
        if (!res || !res.success) {
            if (!silent) toast(channelLabel(provider) + ' 模型拉取失败：' + ((res && res.error) || '未知错误'), true);
            return res || { success: false };
        }
        var imageIds = res.image || [];
        var chatIds = res.chat || [];
        _fetchedModels[provider] = { image: imageIds.slice(), chat: chatIds.slice() };
        if (root.AuroraQuickLumina && typeof root.AuroraQuickLumina.onSettingsChanged === 'function') {
            try { root.AuroraQuickLumina.onSettingsChanged(); } catch (ignore) {}
        }
        if (state.page === 'settings') renderSettingsPage();
        if (!silent) toast(channelLabel(provider) + '：已获取 ' + imageIds.length + ' 个生图模型 / ' + chatIds.length + ' 个文字模型');
        return res;
    }

    function autoRefreshChannelModels(provider) {
        if (_autoModelRefresh[provider]) return;
        if (!hasValidKeyForProvider(provider)) return;
        _autoModelRefresh[provider] = true;
        refreshChannelModels(provider, true).then(function (res) {
            if (res && res.success && res.image && res.image.length) {
                logOk('渠道', channelLabel(provider) + ' 自动获取到 ' + res.image.length + ' 个生图模型');
            }
        }).catch(function () {});
    }

    function saveUi(patch) {
        state.ui = root.MalouStore.saveUi(patch || {});
        applyAppearance();
        renderFlowModeChip();
        renderCountBadge();
        renderQuickOpts();
        updateFootHint();
    }

    var _lastThemeCls = '';
    var _lastFontScale = '';
    var _draftSaveTimer = null;
    var _lastFlowBadgeKey = '';
    var _lastPsLabel = '';

    function applyAppearance() {
        var theme = (state.ui && state.ui.theme) || 'gray';
        if (['gray', 'white', 'dark'].indexOf(theme) < 0) theme = 'gray';
        var cls = 'theme-' + theme;
        if (_lastThemeCls !== cls) {
            _lastThemeCls = cls;
            // 仅切换主题类，保留 desktop-bridge.js 挂载的 is-desktop-app / is-macos 标识
            ['theme-gray', 'theme-white', 'theme-dark'].forEach(function (c) {
                document.documentElement.classList.remove(c);
                document.body.classList.remove(c);
            });
            document.documentElement.classList.add(cls);
            document.body.classList.add(cls);
            if (root.ZhuangDesktop && typeof root.ZhuangDesktop.setTheme === 'function') {
                try { root.ZhuangDesktop.setTheme(theme); } catch (ignore) {}
            }
        }
        var scale = String((state.ui && state.ui.fontScale) || 1);
        if (_lastFontScale !== scale) {
            _lastFontScale = scale;
            document.documentElement.style.setProperty('--wx-scale', scale);
        }
        var qBtn = $('btnQuickTheme');
        if (qBtn) qBtn.textContent = theme === 'white' ? '纯白' : (theme === 'dark' ? '暗黑' : '纯灰');
        if (root.AuroraQuickLumina && typeof root.AuroraQuickLumina.onThemeChanged === 'function') {
            root.AuroraQuickLumina.onThemeChanged();
        }
    }

    function saveDraftDebounced(text) {
        if (_draftSaveTimer) clearTimeout(_draftSaveTimer);
        _draftSaveTimer = setTimeout(function () {
            _draftSaveTimer = null;
            state.ui = root.MalouStore.saveUi({ draft: text });
        }, 450);
    }

    function currentProviderId() {
        return getActiveChannel();
    }

    function isFlowSelected() {
        return currentProviderId() === 'google-flow';
    }

    function hasValidKeyForProvider(p) {
        if (p === 'google-flow') return true;
        if (p === 'google') return !!String(state.settings.googleApiKey || '').trim();
        if (p === 'vertex-ai') return !!String(state.settings.vertexApiKey || '').trim();
        if (p === 'grs') return !!String(state.settings.imgApiKey || state.settings.chatApiKey || '').trim();
        if (p === 'newapi') return !!String(state.settings.newApiKey || '').trim() && !!String(state.settings.newApiUrl || '').trim();
        if (p === 'momo') return !!String(state.settings.momoApiKey || '').trim() && !!String(state.settings.momoApiUrl || '').trim();
        return false;
    }

    function hasValidKeyForCurrent() {
        return hasValidKeyForProvider(currentProviderId());
    }

    function checkSetupBanner() {
        var banner = $('setupBanner');
        var p = currentProviderId();
        var msgMap = {
            google: '请先配置 Google AI Studio API Key',
            'vertex-ai': '请先配置 Vertex AI API Key / Token',
            newapi: '请先配置 New API 地址与密钥',
            grs: '请先配置 GRS API Key'
        };
        if (banner) {
            if (hasValidKeyForCurrent()) {
                banner.classList.add('hidden');
            } else {
                $('setupText').textContent = msgMap[p] || '请先配置当前渠道 API Key';
                banner.classList.remove('hidden');
            }
        }
        // 对话页引导条：当选择 Flow（仅生图）或当前对话渠道缺 Key 时提前告知
        var chatBanner = $('chatChannelBanner');
        var chatBannerText = $('chatBannerText');
        if (chatBanner && chatBannerText) {
            if (SUPPORTED_CHAT_PROVIDERS.indexOf(p) < 0) {
                chatBannerText.textContent = '当前渠道「' + channelLabel(p) + '」仅支持生图，请切换到对话渠道';
                chatBanner.classList.remove('hidden');
            } else if (!hasValidKeyForCurrent()) {
                chatBannerText.textContent = msgMap[p] || '请先配置当前渠道 API Key';
                chatBanner.classList.remove('hidden');
            } else {
                chatBanner.classList.add('hidden');
            }
        }
    }

    /* ---------------- PS 文档上下文与 Flow 健康探测 ---------------- */

    async function refreshPsContext(silent) {
        if (!root.HuanmengPS || !root.HuanmengPS.isAvailable()) {
            state.context = { available: false, doc: null, bounds: null, hasSelection: false, docName: '' };
            renderPsStatus();
            return state.context;
        }
        try {
            if (typeof root.HuanmengPS.fetchFullContext === 'function') {
                var full = await root.HuanmengPS.fetchFullContext();
                state.context = full || { available: false, doc: null, bounds: null, hasSelection: false, docName: '' };
            } else {
                var doc = root.HuanmengPS.getActiveDocument();
                if (!doc) {
                    state.context = { available: true, doc: null, bounds: null, hasSelection: false, docName: '' };
                } else {
                    var sel = await root.HuanmengPS.getSelectionBounds(doc.id);
                    var canvas = await root.HuanmengPS.getCanvasBounds(doc.id);
                    var bounds = sel || canvas;
                    state.context = {
                        available: true,
                        doc: doc,
                        bounds: bounds,
                        hasSelection: !!sel,
                        docName: doc.name || '未命名文档'
                    };
                }
            }
        } catch (err) {
            if (!silent) toast('读取文档失败');
        }
        renderPsStatus();
        renderFlowModeChip();
        return state.context;
    }

    function refreshPsDocLight() {
        if (!root.HuanmengPS || !root.HuanmengPS.isAvailable()) {
            state.context = { available: false, doc: null, bounds: null, hasSelection: false, docName: '' };
            renderPsStatus();
            return;
        }
        try {
            var doc = root.HuanmengPS.getActiveDocument();
            if (!doc) {
                state.context = { available: true, doc: null, bounds: null, hasSelection: false, docName: '' };
            } else if (!state.context.doc || state.context.doc.id !== doc.id) {
                var w = root.HuanmengCore.toNumber(doc.width) || 0;
                var h = root.HuanmengCore.toNumber(doc.height) || 0;
                state.context = {
                    available: true,
                    doc: doc,
                    bounds: (w > 0 && h > 0) ? { left: 0, top: 0, right: w, bottom: h, width: w, height: h } : null,
                    hasSelection: false,
                    docName: doc.name || '未命名文档'
                };
            }
        } catch (ignore) {}
        renderPsStatus();
    }

    function renderPsStatus() {
        var psPill = $('railPs');
        var psDot = $('railPsDot');
        var docText = $('docMetaShort');
        var ok = !!(root.HuanmengPS && root.HuanmengPS.isAvailable());
        var label = 'PS 未连接';
        if (ok) {
            if (!state.context.doc) {
                label = '无打开文档';
            } else {
                var b = state.context.bounds;
                label = state.context.hasSelection
                    ? ('选区 ' + Math.round(b.width) + '×' + Math.round(b.height))
                    : ('画布 ' + (b ? (Math.round(b.width) + '×' + Math.round(b.height)) : state.context.docName));
            }
        }
        var key = (ok ? '1|' : '0|') + label;
        if (_lastPsLabel === key) return;
        _lastPsLabel = key;
        if (psPill) psPill.classList.toggle('is-on', ok);
        if (psDot) psDot.className = 'wx-dot ' + (ok ? 'is-green' : '');
        if (docText) docText.textContent = label;
    }

    async function pingFlowBridge(manual) {
        var badge = $('flowHealthBadge');
        var onCreateFlow = isFlowSelected() && state.page === 'create';
        var onSettingsFlow = state.page === 'settings' && state.settingsTab === 'google-flow';
        if (badge) badge.classList.toggle('hidden', !onCreateFlow);
        if (!onCreateFlow && !onSettingsFlow && !manual) return;
        var baseUrl = String(state.settings.googleFlowApiUrl || root.HuanmengCore.DEFAULTS.googleFlowBaseUrl || 'http://127.0.0.1:18765').replace(/\/+$/, '');
        try {
            var res = await root.HuanmengCore.requestJson(baseUrl + '/health', { method: 'GET', timeout: 2500 });
            if (res.ok && res.data && res.data.ok) {
                var prevOnline = state.flowOnline;
                state.flowOnline = true;
                state.flowOnProject = !!(res.data.embedded && res.data.embedded.onProject) || !!(res.data.extension && res.data.extension.hasPromptInput);
                if (badge) {
                    badge.className = 'wx-flow-badge is-online' + (onCreateFlow ? '' : ' hidden');
                    $('flowHealthDot').className = 'wx-dot is-green';
                    $('flowHealthText').textContent = state.flowOnProject ? 'Flow 就绪' : 'Flow 已连';
                }
                if (state.page === 'settings' && prevOnline !== true && !isEditingInside('#page-settings')) renderSettingsPage();
                if (manual) toast(state.flowOnProject ? 'Flow 工作区已就绪' : 'Flow 已连接，请在 Flow 窗口进入具体项目页');
                return;
            }
        } catch (ignore) {}
        var wasOnline = state.flowOnline;
        state.flowOnline = false;
        state.flowOnProject = false;
        if (badge) {
            badge.className = 'wx-flow-badge' + (onCreateFlow ? '' : ' hidden');
            $('flowHealthDot').className = 'wx-dot';
            $('flowHealthText').textContent = 'Flow 未开';
        }
        if (state.page === 'settings' && wasOnline !== false && !isEditingInside('#page-settings')) renderSettingsPage();
        if (manual) toast('未检测到本地 Flow 服务（' + baseUrl + '）');
    }

    /* ---------------- 智能判断：Flow 传选区 vs 上下文续改 ---------------- */

    function predictAutoFlowMode() {
        if (!state.lastFlow) return 'image-edit';
        if (state.referenceImages.length > 0) return 'image-edit';
        if (!state.context.doc || !state.context.bounds) return 'image-edit';
        var docId = state.context.doc.id;
        var bKey = boundsKeyOf(state.context.bounds);
        var fresh = (Date.now() - state.lastFlow.ts) < 30 * 60 * 1000;
        if (fresh && state.lastFlow.docId === docId && state.lastFlow.boundsKey === bKey) {
            return 'text-continue';
        }
        return 'image-edit';
    }

    function renderFlowModeChip() {
        var chip = $('flowModeChip');
        var label = $('flowModeLabel');
        if (!chip || !label) return;
        if (!isFlowSelected()) {
            chip.classList.add('hidden');
            return;
        }
        chip.classList.remove('hidden');
        var mode = (state.ui && state.ui.flowMode) || 'auto';
        if (mode === 'image-edit') {
            chip.className = 'wx-flow-mode-chip';
            label.textContent = '传选区';
        } else if (mode === 'text-continue') {
            chip.className = 'wx-flow-mode-chip';
            label.textContent = '仅续改';
        } else {
            chip.className = 'wx-flow-mode-chip is-auto';
            var nextAction = predictAutoFlowMode() === 'text-continue' ? '续改' : '选区';
            label.textContent = '自动·' + nextAction;
        }
    }

    /* ---------------- 导航 & 浮层管理 ---------------- */

    function closeAllPopovers() {
        state.activePopover = '';
        ['modelPopover', 'presetPopover', 'countPopover', 'resPopover', 'aiOptsPopover'].forEach(function (id) {
            var el = $(id);
            if (el) el.classList.add('hidden');
        });
    }

    function setPage(page) {
        if (!PAGES[page]) page = 'create';
        state.page = page;
        closeAllPopovers();
        qAll(document, '.wx-page').forEach(function (el) {
            el.classList.toggle('is-active', el.id === 'page-' + page);
        });
        qAll(document, '.wx-nav-item[data-page]').forEach(function (el) {
            el.classList.toggle('is-active', el.getAttribute('data-page') === page);
        });
        if ($('pageTitle')) $('pageTitle').textContent = PAGES[page] || '';
        renderTopModel();
        pingFlowBridge(false);
        if (page === 'gray') {
            renderGrayPage();
            refreshPsContext(true);
        }
        if (page === 'runninghub' && root.AuroraWorkflowPages) {
            root.AuroraWorkflowPages.renderRunningHubPage();
            refreshPsContext(true);
        }
        if (page === 'comfyui' && root.AuroraWorkflowPages) {
            root.AuroraWorkflowPages.renderComfyUIPage();
            refreshPsContext(true);
        }
        if (page === 'presets') renderPresetsPage();
        if (page === 'quick') renderQuickPage();
        if (page === 'history') renderHistoryPage();
        if (page === 'logs') {
            if (root.ZhuangLogger) root.ZhuangLogger.markErrorsRead();
            updateLogErrBadge();
            renderLogsPage();
        }
        if (page === 'settings') renderSettingsPage();
    }

    function parseCustomModelList(raw) {
        return String(raw || '').split(/[,，\n]/).map(function (s) { return s.trim(); }).filter(Boolean);
    }

    function renderTopModel() {
        var trigger = $('modelTrigger');
        if (!trigger) return;
        var ch = getActiveChannel();
        if (state.page === 'create') {
            trigger.classList.remove('hidden');
            var m = root.MalouData.findModel(state.settings.imgModel);
            $('topModelName').textContent = m.name;
            $('modelDot').className = 'wx-dot ' + (hasValidKeyForProvider(ch) ? 'is-green' : '');
        } else if (state.page === 'chat') {
            trigger.classList.remove('hidden');
            if (SUPPORTED_CHAT_PROVIDERS.indexOf(ch) < 0 || !state.chatModel) {
                $('topModelName').textContent = channelLabel(ch) + ' · 仅生图';
                $('modelDot').className = 'wx-dot';
            } else {
                var cm = root.MalouData.chatModels.find(function (item) { return item.value === state.chatModel; });
                var prefix = ch === 'google' ? 'AI Studio · ' : (ch === 'vertex-ai' ? 'Vertex · ' : (ch === 'newapi' ? 'New API · ' : 'GRS · '));
                $('topModelName').textContent = cm ? cm.name : (prefix + root.MalouData.modelName(state.chatModel));
                $('modelDot').className = 'wx-dot ' + (hasValidKeyForProvider(ch) ? 'is-green' : '');
            }
        } else {
            trigger.classList.add('hidden');
        }
    }

    function openModelPopover() {
        var pop = $('modelPopover');
        if (!pop) return;
        if (state.activePopover === 'model') { closeAllPopovers(); return; }
        closeAllPopovers();
        state.activePopover = 'model';

        var ch = getActiveChannel();
        var chName = channelLabel(ch);
        var readyDot = '<span class="wx-dot ' + (hasValidKeyForProvider(ch) ? 'is-green' : '') + '" style="margin-right:5px;"></span>';
        var customList = customModelsForChannel(ch, state.settings);

        var html = '';
        if (state.page === 'chat') {
            if (ch === 'momo' || ch === 'newapi') customList = chatCustomModelsForChannel(ch);
            var chatGroups = (root.MalouData.chatModelGroups || []).filter(function (grp) {
                return grp.provider === ch;
            });
            if (!chatGroups.length && !customList.length) {
                html += '<div class="wx-pop-empty">当前设置渠道「' + esc(chName) + '」仅支持生图，不包含对话模型。</div>';
            } else {
                chatGroups.forEach(function (grp) {
                    html += '<div class="wx-pop-group-title">' + readyDot + esc(grp.label) + '</div>';
                    grp.models.forEach(function (item) {
                        var active = item.value.toLowerCase() === String(state.chatModel || '').toLowerCase();
                        html += '<div class="wx-pop-item' + (active ? ' is-active' : '') + '" data-pick-chat="' + esc(item.value) + '">' +
                            '<span>' + esc(item.shortName || item.name) + '</span>' +
                            (item.note ? '<span class="wx-pop-note">' + esc(item.note) + '</span>' : '') +
                        '</div>';
                    });
                });
                if (customList.length) {
                    html += '<div class="wx-pop-group-title">' + esc(chName) + ' · 自定义</div>';
                    customList.forEach(function (name) {
                        var lowName = name.toLowerCase();
                        var val = lowName.indexOf(ch + '/') === 0 ? name : (ch + '/' + name);
                        var active = val.toLowerCase() === String(state.chatModel || '').toLowerCase();
                        html += '<div class="wx-pop-item' + (active ? ' is-active' : '') + '" data-pick-chat="' + esc(val) + '">' +
                            '<span>' + esc(name) + '</span><span class="wx-pop-note">自定义</span></div>';
                    });
                }
            }
        } else {
            var imgGroups = (root.MalouData.modelGroups || []).filter(function (grp) {
                return grp.provider === ch;
            });
            imgGroups.forEach(function (grp) {
                html += '<div class="wx-pop-group-title">' + readyDot + esc(grp.label) + '</div>';
                grp.models.forEach(function (m) {
                    var active = m.value.toLowerCase() === String(state.settings.imgModel || '').toLowerCase();
                    html += '<div class="wx-pop-item' + (active ? ' is-active' : '') + '" data-pick-model="' + esc(m.value) + '">' +
                        '<span>' + esc(m.shortName || m.name) + '</span>' +
                        '<span class="wx-pop-note">' + esc(m.note) + '</span></div>';
                });
            });
            if (customList.length) {
                html += '<div class="wx-pop-group-title">' + esc(chName) + ' · 自定义</div>';
                customList.forEach(function (name) {
                    var lowName = name.toLowerCase();
                    var val = lowName.indexOf(ch + '/') === 0 ? name : (ch + '/' + name);
                    var active = val.toLowerCase() === String(state.settings.imgModel || '').toLowerCase();
                    html += '<div class="wx-pop-item' + (active ? ' is-active' : '') + '" data-pick-model="' + esc(val) + '">' +
                        '<span>' + esc(name) + '</span><span class="wx-pop-note">自定义</span></div>';
                });
            }
        }

        html += '<div class="wx-pop-footer" data-pop-goto-settings="1" role="button">' +
            '<span class="wx-pop-footer-lbl">当前渠道：' + esc(chName) + '</span>' +
            '<span class="wx-pop-footer-link">去设置切换 →</span>' +
        '</div>';

        pop.innerHTML = html;
        pop.classList.remove('hidden');

        qAll(pop, '[data-pick-model]').forEach(function (el) {
            el.addEventListener('click', function () {
                saveSettings({ imgModel: el.getAttribute('data-pick-model') });
                closeAllPopovers();
                pingFlowBridge(false);
            });
        });
        qAll(pop, '[data-pick-chat]').forEach(function (el) {
            el.addEventListener('click', function () {
                state.chatModel = el.getAttribute('data-pick-chat');
                saveSettings({ chatModel: state.chatModel });
                if (state.chatSession) state.chatSession.setModel(state.chatModel);
                closeAllPopovers();
            });
        });
        var gotoSet = pop.querySelector('[data-pop-goto-settings]');
        if (gotoSet) {
            gotoSet.addEventListener('click', function () {
                closeAllPopovers();
                state.settingsTab = ch;
                setPage('settings');
            });
        }
    }

    var _presetCategory = '';
    var _presetQuery = '';
    var _presetAdding = false;

    function renderPresetPopoverList(pop) {
        var listBox = pop.querySelector('#presetListBox');
        var countEl = pop.querySelector('#presetCountTitle');
        if (!listBox) return;
        var all = root.MalouStore.allPresets();
        var q = String(_presetQuery || '').trim().toLowerCase();
        var filtered = all.filter(function (p) {
            if (_presetCategory && String(p.category || '') !== _presetCategory) return false;
            if (!q) return true;
            return String(p.name || '').toLowerCase().indexOf(q) > -1
                || String(p.category || '').toLowerCase().indexOf(q) > -1
                || String(p.prompt || '').toLowerCase().indexOf(q) > -1;
        });
        if (countEl) countEl.textContent = '快捷预设 (' + filtered.length + ')';
        if (!filtered.length) {
            listBox.innerHTML = '<div style="padding:10px 4px;font-size:11.5px;color:var(--wx-muted);">未找到匹配的预设</div>';
            return;
        }
        listBox.innerHTML = '<div class="wx-preset-grid">' + filtered.map(function (p) {
            var isCustom = String(p.id || '').indexOf('preset_') === 0;
            return '<div class="wx-preset-pill" data-preset-id="' + esc(p.id) + '" title="' + esc(p.prompt) + '">' +
                '<span>' + esc(p.name) + '</span>' +
                (isCustom ? '<span class="wx-preset-pill-del" data-del-preset="' + esc(p.id) + '" title="删除自定义预设">×</span>' : '') +
            '</div>';
        }).join('') + '</div>';

        qAll(listBox, '[data-del-preset]').forEach(function (delEl) {
            delEl.addEventListener('click', function (e) {
                e.stopPropagation();
                if (delEl.getAttribute('data-confirm') !== '1') {
                    delEl.setAttribute('data-confirm', '1');
                    delEl.textContent = '确认?';
                    toast('再次点击确认删除该预设');
                    return;
                }
                var pid = delEl.getAttribute('data-del-preset');
                if (pid && root.MalouStore.removePreset) {
                    root.MalouStore.removePreset(pid);
                    if (root.MalouRingBridge) root.MalouRingBridge.pushState();
                    if (root.ZhuangDesktopRuntime) root.ZhuangDesktopRuntime.syncRingPresets();
                    toast('已删除自定义预设');
                    renderPresetPopoverBody();
                }
            });
        });

        qAll(listBox, '[data-preset-id]').forEach(function (el) {
            el.addEventListener('click', function () {
                var p = root.MalouStore.findPreset(el.getAttribute('data-preset-id'));
                if (p) {
                    var input = $('promptInput');
                    input.value = p.prompt;
                    input.focus();
                    saveDraftDebounced(p.prompt);
                    toast('已填入：' + p.name);
                }
                closeAllPopovers();
            });
        });
    }

    function getPresetCategories() {
        var raw = root.MalouStore && root.MalouStore.presetCategories
            ? root.MalouStore.presetCategories()
            : [];
        return raw.map(function (c) {
            if (typeof c === 'string') return { name: c, count: 0 };
            return {
                name: String((c && c.name) || '未分类'),
                count: Number(c && c.count) || 0
            };
        }).filter(function (c) { return !!c.name; });
    }

    function renderPresetPopoverBody() {
        var pop = $('presetPopover');
        if (!pop) return;
        var all = root.MalouStore.allPresets();
        var cats = getPresetCategories();
        var hasCat = cats.some(function (c) { return c.name === _presetCategory; });
        if (_presetCategory && !hasCat) _presetCategory = '';

        var manageHtml = '<span class="wx-preset-add-btn" id="btnGotoPresetsMgr" role="button" title="打开完整预设整理页">整理</span>';

        var creatorHtml = _presetAdding
            ? '<div class="wx-preset-creator" id="presetCreatorBox">' +
                '<div class="wx-preset-creator-row">' +
                    renderInputShell({ id: 'newPresetName', placeholder: '预设名称（如：精修磨皮）', compact: true, style: 'flex:1;margin-right:6px;' }) +
                    renderInputShell({ id: 'newPresetCat', value: _presetCategory || '自定义', placeholder: '分组名', compact: true, style: 'width:98px;' }) +
                '</div>' +
                '<div class="wx-preset-creator-row">' +
                    '<textarea class="wx-pm-textarea" id="newPresetPrompt" rows="2" placeholder="提示词内容（支持多行）" style="width:100%;min-height:54px;">' + esc(($('promptInput') && $('promptInput').value || '').trim()) + '</textarea>' +
                '</div>' +
                '<div class="wx-preset-creator-row" style="justify-content:flex-end;">' +
                    '<div class="wx-act-btn" id="btnCancelPreset" role="button">取消</div>' +
                    '<div class="wx-act-btn is-primary" id="btnSavePreset" role="button">保存预设</div>' +
                '</div>' +
              '</div>'
            : '';

        var tabsHtml = '<div class="wx-pm-cat-grid is-pop">' +
            '<div class="wx-pm-cat-tile' + (!_presetCategory ? ' is-active' : '') + '" data-pcat="" role="button">' +
                '<span class="wx-pm-cat-name">全部</span>' +
                '<span class="wx-pm-cat-num">' + all.length + '</span>' +
            '</div>' +
            cats.map(function (c) {
                return '<div class="wx-pm-cat-tile' + (_presetCategory === c.name ? ' is-active' : '') + '" data-pcat="' + esc(c.name) + '" role="button">' +
                    '<span class="wx-pm-cat-name">' + esc(c.name) + '</span>' +
                    '<span class="wx-pm-cat-num">' + c.count + '</span>' +
                '</div>';
            }).join('') +
            '</div>';

        pop.innerHTML =
            '<div class="wx-preset-head">' +
                '<span class="wx-pop-group-title" id="presetCountTitle" style="padding:0;">快捷预设 (' + all.length + ')</span>' +
                '<div class="wx-preset-head-right">' +
                    '<span class="wx-preset-add-btn" id="btnToggleAddPreset" role="button">' + (_presetAdding ? '收起' : '+ 新建') + '</span>' +
                    manageHtml +
                '</div>' +
            '</div>' +
            creatorHtml +
            '<div class="wx-preset-search-wrap">' +
                renderInputShell({ id: 'presetSearchInput', inputClass: 'wx-preset-search', value: _presetQuery, placeholder: '搜索预设名称、分类或关键词…', compact: true }) +
            '</div>' +
            tabsHtml +
            '<div id="presetListBox"></div>';

        bindInputShells(pop);
        renderPresetPopoverList(pop);

        var newPromptEl = pop.querySelector('#newPresetPrompt');
        if (newPromptEl) {
            newPromptEl.addEventListener('click', function (e) { e.stopPropagation(); });
        }
        var searchEl = pop.querySelector('#presetSearchInput');
        if (searchEl) {
            searchEl.addEventListener('click', function (e) { e.stopPropagation(); });
            searchEl.addEventListener('input', function () {
                _presetQuery = searchEl.value || '';
                renderPresetPopoverList(pop);
            });
        }
        var toggleAdd = pop.querySelector('#btnToggleAddPreset');
        if (toggleAdd) {
            toggleAdd.addEventListener('click', function (e) {
                e.stopPropagation();
                _presetAdding = !_presetAdding;
                renderPresetPopoverBody();
            });
        }
        var cancelAdd = pop.querySelector('#btnCancelPreset');
        if (cancelAdd) {
            cancelAdd.addEventListener('click', function (e) {
                e.stopPropagation();
                _presetAdding = false;
                renderPresetPopoverBody();
            });
        }
        var saveAdd = pop.querySelector('#btnSavePreset');
        if (saveAdd) {
            saveAdd.addEventListener('click', function (e) {
                e.stopPropagation();
                try {
                    var n = String((pop.querySelector('#newPresetName') || {}).value || '').trim();
                    var c = String((pop.querySelector('#newPresetCat') || {}).value || '').trim() || '自定义';
                    var pr = String((pop.querySelector('#newPresetPrompt') || {}).value || '').trim();
                    root.MalouStore.addPreset({ name: n, category: c, prompt: pr });
                    if (root.ZhuangDesktopRuntime && typeof root.ZhuangDesktopRuntime.syncRingPresets === 'function') {
                        root.ZhuangDesktopRuntime.syncRingPresets();
                    }
                    _presetAdding = false;
                    _presetCategory = c;
                    if (root.MalouRingBridge) root.MalouRingBridge.pushState();
                    toast('已保存预设：' + n);
                    renderPresetPopoverBody();
                } catch (err) {
                    toast(err && err.message ? err.message : '保存失败');
                }
            });
        }
        var mgrBtn = pop.querySelector('#btnGotoPresetsMgr');
        if (mgrBtn) {
            mgrBtn.addEventListener('click', function (e) {
                e.stopPropagation();
                closeAllPopovers();
                setPage('presets');
            });
        }
        qAll(pop, '[data-pcat]').forEach(function (tab) {
            tab.addEventListener('click', function (e) {
                e.stopPropagation();
                _presetCategory = tab.getAttribute('data-pcat') || '';
                renderPresetPopoverBody();
            });
        });
    }

    function openPresetPopover() {
        var pop = $('presetPopover');
        if (!pop) return;
        if (state.activePopover === 'preset') { closeAllPopovers(); return; }
        closeAllPopovers();
        state.activePopover = 'preset';
        _presetAdding = false;
        renderPresetPopoverBody();
        pop.classList.remove('hidden');
    }

    function openCountPopover() {
        var pop = $('countPopover');
        if (!pop) return;
        if (state.activePopover === 'count') { closeAllPopovers(); return; }
        closeAllPopovers();
        state.activePopover = 'count';

        var cur = state.ui.imageCount || 1;
        var html = '<div class="wx-pop-group-title">生成张数</div>';
        [1, 2, 3, 4].forEach(function (n) {
            html += '<div class="wx-pop-item' + (n === cur ? ' is-active' : '') + '" data-pick-count="' + n + '">' +
                '<span>' + n + ' 张</span></div>';
        });
        pop.innerHTML = html;
        pop.classList.remove('hidden');

        qAll(pop, '[data-pick-count]').forEach(function (el) {
            el.addEventListener('click', function () {
                saveUi({ imageCount: Number(el.getAttribute('data-pick-count')) || 1 });
                closeAllPopovers();
            });
        });
    }

    function renderCountBadge() {
        var el = $('countBadge');
        if (el) el.textContent = String((state.ui && state.ui.imageCount) || 1);
    }

    var GEMINI_ASPECT_OPTIONS = [
        { id: 'auto', name: '跟随选区' },
        { id: '1:1', name: '1:1' },
        { id: '3:4', name: '3:4' },
        { id: '4:3', name: '4:3' },
        { id: '2:3', name: '2:3' },
        { id: '3:2', name: '3:2' },
        { id: '4:5', name: '4:5' },
        { id: '5:4', name: '5:4' },
        { id: '9:16', name: '9:16' },
        { id: '16:9', name: '16:9' },
        { id: '21:9', name: '21:9' },
        { id: '1:4', name: '1:4' },
        { id: '4:1', name: '4:1' },
        { id: '1:8', name: '1:8' },
        { id: '8:1', name: '8:1' }
    ];

    var GEMINI_THINKING_OPTIONS = [
        { id: 'auto', name: '自动' },
        { id: 'MINIMAL', name: '最低' },
        { id: 'LOW', name: '低' },
        { id: 'MEDIUM', name: '中' },
        { id: 'HIGH', name: '高' }
    ];

    function normalizeStopSeqArray(raw) {
        var list = [];
        var src = Array.isArray(raw)
            ? raw
            : (typeof raw === 'string' && raw.trim() ? raw.split(/[\n,，]/) : []);
        src.forEach(function (item) {
            var t = String(item == null ? '' : item).trim();
            if (t && list.indexOf(t) < 0 && list.length < 5) list.push(t);
        });
        return list;
    }

    function thinkingLabelOf(val) {
        var key = String(val || 'auto').toUpperCase();
        if (key === 'MINIMAL') return '最低';
        if (key === 'LOW') return '低';
        if (key === 'MEDIUM') return '中';
        if (key === 'HIGH') return '高';
        return '自动';
    }

    function backgroundLabelOf(val) {
        var key = String(val || 'auto').toLowerCase();
        if (key === 'transparent') return '透明';
        if (key === 'opaque') return '实底';
        return '自动';
    }

    function buildGoogleToolsSummary(s) {
        var fmt = String((s && s.googleOutputFormat) || 'text_image').toLowerCase();
        var web = !!(s && s.googleWebSearch);
        var img = !!(s && s.googleImageSearch);
        var stops = normalizeStopSeqArray(s && s.googleStopSequences);
        var parts = [fmt === 'image_only' ? '仅图' : '图文'];
        if (web && img) parts.push('联网+搜图');
        else if (img) parts.push('搜图开');
        else if (web) parts.push('联网开');
        else parts.push('联网关');
        if (stops.length) parts.push('停词×' + stops.length);
        return {
            text: parts.join(' · '),
            active: (fmt === 'image_only' || web || img || stops.length > 0)
        };
    }

    function buildGoogleActiveTags(s) {
        var tags = [];
        var ratio = String((s && s.imageAspectRatio) || 'auto');
        var bg = String((s && s.googleBackground) || 'auto').toLowerCase();
        var think = String((s && s.googleThinkingLevel) || 'auto').toUpperCase();
        var fmt = String((s && s.googleOutputFormat) || 'text_image').toLowerCase();
        var web = !!(s && s.googleWebSearch);
        var img = !!(s && s.googleImageSearch);
        var stops = normalizeStopSeqArray(s && s.googleStopSequences);
        if (ratio && ratio !== 'auto') tags.push(ratio);
        if (bg === 'transparent') tags.push('透明底');
        else if (bg === 'opaque') tags.push('实底');
        if (think && think !== 'AUTO') tags.push('思考' + thinkingLabelOf(think));
        if (fmt === 'image_only') tags.push('仅图片');
        if (web && img) tags.push('联网+搜图');
        else if (img) tags.push('搜图开');
        else if (web) tags.push('联网开');
        if (stops.length) tags.push('停词×' + stops.length);
        return tags;
    }

    function collectModelsForChannel(ch, s) {
        var list = [];
        var seen = {};
        var groups = (root.MalouData.modelGroups || []).filter(function (g) { return g.provider === ch; });
        groups.forEach(function (g) {
            (g.models || []).forEach(function (m) {
                var key = m.value.toLowerCase();
                if (seen[key]) return;
                seen[key] = true;
                list.push({ value: m.value, label: m.shortName || m.name });
            });
        });
        customModelsForChannel(ch, s).forEach(function (name) {
            var low = name.toLowerCase();
            var val = low.indexOf(ch + '/') === 0 ? name : (ch + '/' + name);
            if (seen[val.toLowerCase()]) return;
            seen[val.toLowerCase()] = true;
            list.push({ value: val, label: root.MalouData.modelName(val) });
        });
        return list;
    }

    function renderGeminiGenParamsHtml(s, opts) {
        var o = opts || {};
        var ch = o.channel || 'google';
        var inPop = !!o.inPopover;
        var prefix = inPop ? 'popAi' : 'setAi';
        var isVertex = ch === 'vertex-ai';
        var ready = hasValidKeyForProvider(ch);
        var statusText = (isVertex ? 'Vertex AI' : 'AI Studio') + ' · ' + (ready ? '已配置' : '待填 Key');

        var models = collectModelsForChannel(ch, s);
        var curModel = String((s && s.imgModel) || '');
        if (root.MalouData.parseProvider(curModel) !== ch && models.length) {
            curModel = models[0].value;
        }
        var curRes = String((s && s.imageResolution) || 'auto');
        var curRatio = String((s && s.imageAspectRatio) || 'auto');
        var curBg = String((s && s.googleBackground) || 'auto').toLowerCase();
        var curThink = String((s && s.googleThinkingLevel) || 'auto').toUpperCase();
        if (['MINIMAL', 'LOW', 'MEDIUM', 'HIGH'].indexOf(curThink) < 0) curThink = 'auto';
        var curFmt = String((s && s.googleOutputFormat) || 'text_image').toLowerCase() === 'image_only' ? 'image_only' : 'text_image';
        var webOn = !!(s && s.googleWebSearch);
        var imgOn = !!(s && s.googleImageSearch);
        var stops = normalizeStopSeqArray(s && s.googleStopSequences);
        var summary = buildGoogleToolsSummary(s);
        var toolsOpen = !!state.googleToolsOpen;

        var resOpts = [
            { id: 'auto', name: '跟随选区' },
            { id: '512', name: '512px' },
            { id: '1K', name: '1K' },
            { id: '2K', name: '2K' },
            { id: '4K', name: '4K' },
            { id: '8K', name: '8K' }
        ];

        var stopChipsHtml = stops.length
            ? '<div class="wx-ai-stop-chips">' + stops.map(function (word, idx) {
                return '<span class="wx-stop-chip">' +
                    '<span class="wx-stop-chip-txt" title="' + esc(word) + '">' + esc(word) + '</span>' +
                    '<i class="wx-stop-chip-del" data-ai-stop-del="' + idx + '" role="button" title="移除">×</i>' +
                '</span>';
            }).join('') + '</div>'
            : '';

        return '<div class="wx-ai-panel' + (inPop ? ' is-pop' : '') + '" data-ai-params-box="' + esc(ch) + '">' +
            '<div class="wx-ai-panel-head">' +
                '<span class="wx-ai-panel-title">' + (inPop ? '生成参数' : '生成参数配置') + '</span>' +
                '<span class="wx-ai-panel-status' + (ready ? ' is-ready' : '') + '">' + esc(statusText) + '</span>' +
            '</div>' +

            '<div class="wx-ai-grid-3">' +
                '<div class="wx-ai-box wx-ai-col-model">' +
                    '<span class="wx-ai-box-lbl">模型</span>' +
                    '<select class="wx-wf-select" data-ai-field="imgModel">' +
                        models.map(function (m) {
                            var sel = m.value.toLowerCase() === curModel.toLowerCase() ? ' selected' : '';
                            return '<option value="' + esc(m.value) + '"' + sel + '>' + esc(m.label) + '</option>';
                        }).join('') +
                    '</select>' +
                '</div>' +
                '<div class="wx-ai-box wx-ai-col-res">' +
                    '<span class="wx-ai-box-lbl">画质</span>' +
                    '<select class="wx-wf-select" data-ai-field="imageResolution">' +
                        resOpts.map(function (r) {
                            return '<option value="' + esc(r.id) + '"' + (curRes === r.id ? ' selected' : '') + '>' + esc(r.name) + '</option>';
                        }).join('') +
                    '</select>' +
                '</div>' +
                '<div class="wx-ai-box wx-ai-col-ratio">' +
                    '<span class="wx-ai-box-lbl">比例</span>' +
                    '<select class="wx-wf-select" data-ai-field="imageAspectRatio">' +
                        GEMINI_ASPECT_OPTIONS.map(function (ar) {
                            return '<option value="' + esc(ar.id) + '"' + (curRatio === ar.id ? ' selected' : '') + '>' + esc(ar.name) + '</option>';
                        }).join('') +
                    '</select>' +
                '</div>' +
            '</div>' +

            '<div class="wx-ai-grid-2">' +
                '<div class="wx-ai-box wx-ai-col-bg">' +
                    '<span class="wx-ai-box-lbl">背景</span>' +
                    '<div class="wx-ai-bg-seg">' +
                        [{ id: 'auto', name: '自动' }, { id: 'opaque', name: '实底' }, { id: 'transparent', name: '透明' }].map(function (b) {
                            return '<div class="wx-ai-bg-btn' + (curBg === b.id ? ' is-active' : '') + '" data-ai-bg="' + b.id + '" role="button">' + b.name + '</div>';
                        }).join('') +
                    '</div>' +
                '</div>' +
                '<div class="wx-ai-box wx-ai-col-think">' +
                    '<span class="wx-ai-box-lbl">思考</span>' +
                    '<select class="wx-wf-select" data-ai-field="googleThinkingLevel">' +
                        GEMINI_THINKING_OPTIONS.map(function (tk) {
                            return '<option value="' + esc(tk.id) + '"' + (curThink === tk.id ? ' selected' : '') + '>' + esc(tk.name) + '</option>';
                        }).join('') +
                    '</select>' +
                '</div>' +
            '</div>' +

            '<div class="wx-ai-tools-card">' +
                '<div class="wx-ai-tools-hd" data-ai-tools-toggle="1" role="button">' +
                    '<span class="wx-ai-tools-title">输出与联网工具</span>' +
                    '<div class="wx-ai-tools-right">' +
                        '<span class="wx-ai-tools-summary' + (summary.active ? '' : ' is-muted') + '">' + esc(summary.text) + '</span>' +
                        '<span class="wx-ai-tools-arrow">' + (toolsOpen ? '▴' : '▾') + '</span>' +
                    '</div>' +
                '</div>' +
                (toolsOpen ? (
                    '<div class="wx-ai-tools-body">' +
                        '<div class="wx-ai-fmt-row">' +
                            '<span class="wx-row-title">输出格式</span>' +
                            '<div class="wx-wf-seg">' +
                                '<div class="wx-wf-seg-btn' + (curFmt === 'text_image' ? ' is-active' : '') + '" data-ai-fmt="text_image" role="button">图文并茂</div>' +
                                '<div class="wx-wf-seg-btn' + (curFmt === 'image_only' ? ' is-active' : '') + '" data-ai-fmt="image_only" role="button">仅图片</div>' +
                            '</div>' +
                        '</div>' +
                        '<div class="wx-row-between">' +
                            '<div class="wx-row-info">' +
                                '<span class="wx-row-title">Google 搜索联网</span>' +
                                '<span class="wx-row-sub">检索实时世界事实与信息参考</span>' +
                            '</div>' +
                            '<div class="wx-switch' + (webOn ? ' is-on' : '') + '" data-ai-switch="googleWebSearch" role="button"></div>' +
                        '</div>' +
                        '<div class="wx-row-between">' +
                            '<div class="wx-row-info">' +
                                '<span class="wx-row-title">Google 图像搜索</span>' +
                                '<span class="wx-row-sub">检索真实视觉参考图辅助生成</span>' +
                            '</div>' +
                            '<div class="wx-switch' + (imgOn ? ' is-on' : '') + '" data-ai-switch="googleImageSearch" role="button"></div>' +
                        '</div>' +
                        '<div class="wx-ai-stop-section">' +
                            '<span class="wx-field-label" style="margin-bottom:5px;">停止词序列 (Stop sequences · 回车添加)</span>' +
                            '<div class="wx-ai-stop-row">' +
                                renderInputShell({ id: prefix + 'StopInput', placeholder: '输入停止词后按 Enter 添加...', compact: true }) +
                                '<div class="wx-set-btn" data-ai-stop-add="1" role="button">添加</div>' +
                            '</div>' +
                            stopChipsHtml +
                        '</div>' +
                    '</div>'
                ) : '') +
            '</div>' +
        '</div>';
    }

    function bindGeminiGenParamsEvents(scope, opts) {
        if (!scope) return;
        var o = opts || {};
        var rerender = typeof o.rerender === 'function' ? o.rerender : function () {};

        qAll(scope, 'select[data-ai-field]').forEach(function (sel) {
            sel.addEventListener('click', function (e) { e.stopPropagation(); });
            sel.addEventListener('change', function (e) {
                e.stopPropagation();
                var field = sel.getAttribute('data-ai-field');
                if (!field) return;
                var patch = {};
                patch[field] = sel.value;
                saveSettings(patch);
                rerender();
            });
        });

        qAll(scope, '[data-ai-bg]').forEach(function (btn) {
            btn.addEventListener('click', function (e) {
                e.stopPropagation();
                var nextBg = btn.getAttribute('data-ai-bg') || 'auto';
                saveSettings({ googleBackground: nextBg });
                rerender();
            });
        });

        var toggleHd = scope.querySelector('[data-ai-tools-toggle]');
        if (toggleHd) {
            toggleHd.addEventListener('click', function (e) {
                e.stopPropagation();
                state.googleToolsOpen = !state.googleToolsOpen;
                rerender();
            });
        }

        qAll(scope, '[data-ai-fmt]').forEach(function (btn) {
            btn.addEventListener('click', function (e) {
                e.stopPropagation();
                var nextFmt = btn.getAttribute('data-ai-fmt') || 'text_image';
                saveSettings({ googleOutputFormat: nextFmt });
                rerender();
            });
        });

        qAll(scope, '[data-ai-switch]').forEach(function (sw) {
            sw.addEventListener('click', function (e) {
                e.stopPropagation();
                var key = sw.getAttribute('data-ai-switch');
                if (!key) return;
                var patch = {};
                patch[key] = !state.settings[key];
                saveSettings(patch);
                rerender();
            });
        });

        function addStopSequenceFromInput() {
            var inp = scope.querySelector('input[id$="StopInput"]');
            if (!inp) return;
            var val = String(inp.value || '').trim();
            if (!val) { toast('请输入停止词'); return; }
            var current = normalizeStopSeqArray(state.settings.googleStopSequences);
            if (current.indexOf(val) >= 0) {
                toast('该停止词已存在');
                inp.value = '';
                return;
            }
            if (current.length >= 5) {
                toast('Gemini API 最多支持 5 个停止词序列');
                return;
            }
            current.push(val);
            saveSettings({ googleStopSequences: current });
            rerender();
        }

        var addStopBtn = scope.querySelector('[data-ai-stop-add]');
        if (addStopBtn) {
            addStopBtn.addEventListener('click', function (e) {
                e.stopPropagation();
                addStopSequenceFromInput();
            });
        }

        var stopInp = scope.querySelector('input[id$="StopInput"]');
        if (stopInp) {
            stopInp.addEventListener('click', function (e) { e.stopPropagation(); });
            stopInp.addEventListener('keydown', function (e) {
                if (e.key === 'Enter' && !e.isComposing) {
                    e.preventDefault();
                    e.stopPropagation();
                    addStopSequenceFromInput();
                }
            });
        }

        qAll(scope, '[data-ai-stop-del]').forEach(function (del) {
            del.addEventListener('click', function (e) {
                e.stopPropagation();
                var idx = parseInt(del.getAttribute('data-ai-stop-del'), 10);
                var current = normalizeStopSeqArray(state.settings.googleStopSequences);
                if (!isNaN(idx) && idx >= 0 && idx < current.length) {
                    current.splice(idx, 1);
                    saveSettings({ googleStopSequences: current });
                    rerender();
                }
            });
        });
    }

    function renderAiOptsPopover() {
        var pop = $('aiOptsPopover');
        if (!pop) return;
        var ch = getActiveChannel();
        pop.innerHTML = renderGeminiGenParamsHtml(state.settings, { channel: ch, inPopover: true });
        bindInputShells(pop);
        bindGeminiGenParamsEvents(pop, { rerender: renderAiOptsPopover });
    }

    function openAiOptsPopover() {
        var pop = $('aiOptsPopover');
        if (!pop) return;
        if (state.activePopover === 'aiOpts') { closeAllPopovers(); return; }
        closeAllPopovers();
        state.activePopover = 'aiOpts';
        renderAiOptsPopover();
        pop.classList.remove('hidden');
    }

    function renderQuickOpts() {
        var ch = getActiveChannel();
        var isGeminiDirect = (ch === 'google' || ch === 'vertex-ai');

        var resChip = $('btnQuickRes');
        var resLbl = $('quickResLabel');
        var rawRes = (state.settings && state.settings.imageResolution) || 'auto';
        var allow8K = (isGeminiDirect || ch === 'newapi' || ch === 'momo') &&
            /nano[-_ ]?banana[-_ ]?3/i.test(String((state.settings && state.settings.imgModel) || ''));
        var curRes = (!allow8K && rawRes === '8K') ? '4K' : ((!isGeminiDirect && rawRes === '512') ? '1K' : rawRes);
        if (resLbl) resLbl.textContent = curRes === 'auto' ? '自动' : curRes;
        if (resChip) {
            // Flow 本地协作由网页端自身控制清晰度，在 Flow 渠道下隐藏无效的清晰度芯片，保持 448px 底部单行清爽
            resChip.classList.toggle('hidden', isFlowSelected());
            resChip.classList.toggle('is-on', curRes !== 'auto');
        }

        var aiChip = $('btnQuickAiOpts');
        var aiDot = $('quickAiOptsDot');
        var aiLbl = $('quickAiOptsLabel');
        if (aiChip) {
            aiChip.classList.toggle('hidden', !isGeminiDirect);
            if (isGeminiDirect) {
                var tags = buildGoogleActiveTags(state.settings);
                var active = tags.length > 0;
                aiChip.classList.toggle('is-on', active);
                if (aiDot) aiDot.className = 'wx-dot ' + (active ? 'is-green' : '');
                if (aiLbl) aiLbl.textContent = '参数';
                aiChip.title = active
                    ? ('已启用参数：' + tags.join(' · ') + '（点击调整）')
                    : 'Google AI Studio / Vertex AI 生成参数（比例 / 背景 / 思考 / 联网搜图 / 停止词）';
            }
        }

        var cmChip = $('btnQuickColorMatch');
        var cmDot = $('quickColorMatchDot');
        var cmOn = !!(state.ui && state.ui.autoColorMatch);
        if (cmChip) cmChip.classList.toggle('is-on', cmOn);
        if (cmDot) cmDot.className = 'wx-dot ' + (cmOn ? 'is-green' : '');
    }

    function openResPopover() {
        var pop = $('resPopover');
        if (!pop) return;
        if (state.activePopover === 'res') { closeAllPopovers(); return; }
        closeAllPopovers();
        state.activePopover = 'res';

        var ch = getActiveChannel();
        var isGeminiDirect = (ch === 'google' || ch === 'vertex-ai');
        var rawCur = (state.settings && state.settings.imageResolution) || 'auto';
        var allow8K = (isGeminiDirect || ch === 'newapi' || ch === 'momo') &&
            /nano[-_ ]?banana[-_ ]?3/i.test(String((state.settings && state.settings.imgModel) || ''));
        var cur = (!allow8K && rawCur === '8K') ? '4K' : ((!isGeminiDirect && rawCur === '512') ? '1K' : rawCur);
        var opts = [
            { id: 'auto', name: '自动清晰度', note: '智能匹配' }
        ];
        if (isGeminiDirect) {
            opts.push({ id: '512', name: '512px 极速', note: '省额' });
        }
        opts.push(
            { id: '1K', name: '1K 标清', note: '快速' },
            { id: '2K', name: '2K 高清', note: '推荐' },
            { id: '4K', name: '4K 超清', note: '精细' }
        );
        if (allow8K) {
            opts.push({ id: '8K', name: '8K 极致', note: 'Banana 3' });
        }
        var html = '<div class="wx-pop-group-title">生成清晰度</div>';
        opts.forEach(function (it) {
            html += '<div class="wx-pop-item' + (it.id === cur ? ' is-active' : '') + '" data-pick-res="' + it.id + '">' +
                '<span>' + esc(it.name) + '</span><span class="wx-pop-note">' + esc(it.note) + '</span></div>';
        });
        pop.innerHTML = html;
        pop.classList.remove('hidden');

        qAll(pop, '[data-pick-res]').forEach(function (el) {
            el.addEventListener('click', function () {
                var nextRes = el.getAttribute('data-pick-res') || 'auto';
                saveSettings({ imageResolution: nextRes });
                closeAllPopovers();
                toast('已切换清晰度：' + (nextRes === 'auto' ? '自动' : (nextRes === '512' ? '512px' : nextRes)));
            });
        });
    }

    function updateFootHint() {
        var enterMode = !!(state.ui && state.ui.enterToSend);
        var sendShortcut = enterMode ? 'Enter 发送' : 'Ctrl + Enter 发送';
        var shortKey = enterMode ? 'Enter 发送' : 'Ctrl + Enter';
        var el = $('createFootHint');
        if (el) {
            var parts = [];
            var grpText = (state.ui && state.ui.autoGroup !== false) ? '自动分组·蒙版' : '独立蒙版';
            parts.push((state.ui.autoPlace ? '自动回贴原选区' : '手动回贴') + ' · ' + grpText);
            if (state.ui.autoColorMatch) parts.push('融合校色');
            el.textContent = parts.join(' · ');
        }
        var kh = $('createKeyHint');
        if (kh) kh.textContent = shortKey;
        var ckh = $('chatKeyHint');
        if (ckh) ckh.textContent = shortKey;
        var pIn = $('promptInput');
        if (pIn) pIn.placeholder = '输入生图或修图需求（' + sendShortcut + '）';
        var cIn = $('chatInput');
        if (cIn) cIn.placeholder = '问修图、配色、光影或生成提示词（' + sendShortcut + '）';
    }

    /* ---------------- 参考图管理 ---------------- */

    function renderRefStrip() {
        var strip = $('refStrip');
        if (!strip) return;
        if (!state.referenceImages.length) {
            strip.classList.add('hidden');
            strip.innerHTML = '';
            renderFlowModeChip();
            return;
        }
        strip.classList.remove('hidden');
        strip.innerHTML = state.referenceImages.map(function (item) {
            return '<div class="wx-ref-item"><img src="' + esc(item.dataUrl) + '" alt="ref" />' +
                '<div class="wx-ref-del" data-del-ref="' + esc(item.id) + '" role="button">×</div></div>';
        }).join('');
        qAll(strip, '[data-del-ref]').forEach(function (btn) {
            btn.addEventListener('click', function () {
                var id = btn.getAttribute('data-del-ref');
                state.referenceImages = state.referenceImages.filter(function (x) { return x.id !== id; });
                renderRefStrip();
            });
        });
        renderFlowModeChip();
    }

    function pushReferenceImage(dataUrl, label) {
        if (!dataUrl) return;
        if (state.referenceImages.length >= 3) {
            toast('最多挂载 3 张参考图');
            return;
        }
        state.referenceImages.push({
            id: 'ref_' + Date.now() + '_' + Math.random().toString(36).slice(2, 5),
            dataUrl: dataUrl,
            label: label || '参考图'
        });
        renderRefStrip();
        toast('已添加参考图');
    }

    async function pickReferenceFile() {
        if (state.referenceImages.length >= 3) { toast('最多 3 张参考图'); return; }
        try {
            if (root.ZhuangDesktop && typeof root.ZhuangDesktop.pickImageFile === 'function') {
                var picked = await root.ZhuangDesktop.pickImageFile();
                if (picked && picked.dataUrl) pushReferenceImage(picked.dataUrl, picked.name || '参考图');
                return;
            }
            if (typeof require === 'function') {
                var uxp = require('uxp');
                var lfs = uxp && uxp.storage && uxp.storage.localFileSystem;
                if (lfs && lfs.getFileForOpening) {
                    var file = await lfs.getFileForOpening({ types: ['png', 'jpg', 'jpeg', 'webp'] });
                    if (!file) return;
                    var formats = uxp.storage.formats;
                    var buf = await file.read({ format: formats.binary });
                    var bytes = new Uint8Array(buf);
                    var bin = '';
                    for (var i = 0; i < bytes.length; i += 0x8000) {
                        bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
                    }
                    var ext = String(file.name || '').toLowerCase();
                    var mime = ext.endsWith('.jpg') || ext.endsWith('.jpeg') ? 'image/jpeg' : (ext.endsWith('.webp') ? 'image/webp' : 'image/png');
                    pushReferenceImage('data:' + mime + ';base64,' + btoa(bin), file.name);
                    return;
                }
            }
        } catch (err) {
            toast('读取参考图失败: ' + (err && err.message ? err.message : err));
        }
    }

    async function captureReferenceFromPs() {
        if (state.referenceImages.length >= 3) { toast('最多 3 张参考图'); return; }
        var ctx = await refreshPsContext(true);
        if (!ctx.available || !ctx.doc || !ctx.bounds) {
            toast('请先在 Photoshop 中打开文档');
            return;
        }
        try {
            var b64 = await root.HuanmengPS.captureSelectionBase64(ctx.bounds, { documentId: ctx.doc.id });
            if (!b64) { toast('抓取选区为空'); return; }
            pushReferenceImage('data:image/png;base64,' + b64, ctx.hasSelection ? 'PS 选区' : 'PS 画布');
        } catch (err) {
            toast('抓取失败: ' + (err && err.message ? err.message : err));
        }
    }

    /* ---------------- 微信生图消息渲染 ---------------- */

    function scrollToBottom(id) {
        var el = $(id);
        if (el) setTimeout(function () { el.scrollTop = el.scrollHeight; }, 30);
    }

    function seedCreateWelcome() {
        var host = $('createMessages');
        if (!host) return;
        host.innerHTML =
            '<div class="wx-msg">' +
                '<div class="wx-avatar is-ai">A</div>' +
                '<div class="wx-bubble-col">' +
                    '<div class="wx-bubble is-ai">选区会自动采集。当前仅展示「设置」中选中渠道的模型，可在左侧设置里随时切换 Flow / AI Studio / Vertex AI / GRS / New API。</div>' +
                '</div>' +
            '</div>';
    }

    function pruneOldMessages(hostId, maxCount) {
        var host = $(hostId);
        if (!host) return;
        var limit = maxCount || 20;
        while (host.children && host.children.length > limit) {
            var removed = host.firstChild;
            // 仅同步释放被移出 DOM 的结果卡引用，保证所有仍在界面可见的卡片按钮永远有效
            if (removed && removed.querySelectorAll) {
                var cards = removed.querySelectorAll('[data-item-id]');
                for (var c = 0; c < cards.length; c++) {
                    var iid = cards[c].getAttribute('data-item-id');
                    if (iid && state.results[iid]) delete state.results[iid];
                }
            }
            host.removeChild(removed);
        }
    }

    function appendCreateUserMsg(prompt, metaTag, thumbs) {
        var host = $('createMessages');
        var div = document.createElement('div');
        div.className = 'wx-msg is-user';
        var thumbHtml = '';
        if (thumbs && thumbs.length) {
            thumbHtml = '<div class="wx-user-thumb-row">' + thumbs.slice(0, 3).map(function (u) {
                return '<img class="wx-user-thumb" decoding="async" src="' + esc(u) + '" alt="in" />';
            }).join('') + '</div>';
        }
        div.innerHTML =
            '<div class="wx-avatar is-me">我</div>' +
            '<div class="wx-bubble-col">' +
                '<div class="wx-bubble is-user">' + esc(prompt) + thumbHtml + '</div>' +
                '<div class="wx-bubble-meta">' +
                    (metaTag ? '<span class="wx-tag is-green">' + esc(metaTag) + '</span>' : '') +
                    '<span class="wx-reuse-tag" data-reuse-prompt="1" role="button">再填</span>' +
                '</div>' +
            '</div>';
        host.appendChild(div);
        var reuseBtn = div.querySelector('[data-reuse-prompt]');
        if (reuseBtn) {
            reuseBtn.addEventListener('click', function () {
                var input = $('promptInput');
                if (input) {
                    input.value = prompt;
                    input.focus();
                    saveDraftDebounced(prompt);
                    toast('已填回输入框');
                }
            });
        }
        pruneOldMessages('createMessages', 20);
        scrollToBottom('createScroll');
    }

    function appendTaskProgressBubble(taskMeta) {
        var host = $('createMessages');
        var div = document.createElement('div');
        div.className = 'wx-msg';
        div.setAttribute('data-task-id', taskMeta.id);
        var tagText = taskMeta.tag + (taskMeta.boundsText ? (' · ' + taskMeta.boundsText) : '');
        div.innerHTML =
            '<div class="wx-avatar is-ai">A</div>' +
            '<div class="wx-bubble-col">' +
                '<div class="wx-bubble is-ai wx-task-progress-bubble">' +
                    '<div class="wx-task-progress-head">' +
                        '<span class="wx-task-id-tag">' + esc(tagText) + '</span>' +
                        '<span class="wx-task-timer">0.0s</span>' +
                    '</div>' +
                    '<div class="wx-task-progress-body">' +
                        '<span class="wx-typing"><span class="wx-typing-dots"><span></span><span></span><span></span></span><span class="wx-prog-text">' + esc(taskMeta.initialText || '准备中…') + '</span></span>' +
                        '<div class="wx-task-stop-btn" role="button" tabindex="0">停止</div>' +
                    '</div>' +
                '</div>' +
            '</div>';
        host.appendChild(div);
        scrollToBottom('createScroll');
        var textEl = div.querySelector('.wx-prog-text');
        var timerEl = div.querySelector('.wx-task-timer');
        var tagEl = div.querySelector('.wx-task-id-tag');
        var stopBtn = div.querySelector('.wx-task-stop-btn');
        if (stopBtn && typeof taskMeta.onStop === 'function') {
            stopBtn.addEventListener('click', function () {
                stopBtn.textContent = '停止中…';
                taskMeta.onStop();
            });
        }
        var timerId = setInterval(function () {
            if (timerEl) timerEl.textContent = formatDuration(Date.now() - taskMeta.startedAt);
        }, 250);
        return {
            el: div,
            setText: function (t) { if (textEl) textEl.textContent = String(t || ''); },
            setTag: function (t) { if (tagEl) tagEl.textContent = String(t || ''); },
            stopTimer: function () {
                if (timerId) { clearInterval(timerId); timerId = null; }
            },
            remove: function () {
                if (timerId) { clearInterval(timerId); timerId = null; }
                if (div.parentNode) div.parentNode.removeChild(div);
            }
        };
    }

    function appendErrorBubble(hostId, msg, retryPrompt, replaceEl) {
        var host = $(hostId);
        var div = document.createElement('div');
        div.className = 'wx-msg';
        div.innerHTML =
            '<div class="wx-avatar is-ai">A</div>' +
            '<div class="wx-bubble-col">' +
                '<div class="wx-bubble is-error">' + esc(msg) + '</div>' +
                (retryPrompt ? '<div class="wx-actions"><div class="wx-act-btn" data-retry="1" role="button">重试</div><div class="wx-act-btn" data-open-set="1" role="button">检查设置</div></div>' : '') +
            '</div>';
        if (replaceEl && replaceEl.parentNode === host) {
            host.insertBefore(div, replaceEl);
            host.removeChild(replaceEl);
        } else {
            host.appendChild(div);
        }
        if (retryPrompt) {
            var rBtn = div.querySelector('[data-retry]');
            if (rBtn) rBtn.addEventListener('click', function () { $('promptInput').value = retryPrompt; runCreate(); });
            var sBtn = div.querySelector('[data-open-set]');
            if (sBtn) sBtn.addEventListener('click', function () { setPage('settings'); });
        }
        scrollToBottom(hostId === 'createMessages' ? 'createScroll' : 'chatScroll');
    }

    function cloneBounds(b) {
        if (!b) return null;
        var left = Number(b.left), top = Number(b.top), right = Number(b.right), bottom = Number(b.bottom);
        if (![left, top, right, bottom].every(isFinite) || right <= left || bottom <= top) return null;
        return { left: left, top: top, right: right, bottom: bottom, width: right - left, height: bottom - top };
    }

    function buildTaskGroupName(taskTag, modelName) {
        var prefix = taskTag ? ('Aurora Studio ' + taskTag) : 'Aurora Studio';
        var suffix = String(modelName || '生成').trim();
        return suffix ? (prefix + ' · ' + suffix) : prefix;
    }

    function formatPlaceStatus(placeMeta, fallbackRequestedCm) {
        var tags = [];
        if (placeMeta && placeMeta.grouped) tags.push('分组');
        if (!placeMeta || placeMeta.masked !== false) tags.push('独立蒙版');
        var cm = placeMeta && placeMeta.colorMatch ? placeMeta.colorMatch : null;
        var cmReq = cm ? !!cm.requested : !!fallbackRequestedCm;
        var cmFailed = false;
        var cmError = '';
        if (cmReq) {
            if (cm && cm.applied) {
                tags.push('已校色');
            } else {
                tags.push('校色未生效');
                cmFailed = true;
                cmError = (cm && cm.error) ? String(cm.error) : '请升级 PS 桥接端到 v1.2.5 或查看日志';
            }
        } else if (placeMeta && placeMeta.smartObject) {
            tags.push('智能对象保真');
        }
        return {
            text: '已回贴（' + (tags.length ? tags.join('·') : '独立蒙版') + '）',
            tags: tags,
            cmFailed: cmFailed,
            cmError: cmError
        };
    }

    function describeImageDataUrl(dataUrl) {
        var s = String(dataUrl || '');
        var m = s.match(/^data:image\/([a-zA-Z0-9.+-]+);base64,/i);
        var fmt = m ? m[1].toUpperCase().replace('JPEG', 'JPG') : '';
        var b64Len = m ? (s.length - m[0].length) : 0;
        var bytes = b64Len > 0 ? Math.floor(b64Len * 3 / 4) : 0;
        var sizeText = bytes >= 1024 * 1024
            ? ((bytes / (1024 * 1024)).toFixed(1) + 'MB')
            : (bytes >= 1024 ? (Math.round(bytes / 1024) + 'KB') : '');
        var dim = (root.HuanmengPS && typeof root.HuanmengPS.getImageSizeFromDataUrl === 'function')
            ? root.HuanmengPS.getImageSizeFromDataUrl(s)
            : null;
        var parts = [];
        if (dim && dim.width && dim.height) parts.push(dim.width + '×' + dim.height);
        if (fmt) parts.push(fmt);
        if (sizeText) parts.push(sizeText);
        return parts.join(' · ');
    }

    /* 快速页生成结果 → 生图对话流（只落预设名，不暴露完整提示词） */
    function appendQuickResultToCreate(opts) {
        var o = opts || {};
        var images = (o.images || []).map(function (url) { return { dataUrl: url }; });
        if (!images.length) return;
        var tag = String(o.presetName || '').trim() || '快速预设';
        if (!o.skipUserMsg) appendCreateUserMsg(tag, '快速 · ' + (o.modelName || ''), []);
        renderResultBubble({
            id: 'quick-' + Date.now(),
            taskTag: tag,
            elapsedMs: Number(o.elapsedMs) || 0,
            prompt: String(o.prompt || ''),
            modelName: String(o.modelName || ''),
            images: images,
            documentId: o.documentId || null,
            bounds: o.bounds || null,
            placed: false,
            placeError: '',
            placeMeta: null,
            beforeUrl: String(o.beforeUrl || ''),
            requestedColorMatch: false
        });
        /* 深度接入历史：快速页每次出图都写入「历史」页，可直接回贴或当参考 */
        if (root.MalouStore && typeof root.MalouStore.addHistory === 'function') {
            images.forEach(function (img) {
                var histUrl = img.dataUrl || '';
                if (!histUrl) return;
                Promise.resolve(root.MalouStore.addHistory({
                    prompt: String(o.prompt || ''),
                    presetName: tag,
                    modelName: String(o.modelName || ''),
                    placed: false,
                    documentId: o.documentId || null,
                    bounds: cloneBounds(o.bounds)
                }, histUrl, histUrl.length < 180000 ? histUrl : '')).catch(function () {});
            });
            logOk('快速', '已存入历史 · ' + tag + ' · ' + images.length + ' 张');
        }
        var scroll = $('createScroll');
        if (scroll) { try { scroll.scrollTop = scroll.scrollHeight; } catch (ignore) {} }
    }

    /* 快速页点「开始生成」时，先在生图对话流里占一条"生成中"记录 */
    function quickStartToCreate(opts) {
        var o = opts || {};
        var tag = String(o.presetName || '').trim() || '快速预设';
        appendCreateUserMsg(tag, '快速 · ' + (o.modelName || ''), []);
        var host = $('createMessages');
        if (!host) return '';
        var id = 'quick-pending-' + (++state.taskSeq) + '-' + Date.now();
        var div = document.createElement('div');
        div.className = 'wx-msg';
        div.id = id;
        div.innerHTML = '<div class="wx-quick-pending" style="display:flex;align-items:center;gap:8px;padding:10px 14px;border-radius:12px;background:rgba(7,193,96,0.08);color:#06ad56;font-size:13px;">' +
            '<span class="wx-dot is-green"></span>正在生成' +
            (Number(o.count) > 1 ? ' · ' + Number(o.count) + ' 张' : '') + '…</div>';
        host.appendChild(div);
        var scroll = $('createScroll');
        if (scroll) { try { scroll.scrollTop = scroll.scrollHeight; } catch (ignore) {} }
        return id;
    }

    /* 生成结束：成功就换成正常成图卡片，失败保留占位并标红 */
    function quickFinishToCreate(id, result) {
        var el = id ? document.getElementById(id) : null;
        if (result && result.images && result.images.length) {
            if (el && el.parentNode) el.parentNode.removeChild(el);
            appendQuickResultToCreate(Object.assign({}, result, { skipUserMsg: true }));
            return;
        }
        if (el) {
            el.innerHTML = '<div class="wx-quick-pending" style="padding:10px 14px;border-radius:12px;background:rgba(255,77,79,0.1);color:#e0483f;font-size:13px;">生成失败：' +
                esc((result && result.error) || '未知错误') + '</div>';
        }
    }

    function renderResultBubble(record, replaceEl) {
        var host = $('createMessages');
        var div = document.createElement('div');
        div.className = 'wx-msg';
        div.setAttribute('data-result-group', record.id);
        var frozenBounds = cloneBounds(record.bounds);
        var total = record.images.length;
        var itemIds = [];
        var elapsedText = record.elapsedMs ? formatDuration(record.elapsedMs) : '';
        var taskPrefix = record.taskTag ? (record.taskTag + ' · ') : '';
        var sharedGroup = record.taskGroup || {
            groupId: null,
            groupName: buildTaskGroupName(record.taskTag, record.modelName)
        };

        var cardsHtml = record.images.map(function (img, idx) {
            var itemId = record.id + '_' + idx;
            itemIds.push(itemId);
            var dimObj = (root.HuanmengPS && typeof root.HuanmengPS.getImageSizeFromDataUrl === 'function')
                ? root.HuanmengPS.getImageSizeFromDataUrl(img.dataUrl)
                : null;
            var dimText = dimObj ? (dimObj.width + '×' + dimObj.height) : '';
            state.results[itemId] = {
                id: itemId,
                dataUrl: img.dataUrl,
                prompt: record.prompt,
                modelName: record.modelName,
                taskTag: record.taskTag || '',
                taskGroup: sharedGroup,
                dimText: dimText,
                elapsedText: elapsedText,
                indexLabel: total > 1 ? (' #' + (idx + 1)) : '',
                documentId: record.documentId,
                bounds: cloneBounds(frozenBounds),
                beforeUrl: record.beforeUrl || '',
                placed: idx === 0 && record.placed,
                placeMeta: idx === 0 ? (record.placeMeta || null) : null
            };
            var firstStatusInfo = (idx === 0 && record.placed)
                ? formatPlaceStatus(record.placeMeta, record.requestedColorMatch)
                : null;
            var statusLabel = taskPrefix + (firstStatusInfo
                ? firstStatusInfo.text
                : (record.placeError && idx === 0 ? '回贴失败' : (total > 1 ? ('第 ' + (idx + 1) + ' 张') : record.modelName)));
            var statusTitleAttr = (firstStatusInfo && firstStatusInfo.cmFailed)
                ? (' title="' + esc('自动校色未生效：' + firstStatusInfo.cmError) + '"')
                : '';
            var statusCls = (idx === 0 && record.placed)
                ? (firstStatusInfo && firstStatusInfo.cmFailed ? ' is-warn' : ' is-placed')
                : '';
            return '<div class="wx-result-card" data-item-id="' + esc(itemId) + '">' +
                '<div class="wx-result-img-wrap' + (record.beforeUrl ? ' has-before' : '') + '" data-act="preview" data-item="' + esc(itemId) + '">' +
                    '<img class="wx-result-img" decoding="async" src="' + esc(img.dataUrl) + '" alt="result" />' +
                    (record.beforeUrl ? '<img class="wx-result-before" decoding="async" src="' + esc(record.beforeUrl) + '" alt="原图对比" />' : '') +
                    (dimText ? '<span class="wx-dim-badge">' + esc(dimText) + '</span>' : '') +
                    (elapsedText ? '<span class="wx-elapsed-badge">耗时 ' + esc(elapsedText) + '</span>' : '') +
                '</div>' +
                '<div class="wx-result-foot">' +
                    '<span class="wx-result-status' + statusCls + '"' + statusTitleAttr + '>' + esc(statusLabel) + '</span>' +
                    '<div class="wx-actions">' +
                        '<div class="wx-act-btn is-primary" data-act="place" data-item="' + esc(itemId) + '" role="button">' + (idx === 0 && record.placed ? '再贴' : '回贴') + '</div>' +
                        '<div class="wx-act-btn" data-act="use-ref" data-item="' + esc(itemId) + '" role="button">参考</div>' +
                        '<div class="wx-act-btn" data-act="save" data-item="' + esc(itemId) + '" role="button">保存</div>' +
                    '</div>' +
                '</div>' +
            '</div>';
        }).join('');

        var batchHint = (state.ui && state.ui.autoGroup !== false) ? '同组独立蒙版' : '各自独立蒙版';
        var batchBar = total > 1
            ? '<div class="wx-actions" style="margin-top:6px;">' +
                '<div class="wx-act-btn is-primary" data-place-all="1" role="button">全部回贴到原选区 (' + total + '张 · ' + batchHint + ')</div>' +
              '</div>'
            : '';

        div.innerHTML =
            '<div class="wx-avatar is-ai">A</div>' +
            '<div class="wx-bubble-col"><div class="wx-result-grid' + (total > 1 ? ' is-multi' : '') + '">' + cardsHtml + '</div>' + batchBar + '</div>';
        if (replaceEl && replaceEl.parentNode === host) {
            host.insertBefore(div, replaceEl);
            host.removeChild(replaceEl);
        } else {
            host.appendChild(div);
        }
        bindResultActions(div);

        var placeAllBtn = div.querySelector('[data-place-all]');
        if (placeAllBtn) {
            placeAllBtn.addEventListener('click', async function () {
                if (placeAllBtn.getAttribute('data-busy') === '1') return;
                placeAllBtn.setAttribute('data-busy', '1');
                var done = 0;
                var attempted = 0;
                var cmFailCount = 0;
                var cmAppliedCount = 0;
                var groupedCount = 0;
                for (var k = 0; k < itemIds.length; k++) {
                    var item = state.results[itemIds[k]];
                    if (!item || item.placed) continue;
                    attempted += 1;
                    placeAllBtn.textContent = '正在回贴第 ' + (k + 1) + '/' + total + ' 张…';
                    var cardBtn = div.querySelector('[data-act="place"][data-item="' + itemIds[k] + '"]');
                    var ok = await placeItemToPs(item, cardBtn, true);
                    if (ok) {
                        done += 1;
                        var pm = item.placeMeta;
                        if (pm && pm.grouped) groupedCount += 1;
                        if (pm && pm.colorMatch && pm.colorMatch.requested) {
                            if (pm.colorMatch.applied) cmAppliedCount += 1;
                            else cmFailCount += 1;
                        }
                    }
                }
                placeAllBtn.removeAttribute('data-busy');
                var totalPlaced = itemIds.filter(function (id) { return state.results[id] && state.results[id].placed; }).length;
                if (totalPlaced === total) {
                    placeAllBtn.textContent = '已全部回贴 (' + total + '张)';
                } else if (done > 0) {
                    placeAllBtn.textContent = '已回贴 ' + totalPlaced + '/' + total + ' 张（点击重试剩余）';
                } else if (attempted > 0) {
                    placeAllBtn.textContent = '回贴失败，点击重试 (' + totalPlaced + '/' + total + ')';
                } else {
                    placeAllBtn.textContent = '已全部回贴 (' + total + '张)';
                }
                if (done > 0) {
                    if (cmFailCount > 0) {
                        toast('已回贴 ' + done + ' 张，但有 ' + cmFailCount + ' 张自动校色未生效（请查看日志）');
                    } else {
                        var sumParts = [];
                        if (groupedCount > 0) sumParts.push('已归入同组');
                        sumParts.push('带蒙版');
                        if (cmAppliedCount > 0) sumParts.push('已校色');
                        toast('已将 ' + done + ' 张精确回贴到原选区（' + sumParts.join(' · ') + '）');
                    }
                } else if (attempted > 0) {
                    toast('回贴失败，请检查 Photoshop 连接与文档状态');
                }
            });
        }
        scrollToBottom('createScroll');
    }

    function bindResultActions(scope) {
        qAll(scope, '[data-act]').forEach(function (el) {
            /* 预览图：单击放大，长按出现原图对比（松开恢复） */
            if (el.getAttribute('data-act') === 'preview' && el.classList.contains('has-before')) {
                var holdTimer = null;
                var held = false;
                el.addEventListener('pointerdown', function (ev) {
                    if (ev.button !== undefined && ev.button !== 0) return;
                    held = false;
                    if (holdTimer) clearTimeout(holdTimer);
                    holdTimer = setTimeout(function () {
                        held = true;
                        el.classList.add('is-before');
                    }, 320);
                });
                var endHold = function () {
                    if (holdTimer) {
                        clearTimeout(holdTimer);
                        holdTimer = null;
                    }
                    el.classList.remove('is-before');
                };
                ['pointerup', 'pointercancel', 'pointerleave'].forEach(function (t) {
                    el.addEventListener(t, endHold);
                });
                el.addEventListener('click', function (ev) {
                    if (!held) return;
                    held = false;
                    ev.stopImmediatePropagation();
                    ev.preventDefault();
                }, true);
            }
            el.addEventListener('click', async function () {
                var act = el.getAttribute('data-act');
                var item = state.results[el.getAttribute('data-item')];
                if (!item) return;
                if (act === 'preview') openImageModal(item);
                else if (act === 'use-ref') pushReferenceImage(item.dataUrl, '上轮成图');
                else if (act === 'save') await saveImageFile(item.dataUrl);
                else if (act === 'place') await placeItemToPs(item, el);
            });
        });
    }

    async function placeItemToPs(item, btnEl, silentToast) {
        if (!item || item._placing) return false;
        if (!root.HuanmengPS || !root.HuanmengPS.isAvailable()) {
            toast('Photoshop 未连接');
            return false;
        }
        item._placing = true;
        // 严格优先使用该张成图诞生时绑定的原文档 + 原选区精确坐标；若原文档已关闭则自动回落当前文档
        var targetDocId = null;
        var targetBounds = cloneBounds(item.bounds);
        var origDocAlive = false;
        if (item.documentId && targetBounds) {
            if (typeof root.HuanmengPS.hasDocument === 'function') {
                origDocAlive = await root.HuanmengPS.hasDocument(item.documentId);
            } else {
                origDocAlive = !!root.HuanmengPS.getDocumentById(item.documentId);
            }
        }
        if (origDocAlive) {
            targetDocId = item.documentId;
        } else {
            var ctx = await refreshPsContext(true);
            targetDocId = ctx.doc ? ctx.doc.id : null;
            // 原文档已关闭且切换到不同文档时优先采用当前文档选区/画布
            targetBounds = (item.documentId && targetDocId && Number(item.documentId) !== Number(targetDocId))
                ? cloneBounds(ctx.bounds)
                : (targetBounds || cloneBounds(ctx.bounds));
        }
        try {
            if (btnEl) btnEl.textContent = '回贴中';
            var wantGroup = !(state.ui && state.ui.autoGroup === false);
            var wantColorMatch = !!(state.ui && state.ui.autoColorMatch);
            var tg = item.taskGroup || null;
            if (wantGroup && !tg) {
                tg = {
                    groupId: null,
                    groupName: buildTaskGroupName(item.taskTag, item.modelName)
                };
                item.taskGroup = tg;
            }
            var reuseGroupId = (wantGroup && tg && tg.groupId && (origDocAlive || !item.documentId || Number(item.documentId) === Number(targetDocId)))
                ? tg.groupId
                : null;
            var groupName = (tg && tg.groupName) || buildTaskGroupName(item.taskTag, item.modelName);
            var layerPrefix = item.taskTag ? ('Aurora Studio ' + item.taskTag + ' · ') : 'Aurora Studio · ';
            var placeRes = await root.HuanmengPlace.placeOrOpen(item.dataUrl, {
                documentId: targetDocId,
                bounds: targetBounds,
                mode: 'smart',
                layerMask: true,
                groupMask: wantGroup,
                groupId: reuseGroupId,
                groupName: groupName,
                layerName: layerPrefix + (item.modelName || '生成') + (item.indexLabel || ''),
                colorMatch: wantColorMatch ? { method: 'wavelet', strength: 100 } : null
            });
            item.placed = true;
            item.placeMeta = placeRes || null;
            if (tg && placeRes && placeRes.groupId) {
                tg.groupId = placeRes.groupId;
                if (placeRes.groupName) tg.groupName = placeRes.groupName;
            }
            var statusInfo = formatPlaceStatus(placeRes, wantColorMatch);
            if (statusInfo.cmFailed) {
                logWarn('PS', '回贴完成，但自动校色未生效：' + statusInfo.cmError, { taskTag: item.taskTag || '' });
                if (!silentToast) toast('已回贴，但自动校色未生效：' + statusInfo.cmError);
            } else {
                logOk('PS', '手动回贴完成（' + statusInfo.tags.join(' + ') + '）', { taskTag: item.taskTag || '' });
                if (!silentToast) toast('已精确回贴到 PS（' + statusInfo.tags.join(' · ') + '）');
            }
            if (btnEl) btnEl.textContent = '已贴';
            // 同步更新底层对话流对应结果卡（含从大图预览灯箱点击回贴的场景）
            var card = (btnEl && btnEl.closest && btnEl.closest('.wx-result-card'))
                || (item.id ? document.querySelector('.wx-result-card[data-item-id="' + item.id + '"]') : null);
            if (card) {
                var cardBtn = card.querySelector('[data-act="place"]');
                if (cardBtn) cardBtn.textContent = '已贴';
                var statusEl = card.querySelector('.wx-result-status');
                if (statusEl) {
                    statusEl.textContent = (item.taskTag ? (item.taskTag + ' · ') : '') + statusInfo.text;
                    statusEl.classList.toggle('is-placed', !statusInfo.cmFailed);
                    statusEl.classList.toggle('is-warn', !!statusInfo.cmFailed);
                    if (statusInfo.cmFailed) statusEl.title = '自动校色未生效：' + statusInfo.cmError;
                    else statusEl.removeAttribute('title');
                }
            }
            return true;
        } catch (err) {
            toast('回贴失败: ' + (err && err.message ? err.message : err));
            if (btnEl) btnEl.textContent = '回贴';
            return false;
        } finally {
            item._placing = false;
        }
    }

    async function saveImageFile(dataUrl) {
        try {
            var saved = null;
            try {
                saved = await root.MalouStore.saveImageToDirectory(dataUrl, 'AuroraStudio');
            } catch (err) {
                if (err && err.code === 'NO_STORAGE_FOLDER') {
                    var picked = await root.MalouStore.chooseStorageFolder();
                    if (!picked) return;
                    saved = await root.MalouStore.saveImageToDirectory(dataUrl, 'AuroraStudio');
                } else {
                    throw err;
                }
            }
            if (saved) toast('已保存：' + saved.name);
        } catch (err) {
            toast('保存失败: ' + (err && err.message ? err.message : err));
        }
    }

    function openImageModal(item) {
        var rootEl = $('modalRoot');
        var metaParts = [];
        if (item.modelName) metaParts.push(item.modelName + (item.indexLabel || ''));
        if (item.dimText) metaParts.push(item.dimText);
        if (item.prompt) metaParts.push(String(item.prompt).slice(0, 60));
        rootEl.innerHTML =
            '<div class="wx-modal" id="imgPreviewModal">' +
                '<img src="' + esc(item.dataUrl) + '" alt="preview" />' +
                (metaParts.length ? '<div class="wx-modal-meta">' + esc(metaParts.join(' · ')) + '</div>' : '') +
                '<div class="wx-modal-bar">' +
                    '<div class="wx-act-btn is-primary" id="mdPlace" role="button">回贴 PS</div>' +
                    '<div class="wx-act-btn" id="mdRef" role="button">设为参考图</div>' +
                    '<div class="wx-act-btn" id="mdSave" role="button">保存本地</div>' +
                    '<div class="wx-act-btn" id="mdClose" role="button">关闭</div>' +
                '</div>' +
            '</div>';
        $('mdClose').addEventListener('click', function () { rootEl.innerHTML = ''; });
        $('imgPreviewModal').addEventListener('click', function (e) { if (e.target.id === 'imgPreviewModal') rootEl.innerHTML = ''; });
        $('mdPlace').addEventListener('click', function () { placeItemToPs(item, $('mdPlace')); });
        $('mdRef').addEventListener('click', function () { pushReferenceImage(item.dataUrl, '成图参考'); rootEl.innerHTML = ''; });
        $('mdSave').addEventListener('click', function () { saveImageFile(item.dataUrl); });
    }

    /* 快速页预览图单击放大：复用生图页的大图弹层 */
    function previewImageByUrl(dataUrl, prompt) {
        if (!dataUrl) return;
        openImageModal({
            dataUrl: String(dataUrl),
            prompt: String(prompt || ''),
            modelName: '快速页成图'
        });
    }

    /* ---------------- 核心生图主流程（多选区并发队列 + 独立实时耗时 + Flow 串行保护） ---------------- */

    function renderRunningTasksIndicator() {
        var count = state.activeTasks.length;
        state.createBusy = count > 0;
        var pill = $('runningTasksPill');
        var text = $('runningTasksText');
        if (pill) pill.classList.toggle('hidden', count === 0);
        if (text) text.textContent = '运行中 ' + count;

        var btn = $('runBtn');
        var label = $('runLabel');
        if (btn) btn.classList.toggle('is-busy', !!state.capturingSelection);
        if (label) {
            if (state.capturingSelection) label.textContent = '采集中…';
            else label.textContent = count > 0 ? ('继续发送') : '发送';
        }
    }

    function removeActiveTask(taskId) {
        state.activeTasks = state.activeTasks.filter(function (t) { return t.id !== taskId; });
        renderRunningTasksIndicator();
    }

    function waitFlowTurn(task) {
        if (!state.flowRunning) {
            state.flowRunning = true;
            return Promise.resolve();
        }
        return new Promise(function (resolve, reject) {
            var waiter = { task: task, resolve: resolve, reject: reject };
            state.flowQueue.push(waiter);
            var ahead = state.flowQueue.length;
            task.progress.setText('排队等待 Flow（前方 ' + ahead + ' 个任务）…');
            logInfo('任务', '已进入 Flow 排队队列，前方 ' + ahead + ' 个任务', { taskTag: task.tag });

            function onAbort() {
                var idx = state.flowQueue.indexOf(waiter);
                if (idx >= 0) {
                    state.flowQueue.splice(idx, 1);
                    updateFlowQueueLabels();
                    reject(new Error('已取消生成'));
                }
            }
            if (task.abort && task.abort.signal) {
                if (task.abort.signal.aborted) {
                    onAbort();
                    return;
                }
                task.abort.signal.addEventListener('abort', onAbort, { once: true });
            }
        });
    }

    function updateFlowQueueLabels() {
        for (var i = 0; i < state.flowQueue.length; i++) {
            var w = state.flowQueue[i];
            if (w && w.task && w.task.progress) {
                w.task.progress.setText('排队等待 Flow（前方 ' + (i + 1) + ' 个任务）…');
            }
        }
    }

    function releaseFlowTurn() {
        while (state.flowQueue.length > 0) {
            var next = state.flowQueue.shift();
            if (!next || !next.task || (next.task.abort && next.task.abort.signal.aborted)) continue;
            updateFlowQueueLabels();
            next.resolve();
            return;
        }
        state.flowRunning = false;
    }

    /* ---------------- AI 提示词润色（生图页 SVG 按钮） ---------------- */

    function resolvePolishChatTarget() {
        // 设置页指定的「润色模型」优先，其次回落到对话页当前模型
        var preferred = String((state.settings && state.settings.polishModel) || '');
        if (preferred) {
            var preferProvider = root.MalouData.parseProvider(preferred);
            if (preferProvider && SUPPORTED_CHAT_PROVIDERS.indexOf(preferProvider) >= 0 && hasValidKeyForProvider(preferProvider)) {
                return { provider: preferProvider, model: preferred };
            }
        }
        var ch = getActiveChannel();
        if (SUPPORTED_CHAT_PROVIDERS.indexOf(ch) >= 0 && hasValidKeyForProvider(ch)) {
            return {
                provider: ch,
                model: state.chatModel || defaultChatModelForChannel(ch, state.settings)
            };
        }
        var fallbackOrder = ['google', 'grs', 'vertex-ai', 'newapi'];
        for (var i = 0; i < fallbackOrder.length; i++) {
            var p = fallbackOrder[i];
            if (hasValidKeyForProvider(p)) {
                var m = defaultChatModelForChannel(p, state.settings);
                if (m) return { provider: p, model: m };
            }
        }
        return null;
    }

    function cleanPolishedPrompt(raw) {
        var text = String(raw || '').trim();
        if (!text) return '';
        text = text.replace(/^```(?:text|txt|markdown|md|prompt)?\s*\r?\n?/i, '').replace(/\r?\n?```$/i, '').trim();
        text = text.replace(/^(?:润色后的提示词|优化后的提示词|最终提示词|润色后|优化后|提示词|Polished\s*Prompt|Refined\s*Prompt|Prompt)\s*[:：]\s*/i, '').trim();
        if ((text.charAt(0) === '"' && text.charAt(text.length - 1) === '"')
            || (text.charAt(0) === '“' && text.charAt(text.length - 1) === '”')
            || (text.charAt(0) === "'" && text.charAt(text.length - 1) === "'")) {
            text = text.slice(1, -1).trim();
        }
        return text.slice(0, 2000);
    }

    function setUndoPolishVisible(visible) {
        var el = $('btnUndoPolish');
        if (el) el.classList.toggle('hidden', !visible);
    }

    function clearPolishUndo() {
        state.polishPrevText = null;
        setUndoPolishVisible(false);
    }

    function setPolishBtnBusy(busy) {
        state.polishBusy = !!busy;
        var btn = $('btnPolishPrompt');
        if (!btn) return;
        btn.classList.toggle('is-loading', !!busy);
        btn.title = busy
            ? '正在 AI 润色提示词…（再次点击可取消）'
            : 'AI 提示词润色（优化当前描述；空输入且连接 PS 时可根据当前选区自动生成修图提示词）';
    }

    function undoPromptPolish() {
        if (state.polishPrevText == null) return;
        var input = $('promptInput');
        if (input) {
            input.value = state.polishPrevText;
            saveDraftDebounced(state.polishPrevText);
            try { input.focus(); } catch (ignore) {}
        }
        clearPolishUndo();
        toast('已恢复润色前原文');
    }

    async function runPromptPolish() {
        if (state.polishBusy) {
            if (state.polishAbort) {
                try { state.polishAbort.abort(); } catch (ignore) {}
            }
            toast('已取消提示词润色');
            return;
        }
        closeAllPopovers();
        var input = $('promptInput');
        if (!input) return;
        var rawPrompt = String(input.value || '').trim();

        var target = resolvePolishChatTarget();
        if (!target) {
            toast('请先在「设置」中配置任一对话渠道（AI Studio / GRS / Vertex AI / New API）的 API Key');
            return;
        }

        var imageDataUrl = '';
        if (!rawPrompt) {
            var ctx = await refreshPsContext(true);
            if (!ctx.available || !ctx.doc || !ctx.bounds) {
                toast('请先输入要润色的提示词');
                try { input.focus(); } catch (ignore) {}
                return;
            }
            try {
                var b64 = await root.HuanmengPS.captureSelectionBase64(ctx.bounds, { documentId: ctx.doc.id });
                if (b64) imageDataUrl = root.HuanmengCore.toDataUrl(b64);
            } catch (ignore) {}
            if (!imageDataUrl) {
                toast('请先输入要润色的提示词');
                try { input.focus(); } catch (ignore) {}
                return;
            }
        }

        var abort = new AbortController();
        state.polishAbort = abort;
        setPolishBtnBusy(true);
        toast(rawPrompt ? '正在 AI 润色提示词…' : '正在结合当前 PS 选区生成专业修图提示词…');
        logInfo('润色', '开始 AI 提示词润色 · ' + target.model + (imageDataUrl ? '（带 PS 选区画面）' : ''));

        var sysPrompt = rawPrompt
            ? '你是顶级商业摄影后期与 Nano Banana 3 / Gemini 图像编辑提示词专家。请将用户的简短想法润色为可直接用于 Nano Banana 3 与 Photoshop AI 精修的高精度提示词。\n' +
              '核心规则（基于 Nano Banana 3 实测特性）：\n' +
              '1. 动作前置：开篇直接用清晰的编辑动词和具体视觉结果描述核心修改目标，不要在开头堆砌“严格保持原图像素级不变”等过度锁死词，以免抑制模型修改力度。\n' +
              '2. 摄影语言：用具体可观测的商业修图与光学质感表达（如毛孔微纹理、纵向丝缎高光带、自然接触投影、颗粒噪点一致），避免空泛人设词或生硬 3D 渲染数值参数。\n' +
              '3. 轻约束后置：在结尾用一句精炼明确的“保持未修改区域、构图与人物辨识度一致；严禁……”收口；不要紧贴理想质感写互相抵消的否定词（例如刚要求油亮高光紧接着写避免反光）。\n' +
              '4. 严格保留用户原意与原语言（中文输入输出中文，英文输入输出英文），控制在 80~220 字，仅输出最终提示词正文，禁止任何开场白、编号、引号或解释说明。'
            : '你是顶级商业摄影后期与 Nano Banana 3 修图提示词专家。请仔细观察用户提供的 PS 当前选区/画布画面，直接输出一段动作前置、具体可执行的中文商业精修提示词（先直述针对当前画面的核心优化目标与真实肤质/材质/光影细节，结尾再收口保持构图、五官身份与未修改区域一致），80~180 字。仅输出最终提示词正文，禁止任何前缀、编号或解释说明。';

        var userContent = imageDataUrl
            ? [
                { type: 'text', text: '请根据当前选区画面生成一段专业、可直接执行的商业精修提示词。' },
                { type: 'image_url', image_url: { url: imageDataUrl } }
              ]
            : ('请润色以下生图/修图提示词：\n' + rawPrompt);

        try {
            var res = await root.HuanmengProviderApi.chat({
                provider: target.provider,
                model: target.model,
                messages: [
                    { role: 'system', content: sysPrompt },
                    { role: 'user', content: userContent }
                ],
                settings: state.settings,
                signal: abort.signal
            });
            if (abort.signal.aborted) return;
            if (!res || !res.success || !res.text) {
                var errMsg = (res && res.error) || '润色返回为空';
                logErr('润色', '提示词润色失败：' + errMsg);
                toast('润色失败：' + errMsg);
                return;
            }
            var polished = cleanPolishedPrompt(res.text);
            if (!polished) {
                toast('润色结果为空，请重试');
                return;
            }
            state.polishPrevText = input.value;
            input.value = polished;
            saveDraftDebounced(polished);
            setUndoPolishVisible(true);
            try { input.focus(); } catch (ignore) {}
            logOk('润色', '提示词润色完成（' + channelLabel(target.provider) + ' · ' + polished.length + ' 字）');
            toast('提示词已润色（可点下方「撤销润色」还原）');
        } catch (err) {
            if (abort.signal.aborted || (err && err.name === 'AbortError')) return;
            var msg = err && err.message ? err.message : String(err);
            logErr('润色', '提示词润色异常：' + msg);
            toast('润色失败：' + msg);
        } finally {
            if (state.polishAbort === abort) {
                state.polishAbort = null;
                setPolishBtnBusy(false);
            }
        }
    }

    async function runCreate() {
        if (state.capturingSelection) {
            toast('正在采集当前选区，请稍候…');
            return;
        }
        closeAllPopovers();
        var input = $('promptInput');
        var prompt = String(input.value || '').trim();
        if (!prompt) { toast('请先输入提示词'); input.focus(); return; }
        if (!hasValidKeyForCurrent()) {
            toast('请先在设置中填写 API Key');
            state.settingsTab = currentProviderId();
            setPage('settings');
            return;
        }

        // 快照当前任务参数（后续切模型/切选区均不影响本任务）
        var taskSeq = ++state.taskSeq;
        var taskId = 'task_' + Date.now() + '_' + taskSeq;
        var taskTag = '#' + taskSeq;
        var startedAt = Date.now();
        var runModel = state.settings.imgModel;
        var modelInfo = root.MalouData.findModel(runModel);
        var isFlow = modelInfo.provider === 'google-flow';
        var runCount = state.ui.imageCount || 1;
        var runResolution = state.settings.imageResolution || 'auto';
        var runSettings = Object.assign({}, state.settings);
        var runAutoPlace = !!(state.ui && state.ui.autoPlace);
        var runAutoGroup = !(state.ui && state.ui.autoGroup === false);
        var runAutoColorMatch = !!(state.ui && state.ui.autoColorMatch);
        var runModePref = (state.ui && state.ui.flowMode) || 'auto';
        var refs = state.referenceImages.map(function (r) { return r.dataUrl; });
        var abort = new AbortController();

        if (_draftSaveTimer) {
            clearTimeout(_draftSaveTimer);
            _draftSaveTimer = null;
        }
        input.value = '';
        saveUi({ draft: '' });
        clearPolishUndo();
        if (state.referenceImages.length) {
            state.referenceImages = [];
            renderRefStrip();
        }

        state.capturingSelection = true;
        var task = {
            id: taskId,
            seq: taskSeq,
            tag: taskTag,
            startedAt: startedAt,
            abort: abort,
            progress: null
        };
        state.activeTasks.push(task);
        renderRunningTasksIndicator();

        logInfo('任务', '启动生图任务 · ' + modelInfo.name + (runCount > 1 ? (' ×' + runCount) : '') + ' · ' + prompt.slice(0, 48), { taskTag: taskTag });

        var tempCaptureProgress = appendTaskProgressBubble({
            id: taskId,
            tag: taskTag,
            boundsText: '读取选区中',
            initialText: '正在采集 PS 选区…',
            startedAt: startedAt,
            onStop: function () { abort.abort(); }
        });
        task.progress = tempCaptureProgress;

        // 第 1 阶段：快速采集当前选区快照，采集完成立即解锁发送按钮供用户圈选下一区域！
        var context = null;
        var selectionBase64 = '';
        var selectionDataUrl = '';
        var currentHash = '';
        var docId = null;
        var bKey = '';
        var frozenBounds = null;
        var flowContextMode = 'image-edit';

        try {
            if (abort.signal.aborted) throw new Error('已取消生成');
            context = await refreshPsContext(true);
            docId = context.doc ? context.doc.id : null;
            frozenBounds = cloneBounds(context.bounds);
            bKey = boundsKeyOf(frozenBounds);

            if (isFlow && runModePref === 'text-continue') {
                flowContextMode = 'text-continue';
            } else if (context.available && context.doc && frozenBounds) {
                var capOpts = { documentId: docId };
                if (runResolution === '8K') capOpts.maxDimension = 3072;
                else if (runResolution === '4K') capOpts.maxDimension = 2048;
                if (!capOpts.maxDimension) {
                    var capLimit = Number(state.settings && state.settings.captureMaxDim) || 0;
                    if (capLimit > 0) capOpts.maxDimension = capLimit;
                }
                selectionBase64 = await root.HuanmengPS.captureSelectionBase64(frozenBounds, capOpts) || '';
                if (selectionBase64) {
                    selectionDataUrl = root.HuanmengCore.toDataUrl(selectionBase64);
                    currentHash = pixelFingerprint(selectionBase64);
                }
                if (isFlow && runModePref === 'auto') {
                    var lf = state.lastFlow;
                    var sameRegion = lf && lf.docId === docId && lf.boundsKey === bKey && (Date.now() - lf.ts < 30 * 60 * 1000);
                    var pixelsUnchanged = sameRegion && currentHash && (currentHash === lf.afterPlaceHash || currentHash === lf.sentHash);
                    flowContextMode = (sameRegion && pixelsUnchanged && refs.length === 0) ? 'text-continue' : 'image-edit';
                }
            }
            if (abort.signal.aborted) throw new Error('已取消生成');

            var boundsLabel = frozenBounds
                ? ((context.hasSelection ? '选区 ' : '画布 ') + Math.round(frozenBounds.width) + '×' + Math.round(frozenBounds.height))
                : '无选区';
            logInfo('PS', '快照采集完成 · ' + (context.docName || '未打开文档') + ' · ' + boundsLabel + ' (' + formatDuration(Date.now() - startedAt) + ')', { taskTag: taskTag });

            var isGeminiDirect = (modelInfo.provider === 'google' || modelInfo.provider === 'vertex-ai');
            var activeAiTags = isGeminiDirect ? buildGoogleActiveTags(runSettings) : [];
            var metaTag = taskTag + ' · ' + modelInfo.name + (frozenBounds ? (' · ' + boundsLabel) : '') + (activeAiTags.length ? (' · ' + activeAiTags.slice(0, 3).join(' · ')) : '');
            var userThumbs = refs.slice();
            if (isFlow) {
                metaTag = taskTag + ' · ' + (flowContextMode === 'text-continue' ? 'Flow 续改' : 'Flow 传选区') + (frozenBounds ? (' · ' + boundsLabel) : '');
                if (flowContextMode === 'image-edit' && selectionDataUrl) userThumbs.unshift(selectionDataUrl);
            } else if (selectionDataUrl) {
                userThumbs.unshift(selectionDataUrl);
            }

            tempCaptureProgress.remove();
            appendCreateUserMsg(prompt, metaTag, userThumbs);
            var rawModelId = root.MalouData.modelName(runModel);
            var geminiProgressTxt = (modelInfo.provider === 'vertex-ai' ? 'Vertex AI' : 'AI Studio') + ' (' + rawModelId + ') 渲染中…';
            task.progress = appendTaskProgressBubble({
                id: taskId,
                tag: taskTag,
                boundsText: boundsLabel,
                initialText: isFlow
                    ? (flowContextMode === 'text-continue'
                        ? '已发往 Flow（纯文字续改），等待出图…'
                        : '已传入选区到 Flow，等待出图…')
                    : (runCount > 1
                        ? '正在并发生成 ' + runCount + ' 张…'
                        : (isGeminiDirect ? geminiProgressTxt : '正在生成…')),
                startedAt: startedAt,
                onStop: function () {
                    logWarn('任务', '用户手动停止任务', { taskTag: taskTag });
                    abort.abort();
                }
            });
        } catch (capErr) {
            state.capturingSelection = false;
            removeActiveTask(taskId);
            var capMsg = capErr && capErr.message ? capErr.message : String(capErr);
            if (task.progress) {
                task.progress.stopTimer();
                appendErrorBubble('createMessages', taskTag + ' · ' + capMsg, capMsg === '已取消生成' ? '' : prompt, task.progress.el);
            }
            logErr('任务', '选区采集阶段中止：' + capMsg, { taskTag: taskTag });
            return;
        }

        // 选区采集完成，立刻解锁发送按钮，允许用户马上在 PS 框选下一个区域并提交并发任务！
        state.capturingSelection = false;
        renderRunningTasksIndicator();

        // 第 2 阶段：异步后台执行生图 + 自动精确回贴（互不阻塞！）
        executeGenerationTask({
            task: task,
            prompt: prompt,
            runModel: runModel,
            modelInfo: modelInfo,
            isFlow: isFlow,
            runCount: runCount,
            runResolution: runResolution,
            runSettings: runSettings,
            runAutoPlace: runAutoPlace,
            runAutoGroup: runAutoGroup,
            runAutoColorMatch: runAutoColorMatch,
            flowContextMode: flowContextMode,
            selectionDataUrl: selectionDataUrl,
            currentHash: currentHash,
            refs: refs,
            docId: docId,
            bKey: bKey,
            frozenBounds: frozenBounds
        });
    }

    async function executeGenerationTask(ctxObj) {
        var task = ctxObj.task;
        var taskTag = task.tag;
        var flowAcquired = false;
        try {
            if (ctxObj.isFlow) {
                await waitFlowTurn(task);
                flowAcquired = true;
                task.progress.setText(
                    ctxObj.flowContextMode === 'text-continue'
                        ? '已发往 Flow（纯文字续改），等待出图…'
                        : '已传入选区到 Flow，等待出图…'
                );
            }

            var runAspect = (ctxObj.runSettings && ctxObj.runSettings.imageAspectRatio) || 'auto';
            var isGeminiRun = ctxObj.modelInfo && (ctxObj.modelInfo.provider === 'google' || ctxObj.modelInfo.provider === 'vertex-ai');
            var logTags = isGeminiRun ? buildGoogleActiveTags(ctxObj.runSettings) : [];
            logInfo('任务', '请求接口 ' + ctxObj.runModel + '（分辨率 ' + ctxObj.runResolution + (runAspect !== 'auto' ? (' · 比例 ' + runAspect) : '') + (logTags.length ? (' · ' + logTags.join(' / ')) : '') + '）', { taskTag: taskTag });

            var generated = await root.HuanmengImageGen.generateImages({
                model: ctxObj.runModel,
                prompt: ctxObj.prompt,
                count: ctxObj.runCount,
                imageResolution: ctxObj.runResolution,
                aspectRatio: runAspect,
                background: ctxObj.runSettings ? ctxObj.runSettings.googleBackground : 'auto',
                thinkingLevel: ctxObj.runSettings ? ctxObj.runSettings.googleThinkingLevel : 'auto',
                outputFormat: ctxObj.runSettings ? ctxObj.runSettings.googleOutputFormat : 'text_image',
                googleWebSearch: !!(ctxObj.runSettings && ctxObj.runSettings.googleWebSearch),
                googleImageSearch: !!(ctxObj.runSettings && ctxObj.runSettings.googleImageSearch),
                stopSequences: normalizeStopSeqArray(ctxObj.runSettings && ctxObj.runSettings.googleStopSequences),
                imageBase64: (ctxObj.isFlow && ctxObj.flowContextMode === 'text-continue') ? undefined : (ctxObj.selectionDataUrl || undefined),
                referenceImages: ctxObj.refs.length ? ctxObj.refs : undefined,
                contextMode: ctxObj.isFlow ? ctxObj.flowContextMode : undefined,
                sizeHint: ctxObj.frozenBounds || null,
                sessionId: ctxObj.docId ? ('ps-doc-' + ctxObj.docId) : '',
                settings: ctxObj.runSettings,
                signal: task.abort.signal,
                onProgress: function (done, total) {
                    if (!ctxObj.isFlow && total > 1) {
                        task.progress.setText('已完成 ' + done + '/' + total + '…');
                        logInfo('任务', '生图进度 ' + done + '/' + total, { taskTag: taskTag });
                    }
                }
            });

            if (!generated.success || !generated.images || !generated.images.length) {
                if (generated.canceled || task.abort.signal.aborted) throw new Error('已取消生成');
                throw new Error(generated.error || '未返回可用图像');
            }

            var firstImgSpec = describeImageDataUrl(generated.images[0] && generated.images[0].dataUrl);
            logOk('任务', '接口返回 ' + generated.images.length + ' 张成图' + (firstImgSpec ? (' · ' + firstImgSpec) : '') + '（已耗时 ' + formatDuration(Date.now() - task.startedAt) + '）', { taskTag: taskTag });

            var placed = false;
            var placeError = '';
            var placeMeta = null;
            var sharedGroup = {
                groupId: null,
                groupName: buildTaskGroupName(taskTag, ctxObj.modelInfo.name)
            };
            if (ctxObj.runAutoPlace && root.HuanmengPS && root.HuanmengPS.isAvailable()) {
                task.progress.setText(ctxObj.runAutoColorMatch ? '正在精确回贴并融合校色…' : '正在精确回贴到 Photoshop…');
                try {
                    var activeBefore = root.HuanmengPS.getActiveDocument();
                    var returnDocId = activeBefore && (!ctxObj.docId || activeBefore.id !== ctxObj.docId) ? activeBefore.id : null;
                    var placeRes = await root.HuanmengPlace.placeOrOpen(generated.images[0].dataUrl, {
                        documentId: ctxObj.docId,
                        bounds: cloneBounds(ctxObj.frozenBounds),
                        mode: 'smart',
                        layerMask: true,
                        groupMask: ctxObj.runAutoGroup !== false,
                        groupId: sharedGroup.groupId,
                        groupName: sharedGroup.groupName,
                        layerName: 'Aurora Studio ' + taskTag + ' · ' + ctxObj.modelInfo.name + (generated.images.length > 1 ? ' #1' : ''),
                        colorMatch: ctxObj.runAutoColorMatch ? { method: 'wavelet', strength: 100 } : null
                    });
                    placed = true;
                    placeMeta = placeRes || null;
                    if (placeRes && placeRes.groupId) {
                        sharedGroup.groupId = placeRes.groupId;
                        if (placeRes.groupName) sharedGroup.groupName = placeRes.groupName;
                    }
                    var autoStatus = formatPlaceStatus(placeMeta, ctxObj.runAutoColorMatch);
                    if (autoStatus.cmFailed) {
                        logWarn('PS', '已回贴原选区，但自动校色未生效：' + autoStatus.cmError, { taskTag: taskTag });
                        toast('已回贴，但自动校色未生效：' + autoStatus.cmError);
                    } else {
                        logOk('PS', '已精确回贴原选区（' + autoStatus.tags.join(' + ') + '）', { taskTag: taskTag });
                    }
                    if (returnDocId) {
                        try { await root.HuanmengPS.selectDocument(returnDocId); } catch (ignore) {}
                    }
                } catch (err) {
                    placeError = err && err.message ? err.message : String(err);
                    logErr('PS', '自动回贴失败：' + placeError, { taskTag: taskTag });
                }
            }

            if (ctxObj.isFlow && ctxObj.docId && ctxObj.frozenBounds) {
                var afterPlaceHash = ctxObj.currentHash;
                if (placed) {
                    try {
                        var postB64 = await root.HuanmengPS.captureSelectionBase64(ctxObj.frozenBounds, { documentId: ctxObj.docId });
                        if (postB64) afterPlaceHash = pixelFingerprint(postB64);
                    } catch (ignore) {}
                }
                state.lastFlow = {
                    docId: ctxObj.docId,
                    boundsKey: ctxObj.bKey,
                    sentHash: ctxObj.currentHash,
                    afterPlaceHash: afterPlaceHash,
                    ts: Date.now()
                };
                renderFlowModeChip();
            }

            var elapsedMs = Date.now() - task.startedAt;
            task.progress.stopTimer();
            var rec = {
                id: 'res_' + Date.now() + '_' + task.seq,
                taskTag: taskTag,
                elapsedMs: elapsedMs,
                prompt: ctxObj.prompt,
                modelName: ctxObj.modelInfo.name,
                images: generated.images,
                documentId: ctxObj.docId,
                bounds: ctxObj.frozenBounds,
                placed: placed,
                placeError: placeError,
                placeMeta: placeMeta,
                taskGroup: sharedGroup,
                requestedColorMatch: ctxObj.runAutoColorMatch,
                beforeUrl: String(ctxObj.selectionDataUrl || '')
            };
            renderResultBubble(rec, task.progress.el);
            reportPromptUsage({ prompt: ctxObj.prompt, model: ctxObj.modelInfo.name, channel: ctxObj.modelInfo.provider || '', source: 'create' });
            uploadPersonalRecord({
                prompt: ctxObj.prompt,
                model: ctxObj.modelInfo.name,
                channel: ctxObj.modelInfo.provider || '',
                source: 'create',
                beforeDataUrl: String(ctxObj.selectionDataUrl || ''),
                afterDataUrls: (generated.images || []).map(function (im) { return im && im.dataUrl; }).filter(Boolean)
            });
            logOk('任务', '任务完成 · 总耗时 ' + formatDuration(elapsedMs), { taskTag: taskTag });

            var promptBrief = String(ctxObj.prompt || '').replace(/\s+/g, ' ').trim();
            if (promptBrief.length > 42) promptBrief = promptBrief.slice(0, 42) + '…';
            var notifyTitle = placed ? 'Aurora Studio · 生图完成并已回贴' : 'Aurora Studio · 生图完成';
            var notifyBody = taskTag + ' · ' + ctxObj.modelInfo.name + ' · 共 ' + generated.images.length + ' 张 · 耗时 ' + formatDuration(elapsedMs) +
                (promptBrief ? ('\n' + promptBrief) : '');
            sendDesktopNotify(notifyTitle, notifyBody, false);

            try {
                var thumbForFirst = '';
                if (placed && ctxObj.docId && ctxObj.frozenBounds && root.HuanmengPS && typeof root.HuanmengPS.capturePreviewDataUrl === 'function') {
                    try {
                        thumbForFirst = await root.HuanmengPS.capturePreviewDataUrl(ctxObj.frozenBounds, {
                            maxDimension: 480,
                            documentId: ctxObj.docId
                        });
                    } catch (ignore) {}
                }
                for (var hi = 0; hi < generated.images.length; hi++) {
                    var imgDataUrl = generated.images[hi].dataUrl;
                    var smallThumb = hi === 0 && thumbForFirst
                        ? thumbForFirst
                        : (imgDataUrl && imgDataUrl.length < 180000 ? imgDataUrl : '');
                    await root.MalouStore.addHistory({
                        prompt: ctxObj.prompt,
                        model: ctxObj.runModel,
                        modelName: ctxObj.modelInfo.name,
                        resolution: ctxObj.runResolution,
                        placed: hi === 0 && placed,
                        documentId: ctxObj.docId,
                        bounds: cloneBounds(ctxObj.frozenBounds)
                    }, imgDataUrl, smallThumb);
                }
            } catch (ignore) {}
        } catch (err) {
            var elapsedErr = formatDuration(Date.now() - task.startedAt);
            var msg = err && err.message ? err.message : String(err);
            var isCancel = msg === '已取消生成' || (task.abort && task.abort.signal.aborted);
            var displayMsg = taskTag + ' · ' + (isCancel ? '已停止' : msg) + '（耗时 ' + elapsedErr + '）';
            task.progress.stopTimer();
            appendErrorBubble('createMessages', displayMsg, isCancel ? '' : ctxObj.prompt, task.progress.el);
            if (isCancel) logWarn('任务', '已取消 · 耗时 ' + elapsedErr, { taskTag: taskTag });
            else logErr('任务', msg + '（耗时 ' + elapsedErr + '）', { taskTag: taskTag });
        } finally {
            if (flowAcquired) releaseFlowTurn();
            removeActiveTask(task.id);
        }
    }

    /* ---------------- 微信风格视觉对话 ---------------- */

    function seedChatWelcome() {
        var host = $('chatMessages');
        if (!host) return;
        host.innerHTML =
            '<div class="wx-msg">' +
                '<div class="wx-avatar is-ai">A</div>' +
                '<div class="wx-bubble-col">' +
                    '<div class="wx-bubble is-ai">带当前选区直接提问，支持分析肤色、构图与反推修图提示词，回复可一键发去生图。' +
                        '<div class="wx-quick-row">' +
                            '<div class="wx-quick-chip" data-q="分析这张图的肤色与光影问题，给出精修方向。">肤色光影分析</div>' +
                            '<div class="wx-quick-chip" data-q="给出这张图的构图与裁剪优化建议。">构图建议</div>' +
                            '<div class="wx-quick-chip" data-q="根据这张图直接写一段高质量的 AI 修图提示词，直接输出提示词正文即可。">写修图提示词</div>' +
                        '</div>' +
                    '</div>' +
                '</div>' +
            '</div>';
        qAll(host, '[data-q]').forEach(function (chip) {
            chip.addEventListener('click', function () {
                $('chatInput').value = chip.getAttribute('data-q');
                runChat();
            });
        });
    }

    function appendChatMsg(role, text, hasImg) {
        var host = $('chatMessages');
        var div = document.createElement('div');
        div.className = 'wx-msg' + (role === 'user' ? ' is-user' : '');
        var actionsHtml = role === 'assistant'
            ? '<div class="wx-actions">' +
                '<div class="wx-act-btn is-primary" data-send-gen="1" role="button">发去生图</div>' +
                '<div class="wx-act-btn" data-copy-txt="1" role="button">复制</div>' +
              '</div>'
            : (hasImg ? '<div class="wx-bubble-meta"><span class="wx-tag is-green">已附带 PS 选区</span></div>' : '');

        div.innerHTML =
            '<div class="wx-avatar ' + (role === 'user' ? 'is-me' : 'is-ai') + '">' + (role === 'user' ? '我' : 'A') + '</div>' +
            '<div class="wx-bubble-col">' +
                '<div class="wx-bubble ' + (role === 'user' ? 'is-user' : 'is-ai') + '">' + esc(text) + '</div>' +
                actionsHtml +
            '</div>';
        host.appendChild(div);

        if (role === 'assistant') {
            var genBtn = div.querySelector('[data-send-gen]');
            if (genBtn) genBtn.addEventListener('click', function () {
                $('promptInput').value = text;
                saveUi({ draft: text });
                setPage('create');
                $('promptInput').focus();
                toast('已填入生图提示词');
            });
            var copyBtn = div.querySelector('[data-copy-txt]');
            if (copyBtn) copyBtn.addEventListener('click', async function () {
                var ok = await copyTextSafe(text);
                toast(ok ? '已复制内容' : '复制失败，请手动选中复制');
            });
        }
        scrollToBottom('chatScroll');
    }

    function setChatBusy(busy) {
        state.chatBusy = busy;
        var btn = $('chatSendBtn');
        var label = $('chatSendLabel');
        if (btn) btn.classList.toggle('is-busy', busy);
        if (label) label.textContent = busy ? '停止' : '发送';
    }

    async function runChat() {
        if (state.chatBusy) {
            if (state.chatAbort) state.chatAbort.abort();
            return;
        }
        var input = $('chatInput');
        var text = String(input.value || '').trim();
        if (!text) { toast('请输入问题'); input.focus(); return; }

        var activeCh = getActiveChannel();
        if (SUPPORTED_CHAT_PROVIDERS.indexOf(activeCh) < 0 || !state.chatModel) {
            toast('当前渠道「' + channelLabel(activeCh) + '」仅支持生图，请先在设置中切换到对话渠道');
            return;
        }
        if (!hasValidKeyForCurrent()) {
            toast('请先在设置中填写 ' + channelLabel(activeCh) + ' API Key');
            state.settingsTab = activeCh;
            setPage('settings');
            return;
        }

        if (!state.chatSession) {
            state.chatSession = root.HuanmengChat.createSession({
                model: state.chatModel
            });
        } else {
            state.chatSession.setModel(state.chatModel);
        }

        input.value = '';
        setChatBusy(true);
        state.chatAbort = new AbortController();

        var imageDataUrl = '';
        if (state.chatVision) {
            var ctx = await refreshPsContext(true);
            if (state.chatAbort && state.chatAbort.signal.aborted) {
                setChatBusy(false);
                state.chatAbort = null;
                return;
            }
            if (ctx.available && ctx.doc && ctx.bounds) {
                try {
                    var b64 = await root.HuanmengPS.captureSelectionBase64(ctx.bounds, { documentId: ctx.doc.id });
                    if (b64) imageDataUrl = root.HuanmengCore.toDataUrl(b64);
                } catch (ignore) {}
            }
        }
        if (state.chatAbort && state.chatAbort.signal.aborted) {
            setChatBusy(false);
            state.chatAbort = null;
            return;
        }

        appendChatMsg('user', text, !!imageDataUrl);
        var host = $('chatMessages');
        var progDiv = document.createElement('div');
        progDiv.className = 'wx-msg';
        progDiv.innerHTML = '<div class="wx-avatar is-ai">A</div><div class="wx-bubble-col"><div class="wx-bubble is-ai"><span class="wx-typing"><span class="wx-typing-dots"><span></span><span></span><span></span></span><span>思考中…</span></span></div></div>';
        host.appendChild(progDiv);
        scrollToBottom('chatScroll');

        try {
            var res = await state.chatSession.send({
                text: text,
                imageBase64: imageDataUrl || undefined,
                signal: state.chatAbort.signal
            });
            if (progDiv.parentNode) progDiv.parentNode.removeChild(progDiv);
            if (!res.success) throw new Error(res.error || '发送失败');
            appendChatMsg('assistant', res.text || '');
        } catch (err) {
            if (progDiv.parentNode) progDiv.parentNode.removeChild(progDiv);
            appendErrorBubble('chatMessages', err && err.message ? err.message : String(err), '');
        } finally {
            setChatBusy(false);
            state.chatAbort = null;
        }
    }

    /* ---------------- 一键中性灰页（融合蛋挞 TartTone 引擎） ---------------- */

    function grayModeConfig(mode) {
        var engine = root.ZhuangNeutralGray;
        if (engine && engine.MODES && engine.MODES[mode]) return engine.MODES[mode];
        if (mode === 'lighting') {
            return {
                id: 'lighting',
                label: '光影强化',
                blendLabel: '叠加',
                actionLabel: '生成光影层',
                description: '拉开受光面与阴影的层次，向选区边缘逐渐减弱。',
                defaultOpacity: 75
            };
        }
        return {
            id: 'even',
            label: '微观匀光',
            blendLabel: '柔光',
            actionLabel: '生成匀光层',
            description: '柔化局部亮斑和浅阴影，保留脸部轮廓。',
            defaultOpacity: 75
        };
    }

    function formatShortTime(ts) {
        var d = new Date(ts || Date.now());
        var hh = String(d.getHours()).padStart(2, '0');
        var mm = String(d.getMinutes()).padStart(2, '0');
        var ss = String(d.getSeconds()).padStart(2, '0');
        return hh + ':' + mm + ':' + ss;
    }

    function updateGrayProgressDom() {
        if (state.page !== 'gray') return;
        var st = state.grayStatus || { kind: 'idle', text: '先在画布上圈出要处理的区域。', progress: 0 };
        var fill = $('ngProgressFill');
        if (fill) {
            fill.style.width = Math.max(0, Math.min(100, Math.round((st.progress || 0) * 100))) + '%';
        }
        var box = $('ngStatusBox');
        if (box) {
            box.className = 'wx-ng-status' + (st.kind === 'ok' ? ' is-ok' : (st.kind === 'err' ? ' is-err' : ''));
            box.textContent = st.text || '';
        }
    }

    function renderGrayPage() {
        var host = $('page-gray');
        if (!host) return;
        var cfg = grayModeConfig(state.grayMode);
        var busy = !!state.grayBusy;
        var st = state.grayStatus || { kind: 'idle', text: '先在画布上圈出要处理的区域。', progress: 0 };
        var opacityOptions = [50, 75, 100];
        var logsHtml = '';
        if (state.grayLogs && state.grayLogs.length) {
            logsHtml =
                '<div class="wx-card">' +
                    '<div class="wx-card-head">' +
                        '<span class="wx-card-title">本次生成记录 (' + state.grayLogs.length + ')</span>' +
                        '<div class="wx-act-btn" id="btnClearGrayLogs" role="button">清空</div>' +
                    '</div>' +
                    '<div class="wx-ng-log-list">' +
                        state.grayLogs.map(function (item) {
                            return '<div class="wx-ng-log-item">' +
                                '<span class="wx-ng-log-name">' + esc(item.name) + '</span>' +
                                '<span class="wx-ng-log-sub">' + esc(item.blendLabel) + ' ' + item.opacity + '% · ' + item.width + '×' + item.height + ' · ' + esc(item.time) + '</span>' +
                            '</div>';
                        }).join('') +
                    '</div>' +
                '</div>';
        }

        host.innerHTML =
            '<div class="wx-card">' +
                '<div class="wx-card-head">' +
                    '<span class="wx-card-title">一键中性灰</span>' +
                    '<span class="wx-ng-badge">TartTone 原生引擎</span>' +
                '</div>' +
                '<div class="wx-ng-tabs">' +
                    '<div class="wx-ng-tab' + (state.grayMode === 'even' ? ' is-active' : '') + (busy ? ' is-disabled' : '') + '" data-ng-mode="even" role="button" tabindex="0">微观匀光</div>' +
                    '<div class="wx-ng-tab' + (state.grayMode === 'lighting' ? ' is-active' : '') + (busy ? ' is-disabled' : '') + '" data-ng-mode="lighting" role="button" tabindex="0">光影强化</div>' +
                '</div>' +
                '<div class="wx-ng-desc">' + esc(cfg.description) + '</div>' +
                '<div class="wx-ng-meta-row">' +
                    '<span>混合模式</span>' +
                    '<span class="wx-ng-meta-val">' + esc(cfg.blendLabel) + '</span>' +
                '</div>' +
                '<div class="wx-ng-meta-row">' +
                    '<span>图层不透明度</span>' +
                    '<div class="wx-ng-opacity-group">' +
                        opacityOptions.map(function (op) {
                            return '<div class="wx-ng-op-btn' + (state.grayOpacity === op ? ' is-active' : '') + (busy ? ' is-disabled' : '') + '" data-ng-op="' + op + '" role="button" tabindex="0">' + op + '%</div>';
                        }).join('') +
                    '</div>' +
                '</div>' +
                '<div class="wx-ng-action-btn' + (busy ? ' is-disabled' : '') + '" id="btnRunNeutralGray" role="button" tabindex="0">' +
                    esc(busy ? '正在处理选区…' : cfg.actionLabel) +
                '</div>' +
                (busy ? (
                    '<div class="wx-ng-progress-wrap">' +
                        '<div class="wx-ng-progress-track"><div class="wx-ng-progress-fill" id="ngProgressFill" style="width:' + Math.round((st.progress || 0) * 100) + '%;"></div></div>' +
                    '</div>'
                ) : '') +
                '<div class="wx-ng-status' + (st.kind === 'ok' ? ' is-ok' : (st.kind === 'err' ? ' is-err' : '')) + '" id="ngStatusBox" role="status">' +
                    esc(st.text) +
                '</div>' +
                '<div class="wx-ng-desc" style="margin-top:10px;">中性灰功能来源：' +
                    '<span class="wx-link" data-open-url="https://github.com/dantaphotograph-ux/danta-photoshop-plugin">github.com/dantaphotograph-ux/danta-photoshop-plugin</span>' +
                '</div>' +
            '</div>' +
            logsHtml +
            '<div class="wx-card">' +
                '<div class="wx-card-head"><span class="wx-card-title">使用说明</span></div>' +
                '<div class="wx-ng-tips">' +
                    '<p>1. 先在 Photoshop 画布上使用套索、选框或羽化选区圈出需要修匀或塑光的区域。</p>' +
                    '<p>2. 支持 8 位与 16 位 RGB 文档，生成独立中性灰图层并置顶，单步 Ctrl+Z 即可撤销。</p>' +
                    '<p>3. 微观匀光采用柔光消除局部亮斑暗影；光影强化采用叠加拉开立体明暗过渡。</p>' +
                '</div>' +
            '</div>';

        qAll(host, '[data-open-url]').forEach(function (link) {
            link.addEventListener('click', function () {
                var url = link.getAttribute('data-open-url');
                if (!url) return;
                try {
                    if (root.ZhuangDesktop && typeof root.ZhuangDesktop.openExternal === 'function') {
                        root.ZhuangDesktop.openExternal(url);
                    } else {
                        root.open(url, '_blank');
                    }
                } catch (ignore) {}
            });
        });

        qAll(host, '[data-ng-mode]').forEach(function (el) {
            el.addEventListener('click', function () {
                if (state.grayBusy) return;
                var nextMode = el.getAttribute('data-ng-mode') === 'lighting' ? 'lighting' : 'even';
                if (state.grayMode === nextMode) return;
                state.grayMode = nextMode;
                state.grayStatus = { kind: 'idle', text: '先在画布上圈出要处理的区域。', progress: 0 };
                saveUi({ neutralGrayMode: nextMode });
                renderGrayPage();
            });
        });

        qAll(host, '[data-ng-op]').forEach(function (el) {
            el.addEventListener('click', function () {
                if (state.grayBusy) return;
                var nextOp = Math.max(10, Math.min(100, parseInt(el.getAttribute('data-ng-op'), 10) || 75));
                state.grayOpacity = nextOp;
                saveUi({ neutralGrayOpacity: nextOp });
                renderGrayPage();
            });
        });

        var runEl = $('btnRunNeutralGray');
        if (runEl) {
            runEl.addEventListener('click', function () {
                runNeutralGray();
            });
        }

        var clearLogEl = $('btnClearGrayLogs');
        if (clearLogEl) {
            clearLogEl.addEventListener('click', function () {
                state.grayLogs = [];
                renderGrayPage();
            });
        }
    }

    async function runNeutralGray() {
        if (state.grayBusy) return;
        if (!root.ZhuangNeutralGray || typeof root.ZhuangNeutralGray.generate !== 'function') {
            state.grayStatus = { kind: 'err', text: '中性灰引擎模块未加载。', progress: 0 };
            renderGrayPage();
            return;
        }
        state.grayBusy = true;
        var grayStart = Date.now();
        state.grayStatus = { kind: 'busy', text: '正在处理选区…', progress: 0.03 };
        renderGrayPage();
        logInfo('中性灰', '开始执行 ' + grayModeConfig(state.grayMode).label + '（不透明度 ' + state.grayOpacity + '%）');
        try {
            var res = await root.ZhuangNeutralGray.generate(state.grayMode, {
                opacity: state.grayOpacity,
                onProgress: function (info) {
                    var pct = Math.max(0, Math.min(100, Math.round(((info && info.value) || 0) * 100)));
                    var lbl = (info && info.label) ? info.label : '正在处理选区';
                    state.grayStatus = { kind: 'busy', text: lbl + '（' + pct + '%）…', progress: (info && info.value) || 0 };
                    updateGrayProgressDom();
                }
            });
            var layerName = (res && res.name) || grayModeConfig(state.grayMode).layerName;
            var grayElapsed = formatDuration(Date.now() - grayStart);
            state.grayStatus = { kind: 'ok', text: '已生成「' + layerName + '」（耗时 ' + grayElapsed + '）。', progress: 1 };
            state.grayLogs.unshift({
                name: layerName,
                blendLabel: (res && res.blendLabel) || grayModeConfig(state.grayMode).blendLabel,
                opacity: (res && res.opacity) || state.grayOpacity,
                width: (res && res.width) || 0,
                height: (res && res.height) || 0,
                time: formatShortTime(Date.now())
            });
            if (state.grayLogs.length > 8) state.grayLogs.length = 8;
            logOk('中性灰', '已生成「' + layerName + '」· ' + ((res && res.width) || 0) + '×' + ((res && res.height) || 0) + ' · 耗时 ' + grayElapsed);
            toast('已生成「' + layerName + '」');
            sendDesktopNotify(
                'Aurora Studio · 中性灰处理完成',
                '已生成「' + layerName + '」图层（' + ((res && res.width) || 0) + '×' + ((res && res.height) || 0) + '）· 耗时 ' + grayElapsed,
                false
            );
        } catch (error) {
            var msg = String((error && error.message) || error || '处理失败').replace(/^Error:\s*/, '');
            state.grayStatus = { kind: 'err', text: msg, progress: 0 };
            logErr('中性灰', msg);
            toast(msg);
        } finally {
            state.grayBusy = false;
            renderGrayPage();
            refreshPsContext(true);
        }
    }

    /* ---------------- 预设整理管理页 ---------------- */

    function syncAllRingPresetClients() {
        if (root.MalouRingBridge) root.MalouRingBridge.pushState();
        if (root.ZhuangDesktopRuntime && typeof root.ZhuangDesktopRuntime.syncRingPresets === 'function') {
            root.ZhuangDesktopRuntime.syncRingPresets();
        }
    }

    /* 快速页「存为预设」：写入「预设整理」并同步圆环 */
    function addQuickPreset(payload) {
        if (!payload || !payload.prompt || !root.MalouStore) return 0;
        var added = 0;
        try {
            added = root.MalouStore.importPresetsJson(JSON.stringify([{
                category: payload.category || '快速 · 收藏',
                name: payload.name || '快速提示词',
                prompt: String(payload.prompt)
            }]));
        } catch (ignore) {
            return 0;
        }
        if (added > 0) {
            syncAllRingPresetClients();
            logOk('预设', '已从快速页新增预设 · ' + (payload.name || ''));
            if (state.page === 'presets') renderPresetsPage();
        }
        return added;
    }

    /* 一次性清理旧版本自动并入「预设整理 / 圆环」的快速页预设（分类前缀「快速 ·」），避免污染圆环 */
    function purgeQuickImportedPresetsOnce() {
        try {
            var flagKey = 'aurora_quick_ring_purged_v1';
            if (root.localStorage && root.localStorage.getItem(flagKey) === '1') return;
            if (!root.MalouStore || typeof root.MalouStore.allPresets !== 'function') return;
            var list = root.MalouStore.allPresets() || [];
            var removed = 0;
            list.forEach(function (p) {
                var cat = String((p && p.category) || '').trim();
                if (/^快速\s*[·•.\-_/／]/.test(cat) || cat === '快速') {
                    try { root.MalouStore.removePreset(p.id); removed++; } catch (ignore) {}
                }
            });
            if (root.localStorage) root.localStorage.setItem(flagKey, '1');
            if (removed > 0) {
                syncAllRingPresetClients();
                logOk('预设', '已清理 ' + removed + ' 条误入圆环的快速页预设');
            }
        } catch (ignore) {}
    }

    /* 快速页的 NB3 精修预设并入「预设整理」与圆环：统一走 MalouStore，自动按分类+名称去重 */
    function importQuickPresets(list) {
        if (!Array.isArray(list) || !list.length || !root.MalouStore) return 0;
        var added = 0;
        try {
            added = root.MalouStore.importPresetsJson(JSON.stringify(list));
        } catch (ignore) {
            return 0;
        }
        if (added > 0) {
            syncAllRingPresetClients();
            logOk('快速', '已将 ' + added + ' 条快速页精修预设并入「预设整理」与圆环');
            if (state.page === 'presets') renderPresetsPage();
        }
        return added;
    }

    function openPresetImportModal() {
        var rootEl = $('modalRoot');
        if (!rootEl) return;
        rootEl.innerHTML =
            '<div class="wx-modal" id="presetImportModal">' +
                '<div class="wx-card" style="width:92%;max-width:420px;margin:0;">' +
                    '<div class="wx-card-head"><span class="wx-card-title">批量导入预设 JSON</span></div>' +
                    '<div class="wx-pm-textarea-shell">' +
                        '<textarea class="wx-pm-textarea" id="pmImportArea" uxp-quiet="true" style="height:130px !important;max-height:180px !important;" placeholder=\'粘贴预设 JSON 数组，如：[{"category":"自定义","name":"质感磨皮","prompt":"..."}]\'></textarea>' +
                    '</div>' +
                    '<div class="wx-pm-editor-foot">' +
                        '<span class="wx-foot-hint">自动按「分类 + 名称」去重</span>' +
                        '<div class="wx-pm-editor-btns">' +
                            '<div class="wx-set-btn" id="pmImportCancel" role="button">取消</div>' +
                            '<div class="wx-set-btn is-primary" id="pmImportOk" role="button">确认导入</div>' +
                        '</div>' +
                    '</div>' +
                '</div>' +
            '</div>';
        $('pmImportCancel').addEventListener('click', function () { rootEl.innerHTML = ''; });
        $('presetImportModal').addEventListener('click', function (e) { if (e.target.id === 'presetImportModal') rootEl.innerHTML = ''; });
        $('pmImportOk').addEventListener('click', function () {
            try {
                var raw = ($('pmImportArea') && $('pmImportArea').value) || '';
                var n = root.MalouStore.importPresetsJson(raw);
                syncAllRingPresetClients();
                rootEl.innerHTML = '';
                renderPresetsPage();
                toast(n > 0 ? ('已导入 ' + n + ' 条预设并同步到圆环') : '没有新增预设（可能已全部存在）');
            } catch (err) {
                toast('导入失败：' + (err && err.message ? err.message : 'JSON 格式有误'));
            }
        });
    }

    function renderPresetCardHtml(p, showCatTag) {
        return '<div class="wx-pm-item">' +
            '<div class="wx-pm-item-head">' +
                '<div class="wx-pm-item-left">' +
                    '<span class="wx-pm-item-name" title="' + esc(p.name) + '">' + esc(p.name) + '</span>' +
                    (showCatTag ? '<span class="wx-pm-cat-tag">' + esc(p.category || '未分类') + '</span>' : '') +
                '</div>' +
                '<div class="wx-pm-item-acts">' +
                    '<div class="wx-pm-mini-btn is-primary" data-pm-use="' + esc(p.id) + '" role="button">使用</div>' +
                    '<div class="wx-pm-mini-btn" data-pm-edit="' + esc(p.id) + '" role="button">编辑</div>' +
                    '<div class="wx-pm-mini-btn" data-pm-copy="' + esc(p.id) + '" role="button">复制</div>' +
                    '<div class="wx-pm-mini-btn is-danger" data-pm-del="' + esc(p.id) + '" role="button" title="删除预设">删</div>' +
                '</div>' +
            '</div>' +
            '<div class="wx-pm-item-prompt">' + esc(p.prompt) + '</div>' +
        '</div>';
    }

    function renderPresetsListOnly(host) {
        var listBox = host.querySelector('#pmListBox');
        var countTitle = host.querySelector('#pmCountTitle');
        if (!listBox) return;
        var all = root.MalouStore.allPresets();
        var q = String(state.presetMgrQuery || '').trim().toLowerCase();
        var filtered = all.filter(function (p) {
            if (state.presetMgrCat && String(p.category || '') !== state.presetMgrCat) return false;
            if (!q) return true;
            return String(p.name || '').toLowerCase().indexOf(q) > -1
                || String(p.category || '').toLowerCase().indexOf(q) > -1
                || String(p.prompt || '').toLowerCase().indexOf(q) > -1;
        });
        if (countTitle) {
            countTitle.textContent = (filtered.length === all.length)
                ? ('预设库 (' + all.length + ')')
                : ('预设库 (' + filtered.length + '/' + all.length + ')');
        }
        if (!filtered.length) {
            listBox.innerHTML = '<div class="wx-log-empty" style="padding:18px 6px;">当前筛选下暂无预设，点击右上角「+ 新建」添加自定义预设。</div>';
            return;
        }

        // 全部视图且未搜索时，按分组折叠/分隔显示；选中单一分组或搜索时平铺展示
        if (!state.presetMgrCat && !q) {
            var groups = [];
            var gMap = {};
            filtered.forEach(function (p) {
                var cat = p.category || '未分类';
                if (!gMap[cat]) {
                    gMap[cat] = { name: cat, items: [] };
                    groups.push(gMap[cat]);
                }
                gMap[cat].items.push(p);
            });
            listBox.innerHTML = groups.map(function (g) {
                var collapsed = !!(state.presetMgrCollapsed && state.presetMgrCollapsed[g.name]);
                return '<div class="wx-pm-group">' +
                    '<div class="wx-pm-group-hd" data-pm-toggle-group="' + esc(g.name) + '" role="button">' +
                        '<div class="wx-pm-group-hd-left">' +
                            '<span class="wx-pm-group-arrow">' + (collapsed ? '▸' : '▾') + '</span>' +
                            '<span class="wx-pm-group-title">' + esc(g.name) + '</span>' +
                            '<span class="wx-pm-group-count">' + g.items.length + ' 条</span>' +
                        '</div>' +
                        '<span class="wx-pm-group-only" data-pm-focus-cat="' + esc(g.name) + '" role="button">仅看</span>' +
                    '</div>' +
                    (collapsed ? '' : '<div class="wx-pm-group-body">' + g.items.map(function (p) {
                        return renderPresetCardHtml(p, false);
                    }).join('') + '</div>') +
                '</div>';
            }).join('');
        } else {
            var showTag = !state.presetMgrCat;
            listBox.innerHTML = filtered.map(function (p) {
                return renderPresetCardHtml(p, showTag);
            }).join('');
        }

        qAll(listBox, '[data-pm-toggle-group]').forEach(function (el) {
            el.addEventListener('click', function () {
                var gname = el.getAttribute('data-pm-toggle-group');
                if (!gname) return;
                state.presetMgrCollapsed[gname] = !state.presetMgrCollapsed[gname];
                renderPresetsListOnly(host);
            });
        });

        qAll(listBox, '[data-pm-focus-cat]').forEach(function (el) {
            el.addEventListener('click', function (e) {
                e.stopPropagation();
                state.presetMgrCat = el.getAttribute('data-pm-focus-cat') || '';
                state.presetMgrRenaming = false;
                renderPresetsPage();
            });
        });

        qAll(listBox, '[data-pm-use]').forEach(function (el) {
            el.addEventListener('click', function () {
                var p = root.MalouStore.findPreset(el.getAttribute('data-pm-use'));
                if (!p) return;
                var input = $('promptInput');
                if (input) input.value = p.prompt;
                saveDraftDebounced(p.prompt);
                setPage('create');
                if (input) { try { input.focus(); } catch (ignore) {} }
                toast('已填入预设：' + p.name);
            });
        });

        qAll(listBox, '[data-pm-edit]').forEach(function (el) {
            el.addEventListener('click', function () {
                state.presetMgrEditId = el.getAttribute('data-pm-edit') || '';
                state.presetMgrEditorOpen = true;
                renderPresetsPage();
                host.scrollTop = 0;
            });
        });

        qAll(listBox, '[data-pm-copy]').forEach(function (el) {
            el.addEventListener('click', async function () {
                var p = root.MalouStore.findPreset(el.getAttribute('data-pm-copy'));
                if (!p) return;
                var ok = await copyTextSafe(p.prompt);
                toast(ok ? ('已复制：' + p.name) : '复制失败');
            });
        });

        qAll(listBox, '[data-pm-del]').forEach(function (el) {
            el.addEventListener('click', function () {
                var pid = el.getAttribute('data-pm-del');
                if (!pid) return;
                root.MalouStore.removePreset(pid);
                if (state.presetMgrEditId === pid) {
                    state.presetMgrEditId = '';
                    state.presetMgrEditorOpen = false;
                }
                syncAllRingPresetClients();
                renderPresetsPage();
                toast('已删除预设并同步圆环');
            });
        });
    }

    /* ---------------- 快速页：Lumina 原版三段式工作台（画面 → 意图 → 生成） ---------------- */
    function renderQuickPage() {
        if (root.AuroraQuickLumina && typeof root.AuroraQuickLumina.mount === 'function') {
            root.AuroraQuickLumina.mount();
            return;
        }
        var host = $('page-quick');
        if (host && !host.getAttribute('data-lq-fallback')) {
            host.setAttribute('data-lq-fallback', '1');
            host.innerHTML = '<div class="wx-card"><div class="wx-card-head"><span class="wx-card-title">快速页未加载</span></div>' +
                '<div class="wx-quick-empty">缺少 renderer/lumina/panel.js，请重新安装完整版本。</div></div>';
        }
    }


    /* 作者主页地址：预设整理页右上「我的主页 →」入口 */
    var HOME_PAGE_URL = 'https://www.zero-ai.cloud/';

    function renderPresetsPage() {
        var host = $('page-presets');
        if (!host) return;
        var all = root.MalouStore.allPresets();
        var cats = getPresetCategories();
        var activeCatObj = null;
        for (var ci = 0; ci < cats.length; ci++) {
            if (cats[ci].name === state.presetMgrCat) { activeCatObj = cats[ci]; break; }
        }
        if (state.presetMgrCat && !activeCatObj) {
            state.presetMgrCat = '';
            state.presetMgrRenaming = false;
        }

        var editing = state.presetMgrEditId ? root.MalouStore.findPreset(state.presetMgrEditId) : null;
        if (!editing) state.presetMgrEditId = '';
        var showEditor = !!(state.presetMgrEditorOpen || editing);

        var editorCardHtml = showEditor
            ? '<div class="wx-card">' +
                '<div class="wx-card-head">' +
                    '<span class="wx-card-title">' + (editing ? ('编辑预设：' + esc(editing.name)) : '新建自定义预设') + '</span>' +
                    '<div class="wx-set-btn" id="pmCloseEditorBtn" role="button">收起</div>' +
                '</div>' +
                '<div class="wx-pm-editor-grid">' +
                    renderInputShell({ id: 'pmNameInput', value: editing ? editing.name : '', placeholder: '预设名称（如：高级通透磨皮）', compact: true }) +
                    renderInputShell({ id: 'pmCatInput', value: editing ? editing.category : (state.presetMgrCat || '自定义'), placeholder: '分组名', compact: true }) +
                '</div>' +
                '<div class="wx-pm-cat-quick">' +
                    '<span class="wx-pm-cat-quick-lbl">速选分组：</span>' +
                    cats.map(function (c) {
                        return '<span class="wx-pm-quick-chip" data-pm-pick-cat="' + esc(c.name) + '" role="button">' + esc(c.name) + '</span>';
                    }).join('') +
                '</div>' +
                '<div class="wx-pm-textarea-shell" id="pmPromptShell">' +
                    '<textarea class="wx-pm-textarea" id="pmPromptInput" uxp-quiet="true" placeholder="输入详细修图 / 生图提示词内容…">' + esc(editing ? editing.prompt : '') + '</textarea>' +
                '</div>' +
                '<div class="wx-pm-editor-foot">' +
                    '<div class="wx-set-btn" id="pmFillDraftBtn" role="button">带入草稿</div>' +
                    '<div class="wx-pm-editor-btns">' +
                        (editing ? '<div class="wx-set-btn" id="pmCancelEditBtn" role="button">取消</div>' : '') +
                        '<div class="wx-set-btn is-primary" id="pmSaveBtn" role="button">' + (editing ? '保存修改' : '添加并同步圆环') + '</div>' +
                    '</div>' +
                '</div>' +
              '</div>'
            : '';

        var catActionBarHtml = '';
        if (activeCatObj) {
            if (state.presetMgrRenaming) {
                catActionBarHtml =
                    '<div class="wx-pm-cat-bar">' +
                        renderInputShell({ id: 'pmRenameCatInput', value: activeCatObj.name, placeholder: '输入新分组名', compact: true, style: 'flex:1;margin-right:6px;' }) +
                        '<div class="wx-set-btn is-primary" id="pmRenameSaveBtn" role="button">保存</div>' +
                        '<div class="wx-set-btn" id="pmRenameCancelBtn" role="button" style="margin-left:4px;">取消</div>' +
                    '</div>';
            } else {
                catActionBarHtml =
                    '<div class="wx-pm-cat-bar">' +
                        '<span class="wx-pm-cat-bar-info">当前分组：<strong>' + esc(activeCatObj.name) + '</strong> · ' + activeCatObj.count + ' 条</span>' +
                        '<div class="wx-pm-toolbar-btns">' +
                            '<div class="wx-set-btn" id="pmRenameStartBtn" role="button">改分组名</div>' +
                            '<div class="wx-set-btn" id="pmShowAllCatBtn" role="button">全部</div>' +
                        '</div>' +
                    '</div>';
            }
        }

        host.innerHTML =
            '<div class="wx-pm-source-bar">' +
                '<div class="wx-pm-source-left">' +
                    '<span class="wx-pm-source-tag">快速界面预设来源</span>' +
                    '<span class="wx-pm-source-item">NB3插件 QQ 群 <strong class="wx-pm-source-copy" data-copy="329123597" role="button" title="点击复制群号">329123597</strong></span>' +
                    '<span class="wx-pm-source-sep">·</span>' +
                    '<span class="wx-pm-source-item">快速预设作者 <strong class="wx-pm-name">RED</strong>（QQ <strong class="wx-pm-source-copy" data-copy="1040288024" role="button" title="点击复制 QQ 号">1040288024</strong>）</span>' +
                '</div>' +
                '<span class="wx-pm-source-home" id="pmHomeBtn" role="button" title="打开软件作者主页">我的主页 →</span>' +
            '</div>' +
            editorCardHtml +
            '<div class="wx-card">' +
                '<div class="wx-card-head">' +
                    '<span class="wx-card-title" id="pmCountTitle">预设库 (' + all.length + ')</span>' +
                    '<div class="wx-pm-toolbar-btns">' +
                        '<div class="wx-set-btn is-primary" id="pmNewBtn" role="button">' + (showEditor && !editing ? '收起' : '+ 新建') + '</div>' +
                        '<div class="wx-set-btn" id="pmImportBtn" role="button" title="粘贴 JSON 批量导入预设">导入</div>' +
                        '<div class="wx-set-btn" id="pmExportBtn" role="button" title="复制全部预设 JSON 到剪贴板">导出</div>' +
                        '<div class="wx-set-btn" id="pmRestoreBtn" role="button" title="补回被删除的内置预设，不影响自定义预设">恢复</div>' +
                    '</div>' +
                '</div>' +
                '<div class="wx-pm-toolbar">' +
                    renderInputShell({ id: 'pmSearchInput', value: state.presetMgrQuery, placeholder: '搜索预设名称、分组或关键词…', compact: true }) +
                '</div>' +
                '<div class="wx-pm-cat-grid">' +
                    '<div class="wx-pm-cat-tile' + (!state.presetMgrCat ? ' is-active' : '') + '" data-pm-cat="" role="button">' +
                        '<span class="wx-pm-cat-name">全部</span>' +
                        '<span class="wx-pm-cat-num">' + all.length + '</span>' +
                    '</div>' +
                    cats.map(function (c) {
                        return '<div class="wx-pm-cat-tile' + (state.presetMgrCat === c.name ? ' is-active' : '') + '" data-pm-cat="' + esc(c.name) + '" role="button">' +
                            '<span class="wx-pm-cat-name">' + esc(c.name) + '</span>' +
                            '<span class="wx-pm-cat-num">' + c.count + '</span>' +
                        '</div>';
                    }).join('') +
                '</div>' +
                catActionBarHtml +
                '<div id="pmListBox"></div>' +
            '</div>';

        bindInputShells(host);
        renderPresetsListOnly(host);

        var sourceBar = host.querySelector('.wx-pm-source-bar');
        if (sourceBar) {
            sourceBar.addEventListener('click', function (ev) {
                var t = ev.target;
                var copyEl = (t && t.closest) ? t.closest('[data-copy]') : null;
                if (copyEl) {
                    var txt = copyEl.getAttribute('data-copy') || '';
                    copyTextSafe(txt).then(function (ok) {
                        toast(ok ? ('已复制：' + txt) : '复制失败，请手动选择');
                    });
                    return;
                }
                if (t && t.closest && t.closest('#pmHomeBtn')) openAuthorHomePage();
            });
        }

        $('pmNewBtn').addEventListener('click', function () {
            if (editing) {
                state.presetMgrEditId = '';
                state.presetMgrEditorOpen = true;
            } else {
                state.presetMgrEditorOpen = !state.presetMgrEditorOpen;
            }
            renderPresetsPage();
        });

        var closeEdBtn = $('pmCloseEditorBtn');
        if (closeEdBtn) {
            closeEdBtn.addEventListener('click', function () {
                state.presetMgrEditId = '';
                state.presetMgrEditorOpen = false;
                renderPresetsPage();
            });
        }

        qAll(host, '[data-pm-pick-cat]').forEach(function (el) {
            el.addEventListener('click', function () {
                var catInput = $('pmCatInput');
                if (catInput) catInput.value = el.getAttribute('data-pm-pick-cat') || '';
            });
        });

        var pmPromptEl = $('pmPromptInput');
        var pmPromptShell = $('pmPromptShell');
        if (pmPromptEl && pmPromptShell) {
            pmPromptEl.addEventListener('focus', function () { pmPromptShell.classList.add('is-focused'); });
            pmPromptEl.addEventListener('blur', function () { pmPromptShell.classList.remove('is-focused'); });
        }

        var fillDraftBtn = $('pmFillDraftBtn');
        if (fillDraftBtn) {
            fillDraftBtn.addEventListener('click', function () {
                var draft = String(($('promptInput') && $('promptInput').value) || '').trim();
                if (!draft) { toast('当前生图输入框为空'); return; }
                if (pmPromptEl) pmPromptEl.value = draft;
                toast('已带入当前输入草稿');
            });
        }

        var cancelEditBtn = $('pmCancelEditBtn');
        if (cancelEditBtn) {
            cancelEditBtn.addEventListener('click', function () {
                state.presetMgrEditId = '';
                state.presetMgrEditorOpen = false;
                renderPresetsPage();
            });
        }

        var saveBtn = $('pmSaveBtn');
        if (saveBtn) {
            saveBtn.addEventListener('click', function () {
                try {
                    var n = String(($('pmNameInput') || {}).value || '').trim();
                    var c = String(($('pmCatInput') || {}).value || '').trim() || '自定义';
                    var pr = String(($('pmPromptInput') || {}).value || '').trim();
                    if (editing) {
                        root.MalouStore.updatePreset(editing.id, { name: n, category: c, prompt: pr });
                        state.presetMgrEditId = '';
                        state.presetMgrEditorOpen = false;
                        toast('已更新预设：' + n);
                    } else {
                        root.MalouStore.addPreset({ name: n, category: c, prompt: pr });
                        state.presetMgrEditorOpen = false;
                        toast('已新增预设：' + n);
                    }
                    state.presetMgrCat = c;
                    syncAllRingPresetClients();
                    renderPresetsPage();
                } catch (err) {
                    toast(err && err.message ? err.message : '保存失败');
                }
            });
        }

        var renameStart = $('pmRenameStartBtn');
        if (renameStart) {
            renameStart.addEventListener('click', function () {
                state.presetMgrRenaming = true;
                renderPresetsPage();
                var inp = $('pmRenameCatInput');
                if (inp) { try { inp.focus(); inp.select(); } catch (ignore) {} }
            });
        }
        var renameCancel = $('pmRenameCancelBtn');
        if (renameCancel) {
            renameCancel.addEventListener('click', function () {
                state.presetMgrRenaming = false;
                renderPresetsPage();
            });
        }
        var renameSave = $('pmRenameSaveBtn');
        if (renameSave && activeCatObj) {
            renameSave.addEventListener('click', function () {
                try {
                    var nextName = String(($('pmRenameCatInput') || {}).value || '').trim().slice(0, 14);
                    if (!nextName) { toast('请输入新分组名'); return; }
                    var oldName = activeCatObj.name;
                    var changed = root.MalouStore.renameCategory(oldName, nextName);
                    state.presetMgrRenaming = false;
                    state.presetMgrCat = nextName;
                    syncAllRingPresetClients();
                    renderPresetsPage();
                    toast(changed > 0 ? ('已将「' + oldName + '」改名为「' + nextName + '」') : '分组名称未变化');
                } catch (err) {
                    toast(err && err.message ? err.message : '修改分组名失败');
                }
            });
        }
        var showAllBtn = $('pmShowAllCatBtn');
        if (showAllBtn) {
            showAllBtn.addEventListener('click', function () {
                state.presetMgrCat = '';
                state.presetMgrRenaming = false;
                renderPresetsPage();
            });
        }

        var searchEl = $('pmSearchInput');
        if (searchEl) {
            searchEl.addEventListener('input', function () {
                state.presetMgrQuery = searchEl.value || '';
                renderPresetsListOnly(host);
            });
        }

        qAll(host, '[data-pm-cat]').forEach(function (el) {
            el.addEventListener('click', function () {
                state.presetMgrCat = el.getAttribute('data-pm-cat') || '';
                state.presetMgrRenaming = false;
                renderPresetsPage();
            });
        });

        $('pmExportBtn').addEventListener('click', async function () {
            var json = root.MalouStore.exportPresetsJson();
            var ok = await copyTextSafe(json);
            toast(ok ? '已复制全部预设 JSON 到剪贴板' : '导出复制失败');
        });

        $('pmImportBtn').addEventListener('click', openPresetImportModal);

        $('pmRestoreBtn').addEventListener('click', function () {
            var added = root.MalouStore.restoreBuiltInPresets();
            syncAllRingPresetClients();
            renderPresetsPage();
            toast(added > 0 ? ('已恢复 ' + added + ' 条内置预设') : '内置预设已全部完整');
        });
    }

    /* ---------------- 历史画廊页 ---------------- */

    var _histRenderGen = 0;
    var TRANSPARENT_PIXEL_URL = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

    function renderHistoryPage() {
        var host = $('page-history');
        if (!host) return;
        var gen = ++_histRenderGen;
        var items = root.MalouStore.historyList();
        if (!items.length) {
            host.innerHTML = '<div class="wx-card"><div class="wx-card-title">暂无历史记录</div></div>';
            return;
        }
        var grid = items.map(function (h) {
            var hasThumb = !!h.thumb;
            return '<div class="wx-hist-card">' +
                '<img class="wx-hist-img' + (hasThumb ? '' : ' is-loading') + '" src="' + esc(h.thumb || TRANSPARENT_PIXEL_URL) + '" data-h-view="' + esc(h.id) + '" data-h-lazy="' + (!hasThumb ? esc(h.id) : '') + '" alt="" />' +
                '<div class="wx-hist-body">' +
                    '<div class="wx-hist-prompt" title="' + esc(h.prompt) + '">' + esc(h.prompt || h.modelName || '成图') + '</div>' +
                    '<div class="wx-actions">' +
                        '<div class="wx-act-btn is-primary" data-h-place="' + esc(h.id) + '" role="button">回贴</div>' +
                        '<div class="wx-act-btn" data-h-ref="' + esc(h.id) + '" role="button">参考</div>' +
                        '<div class="wx-act-btn" data-h-del="' + esc(h.id) + '" role="button">删</div>' +
                    '</div>' +
                '</div>' +
            '</div>';
        }).join('');

        host.innerHTML =
            '<div class="wx-card">' +
                '<div class="wx-card-head">' +
                    '<span class="wx-card-title">生成历史 (' + items.length + ')</span>' +
                    '<div class="wx-act-btn" id="btnClearHistory" role="button">清空历史</div>' +
                '</div>' +
                '<div class="wx-history-grid">' + grid + '</div>' +
            '</div>';

        // 按顺序逐张异步加载缩略图，并通过 gen 序号终止已过期的渲染循环，杜绝删除后并发读盘竞态
        var lazyImgs = qAll(host, '[data-h-lazy]');
        (async function loadNextLazy(idx) {
            if (gen !== _histRenderGen || idx >= lazyImgs.length || state.page !== 'history') return;
            var imgEl = lazyImgs[idx];
            var lid = imgEl ? imgEl.getAttribute('data-h-lazy') : '';
            if (lid) {
                var hObj = root.MalouStore.findHistory(lid);
                if (hObj) {
                    try {
                        var u = await root.MalouStore.readHistoryImage(hObj);
                        if (gen === _histRenderGen && u && imgEl && imgEl.parentNode) {
                            imgEl.src = u;
                            imgEl.classList.remove('is-loading');
                        }
                    } catch (ignore) {}
                }
            }
            if (gen === _histRenderGen) {
                setTimeout(function () { loadNextLazy(idx + 1); }, 30);
            }
        })(0);

        $('btnClearHistory').addEventListener('click', async function () {
            await root.MalouStore.clearHistory();
            renderHistoryPage();
            toast('已清空历史');
        });

        qAll(host, '[data-h-del]').forEach(function (el) {
            el.addEventListener('click', async function () {
                await root.MalouStore.removeHistory(el.getAttribute('data-h-del'));
                renderHistoryPage();
            });
        });

        async function loadHistDataUrl(id) {
            var item = root.MalouStore.findHistory(id);
            if (!item) return '';
            var dataUrl = await root.MalouStore.readHistoryImage(item);
            return dataUrl || item.thumb || '';
        }

        qAll(host, '[data-h-place]').forEach(function (el) {
            el.addEventListener('click', async function () {
                var hid = el.getAttribute('data-h-place');
                var hMeta = root.MalouStore.findHistory(hid) || {};
                var dataUrl = await loadHistDataUrl(hid);
                if (dataUrl) {
                    await placeItemToPs({
                        dataUrl: dataUrl,
                        modelName: hMeta.modelName || '历史回贴',
                        documentId: hMeta.documentId || null,
                        bounds: cloneBounds(hMeta.bounds)
                    }, el);
                }
            });
        });

        qAll(host, '[data-h-ref]').forEach(function (el) {
            el.addEventListener('click', async function () {
                var dataUrl = await loadHistDataUrl(el.getAttribute('data-h-ref'));
                if (dataUrl) { pushReferenceImage(dataUrl, '历史参考'); setPage('create'); }
            });
        });

        qAll(host, '[data-h-view]').forEach(function (el) {
            el.addEventListener('click', async function () {
                var hid = el.getAttribute('data-h-view');
                var hMeta = root.MalouStore.findHistory(hid) || {};
                var dataUrl = await loadHistDataUrl(hid);
                if (dataUrl) {
                    var dimObj = (root.HuanmengPS && typeof root.HuanmengPS.getImageSizeFromDataUrl === 'function')
                        ? root.HuanmengPS.getImageSizeFromDataUrl(dataUrl) : null;
                    openImageModal({
                        dataUrl: dataUrl,
                        prompt: hMeta.prompt || '',
                        dimText: dimObj ? (dimObj.width + '×' + dimObj.height) : '',
                        modelName: hMeta.modelName || '历史图片',
                        documentId: hMeta.documentId || null,
                        bounds: cloneBounds(hMeta.bounds)
                    });
                }
            });
        });
    }

    /* ---------------- 后台日志页 ---------------- */

    function updateLogErrBadge() {
        var badge = $('navLogErrBadge');
        if (!badge || !root.ZhuangLogger) return;
        var n = state.page === 'logs' ? 0 : root.ZhuangLogger.errorCount();
        badge.classList.toggle('hidden', n <= 0);
        if (n > 0) badge.textContent = n > 99 ? '99+' : String(n);
    }

    function formatLogLineHtml(e) {
        return '<div class="wx-log-line">' +
            '<span class="wx-log-time">' + esc(e.time) + '</span>' +
            '<span class="wx-log-lvl is-' + esc(e.level) + '">' + esc(e.level.toUpperCase()) + '</span>' +
            '<span class="wx-log-scope">[' + esc(e.scope) + ']</span>' +
            (e.taskTag ? '<span class="wx-log-tag">' + esc(e.taskTag) + '</span>' : '') +
            '<span class="wx-log-msg">' + esc(e.message) + (e.detail ? (' · ' + esc(e.detail)) : '') + '</span>' +
        '</div>';
    }

    function matchesLogFilter(e, filter) {
        if (!filter || filter === 'all') return true;
        if (filter === 'err') return e.level === 'err' || e.level === 'warn';
        if (filter === 'task') return e.scope === '任务' || e.scope === '中性灰' || !!e.taskTag;
        if (filter === 'bridge') return e.scope === '桥接' || e.scope === 'PS' || e.scope === '圆环';
        return true;
    }

    function openAuthorHomePage() {
        if (!HOME_PAGE_URL) {
            toast('主页链接还没配置', true);
            return;
        }
        try {
            if (root.ZhuangDesktop && typeof root.ZhuangDesktop.openExternal === 'function') {
                root.ZhuangDesktop.openExternal(HOME_PAGE_URL);
                return;
            }
        } catch (ignore) {}
        try { root.open(HOME_PAGE_URL, '_blank'); } catch (ignore) {}
    }

    function copyTextSafe(text) {
        if (root.ZhuangDesktop && typeof root.ZhuangDesktop.copyText === 'function') {
            root.ZhuangDesktop.copyText(text);
            return Promise.resolve(true);
        }
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
            return navigator.clipboard.writeText(text).then(function () { return true; }).catch(function () { return false; });
        }
        try {
            var ta = document.createElement('textarea');
            ta.value = text;
            ta.style.position = 'fixed';
            ta.style.opacity = '0';
            document.body.appendChild(ta);
            ta.select();
            document.execCommand('copy');
            document.body.removeChild(ta);
            return Promise.resolve(true);
        } catch (ignore) {
            return Promise.resolve(false);
        }
    }

    function renderLogsPage() {
        var host = $('page-logs');
        if (!host) return;
        var items = root.ZhuangLogger ? root.ZhuangLogger.list(state.logFilter) : [];
        var filters = [
            { id: 'all', label: '全部' },
            { id: 'task', label: '任务' },
            { id: 'bridge', label: 'PS / 桥接' },
            { id: 'err', label: '异常' }
        ];
        host.innerHTML =
            '<div class="wx-log-shell">' +
                '<div class="wx-log-toolbar">' +
                    '<div class="wx-log-filters">' +
                        filters.map(function (f) {
                            return '<div class="wx-log-filter' + (state.logFilter === f.id ? ' is-active' : '') + '" data-log-filter="' + f.id + '" role="button">' + f.label + '</div>';
                        }).join('') +
                    '</div>' +
                    '<div class="wx-log-actions">' +
                        '<div class="wx-set-btn" id="btnCopyLogs" role="button">复制</div>' +
                        '<div class="wx-set-btn" id="btnClearLogs" role="button">清空</div>' +
                    '</div>' +
                '</div>' +
                '<div class="wx-log-stream" id="logStreamBox">' +
                    (items.length
                        ? items.map(formatLogLineHtml).join('')
                        : '<div class="wx-log-empty">暂无后台日志，发起生图或连接 Photoshop 后将在此实时记录。</div>') +
                '</div>' +
            '</div>';

        var box = $('logStreamBox');
        if (box) box.scrollTop = box.scrollHeight;

        qAll(host, '[data-log-filter]').forEach(function (el) {
            el.addEventListener('click', function () {
                state.logFilter = el.getAttribute('data-log-filter') || 'all';
                renderLogsPage();
            });
        });
        var copyBtn = $('btnCopyLogs');
        if (copyBtn) {
            copyBtn.addEventListener('click', async function () {
                var txt = root.ZhuangLogger ? root.ZhuangLogger.exportText(state.logFilter) : '';
                if (!txt) { toast('当前没有可复制的日志'); return; }
                var ok = await copyTextSafe(txt);
                toast(ok ? '已复制全部日志到剪贴板' : '复制失败');
            });
        }
        var clearBtn = $('btnClearLogs');
        if (clearBtn) {
            clearBtn.addEventListener('click', function () {
                if (root.ZhuangLogger) root.ZhuangLogger.clear();
                renderLogsPage();
                toast('已清空后台日志');
            });
        }
    }

    function onLoggerUpdate(entry, type) {
        if (state.page === 'logs') {
            if (root.ZhuangLogger) root.ZhuangLogger.markErrorsRead();
            updateLogErrBadge();
            if (type === 'clear') {
                renderLogsPage();
                return;
            }
            if (entry && matchesLogFilter(entry, state.logFilter)) {
                var box = $('logStreamBox');
                if (box) {
                    var empty = box.querySelector('.wx-log-empty');
                    if (empty && empty.parentNode) empty.parentNode.removeChild(empty);
                    var wrap = document.createElement('div');
                    wrap.innerHTML = formatLogLineHtml(entry);
                    if (wrap.firstChild) box.appendChild(wrap.firstChild);
                    while (box.children.length > 500) box.removeChild(box.firstChild);
                    box.scrollTop = box.scrollHeight;
                }
            }
        } else {
            updateLogErrBadge();
        }
    }

    /* ---------------- 精简设置页（渠道标签卡 + 生图与协作 + 外观） ---------------- */

    function renderSettingsPage() {
        var host = $('page-settings');
        if (!host) return;
        loadStateSettings();
        var s = state.settings;
        var ui = state.ui;

        state.settingsTab = getActiveChannel();
        var tab = state.settingsTab;
        var googleReady = !!String(s.googleApiKey || '').trim();
        var vertexReady = !!String(s.vertexApiKey || '').trim();
        var grsReady = !!String(s.imgApiKey || s.chatApiKey || '').trim();
        var newApiReady = !!String(s.newApiKey || '').trim() && !!String(s.newApiUrl || '').trim();
        var momoReady = !!String(s.momoApiKey || '').trim() && !!String(s.momoApiUrl || '').trim();

        var deskRt = root.ZhuangDesktopRuntime || null;
        var flowRt = deskRt ? (deskRt.getFlowState() || {}) : null;
        var flowCfg = (flowRt && flowRt.config) || {};
        var ringRt = deskRt ? (deskRt.getRingStatus() || {}) : null;

        var channelPanelHtml = '';
        var flowClashManaged = false;
        if (tab === 'google-flow') {
            var pMode = flowCfg.proxyMode || 'system';
            flowClashManaged = !!(s.googleAutoClash !== false
                && root.ZhuangDesktop && root.ZhuangDesktop.platform === 'win32');
            channelPanelHtml =
                (deskRt ? (
                    '<div class="wx-row-between" style="padding-top:2px;margin-bottom:8px;">' +
                        '<div class="wx-row-info">' +
                            '<span class="wx-row-title">内置 Flow 侧展工作区</span>' +
                            '<span class="wx-row-sub">' + ((flowRt.embedded && flowRt.embedded.onProject) ? 'Flow 项目页已就绪（点击弹出即用）' : '点击右侧按钮即可侧向弹出 Google Flow') + '</span>' +
                        '</div>' +
                        '<div class="wx-set-btn" id="setToggleFlowDrawer" role="button">' + (flowRt.drawerOpen ? '收起面板' : '弹出 Flow') + '</div>' +
                    '</div>' +
                    googleClashRowHtml(s) +
                    googleClashNodeFieldHtml() +
                    '<div class="wx-field">' +
                        '<span class="wx-field-label">Flow 内置浏览器代理' + (flowClashManaged ? '（自动内置 Clash 接管中）' : '') + '</span>' +
                        '<div class="wx-seg-bar">' +
                            [{ id: 'system', name: '系统代理' }, { id: 'custom', name: '自定义代理' }, { id: 'direct', name: '直连' }].map(function (pm) {
                                return '<div class="wx-seg-btn' + (pMode === pm.id ? ' is-active' : '') + (flowClashManaged ? ' is-disabled' : '')
                                    + '" data-flow-proxy="' + pm.id + '" role="button"'
                                    + (flowClashManaged ? ' aria-disabled="true" style="opacity:.45;pointer-events:none;"' : '')
                                    + '>' + pm.name + '</div>';
                            }).join('') +
                        '</div>' +
                        '<div class="wx-set-hint" id="flowAutoClashHint">' + esc(flowAutoClashHintText()) + '</div>' +
                    '</div>' +
                    (pMode === 'custom' ? (
                        '<div class="wx-field">' +
                            '<span class="wx-field-label">自定义代理地址</span>' +
                            renderInputShell({ id: 'setFlowProxyUrl', value: flowCfg.proxyUrl || 'http://127.0.0.1:7890', placeholder: 'http://127.0.0.1:7890' }) +
                        '</div>'
                    ) : '')
                ) : '') +
                '<div class="wx-field">' +
                    '<span class="wx-field-label">Flow 本地桥接地址（免 Key）</span>' +
                    '<div class="wx-set-input-row">' +
                        renderInputShell({ id: 'setFlowUrl', value: s.googleFlowApiUrl || 'http://127.0.0.1:18765', placeholder: 'http://127.0.0.1:18765' }) +
                        '<div class="wx-set-btn" id="setTestFlow" role="button">测试</div>' +
                    '</div>' +
                    '<div class="wx-set-hint">' + (deskRt ? '桌面版已内置 Flow 协作服务，无需再单独打开外部 Flow 软件。' : '本地桌面端自动桥接，无需 API Key；支持自动识别传选区或连续续改。') + '</div>' +
                '</div>';
        } else if (tab === 'google') {
            channelPanelHtml =
                '<div class="wx-field">' +
                    '<span class="wx-field-label">Google AI Studio API Key</span>' +
                    renderInputShell({ id: 'setGoogleKey', type: 'password', value: s.googleApiKey || '', placeholder: 'AIza...', showEye: true }) +
                '</div>' +
                '<div class="wx-field">' +
                    '<span class="wx-field-label">接口地址（可填官方或反代域名）</span>' +
                    '<div class="wx-set-input-row">' +
                        renderInputShell({ id: 'setGoogleUrl', value: s.googleApiUrl || 'https://generativelanguage.googleapis.com', placeholder: 'https://generativelanguage.googleapis.com' }) +
                        '<div class="wx-set-btn" id="setTestGoogle" role="button">测试</div>' +
                    '</div>' +
                '</div>' +
                googleClashRowHtml(s) +
                googleClashNodeFieldHtml() +
                '<div class="wx-field">' +
                    '<span class="wx-field-label">自定义模型名（生图 / 对话通用，逗号分隔）</span>' +
                    renderInputShell({ id: 'setGoogleModels', value: s.googleCustomModels || '', placeholder: '如 gemini-nano-banana-3, gemini-4-hydrogen' }) +
                    '<div class="wx-set-hint">已内置 Nano Banana 3 / 2.1 / Pro / 2 Lite 生图模型与 Gemini 4 全系对话模型。</div>' +
                '</div>' +
                '<div class="wx-field">' +
                    '<span class="wx-field-label">润色模型（AI 润色提示词所用对话模型）</span>' +
                    '<select class="wx-set-select" id="setPolishModel">' + polishModelOptionsHtml(s, 'google') + '</select>' +
                    '<div class="wx-set-hint">留空则跟随「对话」页当前模型；只影响提示词润色，不影响生图模型。</div>' +
                '</div>' +
                renderGeminiGenParamsHtml(s, { channel: 'google', inPopover: false });
        } else if (tab === 'vertex-ai') {
            channelPanelHtml =
                '<div class="wx-field">' +
                    '<span class="wx-field-label">Vertex AI API Key / Access Token</span>' +
                    renderInputShell({ id: 'setVertexKey', type: 'password', value: s.vertexApiKey || '', placeholder: 'Express Key (AQ....) 或 ya29.... Token', showEye: true }) +
                '</div>' +
                '<div class="wx-field">' +
                    '<span class="wx-field-label">接口地址（默认官方 Vertex 节点）</span>' +
                    '<div class="wx-set-input-row">' +
                        renderInputShell({ id: 'setVertexUrl', value: s.vertexApiUrl || 'https://aiplatform.googleapis.com', placeholder: 'https://aiplatform.googleapis.com' }) +
                        '<div class="wx-set-btn" id="setTestVertex" role="button">测试</div>' +
                    '</div>' +
                '</div>' +
                '<div class="wx-set-two-col">' +
                    '<div class="wx-field">' +
                        '<span class="wx-field-label">Project ID（Express 留空）</span>' +
                        renderInputShell({ id: 'setVertexProject', value: s.vertexProjectId || '', placeholder: '留空 = Express 模式' }) +
                    '</div>' +
                    '<div class="wx-field">' +
                        '<span class="wx-field-label">区域 Location</span>' +
                        renderInputShell({ id: 'setVertexLocation', value: s.vertexLocation || 'global', placeholder: 'global / us-central1' }) +
                    '</div>' +
                '</div>' +
                '<div class="wx-field">' +
                    '<span class="wx-field-label">自定义模型名（生图 / 对话通用，逗号分隔）</span>' +
                    renderInputShell({ id: 'setVertexModels', value: s.vertexCustomModels || '', placeholder: '如 gemini-nano-banana-3, gemini-4-hydrogen' }) +
                    '<div class="wx-set-hint">仅填 Express API Key 即可免 Project 直连；填 Project ID + 区域后自动切换标准 GCP 节点。</div>' +
                '</div>' +
                renderGeminiGenParamsHtml(s, { channel: 'vertex-ai', inPopover: false });
        } else if (tab === 'grs') {
            var grsKeyDisplay = s.imgApiKey || s.chatApiKey || '';
            channelPanelHtml =
                '<div class="wx-field">' +
                    '<span class="wx-field-label">GRS API Key</span>' +
                    renderInputShell({ id: 'setGrsKey', type: 'password', value: grsKeyDisplay, placeholder: '填写 GRS API Key', showEye: true }) +
                '</div>' +
                '<div class="wx-field">' +
                    '<span class="wx-field-label">连接线路</span>' +
                    '<div class="wx-seg-bar">' +
                        '<div class="wx-seg-btn' + (s.grsRegion !== 'overseas' ? ' is-active' : '') + '" data-grs-region="domestic" role="button">国内直连</div>' +
                        '<div class="wx-seg-btn' + (s.grsRegion === 'overseas' ? ' is-active' : '') + '" data-grs-region="overseas" role="button">海外节点</div>' +
                    '</div>' +
                '</div>' +
                '<div class="wx-field">' +
                    '<span class="wx-field-label">自定义模型名（生图 / 对话通用，逗号分隔）</span>' +
                    renderInputShell({ id: 'setGrsModels', value: s.grsCustomModels || '', placeholder: '可选追加，已内置 22 生图 + 17 对话模型' }) +
                    '<div class="wx-set-hint">已对接 Grsai 新版统一接口（/v1/api/generate），正式支持 Nano Banana 3（1K/2K/4K、提示词支持透明底与图层拆分多图返回）及全比例画幅。</div>' +
                '</div>';
        } else if (tab === 'momo') {
            channelPanelHtml =
                '<div class="wx-field">' +
                    '<span class="wx-field-label">渠道显示名称（可自定义）</span>' +
                    renderInputShell({ id: 'setMomoLabel', value: s.momoLabel || '', placeholder: '默认显示「墨墨API」' }) +
                '</div>' +
                '<div class="wx-field">' +
                    '<span class="wx-field-label">墨墨API 中转地址</span>' +
                    '<div class="wx-set-input-row">' +
                        renderInputShell({ id: 'setMomoUrl', value: s.momoApiUrl || '', placeholder: 'https://api.momoapi.icu' }) +
                        '<div class="wx-set-btn" id="setMomoFetchModels" role="button">拉取模型</div>' +
                        '<div class="wx-set-btn" id="setMomoFillDefault" role="button">填入默认</div>' +
                    '</div>' +
                    '<div class="wx-set-hint">与 New API 完全独立的一套地址与密钥，互不影响。</div>' +
                '</div>' +
                '<div class="wx-field">' +
                    '<span class="wx-field-label">墨墨API Key</span>' +
                    renderInputShell({ id: 'setMomoKey', type: 'password', value: s.momoApiKey || '', placeholder: 'sk-...', showEye: true }) +
                '</div>' +
                '<div class="wx-field">' +
                    '<span class="wx-field-label">自定义模型名（逗号分隔，可选）</span>' +
                    renderInputShell({ id: 'setMomoModels', value: s.momoCustomModels || '', placeholder: '如 gemini-nano-banana-3, gpt-image-1' }) +
                '</div>' +
                '<div class="wx-field">' +
                    '<span class="wx-field-label">对话（文字）模型名（逗号分隔，可选）</span>' +
                    renderInputShell({ id: 'setMomoChatModels', value: s.momoChatCustomModels || '', placeholder: '如 gemini-2.5-pro, gpt-4o' }) +
                    '<div class="wx-set-hint">自动拉取到的模型只在本次运行内临时生效，不会写进这里；这里填的是你想长期保留的模型名。</div>' +
                '</div>';
        } else {
            channelPanelHtml =
                '<div class="wx-field">' +
                    '<span class="wx-field-label">渠道显示名称（可自定义）</span>' +
                    renderInputShell({ id: 'setNewApiLabel', value: s.newApiLabel || '', placeholder: '默认显示「New API」' }) +
                '</div>' +
                '<div class="wx-field">' +
                    '<span class="wx-field-label">中转地址（留空则默认墨墨API）</span>' +
                    '<div class="wx-set-input-row">' +
                        renderInputShell({ id: 'setNewApiUrl', value: s.newApiUrl || '', placeholder: 'https://api.momoapi.icu' }) +
                        '<div class="wx-set-btn" id="setNewApiFetchModels" role="button">拉取模型</div>' +
                        '<div class="wx-set-btn" id="setNewApiFillMomo" role="button">填入墨墨</div>' +
                    '</div>' +
                    '<div class="wx-set-hint">推荐墨墨API 中转（国内免 VPN 直连 · 支持 Nano Banana 3）：https://api.momoapi.icu</div>' +
                '</div>' +
                '<div class="wx-field">' +
                    '<span class="wx-field-label">API Key</span>' +
                    renderInputShell({ id: 'setNewApiKey', type: 'password', value: s.newApiKey || '', placeholder: 'sk-...', showEye: true }) +
                '</div>' +
                '<div class="wx-field">' +
                    '<span class="wx-field-label">自定义模型名（逗号分隔，可选）</span>' +
                    renderInputShell({ id: 'setNewApiModels', value: s.newApiCustomModels || '', placeholder: '如 gemini-nano-banana-3, gpt-image-1' }) +
                '</div>' +
                '<div class="wx-field">' +
                    '<span class="wx-field-label">对话（文字）模型名（逗号分隔，可选）</span>' +
                    renderInputShell({ id: 'setNewApiChatModels', value: s.newApiChatCustomModels || '', placeholder: '如 gemini-2.5-pro, gpt-4o' }) +
                '</div>';
        }

        host.innerHTML =
            '<div class="wx-card">' +
                '<div class="wx-card-head">' +
                    '<span class="wx-card-title">接口渠道配置</span>' +
                    '<span class="wx-ng-badge">当前生效：' + esc(channelLabel(tab)) + '</span>' +
                '</div>' +
                '<div class="wx-set-tabs is-multi">' +
                    '<div class="wx-set-tab' + (tab === 'google-flow' ? ' is-active' : '') + '" data-set-tab="google-flow" role="button">' +
                        '<span class="wx-dot ' + (state.flowOnline ? 'is-green' : '') + '"></span><span>Flow 本地</span>' +
                    '</div>' +
                    '<div class="wx-set-tab' + (tab === 'google' ? ' is-active' : '') + '" data-set-tab="google" role="button">' +
                        '<span class="wx-dot ' + (googleReady ? 'is-green' : '') + '"></span><span>AI Studio</span>' +
                    '</div>' +
                    '<div class="wx-set-tab' + (tab === 'vertex-ai' ? ' is-active' : '') + '" data-set-tab="vertex-ai" role="button">' +
                        '<span class="wx-dot ' + (vertexReady ? 'is-green' : '') + '"></span><span>Vertex AI</span>' +
                    '</div>' +
                    '<div class="wx-set-tab' + (tab === 'grs' ? ' is-active' : '') + '" data-set-tab="grs" role="button">' +
                        '<span class="wx-dot ' + (grsReady ? 'is-green' : '') + '"></span><span>GRS</span>' +
                    '</div>' +
                    '<div class="wx-set-tab' + (tab === 'newapi' ? ' is-active' : '') + '" data-set-tab="newapi" role="button">' +
                        '<span class="wx-dot ' + (newApiReady ? 'is-green' : '') + '"></span><span>' + esc(channelLabel('newapi')) + '</span>' +
                    '</div>' +
                    '<div class="wx-set-tab' + (tab === 'momo' ? ' is-active' : '') + '" data-set-tab="momo" role="button">' +
                        '<span class="wx-dot ' + (momoReady ? 'is-green' : '') + '"></span><span>' + esc(channelLabel('momo')) + '</span>' +
                    '</div>' +
                '</div>' +
                channelPanelHtml +
            '</div>' +

            '<div class="wx-card">' +
                '<div class="wx-card-head"><span class="wx-card-title">生图与协作</span></div>' +
                '<div class="wx-field">' +
                    '<span class="wx-field-label">分辨率档位（AI Studio / Vertex / GRS / New API / 墨墨API）</span>' +
                    '<div class="wx-seg-bar">' +
                        ((tab === 'google' || tab === 'vertex-ai' || tab === 'newapi' || tab === 'momo') ? ['auto', '512', '1K', '2K', '4K', '8K'] : ['auto', '1K', '2K', '4K']).map(function (r) {
                            var isDirectTab = (tab === 'google' || tab === 'vertex-ai');
                            var allow8K = isDirectTab || tab === 'newapi' || tab === 'momo';
                            var activeRes = s.imageResolution || 'auto';
                            if (!allow8K && activeRes === '8K') activeRes = '4K';
                            if (!isDirectTab && activeRes === '512') activeRes = '1K';
                            return '<div class="wx-seg-btn' + (activeRes === r ? ' is-active' : '') + '" data-res="' + r + '" role="button">' + (r === 'auto' ? '自动' : (r === '512' ? '512' : r)) + '</div>';
                        }).join('') +
                    '</div>' +
                '</div>' +
                ((tab !== 'google' && tab !== 'vertex-ai' && tab !== 'google-flow') ? (
                    '<div class="wx-field">' +
                        '<span class="wx-field-label">默认生成比例（GRS / New API）</span>' +
                        '<select class="wx-wf-select" id="setGlobalAspectRatio">' +
                            GEMINI_ASPECT_OPTIONS.map(function (ar) {
                                return '<option value="' + esc(ar.id) + '"' + ((s.imageAspectRatio || 'auto') === ar.id ? ' selected' : '') + '>' + esc(ar.name) + '</option>';
                            }).join('') +
                        '</select>' +
                    '</div>'
                ) : '') +
                '<div class="wx-row-between">' +
                    '<div class="wx-row-info"><span class="wx-row-title">生成后自动回贴到原选区</span></div>' +
                    '<div class="wx-switch' + (ui.autoPlace ? ' is-on' : '') + '" id="swAutoPlace" role="button"></div>' +
                '</div>' +
                '<div class="wx-row-between">' +
                    '<div class="wx-row-info">' +
                        '<span class="wx-row-title">回贴时自动打图层分组</span>' +
                        '<span class="wx-row-sub">同任务多张成图自动归入同一 PS 图层组，各带独立蒙版</span>' +
                    '</div>' +
                    '<div class="wx-switch' + (ui.autoGroup !== false ? ' is-on' : '') + '" id="swAutoGroup" role="button"></div>' +
                '</div>' +
                '<div class="wx-row-between">' +
                    '<div class="wx-row-info"><span class="wx-row-title">回贴时自动融合校色</span></div>' +
                    '<div class="wx-switch' + (ui.autoColorMatch ? ' is-on' : '') + '" id="swColorMatch" role="button"></div>' +
                '</div>' +
                '<div class="wx-row-between">' +
                    '<div class="wx-row-info"><span class="wx-row-title">生成完成后电脑通知提醒</span></div>' +
                    '<div class="wx-pm-toolbar-btns">' +
                        (deskRt ? '<div class="wx-set-btn" id="btnTestNotify" role="button" style="margin-right:8px;">测试</div>' : '') +
                        '<div class="wx-switch' + (ui.notifyOnComplete !== false ? ' is-on' : '') + '" id="swNotifyComplete" role="button"></div>' +
                    '</div>' +
                '</div>' +
                '<div class="wx-row-between">' +
                    '<div class="wx-row-info"><span class="wx-row-title">回车直接发送（Shift+Enter 换行）</span></div>' +
                    '<div class="wx-switch' + (ui.enterToSend ? ' is-on' : '') + '" id="swEnterSend" role="button"></div>' +
                '</div>' +
                (deskRt ? (
                    (function () {
                        var isMacDesk = !!(root.ZhuangDesktop && root.ZhuangDesktop.platform === 'darwin');
                        var mouseKeyLbl = isMacDesk ? '⌘ Command + 鼠标右键' : 'Alt + 鼠标右键';
                        var ringSubTxt = '已融合 · ' + (isMacDesk ? '⌘+右键 / ' : 'Alt+右键 / ') + ((ringRt && ringRt.hotkey) || (isMacDesk ? 'Cmd+Alt+R' : 'Ctrl+Alt+R'));
                        var needPerm = isMacDesk && ringRt && ringRt.needsMacPermission && ringRt.altRightScope !== 'off';
                        return '<div class="wx-row-between">' +
                            '<div class="wx-row-info">' +
                                '<span class="wx-row-title">内置快捷圆环</span>' +
                                '<span class="wx-row-sub wx-row-status"><span class="wx-dot ' + (needPerm ? 'is-warn' : 'is-green') + '"></span>' + esc(needPerm ? '⌘+右键 需授予 macOS 辅助功能权限' : ringSubTxt) + '</span>' +
                            '</div>' +
                            '<div class="wx-pm-toolbar-btns">' +
                                (needPerm ? '<div class="wx-set-btn is-primary" id="btnGrantMacRingPerm" role="button" style="margin-right:6px;">开启权限</div>' : '') +
                                '<div class="wx-set-btn" id="btnShowBuiltinRing" role="button">唤出圆环</div>' +
                            '</div>' +
                        '</div>' +
                        '<div class="wx-field" style="margin-top:8px;">' +
                            '<span class="wx-field-label">' + (isMacDesk ? (mouseKeyLbl + ' 轻点唤出圆环') : (mouseKeyLbl + '轻点唤出（拖拽放行 PS 调笔刷）')) + '</span>' +
                            '<div class="wx-seg-bar">' +
                                [{ id: 'global', name: '全局可用' }, { id: 'photoshop', name: '仅 PS 内' }, { id: 'off', name: '关闭' }].map(function (sc) {
                                    var curScope = (ringRt && ringRt.altRightScope) || 'global';
                                    return '<div class="wx-seg-btn' + (curScope === sc.id ? ' is-active' : '') + '" data-ring-scope="' + sc.id + '" role="button">' + sc.name + '</div>';
                                }).join('') +
                            '</div>' +
                        '</div>';
                    })()
                ) : (
                    '<div class="wx-row-between">' +
                        '<div class="wx-row-info">' +
                            '<span class="wx-row-title">外置圆环联动</span>' +
                            '<span class="wx-row-sub wx-row-status"><span class="wx-dot ' + (state.ringConnected ? 'is-green' : '') + '"></span>' + (state.ringConnected ? '已连接 (127.0.0.1:8799)' : '未连接') + '</span>' +
                        '</div>' +
                        '<div class="wx-set-btn" id="btnReconnectRing" role="button">重连</div>' +
                    '</div>'
                )) +
                '<div class="wx-row-between">' +
                    '<div class="wx-row-info">' +
                        '<span class="wx-row-title">图片保存目录</span>' +
                        '<span class="wx-row-sub" title="' + esc(ui.storagePath || '未设置') + '">' + esc(ui.storagePath || '未设置，点击右侧选择文件夹') + '</span>' +
                    '</div>' +
                    '<div class="wx-set-btn" id="btnPickFolder" role="button">选择</div>' +
                '</div>' +
            '</div>' +

            (root.AuroraWorkflowPages && typeof root.AuroraWorkflowPages.renderWorkflowSettingsHtml === 'function'
                ? root.AuroraWorkflowPages.renderWorkflowSettingsHtml()
                : '') +

            '<div class="wx-card">' +
                '<div class="wx-card-head"><span class="wx-card-title">生成与上传</span></div>' +
                '<div class="wx-field">' +
                    '<span class="wx-field-label">上传画布质量</span>' +
                    '<div class="wx-seg-bar">' +
                        [{ id: 0, name: '原图无压缩' }, { id: 4096, name: '4K 上限' }, { id: 2048, name: '2K 均衡' }, { id: 1600, name: '1600px 省流' }].map(function (q) {
                            var active = (Number(s.captureMaxDim) || 0) === q.id;
                            return '<div class="wx-seg-btn' + (active ? ' is-active' : '') + '" data-capture-dim="' + q.id + '" role="button">' + q.name + '</div>';
                        }).join('') +
                    '</div>' +
                    '<div class="wx-set-hint">原图直传画质最好、代价是更耗时更耗流量；选 4K / 2K 会把上传长边压到该上限，超大图建议 2K。</div>' +
                '</div>' +
                '<div class="wx-row-between">' +
                    '<div class="wx-row-info">' +
                        '<span class="wx-row-title">上传提示词到服务器汇总</span>' +
                        '<span class="wx-row-sub">生成时自动把提示词（含模型 / 渠道 / 来源）上报到 zero-ai.cloud，用于中控台「提示词汇总」整理</span>' +
                    '</div>' +
                    '<div class="wx-switch' + (ui.promptSync !== false ? ' is-on' : '') + '" id="swPromptSync" role="button"></div>' +
                '</div>' +
            '</div>' +
            '<div class="wx-card">' +
                '<div class="wx-card-head"><span class="wx-card-title">界面外观</span></div>' +
                '<div class="wx-field">' +
                    '<span class="wx-field-label">配色方案</span>' +
                    '<div class="wx-seg-bar">' +
                        [{ id: 'gray', name: '纯灰' }, { id: 'white', name: '纯白' }, { id: 'dark', name: '暗黑' }].map(function (t) {
                            return '<div class="wx-seg-btn' + (ui.theme === t.id ? ' is-active' : '') + '" data-theme="' + t.id + '" role="button">' + t.name + '</div>';
                        }).join('') +
                    '</div>' +
                '</div>' +
                '<div class="wx-field">' +
                    '<span class="wx-field-label">字号缩放</span>' +
                    '<div class="wx-seg-bar">' +
                        [0.95, 1, 1.1, 1.2, 1.3].map(function (sc) {
                            var active = Math.abs((ui.fontScale || 1) - sc) < 0.03;
                            return '<div class="wx-seg-btn' + (active ? ' is-active' : '') + '" data-scale="' + sc + '" role="button">' + Math.round(sc * 100) + '%</div>';
                        }).join('') +
                    '</div>' +
                '</div>' +
                (root.AURORA_TUTORIAL ? (
                    '<div class="wx-row-between">' +
                        '<div class="wx-row-info">' +
                            '<span class="wx-row-title">新手引导</span>' +
                            '<span class="wx-row-sub">重新播放新手引导（首次安装打开会自动播放一次）</span>' +
                        '</div>' +
                        '<div class="wx-set-btn" id="btnReplayTour" role="button">重新播放</div>' +
                    '</div>'
                ) : '') +
            '</div>' +
            '<div class="wx-card" id="cardAppUpdate">' +
                '<div class="wx-card-head"><span class="wx-card-title">公告与版本更新</span></div>' +
                '<div id="appUpdateCardInner"></div>' +
            '</div>' +
            '<div class="wx-card">' +
                '<div class="wx-card-head"><span class="wx-card-title">重置与清理</span></div>' +
                '<div class="wx-row-between">' +
                    '<div class="wx-row-info">' +
                        '<span class="wx-row-title">清除本机保存的 API Key</span>' +
                        '<span class="wx-row-sub">清空 5 个渠道的 Key 与 RunningHub 国内/国际区 Key；卸载软件不会删除这些本地记录，换机器或转手前请先点这里清一次</span>' +
                    '</div>' +
                    '<div class="wx-set-btn is-danger" id="btnResetAllKeys" role="button">重置</div>' +
                '</div>' +
            '</div>' +
            '<div class="wx-set-version">Aurora Studio v' + esc((state.appInfo && state.appInfo.version) || '6.1.4') + ' · 五渠道 + RunningHub + ComfyUI · Flow 侧展</div>';

        bindInputShells(host);
        paintAppUpdateCard();
        var swPromptSync = $('swPromptSync');
        if (swPromptSync) {
            swPromptSync.addEventListener('click', function () {
                var nextOn = !(state.ui && state.ui.promptSync !== false);
                saveUi({ promptSync: nextOn });
                renderSettingsPage();
                toast(nextOn ? '已开启提示词自动上报（中控台「提示词汇总」可见）' : '已关闭提示词自动上报');
            });
        }
        var btnResetAllKeys = $('btnResetAllKeys');
        if (btnResetAllKeys) {
            btnResetAllKeys.addEventListener('click', function () {
                var ok = root.confirm('确定清除本机保存的所有 API Key？\n（5 个渠道的 Key + RunningHub 国内/国际区 Key；提示词、预设、历史图不受影响）');
                if (!ok) return;
                saveSettings({
                    googleApiKey: '',
                    vertexApiKey: '',
                    imgApiKey: '',
                    chatApiKey: '',
                    newApiKey: '',
                    momoApiKey: ''
                });
                try {
                    if (root.MalouStore && typeof root.MalouStore.saveRhConfig === 'function') {
                        root.MalouStore.saveRhConfig({ cnApiKey: '', intlApiKey: '' });
                    }
                } catch (ignore) {}
                try {
                    if (root.AuroraWorkflowPages && typeof root.AuroraWorkflowPages.renderRunningHubPage === 'function') {
                        root.AuroraWorkflowPages.renderRunningHubPage();
                    }
                } catch (ignore) {}
                renderSettingsPage();
                toast('已清除本机保存的 API Key');
            });
        }
        var swGoogleAutoClash = $('swGoogleAutoClash');
        if (swGoogleAutoClash) {
            swGoogleAutoClash.addEventListener('click', function () {
                var nextOn = state.settings.googleAutoClash === false;
                saveSettings({ googleAutoClash: nextOn });
                renderSettingsPage();
                toast(nextOn ? '已开启 AI Studio / Flow 自动内置 Clash' : '已关闭 AI Studio / Flow 自动内置 Clash');
            });
        }
        var googleClashRetry = $('googleClashRetry');
        if (googleClashRetry) {
            googleClashRetry.addEventListener('click', function () {
                _lastClashSyncSignature = '';
                googleClashRetry.style.display = 'none';
                state.clash = Object.assign({}, state.clash || {}, { phase: 'starting', error: '' });
                updateGoogleClashStatusUi(state.clash);
                syncAutoClash(true).then(function (st) {
                    toast(st && st.enabled && st.coreRunning ? '内置 Clash 已就绪' : '内置 Clash 未就绪');
                });
            });
        }
        var clashNodeSelect = $('setGoogleClashNode');
        if (clashNodeSelect) {
            clashNodeSelect.addEventListener('change', function () {
                selectClashNode(clashNodeSelect.value);
            });
        }
        var clashNodeRefresh = $('setGoogleClashNodeRefresh');
        if (clashNodeRefresh) {
            clashNodeRefresh.addEventListener('click', function () {
                if (state.clashNodesLoading) return;
                loadClashNodes({ ensure: true });
            });
        }
        if (isAutoClashChannel(tab)) maybeAutoLoadClashNodes();
        if (tab === 'google' || tab === 'vertex-ai') {
            var aiBox = host.querySelector('[data-ai-params-box]');
            if (aiBox) bindGeminiGenParamsEvents(aiBox, { rerender: renderSettingsPage });
        }
        var globalRatioSel = $('setGlobalAspectRatio');
        if (globalRatioSel) {
            globalRatioSel.addEventListener('change', function () {
                saveSettings({ imageAspectRatio: globalRatioSel.value || 'auto' });
                toast('默认生成比例已更新');
            });
        }
        if (root.AuroraWorkflowPages && typeof root.AuroraWorkflowPages.bindWorkflowSettingsEvents === 'function') {
            root.AuroraWorkflowPages.bindWorkflowSettingsEvents(host);
        }

        qAll(host, '[data-set-tab]').forEach(function (el) {
            el.addEventListener('click', function () {
                var nextTab = el.getAttribute('data-set-tab');
                if (nextTab && nextTab !== state.settingsTab) {
                    state.settingsTab = nextTab;
                    var patch = { activeChannel: nextTab };
                    if (root.MalouData.parseProvider(state.settings.imgModel) !== nextTab) {
                        patch.imgModel = defaultImgModelForChannel(nextTab, state.settings);
                    }
                    if (SUPPORTED_CHAT_PROVIDERS.indexOf(nextTab) >= 0
                        && root.MalouData.parseProvider(state.chatModel) !== nextTab) {
                        patch.chatModel = defaultChatModelForChannel(nextTab, state.settings);
                    }
                    saveSettings(patch);
                    renderSettingsPage();
                    pingFlowBridge(false);
                    toast('已切换当前渠道：' + channelLabel(nextTab));
                }
            });
        });

        // 实时失焦自动保存
        function bindInputSave(id, key) {
            var el = $(id);
            if (!el) return;
            el.addEventListener('change', function () {
                var patch = {};
                patch[key] = el.value.trim();
                saveSettings(patch);
                toast('已保存');
            });
        }
        bindInputSave('setFlowUrl', 'googleFlowApiUrl');
        bindInputSave('setGoogleKey', 'googleApiKey');
        bindInputSave('setGoogleUrl', 'googleApiUrl');
        bindInputSave('setGoogleModels', 'googleCustomModels');
        bindInputSave('setVertexKey', 'vertexApiKey');
        bindInputSave('setVertexUrl', 'vertexApiUrl');
        bindInputSave('setVertexProject', 'vertexProjectId');
        bindInputSave('setVertexLocation', 'vertexLocation');
        bindInputSave('setVertexModels', 'vertexCustomModels');
        var grsKeyEl = $('setGrsKey');
        if (grsKeyEl) {
            grsKeyEl.addEventListener('change', function () {
                var val = grsKeyEl.value.trim();
                // 同步清理旧版 chatApiKey，避免清空输入框后绿点仍因旧 key 常亮
                saveSettings({ imgApiKey: val, chatApiKey: '' });
                toast('已保存');
            });
        }
        bindInputSave('setGrsModels', 'grsCustomModels');
        bindInputSave('setNewApiUrl', 'newApiUrl');
        bindInputSave('setNewApiKey', 'newApiKey');
        bindInputSave('setNewApiModels', 'newApiCustomModels');
        bindInputSave('setNewApiChatModels', 'newApiChatCustomModels');
        bindInputSave('setNewApiLabel', 'newApiLabel');
        bindInputSave('setMomoUrl', 'momoApiUrl');
        bindInputSave('setMomoKey', 'momoApiKey');
        bindInputSave('setMomoModels', 'momoCustomModels');
        bindInputSave('setMomoChatModels', 'momoChatCustomModels');
        bindInputSave('setMomoLabel', 'momoLabel');

        var fillMomoDefaultBtn = $('setMomoFillDefault');
        if (fillMomoDefaultBtn) {
            fillMomoDefaultBtn.addEventListener('click', function () {
                var urlEl = $('setMomoUrl');
                if (urlEl) urlEl.value = 'https://api.momoapi.icu';
                saveSettings({ momoApiUrl: 'https://api.momoapi.icu' });
                toast('已填入墨墨API 默认地址');
            });
        }
        var momoFetchBtn = $('setMomoFetchModels');
        if (momoFetchBtn) {
            momoFetchBtn.addEventListener('click', async function () {
                momoFetchBtn.textContent = '拉取中…';
                var res = await refreshChannelModels('momo', false);
                momoFetchBtn.textContent = '拉取模型';
                if (res && res.success) renderSettingsPage();
            });
        }
        var newApiFetchBtn = $('setNewApiFetchModels');
        if (newApiFetchBtn) {
            newApiFetchBtn.addEventListener('click', async function () {
                newApiFetchBtn.textContent = '拉取中…';
                var res = await refreshChannelModels('newapi', false);
                newApiFetchBtn.textContent = '拉取模型';
                if (res && res.success) renderSettingsPage();
            });
        }

        var polishModelSel = $('setPolishModel');
        if (polishModelSel) {
            polishModelSel.addEventListener('change', function () {
                var val = polishModelSel.value;
                saveSettings({ polishModel: val });
                toast(val ? '润色模型已更新' : '润色模型已改为跟随对话页');
            });
        }
        var fillMomoBtn = $('setNewApiFillMomo');
        if (fillMomoBtn) {
            fillMomoBtn.addEventListener('click', function () {
                var urlEl = $('setNewApiUrl');
                if (urlEl) urlEl.value = 'https://api.momoapi.icu';
                saveSettings({ newApiUrl: 'https://api.momoapi.icu' });
                toast('已填入墨墨API 地址');
            });
        }
        qAll(host, '[data-capture-dim]').forEach(function (el) {
            el.addEventListener('click', function () {
                saveSettings({ captureMaxDim: Number(el.getAttribute('data-capture-dim')) || 0 });
                renderSettingsPage();
                toast('上传画布质量已更新');
            });
        });

        var testGoogleBtn = $('setTestGoogle');
        if (testGoogleBtn) {
            testGoogleBtn.addEventListener('click', async function () {
                var keyVal = String(($('setGoogleKey') || {}).value || state.settings.googleApiKey || '').trim();
                var urlVal = String(($('setGoogleUrl') || {}).value || state.settings.googleApiUrl || 'https://generativelanguage.googleapis.com').trim();
                saveSettings({ googleApiKey: keyVal, googleApiUrl: urlVal });
                if (!keyVal) { toast('请先填写 Google AI Studio API Key'); return; }
                testGoogleBtn.textContent = '测试中…';
                try {
                    var base = urlVal.replace(/\/+$/, '').replace(/\/v1(beta1?)?$/i, '');
                    var res = await root.HuanmengCore.requestJson(base + '/v1beta/models?pageSize=1', {
                        method: 'GET',
                        headers: root.HuanmengProviderApi.buildGeminiAuthHeaders(keyVal, false),
                        timeout: 12000
                    });
                    if (res.ok) toast('Google AI Studio 连接成功');
                    else toast('连接失败：' + (res.error || ('HTTP ' + res.status)));
                } finally {
                    testGoogleBtn.textContent = '测试';
                }
            });
        }

        var testVertexBtn = $('setTestVertex');
        if (testVertexBtn) {
            testVertexBtn.addEventListener('click', async function () {
                var keyVal = String(($('setVertexKey') || {}).value || state.settings.vertexApiKey || '').trim();
                var urlVal = String(($('setVertexUrl') || {}).value || state.settings.vertexApiUrl || 'https://aiplatform.googleapis.com').trim();
                var projVal = String(($('setVertexProject') || {}).value || state.settings.vertexProjectId || '').trim();
                var locVal = String(($('setVertexLocation') || {}).value || state.settings.vertexLocation || 'global').trim() || 'global';
                saveSettings({ vertexApiKey: keyVal, vertexApiUrl: urlVal, vertexProjectId: projVal, vertexLocation: locVal });
                if (!keyVal) { toast('请先填写 Vertex AI API Key / Access Token'); return; }
                testVertexBtn.textContent = '测试中…';
                try {
                    var res = await root.HuanmengProviderApi.chat({
                        provider: 'vertex-ai',
                        model: 'vertex-ai/gemini-3.5-flash-lite',
                        apiKey: keyVal,
                        baseUrl: urlVal,
                        projectId: projVal,
                        location: locVal,
                        messages: [{ role: 'user', content: 'ping' }]
                    });
                    if (res && res.success) toast('Vertex AI 连接成功');
                    else toast('连接失败：' + ((res && res.error) || '请检查 Key、区域或网络'));
                } finally {
                    testVertexBtn.textContent = '测试';
                }
            });
        }

        var testFlowBtn = $('setTestFlow');
        if (testFlowBtn) {
            testFlowBtn.addEventListener('click', async function () {
                var urlEl = $('setFlowUrl');
                var rawUrl = urlEl ? urlEl.value.trim() : (s.googleFlowApiUrl || 'http://127.0.0.1:18765');
                saveSettings({ googleFlowApiUrl: rawUrl });
                var base = String(rawUrl || 'http://127.0.0.1:18765').replace(/\/+$/, '');
                var res = await root.HuanmengCore.requestJson(base + '/health', { method: 'GET', timeout: 3000 });
                if (res.ok && res.data && res.data.ok) {
                    state.flowOnline = true;
                    state.flowOnProject = !!(res.data.embedded && res.data.embedded.onProject);
                    renderSettingsPage();
                    toast('连接成功 · Flow 服务就绪');
                } else {
                    state.flowOnline = false;
                    renderSettingsPage();
                    toast('连接失败，请检查 Flow 本地桥接地址');
                }
            });
        }
        var toggleFlowBtn = $('setToggleFlowDrawer');
        if (toggleFlowBtn && deskRt) {
            toggleFlowBtn.addEventListener('click', function () {
                deskRt.toggleFlow();
            });
        }
        qAll(host, '[data-flow-proxy]').forEach(function (el) {
            el.addEventListener('click', async function () {
                if (!deskRt) return;
                if (flowClashManaged) {
                    toast('内置 Clash 正在接管 Flow 代理，请先关闭上方自动开关再修改代理模式');
                    return;
                }
                await deskRt.saveFlowConfig({ proxyMode: el.getAttribute('data-flow-proxy') });
                renderSettingsPage();
                toast('Flow 代理已切换');
            });
        });
        var flowProxyUrlEl = $('setFlowProxyUrl');
        if (flowProxyUrlEl && flowClashManaged) {
            flowProxyUrlEl.disabled = true;
            flowProxyUrlEl.style.opacity = '0.55';
        } else if (flowProxyUrlEl && deskRt) {
            flowProxyUrlEl.addEventListener('change', async function () {
                await deskRt.saveFlowConfig({ proxyUrl: flowProxyUrlEl.value.trim() });
                toast('已保存代理地址');
            });
        }
        var grantMacPermBtn = $('btnGrantMacRingPerm');
        if (grantMacPermBtn && deskRt && typeof deskRt.requestMacRingPermission === 'function') {
            grantMacPermBtn.addEventListener('click', async function () {
                await deskRt.requestMacRingPermission();
                toast('请在系统设置 → 辅助功能中勾选 Aurora Studio');
            });
        }
        var showRingBtn = $('btnShowBuiltinRing');
        if (showRingBtn && deskRt) {
            showRingBtn.addEventListener('click', function () {
                deskRt.syncRingPresets();
                deskRt.showRing();
            });
        }
        qAll(host, '[data-ring-scope]').forEach(function (el) {
            el.addEventListener('click', async function () {
                if (!deskRt) return;
                await deskRt.setRingAltRightScope(el.getAttribute('data-ring-scope'));
                renderSettingsPage();
                var keyLbl = (root.ZhuangDesktop && root.ZhuangDesktop.platform === 'darwin') ? '⌘+右键' : 'Alt+右键';
                toast(keyLbl + ' 唤出范围已更新');
            });
        });

        qAll(host, '[data-grs-region]').forEach(function (el) {
            el.addEventListener('click', function () {
                saveSettings({ grsRegion: el.getAttribute('data-grs-region') });
                renderSettingsPage();
            });
        });
        qAll(host, '[data-res]').forEach(function (el) {
            el.addEventListener('click', function () {
                saveSettings({ imageResolution: el.getAttribute('data-res') });
                renderSettingsPage();
            });
        });
        $('swAutoPlace').addEventListener('click', function () { saveUi({ autoPlace: !state.ui.autoPlace }); renderSettingsPage(); });
        $('swAutoGroup').addEventListener('click', function () {
            var nextGrp = state.ui.autoGroup === false;
            saveUi({ autoGroup: nextGrp });
            renderSettingsPage();
            toast(nextGrp ? '已开启回贴自动图层分组' : '已关闭回贴图层分组');
        });
        $('swColorMatch').addEventListener('click', function () { saveUi({ autoColorMatch: !state.ui.autoColorMatch }); renderSettingsPage(); });
        $('swNotifyComplete').addEventListener('click', function () {
            var next = state.ui.notifyOnComplete === false;
            saveUi({ notifyOnComplete: next });
            renderSettingsPage();
            toast(next ? '已开启生成完成电脑通知' : '已关闭生成完成电脑通知');
        });
        var testNotifyBtn = $('btnTestNotify');
        if (testNotifyBtn) {
            testNotifyBtn.addEventListener('click', async function () {
                var r = await sendDesktopNotify('Aurora Studio · 通知测试', '生图或中性灰完成后，这里会自动弹出桌面提醒。', true);
                toast(r && r.ok ? '已发送系统通知提醒' : '当前系统未启用桌面通知');
            });
        }
        $('swEnterSend').addEventListener('click', function () { saveUi({ enterToSend: !state.ui.enterToSend }); renderSettingsPage(); });
        var btnRing = $('btnReconnectRing');
        if (btnRing) {
            btnRing.addEventListener('click', function () {
                if (root.MalouRingBridge) {
                    root.MalouRingBridge.reconnect();
                    toast('正在连接外置圆环…');
                }
            });
        }
        $('btnPickFolder').addEventListener('click', async function () {
            try { await root.MalouStore.chooseStorageFolder(); renderSettingsPage(); toast('目录已更新'); } catch (ignore) {}
        });
        qAll(host, '[data-theme]').forEach(function (el) {
            el.addEventListener('click', function () { saveUi({ theme: el.getAttribute('data-theme') }); renderSettingsPage(); });
        });
        qAll(host, '[data-scale]').forEach(function (el) {
            el.addEventListener('click', function () { saveUi({ fontScale: Number(el.getAttribute('data-scale')) || 1 }); renderSettingsPage(); });
        });
        var btnReplayTour = $('btnReplayTour');
        if (btnReplayTour) {
            btnReplayTour.addEventListener('click', function () {
                if (root.AuroraTour && typeof root.AuroraTour.start === 'function') root.AuroraTour.start();
                else toast('当前版本未启用新手引导');
            });
        }
    }

    /* ---------------- 初始化绑定 ---------------- */

    function bindEvents() {
        qAll(document, '[data-page]').forEach(function (el) {
            el.addEventListener('click', function () { setPage(el.getAttribute('data-page')); });
        });

        $('modelTrigger').addEventListener('click', function (e) { e.stopPropagation(); openModelPopover(); });
        $('btnPreset').addEventListener('click', function (e) { e.stopPropagation(); openPresetPopover(); });
        $('btnCount').addEventListener('click', function (e) { e.stopPropagation(); openCountPopover(); });
        var quickResBtn = $('btnQuickRes');
        if (quickResBtn) {
            quickResBtn.addEventListener('click', function (e) { e.stopPropagation(); openResPopover(); });
        }
        var quickAiOptsBtn = $('btnQuickAiOpts');
        if (quickAiOptsBtn) {
            quickAiOptsBtn.addEventListener('click', function (e) { e.stopPropagation(); openAiOptsPopover(); });
        }
        var quickCmBtn = $('btnQuickColorMatch');
        if (quickCmBtn) {
            quickCmBtn.addEventListener('click', function () {
                var next = !(state.ui && state.ui.autoColorMatch);
                saveUi({ autoColorMatch: next });
                toast(next ? '已开启回贴自动校色' : '已关闭回贴校色');
            });
        }
        $('btnRefFile').addEventListener('click', pickReferenceFile);
        $('btnRefSelection').addEventListener('click', captureReferenceFromPs);
        $('docRefreshBtn').addEventListener('click', function () { refreshPsContext(false).then(function () { toast('已刷新选区'); }); });
        var tasksPill = $('runningTasksPill');
        if (tasksPill) {
            tasksPill.addEventListener('click', function () {
                setPage('create');
                scrollToBottom('createScroll');
            });
        }
        if ($('flowHealthBadge')) $('flowHealthBadge').addEventListener('click', function () {
            if (root.ZhuangDesktopRuntime && typeof root.ZhuangDesktopRuntime.toggleFlow === 'function') {
                root.ZhuangDesktopRuntime.toggleFlow();
                return;
            }
            pingFlowBridge(true);
        });
        $('gotoSettingsBtn').addEventListener('click', function () {
            state.settingsTab = currentProviderId();
            setPage('settings');
        });
        var chatGotoSet = $('chatGotoSettingsBtn');
        if (chatGotoSet) {
            chatGotoSet.addEventListener('click', function () {
                var cur = currentProviderId();
                state.settingsTab = SUPPORTED_CHAT_PROVIDERS.indexOf(cur) >= 0 ? cur : 'google';
                setPage('settings');
            });
        }

        // Flow 智能判断模式一键切换（自动 / 强制传选区 / 强制续改）
        if ($('flowModeChip')) $('flowModeChip').addEventListener('click', function () {
            var order = ['auto', 'image-edit', 'text-continue'];
            var cur = (state.ui && state.ui.flowMode) || 'auto';
            var next = order[(order.indexOf(cur) + 1) % order.length];
            saveUi({ flowMode: next });
            toast(next === 'auto' ? 'Flow：自动判断传选区/续改' : (next === 'image-edit' ? 'Flow：强制传选区图' : 'Flow：强制纯文字续改'));
        });

        var polishBtn = $('btnPolishPrompt');
        if (polishBtn) {
            polishBtn.addEventListener('click', runPromptPolish);
        }
        var undoPolishBtn = $('btnUndoPolish');
        if (undoPolishBtn) {
            undoPolishBtn.addEventListener('click', undoPromptPolish);
        }
        $('btnClearCreate').addEventListener('click', function () {
            // 保留正在运行中的任务进度气泡（防止销毁「停止」按钮），仅清空已完成气泡与缓存结果
            var runningEls = [];
            state.activeTasks.forEach(function (t) {
                if (t && t.progress && t.progress.el) runningEls.push(t.progress.el);
            });
            seedCreateWelcome();
            var host = $('createMessages');
            if (host && runningEls.length) {
                runningEls.forEach(function (el) { host.appendChild(el); });
            }
            state.results = {};
            state.lastFlow = null;
            state.referenceImages = [];
            renderRefStrip();
            renderFlowModeChip();
            toast(runningEls.length ? '已清空已完成记录（保留进行中任务）' : '已清空生图记录、参考图与续改上下文');
        });

        var quickThemeBtn = $('btnQuickTheme');
        if (quickThemeBtn) {
            quickThemeBtn.addEventListener('click', function () {
                var order = ['gray', 'white', 'dark'];
                var cur = (state.ui && state.ui.theme) || 'gray';
                var next = order[(order.indexOf(cur) + 1) % order.length];
                saveUi({ theme: next });
                if (state.page === 'settings') renderSettingsPage();
                toast(next === 'white' ? '已切换：纯白配色' : (next === 'dark' ? '已切换：暗黑配色' : '已切换：纯灰配色'));
            });
        }

        $('runBtn').addEventListener('click', runCreate);
        $('promptInput').addEventListener('keydown', function (e) {
            var enterMode = !!(state.ui && state.ui.enterToSend);
            if (enterMode && e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
                e.preventDefault();
                runCreate();
                return;
            }
            if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); runCreate(); }
        });
        $('promptInput').addEventListener('input', function () { saveDraftDebounced($('promptInput').value); });
        var createWrap = $('createInputWrap');
        if (createWrap) {
            createWrap.addEventListener('click', function (e) {
                var ta = $('promptInput');
                if (ta && e.target !== ta) { try { ta.focus(); } catch (ignore) {} }
            });
        }
        $('promptInput').addEventListener('focus', function () {
            var card = $('createComposerCard');
            if (card) card.classList.add('is-focused');
        });
        $('promptInput').addEventListener('blur', function () {
            var card = $('createComposerCard');
            if (card) card.classList.remove('is-focused');
        });

        $('chatVisionToggle').addEventListener('click', function () {
            state.chatVision = !state.chatVision;
            $('chatVisionToggle').classList.toggle('is-on', state.chatVision);
        });
        $('btnClearChat').addEventListener('click', function () {
            if (state.chatSession) state.chatSession.clear();
            seedChatWelcome();
            toast('已清空对话');
        });
        $('chatSendBtn').addEventListener('click', runChat);
        $('chatInput').addEventListener('keydown', function (e) {
            var enterMode = !!(state.ui && state.ui.enterToSend);
            if (enterMode && e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
                e.preventDefault();
                runChat();
                return;
            }
            if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); runChat(); }
        });
        var chatWrap = $('chatInputWrap');
        if (chatWrap) {
            chatWrap.addEventListener('click', function (e) {
                var ta = $('chatInput');
                if (ta && e.target !== ta) { try { ta.focus(); } catch (ignore) {} }
            });
        }
        $('chatInput').addEventListener('focus', function () {
            var card = $('chatComposerCard');
            if (card) card.classList.add('is-focused');
        });
        $('chatInput').addEventListener('blur', function () {
            var card = $('chatComposerCard');
            if (card) card.classList.remove('is-focused');
        });

        document.addEventListener('click', function (e) {
            var t = e.target;
            if (!t || typeof t.closest !== 'function') return;
            if (!t.closest('.wx-popover') && !t.closest('#modelTrigger')
                && !t.closest('#btnPreset') && !t.closest('#btnCount') && !t.closest('#btnQuickRes') && !t.closest('#btnQuickAiOpts')) {
                closeAllPopovers();
            }
        });
        document.addEventListener('keydown', function (e) {
            if (e.key === 'Escape') {
                closeAllPopovers();
                var mr = $('modalRoot');
                if (mr && mr.innerHTML) mr.innerHTML = '';
            }
        });
    }

    function isEditingInside(selector) {
        try {
            var active = document.activeElement;
            if (!active || !active.closest) return false;
            var tag = String(active.tagName || '').toUpperCase();
            if (tag !== 'INPUT' && tag !== 'TEXTAREA' && !active.isContentEditable) return false;
            return !!active.closest(selector);
        } catch (ignore) {
            return false;
        }
    }

    /* ---------------- 服务器公告与自动更新（来源：zero-ai.cloud） ---------------- */

    function appVersionText() {
        var info = state.appInfo;
        return (info && info.version) ? info.version : '';
    }

    function formatBytesShort(n) {
        n = Number(n) || 0;
        if (n < 1024) return Math.round(n) + ' B';
        if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
        return (n / 1024 / 1024).toFixed(1) + ' MB';
    }

    function isAppBusyForUpdate() {
        return !!(state.createBusy || state.chatBusy || state.polishBusy || state.grayBusy || (state.activeTasks && state.activeTasks.length));
    }

    function autoUpdateEnabled() {
        return !state.ui || state.ui.autoUpdate !== false;
    }

    function noticeKey(a) {
        if (!a) return '';
        return String(a.id || a.version || '') + '|' + String(a.updated_at || a.created_at || a.version || '');
    }

    function readNoticeDismissed() {
        try { return String(localStorage.getItem('aurora_app_notice_dismissed') || ''); } catch (ignore) { return ''; }
    }

    function writeNoticeDismissed(key) {
        try { localStorage.setItem('aurora_app_notice_dismissed', String(key || '')); } catch (ignore) {}
    }

    function getActiveAnnouncementForBar() {
        var up = state.appUpdate;
        var list = (state.appNotice && state.appNotice.announcements) || [];
        var top = list.length ? list[0] : null;
        if (up.available && (!top || up.forced)) {
            var notes = (up.release && up.release.notes) ? String(up.release.notes).split('\n').filter(function (x) { return x.trim(); })[0] : '';
            return {
                id: 'update-' + (up.latestVersion || ''),
                title: '发现新版本 v' + (up.latestVersion || ''),
                content: notes || '点击查看更新说明并自动更新到最新版本',
                level: up.forced ? 'warn' : 'important',
                updated_at: (up.release && up.release.updated_at) || '',
                isUpdate: true
            };
        }
        return top;
    }

    function paintAnnounceBar() {
        var bar = $('announceBar');
        if (!bar) return;
        var up = state.appUpdate;
        var updatePill = $('appUpdatePill');
        if (updatePill) {
            var pillText = '';
            if (up.available) {
                if (up.phase === 'downloading') pillText = '更新 ' + Math.round(up.percent || 0) + '%';
                else if (up.phase === 'ready') pillText = '安装 v' + up.latestVersion;
                else if (up.phase === 'installing') pillText = '安装中…';
                else pillText = '更新 v' + up.latestVersion;
            }
            updatePill.classList.toggle('hidden', !up.available);
            var pTxt = $('appUpdatePillText');
            if (pTxt) pTxt.textContent = pillText || '更新';
        }
        var a = getActiveAnnouncementForBar();
        if (!a) { bar.classList.add('hidden'); return; }
        var key = noticeKey(a);
        if (!a.isUpdate && key && readNoticeDismissed() === key) {
            bar.classList.add('hidden');
            return;
        }
        bar.classList.remove('hidden');
        bar.classList.toggle('is-important', a.level === 'important' || (!!a.isUpdate && !up.forced));
        bar.classList.toggle('is-warn', a.level === 'warn' || (!!a.isUpdate && !!up.forced));
        var tag = $('announceTag');
        if (tag) tag.textContent = a.isUpdate ? (up.forced ? '强制更新' : '版本更新') : (a.level === 'warn' ? '警告' : (a.level === 'important' ? '重要' : '公告'));
        var titleEl = $('announceTitle');
        var textEl = $('announceText');
        if (titleEl) titleEl.textContent = a.title || '公告';
        if (textEl) textEl.textContent = String(a.content || '').replace(/\s+/g, ' ').trim();
        var updBtn = $('announceUpdateBtn');
        if (updBtn) {
            updBtn.classList.toggle('hidden', !up.available || isPersonalMode());
            var label = '更新';
            if (up.phase === 'downloading') label = Math.round(up.percent || 0) + '%';
            else if (up.phase === 'ready') label = '安装';
            else if (up.phase === 'installing') label = '安装中';
            else if (up.phase === 'error') label = '重试';
            updBtn.textContent = label;
        }
    }

    function appUpdateStatusText() {
        var up = state.appUpdate;
        if (up.checking) return '正在检查更新…';
        if (up.checkError) return '检查失败：' + up.checkError;
        if (!up.available) return '已是最新版本';
        if (up.phase === 'downloading') return '正在下载 v' + up.latestVersion + ' · ' + Math.round(up.percent || 0) + '%';
        if (up.phase === 'ready') return 'v' + up.latestVersion + ' 已下载，待安装';
        if (up.phase === 'installing') return '正在安装并重启…';
        if (up.phase === 'error') return '更新失败：' + (up.error || '未知错误');
        return '发现新版本 v' + up.latestVersion;
    }

    function paintAppUpdateCard() {
        var host = $('appUpdateCardInner');
        if (!host) return;
        var up = state.appUpdate;
        var ui = state.ui || {};
        var ver = appVersionText() || up.currentVersion || '';
        var html = '';
        html += '<div class="wx-row-between">' +
            '<div class="wx-row-info">' +
                '<span class="wx-row-title">当前版本' + (ver ? ' v' + esc(ver) : '') + '</span>' +
                '<span class="wx-row-sub" id="appUpdateStatusText">' + esc(appUpdateStatusText()) + '</span>' +
            '</div>' +
            '<div class="wx-pm-toolbar-btns">' +
                '<div class="wx-set-btn' + (up.checking ? ' is-disabled' : '') + '" id="btnCheckAppUpdate" role="button">' + (up.checking ? '检查中…' : '检查更新') + '</div>' +
            '</div>' +
        '</div>';
        if (up.available) {
            html += '<div class="zs-update-box">' +
                '<div class="zs-update-line"><span>最新版本</span><b>v' + esc(up.latestVersion) + (up.forced ? ' · 强制更新' : '') + '</b></div>';
            if (up.phase === 'downloading') {
                var pct = Math.max(0, Math.min(100, Math.round(up.percent || 0)));
                html += '<div class="zs-update-line"><span>' + esc((up.loaded ? formatBytesShort(up.loaded) : '0 B') + ' / ' + (up.total ? formatBytesShort(up.total) : '未知大小') + (up.speed ? ' · ' + formatBytesShort(up.speed) + '/s' : '')) + '</span><b>' + pct + '%</b></div>' +
                    '<div class="zs-update-progress"><div style="width:' + pct + '%"></div></div>';
            }
            if (up.error) html += '<div class="zs-update-line" style="color:var(--wx-danger);">' + esc(up.error) + '</div>';
            if (up.release && up.release.notes) html += '<div class="zs-update-notes">' + esc(up.release.notes) + '</div>';
            html += '<div class="zs-update-actions">';
            if (up.phase === 'idle' || up.phase === 'error') {
                if (!isPersonalMode()) html += '<div class="wx-set-btn is-primary" id="btnDownloadAppUpdate" role="button">' + (up.phase === 'error' ? '重新下载' : '下载更新') + '</div>';
            }
            if (up.phase === 'ready') {
                if (!isPersonalMode()) html += '<div class="wx-set-btn is-primary" id="btnInstallAppUpdate" role="button">立即安装并重启</div>' +
                    '<div class="wx-set-btn" id="btnOpenUpdateFile" role="button">打开安装包位置</div>';
            }
            if (up.phase === 'installing') {
                html += '<div class="wx-set-btn is-disabled" role="button">正在安装并重启…</div>';
            }
            html += '</div></div>';
        } else if (up.latestVersion && !up.checkError) {
            html += '<div class="zs-update-box"><div class="zs-update-line"><span>最新版本</span><b>v' + esc(up.latestVersion) + '</b></div></div>';
        }
        if (up.available && isPersonalMode()) {
            html += '<div class="zs-notice-empty" style="margin-top:6px;">个人特化版保持当前版本，不自动覆盖安装；需要新版时请手动替换个人版安装包。</div>';
        }
        html += '<div class="wx-row-between" style="margin-top:8px;">' +
            '<div class="wx-row-info">' +
                '<span class="wx-row-title">自动下载并安装新版本</span>' +
                '<span class="wx-row-sub">启动时自动检查服务器版本；下载完成后自动静默安装并重启（强制更新不受此开关影响）</span>' +
            '</div>' +
            '<div class="wx-switch' + (ui.autoUpdate !== false ? ' is-on' : '') + '" id="swAutoUpdate" role="button"></div>' +
        '</div>';
        var anns = (state.appNotice && state.appNotice.announcements) || [];
        html += '<div class="wx-field" style="margin-top:10px;">' +
            '<span class="wx-field-label">服务器公告' + (state.appNotice && state.appNotice.error ? '（拉取失败：' + esc(state.appNotice.error) + '）' : '') + '</span>';
        if (anns.length) {
            html += anns.slice(0, 3).map(function (a) {
                return '<div class="zs-notice-item">' +
                    '<div class="zs-notice-item-head"><span class="zs-notice-item-title">' + esc(a.title || '公告') + '</span><span class="zs-notice-item-time">' + esc(a.updated_at || a.created_at || '') + '</span></div>' +
                    '<div class="zs-notice-item-body">' + esc(a.content || '') + '</div>' +
                '</div>';
            }).join('');
        } else {
            html += '<div class="zs-notice-empty">暂无公告（公告与版本信息由 zero-ai.cloud 服务器下发）</div>';
        }
        html += '</div>';
        host.innerHTML = html;

        var checkBtn = $('btnCheckAppUpdate');
        if (checkBtn) checkBtn.addEventListener('click', function () { if (!state.appUpdate.checking) checkAppUpdateManual(); });
        var dlBtn = $('btnDownloadAppUpdate');
        if (dlBtn) dlBtn.addEventListener('click', function () { startAppUpdateDownload(); });
        var instBtn = $('btnInstallAppUpdate');
        if (instBtn) instBtn.addEventListener('click', function () { installAppUpdateNow(false); });
        var openBtn = $('btnOpenUpdateFile');
        if (openBtn) openBtn.addEventListener('click', function () {
            if (root.ZhuangDesktop && typeof root.ZhuangDesktop.openDownloadedUpdate === 'function') root.ZhuangDesktop.openDownloadedUpdate();
        });
        var sw = $('swAutoUpdate');
        if (sw) sw.addEventListener('click', function () {
            var next = !(state.ui && state.ui.autoUpdate !== false);
            saveUi({ autoUpdate: next });
            paintAppUpdateCard();
            toast(next ? '已开启自动下载并安装新版本' : '已关闭自动安装（仍会提示新版本）');
            if (next && state.appUpdate.available) {
                if (state.appUpdate.phase === 'ready') maybeAutoInstallUpdate();
                else if (state.appUpdate.phase === 'idle' || state.appUpdate.phase === 'error') startAppUpdateDownload();
            }
        });
    }

    function applyAppNoticePayload(data) {
        var d = data || {};
        var up = state.appUpdate;
        var prevLatest = up.latestVersion;
        state.appNotice = {
            announcements: d.announcements || [],
            announcement: d.announcement || null,
            release: d.release || null,
            fetchedAt: d.fetchedAt || Date.now(),
            error: d.ok === false ? String(d.error || '') : ''
        };
        if (d.currentVersion) up.currentVersion = d.currentVersion;
        up.available = !!d.updateAvailable;
        up.forced = !!d.forced;
        up.latestVersion = d.latestVersion || '';
        up.release = d.release || null;
        up.checkError = d.ok === false ? String(d.error || '') : '';
        if (!up.available) {
            up.phase = 'idle'; up.percent = 0; up.error = ''; up.downloaded = null;
        } else if (prevLatest !== up.latestVersion && up.phase !== 'installing') {
            up.phase = 'idle'; up.percent = 0; up.error = ''; up.downloaded = null;
        }
        paintAnnounceBar();
        paintAppUpdateCard();
        if (up.available) {
            logInfo('更新', '发现新版本 v' + up.latestVersion + '（当前 v' + (appVersionText() || up.currentVersion || '') + '）');
            if (!isPersonalMode() && (autoUpdateEnabled() || up.forced)) {
                if (up.phase === 'idle' || up.phase === 'error') startAppUpdateDownload();
                else if (up.phase === 'ready') maybeAutoInstallUpdate();
            }
        }
    }

    async function checkAppUpdateManual() {
        if (!root.ZhuangDesktop || typeof root.ZhuangDesktop.checkAppUpdate !== 'function') {
            toast('当前环境不支持检查更新');
            return;
        }
        state.appUpdate.checking = true;
        state.appUpdate.checkError = '';
        paintAppUpdateCard();
        try {
            var data = await root.ZhuangDesktop.checkAppUpdate();
            state.appUpdate.checking = false;
            applyAppNoticePayload(data);
            if (data && data.ok === false) toast('检查更新失败：' + (data.error || '网络错误'), true);
            else if (state.appUpdate.available) toast('发现新版本 v' + state.appUpdate.latestVersion + (autoUpdateEnabled() ? '，开始自动下载' : ''));
            else toast('当前已是最新版本 v' + (appVersionText() || state.appUpdate.currentVersion || ''));
        } catch (err) {
            state.appUpdate.checking = false;
            state.appUpdate.checkError = err && err.message ? err.message : String(err);
            paintAppUpdateCard();
            toast('检查更新失败：' + state.appUpdate.checkError, true);
        }
    }

    async function startAppUpdateDownload() {
        var up = state.appUpdate;
        if (!root.ZhuangDesktop || typeof root.ZhuangDesktop.downloadAppUpdate !== 'function') return;
        if (!up.available || up.phase === 'downloading' || up.phase === 'installing') return;
        if (up.phase === 'ready') { maybeAutoInstallUpdate(); return; }
        up.phase = 'downloading';
        up.percent = 0; up.loaded = 0; up.total = 0; up.speed = 0; up.error = '';
        paintAnnounceBar();
        paintAppUpdateCard();
        try {
            var rel = up.release || {};
            var r = await root.ZhuangDesktop.downloadAppUpdate({
                version: up.latestVersion,
                url: rel.download_url || '',
                sha256: rel.sha256 || '',
                size: 0
            });
            if (r && r.ok) {
                up.phase = 'ready';
                up.percent = 100;
                up.downloaded = r;
                up.error = '';
                paintAnnounceBar();
                paintAppUpdateCard();
                if (autoUpdateEnabled() || up.forced) maybeAutoInstallUpdate();
                else toast('新版本 v' + up.latestVersion + ' 已下载，点击「立即安装并重启」完成更新');
            } else {
                up.phase = 'error';
                up.error = (r && r.error) || '下载失败';
                paintAnnounceBar();
                paintAppUpdateCard();
                toast('更新下载失败：' + up.error, true);
            }
        } catch (err) {
            up.phase = 'error';
            up.error = err && err.message ? err.message : String(err);
            paintAnnounceBar();
            paintAppUpdateCard();
            toast('更新下载失败：' + up.error, true);
        }
    }

    function maybeAutoInstallUpdate() {
        var up = state.appUpdate;
        if (isPersonalMode()) return;
        if (up.phase !== 'ready' || up.installing) return;
        if (!autoUpdateEnabled() && !up.forced) return;
        if (up.autoInstallTimer) { clearTimeout(up.autoInstallTimer); up.autoInstallTimer = null; }
        if (isAppBusyForUpdate()) {
            up.autoInstallTimer = setTimeout(function () { up.autoInstallTimer = null; maybeAutoInstallUpdate(); }, 3000);
            return;
        }
        installAppUpdateNow(true);
    }

    async function installAppUpdateNow(isAuto) {
        var up = state.appUpdate;
        if (up.installing) return;
        if (!root.ZhuangDesktop || typeof root.ZhuangDesktop.installAppUpdate !== 'function') {
            toast('当前环境不支持自动安装', true);
            return;
        }
        up.installing = true;
        up.phase = 'installing';
        paintAnnounceBar();
        paintAppUpdateCard();
        try {
            var r = await root.ZhuangDesktop.installAppUpdate();
            if (r && r.ok) {
                toast('正在安装新版本 v' + up.latestVersion + ' 并重启，请稍候…');
                logInfo('更新', '已启动静默安装程序，准备重启到 v' + up.latestVersion);
            } else {
                up.installing = false;
                up.phase = 'ready';
                paintAnnounceBar();
                paintAppUpdateCard();
                toast('启动安装失败：' + ((r && r.error) || '未知错误'), true);
            }
        } catch (err) {
            up.installing = false;
            up.phase = 'ready';
            paintAnnounceBar();
            paintAppUpdateCard();
            toast('启动安装失败：' + (err && err.message ? err.message : err), true);
        }
    }

    function handleAppUpdateProgress(ev) {
        var up = state.appUpdate;
        var e = ev || {};
        if (e.version && up.latestVersion && String(e.version) !== String(up.latestVersion)) return;
        if (e.phase === 'download') {
            up.phase = 'downloading';
            up.loaded = Number(e.loaded) || 0;
            up.total = Number(e.total) || up.total || 0;
            up.percent = Number(e.percent) || (up.total ? (up.loaded / up.total) * 100 : 0);
            up.speed = Number(e.bytesPerSec) || 0;
        } else if (e.phase === 'downloaded') {
            up.phase = 'ready';
            up.percent = 100;
        } else if (e.phase === 'error') {
            up.phase = 'error';
            up.error = e.error || '下载失败';
        }
        paintAnnounceBar();
        paintAppUpdateCard();
        if (up.phase === 'ready' && (autoUpdateEnabled() || up.forced)) maybeAutoInstallUpdate();
    }

    function openAnnounceModal(a) {
        var rootEl = $('modalRoot');
        if (!rootEl) return;
        var up = state.appUpdate;
        var title = a ? (a.title || '公告') : ('发现新版本 v' + (up.latestVersion || ''));
        var meta = a && (a.updated_at || a.created_at) ? String(a.updated_at || a.created_at) : '';
        var content = a ? String(a.content || '') : '';
        if (!a && up.release && up.release.notes) content = String(up.release.notes);
        var updateHtml = '';
        if (up.available) {
            updateHtml = '<div class="zs-update-box">' +
                '<div class="zs-update-line"><span>最新版本</span><b>v' + esc(up.latestVersion) + (up.forced ? ' · 强制更新' : '') + '</b></div>' +
                (up.release && up.release.notes && a ? '<div class="zs-update-notes">' + esc(up.release.notes) + '</div>' : '') +
                (up.phase === 'downloading' ? '<div class="zs-update-line"><span>正在下载…</span><b>' + Math.round(up.percent || 0) + '%</b></div><div class="zs-update-progress"><div style="width:' + Math.round(up.percent || 0) + '%"></div></div>' : '') +
                '<div class="zs-update-actions">' +
                    (up.phase === 'ready' ? '<div class="wx-set-btn is-primary" id="noticeModalInstall" role="button">立即安装并重启</div>' :
                        (up.phase === 'downloading' || up.phase === 'installing' ? '' : '<div class="wx-set-btn is-primary" id="noticeModalUpdate" role="button">下载并安装更新</div>')) +
                '</div>' +
            '</div>';
        }
        rootEl.innerHTML =
            '<div class="wx-modal" id="appNoticeModal">' +
                '<div class="wx-notice-modal">' +
                    '<h3>' + esc(title) + '</h3>' +
                    (meta ? '<div class="zs-notice-meta">' + esc(meta) + '</div>' : '') +
                    (content ? '<div class="zs-notice-content">' + esc(content) + '</div>' : '') +
                    updateHtml +
                    '<div class="wx-set-btn" id="noticeModalClose" role="button" style="align-self:flex-end;">关闭</div>' +
                '</div>' +
            '</div>';
        $('noticeModalClose').addEventListener('click', function () { rootEl.innerHTML = ''; });
        $('appNoticeModal').addEventListener('click', function (e) { if (e.target && e.target.id === 'appNoticeModal') rootEl.innerHTML = ''; });
        var upBtn = $('noticeModalUpdate');
        if (upBtn) upBtn.addEventListener('click', function () { rootEl.innerHTML = ''; startAppUpdateDownload(); });
        var instBtn = $('noticeModalInstall');
        if (instBtn) instBtn.addEventListener('click', function () { rootEl.innerHTML = ''; installAppUpdateNow(false); });
    }

    /* ---------------- 提示词汇总上报 / 个人特化版 ---------------- */

    function isPersonalMode() {
        return !!(state.appInfo && state.appInfo.personal);
    }

    function reportPromptUsage(payload) {
        try {
            if (!root.ZhuangDesktop || typeof root.ZhuangDesktop.reportPrompt !== 'function') return;
            if (state.ui && state.ui.promptSync === false) return;
            var p = payload || {};
            if (!p.prompt) return;
            root.ZhuangDesktop.reportPrompt({
                prompt: p.prompt,
                model: p.model || '',
                channel: p.channel || '',
                source: p.source || ''
            }).catch(function () {});
        } catch (ignore) {}
    }

    function uploadPersonalRecord(payload) {
        try {
            if (!isPersonalMode()) return;
            if (!root.ZhuangDesktop || typeof root.ZhuangDesktop.uploadPersonalRecord !== 'function') return;
            root.ZhuangDesktop.uploadPersonalRecord(payload || {}).then(function (r) {
                if (r && r.ok) logInfo('个人版', '已上传生成记录（提示词 + 原图 + 成图）到服务器');
                else logWarn('个人版', '生成记录上传失败：' + ((r && r.error) || '未知错误'));
            }).catch(function () {});
        } catch (ignore) {}
    }

    function applyPersonalUi() {
        var btn = $('personalGalleryBtn');
        if (!btn) return;
        btn.classList.toggle('hidden', !isPersonalMode());
    }

    async function uploadSelectionToGalleryPersonal() {
        if (!isPersonalMode()) return;
        if (!root.HuanmengPS || !root.HuanmengPS.isAvailable()) { toast('Photoshop 未连接'); return; }
        try {
            var ctx = await refreshPsContext(true);
            if (!ctx.available || !ctx.doc || !ctx.bounds) { toast('请先在 Photoshop 中打开文档并框选区域'); return; }
            toast('正在截取选区并上传作品图库…');
            var b64 = await root.HuanmengPS.captureSelectionBase64(ctx.bounds, { documentId: ctx.doc.id });
            if (!b64) { toast('抓取选区为空'); return; }
            var title = (ctx.docName || ctx.doc.name || '作品') + ' · ' + new Date().toLocaleString('zh-CN', { hour12: false });
            var r = await root.ZhuangDesktop.uploadSelectionToGallery({
                base64: b64,
                mimeType: 'image/png',
                filename: 'selection-' + Date.now() + '.png',
                title: title,
                category: '场照',
                displayLocation: '双端展示'
            });
            if (r && r.ok) {
                toast('已上传到作品图库：' + (r.title || '') + '（ID ' + r.id + '）');
                logOk('个人版', '选区已上传到服务器作品图库 #' + r.id + ' · ' + (r.title || ''));
            } else {
                toast('上传作品图库失败：' + ((r && r.error) || '未知错误'), true);
                logErr('个人版', '选区上传作品图库失败：' + ((r && r.error) || '未知错误'));
            }
        } catch (err) {
            toast('上传作品图库失败：' + (err && err.message ? err.message : err), true);
        }
    }

    function initAppNoticeAndUpdate() {
        if (!root.ZhuangDesktop) return;
        var api = root.ZhuangDesktop;
        if (typeof api.onAppNotice === 'function') {
            api.onAppNotice(function (data) { applyAppNoticePayload(data); });
        }
        if (typeof api.onAppUpdateProgress === 'function') {
            api.onAppUpdateProgress(handleAppUpdateProgress);
        }
        var closeBtn = $('announceClose');
        if (closeBtn) closeBtn.addEventListener('click', function () {
            var a = getActiveAnnouncementForBar();
            if (a && !a.isUpdate) writeNoticeDismissed(noticeKey(a));
            var bar = $('announceBar');
            if (bar) bar.classList.add('hidden');
        });
        var mainEl = $('announceMain');
        if (mainEl) mainEl.addEventListener('click', function () {
            var a = getActiveAnnouncementForBar();
            if (a) openAnnounceModal(a.isUpdate ? null : a);
        });
        var updBtn = $('announceUpdateBtn');
        if (updBtn) updBtn.addEventListener('click', function (e) {
            e.stopPropagation();
            var up = state.appUpdate;
            if (!up.available) return;
            if (up.phase === 'ready') installAppUpdateNow(false);
            else if (up.phase === 'installing') return;
            else startAppUpdateDownload();
        });
        var pill = $('appUpdatePill');
        if (pill) pill.addEventListener('click', function () {
            var up = state.appUpdate;
            if (up.available && up.phase === 'ready') { installAppUpdateNow(false); return; }
            if (state.page !== 'settings') setPage('settings');
            setTimeout(function () {
                var card = $('cardAppUpdate');
                if (card && card.scrollIntoView) card.scrollIntoView({ behavior: 'smooth', block: 'start' });
            }, 80);
        });
        if (typeof api.getAppInfo === 'function') {
            api.getAppInfo().then(function (info) {
                state.appInfo = info || null;
                if (info && info.version) state.appUpdate.currentVersion = info.version;
                applyPersonalUi();
                paintAppUpdateCard();
            }).catch(function () {});
        }
        var personalBtn = $('personalGalleryBtn');
        if (personalBtn) personalBtn.addEventListener('click', function () { uploadSelectionToGalleryPersonal(); });
        if (typeof api.fetchAppNotice === 'function') {
            api.fetchAppNotice().then(function (data) {
                applyAppNoticePayload(data);
            }).catch(function () {});
        }
    }

    function init() {
        if (root.MalouIcons) root.MalouIcons.hydrate(document);
        if (root.HuanmengPS && root.HuanmengPS.init) {
            try { root.HuanmengPS.init(); } catch (ignore) {}
        }
        if (root.ZhuangDesktop && typeof root.ZhuangDesktop.onClashState === 'function') {
            root.ZhuangDesktop.onClashState(function (st) { applyClashState(st); });
        }
        loadStateSettings();
        initAppNoticeAndUpdate();
        if (state.ui.draft) $('promptInput').value = state.ui.draft;

        seedCreateWelcome();
        seedChatWelcome();
        renderTopModel();
        renderCountBadge();
        renderQuickOpts();
        updateFootHint();
        renderFlowModeChip();
        checkSetupBanner();
        bindEvents();
        purgeQuickImportedPresetsOnce();
        // 一次性清理：早期版本把自动拉取的模型写进了设置，这里清空，之后只在内存里临时生效
        if (!state.settings.modelCacheCleanupV1) {
            saveSettings({
                momoCustomModels: '',
                momoChatCustomModels: '',
                newApiCustomModels: '',
                newApiChatCustomModels: '',
                modelCacheCleanupV1: true
            });
        }
        autoRefreshChannelModels('momo');
        autoRefreshChannelModels('newapi');
        var titleEl = $('pageTitle');
        if (titleEl && PAGES[state.page]) titleEl.textContent = PAGES[state.page];
        if (state.page === 'quick') renderQuickPage();
        if (root.ZhuangLogger) {
            root.ZhuangLogger.subscribe(onLoggerUpdate);
            logInfo('系统', 'Aurora Studio v6.1.3 启动完成（支持五渠道生图/对话、Grsai Nano Banana 3、AI Studio 高级参数、提示词润色、RunningHub 与 ComfyUI）');
        }
        function applyRingPresetPayload(payload) {
            var data = payload || {};
            var preset = root.MalouStore.findPresetByName
                ? root.MalouStore.findPresetByName(data.name, data.category)
                : null;
            var text = (preset && preset.prompt) || String(data.prompt || '').trim();
            if (!text) {
                toast('圆环预设未找到，已同步最新列表');
                if (root.MalouRingBridge) root.MalouRingBridge.pushState();
                if (root.ZhuangDesktopRuntime) root.ZhuangDesktopRuntime.syncRingPresets();
                return false;
            }
            setPage('create');
            var input = $('promptInput');
            if (input) {
                input.value = text;
                try { input.focus(); } catch (ignore) {}
            }
            saveDraftDebounced(text);
            toast('圆环套用：' + ((preset && preset.name) || data.name || '预设'));
            return true;
        }
        root.AuroraAppApi = {
            toast: toast,
            esc: esc,
            placeItemToPs: placeItemToPs,
            saveImageFile: saveImageFile,
            openLightbox: openImageModal,
            refreshPsContext: refreshPsContext,
            setPage: setPage,
            getSettings: function () { return state.settings; },
            saveSettings: function (patch) { saveSettings(patch); return state.settings; },
            getUi: function () { return state.ui; },
            saveUi: function (patch) { saveUi(patch); return state.ui; },
            polishTarget: resolvePolishChatTarget,
            previewImage: previewImageByUrl,
            log: function (level, scope, msg, detail) {
                if (root.ZhuangLogger && typeof root.ZhuangLogger.push === 'function') {
                    root.ZhuangLogger.push(level, scope, msg, { detail: detail || '' });
                }
            },
            notifyDone: function (title, body) {
                if (state.ui && state.ui.notifyOnComplete === false) return;
                if (root.ZhuangDesktop && typeof root.ZhuangDesktop.notify === 'function') {
                    root.ZhuangDesktop.notify({ title: title || 'Aurora Studio', body: body || '生成已完成' }).catch(function () {});
                }
            },
            reportPromptUsage: reportPromptUsage,
            uploadPersonalRecord: uploadPersonalRecord,
            isPersonalMode: isPersonalMode
        };

        root.ZhuangAppHooks = {
            refreshPsContext: refreshPsContext,
            renderPsStatus: renderPsStatus,
            applyRingPreset: applyRingPresetPayload,
            onDesktopStateChanged: function () {
                // 用户正在设置页输入 API Key/模型时绝不打断重渲染，防止清空未保存输入
                if (state.page === 'settings' && !isEditingInside('#page-settings')) {
                    renderSettingsPage();
                }
            }
        };

        // 仅在非桌面端（UXP 面板）启动外置圆环 WebSocket 8799；桌面端已内置 IPC 圆环，彻底消除后台无效重连
        if (root.MalouRingBridge && !root.ZhuangDesktopRuntime) {
            root.MalouRingBridge.start({
                getState: function () {
                    var groups = root.MalouStore.ringPresetGroups ? root.MalouStore.ringPresetGroups() : [];
                    var ctx = state.context || {};
                    return {
                        document: ctx.doc ? {
                            name: ctx.docName || '未命名文档',
                            width: ctx.bounds ? Math.round(ctx.bounds.width) : 0,
                            height: ctx.bounds ? Math.round(ctx.bounds.height) : 0,
                            hasSelection: !!ctx.hasSelection
                        } : null,
                        params: {
                            model: state.settings.imgModel,
                            resolution: state.settings.imageResolution || 'auto',
                            count: state.ui.imageCount || 1
                        },
                        presets: groups
                    };
                },
                onApplyPreset: applyRingPresetPayload,
                onClearPrompt: function () {
                    var input = $('promptInput');
                    if (input) input.value = '';
                    saveDraftDebounced('');
                    toast('提示词已清空');
                },
                onStatus: function (connected) {
                    var next = !!connected;
                    // 状态去重 + 聚焦保护：重连失败时绝不反复重渲染清空设置页或预设弹窗输入
                    if (state.ringConnected === next) return;
                    state.ringConnected = next;
                    if (state.activePopover === 'preset' && !isEditingInside('#presetPopover')) renderPresetPopoverBody();
                    if (state.page === 'settings' && !isEditingInside('#page-settings')) renderSettingsPage();
                }
            });
        }

        // 性能优化：绝不在后台轮询 executeAsModal 抢占 Photoshop 主线程！
        // 仅启动时异步读一次，之后用 0-modal 轻探测同步文档名，发图/点击刷新时才按需读选区。
        setTimeout(function () { refreshPsContext(true); }, 250);
        setTimeout(function () { pingFlowBridge(false); }, 400);

        setInterval(function () {
            if (!state.createBusy && !state.grayBusy) refreshPsDocLight();
        }, 5000);
        setInterval(function () {
            if (isFlowSelected() && state.page === 'create' && !state.createBusy) {
                pingFlowBridge(false);
            }
        }, 18000);
    }

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
    else init();
})(window);
