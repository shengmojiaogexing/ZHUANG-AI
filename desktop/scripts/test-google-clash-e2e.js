/* ============================================================
 * scripts/test-google-clash-e2e.js — 桌面端自动 Clash 端到端验证
 *
 * 使用独立的临时 userData 目录启动 Electron 源码，不接触用户配置；
 * 验证：
 *   1. 切到 Google AI Studio 渠道自动启动内置 Clash 并设置 PAC；
 *   2. 设置页开关、状态与开关文案；
 *   3. 关闭开关/切到其他渠道自动停止由本程序启动的内核；
 *   4. 退出后内核被清理，重新启动时 Google 渠道自动开启；
 *
 * 运行前需关闭本机正在运行的 AIProxyLauncher 内核。
 * 用法：node scripts/test-google-clash-e2e.js
 * ============================================================ */
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');
const { spawn, spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const WebSocket = require(path.join(ROOT, 'node_modules', 'ws'));
const ELECTRON = require('electron');
const PACKAGED_EXE = String(process.env.AURORA_E2E_EXE || '').trim();
const LAUNCHER = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'AIProxyLauncher', 'AIProxyLauncher.exe');
const API_PORT = 19090;
const PROXY_PORT = 17890;

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function getJson(port, pathName, timeoutMs) {
    return new Promise((resolve) => {
        const req = http.request({ host: '127.0.0.1', port, path: pathName, timeout: timeoutMs || 1200 }, (res) => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', (c) => { body += c; });
            res.on('end', () => {
                try { resolve(JSON.parse(body)); } catch (ignore) { resolve(null); }
            });
        });
        req.on('timeout', () => { req.destroy(); resolve(null); });
        req.on('error', () => resolve(null));
        req.end();
    });
}

async function isCoreRunning() {
    const v = await getJson(API_PORT, '/version', 900);
    return !!(v && (v.version || v.meta));
}

async function isPortOpen(port) {
    return new Promise((resolve) => {
        const s = net.connect({ host: '127.0.0.1', port });
        s.setTimeout(800);
        s.once('connect', () => { s.destroy(); resolve(true); });
        s.once('timeout', () => { s.destroy(); resolve(false); });
        s.once('error', () => resolve(false));
    });
}

function getFreePort() {
    return new Promise((resolve, reject) => {
        const s = net.createServer();
        s.once('error', reject);
        s.listen(0, '127.0.0.1', () => {
            const port = s.address().port;
            s.close(() => resolve(port));
        });
    });
}

async function waitFor(fn, timeoutMs, label) {
    const deadline = Date.now() + timeoutMs;
    let last;
    while (Date.now() < deadline) {
        try {
            last = await fn();
            if (last) return last;
        } catch (ignore) {}
        await sleep(200);
    }
    throw new Error('等待超时：' + label);
}

async function getCdpTarget(port) {
    return new Promise((resolve) => {
        const req = http.get({ host: '127.0.0.1', port, path: '/json/list', timeout: 1000 }, (res) => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', (c) => { body += c; });
            res.on('end', () => {
                try { resolve(JSON.parse(body)); } catch (ignore) { resolve(null); }
            });
        });
        req.on('timeout', () => { req.destroy(); resolve(null); });
        req.on('error', () => resolve(null));
    });
}

class CdpSession {
    constructor(wsUrl) {
        this.ws = new WebSocket(wsUrl);
        this.nextId = 1;
        this.pending = new Map();
        this.ws.on('message', (raw) => {
            let msg;
            try { msg = JSON.parse(String(raw)); } catch (ignore) { return; }
            if (!msg.id || !this.pending.has(msg.id)) return;
            const entry = this.pending.get(msg.id);
            this.pending.delete(msg.id);
            if (msg.error) entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
            else entry.resolve(msg.result);
        });
    }

    open() {
        return new Promise((resolve, reject) => {
            this.ws.once('open', resolve);
            this.ws.once('error', reject);
        });
    }

    send(method, params) {
        const id = this.nextId++;
        return new Promise((resolve, reject) => {
            this.pending.set(id, { resolve, reject });
            this.ws.send(JSON.stringify({ id, method, params: params || {} }));
        });
    }

    async eval(expression) {
        const result = await this.send('Runtime.evaluate', {
            expression,
            awaitPromise: true,
            returnByValue: true
        });
        if (result.exceptionDetails) {
            const desc = result.exceptionDetails.exception && result.exceptionDetails.exception.description;
            throw new Error('页面脚本执行失败：' + (desc || result.exceptionDetails.text || 'unknown'));
        }
        return result.result ? result.result.value : undefined;
    }

    close() {
        try { this.ws.close(); } catch (ignore) {}
    }
}

function killTree(pid) {
    if (!pid) return;
    try {
        spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 15000 });
    } catch (ignore) {}
}

function waitForExit(child, timeoutMs) {
    if (!child || child.exitCode !== null) return Promise.resolve(true);
    return new Promise((resolve) => {
        let settled = false;
        const timer = setTimeout(() => { if (!settled) { settled = true; resolve(false); } }, timeoutMs);
        child.once('exit', () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(true);
        });
    });
}

