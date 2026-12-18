/* ============================================================================
 * presets.js — Lumina AI 预设库引擎（纯净 Nano Banana 3 专版 9 大分类 + 滑块/填空兼容）
 *
 * 核心原则：
 *   1. 内置纯净原子化 Nano Banana 3 专属高信噪比预设，按 9 大实修分类直出顶部快切条
 *   2. 兼容外部导入的参数滑块与填空 JSON 格式：
 *        · // @param:中文名": 1.00 / "@param:key": 0.65 / _label / _desc
 *        · 老版简化格式 @NAME "中文名": 0.5
 *        · // MODULE_START:名称 ... // MODULE_END:名称（任意主参数归零自动整块剔除）
 *        · 【填空:字段名=默认值】（同名自动同步，发送前净化去壳）
 *   3. 按预设记忆滑块/填空微调（原预设永不改写，一键还原默认值）
 *   4. 支持「自由输入」模式 + 滑块模式下随时追加「补充提示词」
 *   5. 收藏、实时检索、自定义预设 CRUD、外部 JSON 导入/导出
 * ============================================================================ */
(function (root, factory) {
    'use strict';
    var api = factory(root);
    if (typeof module === 'object' && module.exports) module.exports = api;
    if (root) root.LuminaPresets = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
    'use strict';

    var CUSTOM_PRESETS_KEY = 'lumina_ai_custom_presets_v2';
    var FAVORITES_KEY = 'lumina_ai_preset_favs_v1';
    var MEMORY_KEY = 'lumina_ai_preset_memory_v1';
    var MEMORY_MAX = 120;

    function getNb3Data() {
        if (root && root.LuminaNb3PresetsData) return root.LuminaNb3PresetsData;
        if (typeof require === 'function') {
            try { return require('./nb3-presets-data.js'); } catch (e) {}
        }
        return { CATEGORIES: [{ id: 'other', name: '其他' }], PRESETS: [], compileNb3Prompt: null };
    }

    /** 常用专业修图短语（自由输入或补充要求时一键追加） */
    var QUICK_CHIPS = [
        { label: '不加对比度', text: 'Keep original global contrast, gamma, and black point matched to the input—zero contrast boost, zero crushed shadows, and zero S-curve darkening.' },
        { label: '保留真实纹理', text: '完整保留皮肤毛孔与原生材质纹理' },
        { label: '自然光影过渡', text: '与周围环境光影、色温和影调无缝自然过渡' },
        { label: '主体不变', text: '严格保持人物五官神态与未指定区域完全不变' },
        { label: '电影柔光', text: '柔和通透的电影级漫反射光影' },
        { label: '去除杂乱背景', text: '背景干净整洁、自然景深虚化' },
        { label: '商业质感', text: '高端商业摄影质感，画面干净克制无塑料感' }
    ];

    /* ========================================================================
     * 参数滑块 (@param / @NAME) + 【填空】解析与净化编译引擎
     * ======================================================================== */

    function rxEsc(s) {
        return String(s == null ? '' : s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }

    function isParamMetaKey(key) {
        return /_(?:desc|label|note|range)$/i.test(String(key || ''));
    }

    function hasParams(text) {
        if (!text) return false;
        var s = String(text);
        var rNew = /"?@param:([^"\s:]+?)"?\s*:\s*("[^"]*"|[-\d.]+)/g;
        var m;
        while ((m = rNew.exec(s)) !== null) {
            if (isParamMetaKey(m[1])) continue;
            if (!isNaN(parseFloat(m[2]))) return true;
        }
        var rOld = /@([A-Za-z_][\w]*)(?:\s*["“]([^"“”]*)["”])?\s*[:：]\s*([\d.]+)/g;
        while ((m = rOld.exec(s)) !== null) {
            var before = s.charAt(m.index - 1);
            if (before === ':' || before === '"') continue;
            if (!isNaN(parseFloat(m[3]))) return true;
        }
        return false;
    }

    function hasFields(text) {
        return !!text && /【填空:[^=】]+?(?:=[^】]*)?】/.test(String(text));
    }

    function parseParams(text) {
        var s = String(text || '');
        var params = [];
        var labelMap = {};
        var descMap = {};
        var rangeMap = {};
        var seen = {};
        var rNew = /"?@param:([^"\s:]+?)"?\s*:\s*("[^"]*"|[-\d.]+)/g;
        var m;
        while ((m = rNew.exec(s)) !== null) {
            var raw = m[1];
            var val = m[2];
            var str = val.charAt(0) === '"' ? val.slice(1, -1) : val;
            if (raw.slice(-5) === '_desc') { descMap[raw.slice(0, -5)] = str; continue; }
            if (raw.slice(-6) === '_label') { labelMap[raw.slice(0, -6)] = str; continue; }
            if (raw.slice(-6) === '_range') { rangeMap[raw.slice(0, -6)] = str; continue; }
            if (raw.slice(-5) === '_note') continue;
            var v = parseFloat(val);
            if (isNaN(v) || seen[raw]) continue;
            seen[raw] = true;
            params.push({ name: raw, value: Math.max(0, Math.min(1, v)), fmt: 'new' });
        }
        // 兼容老版简化格式 @NAME "中文名": 0.5
        var rOld = /@([A-Za-z_][\w]*)(?:\s*["“]([^"“”]*)["”])?\s*[:：]\s*([\d.]+)/g;
        while ((m = rOld.exec(s)) !== null) {
            var n = m[1];
            if (seen[n]) continue;
            var before = s.charAt(m.index - 1);
            if (before === ':' || before === '"') continue;
            var ov = parseFloat(m[3]);
            if (isNaN(ov)) continue;
            seen[n] = true;
            params.push({ name: n, label: m[2] || n, value: Math.max(0, Math.min(1, ov)), fmt: 'old' });
        }
        for (var i = 0; i < params.length; i++) {
            var p = params[i];
            p.label = labelMap[p.name] || p.label ||
                (/^[A-Za-z_][\w]*$/.test(p.name)
                    ? p.name.replace(/_/g, ' ').replace(/\b[a-z]/g, function (c) { return c.toUpperCase(); })
                    : p.name);
            p.desc = descMap[p.name] || '';
            var rng = rangeMap[p.name] || '';
            p.rangeText = rng;
            if (rng && rng.indexOf('|') > -1) {
                var parts = rng.split('|');
                p.leftHint = String(parts[0] || '').trim();
                p.rightHint = String(parts.slice(1).join('|') || '').trim();
            } else {
                p.leftHint = '';
                p.rightHint = '';
            }
        }
        return { params: params, labelMap: labelMap, descMap: descMap, rangeMap: rangeMap };
    }

    function parseFieldOptionTokens(rawStr) {
        var s = String(rawStr || '').trim();
        if (!s) return [];
        var sep = s.indexOf('|') > -1 ? '|' : (s.indexOf('/') > -1 ? '/' : (s.indexOf('、') > -1 ? '、' : ''));
        var parts = sep ? s.split(sep) : [s];
        var out = [];
        var seen = {};
        for (var i = 0; i < parts.length; i++) {
            var item = String(parts[i] || '').trim();
            if (!item) continue;
            var eqIdx = item.indexOf('=');
            var label = eqIdx > 0 ? item.slice(0, eqIdx).trim() : item;
            var value = eqIdx > 0 ? item.slice(eqIdx + 1).trim() : item;
            if (!label || !value || seen[value]) continue;
            seen[value] = true;
            out.push({ label: label, value: value });
        }
        return out;
    }

    function parseFields(text) {
        var s = String(text || '');
        var out = [];
        var seen = {};
        var optMap = {};
        // 支持自定义预设在注释中声明候选项：// @field:血统方向_options: 欧亚混血 / 欧美立体 / 日系清秀 / 韩系贵气
        var rOpt = /\/\/\s*@field:([^\s:：]+?)_options\s*[:：]\s*([^\r\n]+)/g;
        var om;
        while ((om = rOpt.exec(s)) !== null) {
            optMap[om[1].trim()] = parseFieldOptionTokens(om[2]);
        }
        var r = /【填空:([^=】]+?)(?:=([^】]*))?】/g;
        var m;
        while ((m = r.exec(s)) !== null) {
            if (seen[m[1]]) continue;
            seen[m[1]] = true;
            out.push({
                name: m[1],
                value: m[2] != null ? m[2] : '',
                options: optMap[m[1]] || []
            });
        }
        // 兼容仅有 1 个填空且注释中写有「填空支持：A / B / C」的自定义模板
        if (out.length === 1 && !out[0].options.length) {
            var supMatch = s.match(/\/\/[^\r\n]*填空(?:支持|可选|可改)\s*[:：]\s*([^\r\n]+)/);
            if (supMatch) {
                out[0].options = parseFieldOptionTokens(supMatch[1]);
            }
        }
        return out;
    }

    function extractParam(text, name, fmt) {
        var s = String(text || '');
        var re = fmt === 'old'
            ? new RegExp('@' + rxEsc(name) + '(?:\\s*["“][^"“”]*["”])?\\s*[:：]\\s*([\\d.]+)')
            : new RegExp('"?@param:' + rxEsc(name) + '"?\\s*:\\s*([-\\d.]+)');
        var m = re.exec(s);
        return m ? m[1] : null;
    }

    function extractField(text, name) {
        var m = new RegExp('【填空:' + rxEsc(name) + '(?:=([^】]*))?】').exec(String(text || ''));
        return m ? (m[1] || '') : null;
    }

    function setParamInText(text, name, value, fmt) {
        var s = String(text || '');
        var v = Math.max(0, Math.min(1, Number(value)));
        if (!isFinite(v)) v = 0;
        var formatted = v.toFixed(2);
        if (fmt === 'old') {
            return s.replace(
                new RegExp('(@' + rxEsc(name) + '(?:\\s*["“][^"“”]*["”])?\\s*[:：]\\s*)[\\d.]+', 'g'),
                '$1' + formatted
            );
        }
        return s.replace(
            new RegExp('("?@param:' + rxEsc(name) + '"?\\s*:\\s*)[-\\d.]+', 'g'),
            '$1' + formatted
        );
    }

    function setFieldInText(text, name, val) {
        var safe = String(val == null ? '' : val).replace(/[【】]/g, '');
        return String(text || '').replace(
            new RegExp('【填空:' + rxEsc(name) + '(?:=[^】]*)?】', 'g'),
            function () { return '【填空:' + name + '=' + safe + '】'; }
        );
    }

    function normalizeDuplicateFields(text) {
        var fields = parseFields(text);
        if (!fields.length) return String(text || '');
        var canon = {};
        for (var i = 0; i < fields.length; i++) canon[fields[i].name] = fields[i].value;
        return String(text || '').replace(/【填空:([^=】]+?)(?:=([^】]*))?】/g, function (mm, nm) {
            return (nm in canon) ? ('【填空:' + nm + '=' + canon[nm] + '】') : mm;
        });
    }

    /**
     * 发送前提示词净化编译器（sanitizePrompt）：
     *   ① 【填空:名=值】→ 同名取第一个值并剥除标记外壳
     *   ② 若含 // MODULE_START: 结构，扫描每个模块块：
     *      任意数值型 @param 为 0（忽略 _desc/_label/_note/_range）→ 整块删除
     *   ③ 原文永不改写，仅作用于发送给模型的最终副本
     */
    function sanitizePrompt(rawPrompt) {
        var text = String(rawPrompt || '');
        var fillFirst = {};
        text.replace(/【填空:([^=】]+?)(?:=([^】]*))?】/g, function (m, name, val) {
            if (!(name in fillFirst)) fillFirst[name] = (val != null ? val : '');
            return m;
        });
        text = text.replace(/【填空:([^=】]+?)(?:=([^】]*))?】/g, function (m, name, val) {
            return (name in fillFirst) ? fillFirst[name] : (val != null ? val : '');
        });
        text = text.replace(/^[ \t]*\/\/\s*@field:[^\r\n]*\r?\n?/gm, '');
        if (text.indexOf('// MODULE_START:') === -1) return text.trim();
        text = text.replace(/\/\/ MODULE_START:([^\r\n]+)[\s\S]*?\/\/ MODULE_END:\1/g, function (block) {
            var paramReg = /"?@param:([^"\s:]+?)"?\s*:\s*([-\d.]+)/g;
            var m;
            while ((m = paramReg.exec(block)) !== null) {
                if (isParamMetaKey(m[1])) continue;
                if (parseFloat(m[2]) === 0) return '';
            }
            return block;
        });
        return text.replace(/\n{3,}/g, '\n\n').trim();
    }

    /* ========================================================================
     * 参数记忆（按预设 ID 记忆用户微调，绝不改写原预设，支持一键还原默认值）
     * ======================================================================== */

    function loadAllMemory() {
        try {
            if (!root || !root.localStorage) return {};
            var raw = root.localStorage.getItem(MEMORY_KEY);
            if (!raw) return {};
            var obj = JSON.parse(raw);
            return obj && typeof obj === 'object' ? obj : {};
        } catch (e) {
            return {};
        }
    }

    function saveAllMemory(obj) {
        try {
            if (root && root.localStorage) {
                root.localStorage.setItem(MEMORY_KEY, JSON.stringify(obj || {}));
            }
        } catch (e) {}
    }

    function computeTemplateSig(text) {
        var s = String(text || '');
        var h = 2166136261;
        for (var i = 0; i < s.length; i++) {
            h ^= s.charCodeAt(i);
            h = Math.imul(h, 16777619);
        }
        return s.length + ':' + ((h >>> 0).toString(16));
    }

    function rememberAdjustment(presetId, type, name, value, fmt, origValue, factorySig) {
        if (!presetId) return;
        var all = loadAllMemory();
        var rec = all[presetId] || (all[presetId] = { f: {}, p: {}, orig: { f: {}, p: {} } });
        rec.f = rec.f || {};
        rec.p = rec.p || {};
        rec.orig = rec.orig || { f: {}, p: {} };
        if (factorySig) {
            rec.factorySig = String(factorySig);
        } else if (!rec.factorySig) {
            var basePreset = getPresetById(presetId);
            if (basePreset && basePreset.defaultUserPrompt) {
                rec.factorySig = computeTemplateSig(basePreset.defaultUserPrompt);
            }
        }
        var bucket = type === 'f' ? 'f' : 'p';
        if (origValue != null && !(name in rec.orig[bucket])) {
            rec.orig[bucket][name] = origValue;
        }
        if (type === 'f') rec.f[name] = value;
        else rec.p[name] = { v: value, fmt: fmt || 'new' };
        rec.ts = Date.now();
        var keys = Object.keys(all);
        if (keys.length > MEMORY_MAX) {
            keys.sort(function (a, b) { return (all[a].ts || 0) - (all[b].ts || 0); });
            for (var i = 0; i < keys.length - MEMORY_MAX; i++) delete all[keys[i]];
        }
        saveAllMemory(all);
    }

    function hasPresetMemory(presetId) {
        if (!presetId) return false;
        var rec = loadAllMemory()[presetId];
        return !!(rec && ((rec.f && Object.keys(rec.f).length) || (rec.p && Object.keys(rec.p).length)));
    }

    function applyPresetMemory(presetId, baseText) {
        var text = String(baseText || '');
        if (!presetId || !text) return { text: text, changed: false, invalidated: false };
        var all = loadAllMemory();
        var rec = all[presetId];
        if (!rec) return { text: text, changed: false, invalidated: false };
        var curSig = computeTemplateSig(text);
        // 若内置预设模板在升级/热更新后发生变化（如新增滑块、修改默认值或配方升级），自动作废旧记忆，
        // 防止旧版本滑块值静默覆盖新版实测默认参数导致出图偏移！
        if (rec.factorySig && rec.factorySig !== curSig) {
            delete all[presetId];
            saveAllMemory(all);
            return { text: text, changed: false, invalidated: true };
        }
        var changed = false;
        var prevOrig = rec.orig || { f: {}, p: {} };
        rec.orig = { f: {}, p: {} };
        rec.factorySig = curSig;
        Object.keys(rec.f || {}).forEach(function (name) {
            var cur = extractField(text, name);
            if (cur === null) { delete rec.f[name]; return; }
            if (prevOrig.f && (name in prevOrig.f) && String(prevOrig.f[name]) !== String(cur)) {
                delete rec.f[name];
                return;
            }
            rec.orig.f[name] = cur;
            var safe = String(rec.f[name]).replace(/[【】]/g, '');
            if (safe === cur) return;
            text = setFieldInText(text, name, safe);
            changed = true;
        });
        Object.keys(rec.p || {}).forEach(function (name) {
            var o = rec.p[name] || {};
            var v = parseFloat(o.v);
            var cur = extractParam(text, name, o.fmt);
            if (cur === null || isNaN(v)) { delete rec.p[name]; return; }
            if (prevOrig.p && (name in prevOrig.p) &&
                String(Number(parseFloat(prevOrig.p[name]).toFixed(2))) !== String(Number(parseFloat(cur).toFixed(2)))) {
                delete rec.p[name];
                return;
            }
            v = Math.max(0, Math.min(1, v));
            rec.orig.p[name] = cur;
            if (String(Number(v.toFixed(2))) === String(Number(parseFloat(cur).toFixed(2)))) return;
            text = setParamInText(text, name, v, o.fmt);
            changed = true;
        });
        if (!Object.keys(rec.f || {}).length && !Object.keys(rec.p || {}).length) {
            delete all[presetId];
        }
        saveAllMemory(all);
        return { text: text, changed: changed, invalidated: false };
    }

    function clearPresetMemory(presetId) {
        if (!presetId) return;
        var all = loadAllMemory();
        if (presetId in all) {
            delete all[presetId];
            saveAllMemory(all);
        }
    }

    /* ========================================================================
     * 预设库管理、分类、收藏、检索与 JSON 预设包导入导出
     * ======================================================================== */

    function loadCustomPresets() {
        try {
            if (!root || !root.localStorage) return [];
            var raw = root.localStorage.getItem(CUSTOM_PRESETS_KEY);
            if (!raw) return [];
            var arr = JSON.parse(raw);
            return Array.isArray(arr) ? arr : [];
        } catch (e) {
            return [];
        }
    }

    function saveCustomPresets(list) {
        try {
            if (root && root.localStorage) {
                root.localStorage.setItem(CUSTOM_PRESETS_KEY, JSON.stringify(list || []));
            }
            return true;
        } catch (e) {
            return false;
        }
    }

    function getFavoriteIds() {
        try {
            if (!root || !root.localStorage) return [];
            var raw = root.localStorage.getItem(FAVORITES_KEY);
            if (!raw) return [];
            var arr = JSON.parse(raw);
            return Array.isArray(arr) ? arr : [];
        } catch (e) {
            return [];
        }
    }

    function isFavorite(id) {
        return getFavoriteIds().indexOf(id) > -1;
    }

    function toggleFavorite(id) {
        var favs = getFavoriteIds();
        var idx = favs.indexOf(id);
        var nowFav;
        if (idx > -1) {
            favs.splice(idx, 1);
            nowFav = false;
        } else {
            favs.unshift(id);
            nowFav = true;
        }
        try {
            if (root && root.localStorage) {
                root.localStorage.setItem(FAVORITES_KEY, JSON.stringify(favs));
            }
        } catch (e) {}
        return nowFav;
    }

    function getWheelchairPresets() {
        return [];
    }

    function getNb3Presets() {
        var nb3 = getNb3Data();
        return Array.isArray(nb3.PRESETS) ? nb3.PRESETS.slice() : [];
    }

    function getBuiltinPresets() {
        return getNb3Presets();
    }

    function getAllPresets() {
        return getBuiltinPresets().concat(loadCustomPresets());
    }

    function getCategories() {
        var nb3 = getNb3Data();
        var base = Array.isArray(nb3.CATEGORIES) && nb3.CATEGORIES.length
            ? nb3.CATEGORIES.slice()
            : [{ id: 'bg', name: '背景' }];
        var hasOther = base.some(function (c) { return c.id === 'other'; });
        if (!hasOther) base.push({ id: 'other', name: '其他' });

        var all = getAllPresets();
        var favs = getFavoriteIds();
        var counts = {};
        for (var i = 0; i < all.length; i++) {
            var c = all[i].category || 'other';
            counts[c] = (counts[c] || 0) + 1;
        }
        var customCount = loadCustomPresets().length;
        var out = [];
        out.push({ id: '__fav', name: '收藏', count: favs.length });
        if (customCount > 0) {
            out.push({ id: '__custom', name: '自定义', count: customCount });
        }
        for (var j = 0; j < base.length; j++) {
            out.push({
                id: base[j].id,
                name: base[j].name,
                count: counts[base[j].id] || 0
            });
        }
        return out;
    }

    function getCategoryName(catId) {
        var nb3 = getNb3Data();
        var base = Array.isArray(nb3.CATEGORIES) ? nb3.CATEGORIES : [];
        if (catId === '__fav') return '收藏';
        if (catId === '__custom') return '自定义';
        for (var i = 0; i < base.length; i++) {
            if (base[i].id === catId) return base[i].name;
        }
        return '其他';
    }

    function getPresetsByCategory(catId) {
        var all = getAllPresets();
        if (!catId || catId === 'all') return all;
        if (catId === '__fav') {
            var favs = getFavoriteIds();
            return all.filter(function (p) { return favs.indexOf(p.id) > -1; });
        }
        if (catId === '__custom') {
            return loadCustomPresets();
        }
        return all.filter(function (p) { return (p.category || 'other') === catId; });
    }

    /* ---------------- 零依赖中文全拼 / 首字母拼音检索引擎 ---------------- */
    var PINYIN_GROUPS = [
        'ai:爱', 'an:安暗', 'ba:巴疤', 'bai:白', 'ban:板版半瓣', 'bang:帮', 'bao:宝保曝爆', 'bei:背',
        'ben:本', 'beng:绷', 'bi:鼻比笔臂', 'bian:边编变', 'biao:表', 'bie:别', 'bing:冰兵', 'bo:博',
        'bu:补不布部', 'ca:擦', 'cai:材彩', 'can:参', 'ceng:层', 'chai:拆', 'chang:场长', 'chao:超',
        'cheng:成橙', 'chi:持尺齿', 'chong:充虫重', 'chu:出除础处', 'chuan:穿', 'chui:吹', 'chun:春纯唇',
        'ci:疵次', 'cun:寸', 'da:达打大', 'dai:带', 'dan:单弹', 'dang:挡', 'dao:刀导倒道', 'de:地',
        'deng:灯', 'di:底地', 'dian:电点', 'diao:调', 'die:叠', 'ding:丁定', 'dong:动', 'dou:斗',
        'du:毒度', 'dui:对', 'dun:盾', 'duo:多朵', 'er:尔耳二', 'fa:发法', 'fan:翻反', 'fang:放',
        'fei:非啡', 'fen:分氛', 'feng:风锋缝', 'fu:肤服浮腐复副腹', 'gai:改', 'gan:感干', 'gao:高糕',
        'ge:哥格', 'gen:根跟', 'gong:工宫', 'gou:构', 'gu:骨固', 'guan:关官', 'guang:光', 'gui:归',
        'guo:国果过', 'hai:还海', 'han:含汗', 'hao:好', 'he:合和颌', 'hei:黑', 'hen:痕', 'hong:红虹',
        'hou:后厚', 'hu:狐糊', 'hua:花滑化画', 'huan:还环换', 'hui:灰回绘', 'huo:火或',
        'ji:机肌积基级极辑计迹', 'jia:加甲假价', 'jian:肩简建剑键', 'jiao:胶角矫脚校', 'jie:接节洁结姐',
        'jin:金紧', 'jing:晶睛精颈景境镜净', 'jiu:九旧', 'ju:局具', 'jue:绝角', 'ka:咖', 'kai:开',
        'kan:看', 'kao:考', 'ke:壳可克颗', 'kong:空孔控', 'kou:口', 'ku:哭骷裤', 'kuai:块快', 'kuang:框',
        'kui:盔', 'kuo:扩廓', 'la:拉', 'le:勒', 'lei:雷泪类', 'leng:冷', 'li:理力例莉粒',
        'lian:连联廉敛脸', 'liang:梁亮', 'liao:料', 'ling:零', 'liu:刘流留', 'lou:楼髅', 'lun:轮',
        'luo:萝裸落', 'mao:毛', 'mei:眉美妹魅', 'mi:弥', 'mian:面', 'miao:喵', 'ming:明', 'mo:模磨魔抹墨',
        'mu:木模', 'nan:男南', 'nei:内', 'neng:能', 'ni:霓', 'nian:年粘', 'nv:女', 'ou:偶', 'pai:拍派',
        'pao:抛袍', 'pei:配', 'peng:朋棚', 'pi:皮匹', 'pian:片', 'piao:飘', 'pin:频品', 'ping:平凭',
        'po:破', 'pu:普谱曝', 'qi:期漆其旗气泣器', 'qian:迁嵌', 'qiang:枪腔强', 'qiao:跷壳', 'qing:清情',
        'qiu:球裘', 'qu:区躯去', 'quan:全', 'ran:然染', 'rao:绕', 're:热', 'ren:人刃', 'ri:日',
        'rong:绒容溶融', 'rou:柔肉', 'ru:乳入', 'sai:腮赛', 'san:散', 'se:色', 'sha:杀', 'shan:闪',
        'shang:伤商上', 'shao:少', 'she:设射摄', 'shen:身深', 'sheng:升生', 'shi:湿石实蚀式视饰',
        'shou:收手瘦', 'shu:输熟属数', 'shua:刷', 'shuan:栓', 'shuang:霜', 'shui:水', 'si:丝四',
        'su:素塑', 'sui:碎', 'sun:损', 'suo:缩锁', 'ta:他', 'tai:态', 'tan:弹', 'tao:套', 'te:特',
        'ti:提体', 'tian:天添甜填', 'tiao:条调', 'ting:厅', 'tong:通瞳统', 'tou:头投透', 'tu:图涂',
        'tui:腿', 'tuo:唾', 'wa:袜', 'wan:完玩万', 'wang:网', 'wei:微围尾位', 'wen:文纹稳', 'wo:握',
        'wu:无五武物雾', 'xi:系细', 'xia:匣侠瑕下', 'xian:仙纤显现线限', 'xiang:镶响向项象像',
        'xiao:消效校', 'xie:邪鞋写血', 'xin:新', 'xing:形型性', 'xiong:胸', 'xiu:修锈', 'xu:虚需',
        'xuan:渲', 'xue:靴血', 'ya:压牙', 'yan:烟岩眼焰', 'yao:腰要', 'ye:业夜液腋', 'yi:一衣移乙以椅艺易意翼',
        'yin:音引印', 'ying:应樱萤影映', 'yong:用', 'you:优油有', 'yu:渔与域御', 'yuan:元原缘源院',
        'yun:晕云', 'za:杂', 'zao:造噪', 'zeng:增', 'zhan:粘战', 'zhang:张长', 'zhao:照', 'zhe:遮折褶',
        'zhen:真阵', 'zheng:征整正', 'zhi:植只指制质致置', 'zhong:中重', 'zhou:皱', 'zhuan:转', 'zhuang:妆装状',
        'zhun:准', 'zi:子字自', 'zu:足', 'zuo:作做'
    ];
    var CHAR_PINYIN_MAP = {};
    for (var pg = 0; pg < PINYIN_GROUPS.length; pg++) {
        var pair = PINYIN_GROUPS[pg].split(':');
        var py = pair[0];
        var charsStr = pair[1];
        for (var ci = 0; ci < charsStr.length; ci++) {
            var ch = charsStr.charAt(ci);
            if (!CHAR_PINYIN_MAP[ch]) CHAR_PINYIN_MAP[ch] = [py];
            else if (CHAR_PINYIN_MAP[ch].indexOf(py) === -1) CHAR_PINYIN_MAP[ch].push(py);
        }
    }
    var PY_INITIAL_LETTERS = 'abcdefghjklmnopqrstwxyz';
    var PY_INITIAL_ANCHORS = '阿八嚓哒妸发旮哈讥咔垃妈拿哦啪期然撒塌挖昔压匝';
    var zhCollator = null;
    try {
        if (typeof Intl !== 'undefined' && Intl.Collator) {
            zhCollator = new Intl.Collator('zh-CN-u-co-pinyin');
        }
    } catch (eCol) {}

    function fallbackHanInitial(ch) {
        if (!zhCollator) return '';
        for (var k = PY_INITIAL_ANCHORS.length - 1; k >= 0; k--) {
            if (zhCollator.compare(ch, PY_INITIAL_ANCHORS.charAt(k)) >= 0) {
                return PY_INITIAL_LETTERS.charAt(k);
            }
        }
        return '';
    }

    function buildPinyinTokens(text) {
        var s = String(text || '');
        var fullPrimary = '';
        var fullAlt = '';
        var initPrimary = '';
        var initAlt = '';
        var hasAlt = false;
        for (var i = 0; i < s.length; i++) {
            var ch = s.charAt(i);
            var list = CHAR_PINYIN_MAP[ch];
            if (list && list.length) {
                fullPrimary += list[0];
                initPrimary += list[0].charAt(0);
                if (list.length > 1) {
                    hasAlt = true;
                    fullAlt += list[1];
                    initAlt += list[1].charAt(0);
                } else {
                    fullAlt += list[0];
                    initAlt += list[0].charAt(0);
                }
            } else if (/[\u4e00-\u9fff]/.test(ch)) {
                var ini = fallbackHanInitial(ch);
                fullPrimary += ini;
                fullAlt += ini;
                initPrimary += ini;
                initAlt += ini;
            } else if (/[a-zA-Z0-9]/.test(ch)) {
                var lc = ch.toLowerCase();
                fullPrimary += lc;
                fullAlt += lc;
                initPrimary += lc;
                initAlt += lc;
            }
        }
        var out = fullPrimary + ' ' + initPrimary;
        if (hasAlt) out += ' ' + fullAlt + ' ' + initAlt;
        return out;
    }

    var searchBlobCache = {};

    function getPresetSearchBlob(p) {
        var cacheKey = p.id + '|' + (p.name || '') + '|' + (p.category || '') + '|' + (p.shortDesc || '');
        if (searchBlobCache[cacheKey]) return searchBlobCache[cacheKey];
        var catName = getCategoryName(p.category);
        var hasP = hasParams(p.defaultUserPrompt || '');
        var hasF = hasFields(p.defaultUserPrompt || '');
        var raw = [
            p.name || '',
            p.shortDesc || '',
            catName,
            p.nb3Group || '',
            p.nb3Engine ? 'nb3 nano banana 3 专版 纯净编译' : '',
            p.nb3Verified ? '实测 shice sc 标杆 biaogan bg B版 已验证 verified' : '',
            hasP ? '滑块 huakuai hk slider param' : '',
            hasF ? '填空 tiankong tk fill' : '',
            String(p.defaultUserPrompt || '').slice(0, 320),
            buildPinyinTokens(p.name || ''),
            buildPinyinTokens(catName),
            buildPinyinTokens(p.nb3Group || ''),
            buildPinyinTokens(p.shortDesc || '')
        ].join(' ').toLowerCase();
        searchBlobCache[cacheKey] = raw;
        return raw;
    }

    function searchPresets(opts) {
        var o = opts || {};
        var list = getPresetsByCategory(o.category || 'all');
        var q = String(o.query || '').trim().toLowerCase();
        if (!q) return list;
        var tokens = q.split(/\s+/).filter(Boolean);
        var compactQ = tokens.length > 1 ? tokens.join('') : '';
        return list.filter(function (p) {
            var hay = getPresetSearchBlob(p);
            var allMatched = true;
            for (var i = 0; i < tokens.length; i++) {
                if (hay.indexOf(tokens[i]) === -1) {
                    allMatched = false;
                    break;
                }
            }
            if (allMatched) return true;
            if (compactQ && hay.indexOf(compactQ) !== -1) return true;
            return false;
        });
    }

    function getPresetById(id) {
        if (!id) return null;
        var list = getAllPresets();
        for (var i = 0; i < list.length; i++) {
            if (list[i].id === id) return list[i];
        }
        return null;
    }

    function upsertCustomPreset(preset) {
        var list = loadCustomPresets();
        var rawPrompt = String(preset.defaultUserPrompt || preset.content || '').trim();
        var hasStructured = hasParams(rawPrompt) || hasFields(rawPrompt) || rawPrompt.indexOf('// MODULE_START:') > -1;
        var item = {
            id: preset.id && String(preset.id).indexOf('custom_') === 0
                ? String(preset.id)
                : ('custom_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6)),
            name: String(preset.name || preset.title || '自定义预设').trim(),
            category: String(preset.category || 'other'),
            shortDesc: String(preset.shortDesc || (hasStructured ? '自定义滑块/填空预设' : '自定义提示词')).trim().slice(0, 80),
            defaultUserPrompt: rawPrompt,
            promptPrefix: String(preset.promptPrefix || '').trim(),
            negativeHint: String(preset.negativeHint || '').trim(),
            fieldDefs: Array.isArray(preset.fieldDefs) && preset.fieldDefs.length ? preset.fieldDefs : undefined,
            nb3SourceId: preset.nb3SourceId ? String(preset.nb3SourceId).trim() : undefined,
            compiledPrompt: preset.compiledPrompt ? String(preset.compiledPrompt).trim() : undefined,
            rawContent: preset.rawContent !== undefined ? !!preset.rawContent : !String(preset.promptPrefix || '').trim(),
            defaults: {
                fitMode: (preset.defaults && preset.defaults.fitMode) || 'smart',
                maskMode: (preset.defaults && preset.defaults.maskMode) || 'revealAll',
                colorMatchEnabled: !!(preset.defaults && preset.defaults.colorMatchEnabled === true),
                colorMatchMethod: (preset.defaults && preset.defaults.colorMatchMethod) || 'wavelet',
                colorMatchStrength: (preset.defaults && typeof preset.defaults.colorMatchStrength === 'number')
                    ? preset.defaults.colorMatchStrength : 85
            },
            builtin: false
        };
        var idx = -1;
        for (var i = 0; i < list.length; i++) {
            if (list[i].id === item.id) { idx = i; break; }
        }
        if (idx >= 0) list[idx] = item;
        else list.unshift(item);
        saveCustomPresets(list);
        return item;
    }

    function deleteCustomPreset(id) {
        var list = loadCustomPresets().filter(function (p) { return p.id !== id; });
        saveCustomPresets(list);
        clearPresetMemory(id);
        return list;
    }

    /** 导入外部 JSON 预设包（严格保留原名与原正文，支持标准数组与滑块/填空格式） */
    function importPresetsJson(rawText) {
        var parsed;
        try {
            parsed = typeof rawText === 'string' ? JSON.parse(rawText) : rawText;
        } catch (e) {
            return { ok: false, error: 'JSON 解析失败，请确认选择的是有效的预设文件' };
        }
        var items = [];
        if (Array.isArray(parsed)) items = parsed;
        else if (parsed && Array.isArray(parsed.items)) items = parsed.items;
        else if (parsed && parsed.presets && typeof parsed.presets === 'object') {
            items = Array.isArray(parsed.presets) ? parsed.presets : Object.values(parsed.presets);
        } else if (parsed && typeof parsed === 'object' && (parsed.title || parsed.name || parsed.content || parsed.defaultUserPrompt)) {
            items = [parsed];
        } else {
            return { ok: false, error: '未识别到有效预设条目（支持 Lumina 预设包 JSON 或标准预设数组）' };
        }

        var nb3 = getNb3Data();
        var validCats = { other: true };
        (nb3.CATEGORIES || []).forEach(function (c) { validCats[c.id] = true; });
        var legacyCatMap = {
            head: 'face',
            fullbody: 'body',
            clothing: 'cloth',
            lighting: 'vfx',
            light: 'vfx',
            background: 'bg',
            props: 'vfx',
            prop: 'vfx',
            conv: 'combo',
            nb3: 'combo'
        };
        var existingAll = getAllPresets();
        var existingSigs = {};
        existingAll.forEach(function (p) {
            existingSigs[(p.name || '') + '::' + (p.defaultUserPrompt || '')] = true;
        });
        var customByName = {};
        loadCustomPresets().forEach(function (cp) {
            if (cp && cp.name) customByName[cp.name] = cp;
        });

        var added = 0;
        var updated = 0;
        var skipped = 0;
        for (var i = 0; i < items.length; i++) {
            var it = items[i];
            if (!it || typeof it !== 'object') { skipped++; continue; }
            if (it.kind && it.kind !== 'prompt') { skipped++; continue; }
            var title = String(it.title != null ? it.title : (it.name || ''));
            var content = String(it.content != null ? it.content : (it.defaultUserPrompt || ''));
            if (!title.trim() || !content.trim()) { skipped++; continue; }
            var sig = title + '::' + content;
            if (existingSigs[sig]) { skipped++; continue; }
            var mappedCat = legacyCatMap[it.category] || it.category;
            var cat = validCats[mappedCat] ? mappedCat : 'other';
            var existingCustom = customByName[title];
            var savedItem = upsertCustomPreset({
                id: existingCustom ? existingCustom.id : undefined,
                name: title,
                category: cat,
                shortDesc: it.shortDesc || getCategoryName(cat),
                defaultUserPrompt: content,
                promptPrefix: it.promptPrefix || '',
                fieldDefs: Array.isArray(it.fieldDefs) ? it.fieldDefs : undefined,
                nb3SourceId: it.nb3SourceId || ((it.id && String(it.id).indexOf('nb3-') === 0) ? String(it.id) : undefined),
                compiledPrompt: it.compiledPrompt || undefined,
                rawContent: !it.promptPrefix,
                defaults: it.defaults || undefined
            });
            existingSigs[sig] = true;
            customByName[title] = savedItem;
            if (existingCustom) updated++;
            else added++;
        }
        return { ok: true, added: added, updated: updated, skipped: skipped };
    }

    function exportPresetsJson(includeBuiltins) {
        var nb3 = getNb3Data();
        var list = includeBuiltins ? getAllPresets() : loadCustomPresets();
        var items = list.map(function (p) {
            var compiledSnap = (p.nb3Engine && typeof nb3.compileNb3Prompt === 'function')
                ? nb3.compileNb3Prompt(p, p.defaultUserPrompt || '', parseParams, parseFields)
                : (p.compiledPrompt || undefined);
            return {
                id: p.id,
                kind: 'prompt',
                title: p.name,
                category: p.category || 'other',
                shortDesc: p.shortDesc || '',
                content: p.defaultUserPrompt || '',
                promptPrefix: p.promptPrefix || '',
                fieldDefs: Array.isArray(p.fieldDefs) && p.fieldDefs.length ? p.fieldDefs : undefined,
                nb3SourceId: p.nb3Engine ? p.id : (p.nb3SourceId || undefined),
                compiledPrompt: compiledSnap || undefined,
                defaults: p.defaults || undefined
            };
        });
        return JSON.stringify({
            format: 'lumina-presets',
            version: 2,
            exportedBy: 'Lumina AI',
            exportedAt: new Date().toISOString(),
            items: items
        }, null, 2);
    }

    /* ========================================================================
     * 本地极速提示词编译器（0ms 延迟，自动执行 sanitizePrompt + 附加补充提示词）
     * ======================================================================== */

    function resolveMatchingNb3Preset(preset, rawText) {
        var nb3 = getNb3Data();
        if (!nb3 || !Array.isArray(nb3.PRESETS) || !nb3.PRESETS.length) return null;
        if (preset && preset.nb3Engine && typeof preset.compileNb3 === 'function') return preset;
        var sourceId = preset && preset.nb3SourceId ? String(preset.nb3SourceId) : '';
        if (sourceId) {
            for (var i = 0; i < nb3.PRESETS.length; i++) {
                if (nb3.PRESETS[i].id === sourceId) return nb3.PRESETS[i];
            }
        }
        var hasNb3Marker = String(rawText || '').indexOf('// [NB3_AUTO_COMPILE]') > -1;
        if (!hasNb3Marker) return null;
        if (preset && preset.name) {
            for (var j = 0; j < nb3.PRESETS.length; j++) {
                if (nb3.PRESETS[j].name === preset.name) return nb3.PRESETS[j];
            }
        }
        // 按参数键集合精确匹配（防止用户粘贴 NB3 滑块壳子到自由输入后丢失英文编译器）
        var pKeys = (parseParams(rawText).params || []).map(function (x) { return x.name; }).sort().join(',');
        if (pKeys) {
            for (var k = 0; k < nb3.PRESETS.length; k++) {
                var candKeys = (parseParams(nb3.PRESETS[k].defaultUserPrompt || '').params || []).map(function (x) { return x.name; }).sort().join(',');
                if (candKeys && candKeys === pKeys) return nb3.PRESETS[k];
            }
        }
        return null;
    }

    function stripNb3ShellLines(text) {
        return String(text || '')
            .split(/\r?\n/)
            .filter(function (ln) {
                var t = ln.trim();
                if (!t) return true;
                if (t.indexOf('//') === 0) return false;
                if (/^"?@param:/.test(t)) return false;
                return true;
            })
            .join('\n')
            .replace(/【填空:[^=】]+?=([^】]*)】/g, '$1')
            .replace(/\n{3,}/g, '\n\n')
            .trim();
    }

    function compilePrompt(options) {
        var opts = options || {};
        var preset = getPresetById(opts.presetId);
        var rawUserText = String(opts.userPrompt || '').trim();
        var extraText = String(opts.extraPrompt || '').trim();
        var rawEffective = rawUserText || (preset ? String(preset.defaultUserPrompt || '').trim() : '');
        if (!rawEffective && !extraText) {
            return { ok: false, error: '请输入提示词，或在上方选择一个修图预设' };
        }

        // Nano Banana 3 专版预设（含 JSON 导入的 NB3 副本或粘贴的 NB3 滑块模板）：
        // 统一路由至 NB3 纯净编译器，绝不把 // [NB3_AUTO_COMPILE] 与 @param 参数注释泄露给模型！
        var nb3 = getNb3Data();
        var matchedNb3 = resolveMatchingNb3Preset(preset, rawEffective);
        var isNb3Compiled = false;
        var effectiveUser = '';
        if (matchedNb3 && typeof nb3.compileNb3Prompt === 'function') {
            effectiveUser = rawEffective ? nb3.compileNb3Prompt(matchedNb3, rawEffective, parseParams, parseFields) : '';
            isNb3Compiled = !!effectiveUser;
        } else if (rawEffective.indexOf('// [NB3_AUTO_COMPILE]') > -1) {
            // 导入了未知新 ID 的 NB3 JSON 且带快照 compiledPrompt：优先用快照，绝不发 @param 源码壳子
            var fallbackSnap = preset && preset.compiledPrompt ? String(preset.compiledPrompt).trim() : '';
            var manualShellText = stripNb3ShellLines(rawEffective);
            effectiveUser = manualShellText || fallbackSnap;
            isNb3Compiled = !!fallbackSnap && !manualShellText;
        } else {
            // 标准参数与填空净化：替换【填空】+ 剔除所有 @param == 0 的 MODULE_START..MODULE_END 块
            effectiveUser = rawEffective ? sanitizePrompt(rawEffective) : '';
        }
        if (!effectiveUser && !extraText) {
            return { ok: false, error: '当前所有参数滑块均已归零关闭，请至少调高一项参数再生成' };
        }

        var finalParts = [];
        if (effectiveUser) {
            if (!isNb3Compiled && preset && !preset.rawContent && preset.promptPrefix) {
                finalParts.push(preset.promptPrefix + effectiveUser);
            } else {
                finalParts.push(effectiveUser);
            }
        }
        if (extraText) {
            finalParts.push(effectiveUser
                ? ((isNb3Compiled ? 'Additional refinement requirements: ' : '补充修改要求：\n') + extraText)
                : extraText);
        }
        if (opts.hasReferenceImages) {
            // 严格中性的参考图提示：绝不强行注入与用户原提示词冲突的身份/构图锁定语，保证提示词稳定性
            finalParts.push(isNb3Compiled
                ? 'Use the attached reference image strictly according to the instructions above.'
                : '（已附带参考图，请严格按上述指令参考使用。）');
        }

        return {
            ok: true,
            preset: preset || { id: '', name: '自由输入', shortDesc: '自由提示词' },
            userPrompt: effectiveUser || extraText,
            finalPrompt: finalParts.join('\n\n'),
            isNb3Compiled: isNb3Compiled
        };
    }

    /** 构建用于调用文本模型「AI 润色提示词」的系统指令与用户消息 */
    function buildPolishMessages(options) {
        var opts = options || {};
        var preset = getPresetById(opts.presetId);
        var rawText = String(opts.userPrompt || '').trim() || (preset ? preset.defaultUserPrompt : '') || '';
        var nb3 = getNb3Data();
        var userText = (preset && preset.nb3Engine && typeof nb3.compileNb3Prompt === 'function')
            ? nb3.compileNb3Prompt(preset, rawText, parseParams, parseFields)
            : sanitizePrompt(rawText);
        var settings = opts.settings || (root && root.LuminaCore ? root.LuminaCore.getSettings() : {});
        var sys = (settings.textSystemPromptPositive || '') +
            '\n你是顶级商业修图师与 AI 视觉提示词专家。请将用户的修图意图改写为一段精炼、具体、可直接发给图像编辑模型的专业中文指令（60~160字）。' +
            '\n规则：\n1. 只输出最终优化后的提示词正文，不要任何标题、引号、前缀或解释。\n2. 明确指出需修改的部位、材质质感、光影匹配与保持不变的区域。\n3. 避免堆砌空洞词（如"大师杰作8K"），强调摄影真实感与无缝融合。';
        var ctx = preset
            ? ('当前预设：' + preset.name + '（' + preset.shortDesc + '）')
            : '当前模式：自由输入修图指令';
        if (opts.bounds) {
            ctx += '\n选区尺寸：' + Math.round(opts.bounds.width) + '×' + Math.round(opts.bounds.height) + 'px';
        }
        ctx += '\n用户原始描述：' + (userText || '请给出实用、自然的局部精修提示词');
        return { system: sys, user: ctx };
    }

    return {
        BUILTIN_PRESETS: getBuiltinPresets(),
        QUICK_CHIPS: QUICK_CHIPS,

        getBuiltinPresets: getBuiltinPresets,
        getWheelchairPresets: getWheelchairPresets,
        getNb3Presets: getNb3Presets,
        getAllPresets: getAllPresets,
        getCategories: getCategories,
        getCategoryName: getCategoryName,
        getPresetsByCategory: getPresetsByCategory,
        searchPresets: searchPresets,
        getPresetById: getPresetById,
        loadCustomPresets: loadCustomPresets,
        upsertCustomPreset: upsertCustomPreset,
        deleteCustomPreset: deleteCustomPreset,
        getFavoriteIds: getFavoriteIds,
        isFavorite: isFavorite,
        toggleFavorite: toggleFavorite,
        importPresetsJson: importPresetsJson,
        exportPresetsJson: exportPresetsJson,

        hasParams: hasParams,
        hasFields: hasFields,
        parseParams: parseParams,
        parseFields: parseFields,
        extractParam: extractParam,
        extractField: extractField,
        setParamInText: setParamInText,
        setFieldInText: setFieldInText,
        normalizeDuplicateFields: normalizeDuplicateFields,
        sanitizePrompt: sanitizePrompt,

        rememberAdjustment: rememberAdjustment,
        hasPresetMemory: hasPresetMemory,
        applyPresetMemory: applyPresetMemory,
        clearPresetMemory: clearPresetMemory,
        computeTemplateSig: computeTemplateSig,

        compilePrompt: compilePrompt,
        buildPolishMessages: buildPolishMessages
    };
});
