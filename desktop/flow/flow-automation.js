'use strict';

/**
 * Google Flow 人机协作桥接引擎（自动传图与填词 -> 人工手动点生成 -> 自动抓取高清成图回传）
 *
 * 设计原则：
 *   1. 不自动点击提交/生成按钮，不触碰、不绕过 reCAPTCHA Enterprise；
 *   2. 自动把 PS 选区图/参考图传入 Flow 页面（DataTransfer file-input / 原生 trusted paste），
 *      并把提示词填入 Flow 编辑框；
 *   3. 所有页面内执行逻辑均以原生 JS 函数形式通过 runInPage() 序列化执行（彻底杜绝模板字符串转义语法错误），
 *      并在页面侧自带 try/catch 返回具体错误信息；
 *   4. 在上传完成后拍摄基线快照，严格区分「刚上传的选区原图」与「用户点生成后的新成图」；
 *   5. 优先从被动观测到的 ogiZ0b / as29s 高清成图队列提取无损原图，辅以 DOM 新图 Diff 自动回传。
 */

const crypto = require('crypto');
const { clipboard, nativeImage } = require('electron');

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 安全在 Flow 页面中执行原生 JS 函数（零模板转义风险 + 带 userGesture 权限 + 透出真实错误）
 */
async function runInPage(webContents, fn, ...args) {
    if (!webContents || webContents.isDestroyed()) {
        throw new Error('Flow 浏览器视图未就绪或已关闭');
    }
    const code = `(() => {
        try {
            return (${fn.toString()}).apply(null, ${JSON.stringify(args)});
        } catch (err) {
            return { __pageExecError: (err && err.message) ? String(err.message) : String(err) };
        }
    })()`;
    const res = await webContents.executeJavaScript(code, true);
    if (res && typeof res === 'object' && res.__pageExecError) {
        throw new Error('Flow 页面脚本异常: ' + res.__pageExecError);
    }
    return res;
}

async function runAsyncInPage(webContents, fn, ...args) {
    if (!webContents || webContents.isDestroyed()) {
        throw new Error('Flow 浏览器视图未就绪或已关闭');
    }
    const code = `(async () => {
        try {
            return await (${fn.toString()}).apply(null, ${JSON.stringify(args)});
        } catch (err) {
            return { __pageExecError: (err && err.message) ? String(err.message) : String(err) };
        }
    })()`;
    const res = await webContents.executeJavaScript(code, true);
    if (res && typeof res === 'object' && res.__pageExecError) {
        throw new Error('Flow 页面异步脚本异常: ' + res.__pageExecError);
    }
    return res;
}

/* ---------------- 页面内执行的纯 JS 函数（可被 node --check 直接校验） ---------------- */

function pageInspectFlow(sel) {
    const cfgSel = sel || {};
    const isVisible = (el) => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        const s = getComputedStyle(el);
        return r.width > 12 && r.height > 12 && s.visibility !== 'hidden' && s.display !== 'none';
    };
    const safeQuery = (q) => {
        if (!q) return null;
        try { return document.querySelector(q); } catch (_) { return null; }
    };
    const findPrompt = () => {
        if (cfgSel.promptInput) {
            const c = safeQuery(cfgSel.promptInput);
            if (isVisible(c)) return c;
        }
        const flowBox = document.querySelector('div[role="textbox"][aria-label*="create" i], [role="textbox"][contenteditable="true"]');
        if (isVisible(flowBox)) return flowBox;
        const candidates = Array.from(document.querySelectorAll(
            'textarea, [contenteditable="true"][role="textbox"], div[contenteditable="true"], [role="textbox"]'
        )).filter(isVisible);
        candidates.sort((a, b) => {
            const ra = a.getBoundingClientRect();
            const rb = b.getBoundingClientRect();
            return (rb.width * rb.height) - (ra.width * ra.height);
        });
        return candidates[0] || null;
    };
    const isRecaptchaOrHidden = (el) => {
        if (!el) return true;
        const idName = ((el.id || '') + ' ' + (el.name || '')).toLowerCase();
        if (idName.includes('recaptcha') || idName.includes('captcha')) return true;
        const s = getComputedStyle(el);
        return s.display === 'none' || s.visibility === 'hidden' || el.getAttribute('aria-hidden') === 'true';
    };
    const promptEl = findPrompt();
    const mountedPromptEl = promptEl || Array.from(document.querySelectorAll(
        'div[role="textbox"][aria-label*="create" i], [role="textbox"][contenteditable="true"], textarea'
    )).find((el) => !isRecaptchaOrHidden(el)) || null;
    const fileInputs = Array.from(document.querySelectorAll('input[type="file"]')).length;
    const imgCount = Array.from(document.querySelectorAll('img')).filter((i) => Math.max(i.naturalWidth || 0, i.naturalHeight || 0) >= 256).length;
    const onProject = /flow\.google\.com\/project\/|labs\.google\/fx\/tools\/flow\/project/i.test(location.href);
    return {
        title: document.title || '',
        hasPromptInput: !!(promptEl || (onProject && mountedPromptEl)),
        promptVisible: !!promptEl,
        onProject,
        promptTag: (promptEl || mountedPromptEl) ? (promptEl || mountedPromptEl).tagName : '',
        fileInputs,
        imgCount,
        hookReady: !!window.__FLOW_BRIDGE_HOOKED__
    };
}

