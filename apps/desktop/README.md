# One IDE Desktop

Tauri 2 负责本机窗口、目录选择、单实例和启动 Go 服务。React 使用 TanStack Query 读取工作区快照，SSE 到达时刷新。启动凭据由 Tauri 私有命令交给当前窗口。

`src/App.tsx` 负责窗口布局、导航和弹窗切换。`src/projects` 负责项目表单、项目导航与目录命令，`src/goals` 负责目标编辑、执行配置、详情、轮次和评论，`src/settings` 负责 Agent、记忆、手机连接和统计。共享请求和界面组件分别位于 `src/api.ts` 和 `src/ui.tsx`。[Android 客户端](../android/README.md) 复用同一份构建产物，通过 `src/phone` 访问远程工作区。

「设置」标题右侧可切换跟随系统、浅色、深色，也可切换中文和 English。首次打开时根据系统语言选择中文或英文，手动选择仅保存在本机。桌面、Android 和 iPhone 共用 `shared/en.json`，按中文原文查找英文文案。只翻译界面和已知错误，保留项目内容、命令输出和 Agent 回复原文。

设置默认打开「本地 Agent」，可查看版本、安装与登录，已安装的 Agent 可在「管理」菜单中刷新状态、重新登录、更新或卸载。「统计分析」按项目和目标展示轮次、运行时长与 Token 用量。

「设置 → 记忆」可以启用或停用 MemoryH。完整记忆的向量、重排和生成模型可分别配置 API，macOS 上还可选择本地部署。配置草稿在切换设置标签时保留，保存后应用到所有项目。

「设置 → 手机连接」按设备管理项目目录和命令权限。目录选择器限定新建与打开操作。命令开关适用于全部已打开的项目，允许查看任务输出，任务以当前电脑用户身份运行。仅向可信设备开放。

配对时，二维码旁会显示剩余时间。二维码和复制的配对信息共用两分钟有效期，只能使用一次。时间不够时，点「生成新配对码」后请重新扫码或复制。旧码立即失效，已配对的手机和授权不受影响。

多台安卓手机或同一手机上的两个版本可能都叫 Android。选择项目目录时，窗口标题会显示接收授权的设备名和配对编号。开启命令权限或撤销访问时，确认框也会显示编号。请与安卓「设置 → 连接设置」核对，尚未打开项目时也可直接对照手机首页。新版双端完成配对后，安卓离线重启也能在重连页查看编号。取消不会更改授权。关闭命令权限立即生效。编号只用于核对，不能用来配对。

每台手机的共享目录会显示完整路径，可选中复制。路径较长时会换行，便于核对末尾的文件夹名。屏幕阅读器会在选择、更换和移除目录时读出设备名与配对编号。「移除目录」只取消这台手机在该目录打开和新建项目的权限，已打开的项目、命令权限及其他手机的授权不变。

更换共享目录后，新版安卓需要重新选择保存位置。例如从 `D:\Projects` 更换为 `E:\Projects`，手机在旧目录中选定的 `demo` 不会自动改为 `E:\Projects\demo`。

如果在手机发送请求期间更换或移除目录，电脑会拒绝这次打开或新建项目的请求。关闭命令权限也会阻止该手机仍在发送的启动或停止请求，已经运行的任务会继续执行。

选择监听地址时，IP 旁会显示系统网卡名。Windows 同时连接 Wi-Fi、以太网或虚拟网络时，请选择手机所在网络对应的地址。网卡已启用不代表手机一定能访问该地址。开启后可以在连接状态中核对地址和网卡名。网卡改名无需重新配对。

桌面界面访问本机服务，安卓界面通过原生层访问配对地址。两端都直接尝试请求，不因系统报告互联网离线而暂停。恢复网络时刷新只读数据，不补发写操作。若提交时断线，请先核对工作区内容，再决定是否重试。

安卓的系统返回通过 `src/phone/bridge.ts` 转为当前焦点上的 Escape 事件。与 Windows 的键盘操作一样，控件、菜单和弹窗优先处理，工作区只处理尚未被消费的事件。没有可返回的界面时，安卓将应用切到后台。

若上次退出时手机连接已开启，启动后会恢复原地址和端口。Wi-Fi 或虚拟网络尚未就绪、端口被占用时，设置页会显示等待状态。运行中刷新状态或生成二维码时，若发现原地址已消失，当前邀请会失效。原地址和端口恢复后，已配对手机可继续访问，新手机需要重新生成二维码。

「关闭连接」会停止重试并保留配对。已有配对时，即使原地址暂不可用，设置页也会保留原地址。可以接入原网络后点击「刷新网络地址」，或手动选择新地址和端口。点击「更换连接…」核对新旧地址，选择「保留原设置」可恢复原值。只有确认「更换并配对」且新地址成功启用后才会移除原配对和授权，并生成新的二维码。电脑上的项目不会被删除。

「执行记录」显示本轮输入和 Agent 追加的判断、选择、行为与总结。切到「执行过程」可查看本轮的输出和工具调用。展开调用组查看每一步，在预览和 JSON 之间切换，或用「只看失败」定位异常。

