import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { stageRelease } from "./release-files.mjs";

if (process.platform !== "win32" || process.arch !== "x64") {
  throw Error("The paired preview requires Windows x64");
}

const tauri = "apps/desktop/src-tauri";
const android = "apps/android/build/outputs/apk/preview";
const { productName, version } = JSON.parse(readFileSync(join(tauri, "tauri.conf.json"), "utf8"));
const apk = JSON.parse(readFileSync(join(android, "output-metadata.json"), "utf8"));
const [output] = apk.elements;
if (
  apk.applicationId !== "dev.onecli.ide.preview" ||
  apk.variantName !== "preview" ||
  apk.elements.length !== 1 ||
  output.outputFile !== "OneIDE-preview.apk" ||
  output.versionName !== version ||
  !Number.isSafeInteger(output.versionCode)
) {
  throw Error("Expected one Android preview APK matching desktop version " + version);
}

// The Android and Tauri builds share desktop/dist. Run them sequentially.
execFileSync(process.execPath, ["scripts/package.mjs"], { stdio: "inherit" });
const installer = productName + "_" + version + "_x64-setup.exe";
const build = version + "-" + output.versionCode;
const prefix = "One-IDE-" + build;
stageRelease(resolve("dist", build, "windows-android"), {
  [prefix + "-Windows-x64-setup.exe"]: join(tauri, "target/release/bundle/nsis", installer),
  [prefix + "-Android-preview.apk"]: join(android, output.outputFile),
});
