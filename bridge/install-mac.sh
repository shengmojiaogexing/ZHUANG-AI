#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"

if [ "${1:-}" != "" ]; then
  PS_APP="${1%/}"
else
  PS_APP="$(ls -d /Applications/Adobe\ Photoshop\ * 2>/dev/null \
    | awk '{ m=$0; gsub(/[^0-9]/, "", m); printf "%010d\t%s\n", (m==""?0:m+0), $0 }' \
    | sort -rn | cut -f2- | head -n 1 || true)"
fi

if [ -z "$PS_APP" ] || [ ! -d "$PS_APP" ]; then
  echo "未在 /Applications 下找到 Adobe Photoshop，可手动传入路径："
  echo "  $0 \"/Applications/Adobe Photoshop 2025\""
  exit 1
fi

TARGET="$PS_APP/Plug-ins/ZHUANG-AI-Bridge"
echo "即将安装 Aurora Studio 桥接端到: $TARGET"
sudo mkdir -p "$TARGET"
sudo rsync -a --delete --exclude 'win/' --exclude 'install-mac.sh' "$SCRIPT_DIR/" "$TARGET/"

# 若未放置 macOS 版 TartTone.uxpaddon，自动降级 manifest 为纯 JS v5 以确保 macOS 端稳定加载
if [ ! -d "$TARGET/mac" ]; then
  if command -v python3 >/dev/null 2>&1; then
    sudo python3 - "$TARGET/manifest.json" <<'PY'
import json, sys
p = sys.argv[1]
with open(p, 'r', encoding='utf-8') as f:
    m = json.load(f)
m['manifestVersion'] = 5
m.pop('addon', None)
if isinstance(m.get('requiredPermissions'), dict):
    m['requiredPermissions'].pop('enableAddon', None)
with open(p, 'w', encoding='utf-8') as f:
    json.dump(m, f, ensure_ascii=False, indent=4)
PY
  elif command -v node >/dev/null 2>&1; then
    sudo node -e "
const fs = require('fs');
const p = process.argv[1];
const m = JSON.parse(fs.readFileSync(p, 'utf8'));
m.manifestVersion = 5;
delete m.addon;
if (m.requiredPermissions && typeof m.requiredPermissions === 'object') {
  delete m.requiredPermissions.enableAddon;
}
fs.writeFileSync(p, JSON.stringify(m, null, 4) + '\n', 'utf8');
" "$TARGET/manifest.json"
  else
    echo "警告：未检测到 python3 或 node，未能自动调整 manifest.json，请手动移除 addon 与 enableAddon 字段。"
    exit 1
  fi
fi

echo "安装完成！请重启 Photoshop，在「增效工具 -> Aurora Studio 桥接端 -> Aurora 桥接」打开面板后即可与 macOS 桌面版 Aurora Studio 自动连接。"