async function launchApp(profileDir, logDir, tag) {
    const debugPort = await getFreePort();
    const outPath = path.join(logDir, tag + '-stdout.log');
    const errPath = path.join(logDir, tag + '-stderr.log');
    const outFd = fs.openSync(outPath, 'a');
    const errFd = fs.openSync(errPath, 'a');
    const env = Object.assign({}, process.env);
    delete env.ELECTRON_RUN_AS_NODE;
    // 把 Electron 的 appData/userData 隔离到临时目录，绝不触碰用户真实配置
    env.APPDATA = path.dirname(profileDir);
    const args = [
        '--remote-debugging-port=' + debugPort,
        '--user-data-dir=' + profileDir
    ];
    if (!PACKAGED_EXE) args.push(ROOT);
    const child = spawn(PACKAGED_EXE || ELECTRON, args, {
        env,
        windowsHide: true,
        stdio: ['ignore', outFd, errFd]
    });
    let exitInfo = null;
    child.once('exit', (code, signal) => { exitInfo = { code, signal }; });
    try {
        const target = await waitFor(async () => {
            if (exitInfo) throw new Error('Electron 提前退出：' + JSON.stringify(exitInfo));
            const list = await getCdpTarget(debugPort);
            if (!Array.isArray(list)) return null;
            return list.find((t) => t.type === 'page' && /renderer[\\/]index\.html/i.test(String(t.url || ''))) || null;
        }, 30000, 'CDP 页面目标');
        const cdp = new CdpSession(target.webSocketDebuggerUrl);
        await cdp.open();
        await waitFor(async () => {
            try {
                return await cdp.eval("!!(window.AuroraAppApi && window.ZhuangDesktop && window.ZhuangDesktop.syncGoogleClash && document.readyState === 'complete')");
            } catch (ignore) {
                return false;
            }
        }, 30000, 'Aurora Studio 渲染层初始化');
        return { child, cdp, debugPort, outPath, errPath, getExitInfo: () => exitInfo, closeFds: () => { try { fs.closeSync(outFd); } catch (ignore) {} try { fs.closeSync(errFd); } catch (ignore) {} } };
    } catch (err) {
        if (!exitInfo) killTree(child.pid);
        try { fs.closeSync(outFd); } catch (ignore) {}
        try { fs.closeSync(errFd); } catch (ignore) {}
        throw err;
    }
}

async function closeApp(session) {
    try { await session.cdp.eval("window.ZhuangDesktop.close(); 'closing'"); } catch (ignore) {}
    const exited = await waitForExit(session.child, 15000);
    session.cdp.close();
    session.closeFds();
    if (!exited) {
        killTree(session.child.pid);
        throw new Error('应用未在 15 秒内退出');
    }
    session.child = null;
}

async function getClashState(cdp) {
    return cdp.eval('window.ZhuangDesktop.getClashState()');
}

async function waitForClashState(cdp, predicate, timeoutMs, label) {
    return waitFor(async () => {
        const st = await getClashState(cdp);
        return st && predicate(st) ? st : null;
    }, timeoutMs, label);
}

async function waitForEval(cdp, expression, predicate, timeoutMs, label) {
    return waitFor(async () => {
        const value = await cdp.eval(expression);
        return predicate(value) ? value : null;
    }, timeoutMs, label);
}

