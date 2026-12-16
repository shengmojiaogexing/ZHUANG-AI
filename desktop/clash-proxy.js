/* ============================================================
 * clash-proxy.js — Google AI Studio / Flow 渠道内置 Clash 自动代理
 *
 * 复用 Aurora AI 代理启动器（AIProxyLauncher，内置 Mihomo / Clash 内核）：
 *   · 仅当 Google AI Studio / Flow 渠道被选中（或发出 AI Studio 请求）时启动内核；
 *   · 主窗口通过 PAC 只把 Google 相关域名指向 127.0.0.1:<混合端口>；
 *   · 切换到其他渠道时恢复系统代理，并关闭由本程序自动启动的内核。
 *
 * 不修改 Windows 系统代理，不开启 TUN，不影响其他软件与渠道。
 * ============================================================ */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const http = require('http');
const { spawn } = require('child_process');

const DEFAULT_PORTS = { proxyPort: 17890, apiPort: 19090, uiPort: 17899 };
const NODE_GROUP = 'AI_PROXY';
const DEFAULT_ENSURE_TIMEOUT_MS = 35000;
const DEFAULT_STOP_TIMEOUT_MS = 15000;
const PROBE_TIMEOUT_MS = 900;
const NODE_HEALTH_URL = 'https://www.gstatic.com/generate_204';
const NODE_HEALTH_TIMEOUT_MS = 3500;

function isAutoClashChannel(channel) {
    const ch = String(channel || '').trim().toLowerCase();
    return ch === 'google' || ch === 'google-flow';
}

function shouldEnableFlowProxy(state) {
    return !!(state
        && state.channel === 'google-flow'
        && state.autoEnabled !== false
        && state.phase === 'ready'
        && state.enabled === true
        && state.coreRunning === true);
}

function normalizePort(value, fallback) {
    const n = Number(value);
    return (Number.isInteger(n) && n > 0 && n <= 65535) ? n : fallback;
}

/** 仅允许合法主机名，避免把 PAC 脚本注入任意字符；局域网地址不走该代理。 */
function normalizeHost(raw) {
    let host = String(raw == null ? '' : raw).trim().toLowerCase();
    if (!host || host.length > 253) return '';
    if (!/^[a-z0-9.-]+$/i.test(host)) return '';
    host = host.replace(/^\.+/, '').replace(/\.+$/, '');
    if (!host) return '';
    if (host === 'localhost' || host === '127.0.0.1' || host === '::1') return '';
    return host;
}

function launcherDataDir() {
    if (process.platform === 'win32') {
        const base = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
        return path.join(base, 'AIProxyLauncher');
    }
    return path.join(os.homedir(), 'Library', 'Application Support', 'AIProxyLauncher');
}

function readLauncherConfig() {
    const cfg = {
        proxyPort: DEFAULT_PORTS.proxyPort,
        apiPort: DEFAULT_PORTS.apiPort,
        uiPort: DEFAULT_PORTS.uiPort,
        subscribeUrl: '',
        selectedNode: ''
    };
    try {
        const parsed = JSON.parse(fs.readFileSync(path.join(launcherDataDir(), 'config.json'), 'utf8'));
        if (parsed && typeof parsed === 'object') {
            cfg.proxyPort = normalizePort(parsed.proxy_port, cfg.proxyPort);
            cfg.apiPort = normalizePort(parsed.api_port, cfg.apiPort);
            cfg.uiPort = normalizePort(parsed.ui_port, cfg.uiPort);
            cfg.subscribeUrl = String(parsed.subscribe_url || '');
            cfg.selectedNode = String(parsed.selected_node || '');
        }
    } catch (ignore) {}
    return cfg;
}

