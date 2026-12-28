import { execFileSync } from "node:child_process";
import { releaseEnv } from "./release-env.mjs";

export function packageDesktop(config) {
  const bundle =
    process.platform === "win32" ? "nsis" : process.platform === "linux" ? "deb" : "app";
  const args = ["node_modules/@tauri-apps/cli/tauri.js", "build", "--bundles", bundle];
  if (config) args.push("--config", JSON.stringify(config));
  execFileSync(process.execPath, args, { cwd: "apps/desktop", env: releaseEnv(), stdio: "inherit" });
}

if (import.meta.main) packageDesktop();