async function main() {
    if (!fs.existsSync(LAUNCHER)) throw new Error('未找到 AIProxyLauncher：' + LAUNCHER);
    if (await isCoreRunning()) throw new Error('本机 AIProxyLauncher 代理内核正在运行，请先关闭后重试');

    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const logDir = path.join(os.tmpdir(), 'aurora-clash-e2e-' + stamp);
    const roamingRoot = path.join(logDir, 'roaming');
    const profileDir = path.join(roamingRoot, 'Aurora Studio');
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(path.join(profileDir, '.migrated-from-zhuang'), String(Date.now()), 'utf8');
    fs.mkdirSync(path.join(roamingRoot, 'aurora-studio-desktop'), { recursive: true });
    fs.writeFileSync(path.join(roamingRoot, 'aurora-studio-desktop', '.migrated-from-zhuang'), String(Date.now()), 'utf8');
    console.log('logs:', logDir);

    let session = null;
    let hadCoreBefore = false;
    try {
        session = await launchApp(profileDir, logDir, 'run1');

        await session.cdp.eval("window.AuroraAppApi.saveSettings({ activeChannel: 'google', imgModel: 'google/gemini-nano-banana-3', googleAutoClash: true }); 'saved'");
        let st = await waitForClashState(session.cdp, (s) => s.enabled && s.coreRunning && s.phase === 'ready', 45000, 'Google 渠道自动启动内置 Clash');
        assert.strictEqual(st.enabled, true);
        assert.strictEqual(st.coreRunning, true);
        assert.strictEqual(await isCoreRunning(), true);
        assert.strictEqual(await isPortOpen(PROXY_PORT), true);
        const version = await getJson(API_PORT, '/version', 1500);
        assert.ok(version && version.version, 'Mihomo API 应返回版本');
        console.log('switch to Google AI Studio auto-starts Clash: OK');

        await session.cdp.eval("window.AuroraAppApi.setPage('settings'); 'settings'");
        const ui = await waitForEval(session.cdp, `(function () {
            var sw = document.getElementById('swGoogleAutoClash');
            var status = document.getElementById('googleClashStatus');
            return {
                hasSwitch: !!sw,
                switchOn: !!(sw && sw.classList.contains('is-on')),
                hasRetry: !!document.getElementById('googleClashRetry'),
                statusText: status ? status.textContent : ''
            };
        })()`, (v) => v && v.hasSwitch && v.switchOn && v.statusText.includes('已自动开启'), 8000, '设置页 Google 自动 Clash 开关');
        assert.strictEqual(ui.switchOn, true);
        assert.ok(ui.statusText.includes('已自动开启') && ui.statusText.includes('17890'), '状态文案应显示已自动开启：' + ui.statusText);
        console.log('settings switch/status UI: OK');

        await session.cdp.eval("document.getElementById('swGoogleAutoClash').click(); 'clicked'");
        await waitForEval(session.cdp, `(function () {
            var c = JSON.parse(localStorage.getItem('huanmeng_config') || '{}').settings || {};
            return c.googleAutoClash === false ? 'off' : 'on';
        })()`, (v) => v === 'off', 5000, '关闭自动 Clash 开关');
        await waitForEval(session.cdp, `(function () {
            var sw = document.getElementById('swGoogleAutoClash');
            var status = document.getElementById('googleClashStatus');
            return {
                switchOn: !!(sw && sw.classList.contains('is-on')),
                statusText: status ? status.textContent : ''
            };
        })()`, (v) => v && !v.switchOn && v.statusText.includes('已关闭'), 5000, '关闭开关后的界面状态');
        st = await waitForClashState(session.cdp, (s) => !s.enabled && !s.coreRunning, 20000, '关闭开关后停止内核');
        assert.strictEqual(await isPortOpen(PROXY_PORT), false);
        console.log('disable switch stops auto-started core: OK');

        await session.cdp.eval("document.getElementById('swGoogleAutoClash').click(); 'clicked'");
        st = await waitForClashState(session.cdp, (s) => s.enabled && s.coreRunning && s.phase === 'ready', 45000, '重新开启内置 Clash');
        console.log('enable switch restarts core: OK');

        await session.cdp.eval("window.AuroraAppApi.saveSettings({ activeChannel: 'newapi', imgModel: 'newapi/gemini-nano-banana-3' }); 'saved'");
        st = await waitForClashState(session.cdp, (s) => s.channel === 'newapi' && !s.enabled && !s.coreRunning, 20000, '切换到 NewAPI 后停止内核');
        assert.strictEqual(await isCoreRunning(), false);
        console.log('switching to another channel stops core: OK');

        await session.cdp.eval("window.AuroraAppApi.saveSettings({ activeChannel: 'google', imgModel: 'google/gemini-nano-banana-3', googleAutoClash: true }); 'saved'");
        await waitForClashState(session.cdp, (s) => s.enabled && s.coreRunning && s.phase === 'ready', 45000, '切回 Google 渠道');
        await closeApp(session);
        session = null;
        const stopped = await waitFor(async () => !(await isCoreRunning()), 8000, '退出后清理内核');
        assert.strictEqual(stopped, true);
        console.log('quit cleanup: OK');

        session = await launchApp(profileDir, logDir, 'run2');
        await waitForClashState(session.cdp, (s) => s.enabled && s.coreRunning && s.phase === 'ready', 45000, '重启后 Google 渠道自动启动');
        const persisted = await session.cdp.eval(`(function () {
            var c = JSON.parse(localStorage.getItem('huanmeng_config') || '{}').settings || {};
            return { activeChannel: c.activeChannel, googleAutoClash: c.googleAutoClash };
        })()`);
        assert.strictEqual(persisted.activeChannel, 'google');
        assert.notStrictEqual(persisted.googleAutoClash, false);
        console.log('relaunch auto-start for persisted Google channel: OK');
        await closeApp(session);
        session = null;

        assert.strictEqual(await waitFor(async () => !(await isCoreRunning()), 8000, '再次退出后清理内核'), true);
        console.log('ALL E2E TESTS PASSED');
    } catch (err) {
        hadCoreBefore = false;
        console.error('E2E FAILED:', err && err.stack ? err.stack : err);
        if (session) {
            try { if (session.child && session.child.exitCode === null) killTree(session.child.pid); } catch (ignore) {}
            try { session.cdp.close(); } catch (ignore) {}
            try { session.closeFds(); } catch (ignore) {}
        }
        process.exitCode = 1;
    } finally {
        if (!hadCoreBefore && await isCoreRunning()) {
            console.log('cleanup: stopping E2E-started proxy core');
            spawnSync(LAUNCHER, ['--stop-proxy'], { windowsHide: true, timeout: 15000 });
        }
    }
}

main();
