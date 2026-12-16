/* ============================================================
 * scripts/test-google-clash.js — 内置 Clash 自动代理的本地验证脚本
 *
 * 运行前请确认没有正在使用 Aurora Studio；脚本会真实启动/关闭
 * 本机已安装的 AIProxyLauncher 代理内核（127.0.0.1:17890），
 * 并在结束或异常时恢复测试前状态。
 *
 * 用法：node scripts/test-google-clash.js
 * ============================================================ */
'use strict';

const assert = require('assert');
const http = require('http');
const net = require('net');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const { GoogleClashProxy, buildPacScript, normalizeHost } = require(path.join(ROOT, 'clash-proxy.js'));

const LOCALAPPDATA = process.env.LOCALAPPDATA || path.join(process.env.USERPROFILE || '', 'AppData', 'Local');
const LAUNCHER = path.join(LOCALAPPDATA, 'AIProxyLauncher', 'AIProxyLauncher.exe');
const API_PORT = 19090;
const PROXY_PORT = 17890;

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function getJson(port, pathName) {
    return new Promise((resolve) => {
        const req = http.request({ host: '127.0.0.1', port, path: pathName, timeout: 1200 }, (res) => {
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
    const v = await getJson(API_PORT, '/version');
    return !!(v && (v.version || v.meta));
}

function isPortOpen(port) {
    return new Promise((resolve) => {
        const s = net.connect({ host: '127.0.0.1', port });
        s.setTimeout(800);
        s.once('connect', () => { s.destroy(); resolve(true); });
        s.once('timeout', () => { s.destroy(); resolve(false); });
        s.once('error', () => resolve(false));
    });
}

function runLauncher(args) {
    return spawnSync(LAUNCHER, args, { windowsHide: true, timeout: 40000 });
}

async function waitFor(cond, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (await cond()) return true;
        await sleep(200);
    }
    return false;
}

async function main() {
    assert.strictEqual(normalizeHost('generativelanguage.googleapis.com'), 'generativelanguage.googleapis.com');
    assert.strictEqual(normalizeHost('https://x'), '');
    assert.strictEqual(normalizeHost('127.0.0.1'), '');
    assert.ok(buildPacScript(PROXY_PORT, 'custom.example.com').includes('PROXY 127.0.0.1:17890'));
    assert.ok(buildPacScript(PROXY_PORT, 'custom.example.com').includes("host === 'custom.example.com'"));

    const hadCoreBefore = await isCoreRunning();
    let startedByTest = false;
    console.log('proxy core running before test:', hadCoreBefore);

    const sessionCalls = [];
    const fakeSession = {
        setProxy: async (cfg) => { sessionCalls.push(cfg); }
    };
    const states = [];
    const logs = [];
    const proxy = new GoogleClashProxy({
        session: fakeSession,
        appRoot: ROOT,
        onState: (st) => states.push(st),
        onLog: (entry) => logs.push(entry)
    });

    try {
        await proxy.refreshCoreStatus();
        let st = proxy.getState();
        assert.strictEqual(st.supported, true, '本机应为 Windows 才能运行此测试');
        assert.strictEqual(st.available, true, '未找到 AIProxyLauncher：' + LAUNCHER);

        st = await proxy.setChannel({ channel: 'newapi', autoEnabled: true, apiHost: 'generativelanguage.googleapis.com' });
        assert.strictEqual(st.enabled, false);
        assert.strictEqual(st.autoStarted, false);
        if (!hadCoreBefore) assert.strictEqual(await isCoreRunning(), false);
        console.log('non-Google channel does not start core: OK');

        st = await proxy.setChannel({ channel: 'google', autoEnabled: true, apiHost: 'generativelanguage.googleapis.com' });
        startedByTest = !hadCoreBefore;
        assert.strictEqual(st.enabled, true);
        assert.strictEqual(st.coreRunning, true);
        assert.strictEqual(st.phase, 'ready');
        assert.strictEqual(await isCoreRunning(), true);
        assert.strictEqual(await isPortOpen(PROXY_PORT), true);
        const pacCall = sessionCalls[sessionCalls.length - 1];
        assert.strictEqual(pacCall.mode, 'pac_script');
        const pac = Buffer.from(String(pacCall.pacScript).split(',')[1], 'base64').toString('utf8');
        assert.ok(pac.includes('PROXY 127.0.0.1:17890'));
        assert.ok(pac.includes("host === 'generativelanguage.googleapis.com'"));
        console.log('Google AI Studio channel starts core + PAC: OK');

        st = await proxy.setChannel({ channel: 'vertex-ai', autoEnabled: true });
        assert.strictEqual(st.enabled, false);
        assert.strictEqual(sessionCalls[sessionCalls.length - 1].mode, 'system');
        assert.strictEqual(await waitFor(async () => !(await isCoreRunning()), 5000), true);
        assert.strictEqual(st.autoStarted, false, '切到其他渠道后应只关闭由本程序启动的内核');
        console.log('switching away restores system proxy + stops auto-started core: OK');

        st = await proxy.setChannel({ channel: 'google', autoEnabled: false });
        assert.strictEqual(st.enabled, false);
        assert.strictEqual(await isCoreRunning(), false);
        console.log('auto-disabled Google channel leaves core stopped: OK');

        st = await proxy.ensureForGoogleRequest({ apiHost: 'generativelanguage.googleapis.com' });
        assert.strictEqual(st.enabled, true);
        assert.strictEqual(st.coreRunning, true);
        console.log('request-time ensure starts core: OK');

        await proxy.shutdown();
        assert.strictEqual(proxy.getState().enabled, false);
        if (!hadCoreBefore) assert.strictEqual(await isCoreRunning(), false);
        console.log('shutdown stops auto-started core: OK');

        if (!hadCoreBefore) {
            const started = runLauncher(['--ensure-proxy']);
            assert.strictEqual(started.status, 0);
            assert.strictEqual(await isCoreRunning(), true);
            const userCore = new GoogleClashProxy({ session: fakeSession, appRoot: ROOT });
            await userCore.refreshCoreStatus();
            st = await userCore.setChannel({ channel: 'google', autoEnabled: true, apiHost: 'generativelanguage.googleapis.com' });
            assert.strictEqual(st.autoStarted, false, '测试前已运行的代理不应被标记为本程序启动');
            st = await userCore.setChannel({ channel: 'newapi', autoEnabled: true });
            assert.strictEqual(await isCoreRunning(), true, '外部已启动的内核不应被自动关闭');
            console.log('user-started core is preserved: OK');
            await userCore.shutdown();
            runLauncher(['--stop-proxy']);
            await waitFor(async () => !(await isCoreRunning()), 5000);
        }

        console.log('ALL TESTS PASSED');
    } catch (err) {
        console.error('TEST FAILED:', err && err.stack ? err.stack : err);
        try { await proxy.shutdown(); } catch (ignore) {}
        if (startedByTest) runLauncher(['--stop-proxy']);
        process.exitCode = 1;
    } finally {
        if (!hadCoreBefore && await isCoreRunning()) {
            // 只清理本测试启动的、AIProxyLauncher 自带的内核
            console.log('cleanup: stopping test-started proxy core');
            runLauncher(['--stop-proxy']);
        }
    }
}

main();
