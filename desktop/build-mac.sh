#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"

if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1; then
  echo "错误：未检测到 Node.js / npm。"
  echo "请先前往 https://nodejs.org 下载安装 Node.js 20 或 22 LTS 版本后再运行。"
  exit 1
fi

echo "=== 当前环境 ==="
echo "Node: $(node -v) | npm: $(npm -v) | Arch: $(uname -m)"

# 国内网络加速 Electron 下载（如已自行配置环境变量则优先使用用户配置）
export ELECTRON_MIRROR="${ELECTRON_MIRROR:-https://npmmirror.com/mirrors/electron/}"
export ELECTRON_BUILDER_BINARIES_MIRROR="${ELECTRON_BUILDER_BINARIES_MIRROR:-https://npmmirror.com/mirrors/electron-builder-binaries/}"
# 无 Apple 开发者证书时自动采用本地 ad-hoc 签名，避免打包报错
export CSC_IDENTITY_AUTO_DISCOVERY="${CSC_IDENTITY_AUTO_DISCOVERY:-false}"

echo ""
echo "=== 1/4 安装依赖（如首次较慢请耐心等待） ==="
npm install --registry="${NPM_CONFIG_REGISTRY:-https://registry.npmmirror.com}"

echo ""
echo "=== 2/4 同步 Aurora Studio 前端界面与图标 ==="
npm run sync:ui

echo ""
echo "=== 3/4 编译 macOS 通用版 ⌘+鼠标右键 圆环钩子 (arm64 + x86_64) ==="
mkdir -p build
if command -v clang >/dev/null 2>&1 && [ -f ring/mac-cmd-right-hook.m ]; then
  clang -fobjc-arc -O2 -mmacosx-version-min=11.0 -arch arm64 -arch x86_64 \
    -framework Cocoa -framework ApplicationServices \
    ring/mac-cmd-right-hook.m -o build/mac-cmd-right-hook
  chmod +x build/mac-cmd-right-hook
  lipo -info build/mac-cmd-right-hook || true
elif [ ! -f build/mac-cmd-right-hook ]; then
  echo "错误：未检测到 clang（请先运行 xcode-select --install）且缺少 build/mac-cmd-right-hook。"
  exit 1
fi

TARGET_ARCH="${1:-all}"
echo ""
if [ "$TARGET_ARCH" = "arm64" ]; then
  echo "=== 4/4 开始打包 macOS Apple Silicon (M1/M2/M3/M4) .dmg + .zip ==="
  npx electron-builder --mac --arm64
elif [ "$TARGET_ARCH" = "x64" ]; then
  echo "=== 4/4 开始打包 macOS Intel (x64) .dmg + .zip ==="
  npx electron-builder --mac --x64
else
  echo "=== 4/4 开始打包 macOS 双架构 (Apple Silicon arm64 + Intel x64) .dmg + .zip ==="
  npm run build:mac
fi

echo ""
echo "=============================================="
echo "  打包完成！产物位于 dist/ 目录："
echo "=============================================="
ls -lh dist/*.dmg dist/*.zip 2>/dev/null || ls -lh dist/

if command -v open >/dev/null 2>&1; then
  open dist || true
fi