function persistSelectedNode(nodeName) {
    const file = path.join(launcherDataDir(), 'config.json');
    let parsed = {};
    try {
        const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (raw && typeof raw === 'object' && !Array.isArray(raw)) parsed = raw;
    } catch (err) {
        throw new Error('读取启动器配置失败：' + ((err && err.message) || String(err)));
    }
    parsed.selected_node = String(nodeName || '');
    const tmp = file + '.aurora.tmp';
    try {
        fs.writeFileSync(tmp, JSON.stringify(parsed, null, 2), 'utf8');
        fs.renameSync(tmp, file);
    } catch (err) {
        try { fs.unlinkSync(tmp); } catch (ignore) {}
        throw new Error('写入启动器配置失败：' + ((err && err.message) || String(err)));
    }
}

function requestJson(port, pathName, timeoutMs) {
    return new Promise((resolve) => {
        let settled = false;
        const finish = (value) => {
            if (settled) return;
            settled = true;
            resolve(value);
        };
        let req;
        try {
            req = http.request({
                host: '127.0.0.1',
                port,
                path: pathName,
                method: 'GET',
                timeout: timeoutMs,
                headers: { Connection: 'close' }
            }, (res) => {
                let body = '';
                res.setEncoding('utf8');
                res.on('data', (chunk) => { if (body.length < 8192) body += chunk; });
                res.on('end', () => {
                    let json = null;
                    try { json = body ? JSON.parse(body) : null; } catch (ignore) {}
                    finish({
                        ok: !!res.statusCode && res.statusCode >= 200 && res.statusCode < 300,
                        statusCode: res.statusCode || 0,
                        json
                    });
                });
            });
        } catch (ignore) {
            finish({ ok: false, statusCode: 0, json: null });
            return;
        }
        req.on('timeout', () => {
            try { req.destroy(new Error('timeout')); } catch (ignore) {}
            finish({ ok: false, statusCode: 0, json: null });
        });
        req.on('error', () => finish({ ok: false, statusCode: 0, json: null }));
        req.end();
    });
}

function requestHttp(port, method, pathName, body, timeoutMs) {
    return new Promise((resolve) => {
        let settled = false;
        const finish = (value) => {
            if (settled) return;
            settled = true;
            resolve(value);
        };
        let payload = null;
        try {
            if (body !== undefined && body !== null) {
                payload = Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8');
            }
        } catch (ignore) {
            finish({ ok: false, statusCode: 0, json: null, text: '' });
            return;
        }
        const headers = { Connection: 'close' };
        if (payload) {
            headers['Content-Type'] = 'application/json';
            headers['Content-Length'] = String(payload.length);
        }
        let req;
        try {
            req = http.request({
                host: '127.0.0.1',
                port,
                path: pathName,
                method: String(method || 'GET').toUpperCase(),
                headers,
                timeout: timeoutMs || 1500
            }, (res) => {
                let raw = '';
                res.setEncoding('utf8');
                res.on('data', (chunk) => { if (raw.length < 262144) raw += chunk; });
                res.on('end', () => {
                    let json = null;
                    try { json = raw ? JSON.parse(raw) : null; } catch (ignore) {}
                    finish({
                        ok: !!res.statusCode && res.statusCode >= 200 && res.statusCode < 300,
                        statusCode: res.statusCode || 0,
                        json,
                        text: raw.slice(0, 2000)
                    });
                });
            });
        } catch (ignore) {
            finish({ ok: false, statusCode: 0, json: null, text: '' });
            return;
        }
        req.on('timeout', () => {
            try { req.destroy(new Error('timeout')); } catch (ignore) {}
            finish({ ok: false, statusCode: 0, json: null, text: '' });
        });
        req.on('error', () => finish({ ok: false, statusCode: 0, json: null, text: '' }));
        if (payload) req.write(payload);
        req.end();
    });
}

function isProxyGroupType(type) {
    return /^(urltest|selector|fallback)$/i.test(String(type || ''));
}