function pageTakeSnapshot() {
    const keys = new Set();
    const keyOf = (src) => {
        if (!src) return '';
        if (src.length <= 512) return src;
        return src.slice(0, 128) + '#' + src.length + '#' + src.slice(-64);
    };
    document.querySelectorAll('img').forEach((img) => {
        const src = img.currentSrc || img.src || '';
        const k = keyOf(src);
        if (k) keys.add(k);
    });
    const outputs = Array.isArray(window.__FLOW_BRIDGE_OUTPUTS__) ? window.__FLOW_BRIDGE_OUTPUTS__ : [];
    const lastSeq = Number(window.__FLOW_BRIDGE_OUTPUT_SEQ__)
        || (outputs.length ? Number(outputs[outputs.length - 1].seq || outputs.length) : 0);
    return {
        existingSrcs: Array.from(keys),
        outputCursorSeq: lastSeq,
        timestamp: Date.now()
    };
}

function pageHasFileInput(sel) {
    const cfgSel = sel || {};
    const safeQuery = (q) => {
        if (!q) return null;
        try { return document.querySelector(q); } catch (_) { return null; }
    };
    const inputs = Array.from(document.querySelectorAll('input[type="file"]'));
    const fileInput = safeQuery(cfgSel.fileInput)
        || inputs.find((el) => /image|\*/i.test(el.accept || ''))
        || inputs[0];
    return !!fileInput;
}

async function pageInjectViaFileInput(images, sel) {
    const cfgSel = sel || {};
    const safeQuery = (q) => {
        if (!q) return null;
        try { return document.querySelector(q); } catch (_) { return null; }
    };
    const inputs = Array.from(document.querySelectorAll('input[type="file"]'));
    const fileInput = safeQuery(cfgSel.fileInput)
        || inputs.find((el) => /image|\*/i.test(el.accept || ''))
        || inputs[0];
    if (!fileInput) return { hasFileInput: false };

    const dataUrlToFile = (dataUrl, idx) => {
        const raw = String(dataUrl || '').trim();
        const match = raw.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/is);
        const mime = match ? match[1] : 'image/png';
        const b64 = (match ? match[2] : raw.replace(/^data:[^,]+,/, '')).replace(/\s+/g, '');
        const bin = atob(b64);
        const arr = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
        const ext = mime.includes('jpeg') || mime.includes('jpg') ? 'jpg' : (mime.includes('webp') ? 'webp' : 'png');
        return new File([arr], 'ps_selection_' + (idx + 1) + '.' + ext, { type: mime });
    };

    try {
        const files = (images || []).map(dataUrlToFile);
        if (!files.length) return { hasFileInput: true, ok: false };
        if (!fileInput.multiple && files.length > 1) {
            for (let i = 0; i < files.length; i++) {
                const single = new DataTransfer();
                single.items.add(files[i]);
                fileInput.files = single.files;
                fileInput.dispatchEvent(new Event('input', { bubbles: true }));
                fileInput.dispatchEvent(new Event('change', { bubbles: true }));
                await new Promise((r) => setTimeout(r, 700));
            }
        } else {
            const dt = new DataTransfer();
            files.forEach((f) => dt.items.add(f));
            fileInput.files = dt.files;
            fileInput.dispatchEvent(new Event('input', { bubbles: true }));
            fileInput.dispatchEvent(new Event('change', { bubbles: true }));
        }
        return { hasFileInput: true, ok: true, uploaded: files.length, method: 'file-input' };
    } catch (_) {
        return { hasFileInput: false };
    }
}