选中关键记录中的文字可发起划词评论，点击带下划线的文字可展开对应讨论。评论按讨论分组，支持回复、解决和重新打开。输入 `@` 可引用工作区文件和已上传的附件。目标页汇总全部讨论，轮次详情只展示本轮评论。

目标和评论上传附件时共用 `src/uploads.ts` 生成表单。Windows 和 macOS 由 WebView 直接提交，安卓由原生网络层按需读取同一表单。文件名通过 JSON 元数据传递，可保留中文和空格。手机连接旧版电脑时，请求层按电脑声明的能力选择兼容格式。

项目内的目标按「活跃」和「已暂停」分组，组内按创建时间倒序排列。列表底部的「已归档」入口可查看历史目标。取消归档后目标处于暂停状态。点击项目名旁的加号新建目标，空项目也可以用页面中央的「新建目标」按钮。

目标详情先展示进展、已确认的取舍和下一步，再按风险优先列出关键结果、实测值与目标值。点击轮号查证原始记录，点击行尾评论可引用当时的结论，后续从引用跳回现值。未形成现状的目标沿用最近一次总结。展开「目标信息」查看提示词和附件。执行历史按本地日期倒序排列，默认仅展开最近一天。点击「含评论」可以同时查看评论触发的轮次。右上角的侧栏按钮打开文件树，One CLI 工作区还显示命令和输出标签。侧栏与评论共用右侧空间。Deernova 令牌在 `src/styles`，图标与加载动效取自 `@deernova/material`。

## Windows x64

### Windows 与安卓配套试用

