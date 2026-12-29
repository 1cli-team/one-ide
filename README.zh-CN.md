<div align="center">

<img src="apps/desktop/src/one.svg" alt="" width="80" height="80">

# One IDE

**用长期目标驱动项目持续改进，把注意力留给关键决策。**

[English](README.md) · **简体中文**

[![macOS 13+ · Apple Silicon](https://img.shields.io/badge/macOS_13%2B-Apple_Silicon-30363D?logo=apple)](https://github.com/1cli-team/one-ide/releases/tag/v0.6.0-preview.4)
[![iPhone · iOS 17+](https://img.shields.io/badge/iPhone-iOS_17%2B-2563EB)](apps/ios/README.md)
[![ACP agents](https://img.shields.io/badge/ACP-Codex_%C2%B7_Claude_%C2%B7_Antigravity-EA580C)](apps/desktop/README.md)
[![MemoryH](https://img.shields.io/badge/MemoryH-MCP-11786B)](https://github.com/dumboai-studio/MemoryH)

[一个目标如何持续推进](#一个目标如何持续推进) · [下载](#下载) · [快速上手](#快速上手) · [配对手机](#配对手机) · [从源码构建](#从源码构建)

</div>

One IDE 用 **项目 → 目标 → 轮次** 组织跨越数天甚至数周的开发工作（**Long Horizon**）。你决定项目的哪些地方值得改进、怎样才算达标。每个目标有独立的 Agent 会话，开启定时提醒后，Agent 会带着原目标继续下一轮，你不必每次都写一条新指令。

**你可以按自己的节奏回到项目。** 哪怕隔了几天，打开一个目标，先看每轮做了什么、依据是什么、还有什么需要你决定。需要调整方向时，直接在相关记录旁评论，省去翻找对话、重述背景的时间。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/zh-CN-dark.png">
  <img src="docs/images/zh-CN-light.png" width="100%" alt="示例项目 atlas 的「加快地图加载」目标。第一轮发现首屏请求了 48 条路线，只有 6 条可见。右侧评论讨论如何保留离线地图。">
</picture>

## 一个目标如何持续推进

在上图的示例项目 `atlas` 里，「加快地图加载」和「检查离线同步」是两个目标。今天你只想关注前者，看看用户能否更快看到地图，同时保留完整的离线体验。

1. **找出瓶颈。** 第一轮，Codex 发现首屏请求了 48 条路线，实际只能看到 6 条。其余 42 条可以推迟下载。此时还没改代码，能快多少仍需实测。
2. **明确取舍。** 你在这条建议旁追问「如果用户处于离线状态呢？」讨论后，决定只改联网时的首屏请求，保留完整的离线下载流程。
3. **验证结果。** 下一轮可以让 Agent 实施改动，在相同网络条件下对比改动前后首次显示路线的耗时，再断网打开已下载的地图。你根据结果决定继续优化、暂停还是归档。

**在 `main` 分支上**，打开目标就能看到当前进展、已确认的取舍和下一步。把「离线可用路线达到 48 条」设为关键结果，有风险的结果会排在前面。你可以直接对数字发表评论，要求再测一次。即使 Agent 后来更新了数字，讨论里也保留着你当时看到的值。

「执行记录」保留每轮的关键判断和总结。需要核对某个数字时，再打开「执行过程」查看具体命令和输出。电脑负责运行 Agent，配对的安卓手机或 iPhone 也能查看进展、评论和处理授权。

## 下载

[Windows x64 和 Android 10 及以上](apps/desktop/README.md#windows-x64) 可在 Windows 上运行 `one run windows-preview` 生成同版本的安装程序和 APK。维护者也可以[手动运行工作流](https://github.com/1cli-team/one-ide/actions/workflows/windows.yml)，勾选保留试用包和校验值，供下载七天。电脑和手机上请分别打开 **One IDE Preview** 并单独配对。Windows 试用版使用独立数据库，安卓试用版使用构建机的开发签名。

下方 Mac 预览版已包含安卓配对修复。如果「设置 → 手机连接」提示旧证书，更新前请先查看[配对说明](apps/android/README.md#连接和授权)。

[**0.6.0 预览版 4 · 构建 20**](https://github.com/1cli-team/one-ide/releases/tag/v0.6.0-preview.4) · [SHA-256 校验值](https://github.com/1cli-team/one-ide/releases/download/v0.6.0-preview.4/SHA256SUMS) · [全部版本](https://github.com/1cli-team/one-ide/releases)

| 平台 | 下载 | 安装方式 |
| --- | --- | --- |
| Apple Silicon Mac · macOS 13 及以上 | [DMG](https://github.com/1cli-team/one-ide/releases/download/v0.6.0-preview.4/One-IDE-0.6.0-20-macOS-arm64.dmg) | 打开磁盘映像，将 One IDE 拖入「应用程序」。预览版仅有本地临时签名，未经 Apple 公证，macOS 可能阻止打开。 |
| iOS 模拟器 | [ZIP](https://github.com/1cli-team/one-ide/releases/download/v0.6.0-preview.4/One-IDE-0.6.0-20-iOS-simulator.zip) | 解压后将 `OneIDE.app` 拖入 Xcode 已启动的 iPhone 模拟器。 |
| iPhone · iOS 17 及以上 | [未签名 IPA](https://github.com/1cli-team/one-ide/releases/download/v0.6.0-preview.4/One-IDE-0.6.0-20-iOS-unsigned.ipa) | 需签名并配置描述文件后才能安装。个人真机推荐使用自己的开发团队[从源码构建](#从源码构建)。 |

下载后运行 `shasum -a 256 文件名`，与 `SHA256SUMS` 中对应文件的值比对。

**在预览版 4 和 `main` 之间切换前**，请退出应用并备份整个数据目录。正式版使用 `~/.one-ide/`，开发版使用 `~/.one-ide-test/`。预览版 4 使用版本 10 的数据库。从 `main` 构建的桌面端会先生成 `one-ide-v10-*.db` 备份，再将版本 10 升级到 11。预览版 4 无法打开版本 11，请保留升级前的完整目录备份，以便回退。

## 快速上手

1. 在电脑上打开一个可信的项目目录。进入「设置 → 本地 Agent」，安装 Codex、Claude 或 Antigravity 并登录。
2. 点击「新建目标」，选择 Agent、工作目录和执行权限。用期望的结果给目标命名，例如「加快地图加载」。写提示词时，说明要改善什么、要保留什么、如何验证。

   > 让手机用户更快看到第一条路线，同时保留完整的离线地图。先测量当前耗时，找出最值得改进的一处，等我确认再改代码。每次改动后用相同条件复测，记录前后差异和仍未验证的部分。

3. 设置好「定时提醒」再点击「创建并执行」。默认在每轮结束 30 分钟后启动下一轮。你可以把「提醒提示词」写成「回顾上轮的测量结果，完成下一项已获批准的改动，并记录复测结果」。想手动发起每一轮时，关闭提醒即可。
4. 回到目标，在「执行记录」选中一条建议，评论「同意，只调整联网时的首屏请求，保留完整的离线下载」。评论会沿用该目标的会话，当前轮次还在执行时会排队。

用 `@` 引用文件或附件。暂停会停止执行和提醒，归档会保留只读历史。多个目标可以并行执行，涉及相同代码时建议使用独立的 Git 工作树。

## 配对手机

将手机和电脑接入同一局域网或私有网络。在电脑的「设置 → 手机连接」（旧版为「iPhone 连接」）中选择地址，点击「开启并配对」。在两分钟内用手机上的 One IDE 扫描一次性二维码。同一台 Mac 上的 iOS 模拟器可选 `127.0.0.1`，再粘贴配对信息。

请保持电脑上的 One IDE 运行。已配对设备可以查看全部已打开的项目、执行目标和批准 Agent 请求。打开新目录和运行 One CLI 命令需要分别授权，默认都关闭。设备丢失时请在电脑上撤销访问。

## 数据与权限

| 组件 | 执行与存储 |
| --- | --- |
| 桌面和本地服务 | Tauri 和 React 显示工作区，Go 服务将项目、轮次和评论写入本机 SQLite。目录包含 `one.manifest.toml` 时可在侧栏运行 One CLI 任务。 |
| Agent | 每个目标绑定独立的 Agent Client Protocol（ACP）会话。厂商 CLI 可能将项目内容发给模型服务并产生费用。 |
| [MemoryH](https://github.com/dumboai-studio/MemoryH) | 基础模式使用本地关键词检索。完整模式在 Windows 和 Linux 上使用外部 API，在 macOS 上还可选择本地模型。所有项目共享同一份记忆库。 |
| Android 和 iPhone | 通过 TLS 直连电脑。手机离线后，电脑上的任务仍会继续。 |

本地数据库未加密。请避免在提示词、评论和工具输出中暴露凭据。外部记忆 API 会收到所需文本。切换向量服务并重建索引时，历史记忆可能会发送给新服务。

## 从源码构建

安装 [One CLI](https://github.com/1cli-team/one-cli)，按目标平台准备工具。

- [Windows x64](apps/desktop/README.md#windows-x64) 需要 Git、Rust stable MSVC、Visual Studio C++ 桌面开发工具、Windows SDK、WebView2 和 MinGW-w64 GCC。
- [Linux（x64 / arm64）](apps/desktop/README.md#linux) 需要 Git、GCC、Rust stable、WebKitGTK / GTK3 开发库和 `libsecret-1-dev`。
- [Android 10 及以上](apps/android/README.md) 需要 SDK Platform 35 和 Build-Tools 34.0.0。可在 Android Studio 中指定 SDK 路径，或通过 One 为 `android` 项目配置 `ANDROID_HOME`。
- Apple Silicon Mac 需要 Rust stable、rustfmt、uv 和 Xcode 命令行工具。打包 macOS 应用需要 Xcode 26 或更新版本。
- [iPhone 和 iOS 模拟器](apps/ios/README.md) 需要 Mac 和 Xcode。

首次克隆后，在仓库根目录检查 `mise.toml`。确认配置可信后，先安装指定版本的工具，再下载项目依赖。

```sh
one mise trust ./mise.toml
one run toolchain
one run setup
```

| 目标 | 命令 |
| --- | --- |
| 启动 Mac、Windows 或 Linux 桌面开发版 | `one run dev` |
| 生成 Windows 安装包，输出到 `apps/desktop/src-tauri/target/release/bundle/nsis/` | 在 Windows 上运行 `one run package` |
| 生成 Linux `.deb` 安装包，输出到 `apps/desktop/src-tauri/target/release/bundle/deb/` | 在 Linux 上运行 `one run package` |
| 生成安卓调试 APK，输出到 `apps/android/build/outputs/apk/debug/` | `one run android-build` |
| 构建 iOS 模拟器版 | 在 Mac 上运行 `one run ios-build` |

首次桌面构建会编译 MemoryH，macOS 还会编译 llama.cpp。开发版使用 `~/.one-ide-test/`。要在真机上运行，用 Xcode 打开 `apps/ios/OneIDE.xcodeproj`，选择你的开发团队，按需修改 Bundle Identifier，选择已连接的 iPhone 并运行 OneIDE 方案。

<details>
<summary>构建、检查与打包命令</summary>

| 命令 | 结果 |
| --- | --- |
| `one run check` | TypeScript、前端 lint、格式和 Go vet 检查 |
| `one run smoke` | 在隔离的桌面服务上运行 10 条关键冒烟，含可控 ACP 对端与安卓网络层。mise 准备 JDK 17 和 Gradle 8.9，无需 Android SDK |
| `one run build` | 桌面静态资源和独立 Go 服务 |
| `one run windows-server` | 生成带 SQLite 的 Windows x64 服务，macOS 上使用 Zig 交叉编译 |
| `one run windows-cli` | 在 Windows 或 macOS 上校验并提取 Windows x64 版 One CLI 和 mise 许可 |
| `one run android-check` | Android Lint |
| `one run android-package` | 安卓未签名发布包 |
| `one run android-preview` | 可安装的安卓试用包，应用标识独立，关闭调试 |
| `one run windows-preview` | 在装有两端工具链的 Windows x64 上生成 NSIS 安装程序、安卓试用包和校验值，输出到 `dist/<版本>-<构建号>/windows-android/` |
| `one run release-preview` | 在 `dist/<版本>-<构建号>/preview/` 生成 DMG、未签名 IPA、模拟器 ZIP 和校验值 |
| `one run release` | 本地试用 DMG 和适用于已注册设备的开发签名 IPA，需要 Apple Development 身份 |

在 Apple Silicon Mac 和 Windows x64 上，默认冒烟任务首次运行时会下载并校验 [One CLI 0.1.28](https://github.com/1cli-team/one-cli/releases/tag/v0.1.28)。[Windows 和安卓工作流](.github/workflows/windows.yml) 在两个运行器上执行同样的 10 条冒烟。Windows 使用安装版及其内置的服务、One CLI 和 MemoryH。Linux 在 Android 15 模拟器上用 One IDE Preview 扫码配对，验证离线重启后恢复连接，再用同名的调试版配对，核对两版授权相互独立。

两个发布命令都只在本地打包。预览版 DMG 自带同一版本的 One CLI。开发签名 IPA 内含设备描述文件，请私下保管。

</details>

[使用与开发指南](docs/guide.zh-CN.md) · [桌面端](apps/desktop/README.md) · [iPhone 客户端](apps/ios/README.md) · [本地服务](services/server/README.md)
