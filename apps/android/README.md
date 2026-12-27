# One IDE for Android

Android 10 及以上的手机可连接 Mac 或 Windows 上正在运行的 One IDE。请使用近期版本的 Android System WebView。项目、Agent 进程、命令、定时提醒和数据库都在电脑上。手机离线时，电脑继续工作。

## 构建

在 Android Studio 的 SDK Manager 中安装 Android SDK Platform 35、Build-Tools 34.0.0 和 Platform-Tools。通过 One 为 android 项目配置指向 SDK 目录的 `ANDROID_HOME`，或让 Android Studio 在本地识别 SDK。首次在仓库根目录检查并信任 `mise.toml`，运行 `one run setup`。

| 命令 | 产物 |
| --- | --- |
| `one run android-build` | 可安装调试包 `apps/android/build/outputs/apk/debug/OneIDE-debug.apk` |
| `one run android-check` | Android Lint 报告 `apps/android/build/reports/lint-results-debug.html` |
| `one run android-package` | 未签名发布包 `apps/android/build/outputs/apk/release/OneIDE-release-unsigned.apk`，安装前需自行签名 |

任务会先构建共享界面，按需用 mise 准备 JDK 17 和 Gradle 8.9。调试包使用本机调试签名，仅用于开发验证。

## 连接和授权

1. 手机和电脑接入同一局域网或私有网络。在电脑「设置 → 手机连接」选择手机可以访问的地址，点击「开启并配对」。已有连接时点击「配对手机」。
2. 在手机上确认设备名，点击「扫码连接电脑」并允许相机访问。也可选择「粘贴配对信息」。二维码两分钟内有效，只能使用一次。仅扫描自己电脑上的二维码，勿转发配对信息。
3. 配对后可切换已打开项目、创建或编辑目标、查看轮次和执行过程、评论、处理授权请求及查看统计。请在电脑上安装和登录 Agent。
4. 需要打开或新建项目时，在电脑上为这台手机选择一个项目目录。需要执行 One CLI 命令时，另行开启命令权限。两项授权默认关闭，命令权限覆盖所有已打开项目。
5. 手机「设置 → 连接设置 → 移除此电脑」清除本机连接。要让设备凭据失效，请在电脑端撤销访问。更换地址、端口或证书后需要重新配对。

真机请选择电脑的内网地址。使用 Android 模拟器时，只有将模拟器本地端口反向转发到电脑同一端口后，才能使用 `127.0.0.1` 配对。请保留二维码中的原始地址，以便校验证书。

如果电脑「手机连接」提示旧证书，已配对的手机仍可使用。需更新证书时，请在电脑端撤销所有设备的访问，关闭再重新开启连接，然后逐台重新配对并按需恢复授权。未配对任何设备时，重开连接即可更新旧证书。

## 查看和保存附件

在目标或评论中点按图片缩略图可以预览 PNG、JPEG、WebP 和 GIF。点「保存原图」，再用 Android 的文件选择器指定保存位置。其他文件可直接点按文件名保存。预览和保存时，手机需要能连上已配对的电脑。

撤销访问后，手机无法再从电脑读取附件。已保存到手机的文件仍会保留。

## 结构

- `MainActivity` 从 APK 加载界面，将消息接口限制在应用自己的 HTTPS 来源和主框架。原生层处理相机扫描、文件选择和返回手势。WebView 请求 `/preview/<附件 ID>` 时，原生层从配对电脑流式读取图片，校验响应类型并禁止缓存。保存文件时，原生层把原始内容直接写入用户选择的位置。
- `Desktop` 通过 TLS 1.3 直连现有手机监听器，校验私有地址、证书有效期、指纹和主机地址，拒绝重定向。只读请求可在连接失效时重连，配对和写入遇到连接故障时不自动重试。`PairingStore` 使用 Android Keystore 的密钥加密保存一台电脑的连接，设备令牌留在原生层。
- `apps/desktop/src/phone` 负责配对、远程目录选择和请求适配，复用现有 React 工作区、语言表和触屏布局。前台每 4 秒检查一次变更，回到前台立即同步。电脑支持快照版本时，无变化就复用已加载的工作区。手机无法调用桌面管理接口。

## 验收

`one run smoke` 在临时目录中用 JVM 运行应用的 `Desktop.java`，通过 `transport.gradle` 与 APK 共用 ZXing 和 OkHttp 版本。它会解码桌面端生成的二维码，检查错误指纹被拒绝，再用正确指纹配对并访问真实的 Go 服务。附件流程会比对预览和下载内容的 SHA-256，确认普通文件无法作为图片预览，并检查删除目标后无法再读取附件。工具链由 mise 准备，无需安装 Android SDK。相机、系统存储、WebView 和手机网络仍需在设备上验收。
