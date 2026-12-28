import { execFileSync } from "node:child_process";
import { releaseEnv } from "./release-env.mjs";

const bundles =
  process.platform === "win32"
    ? "nsis"
    : process.platform === "linux"
      ? "deb"
      : "app";
execFileSync(
  process.execPath,
  ["node_modules/@tauri-apps/cli/tauri.js", "build", "--bundles", bundles],
  { cwd: "apps/desktop", env: releaseEnv(), stdio: "inherit" },
);
