# One IDE 使用与开发指南

[返回中文首页](../README.zh-CN.md) · [English](../README.md) · [下载预览版](https://github.com/1cli-team/one-ide/releases)

One IDE 按项目和长期目标组织工作。你可以给项目设定一个可验证的目标，让 Codex、Claude 或 Antigravity 分多轮推进。隔几天再回来，先看当前进展、已确认的取舍和下一步，再决定要不要查看某轮的执行过程。

Antigravity 直接使用 [Google 官方 CLI 的原生 ACP 服务](https://antigravity.google/docs/cli/acp/)。One IDE 根据 [ACP Registry 的 Google 条目](https://github.com/agentclientprotocol/registry/blob/main/antigravity-acp/agent.json) 下载 Google 分发的安装包，校验 SHA-256，运行包内的 `./antigravity acp --process-per-session`。这是 `agy acp` 在注册表中的启动方式，无需额外适配器。Codex 和 Claude 使用 `@agentclientprotocol` 发布的适配器。

## 开发

桌面开发需要 [One CLI](https://github.com/1cli-team/one-cli) 和 Rust stable（含 rustfmt）。One CLI 通过 mise 管理 Go、Node.js 和 pnpm。首次安装和构建需要联网。

- [Windows x64](../apps/desktop/README.md#windows-x64) 需要 Git、MSVC、Windows SDK、WebView2 和用于 CGO 的 MinGW-w64 GCC。
- Apple Silicon Mac 需要 uv 和 Xcode 命令行工具。打包 macOS 应用和编译 iPhone 客户端还需完整的 Xcode。
- [Android](../apps/android/README.md) 需要 SDK Platform 35 和 Build-Tools 34.0.0。在 Android Studio 中指定 SDK 路径，或通过 One 为 `android` 项目配置 `ANDROID_HOME`。

首次克隆后，在仓库根目录检查 `mise.toml` 中的工具版本和任务。确认配置可信后，依次安装工具链和项目依赖。`one run setup` 会调用 pnpm 和 Go，因此新环境需要先运行 `one run toolchain`。

```sh
one mise trust ./mise.toml
one run toolchain
one run setup
```

完成准备后，运行 `one run dev` 启动桌面开发版。只构建手机端时，直接运行 `one run android-build` 生成安卓调试 APK，或在 Mac 上运行 `one run ios-build` 构建 iOS 模拟器版。

首次桌面构建会编译 MemoryH，macOS 还会编译 llama.cpp。开发版和正式版使用不同的数据目录。项目结构和平台说明见 [macOS 和 Windows 桌面端](../apps/desktop/README.md)、[本地服务](../services/server/README.md)、[Android 客户端](../apps/android/README.md) 和 [iPhone 客户端](../apps/ios/README.md)。

| 命令 | 用途 |
| --- | --- |
| `one run dev` | 启动支持热更新的开发版，使用 `~/.one-ide-test/one-ide.db` |
| `one run prod` | 构建并启动正式版，使用 `~/.one-ide/one-ide.db` |
| `one run check` | 检查 TypeScript、格式、前端 lint 和 Go vet |
| `one run build` | 构建 React 静态资源和独立 Go 服务 |
| `one run smoke` | 在临时目录运行 10 条关键冒烟，使用真实 One CLI、可控 ACP 对端和安卓网络层。mise 准备 JDK 17 和 Gradle 8.9，无需 Android SDK |
| `one run memoryh` | 构建 MemoryH 和迁移工具，macOS 还会构建本地 Metal 推理组件 |
| `one run package` | Windows x64 生成 NSIS 安装包，macOS 使用 Xcode 26 或更新版本生成应用 |
| `one run windows-server` | 生成 Windows x64 服务，macOS 上通过 Zig 交叉构建 |
| `one run windows-cli` | 在 Windows 或 macOS 上为 Windows 桌面端准备官方 One CLI 和 mise 许可 |
| `one run android-build` | 构建可安装的调试 APK |
| `one run android-package` | 构建未签名发布 APK |
| `one run android-check` | 检查 Android 原生代码与资源 |
| `one run launch` | 打开已打包的应用 |
| `one run ios-build` | 编译 SwiftUI 模拟器客户端 |
| `one run ios-launch` | 在已启动的 iPhone 17 Pro 模拟器中安装并启动 |
| `one run ios-device` | 编译未签名的 iPhone 真机版本 |
| `one run ios-package` | 使用 Xcode 开发签名导出本地安装包 `apps/ios/.build/OneIDE.ipa` |
| `one run release-preview` | 在 `dist/<版本>-<构建号>/preview/` 生成 Mac DMG、未签名真机 IPA、模拟器 ZIP 和 SHA256SUMS。无需 Apple 开发团队，不自动上传。 |
| `one run release` | 在 `dist/<版本>-<构建号>/` 生成本机试用 DMG、iPhone 开发版 IPA 和 SHA256SUMS。校验两端版本、签名以及磁盘映像，不上传。 |

桌面端随包提供 One CLI 和工作区的 Go 服务。Windows 构建与 Mac 预览版通过 `scripts/one-cli.mjs` 下载各自平台的官方发行包，每次解压前都校验 SHA-256，并附带 mise 许可。Mac 本地开发包使用 PATH 中的 One CLI。产物位于 `apps/desktop/src-tauri/target/release/bundle/` 下，Windows 安装包在 `nsis/` 目录，Mac 应用为 `macos/One IDE.app`。

GitHub 预览版使用 `one run release-preview`。它在临时副本中将本机 CLI 替换为 [One CLI 0.1.28](https://github.com/1cli-team/one-cli/releases/tag/v0.1.28) 的 Apple Silicon 发行版。三个应用包都会检查是否残留打包者的用户目录或仓库路径。只发布 `preview/` 中的三个归档和校验清单，开发签名 IPA 留在本机。

本地试用版需要 Xcode 已配置 Apple Development 签名。发版前同步桌面 package.json、Cargo.toml 和 tauri.conf.json 的版本，并将 macOS bundleVersion 与 iOS OneIDE.xcconfig 的构建号对齐。DMG 使用临时本地签名，未做 Developer ID 公证。IPA 只适用于开发描述文件包含的设备。

## Agent 记忆

在桌面「设置 → 记忆」启用 [MemoryH](https://github.com/dumboai-studio/MemoryH)。默认关闭。启用后，所有项目的目标共享本机的一份记忆库。Agent 通过 MCP 自主召回和记录长期偏好、项目决策。One IDE 不会把整段会话或评论批量写入记忆。项目标识用于区分决策，项目之间没有访问隔离。

- **基础记忆**使用本地关键词检索，不下载模型。
- **完整记忆**支持语义检索、重排和记忆蒸馏。Windows 上三项均使用 API，macOS 上每项还可以选择本地部署。全本地首次下载约 2.4 GiB。Qwen 文件从 Hugging Face 或 ModelScope 下载并核对固定哈希。Yuanbao 分词器和社区量化权重需要访问 Hugging Face，权重首次下载时记录 LFS 文件的 SHA-256。模型文件缓存在 `~/.one-ide/memoryh/models`。

| 功能 | 本地部署 | API |
| --- | --- | --- |
| 向量 | Qwen3-Embedding-0.6B Q8 | OpenAI 兼容的 embeddings，填写输出维度 |
| 重排 | Yuanbao-Reranker-0.6B Q8 | Rerank / Score 概率分数，或 vLLM、SGLang 兼容的 completions，后两种还需下载分词器 |
| 生成 | Qwen3.5-2B Q4 | 支持结构化输出的 OpenAI 兼容 chat/completions |

API 地址填写服务的基础路径，如 `https://example.com/v1`。各项可分别用示例文本测试连接。密钥由 macOS 钥匙串或 Windows 当前用户的 DPAPI 保护。启用 API 后，对应服务会收到处理所需的查询或记忆内容。改用外接向量模型时，重建索引会将历史记忆发给该服务。

切换模式或向量空间时，One IDE 在新目录回放历史记录，验证新库可写后切换。原库仍占用本机磁盘，停用记忆不会删除库或缓存。桌面构建从固定版本源码编译 MemoryH，macOS 还会编译并随包提供 llama.cpp，构建缓存保存在 `.one/`。

## Android 和 iPhone 直连

手机与电脑接入同一局域网或私有虚拟网络。在桌面端「设置 → 手机连接」选择网络地址，首次点击「开启并配对」，已开启时点击「配对手机」。手机用 One IDE 扫描一次性二维码。已配对手机可浏览全部已打开项目、管理目标、查看执行记录、参与讨论、批准 Agent 请求并查看统计。服务默认关闭，不需要 One IDE 云端服务。

桌面端可逐台授予或撤销两项权限。选择项目目录后，手机可以在其范围内打开项目或用 One CLI 创建工作区。允许命令后，可在所有已打开项目中运行和停止 One CLI 命令、查看近期输出。两项权限默认关闭，已有配对也需手动开启。移除目录不会移除已打开的项目，关闭命令权限不会停止已启动的任务。要使设备凭据失效，请点击「撤销访问」。

安装、签名和连接说明见 [Android](../apps/android/README.md) 和 [iOS](../apps/ios/README.md)。选择局域网即可在两端之间直连。若使用 Tailscale，网络本身可能使用[协调服务和中继](https://tailscale.com/kb/1232/derp-servers)。使用厂商 Agent 仍可能访问其模型服务。

## 使用

1. 打开本地目录，或选择父目录和 One CLI 模板创建工作区。创建时跳过自动下载 Skills。选定模板时创建一个名为 app 的模块。
2. 打开「设置」中的「本地 Agent」安装所需的包，点「登录」在默认浏览器完成厂商授权。应用会自动检查登录结果，等待期间可取消。安装需要联网，运行可能向厂商发送项目内容并消耗额度。
3. 进入项目后直接查看目标和执行记录。没有目标时，点击空状态中的「新建目标」。可只保存，或在安装 Agent 后直接执行。仅在信任的目录中执行。不同目标可在同一目录并发工作，没有自动隔离文件改动。
4. 项目名旁显示活跃目标数和未归档目标总数。目标分为「活跃」「已暂停」和「已归档」。点进目标后可按时间倒序查看各轮执行，打开「含评论」可查看评论触发的轮次。点进一轮查看输入和关键记录，切到「执行过程」查看本轮的工具调用、输入输出及失败原因。
5. 在 macOS 关闭窗口后应用仍在运行，点击 Dock 图标可返回。完全退出时停止服务和 Agent。重新打开后再次发送提示词须由适配器支持恢复会话，失败时显示错误并停止提醒。
6. 「设置 → 统计分析」显示本机全部项目的累计用量。点击目标数、轮次、运行时长或 Token 切换条形图，展开项目查看每个目标的明细。一次 ACP 提示词请求计一轮，包括执行、继续、实际发送的提醒和转交的评论。时长从发起请求算到返回或停止，包含等待授权，多个目标并行时分别累加。Token 采用每轮返回的总数。缺少数据时显示「—」，只有部分记录时显示「≥」。

### 跟进长期目标

在 `main` 分支的版本中，草稿会展开「目标信息」，方便你核对提示词和附件。首轮开始或有了进展摘要、关键结果后，页面会自动收起这部分内容。你也可以手动展开，停留在当前页面时，后续刷新会保留你的选择。

最近一次推进失败时，现状上方会显示连续失败次数。点击旁边的轮号可查看最近一次失败的详情。重试期间提示仍会保留，评论轮次不计入次数。没有结构化现状的旧目标会显示最近一次总结和来源轮号。

如果 Agent 在写入现状前中断，页面会显示中断前最后一条关键记录。即使随后多次重试都没有留下记录，也能点轮号查看当时做到了哪一步。下一次提醒会带上那一轮的最后三条记录，供 Agent 核实。推进成功后，仍可在执行历史中查看原记录。

例如，你想让地图首屏加载更快，同时保证 48 条路线都能离线打开。可以把「离线可用路线数」设为关键结果，在实测值旁评论，要求断网复测。即使评论还在排队时实测值从 48 变成 46，讨论也保留你引用的 48。Agent 处理评论时会同时看到原引用和最新进展。点击轮号可回到得出该结果的记录。

写评论时，如果引用的实测值、状态或结论发生变化，输入框上方会同时显示原引用和现值。点「引用新值」核对后再发送，或取消引用改发目标评论。两种操作都会保留草稿正文和附件。

### 右侧栏的文件与命令

点击项目右上角的侧栏按钮，选择「文件」按需展开本地目录。侧栏与评论共用右侧区域，切换时保留当前目标和执行记录。刷新按钮会重新读取目录和命令。打开的根目录包含 `one.manifest.toml` 时，「One CLI」标签按工作区和子项目列出任务。快捷启动优先使用工作区的 `dev`，其次是 `start`。其他命令可逐行运行，交互式任务需要在终端执行。普通目录只显示文件树。

命令使用本机权限和 One CLI 的默认开发环境，可能更改文件或访问外部服务，请只运行信任的任务。收起侧栏或切换项目不会停止命令。点击运行过的命令可查看最近一次输出的末尾 32 KiB。完全退出应用会停止所管理的命令并清除输出。

### Agent 与提醒

「新建目标」先选 Agent，再填写名称和提示词。提示词下方的工作区默认是当前项目，可改为项目内的子目录。目录只决定 Agent 从哪里开始工作，实际文件和网络访问范围取决于 Agent 权限和系统设置。

模型、思考强度和执行权限由所选 Agent 的 ACP 接口提供（Antigravity 的「完全访问」通过 `--dangerously-skip-permissions` 参数启用）。速度、协作模式等选项收在齿轮菜单中。若 Agent 不支持 `session/options`，首次读取配置时会自动探测一次空会话并关闭，同版本下在内存中缓存选项，不会发送提示词。未提供可选配置时沿用 Agent 默认值。

配置随目标保存。会话建立后不能更换 Agent 或目录，空闲时可编辑目标修改会话配置，下一轮生效。Agent 拒绝配置时停止本轮并显示错误。需要逐次授权的操作仍由你确认。

新建目标默认开启定时提醒，间隔为 30 分钟。只保存目标不会启动 Agent 或计时。如需单次执行，请关闭「定时提醒」。每轮结束后重新计时，执行中或等待授权时不会叠加提醒。临时错误后，已建立会话的活跃目标可以在下次提醒时重试。

桌面端可选中文字发起划词评论，按 Enter 发送，Shift+Enter 换行。目标提示词和评论可用 `@` 引用工作区文件或已上传的附件。每次最多附 6 个文件，单个文件不超过 20 MB。发送评论会启动或恢复目标，并重新启用已配置的提醒。Agent 忙时评论按顺序等待。中断的评论需要手动重发。

由用户决定何时暂停、归档或删除目标。暂停和归档都会停止当前执行和提醒。归档保留历史记录供只读查阅，取消归档后目标处于已暂停状态。删除会永久清除该目标的执行记录、评论和附件。

应用私有目录下的 CLI 用于登录、检查登录状态和 ACP 执行。Codex 和 Claude 的 CLI 随适配器一同安装，Antigravity 自带 ACP。只在手动安装或更新时下载新版本，先检查 CLI 版本和 ACP 握手，成功后才替换安装。更新和卸载不会改动全局 CLI。登录沿用厂商 CLI 的用户配置，可能与终端共享同一账号。卸载不会注销账号。

正式版数据保存在 `~/.one-ide/`，开发版保存在 `~/.one-ide-test/`。两个环境分别管理项目、配对和 Agent。SQLite 数据库未加密。提示词、执行记录、工具输入输出、评论和附件可能包含敏感信息，请保护数据目录与备份，勿在提示词和评论中存放凭据。

从预览版 4 切换到 `main` 前，退出应用并备份整个数据目录。首次打开版本 10 数据库时，桌面端会先在同一目录生成 `one-ide-v10-*.db`，再升级至版本 11。备份失败时升级会中止。其他旧版本无法自动迁移。自动备份只包含数据库。如需回退到预览版 4，请先退出应用、另存当前数据，再恢复升级前的完整目录。