function resolveActualNode(proxies, startName) {
    let current = String(startName || '');
    const seen = {};
    for (let i = 0; i < 8; i++) {
        if (!current || seen[current]) break;
        seen[current] = true;
        const p = proxies && proxies[current];
        if (!p) break;
        if (isProxyGroupType(p.type) && p.now) {
            current = String(p.now);
            continue;
        }
        break;
    }
    return current;
}

function isPortOpen(port, timeoutMs) {
    return new Promise((resolve) => {
        let settled = false;
        const finish = (value) => {
            if (settled) return;
            settled = true;
            resolve(value);
        };
        let socket;
        try {
            socket = net.connect({ host: '127.0.0.1', port });
        } catch (ignore) {
            finish(false);
            return;
        }
        socket.setTimeout(timeoutMs);
        socket.once('connect', () => {
            try { socket.end(); } catch (ignore) {}
            finish(true);
        });
        socket.once('timeout', () => {
            try { socket.destroy(); } catch (ignore) {}
            finish(false);
        });
        socket.once('error', () => finish(false));
    });
}

async function probeCore(config) {
    const res = await requestJson(config.apiPort, '/version', PROBE_TIMEOUT_MS);
    return !!(res.ok && res.json && (res.json.version || res.json.meta));
}

async function probeLauncherUi(config) {
    const res = await requestJson(config.uiPort, '/api/ping', 700);
    return !!(res.ok && res.json && res.json.app === 'AIProxyLauncher');
}

function lastErrorMessage(result, fallback) {
    const raw = String((result && (result.stderr || result.stdout)) || '').replace(/\u0000/g, '').trim();
    const line = raw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean).pop() || '';
    if (line) return line.replace(/^error:\s*/i, '').slice(0, 240);
    if (result && result.timedOut) return fallback || '操作超时';
    if (result && result.error) return String(result.error.message || result.error).slice(0, 240);
    if (result && typeof result.code === 'number') return '退出码 ' + result.code;
    return fallback || '未知错误';
}

function runLauncherProcess(exePath, args, timeoutMs) {
    return new Promise((resolve) => {
        let stdout = '';
        let stderr = '';
        let settled = false;
        const finish = (value) => {
            if (settled) return;
            settled = true;
            resolve(value);
        };
        let child;
        try {
            child = spawn(exePath, args, {
                cwd: path.dirname(exePath),
                windowsHide: true,
                stdio: ['ignore', 'pipe', 'pipe']
            });
        } catch (err) {
            finish({ started: false, code: null, stdout: '', stderr: '', error: err });
            return;
        }
        if (child.stdout) child.stdout.on('data', (chunk) => {
            stdout = (stdout + chunk.toString('utf8')).slice(-4096);
        });
        if (child.stderr) child.stderr.on('data', (chunk) => {
            stderr = (stderr + chunk.toString('utf8')).slice(-4096);
        });
        const timer = setTimeout(() => {
            try { child.kill(); } catch (ignore) {}
            finish({ started: true, code: null, stdout, stderr, timedOut: true });
        }, Math.max(1000, timeoutMs));
        child.once('error', (err) => {
            clearTimeout(timer);
            finish({ started: false, code: null, stdout, stderr, error: err });
        });
        child.once('exit', (code, signal) => {
            clearTimeout(timer);
            finish({ started: true, code, signal, stdout, stderr });
        });
    });
}

function buildPacScript(proxyPort, apiHost) {
    const port = normalizePort(proxyPort, DEFAULT_PORTS.proxyPort);
    const host = normalizeHost(apiHost);
    const exactHosts = ['generativelanguage.googleapis.com', 'aistudio.google.com'];
    if (host && exactHosts.indexOf(host) < 0) exactHosts.push(host);
    const exactExpr = exactHosts.map((h) => "host === '" + h + "'").join(' || ');
    return [
        'function FindProxyForURL(url, host) {',
        '  host = String(host || "").toLowerCase();',
        '  if (' + exactExpr + ') return "PROXY 127.0.0.1:' + port + '";',
        '  if (dnsDomainIs(host, ".googleapis.com") || dnsDomainIs(host, ".google.com") ||',
        '      dnsDomainIs(host, ".google") || dnsDomainIs(host, ".googleusercontent.com") ||',
        '      dnsDomainIs(host, ".gstatic.com")) {',
        '    return "PROXY 127.0.0.1:' + port + '";',
        '  }',
        '  return "DIRECT";',
        '}'
    ].join('\n');
}

