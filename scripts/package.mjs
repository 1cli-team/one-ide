import { execFileSync } from "node:child_process";
import { releaseEnv } from "./release-env.mjs";

const windows = process.platform === "win32";
execFileSync(
  process.execPath,
  ["node_modules/@tauri-apps/cli/tauri.js", "build", "--bundles", windows ? "nsis" : "app"],
  { cwd: "apps/desktop", env: releaseEnv(), stdio: "inherit" },
);
