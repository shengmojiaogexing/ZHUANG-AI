'use strict';

const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

exports.default = async function afterPack(context) {
    if (!context || context.electronPlatformName !== 'darwin') return;
    if (process.platform !== 'darwin') return;
    const appName = context.packager.appInfo.productFilename + '.app';
    const appPath = path.join(context.appOutDir, appName);

    // Ensure bundled macOS bridge installer script is executable inside .app
    const bridgeScript = path.join(appPath, 'Contents', 'Resources', 'ps-bridge', 'install-mac.sh');
    if (fs.existsSync(bridgeScript)) {
        fs.chmodSync(bridgeScript, 0o755);
    }

    // Ensure bundled macOS Cmd+RightClick ring helper is executable and signed
    const macHookBin = path.join(appPath, 'Contents', 'Resources', 'mac-cmd-right-hook');
    if (fs.existsSync(macHookBin)) {
        fs.chmodSync(macHookBin, 0o755);
    }

    // Strip any stray extended attributes / detritus before ad-hoc signing
    try {
        execFileSync('xattr', ['-cr', appPath], { stdio: 'inherit' });
    } catch (_) {}

    if (fs.existsSync(macHookBin)) {
        console.log('[mac-adhoc-sign] Signing bundled mac-cmd-right-hook:', macHookBin);
        execFileSync('codesign', ['--force', '--sign', '-', macHookBin], { stdio: 'inherit' });
    }

    console.log('[mac-adhoc-sign] Running ad-hoc codesign on:', appPath);
    execFileSync('codesign', ['--force', '--deep', '--sign', '-', appPath], { stdio: 'inherit' });

    console.log('[mac-adhoc-sign] Verifying signature on:', appPath);
    execFileSync('codesign', ['--verify', '--deep', '--strict', '--verbose=2', appPath], { stdio: 'inherit' });
};