class GoogleClashProxy {
    constructor(options) {
        const opts = options || {};
        this.session = opts.session || null;
        this.appRoot = opts.appRoot || __dirname;
        this.resourcesPath = opts.resourcesPath || process.resourcesPath || '';
        this.onState = typeof opts.onState === 'function' ? opts.onState : null;
        this.onLog = typeof opts.onLog === 'function' ? opts.onLog : null;
        this.ensureTimeoutMs = Number(opts.ensureTimeoutMs) > 0 ? Number(opts.ensureTimeoutMs) : DEFAULT_ENSURE_TIMEOUT_MS;
        this.stopTimeoutMs = Number(opts.stopTimeoutMs) > 0 ? Number(opts.stopTimeoutMs) : DEFAULT_STOP_TIMEOUT_MS;

        this._queue = Promise.resolve();
        this._ports = Object.assign({}, DEFAULT_PORTS);
        this._launcher = { path: '', source: '' };
        this._channel = '';
        this._autoEnabled = true;
        this._apiHost = '';
        this._enabled = false;
        this._proxyApplied = false;
        this._coreRunning = false;
        this._autoStarted = false;
        this._phase = 'idle';
        this._error = '';
        this._starting = null;
        this._configuredNode = '';
        this._selectedNode = '';
        this._actualNode = '';

        this._loadPorts();
        this._selectedNode = this._configuredNode || '';
        this._refreshLauncherPath();
        if (this._isSupported() && !this._launcher.path) {
            this._phase = 'unavailable';
            this._error = '未找到内置 Clash 启动器（Aurora AI 代理启动器）';
        }
    }

    _isSupported() {
        return process.platform === 'win32';
    }

    _loadPorts() {
        const cfg = readLauncherConfig();
        this._ports = { proxyPort: cfg.proxyPort, apiPort: cfg.apiPort, uiPort: cfg.uiPort };
        this._configuredNode = cfg.selectedNode || '';
    }

    _refreshLauncherPath() {
        const candidates = [];
        const envExe = String(process.env.AURORA_CLASH_LAUNCHER || '').trim();
        if (envExe) candidates.push({ path: envExe, source: 'env' });

        if (process.platform === 'win32') {
            const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
            candidates.push({ path: path.join(local, 'AIProxyLauncher', 'AIProxyLauncher.exe'), source: 'installed' });
            candidates.push({ path: path.join(local, 'Programs', 'AIProxyLauncher', 'AIProxyLauncher.exe'), source: 'installed' });
            if (this.resourcesPath) {
                candidates.push({ path: path.join(this.resourcesPath, 'clash', 'AIProxyLauncher.exe'), source: 'bundled' });
                candidates.push({ path: path.join(this.resourcesPath, 'AIProxyLauncher.exe'), source: 'bundled' });
            }
            if (this.appRoot) {
                candidates.push({ path: path.join(this.appRoot, 'build', 'AIProxyLauncher.exe'), source: 'local' });
            }
        }

        for (const candidate of candidates) {
            try {
                const st = fs.statSync(candidate.path);
                if (st.isFile() && st.size > 1024 * 1024) {
                    this._launcher = { path: candidate.path, source: candidate.source };
                    return;
                }
            } catch (ignore) {}
        }
        this._launcher = { path: '', source: '' };
    }

    _log(level, message, detail) {
        if (!this.onLog) return;
        try {
            this.onLog({ level: level || 'info', scope: '内置 Clash', message: String(message || ''), detail: detail || '' });
        } catch (ignore) {}
    }

