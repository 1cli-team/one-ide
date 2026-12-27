<div align="center">

<img src="apps/desktop/src/one.svg" alt="" width="80" height="80">

# One IDE

**在 Mac 上运行编程 Agent，随时用 iPhone 查看进展。**

[English](README.md) · **简体中文**

[![macOS 13+ · Apple Silicon](https://img.shields.io/badge/macOS_13%2B-Apple_Silicon-30363D?logo=apple)](https://github.com/1cli-team/one-ide/releases/tag/v0.6.0-preview.3)
[![iPhone · iOS 17+](https://img.shields.io/badge/iPhone-iOS_17%2B-2563EB)](apps/ios/README.md)
[![ACP agents](https://img.shields.io/badge/ACP-Codex_%C2%B7_Claude_%C2%B7_Antigravity-EA580C)](apps/desktop/README.md)
[![MemoryH](https://img.shields.io/badge/MemoryH-MCP-11786B)](https://github.com/dumboai-studio/MemoryH)

[下载](#下载) · [快速上手](#快速上手) · [配对 iPhone](#配对-iphone) · [从源码构建](#从源码构建) · [详细指南](docs/guide.zh-CN.md)

</div>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/zh-CN-dark.png">
  <img src="docs/images/zh-CN-light.png" width="100%" alt="One IDE 示例项目中，Codex 排查地图加载慢的原因，并在轮次评论中回答离线使用问题。">
</picture>

One IDE 把一个**目标**、对应的 Agent 会话和每轮决策放在一起。打开本地目录，把任务交给 Codex、Claude 或 Antigravity。你可以回到具体一轮，选中一条判断继续追问。Mac 负责执行并保存历史，配对的 iPhone 可以查看进展和处理授权请求。

## 下载

[**0.6.0 预览版 · 构建 19**](https://github.com/1cli-team/one-ide/releases/tag/v0.6.0-preview.3) · [SHA-256 校验值](https://github.com/1cli-team/one-ide/releases/download/v0.6.0-preview.3/SHA256SUMS) · [全部版本](https://github.com/1cli-team/one-ide/releases)

| 平台 | 下载 | 安装方式 |
| --- | --- | --- |
| Apple Silicon Mac · macOS 13 及以上 | [DMG](https://github.com/1cli-team/one-ide/releases/download/v0.6.0-preview.3/One-IDE-0.6.0-19-macOS-arm64.dmg) | 打开磁盘映像，将 One IDE 拖入「应用程序」。预览版仅有本地临时签名，未经 Apple 公证，macOS 可能阻止打开。 |
| iOS 模拟器 | [ZIP](https://github.com/1cli-team/one-ide/releases/download/v0.6.0-preview.3/One-IDE-0.6.0-19-iOS-simulator.zip) | 解压后将 `OneIDE.app` 拖入 Xcode 已启动的 iPhone 模拟器。 |
| iPhone · iOS 17 及以上 | [未签名 IPA](https://github.com/1cli-team/one-ide/releases/download/v0.6.0-preview.3/One-IDE-0.6.0-19-iOS-unsigned.ipa) | 需签名并配置描述文件后才能安装。个人真机推荐使用自己的开发团队[从源码构建](#从源码构建)。 |

下载后运行 `shasum -a 256 文件名`，与 `SHA256SUMS` 中对应文件的值比对。升级前请退出应用并备份 `~/.one-ide/`，当前版本不会自动迁移旧版数据库。

## 快速上手

1. 在 Mac 上打开一个可信的项目目录。进入「设置 → 本地 Agent」，安装一个 Agent 并登录厂商账号。
2. 点击「新建目标」，选择 Agent、工作目录和执行权限。如果只想执行一次，关闭「定时提醒」。默认每轮结束 30 分钟后再执行下一轮。
3. 在熟悉的项目里试试下面的提示词，点击「创建并执行」。

   > 从界面上的一次用户操作开始，一直追踪到数据写入。列出经过的文件、失败时在哪里显示错误，先不要改代码。

4. 点进这一轮，在「执行记录」查看关键判断，切到「执行过程」查看工具输入、输出和失败原因。选中一条判断，评论“如果只测一个环节的耗时，你会选哪里？”即可沿用原会话继续讨论。

输入 `@` 可引用工作区文件或附件。Agent 忙时，评论会排队等待。暂停会停止当前执行和提醒，归档会保留只读历史。并行目标可能修改同一批文件，涉及相同代码时建议使用独立的 Git 工作树。

## 配对 iPhone

将手机和 Mac 接入同一局域网或私有网络。在 Mac 的「设置 → iPhone 连接」中选择地址，点击「开启并配对」。在两分钟内用手机上的 One IDE 扫描一次性二维码。同一台 Mac 上的模拟器可选 `127.0.0.1`，再粘贴配对信息。

请保持 Mac 上的 One IDE 运行。已配对设备可以查看全部已打开的项目、执行目标和批准 Agent 请求。打开新目录和运行 One CLI 命令需要分别授权，默认都关闭。设备丢失时请在 Mac 上撤销访问。

## 数据与权限

| 组件 | 执行与存储 |
| --- | --- |
| 桌面和本地服务 | Tauri 和 React 显示工作区，Go 服务将项目、轮次和评论写入本机 SQLite。目录包含 `one.manifest.toml` 时可在侧栏运行 One CLI 任务。 |
| Agent | 每个目标绑定独立的 Agent Client Protocol（ACP）会话。厂商 CLI 可能将项目内容发给模型服务并产生费用。 |
| [MemoryH](https://github.com/dumboai-studio/MemoryH) | 可选的 MCP 共享记忆。基础模式使用本地关键词检索，完整模式可选本地模型或外部 API。所有项目共享同一份记忆库。 |
| iPhone | 通过 TLS 直连 Mac。手机离线后，Mac 上的任务仍会继续。 |

本地数据库未加密。请避免在提示词、评论和工具输出中暴露凭据。外部记忆 API 会收到所需文本。切换向量服务并重建索引时，历史记忆可能会发送给新服务。

## 从源码构建

在 Apple Silicon Mac 上安装 [One CLI](https://github.com/1cli-team/one-cli)、Rust stable、rustfmt、uv 和 Xcode 命令行工具。打包桌面版需要 Xcode 26 或更新版本。首次克隆后，先检查仓库根目录的 `mise.toml`，确认可信再运行以下命令。

```sh
one mise trust ./mise.toml
one run setup
one run dev
```

首次构建会编译 MemoryH 和 llama.cpp。开发版使用 `~/.one-ide-test/`。要在真机上运行，用 Xcode 打开 `apps/ios/OneIDE.xcodeproj`，选择你的开发团队，按需修改 Bundle Identifier，选择已连接的 iPhone 并运行 OneIDE 方案。

<details>
<summary>构建、检查与打包命令</summary>

| 命令 | 结果 |
| --- | --- |
| `one run check` | TypeScript、前端 lint、格式和 Go vet 检查 |
| `one run smoke` | 在临时目录使用可控的 ACP 对端运行 10 条关键冒烟 |
| `one run build` | 桌面静态资源和独立 Go 服务 |
| `one run ios-build` | iOS 模拟器调试版 |
| `one run release-preview` | 在 `dist/<版本>-<构建号>/preview/` 生成 DMG、未签名 IPA、模拟器 ZIP 和校验值 |
| `one run release` | 本地试用 DMG 和适用于已注册设备的开发签名 IPA，需要 Apple Development 身份 |

两个命令都只在本地打包。预览版 DMG 自带经过 SHA-256 校验的 [One CLI 0.1.28](https://github.com/1cli-team/one-cli/releases/tag/v0.1.28)。开发签名 IPA 内含设备描述文件，请私下保管。

</details>

[使用与开发指南](docs/guide.zh-CN.md) · [桌面端](apps/desktop/README.md) · [iPhone 客户端](apps/ios/README.md) · [本地服务](services/server/README.md)