function pageFocusPrompt(sel) {
    const cfgSel = sel || {};
    const isUsable = (el) => {
        if (!el) return false;
        const idName = ((el.id || '') + ' ' + (el.name || '')).toLowerCase();
        if (idName.includes('recaptcha') || idName.includes('captcha')) return false;
        const r = el.getBoundingClientRect();
        const s = getComputedStyle(el);
        return r.width > 12 && r.height > 12 && s.display !== 'none' && s.visibility !== 'hidden';
    };
    const safeQuery = (q) => {
        if (!q) return null;
        try { return document.querySelector(q); } catch (_) { return null; }
    };
    const customEl = safeQuery(cfgSel.promptInput);
    const el = (isUsable(customEl) ? customEl : null)
        || Array.from(document.querySelectorAll(
            'div[role="textbox"][aria-label*="create" i], [role="textbox"][contenteditable="true"], textarea, div[contenteditable="true"]'
        )).find(isUsable) || null;
    if (el) {
        try { el.click(); } catch (_) {}
        try { el.focus(); } catch (_) {}
        return true;
    }
    return false;
}

function pageFillPrompt(promptText, sel) {
    const cfgSel = sel || {};
    const isVisible = (el) => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        const s = getComputedStyle(el);
        return r.width > 12 && r.height > 12 && s.visibility !== 'hidden' && s.display !== 'none';
    };
    const safeQuery = (q) => {
        if (!q) return null;
        try { return document.querySelector(q); } catch (_) { return null; }
    };
    const findPrompt = () => {
        if (cfgSel.promptInput) {
            const c = safeQuery(cfgSel.promptInput);
            if (isVisible(c)) return c;
        }
        const flowBox = document.querySelector('div[role="textbox"][aria-label*="create" i], [role="textbox"][contenteditable="true"]');
        if (isVisible(flowBox)) return flowBox;
        const candidates = Array.from(document.querySelectorAll(
            'textarea, [contenteditable="true"][role="textbox"], div[contenteditable="true"], [role="textbox"]'
        )).filter(isVisible);
        candidates.sort((a, b) => {
            const ra = a.getBoundingClientRect();
            const rb = b.getBoundingClientRect();
            return (rb.width * rb.height) - (ra.width * ra.height);
        });
        return candidates[0] || flowBox || null;
    };

    const inputEl = findPrompt();
    if (!inputEl) {
        return { ok: false, error: '未在当前 Flow 页面找到提示词输入框（请先进入具体项目页）' };
    }

    try { inputEl.click(); } catch (_) {}
    try { inputEl.focus(); } catch (_) {}

    if (inputEl.tagName === 'TEXTAREA' || inputEl.tagName === 'INPUT') {
        const proto = inputEl.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const desc = Object.getOwnPropertyDescriptor(proto, 'value');
        if (desc && desc.set) desc.set.call(inputEl, promptText);
        else inputEl.value = promptText;
        inputEl.dispatchEvent(new Event('input', { bubbles: true }));
        inputEl.dispatchEvent(new Event('change', { bubbles: true }));
        return { ok: true, tag: inputEl.tagName, needNativeInsert: false };
    }

    // Angular / Slate / ProseMirror contenteditable（适配 flow.google.com）
    try {
        const selection = window.getSelection();
        if (selection) {
            const range = document.createRange();
            range.selectNodeContents(inputEl);
            selection.removeAllRanges();
            selection.addRange(range);
        }
    } catch (_) {}

    let inserted = false;
    try {
        document.execCommand('delete', false);
        inserted = !!document.execCommand('insertText', false, promptText);
    } catch (_) {}

    const currentText = String(inputEl.innerText || inputEl.textContent || '').trim();
    const expectedHead = String(promptText || '').trim().slice(0, 24);
    const matched = !!currentText && (!expectedHead || currentText.indexOf(expectedHead) >= 0);
    if (!inserted || !matched) {
        return { ok: true, tag: inputEl.tagName, needNativeInsert: true };
    }
    try {
        inputEl.dispatchEvent(new InputEvent('input', { bubbles: true, data: promptText, inputType: 'insertText' }));
    } catch (_) {}
    return { ok: true, tag: inputEl.tagName, needNativeInsert: false };
}

