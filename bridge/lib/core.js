/* ============================================================
 * core.js — Aurora Studio 桥接端精简工具层（零外部网络常量）
 *
 * 仅保留桥接端本地 Photoshop 操作所需的纯工具函数：
 *   · 日志输出
 *   · UXP UnitValue 数值换算与边界裁剪
 *   · Base64 / Uint8Array / DataURL 编解码与图像魔数检测
 * ============================================================ */
(function (root, factory) {
    'use strict';
    var api = factory(root);
    if (typeof module === 'object' && module.exports) module.exports = api;
    if (root) root.HuanmengCore = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
    'use strict';

    var VERSION = '1.2.0-bridge';
    var logger = (root.console || { log: function () {} });

    function setLogger(next) {
        if (next && typeof next.log === 'function') logger = next;
    }

    function log() {
        try {
            if (logger && typeof logger.log === 'function') logger.log.apply(logger, arguments);
        } catch (ignore) {}
    }

    function toNumber(value) {
        if (value && typeof value === 'object' && value._value !== undefined) {
            return Number(value._value) || 0;
        }
        return Number(value) || 0;
    }

    function clamp(value, min, max) {
        var numeric = Number(value);
        if (!isFinite(numeric)) numeric = min;
        return numeric < min ? min : (numeric > max ? max : numeric);
    }

    function base64ToUint8Array(base64) {
        var text = String(base64 || '').replace(/^data:[^;]+;base64,/, '').replace(/\s+/g, '');
        var binary = (typeof atob === 'function' ? atob(text) : Buffer.from(text, 'base64').toString('binary'));
        var bytes = new Uint8Array(binary.length);
        for (var i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        return bytes;
    }

    function uint8ArrayToBase64(bytes) {
        var binary = '';
        var chunk = 0x8000;
        for (var i = 0; i < bytes.length; i += chunk) {
            binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
        }
        return (typeof btoa === 'function' ? btoa(binary) : Buffer.from(binary, 'binary').toString('base64'));
    }

    function arrayBufferToBase64(buffer) {
        return uint8ArrayToBase64(new Uint8Array(buffer));
    }

    function base64ToArrayBuffer(base64) {
        return base64ToUint8Array(base64).buffer;
    }

    function detectImageMimeType(buffer, headerValue) {
        var header = String(headerValue || '').split(';')[0].trim().toLowerCase();
        if (/^image\/(?:png|jpe?g|webp|gif)$/.test(header)) {
            return header === 'image/jpg' ? 'image/jpeg' : header;
        }
        var bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer || 0);
        if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
        if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
        if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
            && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return 'image/webp';
        if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) return 'image/gif';
        return 'image/png';
    }

    function dataUrlToParts(dataUrl) {
        var match = String(dataUrl || '').match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/s);
        if (!match) return null;
        return { mimeType: match[1].toLowerCase(), base64: match[2] };
    }

    function toDataUrl(base64, mimeType) {
        var text = String(base64 || '');
        if (/^data:image\//i.test(text)) return text;
        return 'data:' + (mimeType || 'image/png') + ';base64,' + text.replace(/\s+/g, '');
    }

    function uniqueId(prefix) {
        return (prefix || 'aurora') + '_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);
    }

    function formatTimestamp(date) {
        return (date || new Date()).toLocaleString('zh-CN');
    }

    return {
        VERSION: VERSION,
        setLogger: setLogger,
        log: log,
        toNumber: toNumber,
        clamp: clamp,
        base64ToUint8Array: base64ToUint8Array,
        uint8ArrayToBase64: uint8ArrayToBase64,
        arrayBufferToBase64: arrayBufferToBase64,
        base64ToArrayBuffer: base64ToArrayBuffer,
        detectImageMimeType: detectImageMimeType,
        dataUrlToParts: dataUrlToParts,
        toDataUrl: toDataUrl,
        uniqueId: uniqueId,
        formatTimestamp: formatTimestamp
    };
});
