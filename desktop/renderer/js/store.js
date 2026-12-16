/* ZHUANG-AI插件 · 本地数据
 * UI 偏好 / 自定义预设 / 历史记录 / 存储目录
 */
(function (root) {
    'use strict';

    var UI_KEY = 'malou_ai_ui_v1';
    var PRESET_KEY = 'malou_ai_presets_v1';
    var RING_SEED_KEY = 'malou_ai_ring_presets_seeded_v1';
    var CAT_MIGRATE_V2_KEY = 'malou_ai_preset_cat_v2';
    var NB3_PROMPT_MIGRATE_V3_KEY = 'malou_ai_preset_nb3_v3';
    var HISTORY_KEY = 'malou_ai_history_v1';
    var RH_CONFIG_KEY = 'aurora_rh_config_v1';
    var COMFY_CONFIG_KEY = 'aurora_comfy_config_v1';
    var HISTORY_LIMIT = 30;
    var memoryFolder = null;

    function readJson(key, fallback) {
        try {
            var raw = root.localStorage && root.localStorage.getItem(key);
            if (!raw) return fallback;
            var parsed = JSON.parse(raw);
            return parsed == null ? fallback : parsed;
        } catch (error) {
            return fallback;
        }
    }

    function writeJson(key, value) {
        try {
            root.localStorage.setItem(key, JSON.stringify(value));
            return true;
        } catch (error) {
            console.warn('[store] 写入失败', key, error);
            return false;
        }
    }

    function uid(prefix) {
        return (prefix || 'malou') + '_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7);
    }

    /* ---------------- UI 偏好 ---------------- */

    function readUi() {
        var value = readJson(UI_KEY, {});
        return {
            autoPlace: value.autoPlace !== false,
            autoGroup: value.autoGroup !== false,
            autoColorMatch: value.autoColorMatch === true,
            imageCount: Math.max(1, Math.min(4, parseInt(value.imageCount, 10) || 1)),
            flowMode: ['auto', 'image-edit', 'text-continue'].indexOf(value.flowMode) >= 0 ? value.flowMode : 'auto',
            storageToken: String(value.storageToken || ''),
            storagePath: String(value.storagePath || ''),
            lastPresetId: String(value.lastPresetId || ''),
            draft: String(value.draft || ''),
            fontScale: Math.max(0.9, Math.min(1.4, Number(value.fontScale) || 1)),
            theme: ['white', 'gray', 'dark'].indexOf(value.theme) >= 0 ? value.theme : 'gray',
            enterToSend: value.enterToSend === true,
            notifyOnComplete: value.notifyOnComplete !== false,
            neutralGrayMode: value.neutralGrayMode === 'lighting' ? 'lighting' : 'even',
            neutralGrayOpacity: Math.max(10, Math.min(100, Math.round(Number(value.neutralGrayOpacity) || 75)))
        };
    }

    function saveUi(patch) {
        var next = Object.assign(readUi(), patch || {});
        writeJson(UI_KEY, next);
        return next;
    }

    /* ---------------- 自定义预设 ---------------- */

    function normalizeCategory(value) {
        var category = String(value == null ? '' : value).trim();
        return category || '未分类';
    }

    function readCustomPresets() {
        var value = readJson(PRESET_KEY, []);
        return Array.isArray(value) ? value.filter(function (item) {
            return item && item.id && item.name && item.prompt;
        }).map(function (item) {
            return {
                id: String(item.id),
                name: String(item.name),
                prompt: String(item.prompt),
                category: normalizeCategory(item.category),
                createdAt: Number(item.createdAt) || 0
            };
        }) : [];
    }

    function writeCustomPresets(items) {
        writeJson(PRESET_KEY, items);
        return items;
    }

    /**
     * 首次启动写入整理后的 68 条内置预设；
     * 老版本若已写入旧 23 个零散分类，则执行一次性无损迁移，把内置 ring_* 预设归并到 8 大清晰分组，
     * 同时完整保留用户自己新建的自定义预设及分类。
     */
    function ensureRingPresets() {
        var seed = Array.isArray(root.HUANMENG_RING_PRESETS) ? root.HUANMENG_RING_PRESETS : [];
        if (!seed.length) return;

        if (readJson(RING_SEED_KEY, false) !== true) {
            var existing = readCustomPresets();
            var seen = {};
            existing.forEach(function (item) {
                seen[normalizeCategory(item.category) + '|' + item.name] = true;
            });
            var merged = [];
            seed.forEach(function (item, index) {
                if (!item || !item.name || !item.prompt) return;
                var category = normalizeCategory(item.category);
                var key = category + '|' + item.name;
                if (seen[key]) return;
                seen[key] = true;
                merged.push({
                    id: String(item.id || ('ring_' + String(index + 1).padStart(3, '0'))),
                    name: String(item.name),
                    prompt: String(item.prompt),
                    category: category,
                    createdAt: 0
                });
            });
            merged = existing.concat(merged);
            writeCustomPresets(merged);
            writeJson(RING_SEED_KEY, true);
            writeJson(CAT_MIGRATE_V2_KEY, true);
            writeJson(NB3_PROMPT_MIGRATE_V3_KEY, true);
            return;
        }

        if (readJson(CAT_MIGRATE_V2_KEY, false) !== true) {
            var seedByIdV2 = {};
            var seedOrderV2 = {};
            seed.forEach(function (item, idx) {
                if (!item || !item.id) return;
                seedByIdV2[String(item.id)] = item;
                seedOrderV2[String(item.id)] = idx;
            });

            var currentV2 = readCustomPresets();
            var userItemsV2 = [];
            var builtInItemsV2 = [];
            currentV2.forEach(function (item) {
                var tpl = seedByIdV2[item.id];
                if (tpl) {
                    var nextName = (item.name === '面部精修' && tpl.name !== '面部精修') ? tpl.name : item.name;
                    builtInItemsV2.push({
                        id: item.id,
                        name: nextName,
                        prompt: item.prompt,
                        category: normalizeCategory(tpl.category),
                        createdAt: item.createdAt || 0
                    });
                } else {
                    userItemsV2.push(item);
                }
            });
            builtInItemsV2.sort(function (a, b) {
                return (seedOrderV2[a.id] == null ? 9999 : seedOrderV2[a.id]) - (seedOrderV2[b.id] == null ? 9999 : seedOrderV2[b.id]);
            });
            writeCustomPresets(userItemsV2.concat(builtInItemsV2));
            writeJson(CAT_MIGRATE_V2_KEY, true);
        }

        if (readJson(NB3_PROMPT_MIGRATE_V3_KEY, false) === true) return;

        var seedByIdV3 = {};
        seed.forEach(function (item) {
            if (item && item.id) seedByIdV3[String(item.id)] = item;
        });
        var upgraded = readCustomPresets().map(function (item) {
            var tpl = seedByIdV3[item.id];
            if (!tpl) return item;
            return {
                id: item.id,
                name: item.name || String(tpl.name),
                prompt: String(tpl.prompt),
                category: normalizeCategory(tpl.category || item.category),
                createdAt: item.createdAt || 0
            };
        });
        writeCustomPresets(upgraded);
        writeJson(NB3_PROMPT_MIGRATE_V3_KEY, true);
    }

    function presetIcon(category) {
        var text = String(category || '');
        if (text.indexOf('一键') > -1 || text.indexOf('综合') > -1) return 'sparkle';
        if (text.indexOf('脸') > -1 || text.indexOf('面') > -1 || text.indexOf('人像') > -1 || text.indexOf('身') > -1 || text.indexOf('腿') > -1) return 'person';
        if (text.indexOf('发') > -1 || text.indexOf('毛') > -1) return 'brush';
        if (text.indexOf('背景') > -1 || text.indexOf('画质') > -1) return 'mountain';
        if (text.indexOf('道具') > -1 || text.indexOf('材质') > -1 || text.indexOf('清晰') > -1) return 'chip';
        if (text.indexOf('创意') > -1) return 'sparkle';
        return 'bookmark';
    }

    function allPresets() {
        ensureRingPresets();
        var custom = readCustomPresets().map(function (item) {
            var category = normalizeCategory(item.category);
            return {
                id: item.id,
                name: item.name,
                desc: category,
                icon: presetIcon(category),
                prompt: item.prompt,
                category: category,
                builtIn: false
            };
        });
        return custom;
    }

    function findPreset(id) {
        var list = allPresets();
        for (var index = 0; index < list.length; index++) {
            if (list[index].id === id) return list[index];
        }
        return null;
    }

    function findPresetByName(name, category) {
        var wantedName = String(name || '');
        var wantedCategory = String(category || '');
        var list = allPresets();
        var index;
        if (wantedCategory) {
            for (index = 0; index < list.length; index++) {
                if (list[index].name === wantedName && list[index].category === wantedCategory) return list[index];
            }
        }
        for (index = 0; index < list.length; index++) {
            if (list[index].name === wantedName) return list[index];
        }
        return null;
    }

    function presetCategories() {
        var order = [];
        var counts = {};
        allPresets().forEach(function (preset) {
            var category = preset.category || '未分类';
            if (!counts[category]) {
                counts[category] = 0;
                order.push(category);
            }
            counts[category] += 1;
        });
        return order.map(function (category) {
            return { name: category, count: counts[category] };
        });
    }

    /** 圆环桥要的格式：[{category, items:[{name,prompt}]}] */
    function ringPresetGroups() {
        var groups = [];
        var index = {};
        allPresets().forEach(function (preset) {
            var category = preset.category || '未分类';
            if (!index[category]) {
                index[category] = { category: category, items: [] };
                groups.push(index[category]);
            }
            index[category].items.push({
                name: preset.name,
                prompt: preset.prompt
            });
        });
        return groups;
    }

    function addPreset(input) {
        var name = String(input && input.name || '').trim();
        var prompt = String(input && input.prompt || '').trim();
        var category = normalizeCategory(input && input.category);
        if (!name) throw new Error('给预设起个名字');
        if (!prompt) throw new Error('提示词不能为空');
        if (name.length > 20) throw new Error('名字最多 20 个字');
        if (prompt.length > 2000) throw new Error('提示词最多 2000 个字');
        var items = readCustomPresets();
        if (items.length >= 500) throw new Error('预设最多 500 个');
        var item = {
            id: uid('preset'),
            name: name,
            prompt: prompt,
            category: category,
            createdAt: Date.now()
        };
        items.unshift(item);
        writeCustomPresets(items);
        return item;
    }

    function updatePreset(id, input) {
        var items = readCustomPresets();
        for (var index = 0; index < items.length; index++) {
            if (items[index].id !== id) continue;
            var name = String(input && input.name || '').trim();
            var prompt = String(input && input.prompt || '').trim();
            if (!name) throw new Error('给预设起个名字');
            if (!prompt) throw new Error('提示词不能为空');
            items[index].name = name.slice(0, 20);
            items[index].prompt = prompt.slice(0, 2000);
            items[index].category = normalizeCategory(input && input.category);
            writeCustomPresets(items);
            return items[index];
        }
        throw new Error('预设不存在');
    }

    function removePreset(id) {
        var items = readCustomPresets().filter(function (item) { return item.id !== id; });
        writeCustomPresets(items);
        return true;
    }

    function renameCategory(oldName, newName) {
        var from = normalizeCategory(oldName);
        var to = String(newName == null ? '' : newName).trim().slice(0, 14);
        if (!to) throw new Error('请输入新的分组名称');
        if (from === to) return 0;
        var items = readCustomPresets();
        var changed = 0;
        items.forEach(function (item) {
            if (normalizeCategory(item.category) === from) {
                item.category = to;
                changed += 1;
            }
        });
        if (changed > 0) writeCustomPresets(items);
        return changed;
    }

    function exportPresetsJson() {
        var list = allPresets().map(function (p) {
            return { category: p.category || '未分类', name: p.name || '', prompt: p.prompt || '' };
        });
        return JSON.stringify(list, null, 2);
    }

    function importPresetsJson(rawText) {
        var parsed = JSON.parse(String(rawText || '[]'));
        if (!Array.isArray(parsed)) throw new Error('JSON 必须是预设数组格式');
        var existing = readCustomPresets();
        var seen = {};
        existing.forEach(function (it) {
            seen[normalizeCategory(it.category) + '|' + it.name] = true;
        });
        var added = 0;
        parsed.forEach(function (row) {
            if (!row || !row.name || !row.prompt) return;
            var name = String(row.name).trim().slice(0, 20);
            var prompt = String(row.prompt).trim().slice(0, 4000);
            var category = normalizeCategory(row.category);
            if (!name || !prompt) return;
            var key = category + '|' + name;
            if (seen[key]) return;
            seen[key] = true;
            existing.unshift({
                id: uid('preset'),
                name: name,
                prompt: prompt,
                category: category,
                createdAt: Date.now()
            });
            added += 1;
        });
        if (existing.length > 500) existing.length = 500;
        writeCustomPresets(existing);
        return added;
    }

    function restoreBuiltInPresets() {
        var seed = Array.isArray(root.HUANMENG_RING_PRESETS) ? root.HUANMENG_RING_PRESETS : [];
        if (!seed.length) return 0;
        var existing = readCustomPresets();
        var seen = {};
        var seenIds = {};
        existing.forEach(function (it) {
            seen[normalizeCategory(it.category) + '|' + it.name] = true;
            if (it.id) seenIds[String(it.id)] = true;
        });
        var restored = 0;
        seed.forEach(function (row, idx) {
            if (!row || !row.name || !row.prompt) return;
            var id = String(row.id || ('ring_' + String(idx + 1).padStart(3, '0')));
            var category = normalizeCategory(row.category);
            var key = category + '|' + row.name;
            if (seen[key] || seenIds[id]) return;
            seen[key] = true;
            seenIds[id] = true;
            existing.push({
                id: id,
                name: String(row.name),
                prompt: String(row.prompt),
                category: category,
                createdAt: 0
            });
            restored += 1;
        });
        writeCustomPresets(existing);
        writeJson(RING_SEED_KEY, true);
        writeJson(CAT_MIGRATE_V2_KEY, true);
        writeJson(NB3_PROMPT_MIGRATE_V3_KEY, true);
        return restored;
    }

    /* ---------------- 文件系统 ---------------- */

    function getUxp() {
        try {
            if (typeof require !== 'function') return null;
            var uxp = require('uxp');
            return uxp && uxp.storage ? uxp.storage : null;
        } catch (error) {
            return null;
        }
    }

    function hasUxpStorage() {
        var storage = getUxp();
        return !!(storage && storage.localFileSystem);
    }

    async function getFolderByName(name) {
        var storage = getUxp();
        if (!storage) throw new Error('当前环境不支持文件存储');
        var fs = storage.localFileSystem;
        var dataFolder = await fs.getDataFolder();
        try {
            return await dataFolder.getEntry(name);
        } catch (error) {
            return await dataFolder.createFolder(name);
        }
    }

    function dataUrlParts(dataUrl) {
        if (root.HuanmengCore && root.HuanmengCore.dataUrlToParts) {
            return root.HuanmengCore.dataUrlToParts(dataUrl);
        }
        var match = String(dataUrl || '').match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/s);
        return match ? { mimeType: match[1].toLowerCase(), base64: match[2] } : null;
    }

    async function writeDataUrlToFolder(folder, fileName, dataUrl) {
        var parsed = dataUrlParts(dataUrl);
        if (!parsed) throw new Error('图片数据无效');
        var bytes = root.HuanmengCore
            ? root.HuanmengCore.base64ToUint8Array(parsed.base64)
            : Uint8Array.from(atob(parsed.base64), function (char) { return char.charCodeAt(0); });
        var file = await folder.createFile(fileName, { overwrite: true });
        var storage = getUxp();
        var binary = storage && storage.formats && storage.formats.binary;
        try {
            await file.write(bytes, binary ? { format: binary } : undefined);
        } catch (error) {
            await file.write(bytes);
        }
        return { file: file, mimeType: parsed.mimeType, bytes: bytes };
    }

    function extensionForMime(mimeType) {
        if (String(mimeType).indexOf('jpeg') > -1) return 'jpg';
        if (String(mimeType).indexOf('webp') > -1) return 'webp';
        return 'png';
    }

    /* ---------------- 存储目录 ---------------- */

    async function chooseStorageFolder() {
        if (root.ZhuangDesktop && typeof root.ZhuangDesktop.chooseFolder === 'function') {
            var dirPath = await root.ZhuangDesktop.chooseFolder();
            if (!dirPath) return null;
            saveUi({ storageToken: '', storagePath: dirPath });
            return { folder: null, token: '', path: dirPath };
        }
        var storage = getUxp();
        if (!storage) throw new Error('当前环境不支持选择文件夹');
        var fs = storage.localFileSystem;
        var folder = await fs.getFolder();
        if (!folder) return null;
        memoryFolder = folder;
        var token = '';
        try {
            token = await fs.createPersistentToken(folder);
        } catch (error) {
            console.warn('[store] 无法创建持久目录令牌', error);
        }
        var path = folder.nativePath || folder.name || '已选择文件夹';
        saveUi({ storageToken: token || '', storagePath: path });
        return { folder: folder, token: token || '', path: path };
    }

    async function resolveStorageFolder() {
        if (memoryFolder) return memoryFolder;
        var settings = readUi();
        if (!settings.storageToken) return null;
        var storage = getUxp();
        if (!storage) return null;
        try {
            var entry = await storage.localFileSystem.getEntryForPersistentToken(settings.storageToken);
            if (entry && entry.isFolder) {
                memoryFolder = entry;
                return entry;
            }
        } catch (error) {
            console.warn('[store] 存储目录令牌已失效', error);
        }
        return null;
    }

    async function saveImageToDirectory(dataUrl, baseName) {
        if (root.ZhuangDesktop && typeof root.ZhuangDesktop.saveImage === 'function') {
            var dirPath = String(readUi().storagePath || '').trim();
            if (!dirPath) {
                var noDirErr = new Error('还没有选择存储目录');
                noDirErr.code = 'NO_STORAGE_FOLDER';
                throw noDirErr;
            }
            var parsedDesk = dataUrlParts(dataUrl);
            if (!parsedDesk) throw new Error('图片数据无效');
            var stampD = new Date();
            var padD = function (v) { return String(v).padStart(2, '0'); };
            var nameD = (baseName || 'Aurora-Studio') + '_' + stampD.getFullYear() + padD(stampD.getMonth() + 1) +
                padD(stampD.getDate()) + '_' + padD(stampD.getHours()) + padD(stampD.getMinutes()) +
                padD(stampD.getSeconds()) + '_' + Math.random().toString(36).slice(2, 5) + '.' +
                extensionForMime(parsedDesk.mimeType);
            return await root.ZhuangDesktop.saveImage({ dirPath: dirPath, fileName: nameD, dataUrl: dataUrl });
        }
        var folder = await resolveStorageFolder();
        if (!folder) {
            var error = new Error('还没有选择存储目录');
            error.code = 'NO_STORAGE_FOLDER';
            throw error;
        }
        var parsed = dataUrlParts(dataUrl);
        if (!parsed) throw new Error('图片数据无效');
        var stamp = new Date();
        var pad = function (value) { return String(value).padStart(2, '0'); };
        var name = (baseName || 'Aurora-Studio') + '_' + stamp.getFullYear() + pad(stamp.getMonth() + 1) +
            pad(stamp.getDate()) + '_' + pad(stamp.getHours()) + pad(stamp.getMinutes()) +
            pad(stamp.getSeconds()) + '_' + Math.random().toString(36).slice(2, 5) + '.' +
            extensionForMime(parsed.mimeType);
        var result = await writeDataUrlToFolder(folder, name, dataUrl);
        return {
            file: result.file,
            name: name,
            path: folder.nativePath ? folder.nativePath + '\\' + name : name
        };
    }

    /* ---------------- 历史记录 ---------------- */

    function readHistory() {
        var value = readJson(HISTORY_KEY, []);
        return Array.isArray(value) ? value.filter(function (item) {
            return item && item.id;
        }) : [];
    }

    function writeHistory(items) {
        writeJson(HISTORY_KEY, items.slice(0, HISTORY_LIMIT));
        return items;
    }

    async function deleteHistoryFile(item) {
        if (!item || !item.fileName) return;
        if (item.storage === 'desktop' && root.ZhuangDesktop && typeof root.ZhuangDesktop.deleteHistoryFile === 'function') {
            try { await root.ZhuangDesktop.deleteHistoryFile(item.fileName); } catch (ignore) {}
            return;
        }
        if (item.storage !== 'uxp') return;
        try {
            var folder = await getFolderByName('history');
            var file = await folder.getEntry(item.fileName);
            await file.delete();
        } catch (error) {
            console.warn('[store] 删除历史图片失败', error);
        }
    }

    async function pruneHistory(items) {
        var extra = items.slice(HISTORY_LIMIT);
        for (var index = 0; index < extra.length; index++) {
            await deleteHistoryFile(extra[index]);
        }
        return items.slice(0, HISTORY_LIMIT);
    }

    /**
     * 保存一条生成记录。
     * dataUrl 是原图；thumb 是显示用的缩略 data URL。
     */
    async function addHistory(entry, dataUrl, thumb) {
        var item = Object.assign({
            id: uid('history'),
            createdAt: Date.now(),
            prompt: '',
            presetName: '',
            model: '',
            modelName: '',
            resolution: '',
            placed: false,
            thumb: thumb || '',
            storage: 'none'
        }, entry || {});
        if (root.ZhuangDesktop && typeof root.ZhuangDesktop.writeHistoryFile === 'function' && dataUrl) {
            try {
                var parsedD = dataUrlParts(dataUrl);
                if (!parsedD) throw new Error('图片数据无效');
                var fileNameD = item.id + '.' + extensionForMime(parsedD.mimeType);
                await root.ZhuangDesktop.writeHistoryFile({ fileName: fileNameD, dataUrl: dataUrl });
                item.fileName = fileNameD;
                item.mimeType = parsedD.mimeType;
                item.storage = 'desktop';
            } catch (error) {
                console.warn('[store] 桌面端历史原图保存失败', error);
            }
        } else if (hasUxpStorage() && dataUrl) {
            try {
                var folder = await getFolderByName('history');
                var parsed = dataUrlParts(dataUrl);
                if (!parsed) throw new Error('图片数据无效');
                var fileName = item.id + '.' + extensionForMime(parsed.mimeType);
                await writeDataUrlToFolder(folder, fileName, dataUrl);
                item.fileName = fileName;
                item.mimeType = parsed.mimeType;
                item.storage = 'uxp';
            } catch (error) {
                console.warn('[store] 历史原图保存失败，仅保留缩略图', error);
            }
        }
        if (!item.thumb && item.storage !== 'uxp' && item.storage !== 'desktop' && dataUrl) {
            item.thumb = dataUrl;
        }
        var items = readHistory();
        items.unshift(item);
        items = await pruneHistory(items);
        writeHistory(items);
        return item;
    }

    function historyList() {
        return readHistory().sort(function (left, right) {
            return Number(right.createdAt) - Number(left.createdAt);
        });
    }

    function findHistory(id) {
        var items = readHistory();
        for (var index = 0; index < items.length; index++) {
            if (items[index].id === id) return items[index];
        }
        return null;
    }

    async function readHistoryImage(item) {
        if (!item) return '';
        if (item.storage === 'desktop' && item.fileName && root.ZhuangDesktop && typeof root.ZhuangDesktop.readHistoryFile === 'function') {
            try {
                var deskUrl = await root.ZhuangDesktop.readHistoryFile({ fileName: item.fileName, mimeType: item.mimeType || 'image/png' });
                if (deskUrl) return deskUrl;
            } catch (error) {
                console.warn('[store] 读取桌面端历史原图失败', error);
            }
        }
        if (item.storage === 'uxp' && item.fileName && hasUxpStorage()) {
            try {
                var folder = await getFolderByName('history');
                var file = await folder.getEntry(item.fileName);
                var bytes = null;
                try {
                    var storage = getUxp();
                    var binary = storage && storage.formats && storage.formats.binary;
                    bytes = await file.read(binary ? { format: binary } : undefined);
                } catch (error) {
                    bytes = await file.read();
                }
                var base64 = root.HuanmengCore
                    ? root.HuanmengCore.uint8ArrayToBase64(bytes)
                    : btoa(String.fromCharCode.apply(null, bytes));
                return 'data:' + (item.mimeType || 'image/png') + ';base64,' + base64;
            } catch (error) {
                console.warn('[store] 读取历史原图失败', error);
            }
        }
        return item.thumb || '';
    }

    function updateHistory(id, patch) {
        var items = readHistory();
        for (var index = 0; index < items.length; index++) {
            if (items[index].id === id) {
                items[index] = Object.assign({}, items[index], patch || {});
                writeHistory(items);
                return items[index];
            }
        }
        return null;
    }

    async function removeHistory(id) {
        var items = readHistory();
        var next = [];
        for (var index = 0; index < items.length; index++) {
            if (items[index].id === id) await deleteHistoryFile(items[index]);
            else next.push(items[index]);
        }
        writeHistory(next);
        return true;
    }

    async function clearHistory() {
        var items = readHistory();
        for (var index = 0; index < items.length; index++) {
            await deleteHistoryFile(items[index]);
        }
        writeHistory([]);
        return items.length;
    }

    /* ---------------- RunningHub 与 ComfyUI 本地配置 ---------------- */

    function defaultRhBuiltinApps() {
        if (root.AuroraRunningHub && Array.isArray(root.AuroraRunningHub.BUILTIN_APPS)) {
            return root.AuroraRunningHub.BUILTIN_APPS.map(function (a) {
                return { webappId: String(a.webappId), name: String(a.name || ''), coverUrl: '', builtin: true };
            });
        }
        return [];
    }

    function readRhConfig() {
        var raw = readJson(RH_CONFIG_KEY, {}) || {};
        var cnApps = Array.isArray(raw.cnSavedApps) && raw.cnSavedApps.length ? raw.cnSavedApps : defaultRhBuiltinApps();
        var intlApps = Array.isArray(raw.intlSavedApps) ? raw.intlSavedApps : [];
        return {
            region: raw.region === 'international' ? 'international' : 'domestic',
            cnApiKey: String(raw.cnApiKey || ''),
            intlApiKey: String(raw.intlApiKey || ''),
            instanceType: raw.instanceType === 'plus' ? 'plus' : 'default',
            longEdgeMax: Math.max(512, Math.min(4096, Number(raw.longEdgeMax) || 2048)),
            autoPlace: raw.autoPlace === true,
            cnActiveWebappId: String(raw.cnActiveWebappId || (cnApps[0] ? cnApps[0].webappId : '')),
            intlActiveWebappId: String(raw.intlActiveWebappId || (intlApps[0] ? intlApps[0].webappId : '')),
            cnSavedApps: cnApps,
            intlSavedApps: intlApps,
            appPresets: (raw.appPresets && typeof raw.appPresets === 'object') ? raw.appPresets : {}
        };
    }

    function saveRhConfig(patch) {
        var next = Object.assign(readRhConfig(), patch || {});
        writeJson(RH_CONFIG_KEY, next);
        return next;
    }

    function readComfyConfig() {
        var raw = readJson(COMFY_CONFIG_KEY, {}) || {};
        return {
            baseUrl: String(raw.baseUrl || 'http://127.0.0.1:8188'),
            mode: raw.mode === 'sdppp' ? 'sdppp' : 'api',
            longEdgeMax: Math.max(512, Math.min(4096, Number(raw.longEdgeMax) || 2048)),
            randomizeSeed: raw.randomizeSeed !== false,
            autoPlace: raw.autoPlace === true,
            savedWorkflows: Array.isArray(raw.savedWorkflows) ? raw.savedWorkflows.slice(0, 30) : [],
            activeWorkflowId: String(raw.activeWorkflowId || '')
        };
    }

    function saveComfyConfig(patch) {
        var next = Object.assign(readComfyConfig(), patch || {});
        if (Array.isArray(next.savedWorkflows) && next.savedWorkflows.length > 30) {
            next.savedWorkflows = next.savedWorkflows.slice(0, 30);
        }
        writeJson(COMFY_CONFIG_KEY, next);
        return next;
    }

    root.MalouStore = {
        readUi: readUi,
        saveUi: saveUi,
        readRhConfig: readRhConfig,
        saveRhConfig: saveRhConfig,
        readComfyConfig: readComfyConfig,
        saveComfyConfig: saveComfyConfig,
        readCustomPresets: readCustomPresets,
        allPresets: allPresets,
        findPreset: findPreset,
        findPresetByName: findPresetByName,
        presetCategories: presetCategories,
        ringPresetGroups: ringPresetGroups,
        addPreset: addPreset,
        updatePreset: updatePreset,
        removePreset: removePreset,
        renameCategory: renameCategory,
        exportPresetsJson: exportPresetsJson,
        importPresetsJson: importPresetsJson,
        restoreBuiltInPresets: restoreBuiltInPresets,
        hasUxpStorage: hasUxpStorage,
        chooseStorageFolder: chooseStorageFolder,
        resolveStorageFolder: resolveStorageFolder,
        saveImageToDirectory: saveImageToDirectory,
        addHistory: addHistory,
        historyList: historyList,
        findHistory: findHistory,
        readHistoryImage: readHistoryImage,
        updateHistory: updateHistory,
        removeHistory: removeHistory,
        clearHistory: clearHistory
    };
})(window);
