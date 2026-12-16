'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('FlowDrawerAPI', {
    getState: () => ipcRenderer.invoke('flow:get-state'),
    nav: (action) => ipcRenderer.invoke('flow:nav', action),
    navGo: (url) => ipcRenderer.invoke('flow:nav-go', url),
    toggleDrawer: (open) => ipcRenderer.invoke('flow:toggle-drawer', open),
    setDetached: (detached) => ipcRenderer.invoke('flow:set-detached', detached),
    manualReturn: () => ipcRenderer.invoke('flow:manual-return'),
    cancelTask: () => ipcRenderer.invoke('flow:cancel-task'),
    copyStagedImage: () => ipcRenderer.invoke('flow:copy-staged-image'),
    copyStagedPrompt: () => ipcRenderer.invoke('flow:copy-staged-prompt'),
    saveConfig: (patch) => ipcRenderer.invoke('flow:save-config', patch),
    openExternal: () => ipcRenderer.invoke('flow:open-external'),
    onState: (fn) => {
        const listener = (_e, data) => fn(data);
        ipcRenderer.on('flow:state', listener);
        return () => ipcRenderer.removeListener('flow:state', listener);
    }
});
