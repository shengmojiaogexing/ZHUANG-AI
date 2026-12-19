'use strict';

const { contextBridge, ipcRenderer } = require('electron');

function onChannel(channel, fn) {
    const listener = (_ev, data) => fn(data);
    ipcRenderer.on(channel, listener);
    return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld('AuroraPanelAPI', {
    popup: {
        getState: () => ipcRenderer.invoke('panel:state', ''),
        setSide: (side) => ipcRenderer.invoke('panel:set-side', '', side),
        close: () => ipcRenderer.invoke('panel:toggle', '', false),
        onState: (fn) => onChannel('popup:state', fn),
        getTheme: () => ipcRenderer.invoke('panel:get-theme'),
        onTheme: (fn) => onChannel('panel:theme', fn)
    },
    getFilePath: (file) => {
        try {
            const { webUtils } = require('electron');
            return webUtils && typeof webUtils.getPathForFile === 'function' ? webUtils.getPathForFile(file) : '';
        } catch (_) { return ''; }
    },
    shell: {
        reveal: (p) => ipcRenderer.invoke('shell:reveal', p),
        openPath: (p) => ipcRenderer.invoke('shell:open-path', p),
        copyText: (text) => {
            try {
                const { clipboard } = require('electron');
                clipboard.writeText(String(text || ''));
                return true;
            } catch (_) { return false; }
        }
    },
    layerpack: {
        pick: (kind) => ipcRenderer.invoke('layerpack:pick', kind),
        pickSave: (defaultName) => ipcRenderer.invoke('layerpack:pick-save', defaultName),
        parse: (packPath) => ipcRenderer.invoke('layerpack:parse', packPath),
        createDemo: (targetDir) => ipcRenderer.invoke('layerpack:create-demo', targetDir),
        importPack: (payload) => ipcRenderer.invoke('layerpack:import', payload)
    },
    portrait: {
        pickImage: () => ipcRenderer.invoke('portrait:pick-image'),
        load: (payload) => ipcRenderer.invoke('portrait:load', payload),
        loadPs: (payload) => ipcRenderer.invoke('portrait:load-ps', payload),
        preview: (payload) => ipcRenderer.invoke('portrait:preview', payload),
        exportResult: (payload) => ipcRenderer.invoke('portrait:export', payload),
        sendToPs: (payload) => ipcRenderer.invoke('portrait:send-to-ps', payload),
        applyToPs: (payload) => ipcRenderer.invoke('portrait:apply-to-ps', payload)
    },
    autofix: {
        defaults: () => ipcRenderer.invoke('autofix:defaults'),
        pickDir: (kind) => ipcRenderer.invoke('autofix:pick-dir', kind),
        scan: (dir, recursive) => ipcRenderer.invoke('autofix:scan', dir, recursive),
        run: (recipe) => ipcRenderer.invoke('autofix:run', recipe),
        stop: () => ipcRenderer.invoke('autofix:stop'),
        onEvent: (fn) => onChannel('autofix:event', fn)
    },
    nodegraph: {
        pickJson: () => ipcRenderer.invoke('nodegraph:pick-json'),
        parse: (graphPath) => ipcRenderer.invoke('nodegraph:parse', graphPath),
        saveJson: (payload) => ipcRenderer.invoke('nodegraph:save-json', payload),
        pickOut: () => ipcRenderer.invoke('nodegraph:pick-out'),
        run: (payload) => ipcRenderer.invoke('nodegraph:run', payload),
        stop: () => ipcRenderer.invoke('nodegraph:stop'),
        status: () => ipcRenderer.invoke('nodegraph:status'),
        reveal: (p) => ipcRenderer.invoke('nodegraph:reveal', p),
        openPath: (p) => ipcRenderer.invoke('nodegraph:open-path', p),
        onEvent: (fn) => onChannel('nodegraph:event', fn)
    }
});
