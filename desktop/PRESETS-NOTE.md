# 预设明文未随源码上传

`renderer/lumina/presets.js`（预设引擎明文）与 `renderer/lumina/nb3-presets-data.js`（预设数据明文）
属于发布时加密保护的内容，未提交到公开仓库。本地完整构建时请自行放入这两个文件，
打包脚本 `scripts/pack-guard.js` 会把它们加密成 `presets.enc` / `nb3.enc`。