装好下方的 Windows 工具链及 [Android SDK](../android/README.md#构建) 后，在仓库根目录运行 `one run windows-preview`。它会依次构建两端，核对版本并将 Windows x64 安装程序、安卓试用 APK 和 `SHA256SUMS` 写入 `dist/<版本>-<构建号>/windows-android/`。仅构建 Windows 时仍用 `one run package`。

维护者可在 [Windows and Android 工作流](https://github.com/1cli-team/one-ide/actions/workflows/windows.yml) 点击 **Run workflow**，选择可信分支并勾选保留试用包。Windows 安装验收通过后，运行页面的 **Artifacts** 会提供带提交号的压缩包，保留七天。仓库公开，勾选前请确认产物可以公开下载。普通 PR 和未勾选的手动运行均不上传，也不创建 Release。

解压后在 PowerShell 中运行 `Get-FileHash -Algorithm SHA256 *.exe,*.apk`，逐一比对同目录的 `SHA256SUMS`。Windows 试用安装程序未做发行签名。电脑和手机上都打开 **One IDE Preview**，按[配对说明](../android/README.md#连接和授权)单独配对。托管运行器每次构建的安卓签名可能不同。

扫码前，对照电脑「设置 → 手机连接」和安卓配对页上的应用名、版本号及括号内的提交号前 10 位。已配对时，可在手机「设置 → 连接设置」查看。试用同一批安装包时，两端应显示相同信息。提交号取自构建时检出的 Git 提交，不含本地未提交的改动。无法读取 Git 信息时只显示应用名和版本号。

Windows 试用版可与正式版同时运行。它使用自己的安装目录、窗口标题和 `%USERPROFILE%\.one-ide-preview` 数据目录，不会迁移正式版的目标、记忆或手机授权。若正式版已开启手机连接，请在试用版选择未占用的端口。手动打开同一项目仍会操作同一份磁盘文件，建议用独立项目试用。

### 开发与验收

桌面构建与默认冒烟共用 `scripts/sidecars.mjs` 组装 Go 服务、One CLI 和 MemoryH 组件。冒烟在含中文和空格的临时目录中按安装后的文件名启动服务，使用开发模式的启动参数和独立用户目录，退出时关闭标准输入。

在 Windows 上准备 [One CLI](https://github.com/1cli-team/one-cli)、Git、Rust stable 的 MSVC x64 工具链、Visual Studio C++ 桌面开发工具、Windows SDK 和 WebView2。Go 的 SQLite 驱动依赖 CGO，请将 MinGW-w64 x64 的 `gcc.exe` 加入 PATH。

Windows 桌面构建自动下载 [One CLI 0.1.28](https://github.com/1cli-team/one-cli/releases/tag/v0.1.28) 的官方 x64 归档，校验 SHA-256 后提取 `one.exe` 和 `licenses/mise.txt`。归档缓存在 `.one/one-cli/`，再次使用前会重新校验。可在 Windows 或 Mac 上运行 `one run windows-cli` 单独准备这两个文件。开发机安装的 One CLI 仍用于启动仓库任务。

检查并信任根目录的 `mise.toml` 后，在仓库根目录运行 `one run toolchain` 安装指定版本的工具，再运行 `one run setup` 和 `one run dev`。运行 `one run package` 会在 `apps/desktop/src-tauri/target/release/bundle/nsis/` 生成 NSIS 安装包。使用 `one run check` 和 `one run smoke` 做本机验收。macOS 上的 `one run windows-server` 使用 Zig 交叉编译 x64 服务，只生成 `services/server/bin/one-ide-server.exe`。

[Windows 和安卓工作流](../../.github/workflows/windows.yml) 在 Windows x64 上构建配套试用包，静默安装桌面正式版和试用版，从安装目录运行同一组十条冒烟。首条配对流程在试用版「设置 → 手机连接」中检查配对图和倒计时，复制配对信息，再生成新码。

仅在 GitHub 托管 Windows 运行器上，JVM 读取 WebView2 窗口中的二维码区域，用安卓同版本的 ZXing 解码，通过安卓网络层和回环地址配对第二台同名手机。配对图、邀请和设备令牌不写入文件或日志。

新设备应没有目录和命令权限。给第一台开启命令权限，取消一次撤销操作。按第二台的配对编号点击「选择项目目录」，核对系统选择框所属进程和标题中的配对编号，填入与第一台路径仅末尾不同的临时目录并确认。两条路径都含中文、空格、`+` 和 `#`。保持正式版与安卓客户端运行，重启试用版后，在 WebView2 核对完整路径，并由同一安卓客户端列出对应子目录。

点击第二台手机的「更换目录」，在系统选择框中从当前共享目录选中子目录。安卓用原授权路径浏览应收到 400，用新路径应能列出其中的文件夹，并在其中新建项目。移除目录后，继续浏览该目录应返回 400，已打开项目的文件列表中仍应有 `one.manifest.toml`。再按编号撤销第二台的访问，工作区请求应返回 401。重新启动服务后核对电脑保存的项目路径与磁盘上的清单。

最后重新发码并取消配对，关闭连接，修改端口，选择「保留原设置」并重新开启。关闭窗口后，第一台安卓应能列出原目录的内容并保留命令权限，第二台应无法连接，iPhone 的权限应保持不变。Windows 实机与安卓真机同网扫码仍需另行验收。

本机可通过 One 将工作区变量 `ONE_IDE_SMOKE_INSTALL_DIR` 指向实际安装目录，运行 `one run smoke`，验收后移除该变量。此时直接使用安装包中的服务、One CLI 和 MemoryH，跳过窗口操作，以免干扰正在运行的单实例应用。

Windows 使用系统标题栏，关闭主窗口会退出应用。正式数据位于 `%USERPROFILE%\.one-ide`，开发数据位于 `%USERPROFILE%\.one-ide-test`。MemoryH 支持基础关键词检索和使用外部 API 的完整记忆，密钥由当前 Windows 用户的 DPAPI 保护。内置 Metal 推理组件仅随 macOS 构建。

## Linux

Linux 支持 `x64` 和 `arm64`。桌面构建需要 Git、GCC（用于 Go SQLite CGO）、Rust stable、WebKitGTK 与 GTK3 开发包，以及用于密钥保护的 `libsecret-1-dev`（例如 Ubuntu/Debian：`libwebkit2gtk-4.1-dev libgtk-3-dev libayatana-appindicator3-dev librsvg2-dev libsecret-1-dev patchelf`）。

Linux 桌面构建自动下载对应架构的 [One CLI 0.1.28](https://github.com/1cli-team/one-cli/releases/tag/v0.1.28) 官方归档并校验 SHA-256。在仓库根目录运行 `one run dev` 启动开发版，运行 `one run package` 会在 `apps/desktop/src-tauri/target/release/bundle/deb/` 生成 `.deb` 安装包。

Linux 使用系统标题栏，关闭主窗口会退出应用。正式数据位于 `~/.one-ide`，开发数据位于 `~/.one-ide-test`。MemoryH 支持基础关键词检索和使用外部 API 的完整记忆，API 密钥由系统 Secret Service（如 GNOME Keyring / KWallet）保护，不随包构建本地推理组件。

## macOS

macOS 窗口使用覆盖式标题栏。原生窗口按钮位于最左侧工具栏内，折叠侧栏和切换页面时需要保留这块空间。工具栏用 `data-tauri-drag-region="deep"` 支持拖动，交互控件由 Tauri 自动排除。

欢迎页和应用图标共用透明的 `src/one.svg`。修改后在仓库根目录运行 `one run icons`，同步 Icon Composer 前景、传统桌面图标和 iOS 资源。

桌面安装包面向 Apple Silicon Mac，最低系统版本为 macOS 13.0，与随包分发的 One CLI 对齐。打包需要 Xcode 26 或更新版本。`one run package` 在打包前用 `actool` 将 `src-tauri/icons/OneIDE.icon` 编译为 `Assets.car`。图标的白底由 Icon Composer 定义，橙色前景不带底板和圆角。保留 `icon.icns` 供旧系统使用。

在仓库根目录运行 `one run dev` 启动开发版，运行 `one run prod` 构建并打开正式版。两个版本使用独立的数据目录和应用标识。独立打开 Vite 地址不包含桌面握手，不作为浏览器产品提供。
