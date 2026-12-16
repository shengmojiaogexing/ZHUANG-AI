'use strict';

const fs = require('fs');
const path = require('path');

const DEFAULT_CONFIG = {
    port: 18765,
    bindHost: '127.0.0.1',
    apiKey: '',
    browserChannel: 'embedded', // 'embedded' | 'extension' | 'auto'
    embeddedVisible: true,
    flowUrl: 'https://labs.google/fx/tools/flow',
    proxyMode: 'system', // 'system' | 'custom' | 'direct'
    proxyUrl: 'http://127.0.0.1:7890',
    timeoutSec: 420,
    minImageEdge: 512,
    autoFocusOnTask: true,
    autoCopyImageToClipboard: true,
    syncPsToCanvas: true,
    selectors: {
        promptInput: '',
        fileInput: ''
    }
};

function createConfigStore(userDataDir) {
    const filePath = path.join(userDataDir, 'bridge-config.json');
    const canvasFilePath = path.join(userDataDir, 'canvas-state.json');
    let cache = null;

    function load() {
        if (cache) return cache;
        try {
            if (fs.existsSync(filePath)) {
                const raw = fs.readFileSync(filePath, 'utf8');
                const parsed = JSON.parse(raw);
                cache = {
                    ...DEFAULT_CONFIG,
                    ...parsed,
                    selectors: {
                        ...DEFAULT_CONFIG.selectors,
                        ...(parsed && parsed.selectors ? parsed.selectors : {})
                    }
                };
                return cache;
            }
        } catch (err) {
            console.error('[config-store] 读取配置失败，使用默认配置:', err);
        }
        cache = { ...DEFAULT_CONFIG, selectors: { ...DEFAULT_CONFIG.selectors } };
        return cache;
    }

    function save(patch) {
        const current = load();
        const next = {
            ...current,
            ...(patch || {}),
            selectors: {
                ...current.selectors,
                ...(patch && patch.selectors ? patch.selectors : {})
            }
        };
        cache = next;
        try {
            fs.mkdirSync(path.dirname(filePath), { recursive: true });
            fs.writeFileSync(filePath, JSON.stringify(next, null, 2), 'utf8');
        } catch (err) {
            console.error('[config-store] 保存配置失败:', err);
        }
        return next;
    }

    function loadCanvas() {
        try {
            if (fs.existsSync(canvasFilePath)) {
                return JSON.parse(fs.readFileSync(canvasFilePath, 'utf8'));
            }
        } catch (_) {}
        return null;
    }

    function saveCanvas(state) {
        try {
            fs.mkdirSync(path.dirname(canvasFilePath), { recursive: true });
            fs.writeFileSync(canvasFilePath, JSON.stringify(state || {}, null, 2), 'utf8');
            return true;
        } catch (_) {
            return false;
        }
    }

    return { DEFAULT_CONFIG, filePath, canvasFilePath, load, save, loadCanvas, saveCanvas };
}

module.exports = { DEFAULT_CONFIG, createConfigStore };
