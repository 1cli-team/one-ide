import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync,
} from "node:fs";
import { dirname, join } from "node:path";
import release from "./one-cli.json" with { type: "json" };

const root = join(import.meta.dirname, "..");
export const windowsTarget = "x86_64-pc-windows-msvc";
// CI bootstraps One from the same verified archive that ships in the installer.
const { tag, archives } = release;

export function installOneCLI(platform, binary, license) {
  const { name, sha256, executable } = archives[platform];
  const cache = join(root, ".one", "one-cli", tag);
  mkdirSync(cache, { recursive: true });
  const archive = join(cache, name);
  const work = mkdtempSync(join(cache, "extract-"));
  const verified = path => createHash("sha256").update(readFileSync(path)).digest("hex") === sha256;
  try {
    if (!existsSync(archive) || !verified(archive)) {
      const download = join(work, name);
      execFileSync("curl", [
        "-fsSL", "--retry", "3",
        `https://github.com/1cli-team/one-cli/releases/download/${tag}/${name}`,
        "-o", download,
      ], { stdio: "inherit" });
      if (!verified(download)) throw Error("One CLI checksum mismatch for " + tag + "/" + name);
      renameSync(download, archive);
    }
    // Windows ships bsdtar with ZIP support. MinGW's GNU tar may precede it on PATH.
    const tar = process.platform === "win32" ? join(process.env.SystemRoot, "System32", "tar.exe") : "tar";
    execFileSync(tar, ["-xf", archive, "-C", work, executable, "third_party/mise/LICENSE"]);
    mkdirSync(dirname(binary), { recursive: true });
    mkdirSync(dirname(license), { recursive: true });
    copyFileSync(join(work, executable), binary);
    if (process.platform !== "win32") chmodSync(binary, 0o755);
    copyFileSync(join(work, "third_party/mise/LICENSE"), license);
    console.log("Installed One CLI " + tag + " (" + platform + ") and mise license");
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const target = process.argv[2] ?? windowsTarget;
  if (target !== windowsTarget) throw Error("Unsupported Windows target " + target);
  const bin = join(root, "apps/desktop/src-tauri/binaries");
  installOneCLI("windows-x64", join(bin, `one-${target}.exe`), join(bin, "mise.txt"));
}