async function pageFetchImageFallback(targetUrl) {
    try {
        const resp = await fetch(targetUrl, { credentials: 'include' });
        if (resp.ok) {
            const blob = await resp.blob();
            if (blob && blob.size > 2048) {
                const dataUrl = await new Promise((resolve, reject) => {
                    const reader = new FileReader();
                    reader.onload = () => resolve(reader.result);
                    reader.onerror = reject;
                    reader.readAsDataURL(blob);
                });
                if (typeof dataUrl === 'string' && /^data:image\//i.test(dataUrl)) {
                    return { dataUrl, sourceUrl: targetUrl };
                }
            }
        }
    } catch (_) {}

    const imgs = Array.from(document.querySelectorAll('img'));
    const matched = imgs.find((i) => (i.currentSrc || i.src) === targetUrl && i.complete && i.naturalWidth > 0);
    if (matched) {
        try {
            const canvas = document.createElement('canvas');
            canvas.width = matched.naturalWidth;
            canvas.height = matched.naturalHeight;
            canvas.getContext('2d').drawImage(matched, 0, 0);
            return { dataUrl: canvas.toDataURL('image/png'), sourceUrl: targetUrl };
        } catch (_) {}
    }
    return null;
}

function pagePollNewCandidates(existingKeys, cursorSeq, minEdge) {
    const existing = new Set(existingKeys || []);
    const keyOf = (src) => {
        if (!src) return '';
        if (src.length <= 512) return src;
        return src.slice(0, 128) + '#' + src.length + '#' + src.slice(-64);
    };
    const candidates = [];

    // 1. 按单调递增 seq 读取 ogiZ0b / 生成态 as29s 高清成图队列（队列超 100 条 shift 后依然绝不卡死）
    const outputs = Array.isArray(window.__FLOW_BRIDGE_OUTPUTS__) ? window.__FLOW_BRIDGE_OUTPUTS__ : [];
    const minSeq = Number(cursorSeq) || 0;
    for (let i = 0; i < outputs.length; i++) {
        const item = outputs[i];
        if (!item || !item.url) continue;
        const itemSeq = Number(item.seq || 0);
        if (itemSeq > 0 ? itemSeq <= minSeq : i < minSeq) continue;
        if (!existing.has(keyOf(item.url))) {
            candidates.push({ url: item.url, key: keyOf(item.url), assetId: item.assetId || '', source: item.source || 'flow-net' });
        }
    }

    // 2. DOM 新增成图兜底
    if (!candidates.length) {
        const imgs = Array.from(document.querySelectorAll('img'));
        for (const img of imgs) {
            if (!img.complete) continue;
            const w = img.naturalWidth || 0;
            const h = img.naturalHeight || 0;
            const src = img.currentSrc || img.src || '';
            const k = keyOf(src);
            if (!src || !k || existing.has(k)) continue;
            if (Math.max(w, h) < (Number(minEdge) || 512)) continue;
            if (/googleusercontent\.com\/a\//i.test(src)) continue;
            if (img.closest && img.closest('[role="textbox"], [data-testid*="ingredient" i], [aria-label*="reference" i]')) continue;
            candidates.push({ url: src, key: k, assetId: '', width: w, height: h, source: 'dom-diff' });
        }
    }

    return { candidates };
}

function pageCollectLatestUrls(threshold) {
    const minDim = Number(threshold) || 384;
    const urls = [];
    const add = (u) => {
        if (!u || typeof u !== 'string') return;
        const s = u.trim();
        if (!s || /googleusercontent\.com\/a\//i.test(s)) return;
        if (!urls.includes(s)) urls.push(s);
    };
    const outputs = Array.isArray(window.__FLOW_BRIDGE_OUTPUTS__) ? window.__FLOW_BRIDGE_OUTPUTS__ : [];
    for (let i = outputs.length - 1; i >= 0; i--) {
        if (outputs[i] && outputs[i].url) add(outputs[i].url);
    }
    const imgs = Array.from(document.querySelectorAll('img')).filter((img) => {
        if (!img.complete) return false;
        const src = img.currentSrc || img.src || '';
        if (!src || /googleusercontent\.com\/a\//i.test(src)) return false;
        return Math.max(img.naturalWidth || 0, img.naturalHeight || 0) >= minDim;
    });
    for (let i = imgs.length - 1; i >= 0; i--) {
        add(imgs[i].currentSrc || imgs[i].src || '');
    }
    return urls.slice(0, 12);
}

/* ---------------- 主进程编排方法 ---------------- */

async function inspectFlowPage(webContents, customSelectors) {
    if (!webContents || webContents.isDestroyed()) {
        return { ready: false, reason: '浏览器视图未就绪' };
    }
    const url = webContents.getURL() || '';
    if (!url || url === 'about:blank') {
        return { ready: false, url, reason: '尚未打开 Google Flow 页面' };
    }
    if (/accounts\.google\.com/i.test(url)) {
        return { ready: false, url, needLogin: true, reason: '请先登录您的 Google 账号并进入 Flow 项目' };
    }

    try {
        const result = await runInPage(webContents, pageInspectFlow, customSelectors || {});
        return { ready: !!(result && result.hasPromptInput), url, ...(result || {}) };
    } catch (err) {
        return { ready: false, url, reason: err && err.message ? err.message : String(err) };
    }
}

async function takePostUploadSnapshot(webContents) {
    try {
        const snap = await runInPage(webContents, pageTakeSnapshot);
        return snap || { existingSrcs: [], outputCursorSeq: 0, timestamp: Date.now() };
    } catch (_) {
        return { existingSrcs: [], outputCursorSeq: 0, timestamp: Date.now() };
    }
}

async function injectImagesIntoFlow(webContents, images, customSelectors, onLog, signal) {
    if (!images || !images.length) return { uploaded: 0, method: 'none' };
    if (signal && signal.aborted) return { uploaded: 0, method: 'aborted' };

    const resolvedImages = await resolveDataUrlsForUpload(webContents, images, signal, onLog);
    if (!resolvedImages.length || (signal && signal.aborted)) {
        return { uploaded: 0, method: signal && signal.aborted ? 'aborted' : 'none' };
    }

    // 1. 先轻量探测页面是否存在 <input type="file">，避免无意义序列化大图进脚本
    let hasFileInput = false;
    try {
        hasFileInput = !!(await runInPage(webContents, pageHasFileInput, customSelectors || {}));
    } catch (_) {
        hasFileInput = false;
    }

    if (hasFileInput && !(signal && signal.aborted)) {
        try {
            const fileInputRes = await runAsyncInPage(webContents, pageInjectViaFileInput, resolvedImages, customSelectors || {});
            if (fileInputRes && fileInputRes.hasFileInput && fileInputRes.ok) {
                if (onLog) onLog('info', `已通过文件控件传入 ${fileInputRes.uploaded} 张选区/参考图`);
                await sleepAbortable(2200, signal);
                return fileInputRes;
            }
        } catch (err) {
            if (onLog) onLog('warn', '文件控件传图失败，自动改用剪贴板粘贴: ' + (err && err.message ? err.message : err));
        }
    }

    if (signal && signal.aborted) return { uploaded: 0, method: 'aborted' };

    // 2. 使用 Electron 原生受信任粘贴 webContents.paste() 逐张贴入 Flow 编辑区
    let pastedCount = 0;
    try {
        webContents.focus();
        await runInPage(webContents, pageFocusPrompt, customSelectors || {});
        await sleepAbortable(180, signal);

        for (let i = 0; i < resolvedImages.length; i++) {
            if (signal && signal.aborted) break;
            const imgObj = nativeImage.createFromDataURL(String(resolvedImages[i] || ''));
            if (imgObj.isEmpty()) continue;
            clipboard.writeImage(imgObj);
            await sleepAbortable(120, signal);
            if (signal && signal.aborted) break;
            webContents.paste();
            pastedCount += 1;
            await sleepAbortable(1800, signal);
        }
        if (!(signal && signal.aborted) && resolvedImages.length > 1) {
            const firstImg = nativeImage.createFromDataURL(String(resolvedImages[0] || ''));
            if (!firstImg.isEmpty()) clipboard.writeImage(firstImg);
        }
    } catch (err) {
        if (onLog) onLog('warn', '自动粘贴选区图失败（可点击提示条「复制选区图」后手动 Ctrl+V）: ' + (err && err.message ? err.message : err));
    }

    if (signal && signal.aborted) return { ok: false, uploaded: pastedCount, method: 'aborted' };
    if (onLog) onLog('info', `已通过原生剪贴板向 Flow 贴入 ${pastedCount} 张选区/参考图`);
    await sleepAbortable(900, signal);
    return { ok: pastedCount > 0, uploaded: pastedCount, method: 'native-paste' };
}

async function fillPromptOnly(webContents, prompt, customSelectors, onLog, signal) {
    const cleanPrompt = String(prompt || '').trim();
    if (!cleanPrompt) return { ok: true, skipped: true };
    if (signal && signal.aborted) return { ok: false, error: '任务已取消' };

    try {
        webContents.focus();
        const res = await runInPage(webContents, pageFillPrompt, cleanPrompt, customSelectors || {});
        if (signal && signal.aborted) return { ok: false, error: '任务已取消' };
        if (res && res.ok && res.needNativeInsert && typeof webContents.insertText === 'function') {
            try {
                // 仅在再次确认输入框聚焦后再全选替换，避免全选整页
                const focused = await runInPage(webContents, pageFocusPrompt, customSelectors || {});
                if (focused) {
                    webContents.selectAll();
                    await sleepAbortable(40, signal);
                    if (!(signal && signal.aborted)) await webContents.insertText(cleanPrompt);
                }
            } catch (_) {}
        }
        if (res && res.ok && onLog) {
            onLog('info', '已自动填入提示词，等待您在 Flow 中手动点击「生成」');
        }
        return res || { ok: false, error: '填入提示词未返回状态' };
    } catch (err) {
        return { ok: false, error: err && err.message ? err.message : String(err) };
    }
}

function sleepAbortable(ms, signal) {
    if (!signal) return sleep(ms);
    if (signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
        const onAbort = () => { clearTimeout(t); resolve(); };
        const t = setTimeout(() => {
            try { signal.removeEventListener('abort', onAbort); } catch (_) {}
            resolve();
        }, ms);
        signal.addEventListener('abort', onAbort, { once: true });
    });
}

async function resolveDataUrlsForUpload(webContents, images, signal, onLog) {
    const out = [];
    for (const raw of (images || [])) {
        if (signal && signal.aborted) break;
        const s = String(raw || '').trim();
        if (!s) continue;
        if (/^data:image\//i.test(s)) {
            out.push(s);
        } else if (/^https?:\/\//i.test(s)) {
            const conv = await convertUrlToDataUrl(webContents, s, onLog, signal);
            if (conv && conv.dataUrl) out.push(conv.dataUrl);
        }
    }
    return out;
}

function detectImageMime(buf, headerCt) {
    if (headerCt && /^image\/[a-zA-Z0-9.+-]+/i.test(headerCt)) {
        return headerCt.split(';')[0].trim().toLowerCase();
    }
    if (!buf || buf.length < 12) return '';
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47) return 'image/png';
    if (buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) return 'image/jpeg';
    if (buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46
        && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) return 'image/webp';
    if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return 'image/gif';
    return '';
}

async function convertUrlToDataUrl(webContents, url, onLog, signal) {
    const targetUrl = String(url || '').trim();
    if (!targetUrl) return null;
    if (/^data:image\//i.test(targetUrl)) return { dataUrl: targetUrl, sourceUrl: '' };
    if (signal && signal.aborted) return null;

    if (/^https?:\/\//i.test(targetUrl) && webContents && !webContents.isDestroyed() && webContents.session && typeof webContents.session.fetch === 'function') {
        const tryFetch = async (headers) => {
            const ctrl = new AbortController();
            const timer = setTimeout(() => ctrl.abort(), 30000);
            const onExt = () => ctrl.abort();
            if (signal) signal.addEventListener('abort', onExt, { once: true });
            try {
                return await webContents.session.fetch(targetUrl, {
                    method: 'GET',
                    credentials: 'include',
                    headers,
                    signal: ctrl.signal
                });
            } finally {
                clearTimeout(timer);
                if (signal) { try { signal.removeEventListener('abort', onExt); } catch (_) {} }
            }
        };
        try {
            let resp = await tryFetch({
                'Referer': 'https://flow.google.com/',
                'Accept': 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8'
            });
            if (resp.status === 403) {
                resp = await tryFetch({
                    'Accept': 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8'
                });
            }
            if (resp.ok) {
                const ab = await resp.arrayBuffer();
                const buf = Buffer.from(ab);
                const ct = (resp.headers && resp.headers.get('content-type')) || '';
                const mime = detectImageMime(buf, ct);
                if (buf.length > 2048 && mime) {
                    return {
                        dataUrl: `data:${mime};base64,${buf.toString('base64')}`,
                        sourceUrl: targetUrl,
                        bytes: buf.length
                    };
                }
                if (onLog) onLog('warn', `拉取到的非图像内容 (${ct || 'unknown'}, ${buf.length}B): ${targetUrl.slice(0, 72)}`);
            } else if (onLog) {
                onLog('warn', `主进程拉图返回 HTTP ${resp.status}: ${targetUrl.slice(0, 88)}`);
            }
        } catch (err) {
            if (onLog) onLog('warn', `主进程拉图异常: ${err && err.message ? err.message : err}`);
        }
    }

    if (!webContents || webContents.isDestroyed()) return null;
    try {
        return await runAsyncInPage(webContents, pageFetchImageFallback, targetUrl);
    } catch (_) {
        return null;
    }
}

async function waitForManualGenerationResult(webContents, snapshot, options) {
    const opts = options || {};
    const count = Math.max(1, Number(opts.count) || 1);
    const timeoutMs = (Number(opts.timeoutSec) || 420) * 1000;
    const minEdge = Number(opts.minImageEdge) || 512;
    const signal = opts.signal;
    const onProgress = opts.onProgress || (() => {});

    const startedAt = Date.now();
    const collected = [];
    const seen = new Set(snapshot.existingSrcs || []);
    const seenAssetIds = new Set();
    const seenHashes = new Set();
    let lastCaptureAt = 0;

    while (Date.now() - startedAt < timeoutMs) {
        if (signal && signal.aborted) {
            return { success: false, error: '任务已取消' };
        }

        if (collected.length > 0 && lastCaptureAt > 0 && (Date.now() - lastCaptureAt) >= 3500) {
            return { success: true, images: collected, source: collected[0].source || 'flow-batch-settle' };
        }

        await sleepAbortable(1000, signal);
        if (signal && signal.aborted) {
            return { success: false, error: '任务已取消' };
        }
        if (!webContents || webContents.isDestroyed()) {
            return { success: false, error: 'Flow 浏览器视图已关闭' };
        }

        let found = null;
        try {
            found = await runInPage(
                webContents,
                pagePollNewCandidates,
                Array.from(seen),
                Number(snapshot.outputCursorSeq || snapshot.outputCursor) || 0,
                minEdge
            );
        } catch (_) {
            // 页面临时导航/刷新时忽略单次轮询异常，下一轮继续监听
            continue;
        }

        if (found && Array.isArray(found.candidates) && found.candidates.length) {
            for (const cand of found.candidates) {
                if (signal && signal.aborted) return { success: false, error: '任务已取消' };
                const candKey = cand.key || cand.url;
                if (seen.has(candKey) || seen.has(cand.url)) continue;
                if (cand.assetId && seenAssetIds.has(cand.assetId)) {
                    seen.add(candKey);
                    continue;
                }
                seen.add(candKey);
                const converted = await convertUrlToDataUrl(webContents, cand.url, opts.onLog, signal);
                if (converted && converted.dataUrl) {
                    const hash = crypto.createHash('sha256').update(converted.dataUrl).digest('hex');
                    if (seenHashes.has(hash)) {
                        if (cand.assetId) seenAssetIds.add(cand.assetId);
                        continue;
                    }
                    seenHashes.add(hash);
                    if (cand.assetId) seenAssetIds.add(cand.assetId);
                    collected.push({
                        dataUrl: converted.dataUrl,
                        sourceUrl: converted.sourceUrl || cand.url,
                        source: cand.source
                    });
                    lastCaptureAt = Date.now();
                    onProgress(`已捕获 ${collected.length} 张高清成图，正在回传…`);
                    if (collected.length >= count) {
                        return { success: true, images: collected, source: cand.source };
                    }
                }
            }
        }
    }

    if (collected.length > 0) {
        return { success: true, images: collected, source: 'partial-timeout' };
    }
    return {
        success: false,
        error: '等待手动生成超时。若页面已出图，可直接点击顶部「回传最新图」按钮。'
    };
}

async function captureLatestImageFromPage(webContents, minEdge, onLog) {
    const threshold = Number(minEdge) || 384;
    let candidateUrls = [];
    try {
        candidateUrls = (await runInPage(webContents, pageCollectLatestUrls, threshold)) || [];
    } catch (err) {
        return { success: false, error: '读取 Flow 页面成图失败：' + (err && err.message ? err.message : err) };
    }

    if (!candidateUrls.length) {
        return { success: false, error: '当前页面未找到可回传的大尺寸成图（请确认已在 Flow 项目页且图片已生成显示）' };
    }

    for (const url of candidateUrls) {
        const converted = await convertUrlToDataUrl(webContents, url, onLog);
        if (converted && converted.dataUrl) {
            return { success: true, images: [converted] };
        }
    }
    return { success: false, error: '已定位到成图但拉取图像字节失败，请查看后台日志中的 HTTP 状态' };
}

async function runAssistedFlowWorkflow(webContents, task, config, callbacks) {
    const cb = callbacks || {};
    const onLog = cb.onLog || (() => {});
    const onStatus = cb.onStatus || (() => {});
    const onReadyForManualClick = cb.onReadyForManualClick || (() => {});

    onStatus('检查 Flow 页面…');
    let page = await inspectFlowPage(webContents, config.selectors);
    for (let attempt = 0; !page.ready && attempt < 8; attempt++) {
        if (page.needLogin) break;
        if (task.signal && task.signal.aborted) {
            return { success: false, error: '任务已取消' };
        }
        await sleep(350);
        page = await inspectFlowPage(webContents, config.selectors);
    }
    if (!page.ready) {
        const curUrl = page.url || '';
        const onFlowLobby = /flow\.google\.com\/?(\?.*)?$|labs\.google\/fx\/tools\/flow\/?(\?.*)?$/i.test(curUrl);
        return {
            success: false,
            error: page.reason || (onFlowLobby
                ? '当前停留在 Flow 首页，请先在「Flow 工作区」点击「New project」或进入一个已有项目后再试'
                : '请先在「Flow 工作区」中进入一个 Google Flow 项目页面')
        };
    }

    onStatus('正在填入提示词…');
    const fillRes = await fillPromptOnly(webContents, task.prompt, config.selectors, onLog, task.signal);
    if (task.signal && task.signal.aborted) return { success: false, error: '任务已取消' };
    if (!fillRes.ok) {
        onLog('warn', fillRes.error || '未能自动定位提示词框，请点「复制提示词」手动粘贴');
    }

    const shouldUpload = task.contextMode !== 'text-continue' && Array.isArray(task.images) && task.images.length > 0;
    if (shouldUpload) {
        onStatus(`正在将 ${task.images.length} 张选区/参考图贴入 Flow…`);
        await injectImagesIntoFlow(webContents, task.images, config.selectors, onLog, task.signal);
        if (task.signal && task.signal.aborted) return { success: false, error: '任务已取消' };
    } else if (task.contextMode === 'text-continue') {
        onLog('info', '纯文字续改模式：保持 Flow 当前上下文，不传选区图');
    }

    const snapshot = await takePostUploadSnapshot(webContents);

    onStatus('请点击 Flow「生成」· 出图自动回传');
    onReadyForManualClick();

    const waitRes = await waitForManualGenerationResult(webContents, snapshot, {
        count: task.count || 1,
        timeoutSec: config.timeoutSec || 420,
        minImageEdge: config.minImageEdge || 512,
        signal: task.signal,
        onLog: onLog,
        onProgress: (msg) => {
            onStatus(msg);
            onLog('info', msg);
        }
    });

    return waitRes;
}

module.exports = {
    inspectFlowPage,
    takePostUploadSnapshot,
    injectImagesIntoFlow,
    fillPromptOnly,
    waitForManualGenerationResult,
    captureLatestImageFromPage,
    runAssistedFlowWorkflow
};
