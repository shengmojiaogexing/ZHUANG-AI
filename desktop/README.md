# Aurora Studio v5.9.5 跨平台桌面工作台（Windows / macOS）

集 **Aurora Studio 并发修图与生图面板**、**内置 Flow 可侧展工作区**、**内置快捷圆环**、**一键中性灰（Windows x64）** 与 **Photoshop 本地桥接服务端** 于一体，支持五大 AI 渠道（Google Flow / Google AI Studio / Vertex AI / GRS 36 模型 / New API）。

## 核心特性
1. **可侧向弹出 Flow 工作区**：
   - 内置 Aurora Flow 协作服务（`127.0.0.1:18765`）与持久化 Google 登录态。
   - 点击顶部「展开 Flow」或左侧栏「Flow」按钮（或在 Flow 模式下发送任务），Flow 面板会**智能判断屏幕余量**（主窗靠右时向左弹出、靠左时向右弹出），贴边磁性跟随主窗移动，用完一键「收起」不占画布空间。
2. **原生快捷圆环（不冲突 PS 笔刷缩放）**：
   - 全局快捷键 `Ctrl+Alt+R`（macOS 为 `Cmd+Alt+R`）、系统托盘菜单或 Windows 原生 `Alt + 鼠标右键轻点`（移动 ≤ 6px 且按住 ≤ 350ms，按住拖动仍原样透传给 Photoshop 调整笔刷大小/硬度）均可直接在鼠标位置弹出径向预设圆环。
   - 与 Aurora Studio 预设库实时同步（增删自定义预设秒同步），点选即复制并自动填入提示词输入框。
3. **锁定 448px 窄栏悬浮 + 多主题**：
   - 窗口锁定 448px 黄金修图宽度并默认始终置顶于 Photoshop 及所有应用上方（标题栏一键切换「已置顶 / 置顶」）。
   - 支持「纯灰 / 纯白 / 暗黑」三套主题一键切换，以及「小 / 标准 / 大」三档字号缩放。
4. **多选区并发生成 + 融合校色 + 一键撤销**：
   - 采集完选区立即解锁输入框，可在 Photoshop 连续框选多处并发生成，每张图独立跳秒计时、独立停止、各自精确回贴到原选区并带独立蒙版、自动融合校色且合并为单条历史记录。
5. **Google AI Studio / Flow 渠道自动内置 Clash（Windows）**：
   - 选中 Google AI Studio 或 Flow 渠道时，自动启动随包/本机已安装的 Aurora AI 代理启动器（内置 Mihomo / Clash 内核，`127.0.0.1:17890`），并在设置页「AI Studio」或「Flow」中可以自选要走的节点；读取节点时会测试当前节点到 Google 的连通性，失败时会在节点下拉和提示中标出并建议更换。
   - Google AI Studio 仅把该渠道的 Google 域名指向内置代理；Flow 会自动改走内置代理（Flow 自身保存的代理模式在自动内置 Clash 开启期间暂不生效，Flow 代理选项也会暂时锁定）；关闭自动开关后恢复使用 Flow 自己的代理设置。
   - 切换到其他渠道或关闭设置中的「AI Studio / Flow 自动开启内置 Clash」开关时，不自动启动，并自动关闭由本程序启动的内核；不修改 Windows 系统代理。
6. **快速页导入预设（JSON）**：
   - 快速页面「存为预设」旁新增「导入预设」，支持选择 JSON 文件或直接粘贴，兼容 Lumina 预设包与 Aurora 预设 JSON，导入后自动切换到「自定义」分类。

## Windows 快速使用
1. 双击运行上级目录 `deploy-bridge-to-ps.bat`（自动扫描本机已安装的 Adobe Photoshop 目录并请求管理员权限），安装极简桥接插件 `ZHUANG-AI-Bridge`。
2. 打开 Photoshop → 菜单「增效工具 → Aurora Studio 桥接端 → Aurora 桥接」停靠小面板。
3. 双击 `dist/win-unpacked/Aurora Studio.exe` 或单文件便携版 `dist/Aurora-Studio-5.9.5-Windows-Portable.exe` 即可使用（注意：`win-unpacked` 内的 `Aurora Studio.exe` 请勿单独拷出，需随整目录运行或直接复制单文件便携版）。

## macOS 打包与使用
1. 在 Mac 上安装桥接插件：`chmod +x ../ZHUANG-AI-Bridge/install-mac.sh && ../ZHUANG-AI-Bridge/install-mac.sh`
2. 在 Mac 上一键构建 `.dmg` / `.zip`：`chmod +x build-mac.sh && ./build-mac.sh`
3. 或推送至 GitHub 使用 `.github/workflows/build-desktop.yml` 自动同时构建 Windows + macOS 安装包。
