/* ============================================================
 * workflow-pages.js — RunningHub & ComfyUI 448px 融合工作台 UI
 *
 * 复用 Aurora Studio 微信极简三主题视觉（纯灰 / 纯白 / 暗黑）与 PS 精确回贴管线：
 *   · RunningHub：国内/国际双区、余额查询、14 个预置应用 + 链接/ID 解析、动态图槽/参数、WS 进度
 *   · ComfyUI：原生 API JSON 模式 + SDPPP 实时同步（api_level=507）、GPU/显存监控、中断/清队列
 * ============================================================ */
(function (root) {
    'use strict';

    function api() { return root.AuroraAppApi || {}; }
    function rhSvc() { return root.AuroraRunningHub; }
    function comfySvc() { return root.AuroraComfyUI; }
    function store() { return root.MalouStore; }
    function esc(v) { return api().esc ? api().esc(v) : String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
    function toast(msg) { if (api().toast) api().toast(msg); }
    function log(lvl, scope, msg, detail) { if (api().log) api().log(lvl, scope, msg, detail); }

    /* ---------------- 运行时状态 ---------------- */

    var rhState = {
        parsedApp: null,       // { appId, name, coverUrl, inputs }
        parsing: false,
        running: false,
        abortCtrl: null,
        startedAt: 0,
        timerId: null,
        progressText: '',
        progressPct: null,
        account: null,         // { remainCoins, remainMoney }
        accountLoading: false,
        slotData: {},          // { fieldKey: { dataUrl, name, documentId, bounds } }
        paramValues: {},       // { fieldKey: value }
        results: [],           // [{ id, dataUrl, sourceUrl, modelName, documentId, bounds, placed }]
        keyEditing: false,     // 已保存 Key 时，是否展开成可输入状态
        lastPsCtx: null
    };

    var comfyState = {
        online: false,
        connecting: false,
        stats: null,           // { version, gpuName, vramUsedGb, vramTotalGb, vramUsedPct }
        queue: null,           // { running, pending }
        objectInfo: null,
        serverWorkflows: [],
        sdpppConnected: false,
        sdpppInstances: [],
        sdpppForm: null,       // { sid, workflowPath, nodes, imageSlots, paramFields }
        sdpppWorkflows: [],
        activeParsedApi: null, // { id, name, promptGraph, imageSlots, paramFields, nodeCount }
        slotData: {},          // { slotKey: { dataUrl, name, documentId, bounds } }
        paramValues: {},       // { fieldKey: value }
        running: false,
        abortCtrl: null,
        startedAt: 0,
        timerId: null,
        progressText: '',
        progressPct: null,
        results: [],
        lastPsCtx: null
    };

    /* ---------------- 通用辅助：抓 PS 图 / 选本地图 / 选 JSON / 外部链接 ---------------- */

    function cloneBounds(b) {
        if (!b) return null;
        return { left: b.left, top: b.top, right: b.right, bottom: b.bottom, width: b.width, height: b.height };
    }

    async function capturePsForSlot(mode, maxEdge) {
        if (!root.HuanmengPS || !root.HuanmengPS.isAvailable()) {
            throw new Error('Photoshop 未连接，请先在 Photoshop 中打开「Aurora 桥接」面板');
        }
        var ctx = await (api().refreshPsContext ? api().refreshPsContext(true) : root.HuanmengPS.fetchFullContext());
        if (!ctx || !ctx.doc) {
            throw new Error('Photoshop 中未打开文档');
        }
        var useCanvas = mode === 'canvas' || !ctx.hasSelection;
        var targetBounds = useCanvas ? (ctx.canvasBounds || ctx.bounds) : ctx.bounds;
        if (!targetBounds || !targetBounds.width || !targetBounds.height) {
            throw new Error('未能读取有效画布或选区尺寸');
        }
        var b64 = await root.HuanmengPS.captureSelectionBase64(targetBounds, {
            documentId: ctx.doc.id,
            maxDimension: Math.max(512, Math.min(4096, Number(maxEdge) || 2048))
        });
        if (!b64) throw new Error('PS 图像采集返回为空');
        var dataUrl = (root.HuanmengCore && root.HuanmengCore.toDataUrl)
            ? root.HuanmengCore.toDataUrl(b64)
            : ('data:image/jpeg;base64,' + b64);
        return {
            dataUrl: dataUrl,
            name: (useCanvas ? 'ps_canvas_' : 'ps_sel_') + Date.now() + '.png',
            sourceLabel: useCanvas ? 'PS画布' : 'PS选区',
            documentId: ctx.doc.id,
            docName: ctx.docName || ctx.doc.name || '',
            bounds: cloneBounds(targetBounds)
        };
    }

    function pickLocalImageFile() {
        if (root.ZhuangDesktop && typeof root.ZhuangDesktop.pickImageFile === 'function') {
            return root.ZhuangDesktop.pickImageFile();
        }
        return new Promise(function (resolve) {
            var input = document.createElement('input');
            input.type = 'file';
            input.accept = 'image/png,image/jpeg,image/webp';
            input.onchange = function () {
                var file = input.files && input.files[0];
                if (!file) return resolve(null);
                var reader = new FileReader();
                reader.onload = function () { resolve({ name: file.name, dataUrl: String(reader.result || '') }); };
                reader.onerror = function () { resolve(null); };
                reader.readAsDataURL(file);
            };
            input.click();
        });
    }

    function pickLocalJsonFile() {
        if (root.ZhuangDesktop && typeof root.ZhuangDesktop.pickJsonFile === 'function') {
            return root.ZhuangDesktop.pickJsonFile();
        }
        return new Promise(function (resolve) {
            var input = document.createElement('input');
            input.type = 'file';
            input.accept = '.json,application/json';
            input.onchange = function () {
                var file = input.files && input.files[0];
                if (!file) return resolve(null);
                var reader = new FileReader();
                reader.onload = function () { resolve({ name: file.name, text: String(reader.result || '') }); };
                reader.onerror = function () { resolve(null); };
                reader.readAsText(file, 'utf-8');
            };
            input.click();
        });
    }

    function openExternalUrl(url) {
        if (root.ZhuangDesktop && typeof root.ZhuangDesktop.openExternal === 'function') {
            root.ZhuangDesktop.openExternal(url);
        } else {
            try { window.open(url, '_blank'); } catch (ignore) {}
        }
    }

    async function recordAndMaybePlaceOutputs(outputs, meta) {
        var list = [];
        var psCtx = meta.psCtx || null;
        var sharedGroup = {
            groupId: null,
            groupName: 'Aurora Studio · ' + (meta.modelName || meta.channelTitle || meta.channel || '工作流')
        };
        for (var i = 0; i < outputs.length; i++) {
            var out = outputs[i];
            var item = {
                id: meta.prefix + '_' + Date.now() + '_' + i,
                dataUrl: out.dataUrl,
                sourceUrl: out.sourceUrl || '',
                modelName: meta.modelName || meta.channel,
                prompt: meta.prompt || meta.modelName || '',
                indexLabel: outputs.length > 1 ? (' #' + (i + 1)) : '',
                documentId: psCtx ? psCtx.documentId : null,
                bounds: psCtx ? cloneBounds(psCtx.bounds) : null,
                taskGroup: sharedGroup,
                placed: false
            };
            list.push(item);
            try {
                if (store() && typeof store().addHistory === 'function') {
                    await store().addHistory({
                        dataUrl: item.dataUrl,
                        prompt: item.prompt,
                        modelName: item.modelName,
                        provider: meta.channel,
                        documentId: item.documentId,
                        bounds: item.bounds
                    });
                }
            } catch (ignore) {}
        }
        if (meta.autoPlace && list.length && api().placeItemToPs && root.HuanmengPS && root.HuanmengPS.isAvailable()) {
            await api().placeItemToPs(list[0], null, true);
        }
        if (api().notifyDone) {
            api().notifyDone(meta.channelTitle + ' 生成完成', (meta.modelName || '') + ' · 共返回 ' + list.length + ' 张结果图');
        }
        return list;
    }

    function renderSlotRowHtml(slot, data, prefix) {
        var key = esc(slot.key || slot.slotKey);
        var hasImg = !!(data && data.dataUrl);
        return '<div class="wx-wf-slot" data-slot-wrap="' + key + '">' +
            '<div class="wx-wf-slot-thumb">' +
                (hasImg
                    ? '<img src="' + esc(data.dataUrl) + '" alt="slot">'
                    : '<span class="wx-wf-slot-empty">' + (slot.isMask ? '遮罩' : '空槽') + '</span>') +
            '</div>' +
            '<div class="wx-wf-slot-body">' +
                '<div class="wx-wf-slot-head">' +
                    '<span class="wx-wf-slot-title" title="' + esc(slot.label) + '">' + esc(slot.label) + '</span>' +
                    (slot.isMask ? '<span class="wx-wf-tag is-warn">遮罩</span>' : '') +
                    (hasImg && data.sourceLabel ? '<span class="wx-wf-tag is-ok">' + esc(data.sourceLabel) + '</span>' : '') +
                '</div>' +
                '<div class="wx-wf-slot-acts">' +
                    '<div class="wx-wf-mini-btn" data-' + prefix + '-cap="selection" data-slot="' + key + '" role="button">取选区</div>' +
                    '<div class="wx-wf-mini-btn" data-' + prefix + '-cap="canvas" data-slot="' + key + '" role="button">取画布</div>' +
                    '<div class="wx-wf-mini-btn" data-' + prefix + '-cap="file" data-slot="' + key + '" role="button">文件</div>' +
                    (hasImg ? '<div class="wx-wf-mini-btn is-danger" data-' + prefix + '-cap="clear" data-slot="' + key + '" role="button">清</div>' : '') +
                '</div>' +
            '</div>' +
        '</div>';
    }

    function renderParamFieldHtml(field, currentVal, prefix) {
        var key = esc(field.key || field.fieldKey);
        var val = currentVal !== undefined ? currentVal : (field.fieldValue !== undefined ? field.fieldValue : field.value);
        var label = esc(field.label);

        if (field.kind === 'boolean') {
            var checked = val === true || String(val).toLowerCase() === 'true' || val === 1;
            return '<div class="wx-wf-param-row">' +
                '<span class="wx-wf-param-label" title="' + label + '">' + label + '</span>' +
                '<div class="wx-toggle' + (checked ? ' is-on' : '') + '" data-' + prefix + '-bool="' + key + '" role="switch" aria-checked="' + checked + '"></div>' +
            '</div>';
        }
        if (field.kind === 'select') {
            var strVal = val != null ? String(val) : '';
            var opts = Array.isArray(field.options) ? field.options : [];
            var hasMatch = opts.some(function (o) { return String(o.value) === strVal; });
            var optsHtml = (!hasMatch && strVal ? '<option value="' + esc(strVal) + '" selected>' + esc(strVal) + '</option>' : '') +
                opts.map(function (o) {
                    return '<option value="' + esc(o.value) + '"' + (String(o.value) === strVal ? ' selected' : '') + '>' + esc(o.label) + '</option>';
                }).join('');
            return '<div class="wx-wf-param">' +
                '<span class="wx-wf-param-label" title="' + label + '">' + label + '</span>' +
                '<select class="wx-wf-select" data-' + prefix + '-param="' + key + '">' + optsHtml + '</select>' +
            '</div>';
        }
        if (field.kind === 'number') {
            var numStep = (field.step != null && isFinite(Number(field.step)) && Number(field.step) > 0)
                ? String(field.step)
                : (field.isInt ? '1' : '0.05');
            var minAttr = (field.min != null && isFinite(Number(field.min))) ? (' min="' + esc(field.min) + '"') : '';
            var maxAttr = (field.max != null && isFinite(Number(field.max))) ? (' max="' + esc(field.max) + '"') : '';
            return '<div class="wx-wf-param-row">' +
                '<span class="wx-wf-param-label" title="' + label + '">' + label + (field.isSeed ? ' <em class="wx-wf-seed-tag">Seed</em>' : '') + '</span>' +
                '<input class="wx-wf-input is-num" type="number" step="' + esc(numStep) + '"' + minAttr + maxAttr + ' data-' + prefix + '-param="' + key + '" data-num-type="' + (field.isInt ? 'int' : 'float') + '" value="' + esc(val == null ? '' : val) + '">' +
            '</div>';
        }
        if (field.kind === 'textarea') {
            return '<div class="wx-wf-param">' +
                '<div class="wx-wf-param-head">' +
                    '<span class="wx-wf-param-label" title="' + label + '">' + label + '</span>' +
                    '<span class="wx-wf-preset-pick" data-' + prefix + '-pick-preset="' + key + '" role="button">填预设</span>' +
                '</div>' +
                '<textarea class="wx-wf-textarea" rows="3" data-' + prefix + '-param="' + key + '" placeholder="输入提示词或文本参数…">' + esc(val == null ? '' : val) + '</textarea>' +
            '</div>';
        }
        return '<div class="wx-wf-param">' +
            '<span class="wx-wf-param-label" title="' + label + '">' + label + '</span>' +
            '<input class="wx-wf-input" type="text" data-' + prefix + '-param="' + key + '" value="' + esc(val == null ? '' : val) + '">' +
        '</div>';
    }

    function renderResultsCardHtml(results, prefix) {
        if (!results || !results.length) return '';
        return '<div class="wx-card wx-wf-card">' +
            '<div class="wx-card-head">' +
                '<span class="wx-card-title">生成结果 (' + results.length + ')</span>' +
                '<span class="wx-wf-link" data-' + prefix + '-clear-results="1" role="button">清空</span>' +
            '</div>' +
            '<div class="wx-wf-res-grid">' +
                results.map(function (item, idx) {
                    return '<div class="wx-wf-res-item">' +
                        '<div class="wx-wf-res-img" data-' + prefix + '-res-view="' + idx + '" role="button" title="点击放大预览">' +
                            '<img src="' + esc(item.dataUrl) + '" alt="result">' +
                        '</div>' +
                        '<div class="wx-wf-res-acts">' +
                            '<div class="wx-wf-mini-btn is-primary" data-' + prefix + '-res-place="' + idx + '" role="button">' + (item.placed ? '已贴' : '回贴') + '</div>' +
                            '<div class="wx-wf-mini-btn" data-' + prefix + '-res-save="' + idx + '" role="button">保存</div>' +
                        '</div>' +
                    '</div>';
                }).join('') +
            '</div>' +
        '</div>';
    }

    function bindResultsActions(host, results, prefix, rerender) {
        var clr = host.querySelector('[data-' + prefix + '-clear-results]');
        if (clr) {
            clr.addEventListener('click', function () {
                results.length = 0;
                rerender();
            });
        }
        host.querySelectorAll('[data-' + prefix + '-res-view]').forEach(function (el) {
            el.addEventListener('click', function () {
                var item = results[Number(el.getAttribute('data-' + prefix + '-res-view'))];
                if (item && api().openLightbox) api().openLightbox(item);
            });
        });
        host.querySelectorAll('[data-' + prefix + '-res-place]').forEach(function (el) {
            el.addEventListener('click', async function () {
                var item = results[Number(el.getAttribute('data-' + prefix + '-res-place'))];
                if (item && api().placeItemToPs) {
                    var ok = await api().placeItemToPs(item, el, false);
                    if (ok) rerender();
                }
            });
        });
        host.querySelectorAll('[data-' + prefix + '-res-save]').forEach(function (el) {
            el.addEventListener('click', function () {
                var item = results[Number(el.getAttribute('data-' + prefix + '-res-save'))];
                if (item && api().saveImageFile) api().saveImageFile(item.dataUrl);
            });
        });
    }

    function openQuickPresetPicker(onPick) {
        var presets = (store() && store().allPresets) ? store().allPresets() : [];
        if (!presets.length) { toast('暂无可用预设'); return; }
        var rootModal = document.getElementById('modalRoot');
        if (!rootModal) return;
        rootModal.innerHTML =
            '<div class="wx-modal-mask" id="wfPresetMask">' +
                '<div class="wx-modal-card" style="max-height:76vh;display:flex;flex-direction:column;">' +
                    '<div class="wx-card-head" style="margin-bottom:8px;">' +
                        '<span class="wx-card-title">选择提示词预设</span>' +
                        '<span class="wx-wf-link" id="wfPresetClose" role="button">关闭</span>' +
                    '</div>' +
                    '<div style="overflow-y:auto;flex:1;display:flex;flex-direction:column;gap:6px;">' +
                        presets.slice(0, 60).map(function (p) {
                            return '<div class="wx-wf-preset-opt" data-wf-pid="' + esc(p.id) + '" role="button">' +
                                '<div class="wx-wf-preset-opt-name">' + esc(p.name) + ' <span>' + esc(p.category || '') + '</span></div>' +
                                '<div class="wx-wf-preset-opt-txt">' + esc(p.prompt) + '</div>' +
                            '</div>';
                        }).join('') +
                    '</div>' +
                '</div>' +
            '</div>';
        var close = function () { rootModal.innerHTML = ''; };
        var mask = rootModal.querySelector('#wfPresetMask');
        var btnClose = rootModal.querySelector('#wfPresetClose');
        if (btnClose) btnClose.addEventListener('click', close);
        if (mask) mask.addEventListener('click', function (e) { if (e.target === mask) close(); });
        rootModal.querySelectorAll('[data-wf-pid]').forEach(function (el) {
            el.addEventListener('click', function () {
                var found = store().findPreset(el.getAttribute('data-wf-pid'));
                close();
                if (found && onPick) onPick(found);
            });
        });
    }

    /* ============================================================
     *  PART 1: RunningHub 云端 AI 应用工作台
     * ============================================================ */

    function getRhRegionCtx() {
        var cfg = store().readRhConfig();
        var isIntl = cfg.region === 'international';
        return {
            cfg: cfg,
            isIntl: isIntl,
            apiKey: isIntl ? cfg.intlApiKey : cfg.cnApiKey,
            apps: isIntl ? cfg.intlSavedApps : cfg.cnSavedApps,
            activeId: isIntl ? cfg.intlActiveWebappId : cfg.cnActiveWebappId,
            regionInfo: rhSvc().getRegionInfo(cfg.region)
        };
    }

    async function refreshRhAccount(silent) {
        var ctx = getRhRegionCtx();
        if (!ctx.apiKey) {
            rhState.account = null;
            if (!silent) toast('请先填写当前区域的 RunningHub API Key');
            return;
        }
        rhState.accountLoading = true;
        renderRunningHubPage();
        try {
            rhState.account = await rhSvc().fetchAccountStatus({ region: ctx.cfg.region, apiKey: ctx.apiKey });
            if (!silent) toast('已刷新 RunningHub 账户余额');
        } catch (err) {
            if (!silent) toast(err && err.message ? err.message : '余额查询失败');
            log('warn', 'RunningHub', '余额查询失败', err && err.message);
        } finally {
            rhState.accountLoading = false;
            renderRunningHubPage();
        }
    }

    async function parseAndSelectRhApp(rawInput, saveToList) {
        var ctx = getRhRegionCtx();
        var appId = rhSvc().extractWebappId(rawInput);
        if (!appId) { toast('请输入有效的 RunningHub 应用 ID 或链接'); return; }
        if (!ctx.apiKey) { toast('请先填写 RunningHub API Key'); return; }
        rhState.parsing = true;
        renderRunningHubPage();
        try {
            var parsed = await rhSvc().parseApp({ region: ctx.cfg.region, apiKey: ctx.apiKey, webappId: appId });
            rhState.parsedApp = parsed;
            rhState.slotData = {};
            rhState.paramValues = {};
            parsed.inputs.forEach(function (inp) {
                if (inp.kind !== 'image') rhState.paramValues[inp.key] = inp.fieldValue;
            });

            // 更新保存列表中的名称与封面，并设为当前激活应用
            var apps = ctx.apps.slice();
            var idx = apps.findIndex(function (a) { return String(a.webappId) === appId; });
            var entry = { webappId: appId, name: parsed.name, coverUrl: parsed.coverUrl || '' };
            if (idx >= 0) apps[idx] = Object.assign({}, apps[idx], entry);
            else if (saveToList !== false) apps.unshift(entry);

            var patch = ctx.isIntl
                ? { intlSavedApps: apps, intlActiveWebappId: appId }
                : { cnSavedApps: apps, cnActiveWebappId: appId };
            store().saveRhConfig(patch);
            toast('解析成功：' + parsed.name + '（' + parsed.inputs.length + ' 项参数）');
            log('ok', 'RunningHub', '应用解析成功：' + parsed.name, 'webappId=' + appId);
        } catch (err) {
            toast(err && err.message ? err.message : '解析应用失败');
            log('error', 'RunningHub', '应用解析失败', err && err.message);
        } finally {
            rhState.parsing = false;
            renderRunningHubPage();
        }
    }

    async function runRunningHubTask() {
        if (rhState.running) {
            if (rhState.abortCtrl) rhState.abortCtrl.abort();
            return;
        }
        var ctx = getRhRegionCtx();
        if (!ctx.apiKey) { toast('请先配置 RunningHub API Key'); return; }
        if (!rhState.parsedApp) { toast('请先点击「解析」加载应用参数'); return; }

        var imageInputs = rhState.parsedApp.inputs.filter(function (i) { return i.kind === 'image'; });
        var uploads = [];
        var nodeInfoList = [];

        for (var i = 0; i < rhState.parsedApp.inputs.length; i++) {
            var inp = rhState.parsedApp.inputs[i];
            if (inp.kind === 'image') {
                var slot = rhState.slotData[inp.key];
                if (slot && slot.dataUrl) {
                    uploads.push({
                        nodeId: inp.nodeId,
                        fieldName: inp.fieldName,
                        dataUrl: slot.dataUrl,
                        fileName: slot.name || ('rh_' + inp.nodeId + '.png')
                    });
                    nodeInfoList.push({ nodeId: inp.nodeId, fieldName: inp.fieldName, fieldValue: '' });
                } else if (inp.fieldValue) {
                    nodeInfoList.push({ nodeId: inp.nodeId, fieldName: inp.fieldName, fieldValue: String(inp.fieldValue) });
                } else {
                    toast('请先为图像槽位「' + inp.label + '」获取或选择图片');
                    return;
                }
            } else {
                var val = rhState.paramValues[inp.key] !== undefined ? rhState.paramValues[inp.key] : inp.fieldValue;
                var ni = { nodeId: inp.nodeId, fieldName: inp.fieldName, fieldValue: val != null ? String(val) : '' };
                if (inp.kind === 'select' && inp.rawFieldData !== undefined && inp.rawFieldData !== null && inp.rawFieldData !== '') {
                    ni.fieldData = inp.rawFieldData;
                }
                nodeInfoList.push(ni);
            }
        }

        // 记录首个 PS 槽位上下文用于一键精准回贴
        var psCtx = null;
        for (var s = 0; s < imageInputs.length; s++) {
            var sd = rhState.slotData[imageInputs[s].key];
            if (sd && sd.documentId && sd.bounds) {
                psCtx = { documentId: sd.documentId, bounds: sd.bounds };
                break;
            }
        }
        rhState.lastPsCtx = psCtx;

        rhState.running = true;
        rhState.abortCtrl = typeof AbortController === 'function' ? new AbortController() : null;
        rhState.startedAt = Date.now();
        rhState.progressText = '正在准备提交…';
        rhState.progressPct = null;
        if (rhState.timerId) clearInterval(rhState.timerId);
        rhState.timerId = setInterval(updateRhProgressDom, 300);
        renderRunningHubPage();

        try {
            var res = await rhSvc().runAiApp({
                region: ctx.cfg.region,
                apiKey: ctx.apiKey,
                webappId: rhState.parsedApp.appId,
                nodeInfoList: nodeInfoList,
                uploads: uploads,
                instanceType: ctx.cfg.instanceType,
                signal: rhState.abortCtrl ? rhState.abortCtrl.signal : null,
                onProgress: function (p) {
                    rhState.progressText = (p && p.detail) || '运行中…';
                    rhState.progressPct = (p && typeof p.percent === 'number') ? p.percent : null;
                    updateRhProgressDom();
                }
            });
            var recorded = await recordAndMaybePlaceOutputs(res.images || [], {
                prefix: 'rh',
                channel: 'runninghub',
                channelTitle: 'RunningHub',
                modelName: rhState.parsedApp.name,
                prompt: rhState.parsedApp.name,
                psCtx: psCtx,
                autoPlace: ctx.cfg.autoPlace
            });
            rhState.results = recorded.concat(rhState.results).slice(0, 12);
            var elapsed = ((Date.now() - rhState.startedAt) / 1000).toFixed(1);
            toast('RunningHub 生成完成（' + recorded.length + ' 张 · ' + elapsed + 's）');
            log('ok', 'RunningHub', rhState.parsedApp.name + ' 生成完成', recorded.length + ' 张，耗时 ' + elapsed + 's');
            refreshRhAccount(true);
        } catch (err) {
            if (err && (err.aborted || err.name === 'AbortError')) {
                toast('已取消 RunningHub 任务');
                log('warn', 'RunningHub', '用户取消任务');
            } else {
                var msg = err && err.message ? err.message : String(err);
                toast('RunningHub 失败：' + msg);
                log('error', 'RunningHub', '任务失败', msg);
            }
        } finally {
            rhState.running = false;
            rhState.abortCtrl = null;
            if (rhState.timerId) { clearInterval(rhState.timerId); rhState.timerId = null; }
            renderRunningHubPage();
        }
    }

    function updateRhProgressDom() {
        var bar = document.getElementById('rhProgFill');
        var txt = document.getElementById('rhProgText');
        var sec = document.getElementById('rhProgSec');
        if (txt) txt.textContent = rhState.progressText || '运行中…';
        if (sec && rhState.startedAt) sec.textContent = ((Date.now() - rhState.startedAt) / 1000).toFixed(1) + 's';
        if (bar) {
            if (rhState.progressPct != null) {
                bar.classList.remove('is-indeterminate');
                bar.style.width = Math.max(4, Math.min(100, rhState.progressPct)) + '%';
            } else {
                bar.classList.add('is-indeterminate');
                bar.style.width = '45%';
            }
        }
    }

    function renderRunningHubPage() {
        var host = document.getElementById('page-runninghub');
        if (!host) return;
        var ctx = getRhRegionCtx();
        var cfg = ctx.cfg;
        var acc = rhState.account;
        var balText = rhState.accountLoading
            ? '查询中…'
            : (acc ? ('RH币 ' + (acc.remainCoins || '0') + (acc.remainMoney ? (' · ¥' + acc.remainMoney) : '')) : '查余额');

        var appOptionsHtml = ctx.apps.map(function (a) {
            var lbl = a.name ? (a.name + ' (' + a.webappId.slice(-6) + ')') : ('应用 #' + a.webappId);
            return '<option value="' + esc(a.webappId) + '"' + (String(a.webappId) === String(ctx.activeId) ? ' selected' : '') + '>' + esc(lbl) + '</option>';
        }).join('');

        var presetKey = (ctx.isIntl ? 'intl:' : 'cn:') + (rhState.parsedApp ? rhState.parsedApp.appId : ctx.activeId);
        var savedPresets = Array.isArray(cfg.appPresets[presetKey]) ? cfg.appPresets[presetKey] : [];

        var appBodyHtml = '';
        if (rhState.parsedApp) {
            var imgInputs = rhState.parsedApp.inputs.filter(function (i) { return i.kind === 'image'; });
            var paramInputs = rhState.parsedApp.inputs.filter(function (i) { return i.kind !== 'image'; });
            appBodyHtml =
                '<div class="wx-card wx-wf-card">' +
                    '<div class="wx-card-head">' +
                        '<span class="wx-card-title" title="' + esc(rhState.parsedApp.name) + '">' + esc(rhState.parsedApp.name) + '</span>' +
                        '<span class="wx-wf-link" id="rhBtnSavePreset" role="button">+ 存参数预设</span>' +
                    '</div>' +
                    (savedPresets.length ? (
                        '<div class="wx-wf-chip-bar">' +
                            savedPresets.map(function (pr, idx) {
                                return '<span class="wx-wf-chip" data-rh-load-preset="' + idx + '" role="button">' +
                                    esc(pr.name) +
                                    '<em class="wx-wf-chip-del" data-rh-del-preset="' + idx + '" title="删除预设">×</em>' +
                                '</span>';
                            }).join('') +
                        '</div>'
                    ) : '') +
                    (imgInputs.length ? (
                        '<div class="wx-wf-section-lbl">图像 / 遮罩槽位 (' + imgInputs.length + ')</div>' +
                        '<div class="wx-wf-slot-list">' +
                            imgInputs.map(function (s) { return renderSlotRowHtml(s, rhState.slotData[s.key], 'rh'); }).join('') +
                        '</div>'
                    ) : '') +
                    (paramInputs.length ? (
                        '<div class="wx-wf-section-lbl">应用参数 (' + paramInputs.length + ')</div>' +
                        '<div class="wx-wf-param-list">' +
                            paramInputs.map(function (f) { return renderParamFieldHtml(f, rhState.paramValues[f.key], 'rh'); }).join('') +
                        '</div>'
                    ) : '<div class="wx-wf-empty-tip">该应用无额外文本/数值参数，配好图像即可直接运行。</div>') +
                '</div>';
        } else {
            appBodyHtml =
                '<div class="wx-card wx-wf-card">' +
                    '<div class="wx-wf-empty-tip">' +
                        (rhState.parsing
                            ? '正在解析 RunningHub 应用节点结构…'
                            : '从上方选择应用或粘贴 RunningHub 链接/ID，点击「解析」即可自动生成图像槽位与参数表单。') +
                    '</div>' +
                '</div>';
        }

        host.innerHTML =
            '<div class="wx-card wx-wf-card">' +
                '<div class="wx-wf-top-row">' +
                    '<div class="wx-wf-seg">' +
                        '<div class="wx-wf-seg-btn' + (!ctx.isIntl ? ' is-active' : '') + '" data-rh-region="domestic" role="button">国内区</div>' +
                        '<div class="wx-wf-seg-btn' + (ctx.isIntl ? ' is-active' : '') + '" data-rh-region="international" role="button">国际区</div>' +
                    '</div>' +
                    '<div class="wx-wf-top-right">' +
                        '<div class="wx-wf-pill" id="rhBtnBalance" role="button" title="点击刷新账户余额">' + esc(balText) + '</div>' +
                        '<div class="wx-wf-pill' + (cfg.instanceType === 'plus' ? ' is-active' : '') + '" id="rhBtnTier" role="button" title="切换 24G 标准 / 48G Plus 显存算力">' + (cfg.instanceType === 'plus' ? '48G Plus' : '24G 标准') + '</div>' +
                    '</div>' +
                '</div>' +
                (function () {
                    var savedKey = String(ctx.apiKey || '');
                    var maskKey = savedKey
                        ? (savedKey.length > 10 ? (savedKey.slice(0, 4) + '••••' + savedKey.slice(-4)) : '已保存')
                        : '';
                    if (savedKey && !rhState.keyEditing) {
                        return '<div class="wx-wf-key-bar is-saved">' +
                            '<div class="wx-wf-key-saved" title="Key 只保存在本机，不会上传">' +
                                '<span class="wx-wf-key-saved-dot"></span>' +
                                '<span>' + (ctx.isIntl ? '国际区' : '国内区') + ' Key 已保存 · ' + esc(maskKey) + '</span>' +
                            '</div>' +
                            '<div class="wx-wf-mini-btn" id="rhBtnEditKey" role="button">修改</div>' +
                            '<div class="wx-wf-mini-btn is-danger" id="rhBtnResetKey" role="button" title="清除本机保存的该区域 Key">重置</div>' +
                            '<div class="wx-wf-mini-btn" id="rhBtnOpenSite" role="button">官网</div>' +
                        '</div>';
                    }
                    return '<div class="wx-wf-key-bar">' +
                        '<input class="wx-wf-input" type="password" id="rhQuickKeyInput" placeholder="填入 RunningHub ' + (ctx.isIntl ? '国际区' : '国内区') + ' API Key">' +
                        '<div class="wx-wf-mini-btn is-primary" id="rhQuickKeySave" role="button">保存 Key</div>' +
                        (savedKey ? '<div class="wx-wf-mini-btn" id="rhBtnCancelKey" role="button">取消</div>' : '') +
                        '<div class="wx-wf-mini-btn" id="rhBtnOpenSite" role="button">官网</div>' +
                    '</div>';
                })() +
                '<div class="wx-wf-app-row">' +
                    '<select class="wx-wf-select" id="rhAppSelect">' +
                        (appOptionsHtml || '<option value="">暂无已保存应用</option>') +
                    '</select>' +
                    '<div class="wx-wf-mini-btn is-primary" id="rhBtnParseSelected" role="button">' + (rhState.parsing ? '解析中' : '解析') + '</div>' +
                    '<div class="wx-wf-mini-btn is-danger" id="rhBtnDelApp" role="button" title="移除当前应用">删</div>' +
                '</div>' +
                '<div class="wx-wf-app-row" style="margin-top:6px;">' +
                    '<input class="wx-wf-input" type="text" id="rhAddAppInput" placeholder="粘贴 RunningHub 应用链接或 WebApp ID…">' +
                    '<div class="wx-wf-mini-btn" id="rhBtnAddParse" role="button">解析添加</div>' +
                '</div>' +
            '</div>' +

            appBodyHtml +

            '<div class="wx-card wx-wf-card">' +
                (rhState.running ? (
                    '<div class="wx-wf-prog-box">' +
                        '<div class="wx-wf-prog-head">' +
                            '<span id="rhProgText">' + esc(rhState.progressText || '运行中…') + '</span>' +
                            '<span id="rhProgSec">' + (rhState.startedAt ? ((Date.now() - rhState.startedAt) / 1000).toFixed(1) + 's' : '0.0s') + '</span>' +
                        '</div>' +
                        '<div class="wx-wf-prog-track"><div class="wx-wf-prog-fill' + (rhState.progressPct == null ? ' is-indeterminate' : '') + '" id="rhProgFill" style="width:' + (rhState.progressPct != null ? rhState.progressPct : 45) + '%"></div></div>' +
                    '</div>'
                ) : '') +
                '<div class="wx-wf-run-row">' +
                    '<div class="wx-wf-run-btn' + (rhState.running ? ' is-stop' : '') + '" id="rhBtnRun" role="button">' +
                        (rhState.running ? '停止 RunningHub 任务' : '开始运行 RunningHub') +
                    '</div>' +
                '</div>' +
            '</div>' +

            renderResultsCardHtml(rhState.results, 'rh');

        // 绑定事件
        host.querySelectorAll('[data-rh-region]').forEach(function (el) {
            el.addEventListener('click', function () {
                var reg = el.getAttribute('data-rh-region');
                if (reg === cfg.region) return;
                store().saveRhConfig({ region: reg });
                rhState.parsedApp = null;
                rhState.keyEditing = false;
                rhState.account = null;
                rhState.slotData = {};
                rhState.paramValues = {};
                renderRunningHubPage();
            });
        });

        var btnBal = host.querySelector('#rhBtnBalance');
        if (btnBal) btnBal.addEventListener('click', function () { refreshRhAccount(false); });

        var btnTier = host.querySelector('#rhBtnTier');
        if (btnTier) {
            btnTier.addEventListener('click', function () {
                var next = cfg.instanceType === 'plus' ? 'default' : 'plus';
                store().saveRhConfig({ instanceType: next });
                toast('已切换 RunningHub 算力：' + (next === 'plus' ? '48G Plus' : '24G 标准'));
                renderRunningHubPage();
            });
        }

        var btnQuickKey = host.querySelector('#rhQuickKeySave');
        if (btnQuickKey) {
            btnQuickKey.addEventListener('click', function () {
                var val = String((host.querySelector('#rhQuickKeyInput') || {}).value || '').trim();
                if (!val) { toast('请先粘贴 API Key'); return; }
                store().saveRhConfig(ctx.isIntl ? { intlApiKey: val } : { cnApiKey: val });
                rhState.keyEditing = false;
                toast('已保存 RunningHub API Key');
                renderRunningHubPage();
                refreshRhAccount(true);
            });
        }
        var btnEditKey = host.querySelector('#rhBtnEditKey');
        if (btnEditKey) {
            btnEditKey.addEventListener('click', function () {
                rhState.keyEditing = true;
                renderRunningHubPage();
                var input = host.querySelector('#rhQuickKeyInput');
                if (input && input.focus) input.focus();
            });
        }
        var btnCancelKey = host.querySelector('#rhBtnCancelKey');
        if (btnCancelKey) {
            btnCancelKey.addEventListener('click', function () {
                rhState.keyEditing = false;
                renderRunningHubPage();
            });
        }
        var btnResetKey = host.querySelector('#rhBtnResetKey');
        if (btnResetKey) {
            btnResetKey.addEventListener('click', function () {
                store().saveRhConfig(ctx.isIntl ? { intlApiKey: '' } : { cnApiKey: '' });
                rhState.keyEditing = false;
                rhState.account = null;
                toast('已清除本机保存的 RunningHub ' + (ctx.isIntl ? '国际区' : '国内区') + ' API Key');
                renderRunningHubPage();
            });
        }
        var btnSite = host.querySelector('#rhBtnOpenSite');
        if (btnSite) btnSite.addEventListener('click', function () { openExternalUrl(ctx.regionInfo.websiteUrl); });

        var selApp = host.querySelector('#rhAppSelect');
        if (selApp) {
            selApp.addEventListener('change', function () {
                var nextId = selApp.value;
                store().saveRhConfig(ctx.isIntl ? { intlActiveWebappId: nextId } : { cnActiveWebappId: nextId });
                rhState.parsedApp = null;
                renderRunningHubPage();
            });
        }
        var btnParseSel = host.querySelector('#rhBtnParseSelected');
        if (btnParseSel) {
            btnParseSel.addEventListener('click', function () {
                var cur = (host.querySelector('#rhAppSelect') || {}).value || ctx.activeId;
                parseAndSelectRhApp(cur, false);
            });
        }
        var btnAddParse = host.querySelector('#rhBtnAddParse');
        if (btnAddParse) {
            btnAddParse.addEventListener('click', function () {
                var raw = String((host.querySelector('#rhAddAppInput') || {}).value || '').trim();
                parseAndSelectRhApp(raw, true);
            });
        }
        var btnDelApp = host.querySelector('#rhBtnDelApp');
        if (btnDelApp) {
            btnDelApp.addEventListener('click', function () {
                var cur = (host.querySelector('#rhAppSelect') || {}).value;
                if (!cur) return;
                var nextApps = ctx.apps.filter(function (a) { return String(a.webappId) !== String(cur); });
                var nextActive = nextApps[0] ? nextApps[0].webappId : '';
                store().saveRhConfig(ctx.isIntl
                    ? { intlSavedApps: nextApps, intlActiveWebappId: nextActive }
                    : { cnSavedApps: nextApps, cnActiveWebappId: nextActive });
                if (rhState.parsedApp && rhState.parsedApp.appId === cur) rhState.parsedApp = null;
                toast('已移除应用 #' + cur.slice(-6));
                renderRunningHubPage();
            });
        }

        // 参数预设保存 / 套用 / 删除
        var btnSavePreset = host.querySelector('#rhBtnSavePreset');
        if (btnSavePreset && rhState.parsedApp) {
            btnSavePreset.addEventListener('click', function () {
                var curCfg = store().readRhConfig();
                var list = Array.isArray(curCfg.appPresets[presetKey]) ? curCfg.appPresets[presetKey].slice() : [];
                var name = '预设 ' + (list.length + 1);
                list.unshift({ name: name, values: Object.assign({}, rhState.paramValues) });
                curCfg.appPresets[presetKey] = list.slice(0, 12);
                store().saveRhConfig({ appPresets: curCfg.appPresets });
                toast('已保存当前应用参数为「' + name + '」');
                renderRunningHubPage();
            });
        }
        host.querySelectorAll('[data-rh-del-preset]').forEach(function (el) {
            el.addEventListener('click', function (e) {
                e.stopPropagation();
                var idx = Number(el.getAttribute('data-rh-del-preset'));
                var curCfg = store().readRhConfig();
                var list = Array.isArray(curCfg.appPresets[presetKey]) ? curCfg.appPresets[presetKey].slice() : [];
                list.splice(idx, 1);
                curCfg.appPresets[presetKey] = list;
                store().saveRhConfig({ appPresets: curCfg.appPresets });
                renderRunningHubPage();
            });
        });
        host.querySelectorAll('[data-rh-load-preset]').forEach(function (el) {
            el.addEventListener('click', function () {
                var idx = Number(el.getAttribute('data-rh-load-preset'));
                var pr = savedPresets[idx];
                if (pr && pr.values) {
                    rhState.paramValues = Object.assign({}, rhState.paramValues, pr.values);
                    toast('已套用参数预设：' + pr.name);
                    renderRunningHubPage();
                }
            });
        });

        // 图像槽位采集
        host.querySelectorAll('[data-rh-cap]').forEach(function (el) {
            el.addEventListener('click', async function () {
                var act = el.getAttribute('data-rh-cap');
                var key = el.getAttribute('data-slot');
                if (act === 'clear') {
                    delete rhState.slotData[key];
                    renderRunningHubPage();
                    return;
                }
                try {
                    if (act === 'file') {
                        var picked = await pickLocalImageFile();
                        if (picked && picked.dataUrl) {
                            rhState.slotData[key] = { dataUrl: picked.dataUrl, name: picked.name, sourceLabel: '本地文件' };
                            renderRunningHubPage();
                        }
                    } else {
                        var cap = await capturePsForSlot(act, cfg.longEdgeMax);
                        rhState.slotData[key] = cap;
                        toast('已从 PS 采集：' + cap.sourceLabel);
                        renderRunningHubPage();
                    }
                } catch (err) {
                    toast(err && err.message ? err.message : '图像获取失败');
                }
            });
        });

        // 动态参数同步
        host.querySelectorAll('[data-rh-param]').forEach(function (el) {
            var evName = el.tagName === 'SELECT' ? 'change' : 'input';
            el.addEventListener(evName, function () {
                var k = el.getAttribute('data-rh-param');
                var nt = el.getAttribute('data-num-type');
                if (nt === 'int') rhState.paramValues[k] = parseInt(el.value, 10) || 0;
                else if (nt === 'float') rhState.paramValues[k] = parseFloat(el.value) || 0;
                else rhState.paramValues[k] = el.value;
            });
        });
        host.querySelectorAll('[data-rh-bool]').forEach(function (el) {
            el.addEventListener('click', function () {
                var k = el.getAttribute('data-rh-bool');
                var next = !el.classList.contains('is-on');
                el.classList.toggle('is-on', next);
                rhState.paramValues[k] = next;
            });
        });
        host.querySelectorAll('[data-rh-pick-preset]').forEach(function (el) {
            el.addEventListener('click', function () {
                var k = el.getAttribute('data-rh-pick-preset');
                openQuickPresetPicker(function (preset) {
                    rhState.paramValues[k] = preset.prompt;
                    toast('已填入预设：' + preset.name);
                    renderRunningHubPage();
                });
            });
        });

        var btnRun = host.querySelector('#rhBtnRun');
        if (btnRun) btnRun.addEventListener('click', runRunningHubTask);

        bindResultsActions(host, rhState.results, 'rh', renderRunningHubPage);
    }

    /* ============================================================
     *  PART 2: ComfyUI 双模工作台（原生 API JSON + SDPPP 实时同步）
     * ============================================================ */

    function hydrateSavedApiWorkflow(wfObj) {
        if (!wfObj || !wfObj.promptGraph) {
            comfyState.activeParsedApi = null;
            return;
        }
        var parsed = comfySvc().parseApiWorkflow(wfObj.promptGraph, comfyState.objectInfo);
        if (!parsed.ok) {
            comfyState.activeParsedApi = null;
            return;
        }
        comfyState.activeParsedApi = Object.assign({ id: wfObj.id, name: wfObj.name }, parsed);
        comfyState.paramValues = {};
        parsed.paramFields.forEach(function (f) {
            comfyState.paramValues[f.fieldKey] = f.value;
        });
    }

    function syncSdpppFormFromBridge() {
        var bridge = comfySvc().sdppp;
        comfyState.sdpppConnected = bridge.isConnected();
        comfyState.sdpppInstances = bridge.listInstances();
        comfyState.sdpppForm = bridge.extractWidgetForm();
        if (comfyState.sdpppForm) {
            comfyState.sdpppForm.paramFields.forEach(function (f) {
                if (comfyState.paramValues[f.fieldKey] === undefined) {
                    comfyState.paramValues[f.fieldKey] = f.value;
                }
            });
        }
    }

    async function connectComfyServer(silent) {
        var cfg = store().readComfyConfig();
        var baseUrl = comfySvc().normalizeBaseUrl(cfg.baseUrl);
        comfyState.connecting = true;
        renderComfyUIPage();
        try {
            var stats = await comfySvc().getSystemStats(baseUrl);
            comfyState.online = true;
            comfyState.stats = stats;
            comfyState.queue = await comfySvc().getQueue(baseUrl).catch(function () { return { running: 0, pending: 0 }; });
            comfyState.serverWorkflows = await comfySvc().listUserWorkflows(baseUrl).catch(function () { return []; });
            comfyState.objectInfo = await comfySvc().getObjectInfo(baseUrl).catch(function () { return null; });

            if (cfg.mode === 'sdppp') {
                try {
                    comfySvc().sdppp.setOnStoresUpdated(function () {
                        syncSdpppFormFromBridge();
                        renderComfyUIPage();
                    });
                    await comfySvc().sdppp.connect(baseUrl);
                    syncSdpppFormFromBridge();
                    comfyState.sdpppWorkflows = await comfySvc().sdppp.listWorkflows().catch(function () { return []; });
                    if (!silent) toast('ComfyUI + SDPPP 实时同步已连接');
                } catch (sdErr) {
                    comfyState.sdpppConnected = false;
                    comfyState.sdpppForm = null;
                    if (!silent) toast('ComfyUI 已在线，但未连上 SDPPP：' + (sdErr && sdErr.message ? sdErr.message : sdErr));
                    log('warn', 'ComfyUI', 'SDPPP 连接未就绪（可切原生 API 模式）', sdErr && sdErr.message);
                }
            } else {
                // 重新解析已激活的 API 工作流以补充 object_info 下拉选项
                var activeWf = cfg.savedWorkflows.find(function (w) { return w.id === cfg.activeWorkflowId; }) || cfg.savedWorkflows[0];
                if (activeWf) hydrateSavedApiWorkflow(activeWf);
                if (!silent) toast('ComfyUI 已连接（' + (stats.gpuName || '就绪') + '）');
            }
            log('ok', 'ComfyUI', '连接成功 ' + baseUrl, (stats.gpuName || '') + ' ' + (stats.version || ''));
        } catch (err) {
            comfyState.online = false;
            comfyState.stats = null;
            comfyState.sdpppConnected = false;
            if (!silent) toast(err && err.message ? err.message : '无法连接 ComfyUI，请检查地址与端口');
            log('error', 'ComfyUI', '连接失败 ' + baseUrl, err && err.message);
        } finally {
            comfyState.connecting = false;
            renderComfyUIPage();
        }
    }

    async function importComfyApiJson() {
        var picked = await pickLocalJsonFile();
        if (!picked || !picked.text) return;
        var parsed = comfySvc().parseApiWorkflow(picked.text, comfyState.objectInfo);
        if (!parsed.ok) {
            toast(parsed.error || '工作流解析失败');
            log('warn', 'ComfyUI', '导入 JSON 失败', parsed.error);
            return;
        }
        var cfg = store().readComfyConfig();
        var cleanName = String(picked.name || 'ComfyUI 工作流').replace(/\.json$/i, '');
        var wfId = 'wf_' + Date.now().toString(36);
        var record = {
            id: wfId,
            name: cleanName,
            promptGraph: parsed.promptGraph,
            savedAt: Date.now()
        };
        var nextList = [record].concat(cfg.savedWorkflows.filter(function (w) { return w.name !== cleanName; })).slice(0, 30);
        store().saveComfyConfig({ savedWorkflows: nextList, activeWorkflowId: wfId, mode: 'api' });
        comfyState.slotData = {};
        hydrateSavedApiWorkflow(record);
        toast('已导入工作流：' + cleanName + '（' + parsed.imageSlots.length + ' 图槽 · ' + parsed.paramFields.length + ' 参数）');
        renderComfyUIPage();
    }

    function updateComfyProgressDom() {
        var bar = document.getElementById('comfyProgFill');
        var txt = document.getElementById('comfyProgText');
        var sec = document.getElementById('comfyProgSec');
        if (txt) txt.textContent = comfyState.progressText || '执行中…';
        if (sec && comfyState.startedAt) sec.textContent = ((Date.now() - comfyState.startedAt) / 1000).toFixed(1) + 's';
        if (bar) {
            if (comfyState.progressPct != null) {
                bar.classList.remove('is-indeterminate');
                bar.style.width = Math.max(4, Math.min(100, comfyState.progressPct)) + '%';
            } else {
                bar.classList.add('is-indeterminate');
                bar.style.width = '45%';
            }
        }
    }

    async function runComfyTask() {
        var cfg = store().readComfyConfig();
        var baseUrl = comfySvc().normalizeBaseUrl(cfg.baseUrl);
        if (comfyState.running) {
            if (comfyState.abortCtrl) comfyState.abortCtrl.abort();
            comfySvc().interrupt(baseUrl).catch(function () {});
            return;
        }

        var isSdppp = cfg.mode === 'sdppp';
        if (isSdppp) {
            if (!comfyState.sdpppConnected || !comfyState.sdpppForm) {
                toast('请先连接 SDPPP 并同步 ComfyUI 工作流表单');
                return;
            }
        } else {
            if (!comfyState.activeParsedApi) {
                toast('请先导入或选择一个 ComfyUI API JSON 工作流');
                return;
            }
        }

        var slots = isSdppp ? comfyState.sdpppForm.imageSlots : comfyState.activeParsedApi.imageSlots;
        var fields = isSdppp ? comfyState.sdpppForm.paramFields : comfyState.activeParsedApi.paramFields;
        var imageUploads = [];
        var psCtx = null;

        for (var i = 0; i < slots.length; i++) {
            var sl = slots[i];
            var sd = comfyState.slotData[sl.slotKey];
            if (sd && sd.dataUrl) {
                imageUploads.push({
                    nodeId: sl.nodeId,
                    inputName: sl.inputName,
                    widgetIndex: sl.widgetIndex,
                    dataUrl: sd.dataUrl,
                    fileName: sd.name || ('comfy_slot_' + i + '.png')
                });
                if (!psCtx && sd.documentId && sd.bounds) {
                    psCtx = { documentId: sd.documentId, bounds: sd.bounds };
                }
            }
        }
        comfyState.lastPsCtx = psCtx;

        comfyState.running = true;
        comfyState.abortCtrl = typeof AbortController === 'function' ? new AbortController() : null;
        comfyState.startedAt = Date.now();
        comfyState.progressText = '正在提交到 ComfyUI…';
        comfyState.progressPct = null;
        if (comfyState.timerId) clearInterval(comfyState.timerId);
        comfyState.timerId = setInterval(updateComfyProgressDom, 300);
        renderComfyUIPage();

        try {
            var res;
            var wfLabel = '';
            if (isSdppp) {
                wfLabel = (comfyState.sdpppForm.workflowPath || 'ComfyUI SDPPP').split('/').pop();
                var widgetValues = fields.map(function (f) {
                    var v = comfyState.paramValues[f.fieldKey] !== undefined ? comfyState.paramValues[f.fieldKey] : f.value;
                    if (f.isSeed && cfg.randomizeSeed) v = Math.floor(Math.random() * 900719925474000);
                    return { nodeID: Number(f.nodeId), widgetIndex: Number(f.widgetIndex), value: v };
                });
                res = await comfySvc().sdppp.runAndWait({
                    sid: comfyState.sdpppForm.sid,
                    imageUploads: imageUploads,
                    widgetValues: widgetValues,
                    signal: comfyState.abortCtrl ? comfyState.abortCtrl.signal : null,
                    onProgress: function (p) {
                        comfyState.progressText = (p && p.detail) || '执行中…';
                        comfyState.progressPct = (p && typeof p.percent === 'number') ? p.percent : null;
                        updateComfyProgressDom();
                    }
                });
            } else {
                wfLabel = comfyState.activeParsedApi.name || 'ComfyUI API';
                var overrides = fields.map(function (f) {
                    return {
                        nodeId: f.nodeId,
                        inputName: f.inputName,
                        isSeed: f.isSeed,
                        value: comfyState.paramValues[f.fieldKey] !== undefined ? comfyState.paramValues[f.fieldKey] : f.value
                    };
                });
                res = await comfySvc().runApiWorkflow({
                    baseUrl: baseUrl,
                    promptGraph: comfyState.activeParsedApi.promptGraph,
                    imageUploads: imageUploads,
                    paramOverrides: overrides,
                    randomizeSeed: cfg.randomizeSeed,
                    signal: comfyState.abortCtrl ? comfyState.abortCtrl.signal : null,
                    onProgress: function (p) {
                        comfyState.progressText = (p && p.detail) || '执行中…';
                        comfyState.progressPct = (p && typeof p.percent === 'number') ? p.percent : null;
                        updateComfyProgressDom();
                    }
                });
            }

            var recorded = await recordAndMaybePlaceOutputs(res.images || [], {
                prefix: 'comfy',
                channel: 'comfyui',
                channelTitle: 'ComfyUI',
                modelName: wfLabel,
                prompt: wfLabel,
                psCtx: psCtx,
                autoPlace: cfg.autoPlace
            });
            comfyState.results = recorded.concat(comfyState.results).slice(0, 12);
            var elapsed = ((Date.now() - comfyState.startedAt) / 1000).toFixed(1);
            toast('ComfyUI 生成完成（' + recorded.length + ' 张 · ' + elapsed + 's）');
            log('ok', 'ComfyUI', wfLabel + ' 生成完成', recorded.length + ' 张，耗时 ' + elapsed + 's');
        } catch (err) {
            if (err && (err.aborted || err.name === 'AbortError')) {
                toast('已中断 ComfyUI 任务');
                log('warn', 'ComfyUI', '用户中断执行');
            } else {
                var msg = err && err.message ? err.message : String(err);
                toast('ComfyUI 失败：' + msg);
                log('error', 'ComfyUI', '执行失败', msg);
            }
        } finally {
            comfyState.running = false;
            comfyState.abortCtrl = null;
            if (comfyState.timerId) { clearInterval(comfyState.timerId); comfyState.timerId = null; }
            comfySvc().getQueue(baseUrl).then(function (q) { comfyState.queue = q; }).catch(function () {});
            renderComfyUIPage();
        }
    }

    function renderComfyUIPage() {
        var host = document.getElementById('page-comfyui');
        if (!host) return;
        var cfg = store().readComfyConfig();
        var isSdppp = cfg.mode === 'sdppp';

        if (!isSdppp && !comfyState.activeParsedApi && cfg.savedWorkflows.length) {
            var foundWf = cfg.savedWorkflows.find(function (w) { return w.id === cfg.activeWorkflowId; }) || cfg.savedWorkflows[0];
            if (foundWf) hydrateSavedApiWorkflow(foundWf);
        }

        var st = comfyState.stats;
        var q = comfyState.queue;
        var gpuLine = st
            ? (esc(st.gpuName || 'ComfyUI') + (st.vramTotalGb ? (' · 显存 ' + st.vramUsedGb + '/' + st.vramTotalGb + 'G (' + st.vramUsedPct + '%)') : ''))
            : '未连接本地/远程 ComfyUI，请先启动后点击「连接」';

        var modePanelHtml = '';
        var activeSlots = [];
        var activeFields = [];

        if (isSdppp) {
            var instOpts = comfyState.sdpppInstances.map(function (ins) {
                var label = (ins.workflowPath ? ins.workflowPath.split('/').pop() : 'ComfyUI 页面') + ' (' + ins.nodeCount + '节点)';
                return '<option value="' + esc(ins.sid) + '">' + esc(label) + '</option>';
            }).join('');
            var wfOpts = comfyState.sdpppWorkflows.map(function (w) {
                return '<option value="' + esc(w.path) + '">' + esc(w.name) + '</option>';
            }).join('');
            modePanelHtml =
                '<div class="wx-card wx-wf-card">' +
                    '<div class="wx-card-head">' +
                        '<span class="wx-card-title">SDPPP 实时联动</span>' +
                        '<span class="wx-wf-tag ' + (comfyState.sdpppConnected ? 'is-ok' : '') + '">' + (comfyState.sdpppConnected ? '已连接' : '未连 SDPPP') + '</span>' +
                    '</div>' +
                    '<div class="wx-wf-app-row">' +
                        '<select class="wx-wf-select" id="comfySdpppInst">' + (instOpts || '<option value="">未检测到已打开的 ComfyUI 页面</option>') + '</select>' +
                        '<div class="wx-wf-mini-btn" id="comfyBtnSyncSdppp" role="button">刷新表单</div>' +
                    '</div>' +
                    (comfyState.sdpppWorkflows.length ? (
                        '<div class="wx-wf-app-row" style="margin-top:6px;">' +
                            '<select class="wx-wf-select" id="comfySdpppWfSel">' + wfOpts + '</select>' +
                            '<div class="wx-wf-mini-btn is-primary" id="comfyBtnOpenSdpppWf" role="button">打开</div>' +
                        '</div>'
                    ) : '') +
                    (!comfyState.sdpppConnected ? '<div class="wx-wf-empty-tip" style="margin-top:6px;">需本机 ComfyUI 已安装启用 <code>sd-ppp</code> 扩展并在浏览器打开 ComfyUI 页面；如未装 SDPPP，可切换左侧「原生 API JSON」零依赖直接跑。</div>' : '') +
                '</div>';
            if (comfyState.sdpppForm) {
                activeSlots = comfyState.sdpppForm.imageSlots || [];
                activeFields = comfyState.sdpppForm.paramFields || [];
            }
        } else {
            var wfListHtml = cfg.savedWorkflows.map(function (w) {
                return '<option value="' + esc(w.id) + '"' + (w.id === cfg.activeWorkflowId ? ' selected' : '') + '>' + esc(w.name) + '</option>';
            }).join('');
            modePanelHtml =
                '<div class="wx-card wx-wf-card">' +
                    '<div class="wx-card-head">' +
                        '<span class="wx-card-title">API JSON 工作流（免装扩展）</span>' +
                        '<div class="wx-wf-mini-btn is-primary" id="comfyBtnImportJson" role="button">+ 导入 JSON</div>' +
                    '</div>' +
                    '<div class="wx-wf-app-row">' +
                        '<select class="wx-wf-select" id="comfyApiWfSelect">' + (wfListHtml || '<option value="">尚未导入工作流 JSON</option>') + '</select>' +
                        (cfg.savedWorkflows.length ? '<div class="wx-wf-mini-btn is-danger" id="comfyBtnDelWf" role="button">删</div>' : '') +
                    '</div>' +
                    '<div class="wx-wf-param-row" style="margin-top:6px;">' +
                        '<span class="wx-wf-param-label">每次运行自动随机 Seed</span>' +
                        '<div class="wx-toggle' + (cfg.randomizeSeed ? ' is-on' : '') + '" id="comfyToggleRandSeed" role="switch"></div>' +
                    '</div>' +
                    (!cfg.savedWorkflows.length ? '<div class="wx-wf-empty-tip" style="margin-top:6px;">在 ComfyUI 中点击「工作流 → 导出 (API)」得到 JSON 后点击上方「导入 JSON」，即可自动生成选区图槽与参数表单。</div>' : '') +
                '</div>';
            if (comfyState.activeParsedApi) {
                activeSlots = comfyState.activeParsedApi.imageSlots || [];
                activeFields = comfyState.activeParsedApi.paramFields || [];
            }
        }

        var formHtml = '';
        if (activeSlots.length || activeFields.length) {
            formHtml =
                '<div class="wx-card wx-wf-card">' +
                    (activeSlots.length ? (
                        '<div class="wx-wf-section-lbl">图像 / 遮罩槽位 (' + activeSlots.length + ')</div>' +
                        '<div class="wx-wf-slot-list">' +
                            activeSlots.map(function (s) { return renderSlotRowHtml(s, comfyState.slotData[s.slotKey], 'comfy'); }).join('') +
                        '</div>'
                    ) : '') +
                    (activeFields.length ? (
                        '<div class="wx-wf-section-lbl">节点参数 (' + activeFields.length + ')</div>' +
                        '<div class="wx-wf-param-list">' +
                            activeFields.map(function (f) { return renderParamFieldHtml(f, comfyState.paramValues[f.fieldKey], 'comfy'); }).join('') +
                        '</div>'
                    ) : '') +
                '</div>';
        }

        host.innerHTML =
            '<div class="wx-card wx-wf-card">' +
                '<div class="wx-wf-top-row">' +
                    '<div class="wx-wf-seg">' +
                        '<div class="wx-wf-seg-btn' + (!isSdppp ? ' is-active' : '') + '" data-comfy-mode="api" role="button">原生 API JSON</div>' +
                        '<div class="wx-wf-seg-btn' + (isSdppp ? ' is-active' : '') + '" data-comfy-mode="sdppp" role="button">SDPPP 同步</div>' +
                    '</div>' +
                    '<div class="wx-wf-top-right">' +
                        '<div class="wx-wf-pill" id="comfyBtnOpenWeb" role="button" title="在浏览器中打开 ComfyUI">网页</div>' +
                    '</div>' +
                '</div>' +
                '<div class="wx-wf-app-row" style="margin-top:8px;">' +
                    '<input class="wx-wf-input" type="text" id="comfyUrlInput" value="' + esc(cfg.baseUrl) + '" placeholder="http://127.0.0.1:8188">' +
                    '<div class="wx-wf-mini-btn is-primary" id="comfyBtnConnect" role="button">' + (comfyState.connecting ? '连接中' : (comfyState.online ? '重连' : '连接')) + '</div>' +
                '</div>' +
                '<div class="wx-wf-status-row">' +
                    '<span class="wx-dot ' + (comfyState.online ? 'is-green' : '') + '"></span>' +
                    '<span class="wx-wf-status-txt" title="' + esc(gpuLine) + '">' + gpuLine + '</span>' +
                '</div>' +
                (comfyState.online ? (
                    '<div class="wx-wf-queue-row">' +
                        '<span class="wx-wf-queue-txt">队列：运行 ' + (q ? q.running : 0) + ' · 等待 ' + (q ? q.pending : 0) + '</span>' +
                        '<div class="wx-wf-queue-acts">' +
                            '<div class="wx-wf-mini-btn is-danger" id="comfyBtnInterrupt" role="button">中断</div>' +
                            '<div class="wx-wf-mini-btn" id="comfyBtnClearQ" role="button">清队列</div>' +
                        '</div>' +
                    '</div>'
                ) : '') +
            '</div>' +

            modePanelHtml +
            formHtml +

            '<div class="wx-card wx-wf-card">' +
                (comfyState.running ? (
                    '<div class="wx-wf-prog-box">' +
                        '<div class="wx-wf-prog-head">' +
                            '<span id="comfyProgText">' + esc(comfyState.progressText || '执行中…') + '</span>' +
                            '<span id="comfyProgSec">' + (comfyState.startedAt ? ((Date.now() - comfyState.startedAt) / 1000).toFixed(1) + 's' : '0.0s') + '</span>' +
                        '</div>' +
                        '<div class="wx-wf-prog-track"><div class="wx-wf-prog-fill' + (comfyState.progressPct == null ? ' is-indeterminate' : '') + '" id="comfyProgFill" style="width:' + (comfyState.progressPct != null ? comfyState.progressPct : 45) + '%"></div></div>' +
                    '</div>'
                ) : '') +
                '<div class="wx-wf-run-row">' +
                    '<div class="wx-wf-run-btn' + (comfyState.running ? ' is-stop' : '') + '" id="comfyBtnRun" role="button">' +
                        (comfyState.running ? '中断 ComfyUI 执行' : '运行 ComfyUI 工作流') +
                    '</div>' +
                '</div>' +
            '</div>' +

            renderResultsCardHtml(comfyState.results, 'comfy');

        // 绑定事件
        host.querySelectorAll('[data-comfy-mode]').forEach(function (el) {
            el.addEventListener('click', function () {
                var nextMode = el.getAttribute('data-comfy-mode');
                if (nextMode === cfg.mode) return;
                store().saveComfyConfig({ mode: nextMode });
                renderComfyUIPage();
                if (comfyState.online) connectComfyServer(true);
            });
        });

        var urlInput = host.querySelector('#comfyUrlInput');
        if (urlInput) {
            urlInput.addEventListener('change', function () {
                store().saveComfyConfig({ baseUrl: comfySvc().normalizeBaseUrl(urlInput.value) });
            });
        }
        var btnConn = host.querySelector('#comfyBtnConnect');
        if (btnConn) {
            btnConn.addEventListener('click', function () {
                if (urlInput) store().saveComfyConfig({ baseUrl: comfySvc().normalizeBaseUrl(urlInput.value) });
                connectComfyServer(false);
            });
        }
        var btnOpenWeb = host.querySelector('#comfyBtnOpenWeb');
        if (btnOpenWeb) {
            btnOpenWeb.addEventListener('click', function () {
                var curUrl = comfySvc().normalizeBaseUrl((urlInput && urlInput.value) || cfg.baseUrl);
                openExternalUrl(curUrl);
            });
        }
        var btnInt = host.querySelector('#comfyBtnInterrupt');
        if (btnInt) {
            btnInt.addEventListener('click', async function () {
                try {
                    await comfySvc().interrupt(cfg.baseUrl);
                    toast('已发送中断指令');
                } catch (err) { toast(err.message); }
            });
        }
        var btnClrQ = host.querySelector('#comfyBtnClearQ');
        if (btnClrQ) {
            btnClrQ.addEventListener('click', async function () {
                try {
                    await comfySvc().clearQueue(cfg.baseUrl);
                    comfyState.queue = await comfySvc().getQueue(cfg.baseUrl).catch(function () { return { running: 0, pending: 0 }; });
                    toast('已清空 ComfyUI 队列');
                    renderComfyUIPage();
                } catch (err) { toast(err.message); }
            });
        }

        // 原生 API 工作流事件
        var btnImp = host.querySelector('#comfyBtnImportJson');
        if (btnImp) btnImp.addEventListener('click', importComfyApiJson);

        var wfSel = host.querySelector('#comfyApiWfSelect');
        if (wfSel) {
            wfSel.addEventListener('change', function () {
                var wid = wfSel.value;
                store().saveComfyConfig({ activeWorkflowId: wid });
                var target = cfg.savedWorkflows.find(function (w) { return w.id === wid; });
                comfyState.slotData = {};
                hydrateSavedApiWorkflow(target);
                renderComfyUIPage();
            });
        }
        var btnDelWf = host.querySelector('#comfyBtnDelWf');
        if (btnDelWf) {
            btnDelWf.addEventListener('click', function () {
                var wid = (wfSel && wfSel.value) || cfg.activeWorkflowId;
                var next = cfg.savedWorkflows.filter(function (w) { return w.id !== wid; });
                var nextId = next[0] ? next[0].id : '';
                store().saveComfyConfig({ savedWorkflows: next, activeWorkflowId: nextId });
                comfyState.activeParsedApi = null;
                if (next[0]) hydrateSavedApiWorkflow(next[0]);
                toast('已删除工作流');
                renderComfyUIPage();
            });
        }
        var toggleSeed = host.querySelector('#comfyToggleRandSeed');
        if (toggleSeed) {
            toggleSeed.addEventListener('click', function () {
                var next = !cfg.randomizeSeed;
                store().saveComfyConfig({ randomizeSeed: next });
                renderComfyUIPage();
            });
        }

        // SDPPP 事件
        var sdInst = host.querySelector('#comfySdpppInst');
        if (sdInst) {
            sdInst.addEventListener('change', function () {
                comfySvc().sdppp.setTargetSid(sdInst.value);
                syncSdpppFormFromBridge();
                renderComfyUIPage();
            });
        }
        var btnSyncSd = host.querySelector('#comfyBtnSyncSdppp');
        if (btnSyncSd) {
            btnSyncSd.addEventListener('click', async function () {
                try {
                    if (!comfySvc().sdppp.isConnected()) {
                        await connectComfyServer(false);
                        return;
                    }
                    await comfySvc().sdppp.refreshInstances();
                    syncSdpppFormFromBridge();
                    comfyState.sdpppWorkflows = await comfySvc().sdppp.listWorkflows().catch(function () { return []; });
                    toast('已刷新 SDPPP 工作流表单');
                    renderComfyUIPage();
                } catch (err) { toast(err && err.message ? err.message : '刷新失败'); }
            });
        }
        var btnOpenSdWf = host.querySelector('#comfyBtnOpenSdpppWf');
        if (btnOpenSdWf) {
            btnOpenSdWf.addEventListener('click', async function () {
                var sel = host.querySelector('#comfySdpppWfSel');
                if (!sel || !sel.value) return;
                try {
                    await comfySvc().sdppp.openWorkflow(null, sel.value);
                    setTimeout(async function () {
                        await comfySvc().sdppp.refreshInstances().catch(function () {});
                        syncSdpppFormFromBridge();
                        renderComfyUIPage();
                    }, 600);
                    toast('已在 ComfyUI 中切换工作流：' + sel.value.split('/').pop());
                } catch (err) { toast(err && err.message ? err.message : '打开工作流失败'); }
            });
        }

        // 图像槽位采集
        host.querySelectorAll('[data-comfy-cap]').forEach(function (el) {
            el.addEventListener('click', async function () {
                var act = el.getAttribute('data-comfy-cap');
                var key = el.getAttribute('data-slot');
                if (act === 'clear') {
                    delete comfyState.slotData[key];
                    renderComfyUIPage();
                    return;
                }
                try {
                    if (act === 'file') {
                        var picked = await pickLocalImageFile();
                        if (picked && picked.dataUrl) {
                            comfyState.slotData[key] = { dataUrl: picked.dataUrl, name: picked.name, sourceLabel: '本地文件' };
                            renderComfyUIPage();
                        }
                    } else {
                        var cap = await capturePsForSlot(act, cfg.longEdgeMax);
                        comfyState.slotData[key] = cap;
                        toast('已从 PS 采集：' + cap.sourceLabel);
                        renderComfyUIPage();
                    }
                } catch (err) { toast(err && err.message ? err.message : '图像获取失败'); }
            });
        });

        // 参数同步
        host.querySelectorAll('[data-comfy-param]').forEach(function (el) {
            var evName = el.tagName === 'SELECT' ? 'change' : 'input';
            el.addEventListener(evName, function () {
                var k = el.getAttribute('data-comfy-param');
                var nt = el.getAttribute('data-num-type');
                if (nt === 'int') comfyState.paramValues[k] = parseInt(el.value, 10) || 0;
                else if (nt === 'float') comfyState.paramValues[k] = parseFloat(el.value) || 0;
                else comfyState.paramValues[k] = el.value;
            });
        });
        host.querySelectorAll('[data-comfy-bool]').forEach(function (el) {
            el.addEventListener('click', function () {
                var k = el.getAttribute('data-comfy-bool');
                var next = !el.classList.contains('is-on');
                el.classList.toggle('is-on', next);
                comfyState.paramValues[k] = next;
            });
        });
        host.querySelectorAll('[data-comfy-pick-preset]').forEach(function (el) {
            el.addEventListener('click', function () {
                var k = el.getAttribute('data-comfy-pick-preset');
                openQuickPresetPicker(function (preset) {
                    comfyState.paramValues[k] = preset.prompt;
                    toast('已填入预设：' + preset.name);
                    renderComfyUIPage();
                });
            });
        });

        var btnRun = host.querySelector('#comfyBtnRun');
        if (btnRun) btnRun.addEventListener('click', runComfyTask);

        bindResultsActions(host, comfyState.results, 'comfy', renderComfyUIPage);
    }

    /* ============================================================
     *  PART 3: 设置页注入（RunningHub + ComfyUI 集中配置卡）
     * ============================================================ */

    function renderWorkflowSettingsHtml() {
        var rh = store().readRhConfig();
        var cf = store().readComfyConfig();
        return '<div class="wx-card">' +
            '<div class="wx-card-head">' +
                '<span class="wx-card-title">RunningHub 云端工作流</span>' +
                '<span class="wx-wf-link" id="setGotoRh" role="button">打开工作台 →</span>' +
            '</div>' +
            '<div class="wx-field">' +
                '<span class="wx-field-label">国内区 API Key (www.runninghub.cn)</span>' +
                '<input class="wx-wf-input" type="password" id="setRhCnKey" value="' + esc(rh.cnApiKey) + '" placeholder="填入 RunningHub 国内区 Key">' +
            '</div>' +
            '<div class="wx-field">' +
                '<span class="wx-field-label">国际区 API Key (www.runninghub.ai)</span>' +
                '<input class="wx-wf-input" type="password" id="setRhIntlKey" value="' + esc(rh.intlApiKey) + '" placeholder="填入 RunningHub 国际区 Key（可选）">' +
            '</div>' +
            '<div class="wx-row-between">' +
                '<div class="wx-row-info"><span class="wx-row-title">生成完成后自动回贴 PS</span><span class="wx-row-sub">按采集选区自动回贴并加独立蒙版</span></div>' +
                '<div class="wx-toggle' + (rh.autoPlace ? ' is-on' : '') + '" id="setRhAutoPlace" role="switch"></div>' +
            '</div>' +
            '<div style="display:flex;justify-content:flex-end;margin-top:8px;">' +
                '<div class="wx-set-btn is-primary" id="setSaveRh" role="button">保存 RunningHub</div>' +
            '</div>' +
        '</div>' +

        '<div class="wx-card">' +
            '<div class="wx-card-head">' +
                '<span class="wx-card-title">ComfyUI 本地 / 云端工作流</span>' +
                '<span class="wx-wf-link" id="setGotoComfy" role="button">打开工作台 →</span>' +
            '</div>' +
            '<div class="wx-field">' +
                '<span class="wx-field-label">ComfyUI 服务地址</span>' +
                '<div class="wx-wf-app-row">' +
                    '<input class="wx-wf-input" type="text" id="setComfyUrl" value="' + esc(cf.baseUrl) + '" placeholder="http://127.0.0.1:8188">' +
                    '<div class="wx-set-btn" id="setTestComfy" role="button">测试</div>' +
                '</div>' +
            '</div>' +
            '<div class="wx-row-between">' +
                '<div class="wx-row-info"><span class="wx-row-title">生成完成后自动回贴 PS</span><span class="wx-row-sub">按采集选区自动回贴并加独立蒙版</span></div>' +
                '<div class="wx-toggle' + (cf.autoPlace ? ' is-on' : '') + '" id="setComfyAutoPlace" role="switch"></div>' +
            '</div>' +
            '<div style="display:flex;justify-content:flex-end;margin-top:8px;">' +
                '<div class="wx-set-btn is-primary" id="setSaveComfy" role="button">保存 ComfyUI</div>' +
            '</div>' +
        '</div>';
    }

    function bindWorkflowSettingsEvents(host) {
        var gotoRh = host.querySelector('#setGotoRh');
        if (gotoRh) gotoRh.addEventListener('click', function () { if (api().setPage) api().setPage('runninghub'); });
        var gotoCf = host.querySelector('#setGotoComfy');
        if (gotoCf) gotoCf.addEventListener('click', function () { if (api().setPage) api().setPage('comfyui'); });

        var rhAuto = host.querySelector('#setRhAutoPlace');
        if (rhAuto) {
            rhAuto.addEventListener('click', function () {
                var next = !rhAuto.classList.contains('is-on');
                rhAuto.classList.toggle('is-on', next);
                store().saveRhConfig({ autoPlace: next });
            });
        }
        var btnSaveRh = host.querySelector('#setSaveRh');
        if (btnSaveRh) {
            btnSaveRh.addEventListener('click', function () {
                var cnKey = String((host.querySelector('#setRhCnKey') || {}).value || '').trim();
                var intlKey = String((host.querySelector('#setRhIntlKey') || {}).value || '').trim();
                store().saveRhConfig({ cnApiKey: cnKey, intlApiKey: intlKey });
                toast('RunningHub 配置已保存');
            });
        }

        var cfAuto = host.querySelector('#setComfyAutoPlace');
        if (cfAuto) {
            cfAuto.addEventListener('click', function () {
                var next = !cfAuto.classList.contains('is-on');
                cfAuto.classList.toggle('is-on', next);
                store().saveComfyConfig({ autoPlace: next });
            });
        }
        var btnSaveCf = host.querySelector('#setSaveComfy');
        if (btnSaveCf) {
            btnSaveCf.addEventListener('click', function () {
                var url = comfySvc().normalizeBaseUrl((host.querySelector('#setComfyUrl') || {}).value);
                store().saveComfyConfig({ baseUrl: url });
                toast('ComfyUI 配置已保存');
            });
        }
        var btnTestCf = host.querySelector('#setTestComfy');
        if (btnTestCf) {
            btnTestCf.addEventListener('click', async function () {
                var url = comfySvc().normalizeBaseUrl((host.querySelector('#setComfyUrl') || {}).value);
                store().saveComfyConfig({ baseUrl: url });
                try {
                    var st = await comfySvc().getSystemStats(url);
                    toast('ComfyUI 连接正常：' + (st.gpuName || '在线') + (st.version ? (' v' + st.version) : ''));
                } catch (err) {
                    toast(err && err.message ? err.message : '连接失败');
                }
            });
        }
    }

    root.AuroraWorkflowPages = {
        renderRunningHubPage: renderRunningHubPage,
        renderComfyUIPage: renderComfyUIPage,
        renderWorkflowSettingsHtml: renderWorkflowSettingsHtml,
        bindWorkflowSettingsEvents: bindWorkflowSettingsEvents,
        connectComfyServer: connectComfyServer
    };
})(window);
