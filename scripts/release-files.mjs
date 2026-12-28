import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Include only the named packages, never the rest of a build directory.
export function stageRelease(dest, files) {
  mkdirSync(dest, { recursive: true });
  const hashes = [];
  for (const [name, source] of Object.entries(files)) {
    const path = join(dest, name);
    copyFileSync(source, path);
    const digest = createHash("sha256").update(readFileSync(path)).digest("hex");
    hashes.push(digest + "  " + name);
  }
  writeFileSync(join(dest, "SHA256SUMS"), hashes.join("\n") + "\n");
  console.log("Local trial packages in " + dest);
}
