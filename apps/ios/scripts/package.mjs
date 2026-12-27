// Export locally with the signed-in Xcode account. Never upload or register devices.
import { execFileSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

function developmentTeam() {
  if (process.env.DEVELOPMENT_TEAM) return process.env.DEVELOPMENT_TEAM;
  const identities = execFileSync("security", ["find-identity", "-v", "-p", "codesigning"], { encoding: "utf8" });
  const pem = execFileSync("security", ["find-certificate", "-a", "-c", "Apple Development", "-p"], { encoding: "utf8" });
  const teams = new Set();
  for (const block of pem.match(/-----BEGIN CERTIFICATE-----[^-]+-----END CERTIFICATE-----/g) ?? []) {
    const cert = new X509Certificate(block);
    if (!identities.includes(cert.fingerprint.replaceAll(":", ""))) continue;
    const team = cert.subject.match(/^OU=([A-Z0-9]{10})$/m)?.[1];
    if (team) teams.add(team);
  }
  if (teams.size !== 1) throw Error("请在 Xcode 检查开发证书，或通过 One 为 ios 设置 DEVELOPMENT_TEAM。");
  return [...teams][0];
}

const team = developmentTeam();
if (!/^[A-Z0-9]{10}$/.test(team)) throw Error("开发团队标识无效");
const run = (cmd, args) => execFileSync(cmd, args, { stdio: "inherit" });
mkdirSync(".build", { recursive: true });
const output = mkdtempSync(".build/export-");
const archive = join(output, "OneIDE.xcarchive");
try {
  run("xcodebuild", [
    "-quiet", "-project", "OneIDE.xcodeproj", "-scheme", "OneIDE", "-configuration", "Release",
    "-destination", "generic/platform=iOS", "-derivedDataPath", ".build",
    "-archivePath", archive, "-allowProvisioningUpdates", "DEVELOPMENT_TEAM=" + team, "archive",
  ]);
  run("xcodebuild", [
    "-quiet", "-exportArchive", "-archivePath", archive,
    "-exportPath", join(output, "ipa"), "-exportOptionsPlist", "ExportOptions.plist", "-allowProvisioningUpdates",
  ]);
  const ipa = join(output, "ipa", readdirSync(join(output,"ipa")).find(file => file.endsWith(".ipa")));
  run("ditto", ["-x", "-k", ipa, join(output, "unpacked")]);
  run("codesign", ["--verify", "--strict", "--deep", join(output, "unpacked/Payload/OneIDE.app")]);
  copyFileSync(ipa, ".build/OneIDE.ipa");
  console.log("已导出 apps/ios/.build/OneIDE.ipa");
} finally {
  rmSync(output, {recursive:true,force:true});
}
