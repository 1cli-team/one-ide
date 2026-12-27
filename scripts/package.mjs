import { execFileSync } from "node:child_process";
import { releaseEnv } from "./release-env.mjs";

execFileSync("pnpm", ["exec", "tauri", "build", "--bundles", "app"], {
  cwd: "apps/desktop",
  env: releaseEnv(),
  stdio: "inherit",
});
