'use strict';

const { contextBridge, ipcRenderer } = require('electron');

/* ============================================================
 * 加密资源：发布包里只有 lumina/nb3.enc 与 lumina/presets.enc
 * （AES-256-GCM），Lumina 预设明文不随包发布，只存在于开发目录。
 * 预加载处于沙箱环境没有 fs，解密交给主进程，这里同步取回源码字符串。
 * ============================================================ */
(function exposeGuardedLuminaSources() {
    try {
        const data = ipcRenderer.sendSync('guard:lumina-sources');
        if (data && data.nb3 && data.presets) {
            contextBridge.exposeInMainWorld('LuminaSources', data);
        }
    } catch (ignore) {
        // 取不到时静默跳过，渲染层回落到本地明文脚本
    }
})();

function onChannel(channel, fn) {
    const listener = (_ev, data) => fn(data);
    ipcRenderer.on(channel, listener);
    return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld('ZhuangDesktop', {
    isDesktop: true,
    platform: process.platform,
    getWindowState: () => ipcRenderer.invoke('win:get-state'),
    setAlwaysOnTop: (on) => ipcRenderer.invoke('win:set-top', !!on),
    setTheme: (theme) => ipcRenderer.invoke('win:set-theme', theme),
    onTopChanged: (fn) => onChannel('win:top-changed', fn),
    minimize: () => ipcRenderer.invoke('win:minimize'),
    close: () => ipcRenderer.invoke('win:close'),

    /* PS Bridge */
    getBridgeStatus: () => ipcRenderer.invoke('bridge:status'),
    callBridge: (method, params, timeoutMs, id) =>
        ipcRenderer.invoke('bridge:call', { method, params, timeoutMs, id }),
    installPsBridge: () => ipcRenderer.invoke('bridge:install-ps-plugin'),
    onBridgeStatus: (fn) => onChannel('bridge:status', fn),
    onBridgeDoc: (fn) => onChannel('bridge:doc', fn),
    onBridgeProgress: (fn) => onChannel('bridge:rpc-progress', fn),
    onMainLog: (fn) => onChannel('desktop:log', fn),

    /* 内置 Flow 侧展面板 */
    getFlowState: () => ipcRenderer.invoke('flow:get-state'),
    toggleFlowDrawer: (open) => ipcRenderer.invoke('flow:toggle-drawer', open),
    setFlowSide: (side) => ipcRenderer.invoke('flow:set-side', side),
    saveFlowConfig: (patch) => ipcRenderer.invoke('flow:save-config', patch),
    onFlowState: (fn) => onChannel('flow:state', fn),

    /* 可吸附弹窗面板（图层包 / 自动修图 / 人像精修） */
    getPanelStates: () => ipcRenderer.invoke('panel:states'),
    togglePanel: (name, open) => ipcRenderer.invoke('panel:toggle', name, open),
    setPanelSide: (name, side) => ipcRenderer.invoke('panel:set-side', name, side),
    onPanelState: (fn) => onChannel('panel:state', fn),

    /* 客户端公告与自动更新（来源：zero-ai.cloud） */
    getAppInfo: () => ipcRenderer.invoke('app:info'),
    fetchAppNotice: () => ipcRenderer.invoke('app:notice-fetch'),
    checkAppUpdate: () => ipcRenderer.invoke('app:update-check'),
    downloadAppUpdate: (payload) => ipcRenderer.invoke('app:update-download', payload || {}),
    installAppUpdate: () => ipcRenderer.invoke('app:update-install'),
    openDownloadedUpdate: () => ipcRenderer.invoke('app:update-open-downloaded'),
    onAppNotice: (fn) => onChannel('app:notice', fn),
    onAppUpdateProgress: (fn) => onChannel('app:update-progress', fn),

    /* 提示词汇总上报 / 个人特化版上传 */
    reportPrompt: (payload) => ipcRenderer.invoke('app:prompt-report', payload || {}),
    uploadSelectionToGallery: (payload) => ipcRenderer.invoke('app:gallery-upload', payload || {}),
    uploadPersonalRecord: (payload) => ipcRenderer.invoke('app:record-upload', payload || {}),

    /* 内置快捷圆环 */
    getRingStatus: () => ipcRenderer.invoke('ring:get-status'),
    showRing: () => ipcRenderer.invoke('ring:show'),
    syncRingPresets: (groups) => ipcRenderer.invoke('ring:sync-presets', groups),
    setRingAltRightScope: (scope) => ipcRenderer.invoke('ring:set-alt-right', scope),
    requestMacRingPermission: () => ipcRenderer.invoke('ring:request-mac-permission'),
    onRingStatus: (fn) => onChannel('ring:status', fn),
    onRingApplyPreset: (fn) => onChannel('ring:apply-preset', fn),

    /* 原生文件、剪贴板与网络代理 */
    chooseFolder: () => ipcRenderer.invoke('fs:choose-folder'),
    pickImageFile: () => ipcRenderer.invoke('fs:pick-image'),
    pickJsonFile: () => ipcRenderer.invoke('fs:pick-json'),
    saveImage: (payload) => ipcRenderer.invoke('fs:save-image', payload),
    writeHistoryFile: (payload) => ipcRenderer.invoke('fs:history-write', payload),
    readHistoryFile: (payload) => ipcRenderer.invoke('fs:history-read', payload),
    deleteHistoryFile: (fileName) => ipcRenderer.invoke('fs:history-delete', fileName),
    copyText: (text) => ipcRenderer.invoke('clipboard:write', text),
    notify: (payload) => ipcRenderer.invoke('sys:notify', payload),
    netRequest: (payload) => ipcRenderer.invoke('net:request', payload),
    netUploadMultipart: (payload) => ipcRenderer.invoke('net:upload-multipart', payload),
    openExternal: (url) => ipcRenderer.invoke('shell:open-external', url),

    /* 内置 Clash：仅 Google AI Studio 渠道自动代理 */
    getClashState: () => ipcRenderer.invoke('clash:get-state'),
    syncGoogleClash: (payload) => ipcRenderer.invoke('clash:sync-channel', payload),
    ensureGoogleClash: (payload) => ipcRenderer.invoke('clash:ensure-google', payload),
    listClashNodes: (payload) => ipcRenderer.invoke('clash:list-nodes', payload),
    selectClashNode: (payload) => ipcRenderer.invoke('clash:select-node', payload),
    onClashState: (fn) => onChannel('clash:state', fn)
});