    _emit() {
        if (!this.onState) return;
        try { this.onState(this.getState()); } catch (ignore) {}
    }

    getState() {
        const available = !!this._launcher.path;
        return {
            supported: this._isSupported(),
            available,
            launcherSource: this._launcher.source || '',
            launcherPath: this._launcher.path || '',
            phase: this._phase,
            error: this._error,
            coreRunning: !!this._coreRunning,
            enabled: !!this._enabled,
            autoStarted: !!this._autoStarted,
            channel: this._channel,
            autoEnabled: this._autoEnabled !== false,
            selectedNode: this._selectedNode || this._configuredNode || '',
            actualNode: this._actualNode || '',
            proxyPort: this._ports.proxyPort,
            apiPort: this._ports.apiPort,
            uiPort: this._ports.uiPort
        };
    }

    _enqueue(task) {
        const run = this._queue.then(task, task);
        this._queue = run.then(() => undefined, () => undefined);
        return run;
    }

    async refreshCoreStatus() {
        return this._enqueue(async () => {
            this._loadPorts();
            this._refreshLauncherPath();
            this._coreRunning = await probeCore(this._ports);
            if (!this._isSupported()) {
                this._phase = 'unavailable';
                this._error = '内置 Clash 仅支持 Windows';
            } else if (!this._launcher.path) {
                this._phase = 'unavailable';
                this._error = '未找到内置 Clash 启动器（Aurora AI 代理启动器）';
            } else if (this._enabled) {
                this._phase = this._coreRunning ? 'ready' : 'error';
                this._error = this._coreRunning ? '' : '内置 Clash 内核未运行';
            } else {
                this._phase = 'idle';
                this._error = '';
            }
            this._emit();
            return this.getState();
        });
    }

    _applyPac(enable) {
        return (async () => {
            if (!enable) {
                if (this._proxyApplied && this.session && typeof this.session.setProxy === 'function') {
                    try {
                        await this.session.setProxy({ mode: 'system' });
                    } catch (err) {
                        this._phase = 'error';
                        this._error = '恢复系统代理失败：' + ((err && err.message) || String(err)).slice(0, 180);
                        this._emit();
                        return false;
                    }
                }
                this._proxyApplied = false;
                this._enabled = false;
                if (this._phase !== 'error' && this._phase !== 'unavailable') this._phase = 'idle';
                this._emit();
                return true;
            }

            const pacUrl = 'data:application/x-ns-proxy-autoconfig;base64,' +
                Buffer.from(buildPacScript(this._ports.proxyPort, this._apiHost), 'utf8').toString('base64');
            if (this.session && typeof this.session.setProxy === 'function') {
                try {
                    await this.session.setProxy({ mode: 'pac_script', pacScript: pacUrl });
                } catch (err) {
                    this._enabled = false;
                    this._proxyApplied = false;
                    this._phase = 'error';
                    this._error = '设置内置 Clash 代理失败：' + ((err && err.message) || String(err)).slice(0, 180);
                    this._emit();
                    return false;
                }
            }
            this._proxyApplied = true;
            this._enabled = true;
            if (this._coreRunning) this._phase = 'ready';
            this._error = '';
            this._emit();
            return true;
        })();
    }

