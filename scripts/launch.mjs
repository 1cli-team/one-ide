import { execFileSync } from "node:child_process";

if (process.platform === "darwin") {
  execFileSync("open", ["apps/desktop/src-tauri/target/release/bundle/macos/One IDE.app"], {
    stdio: "inherit",
  });
} else if (process.platform === "win32") {
  execFileSync("apps/desktop/src-tauri/target/release/one-ide.exe", [], { stdio: "inherit" });
} else {
  execFileSync("apps/desktop/src-tauri/target/release/one-ide", [], { stdio: "inherit" });
}
