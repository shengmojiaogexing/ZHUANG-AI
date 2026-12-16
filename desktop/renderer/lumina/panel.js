/* ============================================================================
 * panel.js — 「快速」页 · Lumina 原版三段式工作台控制层
 *
 * 界面 DOM 与样式 1:1 取自 Lumina AI（index.html / css/app.css，已 #page-quick
 * 作用域隔离），本文件只负责把交互接到 Aurora 的既有能力上：
 *   · 预设引擎   → lumina/presets.js + lumina/nb3-presets-data.js（发布包内加密）
 *   · PS 桥接    → window.HuanmengPS / window.HuanmengPlace
 *   · 生图接口   → window.HuanmengImageGen / HuanmengProviderApi
 *   · 配置存储   → window.AuroraAppApi（复用「设置」页同一份配置）
 * ============================================================================ */
(function (root) {
    'use strict';

    var KEY_DRAFT = 'aurora_lumina_quick_draft_v1';
    var KEY_EXTRA = 'aurora_lumina_quick_extra_v1';
    var KEY_SYS = 'aurora_lumina_quick_sys_v1';
    var KEY_LAST_PRESET = 'aurora_lumina_quick_last_preset_v1';
    var PRESET_SYNC_KEY = 'aurora_lumina_presets_synced_v1';

    var S = {
        mounted: false,
        booted: false,
        activeCategory: 'bg',
        activePresetId: '',
        freehandDraft: '',
        forceTextView: false,
        referenceImages: [],
        context: { available: false, doc: null, bounds: null, hasSelection: false, docName: '' },
        result: null,
        busy: false,
        abort: null,
        batchCount: 2,
        lastPolishOriginal: null,
        polishBusy: false,
        polishAbort: null,
        beforeDataUrl: '',
        maskDataUrl: '',
        engineMoreOpen: false,
        chipsOpen: false,
        sysOpen: false
    };

    var CHANNEL_DEFS = [
        { id: 'momo', name: '墨墨API', aliasKey: 'momoLabel' },
        { id: 'newapi', name: 'New API', aliasKey: 'newApiLabel' },
        { id: 'google', name: 'AI Studio' },
        { id: 'grs', name: 'GRS 中转' },
        { id: 'vertex-ai', name: 'Vertex AI' },
        { id: 'momo', name: '墨墨API' },
        { id: 'google-flow', name: 'Flow 本地' }
    ];

    function $(name) { return document.getElementById('lq' + name); }

    function esc(text) {
        return String(text == null ? '' : text)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
    }

    function toast(msg, isError) {
        var el = $('Toast');
        if (!el) return;
        el.textContent = String(msg || '');
        el.classList.toggle('is-err', !!isError);
        el.hidden = false;
        clearTimeout(toast._t);
        toast._t = setTimeout(function () { el.hidden = true; }, isError ? 3600 : 2200);
    }

    function log(level, msg) {
        if (root.AuroraAppApi && typeof root.AuroraAppApi.log === 'function') {
            root.AuroraAppApi.log(level || 'info', '快速', msg);
        }
    }

    /* ---------------- 设置读写（与「设置」页共用同一份配置） ---------------- */

    function settings() {
        try {
            if (root.AuroraAppApi && typeof root.AuroraAppApi.getSettings === 'function') {
                return root.AuroraAppApi.getSettings() || {};
            }
        } catch (ignore) {}
        try { return root.HuanmengCore.getSettings() || {}; } catch (ignore) { return {}; }
    }

    function saveSettings(patch) {
        try {
            if (root.AuroraAppApi && typeof root.AuroraAppApi.saveSettings === 'function') {
                root.AuroraAppApi.saveSettings(patch || {});
                return;
            }
        } catch (ignore) {}
        try { root.HuanmengCore.saveSettings(patch || {}); } catch (ignore) {}
    }

    function uiState() {
        try {
            if (root.AuroraAppApi && typeof root.AuroraAppApi.getUi === 'function') {
                return root.AuroraAppApi.getUi() || {};
            }
        } catch (ignore) {}
        try { return root.MalouStore.readUi() || {}; } catch (ignore) { return {}; }
    }

    function saveUi(patch) {
        try {
            if (root.AuroraAppApi && typeof root.AuroraAppApi.saveUi === 'function') {
                root.AuroraAppApi.saveUi(patch || {});
                return;
            }
        } catch (ignore) {}
        try { root.MalouStore.saveUi(patch || {}); } catch (ignore) {}
    }

    function storageGet(key, fallback) {
        try {
            var v = root.localStorage.getItem(key);
            return v == null ? fallback : v;
        } catch (ignore) { return fallback; }
    }

    function storageSet(key, value) {
        try { root.localStorage.setItem(key, value); } catch (ignore) {}
    }

    /* ---------------- 预设引擎加载（加密包 / 开发期明文双路） ---------------- */

    function loadScript(src, done) {
        var el = document.createElement('script');
        el.src = src;
        el.onload = function () { done && done(); };
        el.onerror = function () { done && done(new Error('加载失败：' + src)); };
        document.head.appendChild(el);
    }

    function evalSource(code) {
        // 发布包内为 AES 加密字符串，由主进程解密后下发；与明文脚本等价执行
        (0, eval)(code); // eslint-disable-line no-eval
    }

    function bootSources(done) {
        if (root.LuminaPresets && root.LuminaNb3PresetsData) {
            S.booted = true;
            return done();
        }
        var enc = root.LuminaSources;
        if (enc && enc.nb3 && enc.presets) {
            try {
                evalSource(enc.nb3);
                evalSource(enc.presets);
            } catch (err) {
                log('err', '预设引擎解密执行失败：' + (err && err.message));
            }
            S.booted = !!(root.LuminaPresets && root.LuminaNb3PresetsData);
            if (S.booted) return done();
        }
        loadScript('lumina/nb3-presets-data.js', function () {
            loadScript('lumina/presets.js', function () {
                S.booted = !!(root.LuminaPresets && root.LuminaNb3PresetsData);
                done();
            });
        });
    }

    /* ---------------- STEP 1 · 画面与参考图 ---------------- */

    function psReady() {
        return !!(root.HuanmengPS && root.HuanmengPS.isAvailable());
    }

    async function refreshContext(silent) {
        if (!psReady()) {
            S.context = { available: false, doc: null, bounds: null, hasSelection: false, docName: '' };
            renderSource();
            return S.context;
        }
        try {
            if (typeof root.HuanmengPS.fetchFullContext === 'function') {
                var full = await root.HuanmengPS.fetchFullContext();
                S.context = full || { available: true, doc: null, bounds: null, hasSelection: false, docName: '' };
            } else {
                var doc = root.HuanmengPS.getActiveDocument();
                var bounds = await root.HuanmengPS.getCanvasBounds(doc ? doc.id : null);
                S.context = {
                    available: true,
                    doc: doc,
                    bounds: bounds,
                    hasSelection: false,
                    docName: doc ? (doc.name || '未命名文档') : ''
                };
            }
        } catch (err) {
            if (!silent) toast('读取 Photoshop 文档失败', true);
        }
        renderSource();
        return S.context;
    }

    function renderSource() {
        var ctx = S.context || {};
        var scopeEl = $('SourceScope');
        var docEl = $('SourceDocName');
        var metaEl = $('DocSpecMeta');
        if (!psReady()) {
            if (scopeEl) scopeEl.textContent = 'Photoshop 未连接';
            if (docEl) docEl.textContent = '请先在 Photoshop 中打开「Aurora 桥接」面板';
            if (metaEl) metaEl.textContent = '等待桥接';
            return;
        }
        if (!ctx.doc) {
            if (scopeEl) scopeEl.textContent = '无打开文档';
            if (docEl) docEl.textContent = '打开文档并框选要修的区域';
            if (metaEl) metaEl.textContent = '未读文档';
            return;
        }
        var b = ctx.bounds || {};
        var sizeText = (Math.round(Number(b.width) || 0)) + ' × ' + (Math.round(Number(b.height) || 0));
        if (scopeEl) scopeEl.textContent = (ctx.hasSelection ? '选区 ' : '画布 ') + sizeText;
        if (docEl) docEl.textContent = ctx.docName || '未命名文档';
        var docW = Math.round(Number(ctx.doc.width) || 0);
        var docH = Math.round(Number(ctx.doc.height) || 0);
        var dpi = Math.round(Number(ctx.doc.resolution) || 0);
        if (metaEl) {
            metaEl.textContent = (docW && docH ? (docW + '×' + docH) : sizeText) + (dpi ? (' · ' + dpi + ' DPI') : '') + ' · ' + (ctx.hasSelection ? '已框选' : '整画布');
        }
        renderSourceThumb();
    }

    var _thumbKey = '';

    async function renderSourceThumb(force) {
        var img = $('SourceThumbImg');
        var holder = $('SourceThumbPlaceholder');
        if (!img || !holder) return;
        var ctx = S.context || {};
        var key = ctx.doc ? (ctx.doc.id + '|' + JSON.stringify(ctx.bounds || null)) : '';
        if (!force && key === _thumbKey) return;
        _thumbKey = key;
        if (!key || !psReady() || typeof root.HuanmengPS.capturePreviewDataUrl !== 'function') {
            img.hidden = true;
            holder.hidden = false;
            return;
        }
        try {
            var url = await root.HuanmengPS.capturePreviewDataUrl(ctx.bounds, {
                maxDimension: 160,
                documentId: ctx.doc.id
            });
            if (key !== _thumbKey) return;
            if (url) {
                img.src = url;
                img.hidden = false;
                holder.hidden = true;
            } else {
                img.hidden = true;
                holder.hidden = false;
            }
        } catch (ignore) {
            img.hidden = true;
            holder.hidden = false;
        }
    }

    function renderRefStrip() {
        var strip = $('RefStrip');
        var countEl = $('RefCountMeta');
        var hintEl = $('RefEmptyHint');
        if (!strip) return;
        if (countEl) countEl.textContent = S.referenceImages.length + '/3';
        if (hintEl) hintEl.hidden = S.referenceImages.length > 0;
        if (!S.referenceImages.length) {
            strip.hidden = true;
            strip.innerHTML = '';
            return;
        }
        strip.hidden = false;
        strip.innerHTML = S.referenceImages.map(function (item) {
            return '<div class="ref-thumb" title="' + esc(item.sourceTag || '参考图') + '">' +
                '<img src="' + esc(item.dataUrl) + '" alt="' + esc(item.sourceTag || '参考图') + '">' +
                (item.sourceTag ? '<span class="ref-tag">' + esc(item.sourceTag) + '</span>' : '') +
                '<button type="button" class="ref-remove" data-remove-ref="' + esc(item.id) + '" aria-label="移除参考图">×</button>' +
            '</div>';
        }).join('');
    }

    function pushReferenceImage(dataUrl, tag) {
        if (!dataUrl) return;
        if (S.referenceImages.length >= 3) {
            toast('最多添加 3 张参考图，请先点 × 移除一张', true);
            return;
        }
        S.referenceImages.push({
            id: 'ref_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
            dataUrl: dataUrl,
            sourceTag: tag || '参考图'
        });
        renderRefStrip();
    }

    /* ---------------- 蒙版（局部重绘，香蕉3 适用） ---------------- */

    function isBanana3(model) {
        return /nano[-_ ]?banana[-_ ]?3/i.test(String(model || ''));
    }

    function renderMaskUi() {
        var has = !!S.maskDataUrl;
        var meta = $('MaskStateMeta');
        var hint = $('MaskHint');
        var bar = $('MaskPreviewBar');
        var clearBtn = $('MaskClear');
        var pickBtn = $('MaskPick');
        if (meta) meta.textContent = has ? '已启用' : '未启用';
        if (hint) hint.hidden = has;
        if (clearBtn) clearBtn.hidden = !has;
        if (pickBtn) pickBtn.textContent = has ? '换一张' : '导入蒙版';
        if (!bar) return;
        if (!has) {
            bar.hidden = true;
            bar.innerHTML = '';
            return;
        }
        bar.hidden = false;
        bar.innerHTML = '<div class="ref-thumb" title="白色重绘 / 黑色保留原样">' +
            '<img src="' + esc(S.maskDataUrl) + '" alt="蒙版预览">' +
            '<span class="ref-tag">蒙版</span>' +
        '</div>';
    }

    /**
     * 把导入的蒙版规整成与选区同尺寸的纯黑白图：
     * 透明区域按黑色处理，再按亮度二值化，避免 AI 把灰度蒙版当参考图画进去。
     */
    function normalizeMaskDataUrl(maskUrl, refUrl) {
        return new Promise(function (resolve) {
            var bake = function (maskImg, width, height) {
                try {
                    var canvas = document.createElement('canvas');
                    canvas.width = width;
                    canvas.height = height;
                    var ctx = canvas.getContext('2d');
                    ctx.fillStyle = '#000000';
                    ctx.fillRect(0, 0, width, height);
                    ctx.drawImage(maskImg, 0, 0, width, height);
                    var frame = ctx.getImageData(0, 0, width, height);
                    var px = frame.data;
                    for (var i = 0; i < px.length; i += 4) {
                        var lum = 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2];
                        var v = lum >= 128 ? 255 : 0;
                        px[i] = v;
                        px[i + 1] = v;
                        px[i + 2] = v;
                        px[i + 3] = 255;
                    }
                    ctx.putImageData(frame, 0, 0);
                    resolve(canvas.toDataURL('image/png'));
                } catch (ignore) {
                    resolve('');
                }
            };
            try {
                var maskImg = new Image();
                maskImg.onload = function () {
                    var w = maskImg.naturalWidth;
                    var h = maskImg.naturalHeight;
                    if (!w || !h) { resolve(''); return; }
                    if (!refUrl) { bake(maskImg, w, h); return; }
                    var refImg = new Image();
                    refImg.onload = function () {
                        if (refImg.naturalWidth > 0 && refImg.naturalHeight > 0) {
                            bake(maskImg, refImg.naturalWidth, refImg.naturalHeight);
                        } else {
                            bake(maskImg, w, h);
                        }
                    };
                    refImg.onerror = function () { bake(maskImg, w, h); };
                    refImg.src = refUrl;
                };
                maskImg.onerror = function () { resolve(''); };
                maskImg.src = maskUrl;
            } catch (ignore) {
                resolve('');
            }
        });
    }

    async function grabRefFromSelection() {        if (!psReady()) { toast('Photoshop 未连接', true); return; }
        if (S.referenceImages.length >= 3) { toast('最多添加 3 张参考图，请先点 × 移除一张', true); return; }
        var lbl = $('GrabRefLabel');
        var btn = $('GrabRefSelection');
        if (btn) btn.disabled = true;
        if (lbl) lbl.textContent = '抓取中…';
        try {
            var ctx = await refreshContext(true);
            if (!ctx.doc) { toast('请先在 Photoshop 中打开图片并框选区域', true); return; }
            var b64 = await root.HuanmengPS.captureSelectionBase64(ctx.bounds, {
                documentId: ctx.doc.id,
                maxDimension: 1536
            });
            if (!b64) { toast('抓取失败，请重试', true); return; }
            pushReferenceImage(root.HuanmengCore.toDataUrl(b64), ctx.hasSelection ? '框选区域' : '整画布');
            toast('已添加参考图');
        } catch (err) {
            toast('抓取失败：' + ((err && err.message) || err), true);
        } finally {
            if (btn) btn.disabled = false;
            if (lbl) lbl.textContent = '抓框选区域';
        }
    }

    function readFileAsDataUrl(file, done) {
        try {
            var reader = new FileReader();
            reader.onload = function () { done(String(reader.result || '')); };
            reader.onerror = function () { done(''); };
            reader.readAsDataURL(file);
        } catch (ignore) { done(''); }
    }

    /* ---------------- STEP 2 · 分类 / 预设 / 参数 ---------------- */

    function Presets() { return root.LuminaPresets; }

    /* 快速页一键存为预设：写入软件内部的「预设整理」，与圆环共用同一套数据 */
    function saveQuickAsPreset() {
        if (!root.AuroraAppApi || typeof root.AuroraAppApi.addQuickPreset !== 'function') {
            toast('当前版本不支持保存预设', true);
            return;
        }
        var finalPrompt = '';
        try {
            var compiled = compileNow();
            finalPrompt = compiled && compiled.ok ? String(compiled.finalPrompt || '') : '';
        } catch (ignore) {}
        if (!finalPrompt) {
            var ta = $('PromptInput');
            finalPrompt = ta ? String(ta.value || '') : '';
        }
        finalPrompt = finalPrompt.trim();
        if (!finalPrompt) {
            toast('当前没有可保存的提示词', true);
            return;
        }
        var baseName = '快速';
        try {
            var p = S.selectedPresetId && Presets() ? Presets().getPresetById(S.selectedPresetId) : null;
            if (p && p.name) baseName = p.name;
        } catch (ignore) {}
        var d = new Date();
        var stamp = (d.getMonth() + 1) + '-' + d.getDate() + ' ' +
            String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
        var presetName = baseName + ' · ' + stamp;
        var added = 0;
        try {
            added = root.AuroraAppApi.addQuickPreset({
                name: presetName,
                prompt: finalPrompt,
                category: '快速 · 收藏'
            });
        } catch (ignore) {}
        if (added > 0) {
            toast('已存为预设：' + presetName);
            log('ok', '已把当前提示词存为预设 · ' + presetName);
        } else {
            toast('保存失败，请稍后重试', true);
        }
    }

    function updatePresetCountBadge() {
        var badge = $('PresetTotalBadge');
        if (!badge || !Presets()) return;
        badge.textContent = String(Presets().getAllPresets().length);
    }

    /* 把快速页的 NB3 精修预设并入软件内部的「预设整理」与圆环（同一套数据源） */
    function exportPresetsToApp() {
        if (S.presetsExported) return;
        if (!root.AuroraAppApi || typeof root.AuroraAppApi.importQuickPresets !== 'function') return;
        if (!Presets()) return;
        try {
            var list = Presets().getAllPresets().map(function (p) {
                var compiled = null;
                try {
                    compiled = Presets().compilePrompt({
                        presetId: p.id,
                        userPrompt: '',
                        extraPrompt: '',
                        hasReferenceImages: false,
                        settings: settings()
                    });
                } catch (ignore) {}
                var text = (compiled && compiled.ok && compiled.finalPrompt)
                    ? String(compiled.finalPrompt)
                    : String(p.defaultUserPrompt || '');
                if (!text) return null;
                var catName = (Presets().getCategoryName ? Presets().getCategoryName(p.category) : '') || '精修';
                return { category: '快速 · ' + catName, name: String(p.name || ''), prompt: text };
            }).filter(Boolean);
            if (!list.length) return;
            if (storageGet(PRESET_SYNC_KEY, '') === '1') {
                S.presetsExported = true;
                return;
            }
            var added = root.AuroraAppApi.importQuickPresets(list);
            storageSet(PRESET_SYNC_KEY, '1');
            S.presetsExported = true;
            if (added > 0) log('ok', '已将 ' + added + ' 条预设同步到「预设整理」与圆环');
        } catch (ignore) {}
    }

    /* ---------------- 快速页直接导入预设（JSON 文件 / 粘贴） ---------------- */

    var QUICK_IMPORT_CATEGORY_ALIASES = {
        bg: 'bg', background: 'bg',
        hair: 'hair', head: 'face',
        face: 'face', skin: 'skin', body: 'body', fullbody: 'body',
        cloth: 'cloth', clothing: 'cloth',
        qual: 'qual',
        vfx: 'vfx', light: 'vfx', lighting: 'vfx', props: 'vfx', prop: 'vfx',
        combo: 'combo', conv: 'combo', nb3: 'combo',
        '背景': 'bg', '场景': 'bg', '环境': 'bg',
        '毛发': 'hair', '发型': 'hair', '毛发发型': 'hair',
        '面部': 'face', '人像': 'face', '脸': 'face', '面部妆容': 'face',
        '皮肤': 'skin', '肤质': 'skin', '肤色': 'skin', '肌肤': 'skin',
        '体态': 'body', '身材': 'body', '全身': 'body', '身体': 'body', '身材手脚': 'body',
        '腿部': 'body', '腿部丝袜': 'body', '手脚': 'body',
        '服装': 'cloth', '衣服': 'cloth', '穿搭': 'cloth', '服饰': 'cloth',
        '画质': 'qual', '清晰': 'qual', '分辨率': 'qual', '修复': 'qual',
        '光影': 'vfx', '光效': 'vfx', '调色': 'vfx', '色彩': 'vfx',
        '组合': 'combo', '综合': 'combo', '一键综合': 'combo'
    };

    function mapQuickImportCategory(raw) {
        var c = String(raw == null ? '' : raw).trim();
        if (!c) return 'other';
        var nb3 = root.LuminaNb3PresetsData;
        var valid = { other: true };
        try {
            if (nb3 && Array.isArray(nb3.CATEGORIES)) {
                nb3.CATEGORIES.forEach(function (cat) { if (cat && cat.id) valid[cat.id] = true; });
            }
        } catch (ignore) {}
        if (valid[c]) return c;
        var key = c.replace(/^快速\s*[·.\-_/／]?\s*/, '').replace(/^自定义\s*[·.\-_/／]?\s*/, '').trim();
        if (valid[key]) return key;
        if (QUICK_IMPORT_CATEGORY_ALIASES[key]) return QUICK_IMPORT_CATEGORY_ALIASES[key];
        if (/背景|场景|环境/.test(key)) return 'bg';
        if (/毛发|发型/.test(key)) return 'hair';
        if (/面部|人像|脸|妆容/.test(key)) return 'face';
        if (/皮肤|肤质|肤色|肌肤/.test(key)) return 'skin';
        if (/体态|身材|全身|身体|手脚|腿|丝袜/.test(key)) return 'body';
        if (/服装|衣服|穿搭|服饰/.test(key)) return 'cloth';
        if (/画质|清晰|分辨率|修复/.test(key)) return 'qual';
        if (/光影|光效|调色|色彩|氛围|光线/.test(key)) return 'vfx';
        if (/组合|综合|一键/.test(key)) return 'combo';
        return 'other';
    }

    function prepareQuickPresetImport(rawText) {
        var raw = String(rawText == null ? '' : rawText).replace(/^\uFEFF/, '').trim();
        if (!raw) return { ok: false, error: '请粘贴预设 JSON 或选择 JSON 文件' };
        var parsed;
        try { parsed = JSON.parse(raw); } catch (err) {
            return { ok: false, error: 'JSON 解析失败，请确认文件内容正确' };
        }
        var sourceItems = [];
        if (Array.isArray(parsed)) sourceItems = parsed;
        else if (parsed && Array.isArray(parsed.items)) sourceItems = parsed.items;
        else if (parsed && parsed.presets && typeof parsed.presets === 'object') {
            sourceItems = Array.isArray(parsed.presets)
                ? parsed.presets
                : Object.keys(parsed.presets).map(function (k) { return parsed.presets[k]; });
        } else if (parsed && typeof parsed === 'object'
            && (parsed.title || parsed.name || parsed.content || parsed.defaultUserPrompt || parsed.prompt)) {
            sourceItems = [parsed];
        }
        if (!sourceItems.length) {
            return { ok: false, error: '未识别到有效预设条目（支持 Lumina 预设包或标准预设数组）' };
        }
        var items = [];
        var skipped = 0;
        sourceItems.forEach(function (it) {
            if (!it || typeof it !== 'object' || Array.isArray(it)) { skipped += 1; return; }
            if (it.kind && it.kind !== 'prompt') { skipped += 1; return; }
            var title = String(it.title != null ? it.title : (it.name != null ? it.name : '')).trim();
            var content = String(it.content != null ? it.content
                : (it.defaultUserPrompt != null ? it.defaultUserPrompt
                    : (it.prompt != null ? it.prompt : '')));
            if (!title || !content.trim()) { skipped += 1; return; }
            var next = Object.assign({}, it);
            next.title = title;
            next.content = content;
            next.category = mapQuickImportCategory(it.category);
            items.push(next);
        });
        if (!items.length) {
            return { ok: false, error: '未找到有效预设（需要包含 name/title 与 prompt/content）' };
        }
        return { ok: true, items: items, skipped: skipped };
    }

    function applyQuickPresetImport(rawText) {
        if (!Presets()) {
            toast('预设引擎尚未加载完成', true);
            return false;
        }
        var prepared = prepareQuickPresetImport(rawText);
        if (!prepared.ok) {
            toast(prepared.error || '导入失败', true);
            return false;
        }
        var res;
        try {
            res = Presets().importPresetsJson(prepared.items);
        } catch (err) {
            toast('导入失败：' + ((err && err.message) || String(err)), true);
            return false;
        }
        if (!res || !res.ok) {
            toast((res && res.error) || '导入失败', true);
            return false;
        }
        var added = Number(res.added) || 0;
        var updated = Number(res.updated) || 0;
        var skipped = (Number(res.skipped) || 0) + (Number(prepared.skipped) || 0);
        if (added + updated > 0) S.activeCategory = '__custom';
        renderCategoryRail();
        renderPresetRail();
        updatePresetCountBadge();
        var parts = [];
        if (added) parts.push('新增 ' + added + ' 条');
        if (updated) parts.push('更新 ' + updated + ' 条');
        if (skipped) parts.push('跳过 ' + skipped + ' 条');
        var message = parts.length
            ? ('快速预设导入完成：' + parts.join('，'))
            : '没有新增或更新预设（可能已全部存在）';
        toast(message, false);
        log('ok', message);
        return true;
    }

    function closeQuickPresetImportModal() {
        var rootEl = document.getElementById('modalRoot');
        if (rootEl) rootEl.innerHTML = '';
    }

    function openQuickPresetImportModal() {
        if (!Presets()) {
            toast('预设引擎尚未加载完成', true);
            return;
        }
        var rootEl = document.getElementById('modalRoot');
        if (!rootEl) {
            rootEl = document.createElement('div');
            rootEl.id = 'modalRoot';
            rootEl.className = 'wx-modal-root';
            document.body.appendChild(rootEl);
        }
        rootEl.innerHTML =
            '<div class="wx-modal" id="lqQuickImportModal">' +
                '<div class="wx-card" style="width:92%;max-width:420px;margin:0;">' +
                    '<div class="wx-card-head"><span class="wx-card-title">导入快速预设</span></div>' +
                    '<div class="wx-pm-textarea-shell">' +
                        '<textarea class="wx-pm-textarea" id="lqQuickImportTextarea" uxp-quiet="true" style="height:130px !important;max-height:180px !important;" placeholder="粘贴预设 JSON，例如 [{&quot;name&quot;:&quot;预设名&quot;,&quot;prompt&quot;:&quot;提示词&quot;}]；也支持 Lumina 预设包"></textarea>' +
                    '</div>' +
                    '<div class="wx-pm-editor-foot">' +
                        '<span class="wx-foot-hint">导入到「自定义」分类</span>' +
                        '<div class="wx-pm-editor-btns">' +
                            '<div class="wx-set-btn" id="lqQuickImportPick" role="button">选择文件</div>' +
                            '<div class="wx-set-btn" id="lqQuickImportCancel" role="button">取消</div>' +
                            '<div class="wx-set-btn is-primary" id="lqQuickImportOk" role="button">确认导入</div>' +
                        '</div>' +
                    '</div>' +
                    '<input type="file" id="lqQuickImportFile" accept=".json,application/json" hidden>' +
                '</div>' +
            '</div>';
        var modal = $('QuickImportModal');
        var textarea = $('QuickImportTextarea');
        var fileInput = $('QuickImportFile');
        function finishImport(raw) {
            if (applyQuickPresetImport(raw)) closeQuickPresetImportModal();
        }
        if (modal) {
            modal.addEventListener('click', function (ev) {
                if (ev.target && ev.target.id === 'lqQuickImportModal') closeQuickPresetImportModal();
            });
        }
        $('QuickImportCancel').addEventListener('click', closeQuickPresetImportModal);
        $('QuickImportOk').addEventListener('click', function () {
            finishImport(textarea ? textarea.value : '');
        });
        $('QuickImportPick').addEventListener('click', function () {
            if (fileInput) fileInput.click();
        });
        if (fileInput) {
            fileInput.addEventListener('change', function (ev) {
                var file = ev.target.files && ev.target.files[0];
                ev.target.value = '';
                if (!file) return;
                var reader = new FileReader();
                reader.onload = function () {
                    var text = String(reader.result || '');
                    if (textarea) textarea.value = text;
                    finishImport(text);
                };
                reader.onerror = function () { toast('读取文件失败', true); };
                reader.readAsText(file, 'utf-8');
            });
        }
        if (textarea) {
            try { textarea.focus(); } catch (ignore) {}
        }
    }

    function renderCategoryRail() {
        var rail = $('CategoryRail');
        if (!rail || !Presets()) return;
        var cats = Presets().getCategories();
        var visible = cats.filter(function (c) {
            if (c.id === '__fav') return c.count > 0 || S.activeCategory === '__fav';
            return c.count > 0;
        });
        if (!visible.some(function (c) { return c.id === S.activeCategory; })) {
            var firstReal = visible.filter(function (c) { return c.id !== '__fav' && c.id !== '__custom'; })[0] || visible[0];
            S.activeCategory = firstReal ? firstReal.id : 'bg';
        }
        rail.innerHTML = '';
        visible.forEach(function (c) {
            var btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'cat-tab' + (c.id === S.activeCategory ? ' is-active' : '');
            btn.setAttribute('role', 'tab');
            btn.setAttribute('aria-selected', c.id === S.activeCategory ? 'true' : 'false');
            btn.dataset.catId = c.id;
            btn.textContent = c.name;
            btn.title = c.name + '（' + c.count + ' 条）';
            rail.appendChild(btn);
        });
        updatePresetCountBadge();
    }

    function renderPresetRail() {
        var rail = $('PresetRail');
        if (!rail || !Presets()) return;
        var list = Presets().getPresetsByCategory(S.activeCategory);
        rail.innerHTML = '';
        if (!list.length) {
            rail.innerHTML = '<span class="preset-rail-empty">' +
                (S.activeCategory === '__fav' ? '暂无收藏预设，点击右上角「预设库」标星收藏' : '该分类暂无预设') +
                '</span>';
            return;
        }
        list.forEach(function (p) {
            var btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'preset-tab' + (p.id === S.activePresetId ? ' is-active' : '');
            btn.setAttribute('role', 'radio');
            btn.setAttribute('aria-checked', p.id === S.activePresetId ? 'true' : 'false');
            var titleSpan = document.createElement('span');
            titleSpan.className = 'preset-tab-title';
            titleSpan.textContent = p.name;
            btn.appendChild(titleSpan);
            if (p.nb3Verified) {
                var star = document.createElement('span');
                star.className = 'preset-tab-star';
                star.textContent = '★';
                star.setAttribute('aria-label', '实测通过');
                btn.appendChild(star);
            }
            btn.title = p.name + (p.nb3Verified ? '（★ 实测通过）' : '') + (p.shortDesc ? (' · ' + p.shortDesc) : '');
            btn.dataset.presetId = p.id;
            rail.appendChild(btn);
        });
    }

    function updatePromptHeadUi() {
        if (!Presets()) return;
        var preset = Presets().getPresetById(S.activePresetId);
        var modeTag = $('PromptModeTag');
        var freeBtn = $('FreeMode');
        var clearBtn = $('ClearPrompt');
        var panel = $('ParamPanel');
        var inParams = panel && !panel.hidden;

        if (modeTag) {
            modeTag.textContent = preset ? preset.name : '自由输入';
            modeTag.title = preset ? preset.name : '自由输入模式';
            modeTag.classList.toggle('is-preset', !!preset);
        }
        if (freeBtn) freeBtn.hidden = !preset;
        if (clearBtn) {
            var hasText = inParams
                ? !!String(($('ExtraPromptInput') && $('ExtraPromptInput').value) || '').trim()
                : !!String(($('PromptInput') && $('PromptInput').value) || '').trim();
            clearBtn.hidden = !hasText;
            clearBtn.textContent = inParams ? '清补充' : '清空';
        }
        updateCharCount();
    }

    function updateCharCount() {
        var el = $('PromptCharCount');
        if (!el) return;
        var panel = $('ParamPanel');
        var text = (panel && !panel.hidden)
            ? String(($('PromptInput') && $('PromptInput').value) || '')
            : String(($('PromptInput') && $('PromptInput').value) || '');
        el.textContent = text.trim() ? (text.length + ' 字 · 已自动保存') : '自动保存';
    }

    function autoResizeTextarea(el) {
        if (!el || el.dataset.userResized === '1') return;
        el.style.height = 'auto';
        el.style.height = Math.max(96, Math.min(420, el.scrollHeight)) + 'px';
    }

    function autoResizeField(el) {
        if (!el || el.dataset.userResized === '1') return;
        el.style.height = 'auto';
        el.style.height = Math.max(36, Math.min(120, el.scrollHeight)) + 'px';
    }

    function updateSlidersSummaryText(box) {
        var sumEl = $('ParamSlidersSummary');
        if (!sumEl || !box) return;
        var all = box.querySelectorAll('.pd-slider');
        var enabled = 0;
        for (var i = 0; i < all.length; i++) {
            if (!all[i].classList.contains('is-zero')) enabled++;
        }
        sumEl.textContent = '参数滑块 · 已启用 ' + enabled + ' / ' + all.length + ' 项';
    }

    function extraValue() {
        var el = $('ExtraPromptInput');
        return el ? String(el.value || '') : '';
    }

    function promptEl() { return $('PromptInput'); }

    function renderIntentPromptArea() {
        if (!Presets()) return;
        var pEl = promptEl();
        var editorWrap = $('PromptEditorWrap');
        var panel = $('ParamPanel');
        var fieldsBox = $('ParamFieldsBox');
        var slidersHead = $('ParamSlidersHead');
        var slidersBox = $('ParamSlidersBox');
        var memBar = $('ParamMemoryBar');
        var toggleBtn = $('ToggleParamView');
        var toggleText = $('ParamViewBtnText');
        if (!pEl || !panel) return;

        var text = String(pEl.value || '');
        var hasInteractive = Presets().hasParams(text) || Presets().hasFields(text);
        var showParams = hasInteractive && !S.forceTextView;

        if (toggleBtn) toggleBtn.hidden = !hasInteractive;
        if (toggleText) toggleText.textContent = showParams ? '看原文' : '切滑块';

        if (!showParams) {
            panel.hidden = true;
            if (editorWrap) editorWrap.hidden = false;
            pEl.hidden = false;
            autoResizeTextarea(pEl);
            updatePromptHeadUi();
            return;
        }

        var norm = Presets().normalizeDuplicateFields(text);
        if (norm !== text) {
            pEl.value = norm;
            text = norm;
        }

        if (editorWrap) editorWrap.hidden = true;
        panel.hidden = false;

        var activePreset = Presets().getPresetById(S.activePresetId);
        var factoryText = activePreset ? String(activePreset.defaultUserPrompt || '') : '';
        var fields = Presets().parseFields(text);
        var params = Presets().parseParams(text).params;

        // 1. 【填空:名=值】面板
        fieldsBox.innerHTML = '';
        if (fields.length) {
            fieldsBox.hidden = false;
            var fieldDefMap = {};
            if (activePreset && Array.isArray(activePreset.fieldDefs)) {
                activePreset.fieldDefs.forEach(function (fd) {
                    if (fd && fd.name) fieldDefMap[fd.name] = fd;
                });
            }
            fields.forEach(function (f) {
                var def = fieldDefMap[f.name] || null;
                var options = (def && Array.isArray(def.options) && def.options.length)
                    ? def.options
                    : (Array.isArray(f.options) ? f.options : []);

                var row = document.createElement('div');
                row.className = 'pd-field';

                var fHead = document.createElement('div');
                fHead.className = 'pd-field-head';
                var titleWrap = document.createElement('div');
                titleWrap.className = 'pd-field-title-wrap';
                var lb = document.createElement('label');
                lb.className = 'pd-field-label';
                lb.textContent = f.name;
                titleWrap.appendChild(lb);
                if (options.length) {
                    var sub = document.createElement('span');
                    sub.className = 'pd-field-sub';
                    sub.textContent = '点选或自填';
                    titleWrap.appendChild(sub);
                }
                var clr = document.createElement('button');
                clr.type = 'button';
                clr.className = 'pd-field-clear';
                clr.textContent = '清空';
                clr.hidden = !f.value;
                fHead.appendChild(titleWrap);
                fHead.appendChild(clr);

                var inp = document.createElement('textarea');
                inp.className = 'pd-field-input';
                inp.rows = 1;
                inp.placeholder = options.length
                    ? ('点上方快捷项，或自由输入「' + f.name + '」…')
                    : ('在此输入「' + f.name + '」…');
                inp.value = f.value;

                var optBtns = [];
                var optsWrap = null;

                function syncOptionStates() {
                    if (!optBtns.length) return;
                    var cur = String(inp.value || '').trim();
                    optBtns.forEach(function (ob) {
                        var matched = !!cur && (cur === ob.opt.value || cur === ob.opt.label);
                        ob.el.classList.toggle('is-active', matched);
                        ob.el.setAttribute('aria-pressed', matched ? 'true' : 'false');
                    });
                }

                function syncFieldVal() {
                    var orig = Presets().extractField(pEl.value, f.name);
                    pEl.value = Presets().setFieldInText(pEl.value, f.name, inp.value);
                    Presets().rememberAdjustment(S.activePresetId, 'f', f.name, String(inp.value).replace(/[【】]/g, ''), null, orig);
                    memBar.hidden = !Presets().hasPresetMemory(S.activePresetId);
                    clr.hidden = !inp.value;
                    syncOptionStates();
                    autoResizeField(inp);
                    refreshCompiledPreview();
                    saveDraftSoon();
                }

                if (options.length) {
                    optsWrap = document.createElement('div');
                    optsWrap.className = 'pd-field-opts';
                    optsWrap.setAttribute('role', 'group');
                    optsWrap.setAttribute('aria-label', f.name + '快捷选项');
                    options.forEach(function (opt) {
                        var btn = document.createElement('button');
                        btn.type = 'button';
                        btn.className = 'pd-field-opt';
                        btn.textContent = opt.label;
                        btn.title = opt.value !== opt.label ? ('点击填入：' + opt.value) : ('点击选用：' + opt.label);
                        btn.addEventListener('click', function () {
                            inp.value = opt.value;
                            syncFieldVal();
                        });
                        optsWrap.appendChild(btn);
                        optBtns.push({ el: btn, opt: opt });
                    });
                }

                inp.addEventListener('input', syncFieldVal);
                inp.addEventListener('keydown', function (ev) {
                    if ((ev.ctrlKey || ev.metaKey) && ev.key === 'Enter') {
                        ev.preventDefault();
                        handleGenerate();
                    }
                });
                clr.addEventListener('click', function () {
                    inp.value = '';
                    syncFieldVal();
                    inp.focus();
                });

                row.appendChild(fHead);
                if (optsWrap) row.appendChild(optsWrap);
                row.appendChild(inp);
                fieldsBox.appendChild(row);
                syncOptionStates();
                autoResizeField(inp);
            });
        } else {
            fieldsBox.hidden = true;
        }

        // 2. @param 滑块
        slidersBox.innerHTML = '';
        if (params.length) {
            if (slidersHead) slidersHead.hidden = false;
            slidersBox.hidden = false;
            params.forEach(function (p) {
                var factoryRaw = factoryText ? Presets().extractParam(factoryText, p.name, p.fmt) : null;
                var factoryNum = factoryRaw !== null ? parseFloat(factoryRaw) : p.value;
                if (isNaN(factoryNum) || factoryNum <= 0) factoryNum = 0.65;
                var lastNonZero = p.value > 0 ? p.value : factoryNum;

                var row = document.createElement('div');
                row.className = 'pd-slider' + (p.value === 0 ? ' is-zero' : '');

                var head = document.createElement('div');
                head.className = 'pd-slider-head';

                var nm = document.createElement('span');
                nm.className = 'pd-slider-name';
                nm.textContent = p.label;

                var valBtn = document.createElement('button');
                valBtn.type = 'button';
                valBtn.className = 'pd-slider-val-btn';
                valBtn.title = '点击一键在「0.00 关闭」与默认值之间切换';

                var offTag = document.createElement('span');
                offTag.className = 'pd-slider-off';
                offTag.textContent = '已关';
                offTag.hidden = p.value !== 0;

                var vv = document.createElement('span');
                vv.className = 'pd-slider-val';
                vv.textContent = p.value.toFixed(2);

                valBtn.appendChild(offTag);
                valBtn.appendChild(vv);
                head.appendChild(nm);
                head.appendChild(valBtn);

                var rg = document.createElement('input');
                rg.type = 'range';
                rg.className = 'pd-range';
                rg.min = '0';
                rg.max = '1';
                rg.step = '0.01';
                rg.value = String(p.value);
                rg.setAttribute('aria-label', p.label);
                rg.style.setProperty('--fill', (p.value * 100).toFixed(1) + '%');

                function applySliderValue(nv) {
                    nv = Math.max(0, Math.min(1, Number(nv) || 0));
                    if (nv > 0) lastNonZero = nv;
                    rg.value = String(nv);
                    vv.textContent = nv.toFixed(2);
                    rg.style.setProperty('--fill', (nv * 100).toFixed(1) + '%');
                    var isZero = nv === 0;
                    row.classList.toggle('is-zero', isZero);
                    offTag.hidden = !isZero;

                    var orig = Presets().extractParam(pEl.value, p.name, p.fmt);
                    pEl.value = Presets().setParamInText(pEl.value, p.name, nv, p.fmt);
                    Presets().rememberAdjustment(S.activePresetId, 'p', p.name, nv, p.fmt, orig);
                    memBar.hidden = !Presets().hasPresetMemory(S.activePresetId);
                    updateSlidersSummaryText(slidersBox);
                    refreshCompiledPreview();
                    saveDraftSoon();
                }

                rg.addEventListener('input', function () { applySliderValue(parseFloat(rg.value)); });
                rg.addEventListener('dblclick', function () { applySliderValue(factoryNum); });
                valBtn.addEventListener('click', function () {
                    var cur = parseFloat(rg.value) || 0;
                    applySliderValue(cur > 0 ? 0 : lastNonZero);
                });

                row.appendChild(head);
                row.appendChild(rg);

                if (p.leftHint || p.rightHint) {
                    var axis = document.createElement('div');
                    axis.className = 'pd-slider-axis';
                    var lSpan = document.createElement('span');
                    lSpan.className = 'pd-axis-left';
                    lSpan.textContent = p.leftHint || '← 0.00 关闭';
                    var rSpan = document.createElement('span');
                    rSpan.className = 'pd-axis-right';
                    rSpan.textContent = p.rightHint || '1.00 满档 →';
                    axis.appendChild(lSpan);
                    axis.appendChild(rSpan);
                    row.appendChild(axis);
                }

                if (p.desc) {
                    var descEl = document.createElement('div');
                    descEl.className = 'pd-slider-desc';
                    descEl.textContent = p.desc;
                    descEl.title = '点击展开/收起完整说明';
                    descEl.addEventListener('click', function () {
                        descEl.classList.toggle('is-expanded');
                    });
                    row.appendChild(descEl);
                }

                slidersBox.appendChild(row);
            });
            updateSlidersSummaryText(slidersBox);
        } else {
            if (slidersHead) slidersHead.hidden = true;
            slidersBox.hidden = true;
        }

        memBar.hidden = !Presets().hasPresetMemory(S.activePresetId);
        updatePromptHeadUi();
        refreshCompiledPreview();
    }

    function compileNow() {
        if (!Presets()) return { ok: false, error: '预设引擎未加载' };
        var sys = String(($('SysInstrInput') && $('SysInstrInput').value) || '').trim();
        var res = Presets().compilePrompt({
            presetId: S.activePresetId,
            userPrompt: String((promptEl() && promptEl().value) || ''),
            extraPrompt: extraValue(),
            hasReferenceImages: S.referenceImages.length > 0,
            settings: settings()
        });
        if (res.ok && sys) {
            res.finalPrompt = res.finalPrompt + '\n\nSystem instructions: ' + sys;
        }
        return res;
    }

    function refreshCompiledPreview() {
        var wrap = $('CompiledPreviewWrap');
        var textEl = $('CompiledPreviewText');
        if (!wrap || !textEl || wrap.hidden) return;
        var res = compileNow();
        textEl.textContent = res.ok ? res.finalPrompt : ('（' + (res.error || '当前无有效指令') + '）');
    }

    function renderQuickChips() {
        var bar = $('ChipsBar');
        if (!bar || !Presets()) return;
        bar.innerHTML = '';
        Presets().QUICK_CHIPS.forEach(function (chip) {
            var b = document.createElement('button');
            b.type = 'button';
            b.className = 'chip-btn';
            b.textContent = chip.label;
            b.dataset.text = chip.text;
            bar.appendChild(b);
        });
    }

    var _draftTimer = null;

    function saveDraftNow() {
        if (_draftTimer) { clearTimeout(_draftTimer); _draftTimer = null; }
        try {
            storageSet(KEY_DRAFT, String((promptEl() && promptEl().value) || ''));
            storageSet(KEY_EXTRA, extraValue());
            storageSet(KEY_SYS, String(($('SysInstrInput') && $('SysInstrInput').value) || ''));
            storageSet(KEY_LAST_PRESET, S.activePresetId || '');
        } catch (ignore) {}
        updateCharCount();
    }

    function saveDraftSoon() {
        if (_draftTimer) clearTimeout(_draftTimer);
        _draftTimer = setTimeout(saveDraftNow, 420);
    }

    function enterFreeMode(options) {
        var opts = options || {};
        var pEl = promptEl();
        var extraEl = $('ExtraPromptInput');
        S.activePresetId = '';
        S.forceTextView = false;
        S.lastPolishOriginal = null;
        if ($('RevertPolish')) $('RevertPolish').hidden = true;
        if (pEl) {
            if (opts.clear) {
                S.freehandDraft = '';
                pEl.value = '';
            } else if (!opts.keepCurrentText) {
                pEl.value = S.freehandDraft || '';
            }
        }
        if (extraEl && !opts.keepCurrentText) {
            extraEl.value = '';
        }
        storageSet(KEY_LAST_PRESET, '');
        renderCategoryRail();
        renderPresetRail();
        renderIntentPromptArea();
        updatePromptHeadUi();
        saveDraftNow();
    }

    function selectPreset(presetId, options) {
        var opts = options || {};
        if (!presetId) { enterFreeMode(opts); return; }
        if (!Presets()) return;
        var pEl = promptEl();
        if (!S.activePresetId && pEl && !opts.keepCurrentText) {
            S.freehandDraft = pEl.value;
        }
        var preset = Presets().getPresetById(presetId);
        if (!preset) { enterFreeMode(opts); return; }
        S.activePresetId = preset.id;
        storageSet(KEY_LAST_PRESET, preset.id);
        if (!opts.keepViewMode) S.forceTextView = false;
        S.lastPolishOriginal = null;
        if ($('RevertPolish')) $('RevertPolish').hidden = true;

        var curList = Presets().getPresetsByCategory(S.activeCategory);
        if (!curList.some(function (x) { return x.id === preset.id; })) {
            S.activeCategory = preset.category || 'bg';
        }

        if (pEl && !opts.keepCurrentText) {
            var applied = Presets().applyPresetMemory(preset.id, preset.defaultUserPrompt || '');
            pEl.value = applied.text;
            if (applied.invalidated && !opts.silent) {
                toast('「' + preset.name + '」已同步新版预设默认参数');
            } else if (applied.changed && !opts.silent) {
                toast('已恢复「' + preset.name + '」上次的滑块微调');
            }
        }

        renderCategoryRail();
        renderPresetRail();
        renderIntentPromptArea();
        saveDraftNow();

        var activeTab = $('PresetRail') && $('PresetRail').querySelector('.preset-tab.is-active');
        if (activeTab && opts.scrollIntoView !== false) {
            try { activeTab.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' }); } catch (ignore) {}
        }
        var activeCat = $('CategoryRail') && $('CategoryRail').querySelector('.cat-tab.is-active');
        if (activeCat && opts.scrollIntoView !== false) {
            try { activeCat.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' }); } catch (ignore) {}
        }
    }

    /* ---------------- STEP 3 · 渠道 / 模型 / 规格 ---------------- */

    function channelDefOf(id) {
        for (var i = 0; i < CHANNEL_DEFS.length; i++) {
            if (CHANNEL_DEFS[i].id === id) return CHANNEL_DEFS[i];
        }
        return null;
    }

    function channelDisplayName(def) {
        var s = settings();
        var alias = def.aliasKey ? String(s[def.aliasKey] || '').trim() : '';
        return alias || def.name;
    }

    /* 只列出已填好 Key 的渠道（Flow 本地免 Key），避免误选到没配置的渠道 */
    function channels() {
        var out = [];
        CHANNEL_DEFS.forEach(function (def) {
            if (def.id === 'google-flow' || hasValidKey(def.id)) {
                out.push({ id: def.id, name: channelDisplayName(def) });
            }
        });
        return out;
    }

    function channelName(id) {
        var def = channelDefOf(id);
        return def ? channelDisplayName(def) : (id || '未配置渠道');
    }

    function currentChannel() {
        var s = settings();
        var list = channels();
        var ch = String(s.activeChannel || '').trim().toLowerCase();
        var ready = false;
        for (var i = 0; i < list.length; i++) {
            if (list[i].id === ch) ready = true;
        }
        if (ready) return ch;
        var parsed = '';
        try { parsed = root.MalouData.parseProvider(s.imgModel); } catch (ignore) {}
        for (var j = 0; j < list.length; j++) {
            if (list[j].id === parsed) return parsed;
        }
        return list.length ? list[0].id : '';
    }

    function hasValidKey(ch) {
        var s = settings();
        if (ch === 'google-flow') return true;
        if (ch === 'google') return !!String(s.googleApiKey || '').trim();
        if (ch === 'vertex-ai') return !!String(s.vertexApiKey || '').trim();
        if (ch === 'grs') return !!String(s.imgApiKey || s.chatApiKey || '').trim();
        if (ch === 'newapi') return !!String(s.newApiKey || '').trim() && !!String(s.newApiUrl || '').trim();
        if (ch === 'momo') return !!String(s.momoApiKey || '').trim() && !!String(s.momoApiUrl || '').trim();
        return false;
    }

    function parseCustomModels(raw) {
        return String(raw || '').split(/[\n,，;；]+/).map(function (x) { return x.trim(); }).filter(Boolean);
    }

    function customModelsForChannel(ch) {
        var s = settings();
        var base = [];
        if (ch === 'google') base = parseCustomModels(s.googleCustomModels);
        else if (ch === 'vertex-ai') base = parseCustomModels(s.vertexCustomModels);
        else if (ch === 'grs') base = parseCustomModels(s.grsCustomModels);
        else if (ch === 'newapi') base = parseCustomModels(s.newApiCustomModels);
        else if (ch === 'momo') base = parseCustomModels(s.momoCustomModels);
        return base.concat(autoFetchedModels(ch));
    }

    /* 运行时自动获取的模型（不写入设置） */
    function autoFetchedModels(ch) {
        var cache = root.AuroraModelCache;
        if (!cache || typeof cache.get !== 'function') return [];
        try { return cache.get(ch, 'image') || []; } catch (ignore) { return []; }
    }

    /* 按系列分组返回生图模型（谷歌系 / GPT 系 / 其他 / 自动获取） */
    function collectModelGroups(ch) {
        var groups = [];
        var seen = {};
        var src = (root.MalouData && root.MalouData.modelGroups) || [];
        src.forEach(function (g) {
            if (g.provider !== ch || !g.models || !g.models.length) return;
            var list = [];
            g.models.forEach(function (m) {
                if (seen[m.value]) return;
                seen[m.value] = true;
                list.push({ value: m.value, name: m.name || m.value, note: m.note || '' });
            });
            if (!list.length) return;
            var label = String(g.label || channelName(ch)).replace(/^[^·]*·\s*/, '');
            groups.push({ label: label, models: list });
        });
        var customList = [];
        customModelsForChannel(ch).forEach(function (raw) {
            var value = raw.indexOf('/') > -1 ? raw : (ch + '/' + raw);
            if (seen[value]) return;
            seen[value] = true;
            customList.push({ value: value, name: raw });
        });
        if (customList.length) groups.push({ label: '自动获取 / 自定义', models: customList });
        return groups;
    }

    function collectModels(ch) {
        var out = [];
        collectModelGroups(ch).forEach(function (g) { out = out.concat(g.models); });
        return out;
    }

    function isGeminiDirect(ch) {
        return ch === 'google' || ch === 'vertex-ai';
    }

    function allow8K(ch) {
        return isGeminiDirect(ch) || ch === 'newapi' || ch === 'momo';
    }

    function renderSpec() {
        var s = settings();
        var ch = currentChannel();

        var provSel = $('ImageProvider');
        if (provSel) {
            var avail = channels();
            provSel.innerHTML = avail.length
                ? avail.map(function (c) {
                    return '<option value="' + esc(c.id) + '"' + (c.id === ch ? ' selected' : '') + '>' + esc(c.name) + '</option>';
                }).join('')
                : '<option value="">（尚未填写任何渠道 Key）</option>';
        }

        var modelGroups = collectModelGroups(ch);
        var models = [];
        modelGroups.forEach(function (g) { models = models.concat(g.models); });
        var curModel = String(s.imgModel || '');
        if (!curModel || models.every(function (m) { return m.value.toLowerCase() !== curModel.toLowerCase(); })) {
            curModel = models.length ? models[0].value : '';
        }
        var modelSel = $('ImageModel');
        if (modelSel) {
            modelSel.innerHTML = models.length
                ? modelGroups.map(function (g) {
                    return '<optgroup label="' + esc(g.label) + '">' + g.models.map(function (m) {
                        return '<option value="' + esc(m.value) + '" data-note="' + esc(m.note || '') + '"' + (m.value.toLowerCase() === curModel.toLowerCase() ? ' selected' : '') + '>' + esc(m.name) + '</option>';
                    }).join('') + '</optgroup>';
                }).join('')
                : '<option value="">（暂无可用模型）</option>';
        }

        var resSel = $('Resolution');
        if (resSel) {
            var modelEl = $('ImageModel');
            var activeModelValue = (modelEl && modelEl.value) || s.imgModel || '';
            var can8K = allow8K(ch) && /nano[-_ ]?banana[-_ ]?3/i.test(String(activeModelValue));
            if (!can8K && s.imageResolution === '8K') saveSettings({ imageResolution: '4K' });
            var opt8 = resSel.querySelector('option[value="8K"]');
            if (opt8) opt8.hidden = !can8K;
            resSel.value = String(s.imageResolution || resSel.value || 'auto');
            if (!can8K && resSel.value === '8K') resSel.value = '4K';
            if (!resSel.value) resSel.value = 'auto';
        }
        var ratioSel = $('AspectRatio');
        if (ratioSel) ratioSel.value = String(s.imageAspectRatio || 'auto');

        var thinkCell = $('ThinkLevelCell');
        var thinkSel = $('ThinkingLevel');
        var showThink = isGeminiDirect(ch);
        if (thinkCell) thinkCell.hidden = !showThink;
        if (thinkSel) {
            var lv = String(s.googleThinkingLevel || 'medium').toLowerCase();
            if (['minimal', 'low', 'medium', 'high'].indexOf(lv) < 0) lv = 'medium';
            thinkSel.value = lv === 'low' ? 'minimal' : lv;
        }
        var grid = $('SpecTierGrid');
        if (grid) grid.classList.toggle('is-cols-2', !showThink);

        var bg = String(s.googleBackground || 'auto').toLowerCase();
        Array.prototype.forEach.call(document.querySelectorAll('#lqBgModeGroup .bg-seg-btn'), function (btn) {
            var on = btn.getAttribute('data-bg-mode') === bg;
            btn.classList.toggle('is-active', on);
            btn.setAttribute('aria-checked', on ? 'true' : 'false');
        });

        var count = Math.max(1, Math.min(8, Number(uiState().imageCount) || S.batchCount || 2));
        S.batchCount = count;
        var rng = $('RngBatchCount');
        if (rng) {
            rng.value = String(count);
            rng.style.setProperty('--fill', (((count - 1) / 7) * 100).toFixed(1) + '%');
        }
        var valEl = $('ValBatchCount');
        if (valEl) valEl.textContent = count + ' 张';
        Array.prototype.forEach.call(document.querySelectorAll('#lqBatchQuickGroup .batch-chip'), function (btn) {
            btn.classList.toggle('is-active', Number(btn.getAttribute('data-batch')) === count);
        });

        var fmt = String(s.googleOutputFormat || 'text_image').toLowerCase() === 'image_only' ? 'image_only' : 'text_image';
        Array.prototype.forEach.call(document.querySelectorAll('#lqOutputFmtGroup [data-out-fmt]'), function (btn) {
            btn.classList.toggle('is-active', btn.getAttribute('data-out-fmt') === fmt);
        });
        var chkWeb = $('ChkGoogleSearch');
        if (chkWeb) chkWeb.checked = !!s.googleWebSearch;
        var chkImg = $('ChkImageSearch');
        if (chkImg) chkImg.checked = !!s.googleImageSearch;

        var summary = $('EngineMoreSummary');
        if (summary) {
            var tags = [fmt === 'image_only' ? '仅图片' : '图文'];
            var netOn = !!s.googleWebSearch || !!s.googleImageSearch;
            tags.push(netOn ? '联网开' : '联网关');
            summary.textContent = tags.join(' · ');
        }

        var metaBtn = $('SpecSummaryMeta');
        if (metaBtn) {
            metaBtn.textContent = hasValidKey(ch) ? (channelName(ch) + ' · 已配置') : (channelName(ch) + ' · 点此填 API Key');
            metaBtn.classList.toggle('is-warn', !hasValidKey(ch));
        }
    }

    /* ---------------- 结果 · STEP 4 ---------------- */

    function showResultBox(show) {
        var step = $('StepApply');
        if (step) step.hidden = !show;
    }

    function renderResult() {
        var rec = S.result;
        var step = $('StepApply');
        if (!rec || !rec.images || !rec.images.length) {
            if (step) step.hidden = true;
            return;
        }
        showResultBox(true);

        var cur = Math.max(0, Math.min(rec.index || 0, rec.images.length - 1));
        rec.index = cur;

        var after = $('ResultImgAfter');
        if (after) after.src = rec.images[cur];
        var before = $('ResultImgBefore');
        if (before) before.src = rec.before || '';

        var countBadge = $('ResultCountBadge');
        if (countBadge) {
            countBadge.hidden = rec.images.length < 2;
            countBadge.textContent = '共 ' + rec.images.length + ' 张';
        }
        var freshTag = $('ResultFreshTag');
        if (freshTag) freshTag.hidden = !!rec.placed;

        var metaEl = $('ResultMeta');
        if (metaEl) {
            var b = rec.bounds || {};
            metaEl.textContent = (Math.round(Number(b.width) || 0)) + '×' + (Math.round(Number(b.height) || 0)) +
                ' · ' + (rec.elapsed ? (rec.elapsed / 1000).toFixed(1) + 's' : '') +
                ' · ' + rec.modelName;
        }

        var ownerDoc = $('ResultOwnerDoc');
        if (ownerDoc) ownerDoc.textContent = rec.docName || '当前画布';
        var ownerChannel = $('ResultOwnerChannel');
        if (ownerChannel) {
            ownerChannel.hidden = false;
            ownerChannel.textContent = channelName(rec.channel);
        }
        var ownerMeta = $('ResultOwnerMeta');
        if (ownerMeta) {
            var b2 = rec.bounds || {};
            ownerMeta.textContent = (rec.hasSelection ? '选区 ' : '画布 ') +
                (Math.round(Number(b2.width) || 0)) + '×' + (Math.round(Number(b2.height) || 0)) +
                ' · ' + rec.images.length + ' 张';
        }
        var statusPill = $('ResultStatusPill');
        if (statusPill) {
            statusPill.textContent = rec.placed ? '已回贴' : '待回贴';
            statusPill.classList.toggle('is-done', !!rec.placed);
        }

        var galWrap = $('ResultGalleryWrap');
        var strip = $('ResultLayersStrip');
        var galLabel = $('ResultGalleryLabel');
        var multi = rec.images.length > 1;
        if (galWrap) galWrap.hidden = !multi;
        if (strip) {
            if (!multi) {
                strip.innerHTML = '';
            } else {
                strip.className = 'layers-strip is-batch-grid' +
                    (rec.images.length === 2 || rec.images.length === 4 ? ' is-cols-2' : '') +
                    (rec.images.length === 3 || rec.images.length === 5 || rec.images.length === 6 ? ' is-cols-3' : '') +
                    (rec.images.length >= 4 ? ' is-compact-grid' : '');
                strip.innerHTML = rec.images.map(function (url, idx) {
                    var act = idx === cur;
                    return '<button type="button" class="cand-card' + (act ? ' is-active' : '') + '" data-cand-index="' + idx + '" title="点击切换到第 ' + (idx + 1) + ' 张候选图">' +
                        '<img src="' + esc(url) + '" alt="候选图 ' + (idx + 1) + '">' +
                        '<span class="cand-badge">#' + (idx + 1) + '</span>' +
                        (act ? '<span class="cand-active-tag">查看中</span>' : '') +
                    '</button>';
                }).join('');
            }
        }
        if (galLabel) galLabel.textContent = '多图结果 · 正在查看第 ' + (cur + 1) + ' / ' + rec.images.length + ' 张';

        var indexBadge = $('StageIndexBadge');
        if (indexBadge) {
            indexBadge.hidden = !multi;
            indexBadge.textContent = '第 ' + (cur + 1) + ' / ' + rec.images.length + ' 张';
        }
        var prevBtn = $('StagePrev');
        var nextBtn = $('StageNext');
        if (prevBtn) prevBtn.hidden = !multi;
        if (nextBtn) nextBtn.hidden = !multi;

        var placeAll = $('PlaceAllLayers');
        if (placeAll) {
            placeAll.hidden = !multi;
            var lbl = $('PlaceAllLabel');
            if (lbl) lbl.textContent = '放进图层组（' + rec.images.length + ' 张）';
        }
        var actions = $('ApplyActions');
        if (actions) actions.classList.toggle('is-multi', multi);
    }

    function selectCandidate(idx) {
        var rec = S.result;
        if (!rec || !rec.images.length) return;
        if (idx < 0) idx = rec.images.length - 1;
        if (idx >= rec.images.length) idx = 0;
        rec.index = idx;
        renderResult();
    }

    /* ---------------- 生成 ---------------- */

    function setBusy(busy) {
        S.busy = !!busy;
        var btn = $('Generate');
        var label = $('GenerateLabel');
        if (btn) btn.disabled = !!busy;
        if (label) label.textContent = busy ? '生成中…' : '开始生成';
    }

    function renderProgress(text, elapsedText) {
        var card = $('ProgressCard');
        var list = $('JobQueueList');
        if (!card || !list) return;
        if (!text) {
            card.hidden = true;
            list.innerHTML = '';
            return;
        }
        card.hidden = false;
        list.innerHTML =
            '<div class="job-item">' +
                '<div class="job-item-top">' +
                    '<div class="job-item-left">' +
                        '<span class="lq-spin"></span>' +
                        '<span class="job-item-title">' + esc(text) + '</span>' +
                    '</div>' +
                    '<button type="button" class="cancel-link" id="lqCancelJob">停止</button>' +
                '</div>' +
                '<div class="job-item-sub">' + esc(elapsedText || '') + '</div>' +
            '</div>';
        var cancel = $('CancelJob');
        if (cancel) {
            cancel.addEventListener('click', function () {
                if (S.abort) { try { S.abort.abort(); } catch (ignore) {} }
            });
        }
    }

    function showGenError(title, text) {
        var card = $('GenErrorCard');
        if (!card) return;
        card.hidden = false;
        var t = $('GenErrorTitle');
        if (t) t.textContent = title || '出图未完成';
        var x = $('GenErrorText');
        if (x) x.textContent = text || '';
    }

    /* 把渠道返回的英文原文错误翻成能照着操作的提示 */
    function explainGenError(msg) {
        var raw = String(msg == null ? '' : msg).trim();
        if (!raw) return '渠道没有返回可用图像，请重试或换一个模型。';
        if (/require(s)?\s+an\s+image\s+model/i.test(raw)) {
            return '渠道拒绝了这次请求：它认为所选模型不是「图片模型」。原文：' + raw +
                ' 可以这样处理：① 换一个带图片能力的模型（香蕉 2 / 香蕉 3 / GPT-image 等都可以，不是只能用香蕉3）；' +
                '② 到中转站确认这个模型名确实可用、且走的是对话生图；③ 在「设置」里把模型名改成中转站实际支持的写法后重新拉取。';
        }
        if (/invalid\s+api\s*key|unauthorized|\b401\b|密钥无效|无权限/i.test(raw)) {
            return raw + ' 请到「设置 → 渠道与 Key」核对 Key 是否有效、是否填在了对应渠道。';
        }
        if (/quota|balance|insufficient|余额|额度/i.test(raw)) {
            return raw + ' 账户额度不足，请到对应平台/中转站充值，或换一个有额度的 Key。';
        }
        if (/model.*(not\s+found|not\s+exist)|不存在|\b404\b/i.test(raw)) {
            return raw + ' 当前渠道没有这个模型，请回「设置」重新拉取模型后再选。';
        }
        return raw;
    }

    function hideGenError() {
        var card = $('GenErrorCard');
        if (card) card.hidden = true;
    }

    async function handleGenerate() {
        if (S.busy) { toast('正在生成中，请稍候…'); return; }
        hideGenError();
        var compiled = compileNow();
        if (!compiled.ok) { toast(compiled.error || '请先输入提示词或选择预设', true); return; }

        var ch = currentChannel();
        if (!hasValidKey(ch)) {
            toast('请先在「设置」中填写「' + channelName(ch) + '」的 API Key', true);
            if (root.AuroraAppApi && root.AuroraAppApi.setPage) root.AuroraAppApi.setPage('settings');
            return;
        }

        var s = settings();
        var model = String(($('ImageModel') && $('ImageModel').value) || s.imgModel || '');
        if (!model) { toast('当前渠道没有可用模型，请到「设置」页拉取模型', true); return; }
        if (S.maskDataUrl && !isBanana3(model)) {
            toast('蒙版局部重绘目前只在香蕉3（nano-banana-3）模型上生效，请切换模型或点「清除」', true);
            return;
        }
        var modelChannel = '';
        try { modelChannel = root.MalouData.parseProvider(model); } catch (ignore) {}
        if (modelChannel && hasValidKey(modelChannel)) ch = modelChannel;
        var activePreset = Presets().getPresetById(S.activePresetId);
        var presetName = activePreset ? activePreset.name : '自由输入';

        var resolution = ($('Resolution') && $('Resolution').value) || 'auto';
        var aspect = ($('AspectRatio') && $('AspectRatio').value) || 'auto';
        var bg = String(s.googleBackground || 'auto');
        var think = ($('ThinkingLevel') && $('ThinkingLevel').value) || 'medium';
        var count = Math.max(1, Math.min(8, S.batchCount || 2));
        var fmt = String(s.googleOutputFormat || 'text_image');
        var startedAt = Date.now();
        var abort = new AbortController();
        S.abort = abort;
        setBusy(true);
        renderProgress('正在采集 PS 选区…', '0.0s');

        var timer = setInterval(function () {
            renderProgress('正在生成…', ((Date.now() - startedAt) / 1000).toFixed(1) + 's');
        }, 500);

        /* 一开始就在生图区占位，方便切过去看进度 */
        var pendingId = '';
        if (root.AuroraAppApi && typeof root.AuroraAppApi.quickStart === 'function') {
            try {
                pendingId = root.AuroraAppApi.quickStart({
                    presetName: presetName,
                    modelName: (root.MalouData.findModel(model) || {}).name || model,
                    count: count
                });
            } catch (ignore) {}
        }

        try {
            var ctx = await refreshContext(true);
            var selectionDataUrl = '';
            // 只有 Nano Banana 3 支持 8K，其余模型最高 4K
            if (resolution === '8K' && !/nano[-_ ]?banana[-_ ]?3/i.test(String(model))) resolution = '4K';
            var capOpts = {};
            if (ctx && ctx.doc && ctx.bounds && psReady()) {
                capOpts.documentId = ctx.doc.id;
                if (resolution === '8K') capOpts.maxDimension = 3072;
                else if (resolution === '4K') capOpts.maxDimension = 2048;
                if (!capOpts.maxDimension) {
                    var capLimit = Number(s.captureMaxDim) || 0;
                    if (capLimit > 0) capOpts.maxDimension = capLimit;
                }
                var b64 = await root.HuanmengPS.captureSelectionBase64(ctx.bounds, capOpts);
                if (b64) selectionDataUrl = root.HuanmengCore.toDataUrl(b64);
            }
            S.beforeDataUrl = selectionDataUrl;

            var maskUrl = '';
            if (S.maskDataUrl) {
                if (!selectionDataUrl) {
                    toast('蒙版需要一张输入图：请先在 Photoshop 里框选要修的区域', true);
                } else {
                    renderProgress('正在对齐蒙版…', '0.0s');
                    maskUrl = await normalizeMaskDataUrl(S.maskDataUrl, selectionDataUrl);
                    if (!maskUrl) maskUrl = S.maskDataUrl;
                }
            }

            var res = await root.HuanmengImageGen.generateImages({
                model: model,
                prompt: compiled.finalPrompt,
                count: count,
                imageResolution: resolution,
                aspectRatio: aspect,
                background: bg,
                thinkingLevel: think,
                outputFormat: fmt,
                googleWebSearch: !!s.googleWebSearch,
                googleImageSearch: !!s.googleImageSearch,
                stopSequences: [],
                imageBase64: selectionDataUrl || undefined,
                referenceImages: S.referenceImages.length ? S.referenceImages.map(function (r) { return r.dataUrl; }) : undefined,
                maskDataUrl: maskUrl || undefined,
                sizeHint: ctx && ctx.bounds ? ctx.bounds : null,
                sessionId: ctx && ctx.doc ? ('ps-doc-' + ctx.doc.id) : '',
                settings: s,
                signal: abort.signal,
                onProgress: function (done, total) {
                    if (total > 1) renderProgress('已完成 ' + done + '/' + total + '…', ((Date.now() - startedAt) / 1000).toFixed(1) + 's');
                }
            });

            if (!res || !res.success || !res.images || !res.images.length) {
                if (abort.signal.aborted) throw new Error('已取消生成');
                throw new Error((res && res.error) || '未返回可用图像');
            }

            S.result = {
                images: res.images.map(function (it) { return it.dataUrl; }),
                index: 0,
                before: selectionDataUrl,
                prompt: compiled.finalPrompt,
                channel: ch,
                modelName: (root.MalouData.findModel(model) || {}).name || model,
                docId: ctx && ctx.doc ? ctx.doc.id : null,
                docName: ctx && ctx.docName ? ctx.docName : '',
                bounds: ctx && ctx.bounds ? ctx.bounds : null,
                hasSelection: !!(ctx && ctx.hasSelection),
                elapsed: Date.now() - startedAt,
                placed: false
            };
            renderResult();
            if (root.AuroraAppApi && typeof root.AuroraAppApi.quickFinish === 'function') {
                root.AuroraAppApi.quickFinish(pendingId, {
                    presetName: presetName,
                    images: S.result.images,
                    modelName: S.result.modelName,
                    elapsedMs: S.result.elapsed,
                    documentId: S.result.docId,
                    bounds: S.result.bounds,
                    prompt: compiled.finalPrompt,
                    beforeUrl: S.result.before || ''
                });
            } else if (root.AuroraAppApi && typeof root.AuroraAppApi.appendQuickResult === 'function') {
                root.AuroraAppApi.appendQuickResult({
                    presetName: presetName,
                    images: S.result.images,
                    modelName: S.result.modelName,
                    elapsedMs: S.result.elapsed,
                    documentId: S.result.docId,
                    bounds: S.result.bounds,
                    prompt: compiled.finalPrompt,
                    beforeUrl: S.result.before || ''
                });
            }
            log('ok', '生成完成 · ' + S.result.images.length + ' 张 · ' + ((S.result.elapsed / 1000).toFixed(1)) + 's');
            // 把实际出图像素报出来，便于判断是中转给的小还是回贴放大导致糊
            var sizeNote = '';
            try {
                sizeNote = await new Promise(function (resolve) {
                    var im = new Image();
                    im.onload = function () { resolve(' · ' + im.naturalWidth + '×' + im.naturalHeight); };
                    im.onerror = function () { resolve(''); };
                    im.src = S.result.images[0];
                });
            } catch (ignore) {}
            toast('已生成 ' + S.result.images.length + ' 张' + sizeNote + '，可在第 4 步验收并回贴');
            if (root.AuroraAppApi && typeof root.AuroraAppApi.notifyDone === 'function') {
                root.AuroraAppApi.notifyDone('Aurora Studio · 快速生成完成', '共 ' + S.result.images.length + ' 张，等待回贴');
            }
            try {
                var step = $('StepApply');
                if (step && step.scrollIntoView) step.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
            } catch (ignore) {}
        } catch (err) {
            var msg = (err && err.message) ? err.message : String(err);
            var canceled = abort.signal.aborted || msg === '已取消生成';
            if (canceled) {
                toast('已取消生成');
                log('warn', '用户取消生成');
                if (root.AuroraAppApi && typeof root.AuroraAppApi.quickFinish === 'function') {
                    try { root.AuroraAppApi.quickFinish(pendingId, { error: '已取消生成' }); } catch (ignore) {}
                }
            } else {
                showGenError('出图未完成', explainGenError(msg));
                toast('生成失败：' + msg, true);
                log('err', '生成失败：' + msg);
                if (root.AuroraAppApi && typeof root.AuroraAppApi.quickFinish === 'function') {
                    try { root.AuroraAppApi.quickFinish(pendingId, { error: msg }); } catch (ignore) {}
                }
            }
        } finally {
            clearInterval(timer);
            renderProgress('');
            setBusy(false);
            S.abort = null;
        }
    }

    async function placeResult(imageIndex, useGroup) {
        var rec = S.result;
        if (!rec) return;
        if (!psReady()) { toast('Photoshop 未连接，无法回贴', true); return; }
        var idx = typeof imageIndex === 'number' ? imageIndex : rec.index;
        var url = rec.images[idx];
        if (!url) return;
        var placeBtn = $('PlaceResult');
        if (placeBtn) placeBtn.disabled = true;
        try {
            var maskMode = ($('SelMaskMode') && $('SelMaskMode').value) || 'revealAll';
            var fitMode = ($('SelFitMode') && $('SelFitMode').value) || 'smart';
            var colorOn = !!($('ChkColorMatch') && $('ChkColorMatch').checked);
            var method = ($('SelColorMethod') && $('SelColorMethod').value) || 'wavelet';
            var strength = Number(($('RngColorStrength') && $('RngColorStrength').value) || 85);
            var res = await root.HuanmengPlace.placeOrOpen(url, {
                documentId: rec.docId,
                bounds: rec.bounds,
                mode: fitMode,
                layerMask: maskMode !== 'none',
                groupMask: !!useGroup,
                groupName: useGroup ? ('Lumina 快速生成 · ' + new Date().toLocaleTimeString('zh-CN', { hour12: false })) : null,
                layerName: 'Lumina 快速 · ' + rec.modelName + (rec.images.length > 1 ? (' #' + (idx + 1)) : ''),
                colorMatch: colorOn ? { method: method, strength: strength } : null
            });
            rec.placed = true;
            renderResult();
            var warn = res && res.colorMatch && res.colorMatch.requested && !res.colorMatch.applied;
            if (warn) toast('已回贴，但融合校色未生效：' + (res.colorMatch.error || ''), true);
            else toast('已回贴到 Photoshop');
            log('ok', '已回贴到 PS · ' + rec.modelName + ' #' + (idx + 1));
        } catch (err) {
            toast('回贴失败：' + ((err && err.message) || err), true);
            log('err', '回贴失败：' + ((err && err.message) || err));
        } finally {
            if (placeBtn) placeBtn.disabled = false;
        }
    }

    async function placeAll() {
        var rec = S.result;
        if (!rec || !rec.images.length) return;
        for (var i = 0; i < rec.images.length; i++) {
            await placeResult(i, true);
        }
    }

    /* ---------------- AI 润色 ---------------- */

    function cleanPolished(raw) {
        var text = String(raw || '').trim();
        text = text.replace(/^```[a-zA-Z]*\s*/, '').replace(/```\s*$/, '').trim();
        var m = text.match(/^["“「']([\s\S]*)["”」']$/);
        if (m) text = m[1].trim();
        text = text.replace(/^(润色后的?提示词|提示词|优化后的?提示词)[:：]\s*/, '');
        return text.trim();
    }

    async function runPolish() {
        var pEl = promptEl();
        if (!pEl) return;
        var btn = $('PolishPrompt');
        var label = $('PolishBtnText');
        if (S.polishBusy) {
            if (S.polishAbort) { try { S.polishAbort.abort(); } catch (ignore) {} }
            return;
        }
        var target = null;
        try {
            if (root.AuroraAppApi && typeof root.AuroraAppApi.polishTarget === 'function') {
                target = root.AuroraAppApi.polishTarget();
            }
        } catch (ignore) {}
        if (!target) { toast('请先在「设置」中配置任一对话渠道的 API Key', true); return; }

        var rawPrompt = String(pEl.value || '').trim();
        var msg = compileNow();
        var srcText = rawPrompt
            ? (msg.ok ? msg.userPrompt : rawPrompt)
            : '请根据当前 PS 选区画面，给出一段专业局部精修提示词。';

        var abort = new AbortController();
        S.polishAbort = abort;
        S.polishBusy = true;
        if (btn) btn.disabled = true;
        if (label) label.textContent = '润色中…';
        try {
            var built = (Presets() && typeof Presets().buildPolishMessages === 'function')
                ? Presets().buildPolishMessages({ presetId: S.activePresetId, userPrompt: srcText, bounds: S.context && S.context.bounds, settings: settings() })
                : { system: '你是顶级商业修图师，请把用户的修图意图改写成专业中文修图指令。', user: srcText };
            var res = await root.HuanmengProviderApi.chat({
                provider: target.provider,
                model: target.model,
                messages: [
                    { role: 'system', content: built.system },
                    { role: 'user', content: built.user }
                ],
                settings: settings(),
                signal: abort.signal
            });
            if (abort.signal.aborted) return;
            if (!res || !res.success || !res.text) {
                toast('润色失败：' + ((res && res.error) || '返回为空'), true);
                return;
            }
            var polished = cleanPolished(res.text);
            if (!polished) { toast('润色结果为空，请重试', true); return; }
            S.lastPolishOriginal = pEl.value;
            pEl.value = polished;
            if ($('RevertPolish')) $('RevertPolish').hidden = false;
            renderIntentPromptArea();
            saveDraftNow();
            toast('提示词已润色（可点「还原」回退）');
        } catch (err) {
            if (abort.signal.aborted) return;
            toast('润色失败：' + ((err && err.message) || err), true);
        } finally {
            S.polishBusy = false;
            S.polishAbort = null;
            if (btn) btn.disabled = false;
            if (label) label.textContent = 'AI 润色';
        }
    }

    /* ---------------- 事件绑定 ---------------- */

    function bind() {
        // STEP 1
        var thumb = $('CaptureThumb');
        if (thumb) thumb.addEventListener('click', function () { renderSourceThumb(true); });
        var syncBtn = $('SyncSource');
        if (syncBtn) syncBtn.addEventListener('click', function () { refreshContext(false); });
        var grab = $('GrabRefSelection');
        if (grab) grab.addEventListener('click', grabRefFromSelection);
        var addRef = $('AddRef');
        var fileInput = $('RefFileInput');
        if (addRef && fileInput) {
            addRef.addEventListener('click', function () { fileInput.click(); });
            fileInput.addEventListener('change', function () {
                var files = Array.prototype.slice.call(fileInput.files || []);
                files.forEach(function (file) {
                    if (!/^image\//i.test(file.type || '')) return;
                    readFileAsDataUrl(file, function (url) {
                        if (url) pushReferenceImage(url, '本地图');
                    });
                });
                fileInput.value = '';
            });
        }
        var refStrip = $('RefStrip');
        if (refStrip) {
            refStrip.addEventListener('click', function (ev) {
                var btn = ev.target && ev.target.closest ? ev.target.closest('[data-remove-ref]') : null;
                if (!btn) return;
                var id = btn.getAttribute('data-remove-ref');
                S.referenceImages = S.referenceImages.filter(function (r) { return r.id !== id; });
                renderRefStrip();
                renderIntentPromptArea();
            });
        }

        var maskPick = $('MaskPick');
        var maskFile = $('MaskFileInput');
        if (maskPick && maskFile) {
            maskPick.addEventListener('click', function () { maskFile.click(); });
            maskFile.addEventListener('change', function () {
                var file = (maskFile.files || [])[0];
                if (file) {
                    if (!/^image\//i.test(file.type || '')) {
                        toast('请选择一张图片作为蒙版', true);
                    } else {
                        readFileAsDataUrl(file, function (url) {
                            if (!url) { toast('蒙版读取失败，请重试', true); return; }
                            S.maskDataUrl = url;
                            renderMaskUi();
                            toast('蒙版已启用：白色重绘、黑色保留原样');
                        });
                    }
                }
                maskFile.value = '';
            });
        }
        var maskClear = $('MaskClear');
        if (maskClear) {
            maskClear.addEventListener('click', function () {
                S.maskDataUrl = '';
                renderMaskUi();
                toast('已移除蒙版');
            });
        }

        // STEP 2
        var catRail = $('CategoryRail');
        if (catRail) {
            catRail.addEventListener('click', function (ev) {
                var tab = ev.target && ev.target.closest ? ev.target.closest('.cat-tab') : null;
                if (!tab) return;
                S.activeCategory = tab.dataset.catId || 'bg';
                renderCategoryRail();
                renderPresetRail();
            });
        }
        var presetRail = $('PresetRail');
        if (presetRail) {
            presetRail.addEventListener('click', function (ev) {
                var tab = ev.target && ev.target.closest ? ev.target.closest('.preset-tab') : null;
                if (!tab) return;
                selectPreset(tab.dataset.presetId);
            });
        }
        var freeBtn = $('FreeMode');
        if (freeBtn) freeBtn.addEventListener('click', function () { enterFreeMode({ keepCurrentText: false }); });
        var toggleView = $('ToggleParamView');
        if (toggleView) {
            toggleView.addEventListener('click', function () {
                S.forceTextView = !S.forceTextView;
                renderIntentPromptArea();
            });
        }
        var clearBtn = $('ClearPrompt');
        if (clearBtn) {
            clearBtn.addEventListener('click', function () {
                var panel = $('ParamPanel');
                if (panel && !panel.hidden) {
                    var ex = $('ExtraPromptInput');
                    if (ex) ex.value = '';
                } else if (promptEl()) {
                    promptEl().value = '';
                }
                saveDraftNow();
                renderIntentPromptArea();
                updatePromptHeadUi();
            });
        }
        var pEl = promptEl();
        if (pEl) {
            pEl.addEventListener('input', function () {
                updateCharCount();
                saveDraftSoon();
                if (Presets()) {
                    var hasInteractive = Presets().hasParams(pEl.value) || Presets().hasFields(pEl.value);
                    var toggleBtn = $('ToggleParamView');
                    if (toggleBtn) toggleBtn.hidden = !hasInteractive;
                    refreshCompiledPreview();
                }
            });
            pEl.addEventListener('keydown', function (ev) {
                if ((ev.ctrlKey || ev.metaKey) && ev.key === 'Enter') {
                    ev.preventDefault();
                    handleGenerate();
                }
            });
        }
        var extraInput = $('ExtraPromptInput');
        if (extraInput) {
            extraInput.addEventListener('input', function () {
                saveDraftSoon();
                refreshCompiledPreview();
                updatePromptHeadUi();
            });
        }
        var sysInput = $('SysInstrInput');
        if (sysInput) {
            sysInput.addEventListener('input', function () {
                var dot = $('SysInstrDot');
                if (dot) dot.hidden = !String(sysInput.value || '').trim();
                saveDraftSoon();
            });
        }
        var chipsBtn = $('ToggleChips');
        if (chipsBtn) {
            chipsBtn.addEventListener('click', function () {
                S.chipsOpen = !S.chipsOpen;
                chipsBtn.setAttribute('aria-expanded', S.chipsOpen ? 'true' : 'false');
                var bar = $('ChipsBar');
                if (bar) bar.hidden = !S.chipsOpen;
            });
        }
        var chipsBar = $('ChipsBar');
        if (chipsBar) {
            chipsBar.addEventListener('click', function (ev) {
                var chip = ev.target && ev.target.closest ? ev.target.closest('.chip-btn') : null;
                if (!chip) return;
                var text = chip.dataset.text || '';
                var panel = $('ParamPanel');
                if (panel && !panel.hidden) {
                    var ex = $('ExtraPromptInput');
                    if (ex) {
                        ex.value = (String(ex.value || '').trim() ? String(ex.value).trim() + '\n' : '') + text;
                        refreshCompiledPreview();
                    }
                } else if (promptEl()) {
                    promptEl().value = (String(promptEl().value || '').trim() ? String(promptEl().value).trim() + '\n' : '') + text;
                    renderIntentPromptArea();
                }
                chip.classList.add('is-active');
                saveDraftNow();
                toast('已追加：' + chip.textContent);
            });
        }
        var sysBtn = $('ToggleSysInstr');
        if (sysBtn) {
            sysBtn.addEventListener('click', function () {
                S.sysOpen = !S.sysOpen;
                sysBtn.setAttribute('aria-expanded', S.sysOpen ? 'true' : 'false');
                var wrap = $('SysInstrWrap');
                if (wrap) wrap.hidden = !S.sysOpen;
            });
        }
        var previewToggle = $('ToggleCompiledPreview');
        if (previewToggle) {
            previewToggle.addEventListener('click', function () {
                var wrap = $('CompiledPreviewWrap');
                if (!wrap) return;
                var open = wrap.hidden;
                wrap.hidden = !open;
                previewToggle.setAttribute('aria-expanded', open ? 'true' : 'false');
                previewToggle.textContent = open ? '收起实发指令 ▴' : '查看实发指令 ▾';
                var copyBtn = $('CopyCompiledPrompt');
                if (copyBtn) copyBtn.hidden = !open;
                if (open) refreshCompiledPreview();
            });
        }
        var copyBtn = $('CopyCompiledPrompt');
        if (copyBtn) {
            copyBtn.addEventListener('click', function () {
                var textEl = $('CompiledPreviewText');
                var text = textEl ? textEl.textContent : '';
                if (!text) return;
                try {
                    if (root.ZhuangDesktop && root.ZhuangDesktop.copyText) root.ZhuangDesktop.copyText(text);
                    else if (root.navigator && root.navigator.clipboard) root.navigator.clipboard.writeText(text);
                    toast('已复制实发指令');
                } catch (ignore) { toast('复制失败', true); }
            });
        }
        var restoreBtn = $('RestorePresetDefaults');
        if (restoreBtn) {
            restoreBtn.addEventListener('click', function () {
                if (!S.activePresetId || !Presets()) return;
                Presets().clearPresetMemory(S.activePresetId);
                var preset = Presets().getPresetById(S.activePresetId);
                if (preset && promptEl()) promptEl().value = preset.defaultUserPrompt || '';
                renderIntentPromptArea();
                saveDraftNow();
                toast('已还原预设默认值');
            });
        }
        var polishBtn = $('PolishPrompt');
        if (polishBtn) polishBtn.addEventListener('click', runPolish);
        var revertBtn = $('RevertPolish');
        if (revertBtn) {
            revertBtn.addEventListener('click', function () {
                if (S.lastPolishOriginal == null) return;
                if (promptEl()) promptEl().value = S.lastPolishOriginal;
                S.lastPolishOriginal = null;
                revertBtn.hidden = true;
                renderIntentPromptArea();
                saveDraftNow();
                toast('已还原润色前原文');
            });
        }
        var openPresets = $('OpenPresets');
        if (openPresets) {
            openPresets.addEventListener('click', function () {
                if (root.AuroraAppApi && root.AuroraAppApi.setPage) root.AuroraAppApi.setPage('presets');
            });
        }

        // STEP 3
        var provSel = $('ImageProvider');
        if (provSel) {
            provSel.addEventListener('change', function () {
                var ch = provSel.value;
                var models = collectModels(ch);
                saveSettings({ activeChannel: ch, imgModel: models.length ? models[0].value : (ch + '/') });
                renderSpec();
            });
        }
        var modelSel = $('ImageModel');
        if (modelSel) {
            modelSel.addEventListener('change', function () {
                saveSettings({ imgModel: modelSel.value });
                renderSpec();
            });
        }
        var probe = $('ProbeModels');
        if (probe) {
            probe.addEventListener('click', async function () {
                var ch = currentChannel();
                if (!ch) { toast('请先在「设置」中填写任一渠道 Key', true); return; }
                if (!root.HuanmengProviderApi || typeof root.HuanmengProviderApi.listModels !== 'function') {
                    renderSpec();
                    return;
                }
                probe.textContent = '拉取中…';
                try {
                    var res = await root.HuanmengProviderApi.listModels({ provider: ch, settings: settings() });
                    if (!res || !res.success) {
                        toast('拉取模型失败：' + ((res && res.error) || '未知错误'), true);
                        renderSpec();
                        return;
                    }
                    var fieldMap = {
                        momo: 'momoCustomModels',
                        newapi: 'newApiCustomModels',
                        grs: 'grsCustomModels',
                        google: 'googleCustomModels',
                        'vertex-ai': 'vertexCustomModels'
                    };
                    var field = fieldMap[ch];
                    if (field && res.image && res.image.length) {
                        var patch = {};
                        patch[field] = res.image.join(', ');
                        saveSettings(patch);
                    }
                    renderSpec();
                    toast('已自动获取 ' + ((res.image || []).length) + ' 个生图模型');
                } catch (err) {
                    toast('拉取模型失败：' + ((err && err.message) || err), true);
                } finally {
                    probe.textContent = '探测';
                }
            });
        }
        var resSel = $('Resolution');
        if (resSel) resSel.addEventListener('change', function () { saveSettings({ imageResolution: resSel.value }); renderSpec(); });
        var ratioSel = $('AspectRatio');
        if (ratioSel) ratioSel.addEventListener('change', function () { saveSettings({ imageAspectRatio: ratioSel.value }); });
        var thinkSel = $('ThinkingLevel');
        if (thinkSel) thinkSel.addEventListener('change', function () { saveSettings({ googleThinkingLevel: thinkSel.value }); });
        var bgGroup = $('BgModeGroup');
        if (bgGroup) {
            bgGroup.addEventListener('click', function (ev) {
                var btn = ev.target && ev.target.closest ? ev.target.closest('[data-bg-mode]') : null;
                if (!btn) return;
                saveSettings({ googleBackground: btn.getAttribute('data-bg-mode') });
                renderSpec();
            });
        }
        var batchRng = $('RngBatchCount');
        if (batchRng) {
            batchRng.addEventListener('input', function () {
                var v = Math.max(1, Math.min(8, Number(batchRng.value) || 1));
                S.batchCount = v;
                batchRng.style.setProperty('--fill', (((v - 1) / 7) * 100).toFixed(1) + '%');
                var valEl = $('ValBatchCount');
                if (valEl) valEl.textContent = v + ' 张';
                Array.prototype.forEach.call(document.querySelectorAll('#lqBatchQuickGroup .batch-chip'), function (btn) {
                    btn.classList.toggle('is-active', Number(btn.getAttribute('data-batch')) === v);
                });
            });
            batchRng.addEventListener('change', function () { saveUi({ imageCount: S.batchCount }); });
        }
        var batchQuick = $('BatchQuickGroup');
        if (batchQuick) {
            batchQuick.addEventListener('click', function (ev) {
                var btn = ev.target && ev.target.closest ? ev.target.closest('[data-batch]') : null;
                if (!btn) return;
                var v = Number(btn.getAttribute('data-batch')) || 1;
                S.batchCount = v;
                saveUi({ imageCount: v });
                renderSpec();
            });
        }
        var engineBtn = $('ToggleEngineMore');
        if (engineBtn) {
            engineBtn.addEventListener('click', function () {
                S.engineMoreOpen = !S.engineMoreOpen;
                engineBtn.setAttribute('aria-expanded', S.engineMoreOpen ? 'true' : 'false');
                var panel = $('EngineMorePanel');
                if (panel) panel.hidden = !S.engineMoreOpen;
            });
        }
        var fmtGroup = $('OutputFmtGroup');
        if (fmtGroup) {
            fmtGroup.addEventListener('click', function (ev) {
                var btn = ev.target && ev.target.closest ? ev.target.closest('[data-out-fmt]') : null;
                if (!btn) return;
                saveSettings({ googleOutputFormat: btn.getAttribute('data-out-fmt') });
                renderSpec();
            });
        }
        var chkWeb = $('ChkGoogleSearch');
        if (chkWeb) chkWeb.addEventListener('change', function () { saveSettings({ googleWebSearch: chkWeb.checked }); renderSpec(); });
        var chkImg = $('ChkImageSearch');
        if (chkImg) chkImg.addEventListener('change', function () { saveSettings({ googleImageSearch: chkImg.checked }); renderSpec(); });
        var metaBtn = $('SpecSummaryMeta');
        if (metaBtn) {
            metaBtn.addEventListener('click', function () {
                if (root.AuroraAppApi && root.AuroraAppApi.setPage) root.AuroraAppApi.setPage('settings');
            });
        }
        var genBtn = $('Generate');
        if (genBtn) genBtn.addEventListener('click', handleGenerate);
        var savePresetBtn = $('SavePresetBtn');
        if (savePresetBtn) savePresetBtn.addEventListener('click', saveQuickAsPreset);
        var importPresetsBtn = $('ImportPresetsBtn');
        if (importPresetsBtn) importPresetsBtn.addEventListener('click', openQuickPresetImportModal);
        var dismissErr = $('DismissGenError');
        if (dismissErr) dismissErr.addEventListener('click', hideGenError);

        // STEP 4
        var prevCand = $('PrevCand');
        if (prevCand) prevCand.addEventListener('click', function () { selectCandidate((S.result ? S.result.index : 0) - 1); });
        var nextCand = $('NextCand');
        if (nextCand) nextCand.addEventListener('click', function () { selectCandidate((S.result ? S.result.index : 0) + 1); });
        var stagePrev = $('StagePrev');
        if (stagePrev) stagePrev.addEventListener('click', function () { selectCandidate((S.result ? S.result.index : 0) - 1); });
        var stageNext = $('StageNext');
        if (stageNext) stageNext.addEventListener('click', function () { selectCandidate((S.result ? S.result.index : 0) + 1); });
        var strip = $('ResultLayersStrip');
        if (strip) {
            strip.addEventListener('click', function (ev) {
                var card = ev.target && ev.target.closest ? ev.target.closest('[data-cand-index]') : null;
                if (!card) return;
                selectCandidate(Number(card.getAttribute('data-cand-index')) || 0);
            });
        }
        var stage = $('ResultStage');
        if (stage) {
            var stageHoldTimer = null;
            var stageHeld = false;
            var endStagePress = function () {
                if (stageHoldTimer) {
                    clearTimeout(stageHoldTimer);
                    stageHoldTimer = null;
                }
                stage.classList.remove('is-before-active');
            };
            stage.addEventListener('pointerdown', function (ev) {
                if (ev.target && ev.target.closest && ev.target.closest('.stage-nav-btn')) return;
                stageHeld = false;
                if (stageHoldTimer) clearTimeout(stageHoldTimer);
                stageHoldTimer = setTimeout(function () {
                    stageHeld = true;
                    stage.classList.add('is-before-active');
                }, 300);
            });
            ['pointerup', 'pointercancel', 'pointerleave'].forEach(function (t) {
                stage.addEventListener(t, endStagePress);
            });
            stage.addEventListener('click', function (ev) {
                if (ev.target && ev.target.closest && ev.target.closest('.stage-nav-btn')) return;
                if (stageHeld) {
                    stageHeld = false;
                    return;
                }
                if (!S.result || !S.result.images || !S.result.images.length) return;
                var url = S.result.images[S.result.index || 0];
                if (!url) return;
                if (root.AuroraAppApi && typeof root.AuroraAppApi.previewImage === 'function') {
                    root.AuroraAppApi.previewImage(url, S.result.prompt || '');
                }
            });
        }
        var viewAfter = $('ViewAfter');
        if (viewAfter) {
            viewAfter.addEventListener('click', function () {
                if (stage) stage.classList.remove('is-before-active');
                viewAfter.classList.add('is-active');
                if ($('ViewBefore')) $('ViewBefore').classList.remove('is-active');
            });
        }
        var viewBefore = $('ViewBefore');
        if (viewBefore) {
            viewBefore.addEventListener('click', function () {
                if (!stage) return;
                var on = !stage.classList.contains('is-before-active');
                stage.classList.toggle('is-before-active', on);
                viewBefore.classList.toggle('is-active', on);
                if (viewAfter) viewAfter.classList.toggle('is-active', !on);
            });
        }
        var cmToggle = $('ChkColorMatch');
        if (cmToggle) {
            cmToggle.addEventListener('change', function () {
                var box = $('CmControls');
                if (box) box.hidden = !cmToggle.checked;
            });
        }
        var strengthRng = $('RngColorStrength');
        if (strengthRng) {
            strengthRng.addEventListener('input', function () {
                var el = $('ValColorStrength');
                if (el) el.textContent = strengthRng.value + '%';
            });
        }
        var placeBtn = $('PlaceResult');
        if (placeBtn) placeBtn.addEventListener('click', function () { placeResult(); });
        var placeAllBtn = $('PlaceAllLayers');
        if (placeAllBtn) placeAllBtn.addEventListener('click', placeAll);
        var newDocBtn = $('OpenNewDoc');
        if (newDocBtn) {
            newDocBtn.addEventListener('click', async function () {
                if (!S.result) return;
                try {
                    await root.HuanmengPlace.placeOrOpen(S.result.images[S.result.index], { openAsNewDocument: true });
                    toast('已作为新画布打开');
                } catch (err) {
                    toast('打开失败：' + ((err && err.message) || err), true);
                }
            });
        }
        var retryBtn = $('Retry');
        if (retryBtn) retryBtn.addEventListener('click', function () { handleGenerate(); });
        var dismissResult = $('DismissResult');
        if (dismissResult) {
            dismissResult.addEventListener('click', function () {
                var box = $('ApplyCard');
                var step = $('StepApply');
                if (!box || !step) return;
                var collapsed = box.hidden;
                box.hidden = !collapsed;
                dismissResult.textContent = collapsed ? '收起' : '展开验收';
            });
        }
    }

    /* ---------------- 下拉框：改用 Aurora 弹层样式（替换系统原生下拉） ---------------- */

    var _selectPop = null;

    function closeSelectPop() {
        if (_selectPop && _selectPop.parentNode) _selectPop.parentNode.removeChild(_selectPop);
        _selectPop = null;
    }

    function optionItemHtml(opt, curValue) {
        if (!opt || opt.disabled) return '';
        var active = opt.value === curValue;
        var note = opt.getAttribute('data-note') || '';
        return '<div class="wx-pop-item' + (active ? ' is-active' : '') + '" data-opt-value="' + esc(opt.value) + '">' +
            '<span>' + esc(opt.textContent) + '</span>' +
            (note ? '<span class="wx-pop-note">' + esc(note) + '</span>' : '') +
        '</div>';
    }

    function openSelectPop(sel) {
        closeSelectPop();
        var rect = sel.getBoundingClientRect();
        var pop = document.createElement('div');
        pop.className = 'wx-popover lq-select-pop';
        pop.style.position = 'fixed';
        pop.style.zIndex = '9999';
        pop.style.left = Math.round(rect.left) + 'px';
        pop.style.right = 'auto';
        pop.style.bottom = 'auto';
        pop.style.top = Math.round(rect.bottom + 4) + 'px';
        pop.style.width = 'auto';
        pop.style.minWidth = Math.max(Math.round(rect.width), 280) + 'px';
        pop.style.maxWidth = '92vw';
        pop.style.maxHeight = '62vh';
        pop.style.overflowY = 'auto';
        pop.style.overscrollBehavior = 'contain';

        var html = '';
        var cur = sel.value;
        var children = sel.children;
        for (var i = 0; i < children.length; i++) {
            var node = children[i];
            if (node.tagName === 'OPTGROUP') {
                html += '<div class="wx-pop-group-title"><span class="wx-dot is-green"></span>' + esc(node.label) + '</div>';
                for (var j = 0; j < node.children.length; j++) {
                    html += optionItemHtml(node.children[j], cur);
                }
            } else if (node.tagName === 'OPTION') {
                html += optionItemHtml(node, cur);
            }
        }
        pop.innerHTML = html || '<div class="wx-pop-empty">暂无可选项</div>';
        document.body.appendChild(pop);
        _selectPop = pop;

        /* 高度按可用空间自适应，超出部分内部滚动 */
        var gap = 12;
        var spaceBelow = root.innerHeight - rect.bottom - gap;
        var spaceAbove = rect.top - gap;
        var openUp = spaceBelow < Math.min(260, spaceAbove) && spaceAbove > spaceBelow;
        pop.style.maxHeight = Math.max(160, Math.floor(openUp ? spaceAbove : spaceBelow)) + 'px';
        var popRect = pop.getBoundingClientRect();
        if (openUp) {
            pop.style.top = Math.max(gap, Math.round(rect.top - popRect.height - 4)) + 'px';
        } else {
            pop.style.top = Math.round(rect.bottom + 4) + 'px';
        }
        if (popRect.right > root.innerWidth - gap) {
            pop.style.left = Math.max(gap, Math.round(root.innerWidth - gap - popRect.width)) + 'px';
        }

        pop.addEventListener('click', function (ev) {
            var item = ev.target && ev.target.closest ? ev.target.closest('[data-opt-value]') : null;
            if (!item) return;
            sel.value = item.getAttribute('data-opt-value');
            closeSelectPop();
            try { sel.dispatchEvent(new Event('change', { bubbles: true })); } catch (ignore) {}
        });
    }

    function bindCustomSelects() {
        var list = document.querySelectorAll('#page-quick select');
        Array.prototype.forEach.call(list, function (sel) {
            if (sel.dataset.lqCustom === '1') return;
            sel.dataset.lqCustom = '1';
            sel.addEventListener('mousedown', function (ev) {
                ev.preventDefault();
                openSelectPop(sel);
            });
            sel.addEventListener('keydown', function (ev) {
                if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); openSelectPop(sel); }
                else if (ev.key === 'Escape') closeSelectPop();
            });
        });
    }

    document.addEventListener('mousedown', function (ev) {
        if (!_selectPop) return;
        if (ev.target && _selectPop.contains(ev.target)) return;
        closeSelectPop();
    }, true);
    root.addEventListener('resize', closeSelectPop);
    /* 只在弹层外的页面滚动时才收起；弹层内部滚动（滚轮翻模型列表）必须保留 */
    root.addEventListener('scroll', function (ev) {
        if (!_selectPop) return;
        var target = ev && ev.target;
        if (target && target.nodeType === 1 && _selectPop.contains(target)) return;
        closeSelectPop();
    }, true);

    /* ---------------- 挂载 ---------------- */

    function applyTheme() {
        var host = document.getElementById('page-quick');
        if (!host) return;
        var theme = 'light';
        try {
            var t = String(uiState().theme || 'gray');
            theme = t === 'dark' ? 'darker' : 'light';
        } catch (ignore) {}
        host.setAttribute('data-theme', theme);
        host.setAttribute('data-accent', 'green');
    }

    function restoreDraft() {
        if (!S.booted) return;
        var draft = storageGet(KEY_DRAFT, '');
        var extra = storageGet(KEY_EXTRA, '');
        var sys = storageGet(KEY_SYS, '');
        var lastPreset = storageGet(KEY_LAST_PRESET, '');
        if (extra && $('ExtraPromptInput')) $('ExtraPromptInput').value = extra;
        if (sys && $('SysInstrInput')) {
            $('SysInstrInput').value = sys;
            var dot = $('SysInstrDot');
            if (dot) dot.hidden = !String(sys).trim();
        }
        if (lastPreset && Presets() && Presets().getPresetById(lastPreset)) {
            selectPreset(lastPreset, { silent: true, scrollIntoView: false });
            return;
        }
        if (draft && promptEl()) promptEl().value = draft;
        renderCategoryRail();
        renderPresetRail();
        renderIntentPromptArea();
    }

    function mount() {
        if (!document.getElementById('lqPromptInput')) return;
        applyTheme();
        if (S.mounted) {
            refreshContext(true);
            renderSpec();
            return;
        }
        S.mounted = true;
        bind();
        bindCustomSelects();
        renderQuickChips();
        renderRefStrip();
        renderMaskUi();
        renderSpec();
        renderSource();
        updateCharCount();
        bootSources(function () {
            restoreDraft();
            if (!S.booted) {
                toast('预设库加载失败，请重新安装完整版本', true);
                renderIntentPromptArea();
            } else {
                exportPresetsToApp();
            }
        });
        refreshContext(true);
    }

    root.AuroraQuickLumina = {
        mount: mount,
        refreshContext: function () { return refreshContext(true); },
        onSettingsChanged: function () { renderSpec(); },
        onThemeChanged: function () { applyTheme(); },
        openPresetImport: openQuickPresetImportModal,
        importPresetsJson: applyQuickPresetImport
    };
})(typeof window !== 'undefined' ? window : this);