    _ensureCore() {
        if (this._starting) return this._starting;
        this._starting = (async () => {
            this._loadPorts();
            this._refreshLauncherPath();
            this._phase = 'starting';
            this._error = '';
            this._emit();

            if (!this._isSupported()) {
                this._phase = 'unavailable';
                this._error = '内置 Clash 仅支持 Windows';
                this._emit();
                return false;
            }

            if (await probeCore(this._ports)) {
                this._coreRunning = true;
                const portOpen = await isPortOpen(this._ports.proxyPort, PROBE_TIMEOUT_MS);
                if (!portOpen) {
                    this._phase = 'error';
                    this._error = '内置 Clash 内核已运行，但代理端口 ' + this._ports.proxyPort + ' 未就绪';
                    this._emit();
                    return false;
                }
                this._phase = 'ready';
                this._error = '';
                this._emit();
                return true;
            }

            if (!this._launcher.path) {
                this._phase = 'unavailable';
                this._error = '未找到内置 Clash 启动器（Aurora AI 代理启动器）';
                this._emit();
                return false;
            }

            const launcherSource = this._launcher.source === 'bundled'
                ? '随包内置'
                : (this._launcher.source === 'installed' ? '已安装' : '本地');
            this._log('info', '正在启动内置 Clash（' + launcherSource + '）…');

            const result = await runLauncherProcess(this._launcher.path, ['--ensure-proxy'], this.ensureTimeoutMs);
            this._loadPorts();
            const ready = await probeCore(this._ports);
            const portOpen = ready ? await isPortOpen(this._ports.proxyPort, PROBE_TIMEOUT_MS) : false;
            if (ready && portOpen) {
                this._coreRunning = true;
                this._autoStarted = true;
                this._phase = 'ready';
                this._error = '';
                this._log('info', '内置 Clash 已启动 · 127.0.0.1:' + this._ports.proxyPort);
                this._emit();
                return true;
            }

            this._coreRunning = ready;
            this._phase = 'error';
            this._error = lastErrorMessage(result, ready ? '内置 Clash 代理端口未就绪' : '启动内置 Clash 失败');
            this._log('error', '内置 Clash 启动失败', this._error);
            this._emit();
            return false;
        })();
        return this._starting.finally(() => { this._starting = null; });
    }

    async _maybeStopAutoCore() {
        if (!this._autoStarted) return;
        if (!this._launcher.path) {
            this._autoStarted = false;
            return;
        }
        this._loadPorts();
        if (await probeLauncherUi(this._ports)) {
            // 用户已打开 Aurora AI 代理启动器界面，内核交由它管理，不再自动关闭
            this._autoStarted = false;
            this._log('info', '检测到代理启动器界面正在运行，保留内置 Clash 内核');
            return;
        }
        const result = await runLauncherProcess(this._launcher.path, ['--stop-proxy'], this.stopTimeoutMs);
        const stillRunning = await probeCore(this._ports);
        this._coreRunning = stillRunning;
        if (stillRunning) {
            this._log('warn', '内置 Clash 未能自动关闭', lastErrorMessage(result, '代理内核仍在运行'));
            return;
        }
        this._autoStarted = false;
        this._phase = 'idle';
        this._error = '';
        this._log('info', '已离开 AI Studio / Flow 渠道，内置 Clash 已关闭');
    }

    async _testNodeHealth(actualNode) {
        const target = String(actualNode || '').trim();
        if (!target) {
            return { ok: false, delay: 0, node: '', error: '未找到实际节点' };
        }
        const timeout = NODE_HEALTH_TIMEOUT_MS;
        const pathName = '/proxies/' + encodeURIComponent(target) + '/delay'
            + '?url=' + encodeURIComponent(NODE_HEALTH_URL)
            + '&timeout=' + timeout;
        const res = await requestHttp(this._ports.apiPort, 'GET', pathName, null, timeout + 1800);
        const delay = Number(res && res.json && res.json.delay);
        if (res && res.ok && Number.isFinite(delay) && delay > 0) {
            return { ok: true, delay: Math.round(delay), node: target };
        }
        const raw = String((res && res.json && (res.json.message || res.json.error)) || '').trim();
        const statusCode = (res && res.statusCode) || 0;
        let error = raw || (statusCode ? ('HTTP ' + statusCode) : '检测超时');
        if (/timeout/i.test(error) || (res && res.statusCode === 504)) error = '超时';
        else if ((res && res.statusCode === 503) || /delay test/i.test(error)) error = '连接失败';
        return { ok: false, delay: 0, node: target, error: error.slice(0, 120) };
    }

