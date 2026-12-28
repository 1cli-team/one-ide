import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import desktop from "../apps/desktop/src-tauri/tauri.conf.json" with { type: "json" };
import { packageDesktop } from "./package.mjs";
import { stageRelease } from "./release-files.mjs";

if (process.platform !== "win32" || process.arch !== "x64") {
  throw Error("The paired preview requires Windows x64");
}

const tauri = "apps/desktop/src-tauri";
const android = "apps/android/build/outputs/apk/preview";
const { version } = desktop;
const productName = desktop.productName + " Preview";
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

// Keep NSIS installation, process name, single-instance lock and WebView data
// separate from the regular desktop. Both packages use the same Tauri build.
packageDesktop({
  productName,
  mainBinaryName: "one-ide-preview",
  identifier: desktop.identifier + ".preview",
  app: { windows: desktop.app.windows.map((window) => ({ ...window, title: productName })) },
});
const installer = productName + "_" + version + "_x64-setup.exe";
const build = version + "-" + output.versionCode;
const prefix = "One-IDE-" + build;
stageRelease(resolve("dist", build, "windows-android"), {
  [prefix + "-Windows-x64-setup.exe"]: join(tauri, "target/release/bundle/nsis", installer),
  [prefix + "-Android-preview.apk"]: join(android, output.outputFile),
});
