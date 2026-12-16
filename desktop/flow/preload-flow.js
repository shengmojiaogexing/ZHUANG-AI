'use strict';

const { webFrame } = require('electron');

// 在 Flow 页面主世界被动观测成图响应（仅被动读取，不篡改/不自动触发任何请求）：
//   1. 区分「上传参考图 (maseQ)」与「真实生成成图 (ogiZ0b / 生成结果的 as29s)」，
//      避免把刚上传的 PS 选区原图误判为生成的成图；
//   2. 先完整解码 batchexecute 多重 JSON 转义（\u003d / \u0026 / \/ / \"），再提取高清成图 URL，
//      彻底杜绝签名参数被截断导致的 HTTP 403；
//   3. 收集高清成图 URL 到 window.__FLOW_BRIDGE_OUTPUTS__，供回传 PS 与无限画布使用。
function installFlowObserverHook() {
    if (window.__FLOW_BRIDGE_HOOKED__) return;
    window.__FLOW_BRIDGE_HOOKED__ = true;
    window.__FLOW_BRIDGE_OUTPUTS__ = [];
    window.__FLOW_BRIDGE_OUTPUT_SEQ__ = 0;
    window.__FLOW_BRIDGE_GEN_IDS__ = new Set();

    const pushOutput = (url, source, assetId) => {
        if (!url || typeof url !== 'string') return false;
        const cleaned = url
            .replace(/\\+u003d/gi, '=')
            .replace(/\\+u0026/gi, '&')
            .replace(/\\+u002f/gi, '/')
            .replace(/\\+\//g, '/')
            .replace(/\\+"/g, '')
            .replace(/[\\"'<>)\]]+$/g, '')
            .trim();
        if (!cleaned || cleaned.length < 30) return false;
        if (/googleusercontent\.com\/a\//i.test(cleaned)) return false;

        const list = window.__FLOW_BRIDGE_OUTPUTS__;
        if (!list.some((item) => item.url === cleaned)) {
            window.__FLOW_BRIDGE_OUTPUT_SEQ__ += 1;
            list.push({
                seq: window.__FLOW_BRIDGE_OUTPUT_SEQ__,
                url: cleaned,
                source: source || 'net',
                assetId: assetId || '',
                ts: Date.now()
            });
            if (list.length > 100) list.shift();
        }
        return true;
    };

    const inspectResponse = (reqUrl, respText) => {
        if (!reqUrl || !respText || typeof respText !== 'string') return;
        const rpcMatch = reqUrl.match(/rpcids=([^&]+)/i);
        const rpcId = rpcMatch ? decodeURIComponent(rpcMatch[1]) : '';

        // 关键：先解码 JSON/batchexecute 中的多重转义字符再提取 URL，
        // 避免 flow-content.google 带签名链接在 \u003d 处被截断成 ?E 导致 HTTP 403！
        const normalized = respText
            .replace(/\\+u003d/gi, '=')
            .replace(/\\+u0026/gi, '&')
            .replace(/\\+u002f/gi, '/')
            .replace(/\\+\//g, '/')
            .replace(/\\+"/g, '"');

        // 1. ogiZ0b 是 flow.google.com 图像生成的真实返回 RPC（含生成图 UUID 与 1024+ 高清 CDN URL）
        if (rpcId.includes('ogiZ0b')) {
            const uuidMatches = normalized.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi) || [];
            uuidMatches.forEach((id) => window.__FLOW_BRIDGE_GEN_IDS__.add(id));

            const cdnMatches = normalized.match(/https?:\/\/flow-content\.google\/image\/[^"'\s<>)\]]+/gi) || [];
            for (const raw of cdnMatches) {
                const idMatch = raw.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
                if (idMatch) window.__FLOW_BRIDGE_GEN_IDS__.add(idMatch[1]);
                pushOutput(raw, 'ogiZ0b-cdn', idMatch ? idMatch[1] : '');
            }

            const lh3Matches = normalized.match(/https?:\/\/lh3\.googleusercontent\.com\/asb\/[^"'\s<>)\]]+/gi) || [];
            for (const raw of lh3Matches) pushOutput(raw, 'ogiZ0b-lh3', '');
            return;
        }

        // 2. as29s 会同时用于查询上传图与生成图；仅当其 UUID 属于刚刚生成的 UUID，
        //    或响应内包含提示词/生成元数据时，才收录为高清成图（不会误收上传的选区原图！）
        if (rpcId.includes('as29s')) {
            const allIds = normalized.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi) || [];
            const matchedGenId = allIds.find((id) => window.__FLOW_BRIDGE_GEN_IDS__.has(id)) || '';
            const assetId = matchedGenId || allIds[0] || '';
            const isKnownGen = !!matchedGenId;
            const hasPromptMeta = /\[null,null,\[\["[^"]{2,}/.test(normalized);
            if (isKnownGen || hasPromptMeta) {
                const lh3Matches = normalized.match(/https?:\/\/lh3\.googleusercontent\.com\/asb\/[^"'\s<>)\]]+/gi) || [];
                for (const raw of lh3Matches) pushOutput(raw, 'as29s-lh3', assetId);
            }
            return;
        }

        // 3. 兼容 labs.google/fx 旧版接口直接返回的高清成图
        if (/labs\.google\/fx|aisandbox-pa\.googleapis\.com/i.test(reqUrl) && !/upload/i.test(reqUrl)) {
            const matches = normalized.match(/https?:\/\/(?:lh3\.googleusercontent\.com|storage\.googleapis\.com)[^"'\s<>)\]]+/gi) || [];
            for (const raw of matches) pushOutput(raw, 'fx-url', '');
        }
    };

    const origFetch = window.fetch;
    if (typeof origFetch === 'function') {
        window.fetch = async function (...args) {
            const input = args[0];
            const reqUrl = typeof input === 'string' ? input : (input && input.url) || '';
            const response = await origFetch.apply(this, args);
            try {
                if (reqUrl && /(batchexecute|labs\.google\/fx|aisandbox-pa\.googleapis\.com)/i.test(reqUrl)) {
                    response.clone().text().then((txt) => inspectResponse(reqUrl, txt)).catch(() => {});
                }
            } catch (_) {}
            return response;
        };
    }

    const origOpen = XMLHttpRequest.prototype.open;
    const origSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function (method, url, ...rest) {
        this.__fbUrl = String(url || '');
        return origOpen.call(this, method, url, ...rest);
    };
    XMLHttpRequest.prototype.send = function (body) {
        this.addEventListener('load', () => {
            try {
                const url = this.__fbUrl || this.responseURL || '';
                if (url && /(batchexecute|labs\.google\/fx|aisandbox-pa\.googleapis\.com)/i.test(url)) {
                    const txt = (this.responseType === '' || this.responseType === 'text') ? String(this.responseText || '') : '';
                    inspectResponse(url, txt);
                }
            } catch (_) {}
        });
        return origSend.call(this, body);
    };
}

const HOOK_SCRIPT = `(${installFlowObserverHook.toString()})();`;

try {
    webFrame.executeJavaScript(HOOK_SCRIPT, true).catch(() => {});
} catch (_) {}
