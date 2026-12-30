// Archive Release and upload to App Store Connect (TestFlight) using Xcode automatic signing.
import { execFileSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";

function developmentTeam() {
  if (process.env.DEVELOPMENT_TEAM) return process.env.DEVELOPMENT_TEAM;
  const identities = execFileSync("security", ["find-identity", "-v", "-p", "codesigning"], {
    encoding: "utf8",
  });
  const teams = new Set();
  for (const label of ["Apple Distribution", "Apple Development"]) {
    let pem = "";
    try {
      pem = execFileSync("security", ["find-certificate", "-a", "-c", label, "-p"], {
        encoding: "utf8",
      });
    } catch {
      continue;
    }
    for (const block of pem.match(/-----BEGIN CERTIFICATE-----[^-]+-----END CERTIFICATE-----/g) ??
      []) {
      const cert = new X509Certificate(block);
      if (!identities.includes(cert.fingerprint.replaceAll(":", ""))) continue;
      const team = cert.subject.match(/^OU=([A-Z0-9]{10})$/m)?.[1];
      if (team) teams.add(team);
    }
  }
  if (teams.size !== 1) {
    throw Error("请在 Xcode 登录付费 Apple 开发者账号，或通过 One 为 ios 设置 DEVELOPMENT_TEAM。");
  }
  return [...teams][0];
}

function authArgs() {
  const keyPath = process.env.ASC_KEY_PATH;
  const keyID = process.env.ASC_KEY_ID;
  const issuerID = process.env.ASC_ISSUER_ID;
  if (!keyPath && !keyID && !issuerID) return [];
  if (!keyPath || !keyID || !issuerID) {
    throw Error("使用 App Store Connect API 密钥时，需同时设置 ASC_KEY_PATH、ASC_KEY_ID 和 ASC_ISSUER_ID。");
  }
  return [
    "-authenticationKeyPath",
    keyPath,
    "-authenticationKeyID",
    keyID,
    "-authenticationKeyIssuerID",
    issuerID,
  ];
}

const team = developmentTeam();
if (!/^[A-Z0-9]{10}$/.test(team)) throw Error("开发团队标识无效");
const auth = authArgs();
const run = (cmd, args) => execFileSync(cmd, args, { stdio: "inherit" });

mkdirSync(".build", { recursive: true });
const output = mkdtempSync(".build/testflight-");
const archive = join(output, "OneIDE.xcarchive");
try {
  run("xcodebuild", [
    "-project",
    "OneIDE.xcodeproj",
    "-scheme",
    "OneIDE",
    "-configuration",
    "Release",
    "-destination",
    "generic/platform=iOS",
    "-derivedDataPath",
    ".build",
    "-archivePath",
    archive,
    "-allowProvisioningUpdates",
    ...auth,
    "DEVELOPMENT_TEAM=" + team,
    "archive",
  ]);
  const app = join(archive, "Products/Applications/OneIDE.app");
  if (!existsSync(join(app, "PrivacyInfo.xcprivacy"))) {
    throw Error("归档产物缺少 PrivacyInfo.xcprivacy");
  }
  run("xcodebuild", [
    "-exportArchive",
    "-archivePath",
    archive,
    "-exportPath",
    join(output, "upload"),
    "-exportOptionsPlist",
    "ExportOptions-TestFlight.plist",
    "-allowProvisioningUpdates",
    ...auth,
  ]);
  console.log("已上传至 App Store Connect（TestFlight），请在后台等待处理完成后开启测试。");
} finally {
  rmSync(output, { recursive: true, force: true });
}
