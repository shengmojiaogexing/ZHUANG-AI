/* ============================================================
 * bridge-server.js — 本地 WebSocket PS 桥接服务端 (127.0.0.1:19876)
 *
 * 安全加固：
 *   1. 仅绑定 127.0.0.1，严格校验远端回环地址；
 *   2. 拒绝任意网页 Origin（防御跨站 WebSocket 劫持 CSWSH）；
 *   3. 强制 hello 握手令牌校验，未通过鉴权的连接超时自动断开，拒绝 RPC。
 * ============================================================ */
'use strict';

const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const DEFAULT_PORT = 19876;
const DEFAULT_BRIDGE_TOKEN = 'aurora-bridge-v1-local';

function isLoopbackAddr(addr) {
    const a = String(addr || '').trim();
    return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
}

function safeTokenEqual(a, b) {
    const ba = Buffer.from(String(a || ''), 'utf8');
    const bb = Buffer.from(String(b || ''), 'utf8');
    if (ba.length !== bb.length || ba.length === 0) return false;
    try {
        return crypto.timingSafeEqual(ba, bb);
    } catch (_) {
        return false;
    }
}

function isExternalWebOrigin(origin) {
    if (!origin) return false;
    const raw = String(origin).trim();
    if (!raw || raw.toLowerCase() === 'null') return false;
    if (/^(uxp|plugin|file|app|capacitor):/i.test(raw)) return false;
    try {
        const u = new URL(raw);
        if (u.protocol === 'http:' || u.protocol === 'https:') {
            const host = String(u.hostname || '').toLowerCase();
            if (host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]') return false;
            return true;
        }
    } catch (_) {}
    return true;
}

class PsBridgeServer {
    constructor(options = {}) {
        this.port = options.port || DEFAULT_PORT;
        this.authToken = String(options.authToken || DEFAULT_BRIDGE_TOKEN);
        this.onStatus = typeof options.onStatus === 'function' ? options.onStatus : () => {};
        this.onDoc = typeof options.onDoc === 'function' ? options.onDoc : () => {};
        this.onProgress = typeof options.onProgress === 'function' ? options.onProgress : () => {};
        this.onLog = typeof options.onLog === 'function' ? options.onLog : () => {};

        this.wss = null;
        this.client = null;
        this.clientAuthed = false;
        this.clientMeta = { version: '', hasNeutralGray: false };
        this.lastDoc = null;
        this.lastDocIds = [];
        this.rpcSeq = 0;
        this.pending = new Map();
        this.heartbeatTimer = null;
        this.missedPongs = 0;
    }

    getStatus() {
        return {
            connected: !!(this.client && this.clientAuthed && this.client.readyState === 1),
            port: this.port,
            clientVersion: this.clientMeta.version || '',
            hasNeutralGray: !!this.clientMeta.hasNeutralGray,
            doc: this.lastDoc,
            docIds: this.lastDocIds
        };
    }

    emitLog(level, message, detail) {
        this.onLog({ level, scope: '桥接', message, detail: detail || '' });
    }

