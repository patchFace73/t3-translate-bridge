# T3 Translate Bridge (Native Official T3 Code Integration)

[![License: MITNC-1.1](https://img.shields.io/badge/License-MITNC--1.1-red.svg)](LICENSE)

双向中文 ⇄ 英文翻译集成，直接内置于官方原版 **T3 Code (Beta)** 中运行：

- **零第三方扩展平台**：彻底抛弃 `t3code-extensions`，继续日常使用官方 `T3 Code (Beta)`；
- **零外部守护进程**：翻译引擎直接运行在 T3 Code 的 Electron 主进程（`ipcMain`），随应用启停，无端口冲突、无跨域问题；
- **独立供应商与模型管理（不绑定 OMP）**：插件自持 `<userData>/t3-translate-bridge/providers.json`（权限 `0600`，API Key 严格停留在主进程），可在设置弹窗自由新增/编辑/删除 DeepSeek、OpenAI、Anthropic、Ollama 或任意自定义兼容接口与模型；同时提供**一次性「从 OMP 导入」**（首次空库自动导入一次，后续完全独立运行）；
- **双向无损翻译**：
  - **发消息（中 → 英）**：拦截 Claude 会话输入框发送，完整保留 `@file` / `$skill` 内联原子 Chip、行内代码反引号、代码块、快捷键（`enter` / `mod-enter-multiline` / `mod-enter`）及附件；
  - **收回复（英 → 中）**：直接读取时间线消息原始 Markdown，仅翻译视口可见的已完结回复，代码块原样保留，支持「双语对照 / 仅译文 / 关闭」及「原文在上 / 译文在上」；
- **原生设置界面**：点击输入框快捷栏模型标签、译文卡片「设置」按钮，或进入 **设置 → 通用 → 双向翻译桥接** 打开配置弹窗；
- **无损共存与高可迁移性**：仅在 `app.asar` 的 `boot.cjs` 与 `preload.cjs` 添加标记 Hook，**不触碰 `main.cjs`（保留已有补丁如托盘后台补丁）**，不触碰 `server.asar`；官方更新后重跑一次 `install.cmd` 或 `npm run patch:install` 即可恢复。

## 快速安装 / 更新 / 卸载

### Windows 一键安装（便携补丁包）

将打包好的 `dist/t3-translate-bridge-native`（或 `D:\Workspace\plugins\t3-translate-bridge`）复制到任意位置：

- **安装 / 升级后重打补丁**：双击 `install.cmd`（自动关闭 T3 Code、写入补丁并重新启动）
- **卸载恢复**：双击 `uninstall.cmd`（仅移除本补丁标记与文件，保留原有补丁）

### 命令行（Windows / WSL / macOS / Linux）

```bash
npm run build           # 构建 dist/native/{server.cjs,main-hook.cjs,renderer-bundle.js}
npm run verify          # 校验源码-产物零漂移与零 host.* 依赖
npm test                # 运行全部自动化测试（含真实 app.asar 往返校验）
npm run pack            # 生成便携补丁包 dist/t3-translate-bridge-native
npm run patch:install   # 直接为官方 T3 Code 安装补丁
npm run patch:status    # 查看补丁状态
npm run patch:uninstall # 干净卸载补丁
```