    async _fetchNodesNow(options) {
        const opts = options || {};
        const res = await requestHttp(this._ports.apiPort, 'GET', '/proxies', null, 1800);
        if (!res.ok || !res.json || !res.json.proxies) {
            return { ok: false, error: this._coreRunning ? '读取节点列表失败' : '内置 Clash 未运行' };
        }
        const proxies = res.json.proxies;
        const mainGroup = proxies[NODE_GROUP];
        if (!mainGroup || !Array.isArray(mainGroup.all) || !mainGroup.all.length) {
            return { ok: false, error: '未找到内置 Clash 代理组 ' + NODE_GROUP };
        }
        const selected = String(mainGroup.now || '');
        const actualNode = resolveActualNode(proxies, selected);
        const nodes = [];
        const seen = {};
        for (const rawName of mainGroup.all) {
            const name = String(rawName || '');
            if (!name || seen[name]) continue;
            const p = proxies[name];
            if (!p) continue;
            seen[name] = true;
            let delay = 0;
            if (Array.isArray(p.history) && p.history.length) {
                const last = p.history[p.history.length - 1];
                delay = Number(last && last.delay) || 0;
            }
            nodes.push({
                name,
                type: String(p.type || ''),
                delay,
                isGroup: isProxyGroupType(p.type),
                now: String(p.now || '')
            });
        }
        if (!nodes.length) return { ok: false, error: '内置 Clash 代理组中没有可选节点' };
        const result = { ok: true, selected, actualNode, nodes };
        if (opts.testHealth) {
            const health = await this._testNodeHealth(actualNode || selected);
            result.health = health;
            const healthNode = nodes.find((n) => n.name === (health.node || actualNode));
            if (healthNode) healthNode.delay = health.ok ? health.delay : 0;
        }
        return result;
    }

    listNodes(payload) {
        const p = payload || {};
        const ensure = p.ensure === true;
        return this._enqueue(async () => {
            try {
                this._loadPorts();
                const wasRunning = this._coreRunning;
                let running = await probeCore(this._ports);
                if (!running && ensure) {
                    const ok = await this._ensureCore();
                    if (!ok) return { ok: false, error: this._error || '启动内置 Clash 失败', code: 'start_failed' };
                    this._loadPorts();
                    running = await probeCore(this._ports);
                }
                this._coreRunning = running;
                if (running !== wasRunning) this._emit();
                if (!running) return { ok: false, error: '内置 Clash 未运行', code: 'not_running' };
                const nodes = await this._fetchNodesNow({ testHealth: true });
                if (nodes.ok) {
                    this._selectedNode = nodes.selected;
                    this._actualNode = nodes.actualNode;
                }
                return nodes;
            } catch (err) {
                return { ok: false, error: '读取节点失败：' + ((err && err.message) || String(err)).slice(0, 180) };
            }
        });
    }