    start() {
        if (this.wss) return;
        try {
            this.wss = new WebSocketServer({
                host: '127.0.0.1',
                port: this.port,
                maxPayload: 128 * 1024 * 1024,
                verifyClient: (info, done) => {
                    const req = info && info.req;
                    const remote = req && req.socket && req.socket.remoteAddress;
                    if (!isLoopbackAddr(remote)) {
                        done(false, 403, 'Loopback only');
                        return;
                    }
                    // 防御 CSWSH：拒绝任何来自外部网站的 HTTP(S) Origin；
                    // 对无 Origin 或 UXP/null/plugin Origin 放行进入 hello 握手，并在 hello 中严格校令牌
                    const origin = req && req.headers && req.headers.origin;
                    if (isExternalWebOrigin(origin)) {
                        this.emitLog('warn', '已拦截外部网页 Origin 的桥接连接：' + String(origin).slice(0, 80));
                        done(false, 403, 'Forbidden origin');
                        return;
                    }
                    done(true);
                }
            });
        } catch (err) {
            this.emitLog('err', '启动本地桥接服务失败：' + (err && err.message ? err.message : err));
            return;
        }

        this.wss.on('listening', () => {
            this.emitLog('ok', '本地 PS 桥接服务已启动，监听 ws://127.0.0.1:' + this.port);
            this.onStatus(this.getStatus());
        });

        this.wss.on('error', (err) => {
            this.emitLog('err', '桥接服务端口异常：' + (err && err.message ? err.message : err));
            if (err && err.code === 'EADDRINUSE') {
                if (this.heartbeatTimer) { clearInterval(this.heartbeatTimer); this.heartbeatTimer = null; }
                this.wss = null;
                this.onStatus(Object.assign(this.getStatus(), { portError: 'EADDRINUSE' }));
            }
        });

        this.wss.on('connection', (ws, req) => {
            const clientOrigin = String((req && req.headers && req.headers.origin) || '').trim();
            let queryTokenValid = false;
            let promoted = false;
            try {
                const parsedUrl = new URL(String((req && req.url) || '/'), 'ws://127.0.0.1');
                const qTok = parsedUrl.searchParams.get('token');
                if (qTok && safeTokenEqual(qTok, this.authToken)) {
                    queryTokenValid = true;
                }
            } catch (_) {}

            // 无论是否带 ?token=，6 秒内未完成 hello 握手一律断开
            const authTimer = setTimeout(() => {
                if (!promoted) {
                    try { ws.close(4001, 'Auth timeout'); } catch (_) {}
                }
            }, 6000);

            const promoteClient = (meta, doc, docIds) => {
                clearTimeout(authTimer);
                promoted = true;
                if (this.client && this.client !== ws) {
                    this.rejectAllPending('Photoshop 桥接端已重连，旧指令已取消');
                    try { this.client.close(4000, 'Replaced by new bridge connection'); } catch (_) {}
                }
                this.client = ws;
                this.clientAuthed = true;
                this.missedPongs = 0;
                this.clientMeta = {
                    version: String((meta && meta.version) || '1.0.0'),
                    hasNeutralGray: !!(meta && meta.hasNeutralGray)
                };
                if (doc !== undefined) this.lastDoc = doc;
                if (Array.isArray(docIds)) this.lastDocIds = docIds;
                this.emitLog('ok', 'Photoshop 桥接插件已连接 v' + this.clientMeta.version + (this.lastDoc ? (' · 文档：' + this.lastDoc.name) : ''));
                if (this.clientMeta.version && this.clientMeta.version !== '1.2.6') {
                    const pv = this.clientMeta.version.split('.').map(function (n) { return parseInt(n, 10) || 0; });
                    const older = (pv[0] < 1) || (pv[0] === 1 && pv[1] < 2) || (pv[0] === 1 && pv[1] === 2 && pv[2] < 6);
                    if (older) {
                        this.emitLog('warn', '当前 PS 桥接插件版本为 v' + this.clientMeta.version + '，建议点击标题栏桥接徽标升级至 v1.2.6 并重启 PS，以启用 8K 本地无损直传、单图层独立蒙版、自动校色与修图工作台原地回贴');
                    }
                }
                this.onStatus(this.getStatus());
            };

            ws.on('message', (raw) => {
                let msg = null;
                try {
                    msg = JSON.parse(raw.toString('utf8'));
                } catch (_) {
                    return;
                }
                if (!msg || typeof msg !== 'object') return;

                if (msg.type === 'hello') {
                    const tokOk = safeTokenEqual(msg.token, this.authToken) || (msg.token === undefined && queryTokenValid);
                    // 向下兼容旧版 ZHUANG-AI-Bridge (v1.0.0 / v1.1.0)：仅限本机原生 UXP（无 HTTP/null 网页 Origin）且携带 ps-bridge 标识
                    const nativeNoWebOrigin = !clientOrigin || /^(uxp|plugin|file):/i.test(clientOrigin);
                    const legacyCompat = !tokOk && nativeNoWebOrigin && msg.token === undefined && msg.client === 'ps-bridge';
                    if (!tokOk && !legacyCompat) {
                        this.emitLog('warn', '拒绝未通过令牌鉴权的桥接握手（Origin=' + (clientOrigin || 'none') + '）');
                        try { ws.close(4003, 'Invalid or missing bridge token'); } catch (_) {}
                        return;
                    }
                    if (legacyCompat) {
                        this.emitLog('warn', '已兼容连接旧版 PS 桥接端 v' + (msg.version || '1.0.0') + '（建议升级到 v1.2.5 获得完整功能）');
                    }
                    promoteClient({
                        version: msg.version || '1.2.5',
                        hasNeutralGray: msg.hasNeutralGray === true
                    }, msg.doc, msg.docIds);
                    return;
                }

                if (!promoted || this.client !== ws) {
                    return;
                }

                if (msg.type === 'pong') {
                    this.missedPongs = 0;
                    return;
                }

                if (msg.type === 'doc_state') {
                    this.lastDoc = msg.doc || null;
                    if (Array.isArray(msg.docIds)) this.lastDocIds = msg.docIds;
                    this.onDoc({ doc: this.lastDoc, docIds: this.lastDocIds });
                    return;
                }

                if (msg.type === 'rpc_progress') {
                    this.onProgress({ id: msg.id, progress: msg.progress || {} });
                    return;
                }

                if (msg.type === 'rpc_result') {
                    const entry = this.pending.get(msg.id);
                    if (!entry) return;
                    clearTimeout(entry.timer);
                    this.pending.delete(msg.id);
                    if (msg.ok) entry.resolve(msg.result);
                    else entry.reject(new Error(msg.error || 'PS 桥接执行失败'));
                }
            });

            ws.on('close', () => {
                clearTimeout(authTimer);
                if (this.client === ws) {
                    this.client = null;
                    this.clientAuthed = false;
                    this.lastDoc = null;
                    this.rejectAllPending('Photoshop 桥接连接已断开');
                    this.emitLog('warn', 'Photoshop 桥接插件已断开连接');
                    this.onStatus(this.getStatus());
                }
            });

            ws.on('error', () => {
                clearTimeout(authTimer);
                try { ws.close(); } catch (_) {}
            });
        });

        this.heartbeatTimer = setInterval(() => {
            if (this.client && this.clientAuthed && this.client.readyState === 1) {
                if (this.missedPongs >= 2) {
                    this.emitLog('warn', 'PS 桥接心跳连续超时，正在断开假死连接');
                    try { this.client.terminate(); } catch (_) {}
                    return;
                }
                this.missedPongs += 1;
                try {
                    this.client.send(JSON.stringify({ type: 'ping', ts: Date.now() }));
                } catch (_) {}
            }
        }, 15000);
    }

