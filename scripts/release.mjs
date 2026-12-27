// Local development distribution only. Never upload or register a device.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync,
  symlinkSync, writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";

const run = (tool, ...args) => execFileSync(tool, args, { stdio: "inherit" });
const config = JSON.parse(readFileSync("apps/desktop/src-tauri/tauri.conf.json", "utf8"));
const version = config.version;
const build = config.bundle.macOS.bundleVersion;
const dest = resolve("dist", version + "-" + build);
const work = mkdtempSync(join(tmpdir(), "one-ide-release-"));
const stage = join(work, "mac");
const app = join(stage, "One IDE.app");
const ipa = "apps/ios/.build/OneIDE.ipa";
const phone = join(work, "Payload/OneIDE.app");
const macSource = "apps/desktop/src-tauri/target/release/bundle/macos/One IDE.app";

function verify(bundle, plist) {
  for (const [key, expected] of Object.entries({
    CFBundleShortVersionString: version, CFBundleVersion: build,
  })) {
    const value = execFileSync("plutil", ["-extract", key, "raw", "-o", "-", plist], {encoding:"utf8"});
    if (value.trim() !== expected) throw Error(bundle + " has mismatched " + key);
  }
  run("codesign", "--verify", "--strict", "--deep", bundle);
}

try {
  run("ditto", "-x", "-k", ipa, work);
  verify(phone, join(phone, "Info.plist"));

  mkdirSync(stage);
  run("ditto", macSource, app);
  const bin = join(app, "Contents/MacOS");
  for (const name of readdirSync(bin)) {
    if (name !== "one-ide") run("codesign", "--force", "--sign", "-", join(bin, name));
  }
  run("codesign", "--force", "--sign", "-", app);
  verify(app, join(app,"Contents/Info.plist"));
  symlinkSync("/Applications", join(stage, "Applications"));

  const prefix = "One-IDE-" + version + "-" + build;
  const dmgName = prefix + "-macOS-" + process.arch + ".dmg";
  const ipaName = prefix + "-iOS-dev.ipa";
  const dmg = join(work, dmgName);
  run("hdiutil", "create", "-quiet", "-volname", "One IDE " + version, "-srcfolder", stage, "-format", "UDZO", dmg);
  run("hdiutil", "verify", "-quiet", dmg);

  mkdirSync(dest, {recursive:true});
  copyFileSync(dmg, join(dest, dmgName));
  copyFileSync(ipa, join(dest, ipaName));
  const hashes = [dmgName, ipaName].map(name => {
    const digest = createHash("sha256").update(readFileSync(join(dest, name))).digest("hex");
    return digest + "  " + name;
  });
  writeFileSync(join(dest, "SHA256SUMS"), hashes.join("\n") + "\n");
  console.log("Local trial packages in " + dest);
} finally {
  rmSync(work, { recursive: true, force: true });
}
