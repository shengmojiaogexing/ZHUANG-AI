'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('RingAPI', {
    onOpen: (fn) => {
        const listener = (_e, data) => fn(data);
        ipcRenderer.on('ring:open-data', listener);
        return () => ipcRenderer.removeListener('ring:open-data', listener);
    },
    applyPreset: (payload) => ipcRenderer.invoke('ring:select-preset', payload),
    close: () => ipcRenderer.invoke('ring:hide')
});
