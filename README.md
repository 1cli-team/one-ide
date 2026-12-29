<div align="center">

<img src="apps/desktop/src/one.svg" alt="" width="80" height="80">

# One IDE

**Guide your projects with long-term goals. Keep your attention on the decisions that matter.**

**English** · [简体中文](README.zh-CN.md)

[![macOS 13+ · Apple Silicon](https://img.shields.io/badge/macOS_13%2B-Apple_Silicon-30363D?logo=apple)](https://github.com/1cli-team/one-ide/releases/tag/v0.6.0-preview.4)
[![iPhone · iOS 17+](https://img.shields.io/badge/iPhone-iOS_17%2B-2563EB)](apps/ios/README.md)
[![ACP agents](https://img.shields.io/badge/ACP-Codex_%C2%B7_Claude_%C2%B7_Antigravity-EA580C)](apps/desktop/README.md)
[![MemoryH](https://img.shields.io/badge/MemoryH-MCP-11786B)](https://github.com/dumboai-studio/MemoryH)

[One goal over time](#one-goal-over-time) · [Download](#download) · [Quick start](#quick-start) · [Pair a phone](#pair-a-phone) · [Build from source](#build-from-source)

</div>

One IDE is a workspace for **long-horizon development** with coding agents. Work is organized by **project → goal → turn**. You decide what should improve and how to measure it. Each goal has its own agent session. With reminders enabled, the agent revisits that goal over days or weeks without a fresh prompt from you each time.

**Come back to the project on your own schedule.** Even days later, you can open a goal and see what changed, why, and what still needs a decision. Comment directly on a finding to steer the next turn without searching old chats or explaining the project again.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/en-dark.png">
  <img src="docs/images/en-light.png" width="100%" alt="The Speed up the map goal in the sample project atlas. The first turn finds that only 6 of 48 requested trails are visible. A comment asks about offline access.">
</picture>

## One goal over time

In the sample project `atlas` above, *Speed up the map* and *Review offline sync* are separate goals. Today you're looking at the first one. Can people see the map sooner and still have every trail available offline?

1. **Find the bottleneck.** In the first turn, Codex finds that the map requests 48 trails when only 6 are visible. The other 42 downloads could wait. No code has changed yet, so the speedup is still unknown.
2. **Make the trade-off explicit.** You ask “Would this still work offline?” alongside the proposal. You decide to change only the initial online request and keep the full offline download.
3. **Check the outcome.** In the next turn, ask the agent to make the change, compare time to first visible trail under the same network conditions, then open a downloaded map offline. Use the results to decide whether to keep improving, pause, or archive the goal.

**On `main`**, the goal page shows current progress, decisions and the next step above the turn history. Track a key result such as *48 of 48 trails available offline*. Results at risk appear first. Comment on the number to ask for another measurement. The discussion keeps the value you saw, even after the agent updates it.

The **Execution log** keeps the findings and summary for each turn. Open **Process** when you want to check the commands and output behind a number. Your computer runs the agent. A paired Android phone or iPhone lets you review progress, comment, and respond to permission requests.

## Download

For [Windows x64 and Android 10+](apps/desktop/README.md#windows-x64), build a matching installer and APK with `one run windows-preview` on Windows. Maintainers can also [run the workflow](https://github.com/1cli-team/one-ide/actions/workflows/windows.yml) manually and opt in to keeping the two packages and checksums for seven days. Open **One IDE Preview** on both devices and pair them separately. The Windows preview uses its own database. The Android preview uses the build machine’s development signature.

The Mac download below includes the Android pairing fix. If **Settings → Phone** shows a legacy certificate, review the [pairing instructions](apps/android/README.md#连接和授权) before replacing it.

[**0.6.0 Preview 4 · build 20**](https://github.com/1cli-team/one-ide/releases/tag/v0.6.0-preview.4) · [SHA-256 checksums](https://github.com/1cli-team/one-ide/releases/download/v0.6.0-preview.4/SHA256SUMS) · [All releases](https://github.com/1cli-team/one-ide/releases)

| Platform | Download | How to use it |
| --- | --- | --- |
| Apple Silicon Mac · macOS 13+ | [DMG](https://github.com/1cli-team/one-ide/releases/download/v0.6.0-preview.4/One-IDE-0.6.0-20-macOS-arm64.dmg) | Open the disk image and drag One IDE to Applications. This preview is ad hoc signed and has not been notarized. macOS may block it. |
| iOS Simulator | [ZIP](https://github.com/1cli-team/one-ide/releases/download/v0.6.0-preview.4/One-IDE-0.6.0-20-iOS-simulator.zip) | Unzip and drag `OneIDE.app` onto a running iPhone simulator in Xcode. |
| iPhone · iOS 17+ | [Unsigned IPA](https://github.com/1cli-team/one-ide/releases/download/v0.6.0-preview.4/One-IDE-0.6.0-20-iOS-unsigned.ipa) | Requires signing and provisioning before installation. For your own phone, [build with Xcode](#build-from-source) using your team. |

To check a download, run `shasum -a 256 <filename>` and compare the result with the matching line in `SHA256SUMS`.

**Before switching between Preview 4 and `main`**, quit One IDE and back up the entire data directory (`~/.one-ide/` for release builds, `~/.one-ide-test/` for development). Preview 4 uses database version 10. A desktop build from `main` saves a `one-ide-v10-*.db` backup before upgrading version 10 to 11. Preview 4 cannot open version 11. Keep your pre-upgrade directory backup if you plan to switch back.

## Quick start

1. Open a trusted project folder on your computer. In **Settings → Local agents**, install Codex, Claude, or Antigravity and sign in.
2. Choose **New goal** and select the agent, working directory, and permissions. Name the outcome you want, such as *Speed up the map*. In the prompt, describe what to improve, what to preserve, and how to check the result.

   > Help people on mobile see the first trail sooner while keeping the full map available offline. Measure the current load time, identify the most promising change, and wait for my approval before editing code. After each change, repeat the measurement under the same conditions. Record the difference and anything you couldn't verify.

3. Set **Reminders** before you select **Create and run**. By default, a new turn starts 30 minutes after the last one ends. For the **Reminder prompt**, try “Review the last measurements, make the next approved change, and record the new results.” Turn reminders off to start each turn yourself.
4. When you return, select a proposal in the **Execution log** and comment “Approved. Change only the initial online request and keep the full offline download.” The comment continues the goal's session once the current turn finishes.

Use `@` to reference files or attachments. Pause a goal to stop execution and reminders, or archive it to keep a read-only history. Concurrent goals can edit the same files, so use separate worktrees for overlapping changes.

## Pair a phone

Connect both devices to the same local or private network. In **Settings → Phone** on the desktop (**iPhone** in older builds), choose an address and select **Turn on and pair**. Scan the one-time code in One IDE on your phone within two minutes. For an iOS simulator on the same Mac, choose `127.0.0.1` and paste the pairing information.

Keep One IDE running on your computer. A paired phone can see all open projects, run goals, and approve agent requests. Opening new folders and running One CLI commands are separate permissions, both off by default. Revoke access on the desktop if a device is lost.

## What stays on your computer

| Component | What it does |
| --- | --- |
| Desktop and local service | Tauri and React display the workspace. A Go process stores projects, turns, and comments in SQLite. One CLI tasks appear when the folder contains `one.manifest.toml`. |
| Agents | Each goal has its own Agent Client Protocol (ACP) session. Provider CLIs may send project content to their services and incur usage charges. |
| [MemoryH](https://github.com/dumboai-studio/MemoryH) | Basic memory uses local keyword search. Full memory uses external APIs on Windows and Linux. macOS also supports bundled local inference. All projects share the store. |
| Android and iPhone | Connect directly to the desktop over TLS. The computer keeps working when the phone disconnects. |

The local database is unencrypted. Keep credentials out of prompts, comments, and tool output. External memory APIs receive the text they process. Changing embedding providers can send existing memories for reindexing.

## Build from source

Install [One CLI](https://github.com/1cli-team/one-cli) and prepare the tools for your platform.

- [Windows x64](apps/desktop/README.md#windows-x64) requires Git, Rust stable MSVC, Visual Studio C++ desktop tools, Windows SDK, WebView2 and MinGW-w64 GCC for Go SQLite.
- [Linux (x64 / arm64)](apps/desktop/README.md#linux) requires Git, GCC, Rust stable, WebKitGTK / GTK3 development headers and `libsecret-1-dev`.
- [Android 10+](apps/android/README.md) requires SDK Platform 35 and Build-Tools 34.0.0. Set the SDK path in Android Studio or configure `ANDROID_HOME` for the `android` project in One.
- **Apple Silicon Mac** requires Rust stable, rustfmt, uv and Xcode command line tools. Install Xcode 26 or newer for macOS packaging.
- [iPhone and iOS Simulator](apps/ios/README.md) require Xcode on a Mac.

From the repository root, review `mise.toml` before trusting it. On a fresh checkout, install the pinned tools before downloading dependencies.

```sh
one mise trust ./mise.toml
one run toolchain
one run setup
```

| What you want to run | Command |
| --- | --- |
| Desktop development app on Mac, Windows, or Linux | `one run dev` |
| Windows installer in `apps/desktop/src-tauri/target/release/bundle/nsis/` | `one run package` on Windows |
| Linux `.deb` package in `apps/desktop/src-tauri/target/release/bundle/deb/` | `one run package` on Linux |
| Android debug APK in `apps/android/build/outputs/apk/debug/` | `one run android-build` |
| iOS Simulator build | `one run ios-build` on a Mac |

The first desktop build compiles MemoryH and, on macOS, llama.cpp. Development data lives in `~/.one-ide-test/`. To run on a physical iPhone, open `apps/ios/OneIDE.xcodeproj` in Xcode, select your development team, set a unique bundle identifier if needed, and run the OneIDE scheme on your device.

<details>
<summary>Build, check and package commands</summary>

| Command | Result |
| --- | --- |
| `one run check` | TypeScript, lint, formatting and Go vet |
| `one run smoke` | Ten workflows with an isolated desktop service, a controlled ACP peer and the Android transport on the JVM. Mise prepares JDK 17 and Gradle 8.9. No Android SDK required. |
| `one run build` | Desktop web assets and standalone Go service |
| `one run windows-server` | Windows x64 Go service with SQLite, cross-compiled with Zig on macOS |
| `one run windows-cli` | Prepare the checksum-verified Windows x64 One CLI and mise license on Windows or macOS |
| `one run android-check` | Android Lint |
| `one run android-package` | Unsigned release APK |
| `one run android-preview` | Installable, non-debuggable Android trial APK with a separate application ID |
| `one run windows-preview` | On Windows x64 with both toolchains, create an NSIS installer, Android trial APK and SHA256SUMS in `dist/<version>-<build>/windows-android/` |
| `one run release-preview` | DMG, unsigned IPA, simulator ZIP and checksums in `dist/<version>-<build>/preview/` |
| `one run release` | Local DMG and development-signed IPA for registered devices. Requires an Apple Development identity. |

On Apple Silicon and Windows x64, the default smoke task downloads and verifies [One CLI 0.1.28](https://github.com/1cli-team/one-cli/releases/tag/v0.1.28) on first use. The [Windows and Android workflow](.github/workflows/windows.yml) runs the same ten workflows on both runners. Windows uses the installed app and its bundled service, CLI and MemoryH. On Linux, the Android 15 emulator scans the QR code with One IDE Preview and reconnects after an offline restart. It also pairs the debug app under the same device name to check that each installation keeps its own permissions.

Both release commands produce local files. The preview DMG includes the same pinned CLI for Apple Silicon. Keep the development IPA private because it contains a provisioning profile.

</details>

[Detailed guide (简体中文)](docs/guide.zh-CN.md) · [Desktop](apps/desktop/README.md) · [iPhone](apps/ios/README.md) · [Local service](services/server/README.md)
