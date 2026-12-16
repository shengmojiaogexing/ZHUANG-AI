'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

if (process.platform !== 'darwin') {
    process.exit(0);
}

const rootDir = path.resolve(__dirname, '..');
const srcPath = path.join(rootDir, 'ring', 'mac-cmd-right-hook.m');
const outDir = path.join(rootDir, 'build');
const outPath = path.join(outDir, 'mac-cmd-right-hook');

if (!fs.existsSync(srcPath)) {
    throw new Error('缺少源文件：' + srcPath);
}

fs.mkdirSync(outDir, { recursive: true });
const needBuild = !fs.existsSync(outPath) || fs.statSync(srcPath).mtimeMs > fs.statSync(outPath).mtimeMs;
if (needBuild) {
    console.log('[build-mac-hook] Compiling Universal macOS Cmd+RightClick hook (arm64 + x86_64)...');
    execFileSync('clang', [
        '-fobjc-arc',
        '-O2',
        '-mmacosx-version-min=11.0',
        '-arch', 'arm64',
        '-arch', 'x86_64',
        '-framework', 'Cocoa',
        '-framework', 'ApplicationServices',
        srcPath,
        '-o', outPath
    ], { stdio: 'inherit' });
    fs.chmodSync(outPath, 0o755);
}

// Verify self-test & universal slices
const out = execFileSync(outPath, ['--self-test'], { encoding: 'utf8' }).trim();
if (out !== 'SELFTEST_OK') {
    throw new Error('mac-cmd-right-hook self-test failed: ' + out);
}
console.log('[build-mac-hook] OK:', outPath);