    selectNode(payload) {
        const p = payload || {};
        const nodeName = String(p.node == null ? '' : p.node).trim().slice(0, 200);
        return this._enqueue(async () => {
            try {
                if (!nodeName) return { ok: false, error: '节点名称不能为空' };
                this._loadPorts();
                this._coreRunning = await probeCore(this._ports);
                if (!this._coreRunning) return { ok: false, error: '内置 Clash 未运行，无法切换节点' };
                const before = await this._fetchNodesNow();
                if (!before.ok) return { ok: false, error: before.error || '读取节点列表失败' };
                if (!before.nodes.some((n) => n.name === nodeName)) {
                    return { ok: false, error: '节点不在内置 Clash 的可选列表中' };
                }
                if (before.selected === nodeName) {
                    this._selectedNode = before.selected;
                    this._actualNode = before.actualNode;
                    return before;
                }

                let warning = '';
                let switched = false;
                if (await probeLauncherUi(this._ports)) {
                    const uiRes = await requestHttp(this._ports.uiPort, 'POST', '/api/nodes/select', { name: nodeName }, 8000);
                    if (uiRes.ok && uiRes.json && uiRes.json.ok !== false) {
                        switched = true;
                    }
                }
                if (!switched) {
                    const putRes = await requestHttp(
                        this._ports.apiPort,
                        'PUT',
                        '/proxies/' + encodeURIComponent(NODE_GROUP),
                        { name: nodeName },
                        5000
                    );
                    if (!putRes.ok) {
                        const msg = (putRes.json && (putRes.json.message || putRes.json.error)) || putRes.text || ('HTTP ' + putRes.statusCode);
                        return { ok: false, error: '切换节点失败：' + String(msg).slice(0, 200) };
                    }
                    switched = true;
                    try {
                        persistSelectedNode(nodeName);
                    } catch (err) {
                        warning = '节点已切换，但保存启动器配置失败：' + ((err && err.message) || String(err)).slice(0, 160);
                    }
                }

                this._configuredNode = nodeName;
                const after = await this._fetchNodesNow({ testHealth: true });
                if (!after.ok) {
                    this._selectedNode = nodeName;
                    this._actualNode = '';
                    this._emit();
                    return {
                        ok: true,
                        selected: nodeName,
                        actualNode: '',
                        nodes: before.nodes,
                        warning: warning || '节点已切换，但刷新节点列表失败'
                    };
                }
                this._selectedNode = after.selected;
                this._actualNode = after.actualNode;
                this._log('info', '已切换内置 Clash 节点：' + nodeName + (after.actualNode && after.actualNode !== after.selected ? '（实际：' + after.actualNode + '）' : ''));
                this._emit();
                if (warning) after.warning = warning;
                return after;
            } catch (err) {
                return { ok: false, error: '切换节点失败：' + ((err && err.message) || String(err)).slice(0, 180) };
            }
        });
    }

    setChannel(payload) {
        const p = payload || {};
        const channel = String(p.channel || '').trim().toLowerCase().slice(0, 40);
        const autoEnabled = p.autoEnabled !== false;
        const apiHost = normalizeHost(p.apiHost);
        return this._enqueue(async () => {
            try {
                this._channel = channel;
                this._autoEnabled = autoEnabled;
                if (apiHost) this._apiHost = apiHost;
                if (isAutoClashChannel(channel) && autoEnabled) {
                    const ok = await this._ensureCore();
                    await this._applyPac(ok);
                } else {
                    await this._applyPac(false);
                    await this._maybeStopAutoCore();
                }
            } catch (err) {
                this._phase = 'error';
                this._error = '内置 Clash 操作失败：' + ((err && err.message) || String(err)).slice(0, 180);
                this._log('error', '内置 Clash 操作失败', this._error);
            }
            this._emit();
            return this.getState();
        });
    }

    ensureForGoogleRequest(payload) {
        const p = payload || {};
        const apiHost = normalizeHost(p.apiHost);
        return this._enqueue(async () => {
            try {
                if (apiHost) this._apiHost = apiHost;
                const ok = await this._ensureCore();
                await this._applyPac(ok);
            } catch (err) {
                this._phase = 'error';
                this._error = '内置 Clash 操作失败：' + ((err && err.message) || String(err)).slice(0, 180);
                this._log('error', '内置 Clash 操作失败', this._error);
            }
            this._emit();
            return this.getState();
        });
    }

    async shutdown() {
        await this._queue.catch(() => undefined);
        try {
            await this._applyPac(false);
            await this._maybeStopAutoCore();
        } catch (ignore) {}
    }
}

module.exports = {
    GoogleClashProxy,
    buildPacScript,
    isAutoClashChannel,
    shouldEnableFlowProxy,
    normalizeHost,
    NODE_GROUP,
    DEFAULT_PORTS
};
