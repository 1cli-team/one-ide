import { execFileSync } from "node:child_process";
import { constants, copyFileSync, mkdirSync, statSync } from "node:fs";
import { delimiter, join } from "node:path";
import { installOneCLI, windowsTarget } from "./one-cli.mjs";

const root = join(import.meta.dirname, "..");
const server = join(root, "services/server");
const windows = process.platform === "win32";
const macos = process.platform === "darwin";
const linux = process.platform === "linux";
const ext = windows ? ".exe" : "";

// Tauri strips the target suffix when it installs the sidecars. The smoke
// workspace uses their installed names and the same pinned CLI as a preview.
export function stageSidecars(dir, target = "") {
  if (windows && (process.arch !== "x64" || (target && target !== windowsTarget))) {
    throw Error("One IDE requires Windows x64 with the MSVC toolchain");
  }
  const memory = [join(import.meta.dirname, "memoryh.mjs")];
  if (!target) memory.push("--core");
  execFileSync(process.execPath, memory, { stdio: "inherit" });
  mkdirSync(dir, { recursive: true });
  const binary = name => join(dir, name + (target ? "-" + target : "") + ext);
  const service = binary("one-ide-server");
  execFileSync("go", ["build", "-trimpath", "-o", service, "./cmd/server"], {
    cwd: server,
    env: { ...process.env, CGO_ENABLED: "1" },
    stdio: "inherit",
  });
  const linuxPlatform =
    linux && (process.arch === "x64" || process.arch === "arm64")
      ? `linux-${process.arch}`
      : null;
  if (windows || (!target && macos && process.arch === "arm64") || linuxPlatform) {
    installOneCLI(
      windows ? "windows-x64" : linuxPlatform ?? "darwin-arm64",
      binary("one"),
      join(dir, target ? "mise.txt" : "licenses/mise.txt"),
    );
  } else {
    const one = process.env.PATH.split(delimiter)
      .map(path => join(path, "one"))
      .find(path => statSync(path, { throwIfNoEntry: false })?.isFile());
    if (!one) throw Error("Install One CLI");
    if (target) console.log("cargo:rerun-if-changed=" + one);
    copyFileSync(one, binary("one"));
  }
  const workers = ["memoryh-mcp", "memoryh-migrate"];
  if (target && macos) workers.push("memoryh-ggml", "llama-server");
  for (const name of workers) {
    copyFileSync(join(server, "bin", name + ext), binary(name), constants.COPYFILE_FICLONE);
  }
  return service;
}

if (import.meta.main) {
  const target = process.argv[2];
  if (!target) throw Error("Missing Tauri target");
  stageSidecars(join(root, "apps/desktop/src-tauri/binaries"), target);
}
