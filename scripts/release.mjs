// Prepare artifacts locally. Never upload or register a device.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync,
  symlinkSync, writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { homedir, tmpdir } from "node:os";

const run = (tool, ...args) => execFileSync(tool, args, { stdio: "inherit" });
const config = JSON.parse(readFileSync("apps/desktop/src-tauri/tauri.conf.json", "utf8"));
const version = config.version;
const build = config.bundle.macOS.bundleVersion;
const preview = process.argv.includes("--preview");
const dest = resolve("dist", version + "-" + build, preview ? "preview" : ".");
const work = mkdtempSync(join(tmpdir(), "one-ide-release-"));
const stage = join(work, "mac");
const app = join(stage, "One IDE.app");
const ipa = preview ? join(work, "unsigned.ipa") : "apps/ios/.build/OneIDE.ipa";
const phone = join(work, "Payload/OneIDE.app");
const macSource = "apps/desktop/src-tauri/target/release/bundle/macos/One IDE.app";

// A preview must not redistribute whichever local "one" happens to be on PATH.
function installPreviewCLI(bin) {
  if (process.platform !== "darwin" || process.arch !== "arm64") {
    throw Error("Preview packaging requires an Apple Silicon Mac");
  }
  const tag = "v0.1.28";
  const archive = join(work, "one-cli.tar.gz");
  run("curl", "-fsSL", "--retry", "3",
    `https://github.com/1cli-team/one-cli/releases/download/${tag}/one-cli_darwin_arm64.tar.gz`,
    "-o", archive);
  const digest = createHash("sha256").update(readFileSync(archive)).digest("hex");
  if (digest !== "188917fe7b6ce4de63a553d3ea93432b8c30f40a900cae3ee002fe271679a92f") {
    throw Error("One CLI archive checksum mismatch for " + tag);
  }
  run("tar", "-xzf", archive, "-C", work, "one", "third_party/mise/LICENSE");
  copyFileSync(join(work, "one"), join(bin, "one"));
  copyFileSync(join(work, "third_party/mise/LICENSE"), join(app, "Contents/Resources/licenses/mise.txt"));
}

function verify(bundle, plist, signed = true) {
  for (const [key, expected] of Object.entries({
    CFBundleShortVersionString: version, CFBundleVersion: build,
  })) {
    const value = execFileSync("plutil", ["-extract", key, "raw", "-o", "-", plist], {encoding:"utf8"});
    if (value.trim() !== expected) throw Error(bundle + " has mismatched " + key);
  }
  if (signed) run("codesign", "--verify", "--strict", "--deep", bundle);
  if (preview) {
    for (const file of readdirSync(bundle, { recursive: true, withFileTypes: true })) {
      if (!file.isFile()) continue;
      const data = readFileSync(join(file.parentPath, file.name));
      if (data.includes(homedir() + "/") || data.includes(resolve(".") + "/")) {
        throw Error("Local build path in preview file " + file.name);
      }
    }
  }
}

function packagePreview(prefix) {
  // Build a separate unsigned payload. Leave the developer's signed IPA untouched.
  run("ditto", "apps/ios/.build/Build/Products/Release-iphoneos/OneIDE.app", phone);
  if (existsSync(join(phone, "_CodeSignature")) || existsSync(join(phone, "embedded.mobileprovision"))) {
    throw Error("Expected an unsigned device app without a provisioning profile");
  }
  run("ditto", "-c", "-k", "--keepParent", "--norsrc", join(work, "Payload"), ipa);

  run("xcodebuild", "-quiet", "-project", "apps/ios/OneIDE.xcodeproj", "-scheme", "OneIDE",
    "-configuration", "Release", "-destination", "generic/platform=iOS Simulator",
    "-derivedDataPath", "apps/ios/.build", "build");
  const sim = "apps/ios/.build/Build/Products/Release-iphonesimulator/OneIDE.app";
  if (existsSync(join(sim, "embedded.mobileprovision"))) throw Error("Unexpected simulator profile");
  const archive = prefix + "-iOS-simulator.zip";
  run("ditto", "-c", "-k", "--keepParent", "--norsrc", sim, join(work, archive));
  const unpacked = join(work, "simulator");
  run("ditto", "-x", "-k", join(work, archive), unpacked);
  const simulator = join(unpacked, "OneIDE.app");
  verify(simulator, join(simulator, "Info.plist"));
  return archive;
}

try {
  const prefix = "One-IDE-" + version + "-" + build;
  const simulator = preview ? packagePreview(prefix) : null;
  const extracted = join(work, "device");
  run("ditto", "-x", "-k", ipa, extracted);
  const device = join(extracted, "Payload/OneIDE.app");
  verify(device, join(device, "Info.plist"), !preview);
  run("lipo", join(device, "OneIDE"), "-verify_arch", "arm64");

  mkdirSync(stage);
  run("ditto", macSource, app);
  const bin = join(app, "Contents/MacOS");
  if (preview) installPreviewCLI(bin);
  for (const name of readdirSync(bin)) {
    if (name !== "one-ide") run("codesign", "--force", "--sign", "-", join(bin, name));
  }
  run("codesign", "--force", "--sign", "-", app);
  verify(app, join(app,"Contents/Info.plist"));
  symlinkSync("/Applications", join(stage, "Applications"));

  const dmgName = prefix + "-macOS-" + process.arch + ".dmg";
  const ipaName = prefix + (preview ? "-iOS-unsigned.ipa" : "-iOS-dev.ipa");
  const dmg = join(work, dmgName);
  run("hdiutil", "create", "-quiet", "-volname", "One IDE " + version, "-srcfolder", stage, "-format", "UDZO", dmg);
  run("hdiutil", "verify", "-quiet", dmg);

  mkdirSync(dest, {recursive:true});
  copyFileSync(dmg, join(dest, dmgName));
  copyFileSync(ipa, join(dest, ipaName));
  const files = [dmgName, ipaName];
  if (simulator) {
    copyFileSync(join(work, simulator), join(dest, simulator));
    files.push(simulator);
  }
  const hashes = files.map(name => {
    const digest = createHash("sha256").update(readFileSync(join(dest, name))).digest("hex");
    return digest + "  " + name;
  });
  writeFileSync(join(dest, "SHA256SUMS"), hashes.join("\n") + "\n");
  console.log("Local trial packages in " + dest);
} finally {
  rmSync(work, { recursive: true, force: true });
}
