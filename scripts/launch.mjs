import { execFileSync, spawn } from "node:child_process";

if (process.platform === "darwin") {
  execFileSync("open", ["apps/desktop/src-tauri/target/release/bundle/macos/One IDE.app"], {
    stdio: "inherit",
  });
} else {
  const bin =
    process.platform === "win32"
      ? "apps/desktop/src-tauri/target/release/one-ide.exe"
      : "apps/desktop/src-tauri/target/release/one-ide";
  spawn(bin, [], { detached: true, stdio: "ignore" }).unref();
}
