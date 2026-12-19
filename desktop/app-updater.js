'use strict';

/**
 * app-updater.js — Aurora Studio 客户端公告拉取与自动更新
 *   · 公告与版本信息统一来自服务器：GET https://zero-ai.cloud/api/app/notice
 *   · 自动检查版本 → 下载安装包（带进度 + SHA256 校验）→ 静默安装并重启
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const https = require('https');
const http = require('http');
const { spawn } = require('child_process');

const DEFAULT_NOTICE_URL = 'https://zero-ai.cloud/api/app/notice';

function noticeUrl() {
    return String(process.env.AURORA_NOTICE_URL || DEFAULT_NOTICE_URL).trim();
}

function compareVersions(a, b) {
    const pa = String(a || '').replace(/^v/i, '').split(/[.\-+]/).map((n) => parseInt(n, 10) || 0);
    const pb = String(b || '').replace(/^v/i, '').split(/[.\-+]/).map((n) => parseInt(n, 10) || 0);
    const len = Math.max(pa.length, pb.length, 3);
    for (let i = 0; i < len; i++) {
        const x = pa[i] || 0;
        const y = pb[i] || 0;
        if (x > y) return 1;
        if (x < y) return -1;
    }
    return 0;
}

function evaluateRelease(currentVersion, release) {
    if (!release || !String(release.version || '').trim()) {
        return { available: false, currentVersion, latestVersion: '', forced: false, release: null };
    }
    const latest = String(release.version).trim();
    const cmp = compareVersions(latest, currentVersion);
    const minCmp = release.min_version ? compareVersions(release.min_version, currentVersion) : 0;
    const forced = !!release.force_update || minCmp > 0;
    return {
        available: cmp > 0 || minCmp > 0,
        currentVersion,
        latestVersion: latest,
        forced,
        release
    };
}

function requestBuffer(url, opts = {}) {
    return new Promise((resolve, reject) => {
        let redirects = 0;
        const timeout = Number(opts.timeout) || 15000;
        const go = (target) => {
            const lib = /^http:\/\//i.test(target) ? http : https;
            const req = lib.get(target, {
                timeout,
                headers: Object.assign({
                    'User-Agent': 'AuroraStudio-Updater/' + (opts.version || ''),
                    'Accept': 'application/json'
                }, opts.headers || {})
            }, (res) => {
                if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects < 5) {
                    redirects += 1;
                    res.resume();
                    try { go(new URL(res.headers.location, target).toString()); } catch (err) { reject(err); }
                    return;
                }
                const chunks = [];
                let size = 0;
                res.on('data', (c) => {
                    size += c.length;
                    if (size > (Number(opts.maxBytes) || 2 * 1024 * 1024)) {
                        req.destroy(new Error('响应数据过大'));
                        return;
                    }
                    chunks.push(c);
                });
                res.on('end', () => resolve({ statusCode: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
            });
            req.on('timeout', () => req.destroy(new Error('连接服务器超时')));
            req.on('error', reject);
        };
        go(url);
    });
}

async function fetchNoticePayload() {
    const url = noticeUrl();
    const res = await requestBuffer(url, { timeout: 12000, maxBytes: 1024 * 1024 });
    if (res.statusCode !== 200) throw new Error('公告服务返回 HTTP ' + res.statusCode);
    let data = null;
    try { data = JSON.parse(res.body.toString('utf8')); } catch (_) { throw new Error('公告数据解析失败'); }
    if (!data || typeof data !== 'object') throw new Error('公告数据格式错误');
    const announcements = Array.isArray(data.announcements)
        ? data.announcements
        : (data.announcement ? [data.announcement] : []);
    return {
        ok: true,
        server_time: String(data.server_time || ''),
        announcements,
        announcement: data.announcement || announcements[0] || null,
        release: data.release || null,
        fetched_at: Date.now()
    };
}

function sha256File(filePath) {
    return new Promise((resolve, reject) => {
        const h = crypto.createHash('sha256');
        const s = fs.createReadStream(filePath);
        s.on('data', (d) => h.update(d));
        s.on('end', () => resolve(h.digest('hex').toUpperCase()));
        s.on('error', reject);
    });
}

function downloadUpdateFile(url, destPath, opts = {}) {
    return new Promise((resolve, reject) => {
        let redirects = 0;
        let settled = false;
        let lastEmit = 0;
        let received = 0;
        const started = Date.now();
        const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : () => {};

        const fail = (err) => {
            if (settled) return;
            settled = true;
            reject(err);
        };

        const go = (target) => {
            const lib = /^http:\/\//i.test(target) ? http : https;
            const req = lib.get(target, { headers: { 'User-Agent': 'AuroraStudio-Updater' } }, (res) => {
                if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects < 6) {
                    redirects += 1;
                    res.resume();
                    try { go(new URL(res.headers.location, target).toString()); } catch (err) { fail(err); }
                    return;
                }
                if (res.statusCode !== 200) {
                    res.resume();
                    return fail(new Error('安装包下载失败：HTTP ' + res.statusCode));
                }
                const total = Number(res.headers['content-length']) || Number(opts.expectedSize) || 0;
                const hash = crypto.createHash('sha256');
                const tmpPath = destPath + '.part';
                try {
                    fs.mkdirSync(path.dirname(destPath), { recursive: true });
                } catch (err) {
                    res.resume();
                    return fail(err);
                }
                const out = fs.createWriteStream(tmpPath);
                const cleanupTmp = () => { try { fs.unlinkSync(tmpPath); } catch (_) {} };

                res.on('data', (chunk) => {
                    received += chunk.length;
                    hash.update(chunk);
                    const now = Date.now();
                    if (now - lastEmit > 200 || (total && received >= total)) {
                        lastEmit = now;
                        const secs = Math.max(0.1, (now - started) / 1000);
                        try {
                            onProgress({
                                loaded: received,
                                total,
                                percent: total ? Math.min(100, (received / total) * 100) : 0,
                                bytesPerSec: received / secs
                            });
                        } catch (_) {}
                    }
                });
                res.on('error', (err) => { try { out.destroy(); } catch (_) {} cleanupTmp(); fail(err); });
                out.on('error', (err) => { try { res.destroy(); } catch (_) {} cleanupTmp(); fail(err); });
                res.pipe(out);
                out.on('finish', async () => {
                    if (settled) return;
                    try {
                        const sha = hash.digest('hex').toUpperCase();
                        const want = String(opts.sha256 || '').trim().toUpperCase();
                        if (want && sha !== want) {
                            cleanupTmp();
                            return fail(new Error('安装包 SHA256 校验失败，已中止更新'));
                        }
                        try { fs.rmSync(destPath, { force: true }); } catch (_) {}
                        fs.renameSync(tmpPath, destPath);
                        settled = true;
                        const secs = Math.max(0.1, (Date.now() - started) / 1000);
                        try { onProgress({ loaded: received, total: total || received, percent: 100, bytesPerSec: received / secs, done: true }); } catch (_) {}
                        resolve({ ok: true, filePath: destPath, size: received, sha256: sha });
                    } catch (err) {
                        cleanupTmp();
                        fail(err);
                    }
                });
            });
            req.on('error', (err) => fail(err));
            req.setTimeout(60000, () => { try { req.destroy(new Error('下载连接超时')); } catch (_) {} });
        };
        go(url);
    });
}

function resolveInstallPlan(execPath, portable) {
    if (portable) {
        const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
        return {
            mode: 'currentuser',
            elevate: false,
            launchExe: path.join(local, 'Programs', 'Aurora Studio', 'Aurora Studio.exe')
        };
    }
    const exeDir = path.dirname(String(execPath || ''));
    const norm = exeDir.replace(/\//g, '\\').toLowerCase();
    const pf = String(process.env.ProgramFiles || 'C:\\Program Files').toLowerCase();
    const pf86 = String(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)').toLowerCase();
    if (norm.startsWith(pf) || norm.startsWith(pf86)) {
        return { mode: 'allusers', elevate: true, launchExe: path.join(exeDir, 'Aurora Studio.exe') };
    }
    if (/\\appdata\\local\\programs\\/i.test(norm)) {
        return { mode: 'currentuser', elevate: false, launchExe: path.join(exeDir, 'Aurora Studio.exe') };
    }
    return { mode: 'currentuser', elevate: false, launchExe: path.join(exeDir, 'Aurora Studio.exe') };
}

function spawnInstaller(installerPath, opts = {}) {
    try {
        if (!installerPath || !fs.existsSync(installerPath)) return { ok: false, error: '找不到已下载的安装包' };
        if (process.platform !== 'win32') {
            return { ok: false, error: '当前系统仅支持打开安装包，请手动安装' };
        }
        const plan = resolveInstallPlan(opts.execPath, !!opts.portable);
        const dir = path.join(os.tmpdir(), 'aurora-update');
        fs.mkdirSync(dir, { recursive: true });
        const scriptPath = path.join(dir, 'install-update.ps1');
        const ps = [
            'param([int]$WaitPid, [string]$Installer, [string]$Mode, [string]$LaunchExe)',
            "$ErrorActionPreference = 'SilentlyContinue'",
            'try { Wait-Process -Id $WaitPid -Timeout 45 -ErrorAction SilentlyContinue } catch {}',
            'Start-Sleep -Milliseconds 800',
            "$argList = @('/S')",
            "if ($Mode -eq 'allusers') { $argList += '/allusers' } elseif ($Mode -eq 'currentuser') { $argList += '/currentuser' }",
            'try {',
            "  if ($Mode -eq 'allusers') {",
            '    Start-Process -FilePath $Installer -ArgumentList $argList -Verb RunAs -Wait',
            '  } else {',
            '    $p = Start-Process -FilePath $Installer -ArgumentList $argList -PassThru -Wait',
            '    if ($p -and $p.ExitCode -ne 0) { Start-Process -FilePath $Installer -ArgumentList $argList -Verb RunAs -Wait }',
            '  }',
            '} catch {',
            '  try { Start-Process -FilePath $Installer -ArgumentList $argList -Verb RunAs -Wait } catch {}',
            '}',
            'Start-Sleep -Milliseconds 1500',
            "$cands = @($LaunchExe, (Join-Path $env:LOCALAPPDATA 'Programs\\Aurora Studio\\Aurora Studio.exe'), (Join-Path $env:LOCALAPPDATA 'Programs\\aurora-studio-desktop\\Aurora Studio.exe'), (Join-Path $env:ProgramFiles 'Aurora Studio\\Aurora Studio.exe'))",
            'foreach ($c in $cands) { if ($c -and (Test-Path -LiteralPath $c)) { Start-Process -FilePath $c; break } }'
        ].join('\r\n');
        fs.writeFileSync(scriptPath, '\uFEFF' + ps, 'utf8');
        const args = [
            '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath,
            '-WaitPid', String(Number(opts.pid) || process.pid),
            '-Installer', installerPath,
            '-Mode', plan.mode,
            '-LaunchExe', plan.launchExe || ''
        ];
        const child = spawn('powershell.exe', args, {
            detached: true,
            windowsHide: true,
            stdio: 'ignore'
        });
        child.unref();
        return { ok: true, mode: plan.mode, launchExe: plan.launchExe, scriptPath };
    } catch (err) {
        return { ok: false, error: err && err.message ? err.message : String(err) };
    }
}

module.exports = {
    DEFAULT_NOTICE_URL,
    noticeUrl,
    compareVersions,
    evaluateRelease,
    fetchNoticePayload,
    sha256File,
    downloadUpdateFile,
    resolveInstallPlan,
    spawnInstaller
};