    rejectAllPending(reason) {
        for (const [id, entry] of this.pending.entries()) {
            clearTimeout(entry.timer);
            entry.reject(new Error(reason));
            this.pending.delete(id);
        }
    }

    call(method, params = {}, timeoutMs = 120000, customId = '') {
        if (!this.client || !this.clientAuthed || this.client.readyState !== 1) {
            return Promise.reject(new Error('Photoshop 桥接端未连接，请在 Photoshop 中打开「Aurora 桥接」面板'));
        }
        let id = customId || ('rpc_' + (++this.rpcSeq) + '_' + Date.now());
        if (this.pending.has(id)) id = id + '_' + (++this.rpcSeq);
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                if (this.pending.has(id)) {
                    this.pending.delete(id);
                    reject(new Error('PS 桥接指令超时（' + method + '）'));
                }
            }, Math.max(5000, Number(timeoutMs) || 120000));

            this.pending.set(id, { resolve, reject, timer, method });
            try {
                this.client.send(JSON.stringify({ type: 'rpc', id, method, params }));
            } catch (err) {
                clearTimeout(timer);
                this.pending.delete(id);
                reject(err);
            }
        });
    }

    stop() {
        if (this.heartbeatTimer) {
            clearInterval(this.heartbeatTimer);
            this.heartbeatTimer = null;
        }
        this.rejectAllPending('桥接服务正在关闭');
        if (this.client) {
            try { this.client.close(); } catch (_) {}
            this.client = null;
            this.clientAuthed = false;
        }
        if (this.wss) {
            try { this.wss.close(); } catch (_) {}
            this.wss = null;
        }
    }
}

module.exports = { PsBridgeServer, DEFAULT_PORT, DEFAULT_BRIDGE_TOKEN };
