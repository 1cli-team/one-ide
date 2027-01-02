// Run against a private desktop service and real One CLI. The disposable ACP
// peer holds a turn open so the busy/idle reminder boundary is reproducible.
import { execFileSync, execSync, spawn } from "node:child_process";
import { once } from "node:events";
import { createServer as httpsServer, request as https } from "node:https";
import { createServer } from "node:net";
import { createServer as httpServer } from "node:http";
import { X509Certificate, createHash, createPrivateKey, randomBytes } from "node:crypto";
import {
  appendFileSync,
  copyFileSync,
  mkdtempSync,
  mkdirSync,
  realpathSync,
  readFileSync,
  readdirSync,
  renameSync,
  statfsSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
  existsSync,
  rmSync,
} from "node:fs";
import { createInterface } from "node:readline";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import { stageSidecars } from "./sidecars.mjs";
import english from "../shared/en.json" with { type: "json" };
import desktop from "../apps/desktop/src-tauri/tauri.conf.json" with { type: "json" };
import { attachmentForm, streamForm } from "../apps/desktop/src/uploads.ts";

const previewName = "说明 + #1.txt";
let count = 0;
function passed(name) {
  console.log(`${++count}. ${name}`);
}

const windows = process.platform === "win32";
// One's Windows cmd.exe tasks cannot forward arbitrary command-line arguments.
const installed = process.env.ONE_IDE_SMOKE_INSTALL_DIR;
// Tauri is single-instance. Only a fresh hosted runner can safely own its window.
const showDesktop =
  windows && installed !== undefined && process.env.RUNNER_ENVIRONMENT === "github-hosted";
const work = realpathSync(mkdtempSync(join(tmpdir(), "one-ide-smoke-")));
// Only the disposable Linux runner owns an emulator. Never target a local phone.
const camera =
  process.platform === "linux" && process.env.RUNNER_ENVIRONMENT === "github-hosted"
    ? join(work, "camera.png")
    : undefined;
// The emulator routes to a disposable interface created by the workflow.
// All other runs, including local Linux, stay on loopback.
const phoneHost = camera ? "192.168.243.17" : "127.0.0.1";
function updatePhoneAddress(action) {
  assert.ok(camera, "Private test interface requires the hosted Android runner");
  execFileSync("sudo", ["-n", "ip", "address", action, phoneHost + "/32", "dev", "one-phone"]);
}
const profile = join(work, "User 测试");
const home = join(profile, showDesktop ? ".one-ide-preview" : ".one-ide-test");
const desktopEnv = {
  ...process.env,
  HOME: profile,
  USERPROFILE: profile,
  XDG_CONFIG_HOME: join(profile, ".config"),
  ONE_HOME: join(profile, ".one"),
};
let service, server, url, token, db, android;

const storageFullResponse = "电脑存储空间不足，无法保存附件。请在电脑上释放空间后重试。";
const storageFull = "上次保存时电脑空间不足。已保留所选附件，请确认空间足够后再保存。";
// Only the disposable installation job mounts an image. Operate exclusively
// on the new file-backed virtual disk (BusType 15) and its new partition.
async function withWindowsUploadLimit(dir, check) {
  assert.ok(showDesktop && process.env.GITHUB_ACTIONS === "true");
  const image = join(work, "uploads.vhdx");
  const script = join(work, "create-vhd.txt");
  assert.ok(!existsSync(image) && !/["\r\n]/.test(image));
  writeFileSync(script, `create vdisk file="${image}" maximum=64 type=expandable\r\n`, { flag: "wx" });
  execFileSync("diskpart.exe", ["/s", script]);
  const volume = (command) => execFileSync("powershell.exe", [
    "-NoProfile", "-NonInteractive", "-Command",
    "$ErrorActionPreference = 'Stop'; $image = Join-Path $PWD 'uploads.vhdx'; " + command,
  ], { cwd: work, encoding: "utf8" }).trim();
  try {
    const letter = volume(`
      $mounted = Mount-DiskImage -ImagePath $image -NoDriveLetter -PassThru
      if (!$mounted.Attached -or $mounted.ImagePath -ne $image -or !$mounted.Number) { throw 'Missing smoke VHD' }
      $disk = Get-Disk -Number $mounted.Number
      if ($disk.IsBoot -or $disk.IsSystem -or $disk.Size -ne 64MB -or
          $disk.CimInstanceProperties['BusType'].Value -ne 15 -or $disk.PartitionStyle -ne 'RAW') {
        throw 'Expected the new empty file-backed smoke disk'
      }
      $part = $disk | Initialize-Disk -PartitionStyle MBR -PassThru | New-Partition -UseMaximumSize -AssignDriveLetter
      $part | Format-Volume -FileSystem NTFS -Confirm:$false | Out-Null
      $part.DriveLetter
    `);
    assert.match(letter, /^[A-Z]$/);
    const root = letter + ":\\";
    const { blocks, bavail, bsize } = statfsSync(root);
    assert.ok(blocks * bsize <= 64 * 1024 * 1024 && bavail <= blocks && bavail * bsize > 1024 * 1024);
    const limited = join(root, "attachments");
    mkdirSync(limited);
    // Leave room for one complete replacement and part of the second.
    writeFileSync(join(root, "reserve"), Buffer.alloc(bavail * bsize - 384 * 1024, 1), { flag: "wx" });
    const backup = join(work, "original-attachments");
    renameSync(dir, backup);
    try {
      symlinkSync(limited, dir, "junction");
      try {
        await check(dir, 256 * 1024);
      } finally {
        unlinkSync(dir);
      }
    } finally {
      renameSync(backup, dir);
    }
  } finally {
    volume("if ((Get-DiskImage -ImagePath $image).Attached) { Dismount-DiskImage -ImagePath $image }");
  }
}

async function withLimitedAttachmentStorage(check) {
  const dir = join(home, "attachments");
  if (showDesktop) return withWindowsUploadLimit(dir, check);
  assert.ok(camera, "Attachment limit requires the hosted Android runner");
  mkdirSync(dir, { recursive: true });
  const options = "size=64k,mode=0700,nodev,nosuid,noexec,uid=" + process.getuid();
  execFileSync("sudo", ["-n", "mount", "-t", "tmpfs", "-o", options, "tmpfs", dir]);
  try {
    await check(dir, 32 * 1024);
  } finally {
    execFileSync("sudo", ["-n", "umount", dir]);
  }
}

// Use the app's real QR decoder and HTTP client even without an Android SDK.
// Only the PNG and workspace requests pass through stdin. The token stays in the JVM.
function prepareAndroid() {
  const dir = join(work, "phone");
  const src = join(dir, "src/main/java/dev/onecli/ide");
  mkdirSync(src, { recursive: true });
  for (const file of ["Desktop.java", "UploadBody.java"])
    copyFileSync(join("apps/android/src/main/java/dev/onecli/ide", file), join(src, file));
  copyFileSync("apps/android/transport.gradle", join(dir, "transport.gradle"));
  writeFileSync(join(dir, "settings.gradle"), "rootProject.name = 'phone'");
  writeFileSync(
    join(dir, "build.gradle"),
    `
    plugins { id 'application' }
    repositories { mavenCentral() }
    apply from: 'transport.gradle'
    // Android supplies org.json at runtime.
    dependencies { implementation 'com.vaadin.external.google:android-json:0.0.20131108.vaadin1' }
    application { mainClass = 'dev.onecli.ide.Phone' }
  `,
  );
  writeFileSync(
    join(src, "Phone.java"),
    `
    package dev.onecli.ide;
    import com.google.zxing.*;
    import com.google.zxing.common.GlobalHistogramBinarizer;
    import com.google.zxing.common.HybridBinarizer;
    import com.google.zxing.multi.qrcode.QRCodeMultiReader;
    import com.google.zxing.qrcode.QRCodeReader;
    import java.awt.Rectangle;
    import java.awt.Robot;
    import java.awt.image.BufferedImage;
    import java.io.*;
    import java.net.URLEncoder;
    import java.security.DigestOutputStream;
    import java.security.MessageDigest;
    import java.util.Base64;
    import java.util.HexFormat;
    import javax.imageio.ImageIO;
    import javax.net.ssl.SSLException;
    import org.json.JSONArray;
    import org.json.JSONObject;
    import static java.nio.charset.StandardCharsets.UTF_8;

    class Phone {
      static RGBLuminanceSource luminance(BufferedImage qr) {
        int w = qr.getWidth(), h = qr.getHeight();
        return new RGBLuminanceSource(w, h, qr.getRGB(0, 0, w, h, null, 0, w));
      }

      // Only for a single axis-aligned symbol, never for desktop screen captures.
      static String readSymbol(BufferedImage image) throws Exception {
        return new QRCodeReader().decode(new BinaryBitmap(new HybridBinarizer(luminance(image))),
            java.util.Map.of(DecodeHintType.PURE_BARCODE, true)).getText();
      }

      static JSONObject access(Desktop desktop) throws Exception {
        return new JSONObject(desktop.request("/state", null).getString("data")).getJSONObject("mobile");
      }

      static String listing(String root) {
        return "/projects/folders?expectedRoot=" + URLEncoder.encode(root, UTF_8);
      }

      static String browseShare(Desktop desktop, String child) throws Exception {
        var shared = access(desktop);
        if (shared.getBoolean("commands")) throw new AssertionError("Phone inherited command access");
        String root = shared.getString("root");
        if (root.isEmpty()) throw new AssertionError("Phone did not receive the shared folder");
        var folders = new JSONArray(desktop.request(listing(root), null).getString("data"));
        if (folders.length() != 1 || !child.equals(folders.getString(0)))
          throw new AssertionError("Phone could not browse the chosen Windows folder");
        return root;
      }

      static String readWindowCode(Robot screen, BufferedReader in, PrintWriter out, String port) throws Exception {
        return readWindowCode(screen, in, out, port, false);
      }

      static String readWindowCode(Robot screen, BufferedReader in, PrintWriter out, String port,
                                   boolean checkOnReturn) throws Exception {
        var thorough = java.util.Map.of(DecodeHintType.TRY_HARDER, true);
        for (int frame = 1; ; frame++) {
          String[] rect = in.readLine().split(" ");
          var bounds = new Rectangle(Integer.parseInt(rect[0]), Integer.parseInt(rect[1]),
                                     Integer.parseInt(rect[2]), Integer.parseInt(rect[3]));
          var pixels = luminance(screen.createScreenCapture(bounds));
          try {
            String code;
            // A stationary screen can repeat the same missed finder pattern.
            // Also exercise the alternate detector on the return to Phone,
            // where the exact invitation is already known from the first read.
            if (frame == 3 || (checkOnReturn && frame == 1)) {
              var image = new BinaryBitmap(new GlobalHistogramBinarizer(pixels));
              var matches = new QRCodeMultiReader().decodeMultiple(image, thorough);
              if (matches.length == 0) throw NotFoundException.getNotFoundInstance();
              if (matches.length != 1) throw new AssertionError("Ambiguous Windows pairing image");
              code = matches[0].getText();
              System.err.println("Windows resolved one QR from candidate finder patterns in frame " + frame);
            } else {
              var image = new BinaryBitmap(new HybridBinarizer(pixels));
              var reader = new QRCodeReader();
              code = (frame == 1 ? reader.decode(image) : reader.decode(image, thorough)).getText();
            }
            if (!code.startsWith("oneide:1:127.0.0.1:" + port + ":"))
              throw new AssertionError("Rendered code did not identify the temporary listener");
            if (frame > 1) System.err.println("Windows decoded the recaptured QR in frame " + frame);
            return code;
          } catch (NotFoundException missing) {
            // Report only aggregate contrast information, never pixels or a code.
            int dark = 0;
            for (byte value : pixels.getMatrix()) if ((value & 255) < 128) dark++;
            System.err.println("Windows QR not found in frame " + frame + " (" + bounds.width + "x" + bounds.height
                + ", " + (100 * dark / (bounds.width * bounds.height)) + "% dark)");
            if (frame == 3) throw missing;
            out.println("recapture");
          }
        }
      }

      static String unprivilegedPhoneID(Desktop desktop, JSONObject saved) throws Exception {
        var current = access(desktop);
        if (current.getBoolean("commands") || !current.getString("root").isEmpty())
          throw new AssertionError("Unexpected phone command or folder grant");
        String id = saved.getString("pairingRef");
        if (!current.getString("pairingRef").equals(id))
          throw new AssertionError("Saved Android pairing ID differs from the workspace");
        return id;
      }

      static void pairWhileAway(Robot screen, BufferedReader in, PrintWriter out, String port) throws Exception {
        String code = readWindowCode(screen, in, out, port);
        out.println("decoded");
        if (!"away".equals(in.readLine())) throw new EOFException("Expected another settings tab");
        var saved = Desktop.pair(code, "Android");
        var notifications = new java.util.concurrent.atomic.AtomicInteger();
        try (var phone = new Desktop(saved, source -> notifications.incrementAndGet())) {
          out.println(unprivilegedPhoneID(phone, saved));
          if (!"cancelled".equals(in.readLine())) throw new EOFException("Expected Windows cancellation");
          if (phone.request("/state", null).getInt("status") != 503 || notifications.get() != 0)
            throw new AssertionError("Cancellation changed the restricted phone's pairing");
          out.println("restricted");
          if (!"revoke".equals(in.readLine())) throw new EOFException("Expected Windows revocation");
          for (int i = 0; i < 40; i++) {
            int status = phone.request("/state", null).getInt("status");
            if (status == 401 && notifications.get() == 1) return;
            if (status != 503) throw new AssertionError("Unexpected phone status " + status);
            Thread.sleep(250);
          }
          throw new AssertionError("Phone paired on another tab still had access");
        }
      }

      // Keep this client alive across the desktop restart. Never emit the pixels,
      // invitation or token, even when the displayed codes disagree.
      static void scanWindow(String port, BufferedReader in, PrintWriter out) throws Exception {
        // Windows PowerShell's redirected StandardInput may start with a UTF-8 BOM.
        in.mark(1);
        if (in.read() != 0xfeff) in.reset();
        var screen = new Robot();
        var rejected = new java.util.HashSet<String>();
        for (String reason : java.util.List.of("cancelled", "expired", "closed")) {
          String previous = readWindowCode(screen, in, out, port);
          if (!rejected.add(previous)) throw new AssertionError("Windows reused a rejected code");
          out.println("decoded");
          if (!reason.equals(in.readLine())) throw new EOFException("Expected " + reason + " invitation");
          try {
            Desktop.pair(previous, "Android");
            throw new AssertionError("Windows accepted a " + reason + " invitation");
          } catch (Desktop.PairingRejected denied) {
            out.println("rejected");
          }
        }
        // Keep each receipt in the Android client until exit or natural expiry.
        for (String reason : java.util.List.of("left", "timed-out")) {
          String pending = readWindowCode(screen, in, out, port);
          if (!rejected.add(pending)) throw new AssertionError("Windows reused a rejected code");
          try (var pairing = Desktop.beginPairing(pending, "Android")) {
            out.println("submitted");
            if (!reason.equals(in.readLine())) throw new EOFException("Expected " + reason + " during confirmation");
            try {
              pairing.finish();
              throw new AssertionError("Windows accepted a late phone confirmation");
            } catch (Desktop.PairingRejected denied) {
              out.println("rejected");
            }
          }
        }
        String code = readWindowCode(screen, in, out, port);
        if (rejected.contains(code)) throw new AssertionError("Windows displayed a rejected code again");
        out.println("decoded");
        if (!code.equals(readWindowCode(screen, in, out, port, true)))
          throw new AssertionError("Switching settings tabs changed the invitation");
        out.println("unchanged");
        if (!code.equals(readWindowCode(screen, in, out, port)))
          throw new AssertionError("Enlarging the pairing code changed the invitation");
        JSONObject saved;
        try (var pairing = Desktop.beginPairing(code, "Android")) {
          out.println("submitted");
          if (!"returned".equals(in.readLine())) throw new EOFException("Expected return to Phone");
          saved = pairing.finish();
        }
        var revocations = new java.util.concurrent.atomic.AtomicInteger();
        try (var desktop = new Desktop(saved, source -> revocations.incrementAndGet())) {
          out.println(unprivilegedPhoneID(desktop, saved));
          pairWhileAway(screen, in, out, port);
          if (desktop.request("/state", null).getInt("status") != 200)
            throw new AssertionError("Revocation affected the previously scanned phone");
          out.println("retained");
          if (in.readLine() == null) throw new EOFException("Windows did not confirm the shared folder");
          String root = browseShare(desktop, "Project B");
          out.println(root);
          if (in.readLine() == null || desktop.request(listing(root), null).getInt("status") != 400)
            throw new AssertionError("Previous selection still worked after the Windows folder change");
          String selected = browseShare(desktop, "Phone files");
          var draft = new JSONObject().put("title", "phoneDraft").put("path", "Phone files")
              .put("expectedRoot", selected);
          var created = desktop.request("/projects/create", draft.toString());
          if (created.getInt("status") != 200)
            throw new AssertionError("Could not create a project in the Windows share");
          String project = new JSONObject(created.getString("data")).getString("id");
          out.println(selected);
          if (in.readLine() == null || !access(desktop).getString("root").isEmpty()
              || desktop.request(listing(selected), null).getInt("status") != 400)
            throw new AssertionError("Folder removal did not take effect on the paired phone");
          var tree = desktop.request("/projects/tree?project=" + project, null);
          if (tree.getInt("status") != 200) throw new AssertionError("Cannot read open Windows project");
          var files = new JSONArray(tree.getString("data"));
          boolean manifest = false;
          for (int i = 0; i < files.length(); i++)
            if ("one.manifest.toml".equals(files.getJSONObject(i).getString("name"))) manifest = true;
          if (!manifest)
            throw new AssertionError("Opened Windows project lost its manifest after folder removal");
          String query = "project=" + project + "&path=one.manifest.toml";
          byte[] contents;
          try (var file = desktop.openProjectFile(query, null)) {
            contents = file.body().bytes();
            if (file.code() != 200 || contents.length < 10)
              throw new AssertionError("Could not read the Windows project manifest");
          }
          try (var part = desktop.openProjectFile(query, "bytes=0-9")) {
            if (part.code() != 206 || !java.util.Arrays.equals(part.body().bytes(), java.util.Arrays.copyOf(contents, 10)))
              throw new AssertionError("Windows project file range did not match its preview");
          }
          out.println("removed");
          if (!"restricted".equals(in.readLine()) || desktop.request("/state", null).getInt("status") != 503)
            throw new AssertionError("Unreadable grant did not suspend the phone after folder removal");
          out.println("suspended");
          if (!"restored".equals(in.readLine())) throw new EOFException("Expected workspace restoration");
          unprivilegedPhoneID(desktop, saved);
          if (desktop.request(listing(selected), null).getInt("status") != 400
              || desktop.request("/projects/tasks?project=" + project, null).getInt("status") != 403)
            throw new AssertionError("Restoring the workspace also restored a folder or command access");
          try (var file = desktop.openProjectFile(query, null)) {
            if (file.code() != 200 || !java.util.Arrays.equals(contents, file.body().bytes()) || revocations.get() != 0)
              throw new AssertionError("Open project did not survive workspace restoration");
          }
          out.println("restored");
          // Let the download, not a workspace poll, observe the revocation first.
          for (int i = 0; i < 60; i++) {
            Thread.sleep(250);
            try (var download = desktop.openProjectFile(query + "&download=1", null)) {
              if (!java.util.Arrays.equals(contents, download.body().bytes()))
                throw new AssertionError("Windows download did not match the manifest");
            } catch (IOException denied) {
              if (revocations.get() != 1) throw denied;
              if (desktop.request("/state", null).getInt("status") != 401
                  || desktop.request("/projects/file?" + query, null).getInt("status") != 401
                  || revocations.get() != 1)
                throw new AssertionError("Expected one revocation for the download, workspace and preview");
              return;
            }
          }
          throw new AssertionError("Phone still had access after desktop revocation");
        }
      }

      public static void main(String[] args) throws Exception {
        ImageIO.setUseCache(false);
        var in = new BufferedReader(new InputStreamReader(System.in, UTF_8));
        var out = new PrintWriter(System.out, true, UTF_8);
        if (args.length == 2 && args[0].equals("--window")) {
          scanWindow(args[1], in, out);
          return;
        }
        String png = in.readLine();
        while (args.length > 0 && png != null && png.startsWith("frame:")) {
          // The Pixel 5 emulator rotates and crops imagefile input. The portrait
          // viewfinder covers the left 540 pixels of a 1280-pixel square.
          String[] frameInput = png.split(":", 3);
          var image = ImageIO.read(new ByteArrayInputStream(Base64.getDecoder().decode(frameInput[2])));
          var frame = new BufferedImage(1280, 1280, BufferedImage.TYPE_INT_ARGB);
          var g = frame.createGraphics();
          g.setColor(java.awt.Color.WHITE);
          g.fillRect(0, 0, frame.getWidth(), frame.getHeight());
          // The desktop PNG uses eight pixels per module, including the quiet zone.
          // Fill the camera crop with whole modules without clipping the symbol.
          int crop = 540;
          int modules = image.getWidth() / 8;
          int scale = switch (frameInput[1]) {
            case "fill" -> crop / modules;
            case "close" -> 7;
            case "normal", "partial" -> 6;
            default -> throw new IllegalArgumentException("Unexpected camera framing");
          };
          int size = modules * scale;
          int x = frameInput[1].equals("partial") ? -size / 2 : (crop - size) / 2;
          g.drawImage(image, x, (frame.getHeight() - size) / 2, size, size, null);
          g.dispose();
          if (frameInput[1].equals("fill")) {
            if (scale <= 6 || !readSymbol(frame.getSubimage(0, 0, crop, frame.getHeight())).equals(readSymbol(image)))
              throw new AssertionError("Expected the complete desktop invitation in the camera crop");
            System.err.println("Android verified the full desktop QR in the camera input at " + size + " of " + crop + " pixels");
          }
          ImageIO.write(frame, "png", new File(args[0]));
          out.println("ready");
          png = in.readLine();
        }
        if (png == null) return;
        var image = ImageIO.read(new ByteArrayInputStream(Base64.getDecoder().decode(png)));
        String code = readSymbol(image);
        String[] wrong = code.split(":");
        wrong[4] = (wrong[4].startsWith("A") ? "B" : "A") + wrong[4].substring(1);
        try {
          Desktop.pair(String.join(":", wrong), "Android");
          throw new AssertionError("Incorrect certificate accepted");
        } catch (SSLException expected) {}
        var saved = Desktop.pair(code, "Android");
        try (var desktop = new Desktop(saved)) {
          out.println(saved.getString("pairingRef"));
          for (String line; (line = in.readLine()) != null;) {
            var msg = new JSONObject(line);
            if (msg.has("type")) {
              var upload = new UploadBody(msg.getString("type"), body -> {
                out.println("pull");
                try { body.accept(in.readLine()); }
                catch (IOException failure) { body.accept(null); }
              });
              out.println(desktop.send(msg.getString("path"), upload));
              continue;
            }
            if (msg.has("attachment")) {
              try (var body = desktop.openAttachment(msg.getString("attachment"), msg.getBoolean("download"))) {
                var hash = MessageDigest.getInstance("SHA-256");
                body.byteStream().transferTo(new DigestOutputStream(OutputStream.nullOutputStream(), hash));
                out.println(new JSONObject().put("mime", body.contentType().toString())
                    .put("sha256", HexFormat.of().formatHex(hash.digest())));
              } catch (IOException unavailable) { out.println("null"); }
              continue;
            }
            try {
              out.println(desktop.request(msg.getString("path"), msg.optString("body", null)));
            } catch (java.net.ConnectException offline) { out.println("offline"); }
          }
        }
      }
    }
  `,
  );
  execSync("gradle --no-daemon --max-workers=2 --quiet installDist", {
    cwd: dir,
    stdio: "inherit",
  });
  android = spawn(
    "java",
    [
      "-Xmx128m",
      "-Djava.awt.headless=true",
      "-cp",
      "build/install/phone/lib/*",
      "dev.onecli.ide.Phone",
      ...(camera ? [camera] : []),
    ],
    {
      cwd: dir,
      stdio: ["pipe", "pipe", "inherit"],
    },
  );
  const replies = createInterface({ input: android.stdout })[Symbol.asyncIterator]();
  return async (line, chunks) => {
    android.stdin.write(line + "\n");
    let reply = await replies.next();
    while (reply.value === "pull") {
      const part = await chunks.next();
      android.stdin.write((part.done ? "" : part.value) + "\n");
      reply = await replies.next();
    }
    if (reply.done) throw Error("Android transport stopped unexpectedly");
    if (reply.value === "offline") throw Error("Desktop offline");
    return reply.value;
  };
}

function pairingLabel(device) {
  assert.match(device.pairingRef, /^[A-Z2-7]{8}$/);
  return english.messages["配对编号 %@"].replace("%@", device.pairingRef);
}

function hostedVersion() {
  const sha = process.env.GITHUB_SHA;
  assert.match(sha, /^[0-9a-f]{40}$/);
  return `v${desktop.version} (${sha.slice(0, 10)})`;
}

// Only the smoke workspace is affected. The listener cannot read this
// permission as a boolean, but the desktop can still reset or revoke it.
function makeCommandAccessUnreadable(id, expected) {
  const store = new DatabaseSync(join(home, "one-ide.db"));
  try {
    const change = store.prepare("UPDATE mobile_devices SET commands=2 WHERE id=? AND commands=?");
    assert.equal(change.run(id, expected).changes, 1);
  } finally {
    store.close();
  }
}

function smokeIdentity() {
  const storage = new DatabaseSync(join(home, "one-ide.db"), { readOnly: true });
  try {
    const { identity } = storage.prepare("SELECT identity FROM mobile_listener").get();
    return JSON.parse(Buffer.from(identity).toString());
  } finally {
    storage.close();
  }
}

async function pairFromCamera(exchange, lanAddress) {
  const sdk = process.env.ANDROID_HOME;
  const tools = join(sdk, "cmdline-tools/latest/bin");
  const image = "system-images;android-35;google_apis;x86_64";
  const avd = "OnePhone";
  // The SDK manager and emulator can resolve different user directories on Linux.
  const avdHome = join(work, "avd");
  mkdirSync(avdHome);
  const env = { ...process.env, ANDROID_AVD_HOME: avdHome };
  const appId = "dev.onecli.ide";
  const previewId = appId + ".preview";
  let pkg = previewId;
  const debugApk = "apps/android/build/outputs/apk/debug/OneIDE-debug.apk";
  const previewApk = "apps/android/build/outputs/apk/preview/OneIDE-preview.apk";
  assert.ok(
    existsSync(debugApk) && existsSync(previewApk),
    "Build both APKs before starting the emulator",
  );
  execFileSync(join(tools, "sdkmanager"), ["emulator", image], { stdio: "inherit" });
  execFileSync(
    join(tools, "avdmanager"),
    ["create", "avd", "-n", avd, "-k", image, "-d", "pixel_5"],
    {
      env,
      stdio: ["pipe", "inherit", "inherit"],
      input: "no\n",
    },
  );
  assert.ok(existsSync(join(avdHome, avd + ".ini")), "Missing emulator configuration");
  const bridge = join(sdk, "platform-tools/adb");
  const emulatorPort = "5554";
  const serial = "emulator-" + emulatorPort;
  const adb = (...args) =>
    execFileSync(bridge, ["-s", serial, ...args], {
      encoding: "utf8",
      timeout: 30_000,
    }).trim();
  const shell = (...args) => adb("shell", ...args);
  const privateUnreachable = "无法连接 %@。请核对电脑「设置 → 手机连接」中的地址和端口，检查两端网络和电脑防火墙。";
  const readControls = () =>
    shell(
      "rm -f /data/local/tmp/one.xml; uiautomator dump /data/local/tmp/one.xml >/dev/null; if [ -f /data/local/tmp/one.xml ]; then cat /data/local/tmp/one.xml; fi",
    );
  function controlBounds(node) {
    const bounds = node.match(/bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/);
    if (!bounds) return;
    const [, x, y, right, bottom] = bounds.map(Number);
    if (right > x && bottom > y) return { x, y, right, bottom, key: bounds[0] };
  }
  async function waitForControl(label, matches, { stable = false, stopWhen } = {}) {
    const deadline = Date.now() + 45_000;
    let tree = "";
    let previous;
    while (Date.now() < deadline) {
      tree = readControls();
      if (stopWhen?.(tree)) return null;
      let current;
      for (const [node] of tree.matchAll(/<node\b[^>]+>/g)) {
        if (!matches(node, tree)) continue;
        const bounds = controlBounds(node);
        if (!bounds) continue;
        const { x, y, right, bottom } = bounds;
        current = bounds.key;
        if (stable && current !== previous) break;
        return [String((x + right) >> 1), String((y + bottom) >> 1)];
      }
      previous = current;
      await sleep(500);
    }
    // Report only known UI labels, never the hierarchy or a pairing frame.
    const pickerControls = tree.matchAll(/resource-id="com\.(?:google\.)?android\.documentsui:id\/(\w+)"/g);
    const pickerIDs = new Set(Array.from(pickerControls, (match) => match[1]));
    if (pickerIDs.size) console.log("Android file picker controls:", ...pickerIDs);
    const visible = Object.values(english.messages).filter((text) =>
      tree.includes('="' + text + '"'),
    );
    // Recognize the formatted alert without printing its address or the UI tree.
    if (tree.includes(english.messages[privateUnreachable].replace("%@", lanAddress))) {
      visible.push("Private listener unreachable");
    }
    if (visible.includes(label)) {
      for (const [node] of tree.matchAll(/<node\b[^>]+>/g)) {
        if (!node.includes('="' + label + '"')) continue;
        const flags = node.match(/(?:enabled|clickable)="(?:true|false)"|bounds="\[\d+,\d+\]\[\d+,\d+\]"/g);
        console.log("Android control state:", label, flags?.join(" "));
      }
    }
    for (const marker of ["desktop-only.txt", "one.manifest.toml", "手机项目 + #1", "手机项目 + #2", "Phone file", "Desktop project"]) {
      if (tree.includes(marker)) visible.push(marker);
    }
    const { devices, inviting, running } = await request("/mobile");
    throw Error(
      `Android control missing: ${label}, devices=${devices.length}, inviting=${inviting}, running=${running}, UI=${visible.join(", ")}`,
    );
  }
  function control(key, clickable = false) {
    const label = english.messages[key];
    assert.ok(label, "Missing Android label: " + key);
    return appText(label, clickable);
  }
  function appLabel(label, clickable = false) {
    const xmlLabel = label
      .replaceAll("&", "&amp;")
      .replaceAll('"', "&quot;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;");
    return (node) =>
      node.includes('package="' + pkg + '"') &&
      node.includes('="' + xmlLabel + '"') &&
      (!clickable || (node.includes('clickable="true"') && node.includes('enabled="true"')));
  }
  function appText(label, clickable = false) {
    return waitForControl(label, appLabel(label, clickable));
  }
  function permissionButton(id) {
    return waitForControl(
      id,
      (node) =>
        /package="com\.(?:google\.)?android\.permissioncontroller"/.test(node) &&
        node.includes(":id/" + id + '"'),
    );
  }
  const tap = (point) => shell("input", "tap", ...point);
  const back = () => shell("input", "keyevent", "KEYCODE_BACK");
  function focusedWindow() {
    // Keep raw dumpsys output, including component names, out of the log.
    const focus = shell("dumpsys window | grep -F mCurrentFocus= || true");
    if (focus.includes(pkg + "/") && focus.includes(".MainActivity")) return "main";
    if (focus.includes(pkg + "/") && focus.includes("CaptureActivity")) return "scanner";
    if (focus.includes("launcher")) return "launcher";
    return "other or transitioning";
  }
  const waitForHome = (label = "Android home") =>
    waitForControl(label, (node, tree) =>
      node.includes("launcher") && !tree.includes('package="' + pkg + '"'),
    );
  async function backgroundApp() {
    shell("input", "keyevent", "KEYCODE_HOME");
    await waitForHome();
  }
  const start = () => shell("am", "start", "-W", "-n", pkg + "/" + appId + ".MainActivity");
  const resumeApp = () =>
    shell("am", "start", "-W", "--activity-single-top", "-n", pkg + "/" + appId + ".MainActivity");
  async function showInvitation(png, framing = "normal") {
    png ??= (await request("/mobile/invite", {})).png;
    assert.equal(await exchange("frame:" + framing + ":" + png), "ready");
    return png;
  }
  const cameraDenied = "未获相机权限。请粘贴配对信息，或在系统设置中允许相机访问。";
  const invalidInvitation = "配对信息已失效，请使用电脑上的最新配对码或重新生成。";
  const provisionalID = "ABCDEFG2";
  const pairingPending = english.messages["正在等待电脑回复。按返回键后，配对会在后台继续。"];
  // The virtual camera only loads its static frame when the scanner opens.
  // Don't send Back during a window transition or once pairing has started.
  const scanPrompt = english.messages["将电脑上的二维码放入框内，放不下就把手机拿远些。"];
  function stalledViewfinder() {
    let since;
    return (tree) => {
      if (!tree.includes(scanPrompt) || tree.includes(pairingPending)) {
        since = undefined;
        return false;
      }
      since ??= Date.now();
      return Date.now() - since >= 10_000 && focusedWindow() === "scanner";
    };
  }
  function readyToRescan() {
    const scan = english.messages["扫码连接电脑"];
    const enabled = appLabel(scan, true);
    return waitForControl(
      scan,
      (node, tree) =>
        enabled(node) &&
        !tree.includes(pairingPending) &&
        !tree.includes(english.messages[cameraDenied]) &&
        !tree.includes(english.messages[invalidInvitation]),
      { stable: true },
    );
  }
  async function openScanner({ allowCamera = false, partial = false } = {}) {
    tap(await control("扫码连接电脑"));
    if (allowCamera) {
      tap(await permissionButton("permission_allow_foreground_only_button"));
      console.log("Allowed camera access while using the Android app");
    }
    const stalled = stalledViewfinder();
    const deadline = Date.now() + 25_000;
    while (Date.now() < deadline) {
      await sleep(600);
      const tree = readControls();
      if (tree && !tree.includes(scanPrompt) && !partial) return false;
      if (stalled(tree)) return true;
    }
    return false;
  }
  async function scanInvitation(png, options) {
    if (!(await openScanner(options))) return;
    back();
    const retry = await readyToRescan();
    await showInvitation(png, "close");
    console.log("Android emulator moved closer to the same QR after a stalled viewfinder");
    tap(retry);
  }
  async function changeWhileFraming(change) {
    // Keep the original PNG. The AVD must reopen its camera to see a new frame.
    const original = await showInvitation(undefined, "partial");
    assert.ok(await openScanner({ partial: true }), "Expected the phone to still be framing the QR");
    const before = await request("/mobile");
    assert.ok(before.running && before.inviting && before.devices.length === 0);
    const result = await change();
    assert.equal(focusedWindow(), "scanner", "Scanner lost focus during the desktop change");
    back();
    await readyToRescan();
    return { original, result };
  }
  async function checkUnreachable(message, address) {
    const label = english.messages[message].replace("%@", address);
    await waitForControl("unreachable desktop address", (node) =>
      node.includes('package="' + pkg + '"') && node.includes('="' + label + '"'),
    );
    assert.equal((await request("/mobile")).devices.length, 0);
  }
  async function checkPairingReplies(expiredImage) {
    // Only the disposable emulator uses this peer. Leave the expired QR unchanged
    // and discard request bodies. The actual desktop handles the next fresh scan.
    await request("/mobile/stop", {});
    const [cert, key] = smokeIdentity();
    const calls = [];
    const scan = appLabel(english.messages["扫码连接电脑"], true);
    function unpairedScreen(expired) {
      return waitForControl(
        expired ? "rejected receipt with Scan enabled" : "fresh pairing screen without a saved connection",
        (node, tree) =>
          scan(node) &&
          controlEnabled(tree, english.messages["粘贴配对信息"], true) &&
          tree.includes(english.messages[invalidInvitation]) === expired &&
          !tree.includes(provisionalID) &&
          !tree.includes(lanAddress) &&
          !tree.includes(pairingPending) &&
          !tree.includes(english.messages["重试连接"]) &&
          !tree.includes(english.messages["已配对的电脑"]) &&
          !tree.includes(english.messages["访问已撤销，请移除此电脑并重新配对。"]) &&
          !tree.includes(english.messages["无法访问保存的连接，请重新配对。"]),
        { stable: true },
      );
    }
    let outcome = "drop-reply";
    const peer = httpsServer({
      cert: new X509Certificate(Buffer.from(cert, "base64")).toString(),
      key: createPrivateKey({ key: Buffer.from(key, "base64"), format: "der", type: "sec1" })
        .export({ format: "pem", type: "sec1" }),
      minVersion: "TLSv1.3",
    }, (req, res) => {
      req.once("end", () => {
        const pairing = req.url === "/pair" || req.url === "/pair/confirm";
        calls.push(pairing ? req.method + " " + req.url : "unexpected request");
        if (outcome !== "drop-reply" && req.url === "/pair") {
          res.writeHead(202, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ token: randomBytes(32).toString("hex"), pairingRef: provisionalID }));
        } else if (outcome === "reject-confirmation" && req.url === "/pair/confirm") {
          res.writeHead(401).end();
        } else {
          res.destroy();
        }
      });
      req.resume();
    });
    peer.listen(Number(lanAddress.split(":")[1]), phoneHost);
    await once(peer, "listening");
    try {
      await scanInvitation(await showInvitation(expiredImage));
      await control("未收到配对结果。请检查网络，在电脑上生成新码后重试。");
      await control("扫码连接电脑", true);
      assert.deepEqual(calls, ["POST /pair"]);
      outcome = "drop-confirmation";
      await scanInvitation(await showInvitation(expiredImage));
      await appText(english.messages["手机未完成配对。若电脑上出现配对编号 %@，请先撤销该编号，再用新码重试。"].replace("%@", provisionalID));
      await control("扫码连接电脑", true);
      const handshake = ["POST /pair", "POST /pair/confirm"];
      assert.deepEqual(calls, ["POST /pair", ...handshake]);
      console.log("Android prompted for a new QR on lost reply and showed the receipt ID on lost confirmation without replay");

      outcome = "reject-confirmation";
      await scanInvitation(await showInvitation(expiredImage));
      await unpairedScreen(true);
      assert.deepEqual(calls, ["POST /pair", ...handshake, ...handshake]);
      console.log("Android handled confirmation 401 with a fresh-code prompt, no provisional ID and no automatic retry");

      // Keep the peer listening through the restart so a replay or workspace request is observable.
      const before = shell("pidof", pkg);
      await withPhoneOffline(async () => {
        shell("am", "force-stop", pkg);
        start();
        await unpairedScreen(false);
        assert.notEqual(shell("pidof", pkg), before, "Expected a new preview process");
        assert.equal(shell("settings", "get", "global", "airplane_mode_on"), "1");
        console.log("Android cold-started offline after confirmation 401 with Scan and Paste enabled and no saved computer");
      });
      assert.equal(shell("settings", "get", "global", "airplane_mode_on"), "0");
      await sleep(4500); // Allow a full foreground sync interval after connectivity returns.
      await unpairedScreen(false);
      assert.deepEqual(calls, ["POST /pair", ...handshake, ...handshake]);
      console.log("Android stayed unpaired after reconnect without replaying the receipt or requesting a workspace");
    } finally {
      const closed = once(peer, "close");
      peer.close();
      peer.closeAllConnections();
      await closed;
    }
    await request("/mobile/start", { path: lanAddress });
  }
  const appName = () => (pkg === previewId ? "One IDE Preview" : "One IDE");
  async function checkPairingID(device) {
    const label = pairingLabel(device);
    await waitForControl(
      "matching pairing ID",
      (node) => node.includes('package="' + pkg + '"') && node.includes('="' + label + '"'),
    );
  }
  async function checkSavedComputer(device, address) {
    await checkPairingID(device);
    await waitForControl(
      "saved desktop address",
      (node) => node.includes('package="' + pkg + '"') && node.includes("https://" + address),
    );
  }
  async function openPhoneAccess(device) {
    tap(await control("设置"));
    await appText(appName() + " " + hostedVersion());
    await checkPairingID(device);
  }
  async function waitForNewDevice(existing) {
    // Check the desktop before resuming the phone. Reopening must not be
    // required to submit an invitation or to finish the desktop pairing.
    const { devices, address } = await waitFor((s) => !s.inviting && !s.confirming, "/mobile");
    assert.equal(devices.length, existing ? 2 : 1);
    const device = devices.find((d) => d.id !== existing?.id);
    if (existing) {
      assert.ok(devices.some((d) => d.id === existing.id));
      assert.notEqual(device.pairingRef, existing.pairingRef);
    }
    assert.equal(device.name, "Android");
    assert.equal(device.root, "");
    assert.equal(device.commands, 0);
    return { device, devices, address };
  }
  async function checkNewPairing({ existing, background = false } = {}) {
    const { device, devices, address } = await waitForNewDevice(existing);
    if (background) resumeApp();
    await control("设置");
    // Verify the identity on the welcome page before looking in settings.
    await appText(appName());
    await appText(hostedVersion());
    await checkPairingID(device);
    await openPhoneAccess(device);
    await control("未授权项目目录");
    await control("未授权运行命令和查看日志");
    if (background) {
      shell("am", "force-stop", pkg);
      start();
      await waitingForFolder();
      await checkPairingID(device);
      const restored = await request("/mobile");
      assert.equal(restored.inviting, false);
      const ids = (list) => list.map((d) => d.id).sort();
      assert.deepEqual(ids(restored.devices), ids(devices));
    }
    return { device, address };
  }
  async function restartRevokedOffline(device, address) {
    shell("am", "force-stop", pkg);
    await request("/mobile/stop", {});
    start();
    await control("访问已撤销，请移除此电脑并重新配对。");
    await checkSavedComputer(device, address);
  }
  async function removeRevokedComputer() {
    tap(await control("移除此电脑", true));
    await control("电脑已撤销访问。移除本机保存的连接后即可重新配对。");
    tap(await control("移除此电脑", true));
    await control("扫码连接电脑");
  }
  const waitingForFolder = () => control("请在电脑的「设置 → 手机连接」中为这台手机选择项目目录。");
  async function checkWelcomeFolder(device, root) {
    await checkPairingID(device);
    await appText(root);
    await control("打开项目", true);
    await control("新建项目", true);
    console.log("Android confirmed enabled Open and New project buttons for the current shared folder");
  }
  async function checkNarrowWelcome(device, root) {
    // Change only the disposable AVD and restore it before any further scans.
    const original = shell("wm", "size");
    const size = original.match(/^Physical size: (\d+)x(\d+)$/);
    const density = shell("wm", "density").match(/^Physical density: (\d+)$/);
    assert.ok(size && density, "Expected the original emulator size and density");
    const width = Math.round(280 * Number(density[1]) / 160);
    assert.ok(width < Number(size[1]));
    try {
      shell("wm", "size", width + "x" + size[2]);
      assert.ok(shell("wm", "size").includes("Override size: " + width + "x" + size[2]));
      await checkWelcomeFolder(device, root);
      const isOpen = appLabel(english.messages["打开项目"], true);
      const isNew = appLabel(english.messages["新建项目"], true);
      const open = await waitForControl(
        "two separate rows of project buttons on the narrow welcome screen",
        (node, tree) => {
          if (!isOpen(node)) return false;
          const create = [...tree.matchAll(/<node\b[^>]+>/g)].find(([item]) => isNew(item))?.[0];
          if (!create) return false;
          const first = controlBounds(create);
          const second = controlBounds(node);
          return first && second && first.bottom <= second.y &&
            [first, second].every((box) => box.x > 0 && box.right < width);
        },
        { stable: true },
      );
      tap(open);
      await control("选择此目录", true);
      await appText(root);
      back();
      await control("打开项目", true);
    } finally {
      shell("wm", "size", "reset");
    }
    assert.equal(shell("wm", "size"), original);
    console.log("Android wrapped project actions at 280dp, opened the shared folder picker and restored the display");
  }
  async function checkGrantedFolder(root) {
    await control("已允许运行命令和查看日志");
    await waitForControl(
      "granted project folder",
      (node) => node.includes('package="' + pkg + '"') && node.includes(root),
    );
  }
  // Isolate only the disposable emulator and the runner's temporary adapter.
  async function withPhoneOffline(check) {
    shell("cmd", "connectivity", "airplane-mode", "enable");
    updatePhoneAddress("del");
    try {
      await check();
    } finally {
      updatePhoneAddress("add");
      shell("cmd", "connectivity", "airplane-mode", "disable");
    }
  }
  async function whileDisconnected(check) {
    await withPhoneOffline(async () => {
      await assert.rejects(request("/mobile/invite", {}));
      const offline = await request("/mobile");
      assert.equal(offline.address, lanAddress);
      assert.ok(!offline.hosts.includes(phoneHost) && !offline.adapters[phoneHost]);
      assert.ok(offline.retrying && !offline.running && !offline.inviting);
      await check();
    });
    const online = await waitFor((s) => s.running, "/mobile");
    assert.equal(online.address, lanAddress);
    assert.deepEqual(online.adapters[phoneHost], ["one-phone"]);
    assert.ok(!online.inviting && !online.retrying);
    return online;
  }
  // Pause only the disposable desktop while observing the phone before a reply.
  async function delayDesktop(check, safetyMs = 12_000) {
    const desktop = server;
    assert.ok(desktop.kill("SIGSTOP"));
    let resumed = false;
    const resume = () => {
      if (!resumed) desktop.kill("SIGCONT");
      resumed = true;
    };
    const safety = setTimeout(resume, safetyMs);
    try {
      const result = await check();
      assert.ok(!resumed, "Desktop resumed before the pending action was observed");
      return result;
    } finally {
      clearTimeout(safety);
      resume();
    }
  }
  function controlEnabled(tree, label, enabled) {
    return [...tree.matchAll(/<node\b[^>]+>/g)].some(
      ([item]) => item.includes('="' + label + '"') && item.includes('enabled="' + enabled + '"'),
    );
  }
  const checkingAccess = english.messages["正在核对目录和命令权限…"];
  const offlineAccess = english.messages["连接中断，重连后将重新核对目录和命令权限。"];
  async function checkPendingAccess(root, { checking = false, draft } = {}) {
    const notice = checking ? checkingAccess : offlineAccess;
    await waitForControl(
      checking ? "checking folder and command access" : "offline folder and command access",
      (node, tree) =>
        node.includes('package="' + pkg + '"') &&
        node.includes('="' + notice + '"') &&
        (!draft || (tree.includes(draft) &&
          controlEnabled(tree, english.messages["创建项目"], false) &&
          controlEnabled(tree, english.messages["选择目录"], false))) &&
        !tree.includes(root) &&
        !tree.includes('="' + english.messages["已允许运行命令和查看日志"] + '"') &&
        !tree.includes('="' + english.messages["打开项目"] + '"'),
    );
  }

  function waitForEntry(state) {
    // Observe the form without reading or logging the password.
    return waitForControl(
      "manual pairing " + state,
      (node, tree) =>
        node.includes('package="' + pkg + '"') &&
        node.includes('password="true"') &&
        node.includes('enabled="true"') &&
        controlEnabled(tree, english.messages["连接电脑"], state === "ready") &&
        tree.includes(english.messages[invalidInvitation]) === (state === "expired"),
      { stable: state !== "ready" },
    );
  }

  async function openManualPairing() {
    await control("扫码连接电脑");
    tap(await control("粘贴配对信息"));
    return waitForEntry("empty");
  }

  // Keep the invitation out of adb arguments, logs and the Android clipboard.
  async function enterInvitation(field, code) {
    assert.equal(pkg, appId, "Only the debug app accepts automated text entry");
    tap(field);
    const pid = shell("pidof", "-s", pkg);
    assert.match(pid, /^\d+$/);
    const local = adb("forward", "tcp:0", "localabstract:webview_devtools_remote_" + pid);
    try {
      const host = "127.0.0.1:" + local;
      const signal = AbortSignal.timeout(10_000);
      const response = await fetch("http://" + host + "/json/list", { signal, redirect: "error" });
      const pages = await response.json();
      const page = pages.find((p) => p.url === "https://appassets.androidplatform.net/index.html");
      assert.ok(page?.id, "Missing the debug APK's local WebView");
      const socket = new WebSocket("ws://" + host + "/devtools/page/" + page.id);
      try {
        await once(socket, "open", { signal });
        const reply = once(socket, "message", { signal });
        socket.send(JSON.stringify({ id: 1, method: "Input.insertText", params: { text: code } }));
        const [event] = await reply;
        assert.ok(JSON.parse(event.data).result, "Could not fill the pairing field");
      } finally {
        socket.close();
      }
    } finally {
      adb("forward", "--remove", "tcp:" + local);
    }
    await waitForEntry("ready");
  }

  async function submitPairing({ scanButton, background = false, stopWhen }) {
    const returningFromCamera = background && !!scanButton;
    // Camera startup, two stable WebView observations and the launcher can
    // exceed the snapshot timeout. Pairing is a write with a 120s read timeout.
    const started = Date.now();
    const submitted = await delayDesktop(async () => {
      if (scanButton) tap(scanButton);
      else shell("input", "keyevent", "KEYCODE_ENTER");
      const otherMethod = english.messages[scanButton ? "粘贴配对信息" : "返回扫码"];
      // The scanner and the WebView belong to the same package. Wait until
      // the main window owns input before sending a single Back after a scan.
      const pending = await waitForControl(
        returningFromCamera ? "pending pairing in the focused main window" : "submitted pairing with a locked device name",
        (node, tree) =>
          node.includes('package="' + pkg + '"') &&
          node.includes('class="android.widget.EditText"') &&
          node.includes('text="Android"') &&
          node.includes('enabled="false"') &&
          tree.includes(pairingPending) &&
          controlEnabled(tree, otherMethod, false) &&
          (!returningFromCamera || focusedWindow() === "main"),
        { stable: returningFromCamera, stopWhen },
      );
      if (!pending) {
        back();
        return false;
      }
      if (returningFromCamera) console.log("Android confirmed main window focus and stable pairing controls before Back");
      if (background) {
        back();
        await waitForHome("Android home after Back (initial focus: " + focusedWindow() + ")");
      }
      return true;
    }, scanButton ? 30_000 : undefined);
    if (returningFromCamera && submitted)
      console.log("Android reached the launcher before the desktop resumed in %d ms", Date.now() - started);
    return submitted;
  }

  async function scanWithDelayedReply(png, { background = true, cancelOnPhone = false } = {}) {
    assert.ok(png, "Expected the current pairing image");
    const initial = await request("/mobile");
    if (cancelOnPhone) assert.ok(initial.inviting && initial.devices.length === 0);
    // After cancelling a partial scan, try the whole code at the closest
    // distance. If already recognized, don't scan again just to exercise Back.
    const frames = cancelOnPhone ? ["partial", "fill", "normal"] : ["close", "normal"];
    let button = await control("扫码连接电脑");
    for (const framing of frames) {
      await showInvitation(png, framing);
      const submitted = await submitPairing({
        scanButton: button,
        background,
        stopWhen: framing === "normal" ? undefined : stalledViewfinder(),
      });
      if (submitted) {
        assert.notEqual(framing, "partial", "Expected Back to cancel the partial scan");
        if (cancelOnPhone) console.log(framing === "fill"
          ? "Android read the full-size QR without a framing retry"
          : "Android read the same QR after stepping back from the full-size frame");
        return;
      }
      button = await readyToRescan();
      const current = await request("/mobile");
      assert.ok(current.running && current.inviting === initial.inviting, "Invitation changed during framing");
      assert.ok(
        current.devices.length === initial.devices.length &&
          current.devices.every((d) => initial.devices.some((original) => original.id === d.id)),
        "Device list changed during framing",
      );
      console.log(framing === "partial"
        ? "Android cancelled the partial scan on the phone with the invitation and device list unchanged"
        : "Android stepped back from a stalled full QR with the invitation and device list unchanged");
    }
    throw Error("Android did not submit the scanned invitation");
  }

  adb("start-server");
  assert.ok(!adb("devices").includes(serial), "Emulator port already in use");
  // Give the emulator a valid image path at startup. The virtual camera
  // loads the frame when the app opens it after permission is granted.
  copyFileSync("apps/desktop/src-tauri/icons/icon.png", camera);
  const emulator = spawn(
    join(sdk, "emulator/emulator"),
    [
      "-avd",
      avd,
      "-port",
      emulatorPort,
      "-no-window",
      "-no-audio",
      "-no-snapshot",
      "-no-boot-anim",
      "-no-metrics",
      "-partition-size",
      "2048",
      "-gpu",
      "swiftshader",
      "-camera-back",
      "imagefile:" + camera,
    ],
    { env, stdio: ["ignore", "inherit", "inherit"] },
  );
  try {
    const deadline = Date.now() + 90_000;
    while (Date.now() < deadline) {
      if (emulator.exitCode !== null || emulator.signalCode)
        throw Error(
          "Emulator exited during startup: " + (emulator.signalCode ?? emulator.exitCode),
        );
      if (
        adb("devices").includes(serial + "\tdevice") &&
        shell("getprop", "sys.boot_completed") === "1"
      )
        break;
      await sleep(1000);
    }
    assert.equal(shell("getprop", "sys.boot_completed"), "1", "Android did not boot");
    // Keep the disposable emulator awake while the two-minute invitation expires.
    shell("svc", "power", "stayon", "true");
    adb("install", previewApk);
    const flags = shell("dumpsys", "package", pkg).match(/pkgFlags=\[([^\]]*)\]/);
    assert.ok(flags && !flags[1].includes("DEBUGGABLE"), "Expected a non-debuggable preview");
    console.log("Android emulator booted and non-debuggable preview APK installed");
    start();
    await appText("One IDE Preview");
    await appText(hostedVersion());
    console.log("Android preview showed the installed version and checkout revision before scanning");
    // Keep boot, installation and version checks outside the two-minute invitation.
    const loopbackImage = await showInvitation();
    tap(await control("扫码连接电脑"));
    tap(await permissionButton("permission_deny_button"));
    await control(cameraDenied);
    tap(await control("粘贴配对信息"));
    await control("返回扫码");
    back();
    await control("扫码连接电脑");
    const pending = await request("/mobile");
    assert.ok(pending.inviting && pending.devices.length === 0, "Expected unused invitation");
    console.log("Camera denial kept the invitation and manual pairing available");
    await scanInvitation(loopbackImage, { allowCamera: true });
    // A desktop loopback invitation points back to the phone without port forwarding.
    await checkUnreachable(
      "无法连接 %@。此地址指向手机本机。请在电脑「设置 → 手机连接」中改选与手机同网的地址，重新生成配对码。",
      pending.address,
    );
    assert.ok((await request("/mobile")).inviting, "Phone reached the desktop loopback listener");
    console.log("Android identified the unreachable loopback address and suggested another adapter");
    // The user switches to the LAN adapter, but the desktop stops before the scan.
    await request("/mobile/stop", {});
    await request("/mobile/start", { path: lanAddress });
    const stoppedImage = await showInvitation();
    await request("/mobile/stop", {});
    await scanInvitation(stoppedImage);
    await checkUnreachable(privateUnreachable, lanAddress);
    console.log("Android showed the unreachable private address and port before pairing");
    await request("/mobile/start", { path: lanAddress });
    const { original: cancelledImage } = await changeWhileFraming(() => request("/mobile/cancel", {}));
    const inactive = await request("/mobile");
    assert.ok(inactive.running && !inactive.inviting && inactive.devices.length === 0);
    console.log("Android returned from the viewfinder after cancellation on the desktop");
    await scanWithDelayedReply(cancelledImage);
    resumeApp();
    await control(invalidInvitation);
    const cancelled = await request("/mobile");
    assert.ok(!cancelled.inviting && cancelled.devices.length === 0, "Cancelled QR paired a device");
    console.log("Android rejected the QR cancelled on the desktop during framing");
    console.log("Android returned from Back after scanning the cancelled QR with no paired device");
    const { original: oldImage, result: fresh } = await changeWhileFraming(() => request("/mobile/invite", {}));
    assert.ok(fresh.png && fresh.png !== oldImage, "Expected a different desktop QR");
    console.log("Android kept the scanner focused while the desktop replaced the invitation");
    await scanWithDelayedReply(oldImage, { background: false });
    console.log("Android showed the pending request for the superseded QR before the desktop resumed");
    await control(invalidInvitation);
    const unused = await request("/mobile");
    assert.ok(unused.running && unused.inviting && unused.devices.length === 0, "Old QR consumed the new invitation");
    console.log("Android rejected the superseded QR with no devices and the new invitation still active");
    // No reissue between rejecting the old frame and accepting the replacement.
    await scanWithDelayedReply(fresh.png, { cancelOnPhone: true });
    const { device: preview, address } = await checkNewPairing({ background: true });
    console.log("Android paired with the replacement issued during framing without another invitation");
    console.log("Android kept the fresh invitation on Back and paired exactly once on rescan");
    console.log("Android paired in the background after scanning and retained the same ID on resume and cold start");
    const root = join(work, "手机项目 + #1");
    const prefix = "Demo workspace with a long shared folder name";
    const folder = prefix + " B";
    function prepareShare(share) {
      mkdirSync(join(share, prefix + " A"), { recursive: true });
      mkdirSync(join(share, folder), { recursive: true });
    }
    prepareShare(root);
    await request("/mobile/access", { id: preview.id, root, commands: true });
    await checkNarrowWelcome(preview, root);
    console.log("Android welcome showed the preview build, pairing ID and newly shared folder");
    await openPhoneAccess(preview);
    await checkGrantedFolder(root);
    back();
    await control("打开项目");
    console.log("Android matched the desktop pairing ID and showed live folder and command grants");
    await request("/mobile/invite", {});
    const online = await whileDisconnected(async () => {
      await control("连接中断，正在重连…");
      await checkPendingAccess(root);
      await checkPairingID(preview);
      await openPhoneAccess(preview);
      await checkPendingAccess(root);
      await request("/mobile/access", { id: preview.id, commands: false });
      console.log("Android kept the pairing ID and hid stale grants on the welcome and connection screens");
      shell("am", "force-stop", pkg);
      start();
      await control("已配对的电脑");
      await appText(appName() + " " + hostedVersion());
      await checkSavedComputer(preview, address);
      await control("重试连接");
      tap(await control("移除此电脑", true));
      await control("仅从此手机中删除连接。请在电脑设置中撤销访问。");
      // Leave the confirmation open across the four-second automatic retry.
      await sleep(4500);
      await control("仅从此手机中删除连接。请在电脑设置中撤销访问。");
      back();
      await control("重试连接");
      console.log("Android matched the build, address and pairing ID offline and kept the dialog across retries");
    });
    assert.equal(online.devices[0].id, preview.id);
    assert.equal(online.devices[0].commands, 0);
    assert.equal(online.devices[0].root, root);
    await checkWelcomeFolder(preview, root);
    await openPhoneAccess(preview);
    await control("未授权运行命令和查看日志");
    await request("/mobile/access", { id: preview.id, commands: true });
    await checkGrantedFolder(root);
    back();
    console.log("Android refreshed command access changed during the outage and retained the folder");
    tap(await control("打开项目"));
    // The bottom sheet slides in while the listing loads. Tap the row only
    // once its bounds agree across two consecutive accessibility snapshots.
    const workspace = (name = folder) =>
      waitForControl(
        "granted subfolder",
        (node) =>
          node.includes('package="' + pkg + '"') &&
          node.includes('="' + name + '"') &&
          node.includes('clickable="true"'),
        { stable: true },
      );
    async function enterWorkspace(share) {
      tap(await workspace());
      await waitForControl(
        "selected subfolder path",
        (node) => node.includes('package="' + pkg + '"') && node.includes(join(share, folder)),
      );
      await control("没有子目录");
    }
    await enterWorkspace(root);
    // The desktop can switch shares while a phone is still inside a folder.
    const nextRoot = join(work, "手机项目 + #2");
    prepareShare(nextRoot);
    await request("/mobile/access", { id: preview.id, root: nextRoot });
    await control("电脑已更换共享目录，请重新选择");
    tap(await control("重新选择"));
    await enterWorkspace(nextRoot);
    back();
    await workspace();
    back();
    await checkWelcomeFolder(preview, nextRoot);
    assert.equal((await request("/state")).projects.length, 0);

    // Keep the preview paired while the same phone joins from the debug app.
    // Both devices have the same display name, but different grants.
    shell("am", "force-stop", pkg);
    pkg = appId;
    adb("install", debugApk);
    start();
    const field = await openManualPairing();
    const cancelledInvite = await request("/mobile/invite", {});
    await request("/mobile/cancel", {});
    await enterInvitation(field, cancelledInvite.code);
    await submitPairing({ background: true });
    resumeApp();
    const retryField = await waitForEntry("expired");
    const rejected = await request("/mobile");
    assert.ok(!rejected.inviting && rejected.devices.length === 1 && rejected.devices[0].id === preview.id);
    console.log("Android returned from Back during pairing to the expired code error with only the preview paired");
    await enterInvitation(retryField, (await request("/mobile/invite", {})).code);
    console.log("Android cleared the previous error and enabled Connect before submitting the new code");
    shell("input", "keyevent", "KEYCODE_ENTER");
    const { device: debug } = await checkNewPairing({ existing: preview });
    console.log("Android accepted a fresh code on the same manual pairing form with a separate ID and no grants");
    await request("/mobile/access", { id: debug.id, root, commands: true });
    await checkGrantedFolder(root);
    await request("/mobile/access", { id: debug.id, root: "" });
    await control("未授权项目目录");
    await control("已允许运行命令和查看日志");
    back();
    await waitingForFolder();
    await checkPairingID(debug);
    console.log("Android welcome returned to the folder prompt without losing command access");
    await request("/mobile/revoke", { id: debug.id });
    await control("访问已撤销，请移除此电脑并重新配对。");
    await checkPairingID(debug);
    // A confirmed revocation must survive a cold start even when the desktop
    // cannot reply. An ordinary offline restart above still offers Retry.
    await restartRevokedOffline(debug, address);
    console.log("Android retained the revocation, address and pairing ID after an offline restart");
    tap(await control("移除此电脑", true));
    await control("电脑已撤销访问。移除本机保存的连接后即可重新配对。");
    back();
    await control("访问已撤销，请移除此电脑并重新配对。");
    console.log("Android Back dismissed the removal dialog without forgetting the computer");
    await removeRevokedComputer();
    shell("am", "force-stop", pkg);
    await request("/mobile/start", { path: address });
    start();
    const newField = await openManualPairing();
    const { code } = await request("/mobile/invite", {});
    await enterInvitation(newField, code);
    back();
    // Back may only dismiss the keyboard. Never press it again on the scanner page.
    await sleep(800);
    const afterEntryBack = readControls();
    if (
      controlEnabled(afterEntryBack, english.messages["返回扫码"], true) &&
      controlEnabled(afterEntryBack, english.messages["连接电脑"], true)
    ) back();
    const reopenedField = await openManualPairing();
    const unsubmitted = await request("/mobile");
    assert.ok(unsubmitted.inviting && unsubmitted.devices.length === 1);
    const [pairedPreview] = unsubmitted.devices;
    assert.ok(pairedPreview.id === preview.id && pairedPreview.root === nextRoot && pairedPreview.commands === 1);
    console.log("Android reopened manual pairing with Connect disabled and the unsubmitted invitation still active");
    await enterInvitation(reopenedField, code);
    await submitPairing({ background: true });
    const { device: replacement } = await checkNewPairing({ existing: preview, background: true });
    assert.notEqual(replacement.id, debug.id);
    assert.notEqual(replacement.pairingRef, debug.pairingRef);
    console.log("Android kept one new pairing through Back while awaiting the desktop and resumed the same ID");
    console.log("Android restored the background pairing ID on a cold start without another device");
    console.log("Manual pairing after removal reused the same code once with a new ID and no previous permissions");

    shell("am", "force-stop", pkg);
    pkg = previewId;
    async function withUnavailableAccess(device, restore, check) {
      makeCommandAccessUnreadable(device.id, 1);
      try {
        await check();
      } finally {
        await request("/mobile/access", { id: device.id, ...restore });
      }
    }
    await withUnavailableAccess(preview, { commands: true }, async () => {
      start();
      await control("电脑暂时无法核对设备授权，请稍后重试。");
      await checkSavedComputer(preview, address);
      await control("立即重试");
    });
    await checkWelcomeFolder(preview, nextRoot);
    await openPhoneAccess(preview);
    await checkGrantedFolder(nextRoot);
    back();
    console.log("Android recovered the same pairing after the desktop returned 503 for unreadable access");
    console.log("Android preview retained its own share and command access after the other phone re-paired");

    tap(await control("新建项目"));
    const draft = "phoneDraft";
    const textInput = (node) =>
      node.includes('package="' + pkg + '"') && node.includes('class="android.widget.EditText"');
    tap(await waitForControl("project name", textInput));
    shell("input", "text", draft);
    const draftVisible = () =>
      waitForControl("project draft", (node) => textInput(node) && node.includes(draft));
    async function chooseDestination(share) {
      tap(await control("选择目录", true));
      await enterWorkspace(share);
      tap(await control("选择此目录", true));
      await draftVisible();
      await appText(join(share, folder));
    }
    await draftVisible();
    await chooseDestination(nextRoot);
    // While the draft is open, the desktop can stop listening and withdraw
    // the folder. A failed refresh is distinct from confirmed removal.
    await request("/mobile/stop", {});
    await checkPendingAccess(nextRoot);
    await draftVisible();
    await request("/mobile/access", { id: preview.id, root: "" });
    await request("/mobile/start", { path: address });
    await control("电脑已停止共享目录，请在电脑上重新授权。");
    await draftVisible();
    console.log("Android kept the draft through a disconnect and confirmed folder removal on reconnect");
    await request("/mobile/access", { id: preview.id, root: nextRoot });
    await appText(join(nextRoot, folder));
    await backgroundApp();
    await request("/mobile/access", { id: preview.id, root });
    await delayDesktop(async () => {
      resumeApp();
      await checkPendingAccess(nextRoot, { checking: true, draft });
    });
    await control("电脑已更换共享目录，请重新选择");
    await draftVisible();
    console.log("Android blocked stale folder actions on resume and kept the draft for reselection");
    // Both shares have identically named children. A changed grant must
    // start at its root, while reopening the same selection should resume.
    await chooseDestination(root);
    tap(await control("选择目录", true));
    await control("没有子目录");
    await appText(join(root, folder));
    back();
    await workspace();
    back();
    await draftVisible();
    await appText(join(root, folder));
    assert.equal((await request("/state")).projects.length, 0);
    tap(await control("创建项目", true));
    await control("这个项目还没有目标");
    const created = join(root, folder, draft);
    const createdID = await checkPhoneProject(created);
    const other = join(nextRoot, folder, draft);
    assert.ok(!existsSync(other), "Project also created in the old share");
    console.log("Android kept the draft on Back and created the project in the reselected subfolder");

    // The desktop opens a different project with the same name. Select by
    // its full path, then verify the project that actually opened.
    mkdirSync(other);
    writeFileSync(join(other, "desktop-only.txt"), "Desktop project\n");
    const desktopText = "Desktop file";
    const phoneText = "Phone file";
    const revisedText = "Revised desktop file";
    const notSaved = english.messages["文件未保存。请将文件放回原位置，重试预览后重新下载。"];
    const incomplete = english.messages["保存未完成，需要手动重新下载。"];
    writeFileSync(join(other, previewName), desktopText);
    writeFileSync(join(created, previewName), phoneText);
    async function previewVisible(expected, previous, result) {
      await waitForControl(
        "selected project's file contents",
        (node, tree) =>
          node.includes('package="' + pkg + '"') &&
          node.includes(expected) &&
          !tree.includes(previous) &&
          !tree.includes(english.messages["下载文件失败"]) &&
          !tree.includes(notSaved) &&
          tree.includes(incomplete) === (result === "failed") &&
          tree.includes(english.messages["文件已保存"]) === (result === "saved") &&
          controlEnabled(tree, english.messages["复制内容"], true) &&
          controlEnabled(tree, english.messages["下载文件"], true),
      );
    }
    function previewHidden(tree, previous, name) {
      return (
        !tree.includes(previous) &&
        !tree.includes(name) &&
        !tree.includes(english.messages["文件已保存"]) &&
        !tree.includes(english.messages["复制内容"]) &&
        !tree.includes(english.messages["下载文件"])
      );
    }
    async function pausedPreview(notice, previous, name = previewName, failed = false) {
      await waitForControl(
        "file hidden until the desktop confirms access",
        (node, tree) =>
          node.includes('package="' + pkg + '"') &&
          node.includes(notice) &&
          tree.includes(incomplete) === failed &&
          previewHidden(tree, previous, name),
      );
    }
    async function checkPreview(path, expected, previous, result) {
      await previewVisible(expected, previous, result);
      back();
      await waitForControl(
        "Back returned to the same project's files",
        (node, tree) =>
          node.includes('package="' + pkg + '"') &&
          node.includes(path) &&
          tree.includes(previewName) &&
          !tree.includes(expected) &&
          !tree.includes(english.messages["下载文件"]),
      );
    }
    await request("/projects/open", { path: other });
    const shareHint = english.messages["要添加项目，请在电脑的「设置 → 手机连接」中共享目录。"];
    const addProject = english.messages["添加项目"];
    const reconnect = english.messages["重试连接"];
    const unavailableAccess = english.messages["电脑暂时无法核对设备授权，请稍后重试。"];
    const revokedNotice = english.messages["访问已撤销，请移除此电脑并重新配对。"];
    const projectAccessPending = (tree, device, notice) =>
      tree.includes(pairingLabel(device)) &&
      tree.includes(notice) &&
      !tree.includes(shareHint) &&
      !tree.includes('="' + addProject + '"');
    function projectRetry(device, notice = offlineAccess, busy = false) {
      const unavailable = notice === unavailableAccess;
      const action = unavailable ? english.messages["立即重试"] : reconnect;
      const pending = english.messages[unavailable ? "正在重试…" : "正在重连电脑"];
      return waitForControl(
        busy ? "manual retry waiting for the desktop" : action,
        (node, tree) =>
          node.includes('package="' + pkg + '"') &&
          node.includes('="' + (busy ? pending : action) + '"') &&
          node.includes('enabled="' + !busy + '"') &&
          (busy || node.includes('clickable="true"')) &&
          projectAccessPending(tree, device, notice) &&
          !tree.includes(unavailable ? offlineAccess : unavailableAccess) &&
          !tree.includes(english.messages["连接中断，正在重连…"]) &&
          !tree.includes(english.messages["暂时无法核对授权，重试"]) &&
          !tree.includes(revokedNotice),
        { stable: !busy },
      );
    }
    async function retryFromProjects(device, point, notice) {
      await delayDesktop(async () => {
        tap(point);
        await projectRetry(device, notice, true);
      });
    }
    const availableAddProject = () =>
      waitForControl(
        "Add project restored in place without the sharing prompt",
        (node, tree) =>
          node.includes('package="' + pkg + '"') &&
          node.includes('="' + addProject + '"') &&
          node.includes('clickable="true"') &&
          !tree.includes(shareHint) &&
          !tree.includes(reconnect) &&
          !tree.includes(unavailableAccess) &&
          !tree.includes(english.messages["立即重试"]) &&
          !tree.includes(offlineAccess),
        { stable: true },
      );
    async function checkUnsharedProjects(device) {
      const id = pairingLabel(device);
      await waitForControl(
        "folder sharing guidance for the paired phone without Add project",
        (node, tree) =>
          node.includes('package="' + pkg + '"') &&
          node.includes(shareHint) &&
          tree.includes(id) &&
          !tree.includes('="' + addProject + '"'),
        { stable: true },
      );
    }
    function projectRow(path, resting = 0) {
      const totals = resting ? english.messages["%@ 个活跃，共 %@ 个目标"].replace("%@", "0").replace("%@", resting) : "";
      const label = [draft, path, totals].filter(Boolean).join(", ");
      return waitForControl(
        "project with matching name and path",
        appLabel(label, true),
        { stable: true },
      );
    }
    async function checkExistingProjectFiles(path, file) {
      tap(await control("产物与目录", true));
      // The project heading need not be a standalone accessibility node.
      // Verify the full path and file together in the active Files panel.
      await waitForControl(
        "existing project's full path and file",
        (node, tree) =>
          node.includes('package="' + pkg + '"') &&
          node.includes(path) &&
          tree.includes('="' + english.messages["文件"] + '"') &&
          tree.includes(file) &&
          !tree.includes("one.manifest.toml"),
      );
    }
    tap(await control("展开项目列表", true));
    await projectRow(created);
    tap(await projectRow(other));
    await checkExistingProjectFiles(other, "desktop-only.txt");
    tap(await appText(previewName, true));
    await checkPreview(other, desktopText, phoneText);
    writeFileSync(join(other, previewName), revisedText);
    const reopen = await appText(previewName, true);
    await delayDesktop(async () => {
      tap(reopen);
      await waitForControl(
        "waiting for the desktop without exposing the previous preview",
        (node, tree) =>
          node.includes('package="' + pkg + '"') &&
          node.includes(previewName) &&
          controlEnabled(tree, english.messages["下载文件"], false) &&
          !tree.includes(english.messages["复制内容"]) &&
          !tree.includes(desktopText),
      );
    });
    await previewVisible(revisedText, desktopText);
    await backgroundApp();
    await request("/mobile/stop", {});
    const resumedText = "Updated while offline";
    writeFileSync(join(other, previewName), resumedText);
    resumeApp();
    await pausedPreview(offlineAccess, revisedText);
    await request("/mobile/start", { path: address });
    await checkPreview(other, resumedText, revisedText);
    back();
    console.log("Android hid the offline preview, read the updated file on reconnect and Back restored the file list");

    // The first project is cached with a folder grant. Returning to it
    // must not bring back the old grant while waiting for the desktop.
    await request("/mobile/access", { id: preview.id, root: "" });
    tap(await control("展开项目列表", true));
    await openPhoneAccess(preview);
    await control("未授权项目目录");
    await control("已允许运行命令和查看日志");
    back();
    tap(await control("展开项目列表", true));
    const original = await projectRow(created);
    await delayDesktop(async () => {
      tap(original);
      tap(await control("展开项目列表", true));
      tap(await waitForControl(
        "project list without a cached grant or a premature sharing prompt",
        (node, tree) =>
          node.includes('package="' + pkg + '"') &&
          node.includes('="' + english.messages["设置"] + '"') &&
          projectAccessPending(tree, preview, checkingAccess),
      ));
      await checkPendingAccess(root, { checking: true });
    });
    await checkPairingID(preview);
    await control("未授权项目目录");
    await control("已允许运行命令和查看日志");
    back();
    console.log("Android rechecked the cached project without restoring its former folder grant");
    tap(await control("产物与目录", true));
    await appText(created);
    await appText("one.manifest.toml");
    tap(await appText(previewName, true));
    await previewVisible(phoneText, resumedText);
    console.log("Android previewed distinct contents for the same filename in two same-name projects");
    console.log("Android showed the full project path and manifest after folder access was removed");

    // Use only the disposable AVD's DocumentsUI and its empty Downloads folder.
    const documents = /package="com\.(?:google\.)?android\.documentsui"/;
    async function saveDialog(name = previewName) {
      tap(await control("下载文件", true));
      return waitForControl(
        "system Save button with the original filename",
        (node, tree) =>
          documents.test(node) &&
          tree.includes(name) &&
          /(?:text|content-desc)="save"/i.test(node) &&
          node.includes('enabled="true"') &&
          node.includes('clickable="true"'),
        { stable: true },
      );
    }
    const downloads = () => shell("ls -1 /sdcard/Download");
    const beforeSave = downloads();
    await saveDialog();
    back();
    // Back can dismiss the keyboard first. Never send an extra Back to the app.
    await sleep(800);
    const afterBack = readControls();
    if (documents.test(afterBack) && afterBack.includes(previewName)) back();
    await previewVisible(phoneText, resumedText);
    assert.equal(downloads(), beforeSave, "Cancelling Save created a file");
    console.log("Android cancelled system Save and returned to the same preview without writing a file");
    tap(await saveDialog());
    await control("文件已保存");
    // Compare both the digest and the path. DocumentsUI can suffix duplicate names.
    const copies = () => shell("sha256sum /sdcard/Download/*.txt").split("\n");
    const digest = (text) => createHash("sha256").update(text).digest("hex");
    function addedCopies(before) {
      const after = copies();
      assert.ok(before.every((item) => after.includes(item)), "A previous download changed");
      return after.filter((item) => !before.includes(item));
    }
    function checkSavedCopy(before, text) {
      const added = addedCopies(before);
      assert.equal(added.length, 1);
      assert.equal(added[0].split(/\s+/)[0], digest(text));
      return added[0].split("/").at(-1);
    }
    // A provider can create an empty document before the app receives its URI.
    // Never delete it: another provider may have returned an existing destination.
    function checkFailedSave(before, name) {
      const added = addedCopies(before);
      if (!added.length) return "no new document";
      assert.equal(added.length, 1);
      if (name) assert.ok(added[0].endsWith("/" + name), "Unexpected document name");
      assert.equal(added[0].split(/\s+/)[0], digest(""), "Failed Save wrote project contents");
      return "an empty system document";
    }
    assert.equal(downloads(), previewName);
    checkSavedCopy([], readFileSync(join(created, previewName)));
    console.log("Android saved the original filename and verified the downloaded bytes against the selected project");
    await checkPreview(created, phoneText, resumedText, "saved");
    console.log("Android restored the current text, Copy and Download after system Save");

    // The file list is still open when the desktop renames the file. Try
    // both ways out of the missing preview without re-granting the share.
    const originalFile = join(created, previewName);
    const movedName = "Renamed + #2.txt";
    const movedFile = join(created, movedName);
    async function missingPreview(previous, failedSave = false) {
      const retry = english.messages[failedSave ? "重试预览" : "重试"];
      return waitForControl(
        "missing file offered Retry without exposing cached content",
        (node, tree) =>
          node.includes('package="' + pkg + '"') &&
          node.includes('="' + retry + '"') &&
          node.includes('clickable="true"') &&
          tree.includes(english.messages["文件不存在"]) &&
          tree.includes(notSaved) === failedSave &&
          !tree.includes(incomplete) &&
          !tree.includes(english.messages["文件已保存"]) &&
          !tree.includes(english.messages["下载文件失败"]) &&
          controlEnabled(tree, english.messages["下载文件"], false) &&
          !tree.includes(english.messages["复制内容"]) &&
          !tree.includes(previous),
        { stable: true },
      );
    }
    async function openMissingPreview(previous) {
      const row = await appText(previewName, true);
      renameSync(originalFile, movedFile);
      tap(row);
      return missingPreview(previous);
    }
    const retryFile = await openMissingPreview(phoneText);
    const restoredText = "Restored file";
    writeFileSync(movedFile, restoredText);
    renameSync(movedFile, originalFile);
    tap(retryFile);
    await checkPreview(created, restoredText, phoneText);
    await openMissingPreview(restoredText);
    back();
    await waitForControl(
      "Back refreshed the renamed file in the same project",
      (node, tree) =>
        node.includes('package="' + pkg + '"') &&
        node.includes(created) &&
        tree.includes(movedName) &&
        !tree.includes(previewName),
    );
    console.log("Android retried a restored preview and refreshed the renamed file on Back");
    tap(await appText(movedName, true));
    await previewVisible(restoredText, phoneText);
    const beforeMove = copies();
    const saveMoved = await saveDialog(movedName);
    renameSync(movedFile, originalFile);
    tap(saveMoved);
    const retryPreview = await missingPreview(restoredText, true);
    const failedDocument = checkFailedSave(beforeMove, movedName);
    const afterFailure = copies();
    const recoveredText = "Recovered during Save";
    writeFileSync(originalFile, recoveredText);
    renameSync(originalFile, movedFile);
    tap(retryPreview);
    await previewVisible(recoveredText, restoredText);
    assert.deepEqual(copies(), afterFailure, "Retry preview changed Downloads");
    console.log("Android restored the preview without saving after a missing source left " + failedDocument);
    tap(await saveDialog(movedName));
    await previewVisible(recoveredText, restoredText, "saved");
    checkSavedCopy(afterFailure, recoveredText);
    console.log("Android saved the restored source on manual download and preserved the first copy");

    // Start with a successful save still visible. Lose the connection while
    // DocumentsUI owns the screen and confirm Save before restoring the network.
    const beforeDisconnect = copies();
    const offlineSave = await saveDialog(movedName);
    const editedText = "Edited during disconnection";
    const reconnected = await whileDisconnected(async () => {
      tap(offlineSave);
      await pausedPreview(offlineAccess, recoveredText, movedName, true);
      writeFileSync(movedFile, editedText);
    });
    assert.ok(reconnected.devices.some((device) => device.id === preview.id));
    await previewVisible(editedText, recoveredText, "failed");
    const offlineDocument = checkFailedSave(beforeDisconnect);
    console.log("Android reconnected without replaying Save after the offline attempt left " + offlineDocument);
    const beforeRetry = copies();
    tap(await saveDialog(movedName));
    await previewVisible(editedText, recoveredText, "saved");
    const replacementName = checkSavedCopy(beforeRetry, editedText);
    const savedFiles = copies();
    console.log("Android saved the offline edit once on manual retry and preserved every earlier copy");
    back();
    await appText(movedName, true);
    back();

    // An open project has its own workspace picker. Creating a folder in it
    // must not also submit the filled-in goal behind the picker.
    const initialDraft = { title: "draftgoal", prompt: "draftprompt" };
    async function enterGoalDraft({ title, prompt } = initialDraft) {
      tap(await control("新建目标", true));
      tap(await waitForControl("goal name", textInput, { stable: true }));
      shell("input", "text", title);
      shell("input", "keyevent", "KEYCODE_TAB");
      shell("input", "text", prompt);
      // Leave the editor before tapping the workspace on a resized WebView.
      shell("input", "keyevent", "KEYCODE_TAB");
    }
    const workspaceLabel = (path) => english.messages["工作区 %@"].replace("%@", path);
    const draftWorkspace = (path, { notice, title = initialDraft.title, prompt = initialDraft.prompt } = {}) =>
      waitForControl(
        notice || "workspace with unsaved goal and prompt",
        (node, tree) =>
          node.includes('package="' + pkg + '"') &&
          node.includes('="' + workspaceLabel(path) + '"') &&
          node.includes('enabled="' + !notice + '"') &&
          controlEnabled(tree, english.messages["保存目标"], !notice) &&
          (!notice || (tree.includes(notice) &&
            tree.includes(english.messages["可继续编辑，草稿不会自动提交。"]))) &&
          tree.includes(title) &&
          tree.includes(prompt) &&
          !tree.includes(title + prompt),
        { stable: !notice },
      );
    await enterGoalDraft();
    tap(await draftWorkspace(created));
    tap(await control("新建文件夹", true));
    tap(await waitForControl("folder name", textInput, { stable: true }));
    const notes = "phoneNotes";
    shell("input", "text", notes);
    shell("input", "keyevent", "KEYCODE_ENTER");
    await control("新建文件夹", true);
    tap(await appText(notes, true));
    await control("没有子目录");
    tap(await control("选择此目录", true));
    const selected = join(created, notes);
    tap(await draftWorkspace(selected));
    await control("没有子目录");
    await appText(selected);
    back();
    await appText(notes, true);
    back();
    await draftWorkspace(selected);
    assert.ok(existsSync(selected), "Missing new workspace folder");
    // Desktop /state is scoped to one project. /usage lists every goal,
    // including drafts with zero turns, across both same-name projects.
    assert.deepEqual(await request("/usage"), [], "Folder saved the goal");
    console.log("Android reopened the selected workspace and kept the folder and goal draft on Back");

    await request("/mobile/stop", {});
    await draftWorkspace(selected, { notice: offlineAccess });
    // Edit both fields while writes are paused. The prompt is a contenteditable
    // editor, so follow the same keyboard path as on initial entry.
    tap(await waitForControl("draft title", (node) => textInput(node) && node.includes("draftgoal")));
    shell("input", "keyevent", "KEYCODE_MOVE_END");
    shell("input", "text", "offline");
    shell("input", "keyevent", "KEYCODE_TAB");
    shell("input", "keyevent", "KEYCODE_MOVE_END");
    shell("input", "text", "edited");
    shell("input", "keyevent", "KEYCODE_TAB");
    const revised = { title: "draftgoaloffline", prompt: "draftpromptedited" };
    await draftWorkspace(selected, { ...revised, notice: offlineAccess });
    await request("/mobile/start", { path: address });
    await draftWorkspace(selected, revised);
    assert.deepEqual(await request("/usage"), [], "Reconnect submitted the draft");
    console.log("Android paused goal submission and workspace selection until reconnect without auto-saving");
    await backgroundApp();
    await delayDesktop(async () => {
      resumeApp();
      await draftWorkspace(selected, { ...revised, notice: checkingAccess });
    });
    await draftWorkspace(selected, revised);
    assert.deepEqual(await request("/usage"), [], "Resume submitted the draft");
    console.log("Android rechecked access on resume before enabling the original goal draft and workspace");
    const removeLabel = (name) => english.messages["移除 %@"].replace("%@", name);
    const removeFile = removeLabel(previewName);
    const saveGoal = appLabel(english.messages["保存目标"], true);
    const saveEdit = appLabel(english.messages["保存更改"], true);
    const saveWithFile = (name = previewName, save = saveGoal) => waitForControl(
      "enabled Save with the selected attachment",
      (node, tree) => save(node) && controlEnabled(tree, removeLabel(name), true),
      { stable: true },
    );
    async function attachDownload(name = previewName, save = saveGoal) {
      tap(await control("添加文件", true));
      // DocumentsUI can group the filename and metadata in one accessible row.
      // This name is unique in the disposable Downloads folder. Check the exact
      // name again on the app's attachment chip before attempting to save.
      const downloaded = (node) => documents.test(node) && node.includes(name);
      const pickerOpened = Date.now();
      let file = await waitForControl("original download", downloaded, {
        stable: true,
        stopWhen: (tree) =>
          Date.now() - pickerOpened > 5000 && documents.test(tree) && !tree.includes(name),
      });
      if (!file) {
        // Recents may omit text documents. Use the Downloads root in that case.
        tap(await waitForControl(
          "file picker navigation",
          (node) => documents.test(node) && /content-desc="(?:show roots|(?:show|open) navigation drawer)"/i.test(node),
        ));
        tap(await waitForControl(
          "Downloads root",
          (node) => documents.test(node) && node.includes('text="Downloads"'),
          { stable: true },
        ));
        file = await waitForControl("original file in Downloads", downloaded, { stable: true });
      }
      // Explicitly enter multi-select mode instead of relying on the tap
      // behavior of the current DocumentsUI layout.
      shell("input", "swipe", ...file, ...file, "800");
      const confirmFile = await waitForControl(
        "file picker selection",
        (node) =>
          documents.test(node) &&
          node.includes('enabled="true"') &&
          (node.includes(':id/action_menu_select"') ||
            /(?:text|content-desc)="(?:select|open|done)"/i.test(node)),
        {
          stable: true,
          stopWhen: (tree) => tree.includes('package="' + pkg + '"') && !documents.test(tree),
        },
      );
      if (confirmFile) {
        tap(confirmFile);
        console.log("Android confirmed the document selection in the system picker");
      }
      return saveWithFile(name, save);
    }
    async function failUpload(dir, button, before) {
      const { bavail, bsize } = statfsSync(dir);
      assert.ok(bavail * bsize > 0 && bavail * bsize <= 64 * 1024);
      writeFileSync(join(dir, "reserve"), Buffer.alloc(bavail * bsize, 1));
      const originals = readdirSync(dir).sort();
      tap(button);
      await control(storageFull);
      assert.deepEqual(readdirSync(dir).sort(), originals);
      assert.deepEqual(await request("/usage"), before, "Failed upload changed the goal list");
    }
    async function savedDraft(before, draft, workspace) {
      const usage = await request("/usage");
      const added = usage.filter((item) => !before.some((prior) => prior.id === item.id));
      assert.equal(added.length, 1);
      assert.deepEqual(usage.filter((item) => item.id !== added[0].id), before);
      assert.equal(added[0].project, createdID);
      const saved = await request("/state?project=" + createdID);
      assert.equal(saved.project, createdID);
      const goal = saved.goals.find((item) => item.id === added[0].id);
      assert.equal(goal.title, draft.title);
      assert.equal(goal.prompt, draft.prompt);
      assert.equal(goal.execution.cwd, workspace);
      assert.equal(goal.status, "resting");
      assert.equal(goal.next, 0);
      assert.deepEqual(saved.turns, []);
      return { usage, goal };
    }
    const firstSave = await attachDownload();
    console.log("Android confirmed the original filename in the goal draft");
    await withLimitedAttachmentStorage((dir) => failUpload(dir, firstSave, []));
    await sleep(4500); // Let a foreground sync complete after space becomes available.
    const retrySave = await saveWithFile();
    assert.deepEqual(await request("/usage"), [], "Freeing space submitted the draft");
    console.log("Android showed the storage warning, kept the attachment and did not auto-save after 507");
    tap(retrySave);
    await control("返回列表", true);
    const { usage: beforeEdit, goal } = await savedDraft([], revised, selected);
    assert.equal(goal.attachments.length, 1);
    const [attachment] = goal.attachments;
    assert.equal(attachment.name, previewName);
    assert.equal(readFileSync(join(home, "attachments", attachment.id), "utf8"), phoneText);
    assert.deepEqual(copies(), savedFiles);
    console.log("Android manually retried once and verified the original attachment name and bytes");
    console.log("Android manually saved the offline edits once in the selected workspace without starting a turn");

    async function editSavedGoal() {
      tap(await control("目标操作", true));
      tap(await waitForControl("edit saved goal", appLabel(english.messages["编辑目标"]), { stable: true }));
    }
    const undoLabel = (name) => english.messages["撤销移除 %@"].replace("%@", name);
    const undoFile = undoLabel(previewName);
    const attachmentDir = join(home, "attachments");
    const originalPath = join(attachmentDir, attachment.id);
    const originalBytes = readFileSync(originalPath);
    async function failReplacement(saved, nextName, onFailure) {
      const [file] = saved.goal.attachments;
      const path = join(attachmentDir, file.id);
      const bytes = readFileSync(path);
      tap(await appText(removeLabel(file.name), true));
      await appText(undoLabel(file.name), true);
      const replace = await attachDownload(nextName, saveEdit);
      await withLimitedAttachmentStorage(async (dir) => {
        // The temporary mount covers the original directory during this edit.
        writeFileSync(path, bytes);
        await failUpload(dir, replace, saved.usage);
        const current = (await request("/state?project=" + createdID)).goals[0];
        assert.equal(current.id, saved.goal.id);
        assert.equal(current.title, saved.goal.title);
        assert.deepEqual(current.attachments, saved.goal.attachments);
        assert.deepEqual(readFileSync(path), bytes);
        console.log("Android replacement returned 507 without changing the saved title or the original attachment");
        await onFailure?.();
        assert.deepEqual(readFileSync(path), bytes);
        assert.deepEqual(readdirSync(dir).sort(), [file.id, "reserve"].sort());
      });
    }

    // Undo the removal without losing the title edit or uploading the original again.
    await editSavedGoal();
    await saveWithFile(previewName, saveEdit);
    tap(await waitForControl("saved goal title", (node) => textInput(node) && node.includes(revised.title)));
    shell("input", "keyevent", "KEYCODE_MOVE_END");
    shell("input", "text", "kept");
    shell("input", "keyevent", "KEYCODE_TAB");
    const changedTitle = revised.title + "kept";
    await failReplacement({ usage: beforeEdit, goal }, replacementName, async () => {
      tap(await appText(removeLabel(replacementName), true));
      tap(await appText(undoFile, true));
      const keep = await waitForControl(
        "unsaved title edit with the original file restored",
        (node, tree) =>
          saveEdit(node) && tree.includes(changedTitle) && controlEnabled(tree, removeFile, true) &&
          !tree.includes(undoFile) && !tree.includes(removeLabel(replacementName)) &&
          !tree.includes(english.messages[storageFull]),
        { stable: true },
      );
      assert.deepEqual(await request("/usage"), beforeEdit, "Undo submitted the edit");
      tap(keep);
      await control("返回列表", true);
    });
    const renamed = { ...revised, title: changedTitle };
    const edited = await savedDraft([], renamed, selected);
    assert.equal(edited.goal.id, goal.id);
    assert.deepEqual(edited.goal.attachments, goal.attachments);
    assert.deepEqual(readFileSync(originalPath), originalBytes);
    assert.deepEqual(copies(), savedFiles);
    console.log("Android undid removal after 507 and saved the edited title with the same goal and attachment IDs");

    function offlineReplacement(savedName, pendingName) {
      return waitForControl(
        "offline editor with pending replacement, disabled save and no stale storage prompt",
        (node, tree) =>
          node.includes('package="' + pkg + '"') && node.includes(offlineAccess) &&
          tree.includes(english.messages["可继续编辑，草稿不会自动提交。"]) &&
          controlEnabled(tree, english.messages["保存更改"], false) &&
          controlEnabled(tree, undoLabel(savedName), true) && controlEnabled(tree, removeLabel(pendingName), true) &&
          !tree.includes(english.messages[storageFull]),
        { stable: true },
      );
    }
    // Retry the open edit after reconnecting, without repicking the file.
    await editSavedGoal();
    await saveWithFile(previewName, saveEdit);
    await failReplacement(edited, replacementName);
    const pairedBefore = (await request("/mobile")).devices;
    const restored = await whileDisconnected(() => offlineReplacement(previewName, replacementName));
    assert.deepEqual(restored.devices, pairedBefore);
    assert.ok(restored.devices.some((d) => d.id === preview.id && d.pairingRef === preview.pairingRef));
    await control(storageFull);
    await sleep(4500); // Allow another foreground sync before tapping Save.
    const retryEdit = await waitForControl(
      "pending replacement ready for manual retry",
      (node, tree) =>
        saveEdit(node) && tree.includes(english.messages[storageFull]) &&
        !tree.includes(offlineAccess) && !tree.includes(checkingAccess) && controlEnabled(tree, undoFile, true) &&
        controlEnabled(tree, removeLabel(replacementName), true) && tree.includes(changedTitle),
      { stable: true },
    );
    assert.deepEqual(await savedDraft([], renamed, selected), edited, "Reconnecting submitted the replacement");
    assert.deepEqual(readFileSync(originalPath), originalBytes);
    console.log("Android reconnected with the same pairing and both attachment selections after 507 without submitting the edit");
    const otherFiles = readdirSync(attachmentDir).filter((name) => name !== attachment.id);
    tap(retryEdit);
    await control("返回列表", true);
    const { usage, goal: replaced } = await savedDraft([], renamed, selected);
    assert.equal(replaced.id, goal.id);
    assert.equal(replaced.attachments.length, 1);
    const [newFile] = replaced.attachments;
    assert.notEqual(newFile.id, attachment.id);
    assert.equal(newFile.name, replacementName);
    const newPath = join(attachmentDir, newFile.id);
    assert.equal(readFileSync(newPath, "utf8"), editedText);
    assert.deepEqual(readdirSync(attachmentDir).sort(), [...otherFiles, newFile.id].sort());
    assert.deepEqual(copies(), savedFiles);
    async function openSavedReplacement() {
      await editSavedGoal();
      const closeEdit = appLabel(english.messages["关闭"], true);
      return waitForControl(
        "reopened editor with only the replacement",
        (node, tree) =>
          closeEdit(node) && controlEnabled(tree, removeLabel(replacementName), true) &&
          !tree.includes(removeFile) && !tree.includes(undoLabel(replacementName)) &&
          !tree.includes(undoFile) && !tree.includes(english.messages[storageFull]),
        { stable: true },
      );
    }
    await openSavedReplacement();
    console.log("Android retried the replacement once after 507 and reopened the same goal with only the new file");

    // Revoke before a retry. Keep the last saved file and the newly selected
    // download distinct so a replay would change both the ID and the contents.
    const revokedRefs = new Set();
    async function revokeDraft(device, checkOffline) {
      await backgroundApp();
      await whileDisconnected(async () => {
        await request("/mobile/revoke", { id: device.id });
        resumeApp();
        await checkOffline();
      });
      await checkRevokedPreview(device);
      revokedRefs.add(device.pairingRef);
      await removeRevokedComputer();
    }
    await failReplacement({ usage, goal: replaced }, previewName);
    await revokeDraft(preview, () => offlineReplacement(replacementName, previewName));
    async function checkRetainedFile() {
      assert.deepEqual(await savedDraft([], renamed, selected), { usage, goal: replaced });
      assert.deepEqual(readdirSync(attachmentDir).sort(), [...otherFiles, newFile.id].sort());
      assert.equal(readFileSync(newPath, "utf8"), editedText);
      assert.deepEqual(copies(), savedFiles);
    }
    await checkRetainedFile();
    console.log("Android retired the pending replacement on revocation after 507 and kept the saved attachment");

    await scanInvitation(await showInvitation());
    const { device: writer } = await waitForNewDevice(replacement);
    assert.ok(!revokedRefs.has(writer.pairingRef));
    tap(await control("展开项目列表", true));
    await checkUnsharedProjects(writer);
    tap(await projectRow(created, 1));
    tap(await waitForControl(
      "saved goal in the original project",
      (node) => node.includes('package="' + pkg + '"') && node.includes('="' + changedTitle + ", ") &&
        node.includes('clickable="true"'),
      { stable: true },
    ));
    tap(await openSavedReplacement());
    tap(await control("返回列表", true));
    await checkRetainedFile();
    console.log("Android re-paired without grants and reopened the saved file with no pending replacement or extra upload");
    tap(await control("产物与目录", true));
    await appText(notes, true);
    back();

    // Leave the upload directory full while saving another draft without its file.
    const plain = { title: "textonlygoal", prompt: "textonlyprompt" };
    await enterGoalDraft(plain);
    tap(await draftWorkspace(created, plain));
    tap(await appText(notes, true));
    await control("没有子目录");
    tap(await control("选择此目录", true));
    await draftWorkspace(selected, plain);
    const saveAgain = await attachDownload();
    await withLimitedAttachmentStorage(async (dir) => {
      await failUpload(dir, saveAgain, usage);
      tap(await appText(removeFile, true));
      await draftWorkspace(selected, plain);
      const saveText = await waitForControl(
        "plain text draft without the removed attachment or storage warning",
        (node, tree) =>
          saveGoal(node) &&
          !tree.includes(removeFile) &&
          !tree.includes(english.messages[storageFull]),
        { stable: true },
      );
      assert.deepEqual(await request("/usage"), usage, "Removing the file submitted the draft");
      tap(saveText);
      tap(await control("返回列表", true));
      assert.deepEqual(readdirSync(dir), ["reserve"]);
    });
    const { usage: both, goal: textGoal } = await savedDraft(usage, plain, selected);
    assert.deepEqual(textGoal.attachments, []);
    assert.equal(readFileSync(newPath, "utf8"), editedText);
    assert.deepEqual(copies(), savedFiles);
    console.log("Android removed the last upload after 507, cleared the warning and saved text once while storage was full");

    await enterGoalDraft();
    await draftWorkspace(created);
    await revokeDraft(writer, () => draftWorkspace(created, { notice: offlineAccess }));
    assert.deepEqual(await request("/usage"), both, "Revocation changed the saved goal list");
    assert.equal(readFileSync(newPath, "utf8"), editedText);
    assert.ok(!existsSync(originalPath));
    console.log("Android preview cleared the unsent goal and workspace on reconnect after background revocation");

    // Leave the same-name debug pairing intact while the preview re-pairs.
    function outsideWorkspace(tree) {
      return ![
        pairingPending, english.messages["展开项目列表"], english.messages["产物与目录"],
        english.messages["保存目标"], english.messages["保存更改"], english.messages[storageFull],
        draft, created, notes, "one.manifest.toml", initialDraft.title, initialDraft.prompt, previewName, replacementName,
      ].some((value) => tree.includes(value));
    }
    async function checkRevokedPreview(device) {
      await waitForControl(
        "revoked phone outside the workspace with no project controls",
        (node, tree) =>
          node.includes('package="' + pkg + '"') &&
          node.includes('="' + revokedNotice + '"') &&
          !tree.includes(reconnect) &&
          !tree.includes(unavailableAccess) &&
          !tree.includes(english.messages["立即重试"]) &&
          !tree.includes(english.messages["暂时无法核对授权，重试"]) &&
          !tree.includes(addProject) &&
          !tree.includes(shareHint) &&
          outsideWorkspace(tree),
        { stable: true },
      );
      await checkSavedComputer(device, address);
      const devices = (await request("/mobile")).devices;
      assert.deepEqual(devices.map((d) => d.id), [replacement.id]);
      assert.ok(!devices[0].root && devices[0].commands === 0);
    }
    async function pairPreviewInBackground() {
      const { png } = await request("/mobile/invite", {});
      await scanWithDelayedReply(png);
      const { device } = await waitForNewDevice(replacement);
      assert.ok(!revokedRefs.has(device.pairingRef));
      return device;
    }
    async function checkFirstOfflineReturn(device) {
      await waitForHome();
      resumeApp();
      await waitForControl(
        "offline first return without a workspace, grants or premature revocation",
        (node, tree) =>
          node.includes('package="' + pkg + '"') &&
          node.includes('="' + reconnect + '"') &&
          tree.includes(english.messages["已配对的电脑"]) &&
          !tree.includes(revokedNotice) &&
          !tree.includes(root) &&
          !tree.includes(nextRoot) &&
          !tree.includes(english.messages["已允许运行命令和查看日志"]) &&
          outsideWorkspace(tree),
      );
      await checkSavedComputer(device, address);
      console.log("Android kept the new ID and offered reconnect without showing projects on first offline return");
    }
    for (const offline of [false, true]) {
      const withdrawn = await pairPreviewInBackground();
      revokedRefs.add(withdrawn.pairingRef);
      if (offline) {
        // Stop listening before revoking so the phone cannot learn of the
        // revocation until the desktop returns, even if it polls early.
        await waitForHome();
        await request("/mobile/stop", {});
      }
      await request("/mobile/revoke", { id: withdrawn.id });
      const status = await request("/mobile");
      assert.equal(status.running, !offline);
      assert.deepEqual(status.devices.map((d) => d.id), [replacement.id]);
      if (offline) {
        await checkFirstOfflineReturn(withdrawn);
        await request("/mobile/start", { path: address });
      } else {
        await waitForHome();
        resumeApp();
      }
      await checkRevokedPreview(withdrawn);
      console.log(offline
        ? "Android confirmed revocation for the same ID on automatic reconnect with only the debug device left"
        : "Android showed revocation on first return from background pairing with only the debug device left");
      await restartRevokedOffline(withdrawn, address);
      await removeRevokedComputer();
      await request("/mobile/start", { path: address });
      console.log("Android retained the withdrawn pairing ID offline and returned to scanning after removal");
    }

    // The phone is already paired but has never fetched a workspace. Apply
    // the change before restarting the listener, then wait for automatic recovery.
    async function reconnectWithAccess(device, change) {
      await request("/mobile/access", { id: device.id, root: nextRoot, commands: true });
      await waitForHome();
      await request("/mobile/stop", {});
      const stopped = await request("/mobile");
      const priorGrant = stopped.devices.find((d) => d.id === device.id);
      assert.ok(!stopped.running && priorGrant?.root === nextRoot && priorGrant.commands === 1);
      await checkFirstOfflineReturn(device);
      await request("/mobile/access", { id: device.id, ...change });
      await request("/mobile/start", { path: address });
      tap(await control("展开项目列表", true));
      const active = (await request("/mobile")).devices;
      const current = active.find((d) => d.id === device.id);
      assert.equal(active.length, 2);
      assert.equal(current?.root, change.root);
      assert.equal(current.commands, Number(change.commands ?? true));
      assert.ok(active.some((d) => d.id === replacement.id && !d.root && d.commands === 0));
    }
    async function checkChangedAccess(device, currentRoot, previousRoot) {
      await openPhoneAccess(device);
      await waitForControl(
        "updated share with command access disabled",
        (node, tree) =>
          node.includes('package="' + pkg + '"') &&
          node.includes('="' + english.messages["未授权运行命令和查看日志"] + '"') &&
          tree.includes(currentRoot) &&
          !tree.includes(previousRoot) &&
          !tree.includes(unavailableAccess) &&
          !tree.includes(reconnect),
      );
      back();
      tap(await control("展开项目列表", true));
    }

    // Removing just the share preserves the pairing, open projects and command access.
    const unshared = await pairPreviewInBackground();
    await reconnectWithAccess(unshared, { root: "" });
    await checkUnsharedProjects(unshared);
    await projectRow(other);
    await openPhoneAccess(unshared);
    await waitForControl(
      "no shared folder with command access retained",
      (node, tree) =>
        node.includes('package="' + pkg + '"') &&
        node.includes('="' + english.messages["未授权项目目录"] + '"') &&
        tree.includes(english.messages["已允许运行命令和查看日志"]) &&
        !tree.includes(nextRoot),
    );
    console.log("Android kept the same ID, open projects and commands after folder removal before first reconnect");
    back();
    tap(await control("展开项目列表", true));
    await checkUnsharedProjects(unshared);
    await request("/mobile/access", { id: unshared.id, root });
    await availableAddProject();
    console.log("Android replaced the pairing ID and folder guidance with Add project after sharing resumed");

    // Keep the drawer open across an outage. A share granted while offline
    // must become usable without reopening the drawer or tapping Reconnect.
    const restoredShare = join(work, "恢复共享 + #3");
    const existingFolder = "已有项目 + #4";
    const existingPath = join(restoredShare, existingFolder);
    const existingText = "Existing project after reconnect";
    mkdirSync(existingPath, { recursive: true });
    writeFileSync(join(existingPath, previewName), existingText);
    const resumedAccess = await whileDisconnected(async () => {
      await projectRetry(unshared);
      await request("/mobile/access", { id: unshared.id, root: restoredShare });
      await projectRow(other);
    });
    const grant = resumedAccess.devices.find((device) => device.id === unshared.id);
    assert.ok(grant?.root === restoredShare && grant.commands === 1);
    assert.equal(resumedAccess.devices.length, 2);
    assert.ok(resumedAccess.devices.some((d) => d.id === replacement.id && !d.root && d.commands === 0));
    console.log("Android kept the pairing ID and inline retry in the offline project list without stale guidance");
    tap(await availableAddProject());
    tap(await control("打开项目"));
    tap(await workspace(existingFolder));
    await appText(existingPath);
    await control("没有子目录");
    tap(await control("选择此目录", true));
    const opened = await waitFor((s) => s.projects.some((p) => p.path === existingPath));
    assert.deepEqual(opened.projects.map((p) => p.path).sort(), [created, other, existingPath].sort());
    await control("这个项目还没有目标");
    await checkExistingProjectFiles(existingPath, previewName);
    tap(await appText(previewName, true));
    await checkPreview(existingPath, existingText, resumedText);
    assert.deepEqual(readdirSync(existingPath), [previewName]);
    assert.equal(readFileSync(join(existingPath, previewName), "utf8"), existingText);
    console.log("Android automatically restored Add project, opened the existing folder and verified its file and path");

    // Keep the drawer open through a failed manual retry. Once the desktop
    // can check access again, the same pairing must see the changed grants.
    back();
    tap(await control("展开项目列表", true));
    await availableAddProject();
    await withUnavailableAccess(unshared, { root: nextRoot, commands: false }, async () => {
      const point = await projectRetry(unshared, unavailableAccess);
      await retryFromProjects(unshared, point, unavailableAccess);
      await projectRetry(unshared, unavailableAccess);
      console.log("Android kept the same ID and re-enabled Retry now after a manual project list retry returned 503");
    });
    await availableAddProject();
    await checkChangedAccess(unshared, nextRoot, restoredShare);
    console.log("Android automatically restored Add project with the updated share and commands off after 503");
    await availableAddProject();

    // Revoke the active phone while the expanded list is offline.
    await request("/mobile/stop", {});
    const retryPoint = await projectRetry(unshared);
    await request("/mobile/revoke", { id: unshared.id });
    revokedRefs.add(unshared.pairingRef);
    const stopped = await request("/mobile");
    assert.ok(!stopped.running);
    assert.deepEqual(stopped.devices.map((d) => d.id), [replacement.id]);
    await request("/mobile/start", { path: address });
    await retryFromProjects(unshared, retryPoint, offlineAccess);
    console.log("Android manual retry kept the pairing ID and hid Add project while waiting for the desktop");
    await checkRevokedPreview(unshared);
    console.log("Android left the project list after offline revocation and kept the same-name debug pairing unprivileged");
    await removeRevokedComputer();

    // Revoke during a lookup failure without stopping the listener or
    // restoring the grant. The next automatic poll must retire the pairing.
    const unavailable = await pairPreviewInBackground();
    revokedRefs.add(unavailable.pairingRef);
    await request("/mobile/access", { id: unavailable.id, root, commands: true });
    await waitForHome();
    resumeApp();
    tap(await control("展开项目列表", true));
    await availableAddProject();
    makeCommandAccessUnreadable(unavailable.id, 1);
    await projectRetry(unavailable, unavailableAccess);
    await request("/mobile/revoke", { id: unavailable.id });
    await checkRevokedPreview(unavailable);
    assert.ok((await request("/mobile")).running);
    console.log("Android replaced the project list 503 with revocation on automatic refresh without restoring access");
    await restartRevokedOffline(unavailable, address);
    await checkRevokedPreview(unavailable);
    await removeRevokedComputer();
    await request("/mobile/start", { path: address });
    console.log("Android retained the same revoked ID offline after 503 and left the same-name debug pairing unchanged");

    const issued = Math.floor(Date.now() / 1000);
    const expiring = await request("/mobile/invite", {});
    assert.ok(expiring.expires >= issued + 120 && expiring.expires <= Math.floor(Date.now() / 1000) + 120);
    await showInvitation(expiring.png);
    // Check the published deadline before scanning. Neither cancel nor replace
    // this invitation until the camera has actually seen it rejected.
    const expiresAt = expiring.expires * 1000;
    await sleep(expiresAt - Date.now() - 5000);
    assert.ok((await request("/mobile")).inviting, "Invitation ended before the countdown");
    await sleep(expiresAt - Date.now() + 1);
    const expired = await request("/mobile");
    assert.ok(expired.running && !expired.inviting, "Invitation outlived the displayed deadline");
    console.log("Android pairing invitation became inactive at the published two-minute deadline");
    await scanInvitation(expiring.png);
    await control(invalidInvitation);
    const refused = await request("/mobile");
    assert.deepEqual(refused.devices.map((device) => device.id), [replacement.id]);
    console.log("Android rejected the naturally expired QR with only the same-name debug app paired");
    await checkPairingReplies(expiring.png);
    const resumed = await request("/mobile");
    assert.ok(resumed.running && !resumed.inviting && !resumed.confirming);
    assert.deepEqual(resumed.devices.map((d) => d.id), [replacement.id]);
    assert.ok(!resumed.devices[0].root && resumed.devices[0].commands === 0);
    const reader = await pairPreviewInBackground();
    assert.notEqual(reader.pairingRef, provisionalID);
    console.log("Android rescanned after confirmation 401 and added only the fresh desktop ID alongside the original debug pairing");
    console.log("Android accepted one fresh scan after expiry with a new pairing ID and no inherited grants");

    const latestFolder = "自动重连 + #3";
    mkdirSync(join(root, latestFolder));
    await reconnectWithAccess(reader, { root, commands: false });
    await checkChangedAccess(reader, root, nextRoot);
    console.log("Android automatically reconnected with the same ID, updated folder and commands off");
    tap(await control("添加项目", true));
    tap(await control("打开项目"));
    tap(await workspace(latestFolder));
    await control("没有子目录");
    await appText(join(root, latestFolder));
    await request("/mobile/access", { id: reader.id, root: "" });
    await waitForControl(
      "removed share without the old path or folder actions",
      (node, tree) =>
        node.includes('package="' + pkg + '"') &&
        node.includes(english.messages["电脑已停止共享目录，请在电脑上重新授权。"]) &&
        !tree.includes(latestFolder) &&
        !tree.includes('="' + english.messages["选择此目录"] + '"') &&
        !tree.includes('="' + english.messages["新建文件夹"] + '"'),
    );
    back();
    console.log("Android browsed a folder unique to the new share and detected its removal in the picker");
    await checkUnsharedProjects(reader);
    tap(await projectRow(other));
    tap(await control("产物与目录", true));
    const deniedName = "desktop-only.txt";
    const deniedText = "Desktop project";
    tap(await appText(deniedName, true));
    await previewVisible(deniedText, phoneText);
    const confirmSave = await saveDialog(deniedName);
    await request("/mobile/revoke", { id: reader.id });
    await delayDesktop(async () => {
      tap(confirmSave);
      await pausedPreview(checkingAccess, deniedText, deniedName);
    });
    await waitForControl(
      "revoked pairing without the open preview",
      (node, tree) =>
        node.includes('package="' + pkg + '"') &&
        node.includes(english.messages["访问已撤销，请移除此电脑并重新配对。"]) &&
        previewHidden(tree, deniedText, deniedName) &&
        !tree.includes(other),
    );
    await checkSavedComputer(reader, address);
    assert.deepEqual((await request("/mobile")).devices.map((d) => d.id), [replacement.id]);
    console.log("Android blocked Save after revocation, preserved the previous copy and left " +
      checkFailedSave(savedFiles, deniedName));
    await restartRevokedOffline(reader, address);
    await request("/mobile/start", { path: address });
    console.log("Android retained the revoked pairing ID offline after returning from system Save");
  } finally {
    if (emulator.exitCode === null && !emulator.signalCode) {
      const exited = once(emulator, "exit");
      emulator.kill();
      const timer = setTimeout(() => emulator.kill("SIGKILL"), 10_000);
      await exited;
      clearTimeout(timer);
    }
    rmSync(camera, { force: true });
  }
}

// Reopen the paired workspace in the actual NSIS app. Use Windows UI Automation
// so WebView2 doesn't need a debug port or access to the service's startup pipe.
async function openPhoneSettings(device, secondRoot, port, existing, created, androidRequest) {
  function pairedIDs() {
    const store = new DatabaseSync(join(home, "one-ide.db"), { readOnly: true });
    try {
      return store.prepare("SELECT id FROM mobile_devices ORDER BY id").all().map((row) => row.id);
    } finally {
      store.close();
    }
  }
  const originalIDs = pairedIDs();
  assert.equal(originalIDs.length, 2);
  const script = `
    using namespace System.Windows.Automation
    $ErrorActionPreference = 'Stop'
    Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
    # Node and the Android transport both write UTF-8, independent of the host code page.
    [Console]::SetIn([IO.StreamReader]::new([Console]::OpenStandardInput(), [Text.Encoding]::UTF8))
    $regular = Start-Process -FilePath (Join-Path $env:ONE_IDE_SMOKE_RELEASE_DIR 'one-ide.exe') -PassThru
    function Wait-Control([string]$name, [switch]$probe, [int]$timeoutSeconds = 30, [switch]$button) {
      $match = [PropertyCondition]::new([AutomationElement]::NameProperty, $name)
      if ($button) {
        # The Settings heading can still be present during the closing animation.
        $match = [AndCondition]::new($match, [PropertyCondition]::new([AutomationElement]::ControlTypeProperty, [ControlType]::Button))
      }
      $deadline = [DateTime]::UtcNow.AddSeconds($timeoutSeconds)
      if ($probe) { $deadline = [DateTime]::UtcNow.AddSeconds(3) }
      do {
        $app.Refresh()
        if ($app.HasExited) { throw "One IDE exited while waiting for $name" }
        if ($app.MainWindowHandle -ne [IntPtr]::Zero) {
          $window = [AutomationElement]::FromHandle($app.MainWindowHandle)
          $item = $window.FindFirst([TreeScope]::Descendants, $match)
          if ($item -and $item.Current.IsEnabled) { return $item }
        }
        Start-Sleep -Milliseconds 200
      } while ([DateTime]::UtcNow -lt $deadline)
      if ($probe) { return $null }
      throw "Missing enabled control in One IDE: $name"
    }
    function Open-PhoneTab([string]$build) {
      $settings = Wait-Control 'Settings' -button
      $settings.SetFocus()
      $settings.GetCurrentPattern([InvokePattern]::Pattern).Invoke()
      $tab = Wait-Control 'Phone' -probe
      if (!$tab) {
        # On startup WebView2 can expose Settings before it handles the first invoke.
        # A successful open makes the original page inert and exposes a Settings heading.
        $current = Wait-Control 'Settings' -probe
        if ($current -and !$current.Current.IsOffscreen -and
            $current.Current.ControlType -eq [ControlType]::Button -and
            [Automation]::Compare($settings, $current)) {
          $current.GetCurrentPattern([InvokePattern]::Pattern).Invoke()
          Write-Output 'Windows repeated Settings on the same enabled startup button'
        }
        $tab = Wait-Control 'Phone'
      }
      $tab.GetCurrentPattern([SelectionItemPattern]::Pattern).Select()
      $null = Wait-Control $build
    }
    function Select-AgentsTab {
      $agents = (Wait-Control 'Local agents').GetCurrentPattern([SelectionItemPattern]::Pattern)
      $agents.Select()
      $deadline = [DateTime]::UtcNow.AddSeconds(10)
      while (!$agents.Current.IsSelected) {
        if ([DateTime]::UtcNow -gt $deadline) { throw 'Local agents tab did not open' }
        Start-Sleep -Milliseconds 100
      }
      return $agents
    }
    function Wait-PairingTime([int]$below) {
      $text = [PropertyCondition]::new([AutomationElement]::ControlTypeProperty, [ControlType]::Text)
      $deadline = [DateTime]::UtcNow.AddSeconds(10)
      do {
        $window = [AutomationElement]::FromHandle($app.MainWindowHandle)
        foreach ($item in $window.FindAll([TreeScope]::Descendants, $text)) {
          if ($item.Current.Name -match '^([0-2]):([0-5][0-9]) left[.]') {
            $seconds = 60 * [int]$Matches[1] + [int]$Matches[2]
            if ($seconds -gt 0 -and $seconds -lt $below) { return $seconds }
          }
        }
        Start-Sleep -Milliseconds 250
      } while ([DateTime]::UtcNow -lt $deadline)
      throw 'Pairing countdown missing or stalled'
    }
    function Wait-PairingImage([switch]$enlarged) {
      if ($enlarged) {
        # WebView2 can expose a button with aria-haspopup as an expandable control.
        $button = Wait-Control 'Enlarge QR code'
        $popup = $null
        if ($button.TryGetCurrentPattern([ExpandCollapsePattern]::Pattern, [ref]$popup)) {
          $popup.Expand()
        } else {
          $button.GetCurrentPattern([InvokePattern]::Pattern).Invoke()
        }
        $image = Wait-Control 'Enlarged one-time pairing code'
      } else {
        (Wait-Control 'Copy pairing details').SetFocus()
        $image = Wait-Control 'One-time pairing code for One IDE'
      }
      $scroll = $null
      if ($image.TryGetCurrentPattern([ScrollItemPattern]::Pattern, [ref]$scroll)) {
        $scroll.ScrollIntoView()
      }
      $null = Wait-PairingTime (Wait-PairingTime 121)
      return $image
    }
    function Get-PairingBounds($image) {
      $qr = $image.Current.BoundingRectangle
      if ($image.Current.IsOffscreen -or $qr.Width -le 0 -or [Math]::Abs($qr.Width - $qr.Height) -gt 1) {
        throw 'Pairing QR code was missing or distorted in WebView2'
      }
      return $qr
    }
    function Grant-FirstPhoneCommands {
      $commands = Wait-Control "Command access for Android (Pairing ID $first)"
      $toggle = $null
      if ($commands.TryGetCurrentPattern([TogglePattern]::Pattern, [ref]$toggle)) {
        $toggle.Toggle()
      } else {
        $commands.GetCurrentPattern([InvokePattern]::Pattern).Invoke()
      }
      $null = Wait-Control "Check pairing ID $first on the phone"
      (Wait-Control 'Allow commands').GetCurrentPattern([InvokePattern]::Pattern).Invoke()
      Revoke-Phone $first -cancel
    }
    function Open-Preview {
      $script:app = Start-Process -FilePath (Join-Path $env:ONE_IDE_SMOKE_INSTALL_DIR 'one-ide-preview.exe') -PassThru
      Open-PhoneTab "One IDE Preview $version"
      if ($app.MainWindowTitle -ne 'One IDE Preview') { throw 'Missing preview window title' }
    }
    function Close-Preview {
      if (!$app.CloseMainWindow() -or !$app.WaitForExit(15000) -or $app.ExitCode -ne 0) {
        throw 'One IDE Preview did not close normally'
      }
    }
    # The hosted shell exposes Select Folder as a disabled UIA pane.
    # Use only native controls of the dialog matching this app and phone.
    Add-Type -Namespace Smoke -Name FolderPicker -MemberDefinition @'
public delegate bool Visit(IntPtr child, IntPtr data);
[DllImport("user32.dll")]
public static extern bool EnumChildWindows(IntPtr window, Visit visit, IntPtr data);
[DllImport("user32.dll", CharSet = CharSet.Unicode)]
public static extern int GetClassName(IntPtr window, System.Text.StringBuilder name, int size);
[DllImport("user32.dll", CharSet = CharSet.Unicode, EntryPoint = "SendMessageW", ExactSpelling = true)]
public static extern IntPtr Send(IntPtr window, int message, IntPtr size, System.Text.StringBuilder text);
[DllImport("user32.dll")]
public static extern IntPtr GetDlgItem(IntPtr dialog, int id);
[DllImport("user32.dll")]
public static extern bool IsWindowEnabled(IntPtr window);
[DllImport("user32.dll")]
public static extern bool IsWindowVisible(IntPtr window);
[DllImport("user32.dll", ExactSpelling = true)]
public static extern bool PostMessageW(IntPtr dialog, uint message, IntPtr command, IntPtr control);
'@
    function Set-PickerPath($dialog, $handle, [string]$path) {
      # The folder edit sits below the file list. Exclude the address and
      # search boxes and require a single match before writing anything.
      $bounds = $dialog.Current.BoundingRectangle
      $edits = [Collections.Generic.List[IntPtr]]::new()
      $null = [Smoke.FolderPicker]::EnumChildWindows($handle, {
        param($window, $data)
        $class = [Text.StringBuilder]::new(64)
        $null = [Smoke.FolderPicker]::GetClassName($window, $class, $class.Capacity)
        if ($class.ToString() -eq 'Edit' -and [Smoke.FolderPicker]::IsWindowEnabled($window)) {
          $box = [AutomationElement]::FromHandle($window).Current.BoundingRectangle
          if (!$box.IsEmpty -and $box.Top -gt $bounds.Top + $bounds.Height / 2) { $edits.Add($window) }
        }
        return $true
      }, [IntPtr]::Zero)
      if ($edits.Count -ne 1) { return $false }
      # The shell can refresh the edit while opening its initial folder.
      # Confirm only if the full path survives until the next picker poll.
      $text = [Text.StringBuilder]::new(1024)
      $null = [Smoke.FolderPicker]::Send($edits[0], 0x000D, [IntPtr]::new($text.Capacity), $text) # WM_GETTEXT
      if ($text.ToString() -ceq $path) { return $true }
      $null = $text.Clear().Append($path)
      $null = [Smoke.FolderPicker]::Send($edits[0], 0x000C, [IntPtr]::Zero, $text) # WM_SETTEXT
      return $false
    }
    function Select-PhoneFolder([string]$label, [string]$path, [string]$child, [switch]$cancel) {
      $owner = [AutomationElement]::FromHandle($app.MainWindowHandle)
      $action = if ($child) { 'Change' } else { 'Choose' }
      $command = if ($cancel) { 2 } else { 1 } # IDCANCEL or IDOK
      $caption = if ($cancel) { 'Cancel' } else { 'Select Folder' }
      (Wait-Control "$action folder for $label").GetCurrentPattern([InvokePattern]::Pattern).Invoke()
      $title = "Allow $label to open and create projects in this folder"
      $match = [AndCondition]::new(
        [PropertyCondition]::new([AutomationElement]::ProcessIdProperty, $app.Id),
        [PropertyCondition]::new([AutomationElement]::NameProperty, $title))
      if ($child) { $folder = [PropertyCondition]::new([AutomationElement]::NameProperty, $child) }
      $selected = $false
      $pending = [IntPtr]::Zero
      $deadline = [DateTime]::UtcNow.AddSeconds(15)
      do {
        Start-Sleep -Milliseconds 200
        if ($pending -ne [IntPtr]::Zero -and ![Smoke.FolderPicker]::IsWindowVisible($pending)) { return }
        $dialog = [AutomationElement]::RootElement.FindFirst([TreeScope]::Children, $match)
        if (!$dialog) { $dialog = $owner.FindFirst([TreeScope]::Descendants, $match) }
        if (!$dialog) { continue }
        $handle = [IntPtr]::new($dialog.Current.NativeWindowHandle)
        if ($handle -eq [IntPtr]::Zero) { throw 'Missing native picker handle' }
        if ($pending -ne [IntPtr]::Zero -and $handle -ne $pending) { throw 'Folder picker changed' }
        $button = [Smoke.FolderPicker]::GetDlgItem($handle, $command)
        if ($button -eq [IntPtr]::Zero -or ![Smoke.FolderPicker]::IsWindowEnabled($button)) { continue }
        if ([AutomationElement]::FromHandle($button).Current.Name -ne $caption) {
          throw "Expected $caption on the Windows folder picker"
        }
        if ($child) {
          foreach ($item in $dialog.FindAll([TreeScope]::Descendants, $folder)) {
            $selection = $null
            if (!$item.TryGetCurrentPattern([SelectionItemPattern]::Pattern, [ref]$selection)) { continue }
            $selected = $selection.Current.IsSelected
            if (!$selected) { $selection.Select() }
            break
          }
        } else {
          $selected = Set-PickerPath $dialog $handle $path
        }
        if (!$selected) { continue }
        # WM_COMMAND. No keyboard input goes to the foreground window.
        if (![Smoke.FolderPicker]::PostMessageW($handle, 0x0111, [IntPtr]::new($command), $button)) {
          throw "Windows did not accept $caption"
        }
        if ($path) {
          if ($pending -eq [IntPtr]::Zero) {
            Write-Output 'Windows posted the first folder confirmation'
          } else {
            Write-Output 'Windows posted the second folder confirmation after checking the same dialog and path'
          }
        }
        # The initial path entry may leave the picker open. Recheck the
        # same dialog, button and full path before one more confirmation.
        $retry = !$cancel -and $path -and $pending -eq [IntPtr]::Zero
        $pending = $handle
        $settled = [DateTime]::UtcNow.AddSeconds(2)
        while ([Smoke.FolderPicker]::IsWindowVisible($handle)) {
          if ([DateTime]::UtcNow -ge $deadline) { throw "$action folder dialog stayed open after $caption" }
          if ($retry -and [DateTime]::UtcNow -ge $settled) { break }
          Start-Sleep -Milliseconds 100
        }
        if (![Smoke.FolderPicker]::IsWindowVisible($handle)) { return }
        Write-Output 'Windows kept the first folder picker open, rechecking the path'
      } while ([DateTime]::UtcNow -lt $deadline)
      if (!$dialog) { throw 'Missing Windows folder picker for the paired phone' }
      if ($button -eq [IntPtr]::Zero -or ![Smoke.FolderPicker]::IsWindowEnabled($button)) {
        throw "Missing enabled $caption button on the folder picker"
      }
      throw "Windows did not accept the selection for $action folder"
    }
    function Read-PhoneReply($phone) {
      $reply = $phone.StandardOutput.ReadLineAsync()
      if (!$reply.Wait(20000) -or !$reply.Result) { throw 'Missing response from the Android client' }
      return $reply.Result
    }
    function Read-PairingCode($phone, $image) {
      # Re-read the same element's physical bounds for each frame without issuing another code.
      do {
        $qr = Get-PairingBounds $image
        $phone.StandardInput.WriteLine(@([int]$qr.X, [int]$qr.Y, [int]$qr.Width, [int]$qr.Height) -join ' ')
        $reply = Read-PhoneReply $phone
        if ($reply -eq 'recapture') { Start-Sleep -Milliseconds 350 }
      } while ($reply -eq 'recapture')
      return $reply
    }
    $timeoutNotice = 'Phone confirmation timed out. No device was added. Choose Pair phone to scan again.'
    function Wait-PhoneConfirmation {
      $null = Wait-Control 'Waiting for phone confirmation'
      $null = Wait-Control 'Leaving Settings cancels pairing. If disconnected, generate a new code.'
      $null = Wait-Control 'Generate new pairing code' -button
      $null = Wait-Control 'Cancel pairing' -button
      $window = [AutomationElement]::FromHandle($app.MainWindowHandle)
      foreach ($name in @('Copy pairing details', 'One-time pairing code for One IDE', 'Enlarged one-time pairing code', $timeoutNotice)) {
        $match = [PropertyCondition]::new([AutomationElement]::NameProperty, $name)
        if ($window.FindFirst([TreeScope]::Descendants, $match)) { throw "Stale pairing control: $name" }
      }
    }
    function Wait-ConfirmationExpiry($phone) {
      (Wait-Control 'Pair phone' -button).GetCurrentPattern([InvokePattern]::Pattern).Invoke()
      $qr = Wait-PairingImage
      $before = Wait-PairingTime 121
      $elapsed = [Diagnostics.Stopwatch]::StartNew()
      # Leave enough time between issue and submission to catch a renewed deadline.
      Start-Sleep -Seconds 15
      if ((Read-PairingCode $phone $qr) -ne 'submitted') { throw 'Missing Android receipt' }
      Wait-PhoneConfirmation
      $waiting = Wait-PairingTime 121
      if ([Math]::Abs($before - $waiting - $elapsed.Elapsed.TotalSeconds) -gt 2) {
        throw 'Submitting the QR changed the confirmation deadline'
      }
      $null = Wait-Control $timeoutNotice -timeoutSeconds 125
      $seconds = [Math]::Round($elapsed.Elapsed.TotalSeconds, 1)
      if ($seconds -lt ($before - 1) -or $seconds -gt ($before + 8)) { throw 'Unexpected confirmation deadline' }
      $null = Wait-Control 'Pair phone' -button
      $phone.StandardInput.WriteLine('timed-out')
      if ((Read-PhoneReply $phone) -ne 'rejected') { throw 'Expired confirmation was accepted' }
      [Console]::WriteLine('verify-expired')
      if ([Console]::ReadLine() -ne 'unchanged') { throw 'Expired confirmation changed paired devices' }
      if (Wait-Control 'Cancel pairing' -probe) { throw 'Expired confirmation still active' }
      $null = Wait-Control $timeoutNotice
      Write-Output "Windows confirmation timed out after $seconds seconds ($before before submission, $waiting waiting), late confirmation returned 401"
    }
    function Switch-PairingTab($phone, $image) {
      $before = Wait-PairingTime 121
      $elapsed = [Diagnostics.Stopwatch]::StartNew()
      if ($image) {
        if ((Read-PairingCode $phone $image) -ne 'submitted') { throw 'Missing Android receipt' }
        Wait-PhoneConfirmation
      }
      $agents = Select-AgentsTab
      # Several ticks distinguish the original deadline from a paused or reset timer.
      Start-Sleep -Seconds 5
      if (!$agents.Current.IsSelected) { throw 'Local agents tab did not open' }
      (Wait-Control 'Phone').GetCurrentPattern([SelectionItemPattern]::Pattern).Select()
      if ($image) { Wait-PhoneConfirmation }
      $after = Wait-PairingTime 121
      if ([Math]::Abs(($before - $after) - $elapsed.Elapsed.TotalSeconds) -gt 2) {
        throw "Pairing countdown paused or reset across tabs ($before to $after seconds)"
      }
      return "$before to $after seconds"
    }
    function Revoke-Phone([string]$id, [switch]$cancel) {
      (Wait-Control "Revoke access for Android (Pairing ID $id)").GetCurrentPattern([InvokePattern]::Pattern).Invoke()
      $null = Wait-Control "Check pairing ID $id on the phone"
      $action = if ($cancel) { 'Cancel' } else { 'Confirm revocation' }
      (Wait-Control $action -button).GetCurrentPattern([InvokePattern]::Pattern).Invoke()
    }
    function Restrict-Phone([string]$id) {
      [Console]::WriteLine("restrict $id")
      if ([Console]::ReadLine() -ne 'restricted') { throw 'Missing temporary permission change' }
      $null = Wait-Control "Restore workspace access for Android (Pairing ID $id)" -button
    }
    function Restore-Phone([string]$id, [string]$folder, [switch]$cancel) {
      $label = "Android (Pairing ID $id)"
      (Wait-Control "Restore workspace access for $label" -button).GetCurrentPattern([InvokePattern]::Pattern).Invoke()
      $null = Wait-Control "Check pairing ID $id on the phone"
      $scope = if ($folder) { $folder } else { 'No folder is shared. This phone still cannot add projects.' }
      $null = Wait-Control $scope
      $action = if ($cancel) { 'Cancel' } else { 'Confirm restoration' }
      (Wait-Control $action -button).GetCurrentPattern([InvokePattern]::Pattern).Invoke()
      if (!$cancel) { $null = Wait-Control "Command access for $label" }
    }
    function Pair-WhileAway($phone, [string]$previous) {
      (Wait-Control 'Pair phone').GetCurrentPattern([InvokePattern]::Pattern).Invoke()
      if ((Read-PairingCode $phone (Wait-PairingImage)) -ne 'decoded') { throw 'Cannot read the code before switching away' }
      $agents = Select-AgentsTab
      $phone.StandardInput.WriteLine('away')
      $id = Read-PhoneReply $phone
      if (!$agents.Current.IsSelected) { throw 'Pairing unexpectedly changed the selected tab' }
      if ($id -cnotmatch '^[A-Z2-7]{8}$' -or $id -in @($first, $previous)) { throw 'Expected a distinct phone ID' }
      (Wait-Control 'Phone').GetCurrentPattern([SelectionItemPattern]::Pattern).Select()
      if (Wait-Control 'Copy pairing details' -probe) { throw 'The used code could still be copied on return' }
      $null = Wait-Control 'Pair phone'
      $null = Wait-Control "Choose folder for Android (Pairing ID $id)"
      $null = Wait-Control $firstRoot
      Write-Output 'Windows returned from Local agents with the new Android ID, no inherited grants and no copy action for the used code'
      Restrict-Phone $id
      Revoke-Phone $id -cancel
      $null = Wait-Control "Restore workspace access for Android (Pairing ID $id)" -button
      $phone.StandardInput.WriteLine('cancelled')
      if ((Read-PhoneReply $phone) -ne 'restricted') { throw 'Cancellation changed phone access' }
      Write-Output 'Windows cancelled revocation for the restricted phone and Android still received 503 without a revocation notification'
      Revoke-Phone $id
      $phone.StandardInput.WriteLine('revoke')
      if ((Read-PhoneReply $phone) -ne 'retained') { throw 'Expected independent revocation' }
      $null = Wait-Control "Choose folder for Android (Pairing ID $previous)"
      Write-Output 'Windows revoked only the phone paired on another tab, returning 401 for it and 200 for the previous phone'
    }
    function Scan-Invitation([int]$port, [string]$secondRoot) {
      $phone = [Diagnostics.Process]::new()
      $phone.StartInfo.FileName = 'java'
      $phone.StartInfo.Arguments = "-Dsun.java2d.uiScale=1 -cp phone/build/install/phone/lib/* dev.onecli.ide.Phone --window $port"
      $phone.StartInfo.UseShellExecute = $false
      $phone.StartInfo.CreateNoWindow = $true
      $phone.StartInfo.RedirectStandardInput = $true
      $phone.StartInfo.RedirectStandardOutput = $true
      $phone.StartInfo.StandardOutputEncoding = [Text.Encoding]::UTF8
      $null = $phone.Start()
      try {
        if ((Read-PairingCode $phone (Wait-PairingImage)) -ne 'decoded') { throw 'Cannot read the code before cancellation' }
        (Wait-Control 'Cancel pairing').GetCurrentPattern([InvokePattern]::Pattern).Invoke()
        $null = Wait-Control 'Pair phone'
        $phone.StandardInput.WriteLine('cancelled')
        if ((Read-PhoneReply $phone) -ne 'rejected') { throw 'Expected the cancelled code to fail' }
        Write-Output 'Windows rejected the decoded QR after Cancel pairing and before issuing another code'
        # Let the enlarged code expire naturally before asking for another one.
        $elapsed = [Diagnostics.Stopwatch]::StartNew()
        (Wait-Control 'Pair phone').GetCurrentPattern([InvokePattern]::Pattern).Invoke()
        $expiring = Wait-PairingImage -enlarged
        if ((Read-PairingCode $phone $expiring) -ne 'decoded') { throw 'Cannot read the code before expiry' }
        $null = Wait-Control 'Pair phone' -timeoutSeconds 135
        if ($elapsed.Elapsed.TotalSeconds -lt 119) { throw 'Pairing code disappeared too early' }
        $phone.StandardInput.WriteLine('expired')
        if ((Read-PhoneReply $phone) -ne 'rejected') { throw 'Expected the expired code to fail' }
        Write-Output 'Windows closed the enlarged QR at expiry and rejected it before a fresh invitation'
        (Wait-Control 'Pair phone').GetCurrentPattern([InvokePattern]::Pattern).Invoke()
        if ((Read-PairingCode $phone (Wait-PairingImage)) -ne 'decoded') { throw 'Cannot read the code before leaving Settings' }
        (Wait-Control 'Back to project').GetCurrentPattern([InvokePattern]::Pattern).Invoke()
        $null = Wait-Control 'Settings' -button
        $phone.StandardInput.WriteLine('closed')
        if ((Read-PhoneReply $phone) -ne 'rejected') { throw 'Expected leaving Settings to invalidate the code' }
        Write-Output 'Windows rejected the unused QR after leaving Settings before reopening the page'
        Open-PhoneTab "One IDE Preview $version"
        (Wait-Control 'Pair phone').GetCurrentPattern([InvokePattern]::Pattern).Invoke()
        if ((Read-PairingCode $phone (Wait-PairingImage)) -ne 'submitted') { throw 'Missing Android receipt' }
        Wait-PhoneConfirmation
        (Wait-Control 'Back to project').GetCurrentPattern([InvokePattern]::Pattern).Invoke()
        $null = Wait-Control 'Settings' -button
        $phone.StandardInput.WriteLine('left')
        if ((Read-PhoneReply $phone) -ne 'rejected') { throw 'Expected late confirmation to fail' }
        [Console]::WriteLine('verify-late-confirmation')
        if ([Console]::ReadLine() -ne 'unchanged') { throw 'Late confirmation changed paired devices' }
        Write-Output 'Windows hid the used QR and copy action, then rejected late confirmation with 401 after leaving Settings'
        Open-PhoneTab "One IDE Preview $version"
        # Leave immediately without waiting for the QR, then request one from the reopened page.
        (Wait-Control 'Pair phone').GetCurrentPattern([InvokePattern]::Pattern).Invoke()
        (Wait-Control 'Back to project').GetCurrentPattern([InvokePattern]::Pattern).Invoke()
        Open-PhoneTab "One IDE Preview $version"
        $null = Wait-Control "Pairing ID $first"
        $null = Wait-Control $firstRoot
        Write-Output 'Windows reopened Settings after a quick exit and retained the original phone and folder'
        Wait-ConfirmationExpiry $phone
        (Wait-Control 'Pair phone').GetCurrentPattern([InvokePattern]::Pattern).Invoke()
        $qr = Wait-PairingImage
        if ((Read-PairingCode $phone $qr) -ne 'decoded') { throw 'Cannot read the settings QR code' }
        $countdown = Switch-PairingTab
        $qr = Wait-PairingImage
        if ((Read-PairingCode $phone $qr) -ne 'unchanged') { throw 'Expected the same QR after switching tabs' }
        Write-Output "Windows kept the same QR across settings tabs and the countdown went from $countdown"
        $normalWidth = (Get-PairingBounds $qr).Width
        $large = Wait-PairingImage -enlarged
        if ((Get-PairingBounds $large).Width -le $normalWidth) { throw 'Pairing code did not enlarge' }
        $countdown = Switch-PairingTab $phone $large
        [Console]::WriteLine('verify-pending')
        if ([Console]::ReadLine() -ne 'unchanged') { throw 'Device registered before confirmation' }
        $phone.StandardInput.WriteLine('returned')
        $id = Read-PhoneReply $phone
        if ($id -cnotmatch '^[A-Z2-7]{8}$' -or $id -eq $first) { throw 'Expected a new pairing ID' }
        $label = "Android (Pairing ID $id)"
        $null = Wait-Control "Choose folder for $label"
        $null = Wait-Control 'Pair phone'
        [Console]::WriteLine("confirmed $id")
        if ([Console]::ReadLine() -ne 'added') { throw 'Expected one new phone after confirmation' }
        Write-Output "Windows kept the pending receipt across tabs from $countdown and registered one phone on return"
        Write-Output 'Android decoded the same invitation in both Windows QR sizes and pairing dismissed the enlarged view'
        Grant-FirstPhoneCommands
        Pair-WhileAway $phone $id
        if (!$secondRoot) { throw 'Missing temporary folder for the scanned phone' }
        Select-PhoneFolder $label -path $secondRoot
        $null = Wait-Control $secondRoot
        Write-Output 'Windows granted the scanned phone its first folder through the native picker'
        Close-Preview
        Open-Preview
        $folder = Wait-Control $secondRoot
        $remove = Wait-Control "Remove folder for $label"
        if ($folder.Current.BoundingRectangle.Height -le $remove.Current.BoundingRectangle.Height) {
          throw 'Shared folder path did not wrap in WebView2'
        }
        # Highlight a different folder, cancel and wait for the desktop to finish
        # processing the dialog before checking the original grant on the phone.
        Select-PhoneFolder $label -child 'Project B' -cancel
        $null = Wait-Control "Change folder for $label"
        $null = Wait-Control $secondRoot
        $phone.StandardInput.WriteLine()
        if ((Read-PhoneReply $phone) -cne $secondRoot.Replace('\\', '/')) {
          throw 'Android and Windows displayed different shared folders'
        }
        Write-Output 'Android browsed the Windows share with Chinese text, spaces, + and # after restart'
        Write-Output 'Windows kept the original phone grant after cancelling a selected folder change'
        Select-PhoneFolder $label -child 'Project B'
        $selected = Join-Path $secondRoot 'Project B'
        $null = Wait-Control $selected
        $phone.StandardInput.WriteLine()
        if ((Read-PhoneReply $phone) -cne $selected.Replace('\\', '/')) {
          throw 'Android did not receive the folder selected in Windows'
        }
        Write-Output 'Android rejected the previous path and created a project under the new Windows share'
        (Wait-Control "Remove folder for $label").GetCurrentPattern([InvokePattern]::Pattern).Invoke()
        $null = Wait-Control "Choose folder for $label"
        $phone.StandardInput.WriteLine()
        if ((Read-PhoneReply $phone) -ne 'removed') { throw 'Android still had folder access' }
        $null = Wait-Control "Change folder for Android (Pairing ID $first)"
        $null = Wait-Control $firstRoot
        Write-Output 'Windows removed only the second Android folder and Android read the full manifest and matching byte range'
        Restrict-Phone $id
        $phone.StandardInput.WriteLine('restricted')
        if ((Read-PhoneReply $phone) -ne 'suspended') { throw 'Expected a temporary access failure' }
        Restore-Phone $id
        $null = Wait-Control "Choose folder for $label"
        $phone.StandardInput.WriteLine('restored')
        if ((Read-PhoneReply $phone) -ne 'restored') { throw 'Unexpected permissions after restoration' }
        Write-Output 'Windows restored the same Android ID after 503 with the manifest unchanged, removed folder 400 and commands 403'
        Revoke-Phone $id
        if (!$phone.WaitForExit(20000) -or $phone.ExitCode -ne 0) { throw 'Phone did not confirm revocation' }
        Write-Output 'Android detected revocation on the Windows download before polling and signalled it once across file and workspace 401s'
      } finally {
        if (!$phone.HasExited) { $phone.Kill() }
        $phone.Dispose()
      }
    }
    try {
      # Keep the regular app running while opening the paired preview.
      $app = $regular
      $version = [Console]::ReadLine()
      Open-PhoneTab "One IDE $version"
      $null = Wait-Control 'Turn on and pair'
      if (!(Test-Path -LiteralPath (Join-Path $env:USERPROFILE '.one-ide\\one-ide.db'))) {
        throw 'Regular desktop did not open its own database'
      }
      Open-Preview
      Write-Output 'Windows showed both installed app names, versions and checkout revisions'
      $null = Wait-Control 'Android'
      $null = Wait-Control 'iPhone'
      $first = [Console]::ReadLine()
      $firstRoot = [Console]::ReadLine()
      $secondRoot = [Console]::ReadLine()
      $paths = @([Console]::ReadLine(), [Console]::ReadLine())
      $null = Wait-Control "Pairing ID $first"
      $null = Wait-Control $firstRoot
      $label = "Android (Pairing ID $first)"
      $null = Wait-Control "Restore workspace access for $label" -button
      if (Wait-Control "Command access for $label" -probe) { throw 'Unreadable permission exposed a switch' }
      Restore-Phone $first $firstRoot -cancel
      Restore-Phone $first $firstRoot
      $null = Wait-Control $firstRoot
      [Console]::WriteLine('verify-restoration')
      $port = [Console]::ReadLine()
      if (!$port) { throw 'Missing restoration check' }
      $loopback = [System.Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces() |
        Where-Object { $_.NetworkInterfaceType -eq 'Loopback' } | Select-Object -First 1
      if (!$loopback.Name) { throw 'Missing Windows loopback adapter name' }
      $null = Wait-Control $loopback.Name
      (Wait-Control 'Pair phone').GetCurrentPattern([InvokePattern]::Pattern).Invoke()
      $null = Get-PairingBounds (Wait-PairingImage)
      (Wait-Control 'Copy pairing details').GetCurrentPattern([InvokePattern]::Pattern).Invoke()
      $null = Wait-Control 'Pairing details copied'
      Set-Clipboard -Value ' '
      (Wait-Control 'Generate new pairing code').GetCurrentPattern([InvokePattern]::Pattern).Invoke()
      $null = Wait-Control 'Scan with One IDE on your phone'
      Scan-Invitation $port $secondRoot
      (Wait-Control 'Turn off').GetCurrentPattern([InvokePattern]::Pattern).Invoke()
      $null = Wait-Control 'Turn on'
      (Wait-Control 'Connection options').GetCurrentPattern([InvokePattern]::Pattern).Invoke()
      $port = (Wait-Control 'Phone connection port').GetCurrentPattern([ValuePattern]::Pattern)
      $alternate = if ($port.Current.Value -eq '7348') { '7349' } else { '7348' }
      $port.SetValue($alternate)
      (Wait-Control 'Review connection change').GetCurrentPattern([InvokePattern]::Pattern).Invoke()
      $null = Wait-Control 'Change and pair'
      (Wait-Control 'Keep current settings').GetCurrentPattern([InvokePattern]::Pattern).Invoke()
      (Wait-Control 'Turn on').GetCurrentPattern([InvokePattern]::Pattern).Invoke()
      $null = Wait-Control 'Pair phone'
      (Wait-Control 'Back to project').GetCurrentPattern([InvokePattern]::Pattern).Invoke()
      $settings = Wait-Control 'Settings' -button
      foreach ($path in $paths) {
        $row = Wait-Control "phoneDraft, $path"
        if ($row.Current.BoundingRectangle.Height -le $settings.Current.BoundingRectangle.Height) {
          throw 'Missing wrapped project path in the Windows sidebar'
        }
      }
      Write-Output 'Windows showed the existing and phone-created projects with distinct paths under the same name'
      Close-Preview
      if ($regular.HasExited -or !$regular.CloseMainWindow() -or !$regular.WaitForExit(15000) -or $regular.ExitCode -ne 0) {
        throw 'One IDE did not stay open independently of the preview'
      }
      Write-Output 'Windows regular and preview desktops ran side by side with separate phone settings'
    } finally {
      foreach ($process in @($app, $regular)) {
        if ($process -and !$process.HasExited) { $process.Kill() }
      }
    }
  `;
  const regularDB = join(profile, ".one-ide", "one-ide.db");
  assert.ok(!existsSync(regularDB), "Preview opened the regular database");
  // Keep the inline command below the Windows command-line limit. Stdin carries the UI handshake.
  const command = script.replace(/^ +/gm, "");
  const desktopUI = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], {
    cwd: work,
    env: {
      ...desktopEnv,
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: "--force-renderer-accessibility --lang=en-US",
    },
    stdio: ["pipe", "pipe", "inherit"],
    timeout: 150_000 + 2 * 120_000, // Let both the unused QR and the pending receipt expire naturally.
  });
  const exited = once(desktopUI, "close");
  desktopUI.stdin.write(
    [hostedVersion(), device.pairingRef, device.root, secondRoot, existing, created, ""].join("\n"),
  );
  // Synchronize with the actual dialogs, without reading WebView2 state or
  // passing the paired client's credentials to the UI automation process.
  try {
    for await (const line of createInterface({ input: desktopUI.stdout })) {
      if (["verify-restoration", "verify-late-confirmation", "verify-expired", "verify-pending"].includes(line)) {
        const response = await androidRequest("/state");
        assert.equal(response.status, 200);
        const access = JSON.parse(response.data).mobile;
        assert.equal(access.pairingRef, device.pairingRef);
        assert.equal(access.root, device.root.split(sep).join("/"));
        assert.equal(access.commands, false);
        if (line === "verify-restoration") {
          console.log("Windows restored the original Android ID and folder with commands off after cancellation and confirmation");
          desktopUI.stdin.write(port + "\n");
        } else {
          const currentIDs = pairedIDs();
          assert.ok(currentIDs.length === originalIDs.length && currentIDs.every((id, i) => id === originalIDs[i]),
            "Unconfirmed pairing changed the original device list");
          console.log(line === "verify-pending"
            ? "Windows retained only the original devices, Android folder and commands off while awaiting confirmation"
            : "Windows kept exactly two original devices and the same Android ID, folder and commands off before reissue");
          desktopUI.stdin.write("unchanged\n");
        }
      } else if (line.startsWith("confirmed ")) {
        const currentIDs = pairedIDs();
        const added = currentIDs.filter((id) => !originalIDs.includes(id));
        assert.equal(currentIDs.length, originalIDs.length + 1);
        assert.equal(added.length, 1);
        assert.ok(added[0].slice(0, 8) === line.slice("confirmed ".length), "Unexpected Android pairing ID");
        desktopUI.stdin.write("added\n");
      } else if (line.startsWith("restrict ")) {
        const ref = line.slice("restrict ".length);
        assert.match(ref, /^[A-Z2-7]{8}$/);
        assert.notEqual(ref, device.pairingRef);
        const store = new DatabaseSync(join(home, "one-ide.db"), { readOnly: true });
        try {
          const rows = store.prepare("SELECT id FROM mobile_devices WHERE substr(id,1,8)=?").all(ref);
          assert.equal(rows.length, 1);
          makeCommandAccessUnreadable(rows[0].id, 0);
        } finally {
          store.close();
        }
        desktopUI.stdin.write("restricted\n");
      } else {
        console.log(line);
      }
    }
  } finally {
    if (!desktopUI.stdin.writableEnded) desktopUI.stdin.end();
  }
  assert.equal((await exited)[0], 0, "Windows phone settings failed");
  console.log(
    "Windows WebView2 showed the pairing countdown, copied, replaced and cancelled an invitation",
  );
  console.log("Windows WebView2 cancelled a port change and restarted the original connection");
}

async function boot() {
  // Match the Tauri launch contract, including the private startup pipe. Desktop
  // mode derives its data directory from the OS profile and ignores ONE_IDE_HOME.
  const child = spawn(service, ["--desktop", showDesktop ? "--preview" : "--dev"], {
    cwd: work,
    env: desktopEnv,
  });
  server = child;
  child.stderr.pipe(process.stderr, { end: false });
  child.on("error", (error) => child.stdout.destroy(error));
  const timer = setTimeout(() => child.kill("SIGKILL"), 15_000);
  try {
    const lines = createInterface({ input: child.stdout });
    const first = await lines[Symbol.asyncIterator]().next();
    lines.close();
    child.stdout.resume();
    if (first.done) throw Error("Desktop service exited before startup");
    try {
      ({ url, token } = JSON.parse(first.value));
    } catch {
      throw Error("Invalid desktop startup message");
    }
    if (!existsSync(join(home, "one-ide.db"))) throw Error("Expected an isolated desktop database");
  } finally {
    clearTimeout(timer);
  }
}
async function stopServer() {
  const child = server;
  server = undefined;
  if (!child) return;
  if (child.exitCode !== null || child.signalCode)
    throw Error("Desktop service exited unexpectedly");
  const exited = once(child, "exit");
  const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
  try {
    child.stdin.end();
    const [code] = await exited;
    assert.equal(code, 0, "Desktop service failed to shut down on stdin EOF");
  } finally {
    clearTimeout(timer);
  }
}
async function request(path, input) {
  const response = await fetch(url + path, {
    method: input ? "POST" : "GET",
    body: input instanceof FormData ? input : JSON.stringify(input),
    headers: { Authorization: "Bearer " + token },
  });
  if (!response.ok) throw Error(await response.text());
  return response.json();
}
async function checkPhoneProject(path, ...existing) {
  const { projects } = await request("/state");
  assert.deepEqual(projects.map((p) => p.path), [path, ...existing]);
  assert.ok(existsSync(join(path, "one.manifest.toml")), "Missing phone-created workspace");
  return projects[0].id;
}
async function waitFor(predicate, path = "/state") {
  for (let i = 0; i < 100; i++) {
    const state = await request(path);
    if (state.goals?.[0]?.error) throw Error(state.goals[0].error);
    if (predicate(state)) return state;
    await sleep(100);
  }
  throw Error("Timeout waiting for " + path);
}

try {
  if (installed !== undefined) {
    // Do not let a missing bundled CLI silently fall back to the developer's PATH.
    assert.ok(installed, "Missing One IDE installation directory");
    const dir = realpathSync(installed);
    console.log("Using installed One IDE from", dir);
    const ext = windows ? ".exe" : "";
    const app =
      windows && existsSync(join(dir, "one-ide-preview.exe")) ? "one-ide-preview" : "one-ide";
    for (const name of [app, "one-ide-server", "one", "memoryh-mcp", "memoryh-migrate"]) {
      assert.ok(existsSync(join(dir, name + ext)), "Missing installed binary: " + name);
    }
    service = join(dir, "one-ide-server" + ext);
  } else {
    service = stageSidecars(join(work, "One IDE 桌面"));
  }
  const exchange = prepareAndroid();
  await boot();
  assert.equal((await fetch(url + "/state")).status, 401);
  assert.equal(
    (await fetch(url + "/state", { headers: { Origin: "https://example.org" } })).status,
    403,
  );
  assert.equal((await request("/state")).projects.length, 0);
  // Never bind the smoke service to a real network interface.
  const initialMobile = await request("/mobile");
  assert.equal(initialMobile.running, false);
  if (camera) {
    assert.ok(!initialMobile.hosts.includes(phoneHost), "Private smoke address already in use");
    updatePhoneAddress("add");
    // A disabled adapter can retain its IP. Only offer it after the link comes up.
    const disabled = await request("/mobile");
    assert.ok(!disabled.hosts.includes(phoneHost) && !disabled.adapters[phoneHost]);
    execFileSync("sudo", ["-n", "ip", "link", "set", "one-phone", "up"]);
    const ready = await request("/mobile");
    assert.ok(ready.hosts.includes(phoneHost));
    assert.deepEqual(ready.adapters[phoneHost], ["one-phone"]);
    console.log("Android pairing address became selectable when its adapter came up");
  }
  await assert.rejects(request("/mobile/start", { path: "0.0.0.0:7347" }));
  const reserve = createServer();
  async function freePort(host = phoneHost) {
    reserve.listen(0, host);
    await once(reserve, "listening");
    const free = reserve.address().port;
    await new Promise((resolve) => reserve.close(resolve));
    return free;
  }
  let replaceAddress;
  if (camera) {
    replaceAddress = phoneHost + ":" + (await freePort());
    await request("/mobile/start", { path: "127.0.0.1:" + (await freePort("127.0.0.1")) });
    await pairFromCamera(exchange, replaceAddress);
  }
  const port = await freePort();
  const address = phoneHost + ":" + port;
  async function restartWithBusyPort(whileWaiting) {
    await stopServer();
    reserve.listen(port, phoneHost);
    await once(reserve, "listening");
    try {
      await boot();
      const pending = await request("/mobile");
      assert.equal(pending.address, address);
      assert.equal(pending.running, false);
      assert.equal(pending.retrying, true);
      return await whileWaiting();
    } finally {
      await new Promise((resolve) => reserve.close(resolve));
    }
  }
  // Replace the emulator's endpoint before pairing the two clients below.
  if (camera) await request("/mobile/stop", {});
  await request("/mobile/start", { path: address, replaceAddress });
  if (camera) {
    const changed = await request("/mobile");
    assert.equal(changed.address, address);
    assert.equal(changed.devices.length, 0);
    console.log("Confirmed port change retired the emulator pairing before pairing again");
  }
  const pendingInvitation = await request("/mobile/invite", {});
  const [, , , , pin, pendingCode] = pendingInvitation.code.split(":");
  const leaf = new X509Certificate(Buffer.from(smokeIdentity()[0], "base64"));
  // Apple rejects long-lived TLS certificates before the phone can submit a pairing code.
  assert.ok(leaf.validToDate - leaf.validFromDate <= 365 * 86400000);
  assert.equal(leaf.checkIP(phoneHost), phoneHost);
  assert.equal(createHash("sha256").update(leaf.raw).digest("base64url"), pin);
  function phone(path, credential, body, beforeBody, { discardReply = false } = {}) {
    return new Promise((resolve, reject) => {
      const req = https(
        "https://" + address + path,
        {
          method: body ? "POST" : "GET",
          ca: leaf.toString(),
          agent: false,
          headers: credential ? { Authorization: "Bearer " + credential } : {},
        },
        (res) => {
          if (discardReply) {
            res.destroy();
            resolve({ status: res.statusCode });
            return;
          }
          let data = "";
          res.setEncoding("utf8");
          res.on("data", (part) => (data += part));
          res.on("end", () =>
            resolve({ status: res.statusCode, data, cacheControl: res.headers["cache-control"] }),
          );
        },
      );
      req.on("error", reject);
      const payload = body ? JSON.stringify(body) : undefined;
      if (!beforeBody) return req.end(payload);
      // Continue means the desktop is ready for the body. Change the invitation
      // or grant at that point without a timed race.
      req.setHeader("Expect", "100-continue");
      req.setHeader("Content-Length", Buffer.byteLength(payload));
      req.once("continue", () => {
        beforeBody().then(() => req.end(payload), (error) => req.destroy(error));
      });
      req.flushHeaders();
    });
  }
  const interruptedPair = await phone("/pair", null, { code: pendingCode, name: "Android" }, () =>
    request("/mobile/cancel", {}),
  );
  assert.equal(interruptedPair.status, 401);
  const afterCancel = await request("/mobile");
  assert.ok(afterCancel.running && !afterCancel.inviting && afterCancel.devices.length === 0);
  console.log("Desktop cancellation during pairing returned 401 and left the listener ready");
  const dropped = await request("/mobile/invite", {});
  const submission = { code: dropped.code.split(":").at(-1), name: "Android", confirm: true };
  const discarded = await phone("/pair", null, submission, undefined, { discardReply: true });
  assert.equal(discarded.status, 202);
  const awaitingReceipt = await request("/mobile");
  assert.ok(awaitingReceipt.running && awaitingReceipt.confirming && !awaitingReceipt.inviting && awaitingReceipt.devices.length === 0);
  assert.equal((await phone("/pair", null, submission)).status, 401);
  assert.equal((await phone("/pair/confirm", token, {})).status, 401);
  await request("/mobile/cancel", {});
  const cancelled = await request("/mobile");
  assert.equal(cancelled.confirming, false);
  assert.equal(cancelled.confirmationExpired, false);
  const incomplete = await request("/mobile/invite", {});
  const staged = await phone("/pair", null, { ...submission, code: incomplete.code.split(":").at(-1) });
  assert.equal(staged.status, 202);
  const provisional = JSON.parse(staged.data).token;
  assert.equal((await phone("/state", provisional)).status, 401);
  const previousInvitation = await request("/mobile/invite", {});
  assert.equal((await phone("/pair/confirm", provisional, {})).status, 401);
  assert.equal((await request("/mobile")).devices.length, 0);
  console.log("Desktop discarded pairing reply left zero devices and rejected reuse, early access and late confirmation");
  let invitation;
  const superseded = await phone(
    "/pair", null, { code: previousInvitation.code.split(":").at(-1), name: "Android" },
    async () => { invitation = await request("/mobile/invite", {}); },
  );
  assert.equal(superseded.status, 401);
  const afterReplacement = await request("/mobile");
  assert.ok(afterReplacement.running && afterReplacement.inviting && afterReplacement.devices.length === 0);
  const savedRef = await exchange(invitation.png);
  const androidRequest = async (path, body) => {
    if (body instanceof FormData) {
      const { type, chunks } = streamForm(body);
      return JSON.parse(await exchange(JSON.stringify({ path, type }), chunks));
    }
    return JSON.parse(await exchange(JSON.stringify({ path, body: JSON.stringify(body) })));
  };
  const code = invitation.code.split(":").at(-1);
  assert.equal((await phone("/pair", null, { code, name: "Android" })).status, 401);
  const afterReplay = await request("/mobile");
  assert.equal(afterReplay.confirmationExpired, false);
  assert.ok(!afterReplay.inviting && !afterReplay.confirming && afterReplay.devices.length === 1 && afterReplay.devices[0].pairingRef === savedRef);
  console.log("Desktop replacement during pairing returned 401 for the old code, paired Android once and rejected reuse");
  assert.equal((await phone("/state", token)).status, 401);
  assert.equal((await androidRequest("/projects/run", {})).status, 403);
  assert.equal((await androidRequest("/mobile/invite", {})).status, 403);
  assert.equal((await androidRequest("/state")).status, 200);
  const secondPhone = await request("/mobile/invite", {});
  const other = await phone("/pair", null, {
    code: secondPhone.code.split(":").at(-1),
    name: "iPhone",
  });
  assert.equal(other.status, 200);
  const iphone = JSON.parse(other.data).token;
  const { devices, adapters } = await request("/mobile");
  assert.ok(adapters[phoneHost]?.some((name) => name.length > 0));
  const androidDevice = devices.find((d) => d.name === "Android");
  const otherDevice = devices.find((d) => d.name === "iPhone");
  assert.equal(savedRef, androidDevice.pairingRef);
  const deviceID = androidDevice.id;
  // Neither a missing confirmation nor failure to bind a confirmed port may unpair phones.
  reserve.listen(0, phoneHost);
  await once(reserve, "listening");
  try {
    const path = phoneHost + ":" + reserve.address().port;
    await request("/mobile/stop", {});
    await assert.rejects(request("/mobile/start", { path }), /请确认更换原地址/);
    await assert.rejects(
      request("/mobile/start", { path, replaceAddress: path }),
      /请确认更换原地址/,
    );
    await assert.rejects(request("/mobile/start", { path, replaceAddress: address }), /无法监听/);
    await request("/mobile/start", { path: phoneHost + ":0" + port });
  } finally {
    await new Promise((resolve) => reserve.close(resolve));
  }
  makeCommandAccessUnreadable(deviceID, 0);
  assert.equal((await androidRequest("/state")).status, 503);
  assert.equal((await phone("/state", iphone)).status, 200);
  console.log("Android received 503 for an unreadable command grant while the other device retained access");
  if (showDesktop) {
    // Only the original phone starts with a grant. The new phone must receive
    // the other folder by its newly issued pairing ID.
    function prepareFolder(suffix) {
      const root = join(work, "手机项目 + #2 Shared projects with a long common folder name for Android " + suffix);
      mkdirSync(join(root, "Project " + suffix, "Phone files"), { recursive: true });
      return realpathSync.native(root);
    }
    await request("/mobile/access", { id: deviceID, root: prepareFolder("A") });
    const first = (await request("/mobile")).devices.find((d) => d.id === deviceID);
    assert.equal(first.commands, 2);
    const existing = join(first.root, "Project A", "Phone files", "phoneDraft");
    mkdirSync(existing);
    await request("/projects/open", { path: existing });
    await stopServer();
    const secondRoot = prepareFolder("B");
    const created = join(secondRoot, "Project B", "Phone files", "phoneDraft");
    await openPhoneSettings(first, secondRoot, port, existing, created, androidRequest);
    await boot();
    await checkPhoneProject(created, existing);
    assert.equal((await request("/mobile")).devices.length, 2);
    const kept = await androidRequest("/state");
    assert.equal(kept.status, 200);
    const access = JSON.parse(kept.data).mobile;
    assert.equal(access.commands, true);
    assert.equal(access.root, first.root.split(sep).join("/"));
    assert.deepEqual(JSON.parse((await androidRequest("/projects/folders")).data), ["Project A"]);
    assert.equal(JSON.parse((await phone("/state", iphone)).data).mobile.commands, false);
    await request("/mobile/access", { id: deviceID, root: "", commands: false });
    console.log("Windows granted commands and revoked access for the intended same-name phones");
  } else {
    await request("/mobile/access", { id: deviceID, commands: false });
    const reset = await androidRequest("/state");
    assert.equal(reset.status, 200);
    const access = JSON.parse(reset.data).mobile;
    assert.equal(access.pairingRef, savedRef);
    assert.equal(access.commands, false);
  }
  assert.equal((await request("/mobile")).address, address);
  assert.equal((await androidRequest("/state")).status, 200);
  assert.equal((await phone("/state", iphone)).status, 200);
  passed("Desktop QR pairing, Android certificate pinning and independent iPhone access");

  const phoneAPI = async (path, body) => {
    const result = await androidRequest(path, body);
    if (body instanceof FormData && result.status !== 200) {
      // Report storage pressure without printing request data, paths or credentials.
      const { bavail, bsize } = statfsSync(home);
      const free = Math.floor(bavail * bsize / 1024 / 1024);
      const failure = result.status === 507 ? "desktop storage full"
        : result.data.includes("无法保存附件") ? "storage error" : "upload failure";
      throw Error(`Android ${failure} (HTTP ${result.status}, ${free} MiB available on desktop)`);
    }
    assert.equal(result.status, 200);
    return JSON.parse(result.data);
  };
  const initial = await phoneAPI("/state");
  assert.equal(initial.mobile.multipart, true);
  assert.equal(pairingLabel(initial.mobile), pairingLabel(androidDevice));
  const polling = "/state?since=" + initial.mobile.revision;
  assert.equal(await phoneAPI(polling), null);
  const otherPhone = JSON.parse((await phone(polling, iphone)).data);
  assert.equal(pairingLabel(otherPhone.mobile), pairingLabel(otherDevice));
  assert.notEqual(otherPhone.mobile.pairingRef, initial.mobile.pairingRef);
  assert.equal(
    (await androidRequest("/mobile/access", { id: deviceID, root: home, commands: true })).status,
    403,
  );
  assert.equal((await androidRequest("/projects/open", { path: home })).status, 400);
  await request("/mobile/access", { id: deviceID, root: home });
  await request("/mobile/access", { id: deviceID, commands: true });
  const granted = (await phoneAPI(polling)).mobile;
  const desktopGrant = (await request("/mobile")).devices.find((d) => d.id === deviceID);
  assert.equal(granted.root, desktopGrant.root.split(sep).join("/"));
  assert.equal(granted.commands, true);
  assert.equal(await phoneAPI("/state?since=" + granted.revision), null);
  const otherView = JSON.parse((await phone("/state?since=" + granted.revision, iphone)).data);
  assert.equal(otherView.mobile.root, "");
  assert.equal(otherView.mobile.commands, false);
  assert.equal((await phone("/projects/folders", iphone)).status, 400);
  assert.equal((await phone("/projects/folders/create", iphone, { path: "", name: "nope" })).status, 400);
  assert.equal((await phone("/projects/runs", iphone)).status, 403);
  assert.equal((await androidRequest("/projects/open", { path: ".." })).status, 400);
  assert.ok((await phoneAPI("/templates")).templates.some((t) => t.id === "empty-app"));
  const badName = await androidRequest("/projects/create", {
    title: "ai影视剧",
    path: "",
    template: "",
  });
  assert.equal(badName.status, 400);
  assert.match(JSON.parse(badName.data).error, /项目名称只能以字母或数字开头/);
  const project = (
    await phoneAPI("/projects/create", {
      title: "workspace",
      path: "",
      template: "empty-app",
      expectedRoot: granted.root,
    })
  ).id;
  const path = join(home, "workspace");
  assert.ok(existsSync(join(path, "one.manifest.toml")));
  assert.ok((await phoneAPI("/projects/folders")).includes("workspace"));
  assert.ok((await phoneAPI("/projects/folders?path=workspace%2Fapps")).includes("app"));
  const createdShared = await phoneAPI("/projects/folders/create", {
    path: "",
    expectedRoot: granted.root,
    name: "notes",
  });
  assert.equal(createdShared.path, "notes");
  assert.ok((await phoneAPI("/projects/folders")).includes("notes"));
  assert.equal(
    (await androidRequest("/projects/folders/create", { path: "", expectedRoot: granted.root, name: "notes" })).status,
    400,
  );
  assert.equal(
    (await androidRequest("/projects/folders/create", { path: "", expectedRoot: granted.root, name: "../escape" })).status,
    400,
  );
  const createdInProject = await phoneAPI("/projects/folders/create", {
    project,
    path: "apps",
    name: "docs",
  });
  assert.equal(createdInProject.path, "apps/docs");
  assert.ok(
    (await phoneAPI("/projects/tree?project=" + project + "&path=apps")).some(
      (item) => item.name === "docs" && item.folder,
    ),
  );
  // Keep the selection tied to the shared folder even before the next phone sync.
  const selection = { path: "workspace", expectedRoot: granted.root };
  const alternateRoot = join(work, "项目 + #2");
  mkdirSync(join(alternateRoot, selection.path), { recursive: true });
  await request("/mobile/access", { id: otherDevice.id, root: home });
  await request("/mobile/access", { id: deviceID, root: alternateRoot });
  const stale = [
    // The other phone omits expectedRoot, as older clients do. Neither
    // device should open the same relative name under a different grant.
    await phone("/projects/open", iphone, { path: selection.path }, () =>
      request("/mobile/access", { id: otherDevice.id, root: alternateRoot }),
    ),
    await phone("/projects/folders/create", iphone, { path: selection.path, name: "pending-dir" }, () =>
      request("/mobile/access", { id: otherDevice.id, root: home }),
    ),
    await androidRequest("/projects/folders?" + new URLSearchParams(selection)),
    await androidRequest("/projects/folders/create", { ...selection, name: "outdated-dir" }),
    await androidRequest("/projects/open", selection),
    await androidRequest("/projects/create", { ...selection, title: "outdated" }),
  ];
  for (const response of stale) {
    assert.equal(response.status, 400);
    assert.equal(JSON.parse(response.data).error, "电脑已更换共享目录，请重新选择");
  }
  assert.ok(!existsSync(join(alternateRoot, selection.path, "outdated")));
  assert.ok(!existsSync(join(alternateRoot, selection.path, "outdated-dir")));
  assert.ok(!existsSync(join(home, selection.path, "pending-dir")));
  assert.ok(!existsSync(join(alternateRoot, selection.path, "pending-dir")));
  assert.deepEqual((await request("/state")).projects.map((p) => p.id), [
    project,
    ...initial.projects.map((p) => p.id),
  ]);
  await request("/mobile/access", { id: otherDevice.id, root: "" });
  const { mobile } = await phoneAPI("/state");
  const currentFolders = "/projects/folders?" + new URLSearchParams({ expectedRoot: mobile.root });
  assert.ok((await phoneAPI(currentFolders)).includes(selection.path));
  await request("/mobile/access", { id: deviceID, root: home });
  assert.equal((await phoneAPI("/projects/open", selection)).id, project);
  console.log("Changing desktop shares did not redirect a pending phone selection");
  assert.equal((await request("/projects/open", { path })).id, project);
  const tree = await phoneAPI("/projects/tree?project=" + project);
  assert.ok(tree.some((f) => f.folder && f.name === "apps"));
  assert.ok(
    (await request("/projects/tree?project=" + project + "&path=apps")).some(
      (f) => f.name === "app",
    ),
  );
  await assert.rejects(request("/projects/tree?project=" + project + "&path=.."));
  const nestedFile = join(path, "apps", "docs", previewName);
  const fileQuery =
    "/projects/file?project=" + project + "&path=" + encodeURIComponent("apps/docs/" + previewName);
  const readNote = async (query = fileQuery) => {
    const result = await androidRequest(query);
    assert.equal(result.status, 200);
    return result.data;
  };
  writeFileSync(nestedFile, "First version");
  assert.equal(await readNote(), "First version");
  renameSync(nestedFile, nestedFile + ".moved");
  assert.equal((await androidRequest(fileQuery + "&meta=1")).status, 404);
  assert.equal((await androidRequest(fileQuery)).status, 404);
  const downloadQuery = fileQuery + "&download=1";
  assert.equal((await androidRequest(downloadQuery)).status, 404);
  writeFileSync(nestedFile + ".moved", "Restored version");
  renameSync(nestedFile + ".moved", nestedFile);
  assert.equal((await phoneAPI(fileQuery + "&meta=1")).name, previewName);
  assert.equal(await readNote(), "Restored version");
  assert.equal(await readNote(downloadQuery), "Restored version");
  console.log("Android received 404 for the moved file and downloaded the restored version in the nested folder");
  await request("/mobile/stop", {});
  await assert.rejects(androidRequest(downloadQuery), /Desktop offline/);
  writeFileSync(nestedFile, "Edited while disconnected");
  await request("/mobile/start", { path: address });
  assert.equal(await readNote(downloadQuery), "Edited while disconnected");
  assert.equal(pairingLabel((await phoneAPI("/state")).mobile), pairingLabel(androidDevice));
  console.log("Android retained the pairing and downloaded the latest file after the listener restarted");
  appendFileSync(
    join(path, "mise.toml"),
    `\n[tasks.dev]\nrun = 'echo workspace-ready && "${process.execPath}" -e "setTimeout(()=>{},25000)"'\n`,
  );
  const tasks = await phoneAPI("/projects/tasks?project=" + project);
  const dev = { project, id: tasks.find((t) => t.operation === "dev" && !t.module).id };
  await assert.rejects(request("/projects/run", { project, id: "unknown" }));
  await phoneAPI("/projects/run", dev);
  const latest = async () => (await phoneAPI("/projects/runs?project=" + project))[0];
  for (let n = 0; n < 100 && !(await latest()).output.includes("workspace-ready"); n++)
    await sleep(100);
  assert.match((await latest()).output, /workspace-ready/);
  assert.equal((await request("/state")).projects[0].running, true);
  await request("/mobile/access", { id: otherDevice.id, commands: true });
  const deniedStop = await phone("/projects/stop", iphone, dev, () =>
    request("/mobile/access", { id: otherDevice.id, commands: false }),
  );
  assert.equal(deniedStop.status, 403);
  assert.equal((await latest()).status, "running");
  console.log("Revoking command access during submission left the Android task running");
  await phoneAPI("/projects/stop", dev);
  for (let n = 0; n < 65 && (await latest()).status === "stopping"; n++) await sleep(100);
  assert.equal((await latest()).status, "stopped");
  await request("/mobile/access", { id: deviceID, commands: false });
  assert.equal((await androidRequest("/projects/runs?project=" + project)).status, 403);
  assert.ok((await phoneAPI("/projects/folders")).includes("workspace"));
  await request("/mobile/access", { id: deviceID, root: "" });
  assert.equal((await androidRequest("/projects/folders")).status, 400);
  // Reopen this paired workspace as a v10 installation with historical turns.
  await stopServer();
  const execution = { options: { model: "large", mode: "read-only" } };
  const legacy = new DatabaseSync(join(home, "one-ide.db"));
  legacy.exec(`DROP TABLE comment_okr_targets;
    DROP TABLE goal_summaries;
    DROP TABLE goal_key_results;
    PRAGMA user_version=10;`);
  legacy
    .prepare(
      `INSERT INTO goals(id,project,title,prompt,agent,minutes,reminder,execution,status,session)
       VALUES('old',?,'Old','Review','AGY',60,'Review offline routes',?,'active','old-session')`,
    )
    .run(project, JSON.stringify(execution));
  legacy.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<35)
    INSERT INTO turns(id,goal,turn,source,started,status) SELECT 'old-'||i,'old',i,'reminder',i*1000,'completed' FROM n;
    INSERT INTO goal_usage(goal,turns) VALUES ('old',35);
    UPDATE turns SET status='failed' WHERE turn BETWEEN 15 AND 34;
    UPDATE turns SET source='comment' WHERE turn=35;
    INSERT INTO turn_events VALUES ('last','old',14,'summary','Before upgrade',14000);
    INSERT INTO turn_events VALUES ('reply','old',35,'summary','Comment only',35000);`);
  legacy.close();
  await boot();
  const upgraded = await phoneAPI("/state?project=" + project);
  assert.deepEqual(upgraded.goals[0].okr, {
    keyResults: [],
    summary: null,
    recentFailures: { count: 20, turn: 34 },
  });
  assert.equal(upgraded.turns.length, 35);
  assert.equal((await phoneAPI("/usage"))[0].turns, 35);
  assert.equal(upgraded.turns.find((t) => t.turn === 14).events[0].text, "Before upgrade");
  assert.ok(upgraded.goals[0].next > Date.now() / 1000);
  const backup = new DatabaseSync(
    join(
      home,
      readdirSync(home).find((f) => /^one-ide-v10-.*\.db$/.test(f)),
    ),
    { readOnly: true },
  );
  assert.equal(backup.prepare("PRAGMA user_version").get().user_version, 10);
  assert.equal(backup.prepare("SELECT COUNT(*) AS n FROM turns").get().n, 35);
  backup.close();
  passed("One CLI template, reopen, browse and control a workspace task");

  const agent = join(home, "agents/AGY");
  mkdirSync(agent, { recursive: true });
  writeFileSync(join(agent, "version"), "smoke");
  if (windows) {
    // Windows needs a native executable in place of a Unix shebang.
    const launcher = join(agent, "launcher.rs");
    writeFileSync(
      launcher,
      `
      use std::{env,process::{exit,Command}};
      fn main() {
        let peer=env::current_exe().unwrap().with_file_name("peer.cjs");
        let result=Command::new("node").arg(peer).args(env::args_os().skip(1)).status().unwrap();
        exit(result.code().unwrap_or(1));
      }
    `,
    );
    execFileSync("rustc", [launcher, "-o", join(agent, "antigravity.exe")]);
  }
  writeFileSync(
    join(agent, windows ? "peer.cjs" : "antigravity"),
    `#!/usr/bin/env node
const {createInterface}=require('node:readline')
const fs=require('node:fs')
const {spawnSync}=require('node:child_process')
const command=process.argv.slice(2).join(' ')
const login=__dirname+'/signed-in'
if(command==='--version'){ console.log(require('node:path').basename(__dirname)==='OpenCode'?'opencode v2.6.6':'1.5.32');process.exit(0) }
if(command==='login --status')process.exit(fs.existsSync(login)?0:1)
if(command==='status --format json'){ console.log(JSON.stringify({isAuthenticated:fs.existsSync(login)}));process.exit(0) }
if(command==='auth list --format json'){ console.log(JSON.stringify(fs.existsSync(login)?[{provider:'smoke'}]:[]));process.exit(0) }
if(command==='login'||command==='auth login'){
 if(!fs.existsSync(__dirname+'/approve')){setInterval(()=>{},1000);return}
 fs.writeFileSync(login,'');process.exit(0)
}
const adapter=__filename.endsWith('index.js')
const cursor=__dirname.endsWith('dist-package')
const opencode=require('node:path').basename(__dirname)==='OpenCode'
if(cursor){
 if(!['acp','--trust acp','--trust --force acp'].includes(command)||!fs.existsSync(login))process.exit(1)
}else if(opencode){
 if(command!=='acp'||!fs.existsSync(login))process.exit(1)
}else if(!adapter&&(command!=='acp --process-per-session'||!fs.existsSync(login)))process.exit(1)
let tool,memory,count=0
const pending=new Map()
let cursorMode='agent',cursorModel='auto'
const cursorModes={currentModeId:'agent',availableModes:[{id:'agent',name:'Agent'},{id:'plan',name:'Plan'}]}
const cursorModels={currentModelId:'auto',availableModels:[{modelId:'auto',name:'Auto'},{modelId:'sonnet',name:'Sonnet'}]}
let ocModel='venus/gemini-4-hydrogen',ocEffort='default',ocMode='build'
const ocOptions=()=>[
 {id:'model',type:'select',name:'Model',category:'model',currentValue:ocModel,options:[{value:'venus/gemini-4-hydrogen',name:'Gemini 4'},{value:'opencode/big-pickle',name:'Big Pickle'}]},
 {id:'effort',type:'select',name:'Effort',category:'thought_level',currentValue:ocEffort,options:[{value:'default',name:'Default'},{value:'high',name:'High'}]},
 {id:'mode',type:'select',name:'Session Mode',category:'mode',currentValue:ocMode,options:[{value:'build',name:'Build'},{value:'plan',name:'Plan'}]}
]
const configOptions=['model','mode'].map((id,i)=>{
 const values=i?['ask','read-only']:['small','large']
 return {id,type:'select',name:id,category:id,currentValue:values[0],options:values.map(value=>({name:value,value}))}
})
createInterface({input:process.stdin}).on('line',line=>{
 const msg=JSON.parse(line)
 const {id,method,params}=msg
 if(!method&&pending.has(id)){const fn=pending.get(id);pending.delete(id);fn(msg);return}
 const respond=result=>console.log(JSON.stringify({jsonrpc:'2.0',id,result}))
 if(method==='initialize')respond({protocolVersion:1,agentCapabilities:cursor?{loadSession:true}:opencode?{loadSession:true,sessionCapabilities:{close:{},resume:{}}}:{loadSession:true,sessionCapabilities:{options:{},resume:{}}}})
 if(method==='session/options')respond({configOptions})
 if(method==='session/close')respond({})
 if(method==='session/new'||method==='session/resume'||((cursor||opencode)&&method==='session/load')){
  tool=params.mcpServers[0]
  memory=params.mcpServers.find(s=>s.name==='memoryh')
  if(params.cwd!==process.cwd())process.exit(1)
  const sid=method==='session/new'&&fs.existsSync('recovered-session')?'recovered':'original'
  respond(cursor?{sessionId:sid,modes:cursorModes,models:cursorModels}:opencode?{sessionId:sid,configOptions:ocOptions()}:{sessionId:sid,configOptions})
 }
 if(!cursor&&!opencode&&method==='session/load')process.exit(1)
 if(method==='session/set_mode'){ cursorMode=params.modeId; respond({}) }
 if(method==='session/set_config_option'){
  if(cursor){
   if(params.configId==='model')cursorModel=params.value
   if(params.configId==='mode')cursorMode=params.value
   respond({configOptions:[
    {id:'model',type:'select',name:'Model',category:'model',currentValue:cursorModel,options:[{value:'auto',name:'Auto'},{value:'sonnet',name:'Sonnet'}]},
    {id:'mode',type:'select',name:'Mode',category:'mode',currentValue:cursorMode,options:[{value:'agent',name:'Agent'},{value:'plan',name:'Plan'}]}
   ]})
  }else if(opencode){
   if(params.configId==='model')ocModel=params.value
   if(params.configId==='effort')ocEffort=params.value
   if(params.configId==='mode')ocMode=params.value
   respond({configOptions:ocOptions()})
  }else{
   configOptions.find(f=>f.id===params.configId).currentValue=params.value
   respond({configOptions})
  }
 }
 if(method==='session/prompt'){
  const body=params.prompt[0].text
  if(body.endsWith('review @nested'))fs.writeFileSync('adapter.pid',String(process.pid))
  if(cursor&&(cursorMode!=='plan'||cursorModel!=='sonnet'))process.exit(1)
  if(opencode&&(ocModel!=='opencode/big-pickle'||ocEffort!=='high'||ocMode!=='plan'))process.exit(1)
  if(!cursor&&!opencode&&fs.existsSync('one.manifest.toml')&&configOptions.map(f=>f.currentValue).join()!=='large,read-only')process.exit(1)
  if(body==='review'&&!fs.existsSync('nested'))process.exit(1)
  const oldSession=params.sessionId==='old-session'
  if(!cursor&&!opencode&&!count&&!oldSession){
   const save=body.endsWith('start')&&method==='session/prompt'&&!fs.existsSync('ready')
   if(save){
    const discover=spawnSync(memory.command,memory.args,{
     env:{...process.env,...Object.fromEntries(memory.env.map(e=>[e.name,e.value]))},
     input:JSON.stringify({jsonrpc:'2.0',method:'server/discover',id:1})+'\\n'
    })
    if(JSON.parse(discover.stdout).error?.code!==-32601)process.exit(1)
   }
   const args=save?{key:'personal.preference.smoke',body:'Prefer local builds'}:{query:'local builds'}
   const reply=spawnSync(memory.command,memory.args,{
    env:{...process.env,...Object.fromEntries(memory.env.map(e=>[e.name,e.value]))},
    input:JSON.stringify({jsonrpc:'2.0',method:'tools/call',id:2,params:{name:save?'memory_remember':'memory_recall',arguments:args}})+'\\n'
   })
   const value=JSON.parse(reply.stdout).result
   if(!value||value.isError||(!save&&!JSON.stringify(value).includes('Prefer local builds')))process.exit(1)
  }
  const update=update=>console.log(JSON.stringify({jsonrpc:'2.0',method:'session/update',params:{sessionId:params.sessionId,update}}))
  const isTick=body.endsWith('\\n\\ntick')
  if(isTick&&(!body.includes('当前目标：Ship\\nstart')||!body.includes('record_event')))process.exit(1)
  const runTurn=()=>{
   const call=(name,args={},fail=false)=>{
     const result=JSON.parse(spawnSync(tool.command,tool.args,{
       env:{...process.env,...Object.fromEntries(tool.env.map(e=>[e.name,e.value]))},
       input:JSON.stringify({jsonrpc:'2.0',method:'tools/call',id:15,params:{name,arguments:args}})+'\\n'
     }).stdout).result
     if(result.isError!==fail)throw Error('Unexpected result for '+name)
     if(!fail)return JSON.parse(result.content[0].text)
   }
   const kr={key:'offline',description:'Offline routes',progress:'40',target:'48',status:'at_risk',expectedVersion:0}
   if(oldSession){
     const {goal,turns}=call('get_goal')
     const last=goal[0].lastTurnSummary
     if(turns.length!==20||last?.turn!==14||last.text!=='Before upgrade')process.exit(1)
     const failures=goal[0].okr.recentFailures
     if(failures?.count!==20||failures.turn!==34||!body.includes(JSON.stringify(goal[0].okr)))process.exit(1)
     if(!body.includes(last.text)||body.includes('Comment only')||!body.endsWith('Review offline routes'))process.exit(1)
     call('upsert_key_result',kr)
     call('set_goal_summary',{progress:'40 verified',decision:'',nextFocus:'Review remaining routes',expectedVersion:0})
     const current=call('get_goal').goal[0]
     if(current.lastTurnSummary||current.okr.summary.turn!==36)process.exit(1)
     return respond({stopReason:'end_turn'})
   }
   if(adapter){
     const current=call('get_goal').goal[0]
     if(current.okr.keyResults.length||current.okr.summary)process.exit(1)
     call('upsert_key_result',{...kr,progress:current.title,goal:'other'},true)
     call('upsert_key_result',{...kr,progress:current.title,status:'in_progress'})
     call('set_goal_summary',{progress:current.title,decision:'',nextFocus:'Check build',expectedVersion:0})
     if(call('get_goal').goal[0].okr.summary.progress!==current.title)process.exit(1)
   }
   if(isTick){
     const board=call('get_goal').goal[0].okr
     if(!body.includes('Offline routes')||!body.includes('Recheck offline')||!board.summary||board.keyResults.length!==1)process.exit(1)
     const summary={progress:'All downloaded',decision:'Keep offline',nextFocus:'Recheck offline'}
     if(fs.existsSync('fail-once')){
       fs.unlinkSync('fail-once')
       call('upsert_key_result',{...kr,progress:'47',expectedVersion:board.keyResults[0].version})
       // A delayed retry of the prior summary write must not confirm the new measurement.
       call('set_goal_summary',{...summary,expectedVersion:board.summary.version-1})
       return console.log(JSON.stringify({jsonrpc:'2.0',id,error:{code:-32603,message:'Internal error',data:{details:'transient upstream timeout'}}}))
     }
     if(fs.existsSync('missing-thread')){
       fs.unlinkSync('missing-thread')
       fs.writeFileSync('recovered-session','')
       return console.log(JSON.stringify({jsonrpc:'2.0',id,error:{code:-32603,message:'Internal error',data:{details:'thread not found: '+params.sessionId}}}))
     }
     if(fs.existsSync('recovered-session')){
       fs.unlinkSync('recovered-session')
       if(params.sessionId!=='recovered'||!body.includes('原 Agent 会话记录已不可恢复'))process.exit(1)
     }
     if(board.recentFailures&&(!board.summaryNeedsReview||!body.includes(JSON.stringify(board))))process.exit(1)
     call('upsert_key_result',{...kr,progress:'48',status:'achieved',expectedVersion:board.keyResults[0].version})
     call('set_goal_summary',{...summary,expectedVersion:board.summary.version})
   }
   if(body.includes('用户评论：review KR')){
     if(!body.includes('routes.txt')||!body.includes('Offline routes')||!call('list_comments').some(c=>c.okrTarget?.key==='offline'))process.exit(1)
     const current=call('get_goal').goal[0].okr
     call('upsert_key_result',{...kr,progress:'46',expectedVersion:current.keyResults[0].version})
     call('set_goal_summary',{progress:'Two routes missing',decision:'Keep offline',nextFocus:'Recover missing routes',expectedVersion:2})
   }
   if(body.endsWith('用户评论：review focus')){
     const board=call('get_goal').goal[0].okr
     if(!body.includes('Recheck offline')||!body.includes(JSON.stringify(board))){
       return console.log(JSON.stringify({jsonrpc:'2.0',id,error:{code:-32000,message:'Queued comment needs the original quote and current OKR'}}))
     }
   }
   if(!body.endsWith('用户评论：follow-up')){
    if(body.endsWith('start')&&!fs.existsSync('ready')){
      const listed=spawnSync(tool.command,tool.args,{
        env:{...process.env,...Object.fromEntries(tool.env.map(e=>[e.name,e.value]))},
        input:JSON.stringify({jsonrpc:'2.0',method:'tools/list',id:10})+'\\n'
      })
      const tools=JSON.parse(listed.stdout).result.tools
      const names=tools.map(t=>t.name)
      if(names.sort().join()!==['add_comment','get_goal','get_project','list_comments','list_goals','record_artifact','record_event','set_goal_summary','upsert_key_result'].sort().join())process.exit(1)
      call('upsert_key_result',{...kr,minutes:0},true)
      call('upsert_key_result',{...kr,status:'completed'},true)
      call('upsert_key_result',{...kr,progress:'字'.repeat(61)},true)
      call('upsert_key_result',kr)
      if(call('upsert_key_result',kr).version!==1)process.exit(1)
      call('upsert_key_result',{...kr,progress:'41'},true)
      call('set_goal_summary',{progress:'40 downloaded',decision:'',nextFocus:'Recheck offline',expectedVersion:0})
      call('record_artifact',{path:'../escape.txt',title:'Bad'},true)
      call('record_artifact',{path:'missing.txt',title:'Missing'},true)
      call('record_artifact',{path:'one.manifest.toml',title:'Manifest v1',summary:'Initial manifest'})
      const recordedArtifact=call('record_artifact',{path:'one.manifest.toml',title:'Workspace Manifest',summary:'Updated manifest'})
      if(recordedArtifact.path!=='one.manifest.toml'||recordedArtifact.kind!=='json'||recordedArtifact.turn!==1)process.exit(1)
      if(tools.find(t=>t.name==='get_goal')?.annotations?.readOnlyHint!==true)process.exit(1)
      if(tools.find(t=>t.name==='record_event')?.annotations?.readOnlyHint!==false)process.exit(1)
      if(tools.find(t=>t.name==='record_artifact')?.annotations?.readOnlyHint!==false)process.exit(1)
      const closedAttempt=spawnSync(tool.command,tool.args,{
        env:{...process.env,...Object.fromEntries(tool.env.map(e=>[e.name,e.value]))},
        input:JSON.stringify({jsonrpc:'2.0',method:'tools/call',id:11,params:{name:'update_goal',arguments:{status:'done'}}})+'\\n'
      })
      if(!closedAttempt.stdout.toString().includes('"isError":true'))process.exit(1)
      update({sessionUpdate:'agent_thought_chunk', content:{type:'text',text:'Inspecting workspace and memory'}})
      update({sessionUpdate:'agent_message_chunk', content:{type:'text',text:'Checking...'}})
    }
    update({sessionUpdate:'tool_call',toolCallId:'read',name:'read_file',title:'Read',kind:'read',status:'in_progress',rawInput:{path:'one.manifest.toml'},locations:[{path:process.cwd()+'/one.manifest.toml',line:1}]})
    update({sessionUpdate:'tool_call_update',toolCallId:'read',status:'completed',rawOutput:{text:'[workspace]\\nname = "workspace"',blob:body.endsWith('start')&&!fs.existsSync('ready')?'x'.repeat(11*1024*1024):undefined}})
    const text=body.includes('用户评论：')?'Answer':params.sessionId+' '+body.slice(body.lastIndexOf('\\n')+1)
    update({sessionUpdate:'agent_message_chunk', content:{type:'text',text}})
    if(body.endsWith('start')&&!fs.existsSync('ready')){
      for(const eventArgs of [
        {kind:'judgment',text:'Verified workspace layout and memory connection'},
        {kind:'decision',text:'Proceed with local build and skip external upload'},
        {kind:'action',text:'Logged in and saved preference to memory'},
        {kind:'summary',text:'Completed setup and verified memory write'}
      ]){
        const recorded=spawnSync(tool.command,tool.args,{
          env:{...process.env,...Object.fromEntries(tool.env.map(e=>[e.name,e.value]))},
          input:JSON.stringify({jsonrpc:'2.0',method:'tools/call',id:4,params:{name:'record_event',arguments:eventArgs}})+'\\n'
        })
        if(!recorded.stdout.toString().includes('"isError":false'))process.exit(1)
      }
    }
   }
   if(body.endsWith('用户评论：follow-up')){
    const posted=spawnSync(tool.command,tool.args,{
      env:{...process.env,...Object.fromEntries(tool.env.map(e=>[e.name,e.value]))},
      input:JSON.stringify({jsonrpc:'2.0',method:'tools/call',id:3,params:{name:'add_comment',arguments:{body:"Tool reply"}}})+'\\n'
    })
    if(!posted.stdout.toString().includes('"isError":false'))process.exit(1)
   }
   const finish=()=>respond({stopReason:'end_turn',usage:isTick?undefined:{inputTokens:80,outputTokens:20,totalTokens:100}})
   if(body.endsWith('用户评论：feedback')){
    const poll=setInterval(()=>{if(fs.existsSync('feedback-ready')){clearInterval(poll);finish()}},50)
   }else if(!cursor&&!opencode&&!count++&&!fs.existsSync('ready')){
    const poll=setInterval(()=>{if(fs.existsSync('ready')){clearInterval(poll);finish()}},50)
   }else finish()
  }
  if(body.includes('用户评论：review KR')){
   const poll=setInterval(()=>{if(fs.existsSync('focus-queued')){clearInterval(poll);runTurn()}},50)
  }else if(body.endsWith('start')&&!fs.existsSync('ready')){
   const ask=(id,toolCall,next)=>{
    pending.set(id,res=>{
     if(res.result?.outcome?.optionId!=='allow')process.exit(1)
     next()
    })
    const options=[{optionId:'allow',name:'Allow',kind:'allow_once'},{optionId:'deny',name:'Deny',kind:'reject_once'}]
    console.log(JSON.stringify({jsonrpc:'2.0',id,method:'session/request_permission',params:{sessionId:params.sessionId,toolCall,options}}))
   }
   ask('perm-1',{toolCallId:'mcp1',name:'call_mcp_tool',title:'call_mcp_tool',rawInput:{ServerName:'one-ide',ToolName:'record_event',Arguments:{}}},()=>{
    ask('read-workspace',{toolCallId:'read',name:'read_file',title:'Read workspace',rawInput:{path:'one.manifest.toml'}},runTurn)
   })
  }else runTurn()
 }
})
`,
    { mode: 0o700 },
  );
  const status = () => request("/agents/status?agent=AGY");
  assert.deepEqual(await status(), { auth: "signedOut", cliVersion: "1.5.32" });
  const pendingLogin = request("/agents/login", { agent: "AGY" });
  for (let n = 0; n < 100; n++) {
    if ((await request("/state")).agents.some((a) => a.name === "AGY" && a.loggingIn)) break;
    await sleep(25);
  }
  await assert.rejects(request("/agents/remove", { agent: "AGY" }), /登录/);
  await request("/agents/login/cancel", { agent: "AGY" });
  await pendingLogin;
  assert.equal((await status()).auth, "signedOut");
  writeFileSync(join(agent, "approve"), "");
  await request("/agents/login", { agent: "AGY" });
  assert.equal((await status()).auth, "signedIn");
  const { options } = await request("/agents/options?project=" + project + "&agent=AGY");
  assert.deepEqual(
    options.map((f) => f.current),
    ["small", "ask"],
  );
  // The first reminder after upgrade resumes the old session and populates the empty board.
  db = new DatabaseSync(join(home, "one-ide.db"));
  const due = (goal) => db.prepare("UPDATE goals SET next=unixepoch()-1 WHERE id=?").run(goal);
  due("old");
  const resumed = await waitFor((s) => s.turns.length === 36 && !s.goals[0].busy);
  assert.equal(resumed.turns[0].source, "reminder");
  assert.equal(resumed.turns[0].prompt, "Review offline routes");
  assert.equal(resumed.turns[0].status, "completed");
  assert.equal(resumed.goals[0].session, "old-session");
  assert.equal(resumed.goals[0].status, "active");
  assert.ok(resumed.goals[0].next > Date.now() / 1000);
  const synced = await phoneAPI("/state?project=" + project + "&since=" + upgraded.mobile.revision);
  assert.equal(synced.goals[0].okr.keyResults[0].turn, 36);
  assert.equal(synced.goals[0].okr.summary.progress, "40 verified");
  assert.equal(synced.goals[0].okr.recentFailures, undefined);
  assert.deepEqual(synced.goals[0].okr, resumed.goals[0].okr);
  await request("/goals/delete", { id: "old" });
  const memory = (await request("/memory")).config;
  assert.equal(memory.enabled, false);
  assert.equal((await androidRequest("/memory")).status, 403);
  await request("/memory", { ...memory, enabled: true, mode: "basic" });
  const { id } = await request("/goals", {
    project,
    execution,
    title: "Ship",
    agent: "AGY",
    prompt: "start",
    minutes: 60,
    reminder: "tick",
    send: true,
  });
  // Only the workspace read needs the user's approval on the paired phone.
  const waiting = await waitFor((s) => s.goals[0].approval);
  const approval = waiting.goals[0].approval;
  assert.match(approval.title, /Read workspace.*one\.manifest\.toml/s);
  await phoneAPI("/permission", { id, request: approval.id, option: "allow" });
  const active = await waitFor(
    (s) => s.goals[0].busy && s.turns.length === 1 && s.turns[0].events?.length === 4,
  );
  assert.equal(active.goals[0].status, "active");
  assert.equal(active.goals[0].session, "original");
  assert.equal(active.goals[0].okr.keyResults[0].status, "at_risk");
  assert.equal(active.goals[0].artifacts?.length, 1);
  assert.equal(active.goals[0].artifacts[0].path, "one.manifest.toml");
  assert.equal(active.goals[0].artifacts[0].title, "Workspace Manifest");
  assert.equal(active.goals[0].artifacts[0].summary, "Updated manifest");
  assert.equal(active.goals[0].artifacts[0].kind, "json");
  assert.equal(active.goals[0].artifacts[0].turn, 1);
  const fileMeta = await request(
    "/projects/file?meta=1&project=" + encodeURIComponent(project) + "&path=one.manifest.toml",
  );
  assert.equal(fileMeta.name, "one.manifest.toml");
  assert.equal(fileMeta.kind, "json");
  assert.equal(fileMeta.text, true);
  assert.ok(fileMeta.size > 0);
  const mobileMeta = await phoneAPI(
    "/projects/file?meta=1&project=" + encodeURIComponent(project) + "&path=one.manifest.toml",
  );
  assert.equal(mobileMeta.size, fileMeta.size);
  const rangeRes = await fetch(
    url + "/projects/file?project=" + encodeURIComponent(project) + "&path=one.manifest.toml",
    { headers: { Authorization: "Bearer " + token, Range: "bytes=0-9" } },
  );
  assert.equal(rangeRes.status, 206);
  assert.equal((await rangeRes.text()).length, 10);
  assert.match(rangeRes.headers.get("content-range") ?? "", /^bytes 0-9\//);
  const badPathRes = await fetch(
    url + "/projects/file?project=" + encodeURIComponent(project) + "&path=../escape.txt",
    { headers: { Authorization: "Bearer " + token } },
  );
  assert.equal(badPathRes.status, 400);
  const { ticket } = await request("/projects/file/ticket", {
    project,
    path: "one.manifest.toml",
  });
  assert.ok(ticket);
  const ticketRes = await fetch(url + "/projects/file?ticket=" + encodeURIComponent(ticket), {
    headers: { Range: "bytes=0-4" },
  });
  assert.equal(ticketRes.status, 206);
  assert.equal((await ticketRes.text()).length, 5);
  const badTicketRes = await fetch(url + "/projects/file?ticket=invalid-ticket");
  assert.equal(badTicketRes.status, 401);
  await request("/artifacts/delete", { id, path: "one.manifest.toml" });
  const afterRemoveArtifact = await request("/state?project=" + project);
  assert.equal(afterRemoveArtifact.goals[0].artifacts.length, 0);
  assert.ok(existsSync(join(path, "one.manifest.toml")));
  assert.deepEqual(active.goals[0].execution, execution);
  assert.equal(active.turns[0].source, "goal");
  assert.equal(active.turns[0].status, "in_progress");
  assert.deepEqual(
    active.turns[0].events.map((e) => [e.kind, e.text]),
    [
      ["judgment", "Verified workspace layout and memory connection"],
      ["decision", "Proceed with local build and skip external upload"],
      ["action", "Logged in and saved preference to memory"],
      ["summary", "Completed setup and verified memory write"],
    ],
  );
  // MCP events and ACP messages arrive independently. Wait for the trace itself.
  const trace = await waitFor(
    (t) => t.turns[0]?.steps.length >= 4,
    "/turns/trace?turn=" + active.turns[0].id,
  );
  const [{ steps, number }] = trace.turns;
  assert.equal(number, 1);
  assert.deepEqual(
    steps.map((s) => s.kind),
    ["thought", "message", "tool", "message"],
  );
  assert.equal(steps[0].output, "Inspecting workspace and memory");
  assert.equal(steps[1].output, "Checking...");
  assert.equal(steps[2].name, "read_file");
  assert.equal(steps[2].summary, "one.manifest.toml:1");
  assert.equal(steps[2].status, "completed");
  assert.match(steps[2].input, /one\.manifest\.toml/);
  assert.match(steps[2].output, /workspace/);
  assert.ok(steps[2].ended >= steps[2].started);
  assert.equal(steps[3].output, "original start");
  passed("Managed CLI login, ACP turn logging and shared MemoryH write");

  // Fixed-delay: while a turn is busy, next stays 0 and a due tick never starts a concurrent run.
  assert.equal(active.goals[0].next, 0);
  due(id);
  await sleep(3200);
  assert.equal((await request("/state")).turns.length, 1);
  writeFileSync(join(path, "ready"), "");
  const settled = await waitFor((s) => !s.goals[0].busy);
  assert.equal(settled.goals[0].minutes, 60);
  assert.ok(Math.abs(settled.goals[0].next - Date.now() / 1000 - 3600) < 10);
  await sleep(3200);
  assert.equal((await request("/state")).turns.length, 1);
  due(id);
  const idle = await waitFor((s) => s.turns.length === 2 && !s.goals[0].busy);
  assert.equal(idle.turns[0].body, "original tick");
  assert.equal(idle.turns[0].source, "reminder");
  assert.equal(idle.turns[0].prompt, "tick");
  assert.equal(idle.goals[0].okr.keyResults[0].status, "achieved");
  assert.equal(idle.goals[0].okr.summary.turn, 2);
  assert.equal(idle.turns[0].status, "completed");
  assert.ok(Math.abs(idle.goals[0].next - Date.now() / 1000 - 3600) < 10);
  assert.equal(idle.turns[0].callCount, 1);
  const [usage] = await phoneAPI("/usage");
  assert.deepEqual([usage.turns, usage.timed, usage.reported, usage.tokens], [2, 2, 1, 100]);
  assert.ok(usage.elapsedMs > 0);
  // A timeout between the KR and summary writes must leave the goal scheduled.
  writeFileSync(join(path, "fail-once"), "");
  due(id);
  let transient;
  for (let i = 0; i < 100; i++) {
    const state = await request("/state");
    if (state.turns.length === 3 && !state.goals[0].busy && state.goals[0].error) {
      transient = state;
      break;
    }
    await sleep(100);
  }
  assert.ok(transient);
  assert.equal(transient.goals[0].status, "active");
  assert.equal(transient.goals[0].error, "transient upstream timeout");
  assert.equal(transient.turns[0].error, "transient upstream timeout");
  assert.ok(transient.goals[0].next > Date.now() / 1000);
  assert.equal(transient.turns[0].status, "failed");
  assert.deepEqual(transient.goals[0].okr.recentFailures, { count: 1, turn: 3 });
  assert.equal(transient.goals[0].okr.keyResults[0].progress, "47");
  assert.deepEqual(transient.goals[0].okr.summary, idle.goals[0].okr.summary);
  assert.equal(transient.goals[0].okr.summaryNeedsReview, true);
  // A missing underlying ACP thread should open a fresh session with current OKR context.
  writeFileSync(join(path, "missing-thread"), "");
  due(id);
  let recovered;
  for (let i = 0; i < 100; i++) {
    const state = await request("/state");
    if (state.turns.length === 4 && !state.goals[0].busy) {
      recovered = state;
      break;
    }
    await sleep(100);
  }
  assert.ok(recovered);
  assert.equal(recovered.goals[0].status, "active");
  assert.equal(recovered.goals[0].session, "recovered");
  assert.equal(recovered.goals[0].error, "");
  assert.equal(recovered.turns[0].status, "completed");
  assert.equal(recovered.goals[0].okr.recentFailures, undefined);
  assert.equal(recovered.goals[0].okr.summaryNeedsReview, undefined);
  assert.equal(recovered.goals[0].okr.keyResults[0].progress, "48");
  assert.equal(recovered.goals[0].okr.summary.turn, 4);
  assert.equal(recovered.goals[0].okr.summary.version, idle.goals[0].okr.summary.version);
  passed("Fixed-delay cooldown after finish, no busy trigger, and transient recovery");

  await request("/goals/archive", { id });
  const closed = await request("/state");
  assert.equal(closed.goals[0].status, "archived");
  assert.equal(closed.goals[0].next, 0);
  assert.equal(closed.goals[0].minutes, 60);
  assert.equal(closed.projects[0].archived, 1);
  assert.equal(closed.projects[0].total, 0);
  await assert.rejects(request("/comments", { id, body: "blocked while archived" }), /归档/);
  await phoneAPI("/goals/unarchive", { id });
  const resting = await request("/state");
  assert.equal(resting.goals[0].status, "resting");
  assert.equal(resting.goals[0].next, 0);
  const root = await request("/comments", {
    id,
    body: "feedback",
    turnId: idle.turns[0].id,
    quote: "tick",
    quoteStart: 9,
  });
  const working = await waitFor((s) => s.turns.length === 5 && s.goals[0].busy);
  assert.equal(working.turns[0].source, "comment");
  assert.equal(working.turns[0].commentId, root.id);
  assert.equal(working.turns[0].prompt, "feedback");
  assert.equal(working.goals[0].status, "active");
  assert.equal(working.comments[0].quote, "tick");
  assert.equal(working.comments[0].quoteStart, 9);
  await phoneAPI("/comments", { id, thread: root.id, body: "follow-up" });
  assert.equal((await request("/state")).comments[1].delivery, "queued");
  writeFileSync(join(path, "feedback-ready"), "");
  const updated = await waitFor((s) => s.turns.length === 6 && !s.goals[0].busy);
  assert.equal(updated.comments.length, 4);
  assert.equal(updated.turns[0].status, "completed");
  assert.equal(updated.turns[0].body, "Tool reply");
  assert.equal(updated.turns[0].callCount, 0);
  assert.deepEqual(
    updated.turns.map((t) => t.turn),
    [6, 5, 4, 3, 2, 1],
  );
  assert.ok(
    updated.comments.slice(1).every((c) => c.thread === root.id && c.turnId === idle.turns[0].id),
  );
  assert.deepEqual(
    updated.comments.slice(2).map((c) => [c.author, c.body]),
    [
      ["AGY", "Answer"],
      ["AGY", "Tool reply"],
    ],
  );
  assert.equal(updated.comments[1].delivery, "sent");
  await phoneAPI("/comments/resolve", { id, comment: root.id });
  assert.equal((await request("/state")).comments[0].resolved, 1);
  await request("/comments/reopen", { id, comment: root.id });
  const turnTrace = await phoneAPI("/turns/trace?turn=" + idle.turns[0].id);
  assert.equal(turnTrace.turns[0].steps.filter((s) => s.kind === "tool").length, 1);
  const { turns } = await phoneAPI("/turns/trace?goal=" + id);
  assert.equal(turns[0].source, "goal");
  assert.ok(turns[0].started <= turns[0].steps[0].started);
  assert.ok(turns[0].ended >= turns[0].steps.at(-1).ended);
  assert.ok(turns.some((turn) => turn.source === "comment"));
  const beforeKR = await phoneAPI("/state?project=" + project);
  const target = {
    kind: "keyResult",
    key: "offline",
    version: beforeKR.goals[0].okr.keyResults[0].version,
  };
  await assert.rejects(
    request("/comments", { id, body: "old", okrTarget: { ...target, version: 1 } }),
  );
  const upload = (name, mime, bytes) => ({
    name,
    mime,
    file: new File([bytes], name, { type: mime }),
  });
  const pinned = await phoneAPI(
    "/comments",
    attachmentForm({ id, body: "review KR", okrTarget: target }, [
      upload("routes.txt", "text/plain", "Two routes are missing"),
    ]),
  );
  // The user cites the old focus while the phone's KR correction is still running.
  await waitFor((s) => s.turns.length === 7 && s.goals[0].busy);
  const queued = await request("/comments", {
    id,
    body: "review focus",
    okrTarget: { kind: "summary", key: "nextFocus", version: 2 },
  });
  assert.equal((await request("/state")).comments.at(-1).delivery, "queued");
  writeFileSync(join(path, "focus-queued"), "");
  const focus = await waitFor((s) => s.turns.length === 8 && !s.goals[0].busy);
  assert.equal(focus.turns[0].prompt, "review focus");
  assert.equal(focus.goals[0].okr.keyResults[0].progress, "46");
  assert.equal(focus.goals[0].okr.summary.nextFocus, "Recover missing routes");
  assert.equal(focus.comments.find((c) => c.id === queued.id).okrTarget.text, "Recheck offline");
  assert.equal(focus.comments.at(-1).thread, queued.id);
  const refreshed = await phoneAPI(
    "/state?project=" + project + "&since=" + beforeKR.mobile.revision,
  );
  const pinnedComment = refreshed.comments.find((c) => c.id === pinned.id);
  assert.equal(pinnedComment.okrTarget.text, "Offline routes — 48 / 48");
  assert.equal(pinnedComment.attachments[0].name, "routes.txt");
  assert.deepEqual(refreshed.goals[0].okr, focus.goals[0].okr);
  passed(
    "Archive, reopen and queue feedback with original citations and live OKRs in the same thread",
  );

  await request("/goals/pause", { id });
  const paused = await request("/state");
  assert.equal(paused.goals[0].status, "resting");
  assert.equal(paused.goals[0].next, 0);
  // Resume the same goal on the semantic backend with local inference fixtures.
  const usedModels = new Set();
  const models = httpServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    const body = JSON.parse(text);
    usedModels.add(body.model);
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/v1/embeddings")
      res.end(
        JSON.stringify({
          data: body.input.map((_, index) => ({ index, embedding: [1, 0, 0, 0] })),
        }),
      );
    else if (req.url === "/v1/rerank")
      res.end(
        JSON.stringify({
          results: body.documents.map((_, index) => ({ index, relevance_score: 0.9 })),
        }),
      );
    else if (req.url === "/v1/chat/completions")
      res.end(JSON.stringify({ choices: [{ message: { content: "{}" } }] }));
    else {
      res.statusCode = 404;
      res.end("{}");
    }
  }).listen(0, "127.0.0.1");
  await once(models, "listening");
  try {
    const remote = { source: "api", url: "http://127.0.0.1:" + models.address().port + "/v1" };
    const full = {
      enabled: true,
      mode: "full",
      embed: { ...remote, model: "vector", dimension: 4 },
      rank: { ...remote, model: "rank", dialect: "rerank_score" },
      llm: { ...remote, model: "chat" },
    };
    for (const role of ["embed", "rank", "llm"])
      await request("/memory/probe", { role, model: full[role] });
    assert.deepEqual(usedModels, new Set(["vector", "rank", "chat"]));
    usedModels.clear();
    await request("/memory", full);
    await request("/goals/start", { id });
    await waitFor((s) => s.turns.length === 9 && !s.goals[0].busy);
    assert.ok(usedModels.has("vector"));
    await request("/memory", { ...memory, enabled: true, mode: "basic" });
  } finally {
    models.close();
  }
  await request("/goals/archive", { id });
  const lastView = await phoneAPI("/state");
  // The desktop can open while the phone port is still occupied. The paired
  // Android client must reconnect without a new invitation once it is free.
  const persisted = await restartWithBusyPort(() => request("/state"));
  const restored = await waitFor((s) => s.running, "/mobile");
  assert.equal(restored.address, address);
  assert.equal(restored.retrying, false);
  assert.equal((await phoneAPI("/state?since=" + lastView.mobile.revision)).goals[0].id, id);
  assert.equal(persisted.goals[0].status, "archived");
  await assert.rejects(
    phoneAPI("/goals/edit", {
      id,
      project,
      title: "Blocked",
      agent: "AGY",
      prompt: "start",
      minutes: 15,
      reminder: "tick",
      execution,
    }),
  );
  await phoneAPI("/goals/unarchive", { id });
  await phoneAPI("/goals/edit", {
    id,
    project,
    title: "Shipped",
    agent: "AGY",
    prompt: "start",
    minutes: 15,
    reminder: "tick",
    execution,
  });
  await phoneAPI("/goals/archive", { id });
  const manual = { id, title: "手动进展", body: "已在手机上验收" };
  assert.equal((await androidRequest("/turns", manual)).status, 403);
  await assert.rejects(request("/turns", manual));
  const reviewed = await request("/state");
  assert.equal(reviewed.goals[0].title, "Shipped");
  assert.deepEqual(reviewed.turns, persisted.turns);
  const overview = JSON.parse((await androidRequest("/state?overview=1")).data);
  assert.equal(overview.project, "");
  assert.equal(overview.goals[0].project, project);
  assert.equal(overview.goals[0].created, persisted.goals[0].created);
  assert.ok(!("prompt" in overview.goals[0]));
  assert.deepEqual(overview.turns, []);
  assert.equal(overview.comments.length, 0);
  // Delete a sibling goal with goal + comment attachments and confirm cascade + disk cleanup.
  const dotPng =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  const noteMd = Buffer.from("# hello world\n");
  const spec = Buffer.alloc(6 * 1024 * 1024 + 17, "release specification\n");
  const disposable = (
    await request(
      "/goals",
      attachmentForm(
        { project, title: "Disposable", agent: "AGY", prompt: "cleanup @notes.md", minutes: 0 },
        [upload("notes.md", "text/markdown", noteMd)],
      ),
    )
  ).id;
  await phoneAPI(
    "/comments",
    attachmentForm({ id: disposable, body: "with image and file" }, [
      upload("dot.png", "image/png", Buffer.from(dotPng, "base64")),
      upload("规格 说明.txt", "text/plain", spec),
    ]),
  );
  const beforeDelete = await request("/state?project=" + project);
  const goalAtt = beforeDelete.goals.find((g) => g.id === disposable).attachments[0];
  const commentAtts = beforeDelete.comments.find((c) => c.goal === disposable).attachments;
  assert.equal(goalAtt.name, "notes.md");
  assert.equal(commentAtts.length, 2);
  assert.equal(commentAtts[1].name, "规格 说明.txt");
  const goalAttPath = join(home, "attachments", goalAtt.id);
  const attPath = join(home, "attachments", commentAtts[0].id);
  const fileAttPath = join(home, "attachments", commentAtts[1].id);
  assert.ok(existsSync(goalAttPath));
  assert.ok(existsSync(attPath));
  assert.ok(existsSync(fileAttPath));
  // The paired phone previews the image and saves originals before the goal is removed.
  const attachment = async (item, download = false) =>
    JSON.parse(await exchange(JSON.stringify({ attachment: item.id, download })));
  const sha256 = (data) => createHash("sha256").update(data, "base64").digest("hex");
  assert.deepEqual(await attachment(commentAtts[0]), { mime: "image/png", sha256: sha256(dotPng) });
  assert.equal((await attachment(commentAtts[0], true)).sha256, sha256(dotPng));
  assert.equal(await attachment(goalAtt), null);
  assert.equal((await attachment(commentAtts[1], true)).sha256, sha256(spec));
  const notePath =
    "/attachments?id=" + encodeURIComponent(goalAtt.id) + "&name=notes.md&download=1";
  const note = await phone(notePath, iphone);
  assert.equal(note.data, "# hello world\n");
  assert.equal(note.cacheControl, "no-store");
  await request("/mobile/revoke", { id: otherDevice.id });
  assert.equal((await phone(notePath, iphone)).status, 401);
  assert.equal((await phone("/state?since=" + otherView.mobile.revision, iphone)).status, 401);
  assert.equal((await attachment(goalAtt, true)).sha256, sha256(noteMd));
  const dlRes = await fetch(url + notePath, { headers: { Authorization: "Bearer " + token } });
  assert.equal(dlRes.status, 200);
  assert.match(dlRes.headers.get("cache-control"), /immutable/);
  assert.equal(dlRes.headers.get("x-content-type-options"), "nosniff");
  assert.ok((dlRes.headers.get("content-disposition") || "").includes("attachment"));
  assert.equal(await dlRes.text(), "# hello world\n");
  // Keep a download open while Android deletes the goal. Existing readers can
  // finish, but a new request must not be able to open the removed file.
  const activeDownload = await fetch(url + "/attachments?id=" + commentAtts[1].id + "&download=1", {
    headers: { Authorization: "Bearer " + token },
  });
  assert.equal(activeDownload.status, 200);
  await phoneAPI("/goals/delete", { id: disposable });
  assert.equal(await attachment(commentAtts[1], true), null);
  assert.ok(spec.equals(new Uint8Array(await activeDownload.arrayBuffer())));
  const afterDelete = await request("/state?project=" + project);
  assert.ok(!afterDelete.goals.some((g) => g.id === disposable));
  assert.ok(!afterDelete.comments.some((c) => c.goal === disposable));
  assert.ok(!existsSync(goalAttPath));
  assert.ok(!existsSync(attPath));
  assert.ok(!existsSync(fileAttPath));
  assert.equal(afterDelete.goals[0].id, id);
  assert.equal(persisted.goals[0].status, "archived");
  assert.deepEqual(
    persisted.turns.find((t) => t.turn === 1).events.map((e) => [e.kind, e.text]),
    [
      ["judgment", "Verified workspace layout and memory connection"],
      ["decision", "Proceed with local build and skip external upload"],
      ["action", "Logged in and saved preference to memory"],
      ["summary", "Completed setup and verified memory write"],
    ],
  );
  assert.deepEqual(persisted.goals[0].execution, execution);
  assert.equal(persisted.goals[0].next, 0);
  assert.equal(persisted.comments.length, 8);
  assert.deepEqual(persisted.goals[0].okr, focus.goals[0].okr);
  const [history] = await request("/usage");
  assert.deepEqual([history.turns, history.reported, history.tokens], [9, 6, 600]);
  assert.ok(history.elapsedMs >= usage.elapsedMs);
  passed("Rest, resume, archive, reopen the database and delete a goal cleanly");

  const folder = join(home, "local");
  mkdirSync(folder);
  const local = (await request("/projects/open", { path: folder })).id;
  const empty = await request("/state?project=" + local);
  assert.deepEqual([empty.goals, empty.turns, empty.comments], [[], [], []]);
  assert.equal((await request("/state?project=" + project)).goals[0].id, id);
  assert.ok(!existsSync(join(folder, "one.manifest.toml")));
  assert.equal(await request("/projects/tasks?project=" + local), null);
  assert.deepEqual(await request("/projects/runs?project=" + local), []);
  await assert.rejects(request("/projects/run", { ...dev, project: local }));
  passed("Switch to an existing directory without mixing projects or changing its files");

  // Run the same controlled peer through both managed Node adapter entry points.
  const platform = process.platform + "-" + process.arch;
  for (const [name, adapter, bin, cli] of [
    ["Codex", "codex-acp", "@openai/codex-" + platform + "/vendor/smoke/bin", "codex"],
    ["Claude", "claude-agent-acp", "@anthropic-ai/claude-agent-sdk-" + platform, "claude"],
  ]) {
    const dir = join(home, "agents", name);
    const dist = join(dir, "node_modules/@agentclientprotocol", adapter, "dist");
    const launcher = join(dir, "node_modules", bin);
    mkdirSync(dist, { recursive: true });
    mkdirSync(launcher, { recursive: true });
    writeFileSync(join(dir, "version"), "smoke");
    writeFileSync(join(dir, "node"), process.execPath);
    copyFileSync(
      join(agent, windows ? "antigravity.exe" : "antigravity"),
      join(launcher, cli + (windows ? ".exe" : "")),
    );
    copyFileSync(join(agent, windows ? "peer.cjs" : "antigravity"), join(dist, "index.js"));
  }
  const cursorDir = join(home, "agents", "Cursor");
  const cursorPkg = join(cursorDir, "dist-package");
  mkdirSync(cursorPkg, { recursive: true });
  writeFileSync(join(cursorDir, "version"), "smoke");
  if (windows) {
    copyFileSync(join(agent, "antigravity.exe"), join(cursorPkg, "cursor-agent.exe"));
    copyFileSync(join(agent, "peer.cjs"), join(cursorPkg, "peer.cjs"));
    writeFileSync(join(cursorPkg, "cursor-agent.cmd"), '@"%~dp0cursor-agent.exe" %*\r\n');
  } else {
    copyFileSync(join(agent, "antigravity"), join(cursorPkg, "cursor-agent"));
  }
  assert.deepEqual(await request("/agents/status?agent=Cursor"), {
    auth: "signedOut",
    cliVersion: "1.5.32",
  });
  writeFileSync(join(cursorPkg, "signed-in"), "");
  assert.deepEqual(await request("/agents/status?agent=Cursor"), {
    auth: "signedIn",
    cliVersion: "1.5.32",
  });
  const cursorOptions = await request("/agents/options?project=" + local + "&agent=Cursor");
  assert.deepEqual(
    cursorOptions.options.map((f) => [f.id, f.current, f.values.map((v) => v.value)]),
    [
      ["model", "auto", ["auto", "sonnet"]],
      ["mode", "agent", ["agent", "plan", "full-access"]],
    ],
  );
  const cursorGoal = (
    await request("/goals", {
      project: local,
      title: "Cursor check",
      agent: "Cursor",
      prompt: "cursor-turn",
      execution: { options: { model: "sonnet", mode: "plan" } },
      send: true,
    })
  ).id;
  const cursorDone = await waitFor(
    (s) =>
      s.goals.some(
        (g) =>
          g.id === cursorGoal &&
          !g.busy &&
          s.turns.some((t) => t.goal === cursorGoal && t.status === "completed"),
      ),
    "/state?project=" + local,
  );
  assert.ok(cursorDone.turns.some((t) => t.goal === cursorGoal && t.body.endsWith("cursor-turn")));
  await request("/goals/delete", { id: cursorGoal });
  const ocDir = join(home, "agents", "OpenCode");
  mkdirSync(ocDir, { recursive: true });
  writeFileSync(join(ocDir, "version"), "smoke");
  if (windows) {
    copyFileSync(join(agent, "antigravity.exe"), join(ocDir, "opencode.exe"));
    copyFileSync(join(agent, "peer.cjs"), join(ocDir, "peer.cjs"));
  } else {
    copyFileSync(join(agent, "antigravity"), join(ocDir, "opencode"));
  }
  assert.deepEqual(await request("/agents/status?agent=OpenCode"), {
    auth: "signedOut",
    cliVersion: "2.6.6",
  });
  writeFileSync(join(ocDir, "signed-in"), "");
  assert.deepEqual(await request("/agents/status?agent=OpenCode"), {
    auth: "signedIn",
    cliVersion: "2.6.6",
  });
  const ocOptions = await request("/agents/options?project=" + local + "&agent=OpenCode");
  assert.deepEqual(
    ocOptions.options.map((f) => [f.id, f.current, f.values.map((v) => v.value)]),
    [
      ["model", "venus/gemini-4-hydrogen", ["venus/gemini-4-hydrogen", "opencode/big-pickle"]],
      ["effort", "default", ["default", "high"]],
      ["mode", "build", ["build", "plan"]],
    ],
  );
  const ocGoal = (
    await request("/goals", {
      project: local,
      title: "OpenCode check",
      agent: "OpenCode",
      prompt: "opencode-turn",
      execution: { options: { model: "opencode/big-pickle", effort: "high", mode: "plan" } },
      send: true,
    })
  ).id;
  const ocDone = await waitFor(
    (s) =>
      s.goals.some(
        (g) =>
          g.id === ocGoal &&
          !g.busy &&
          s.turns.some((t) => t.goal === ocGoal && t.status === "completed"),
      ),
    "/state?project=" + local,
  );
  assert.ok(ocDone.turns.some((t) => t.goal === ocGoal && t.body.endsWith("opencode-turn")));
  await request("/goals/delete", { id: ocGoal });
  const draft = { project: local, title: "Draft", agent: "Codex", prompt: "review @nested" };
  const cwd = join(empty.projects.find((p) => p.id === local).path, "src", "开发 目录");
  mkdirSync(cwd, { recursive: true });
  writeFileSync(join(cwd, "nested"), "");
  mkdirSync(join(cwd, ".git"));
  writeFileSync(join(cwd, ".git", "HEAD"), "ref: refs/heads/main\n");
  const search = await request(
    "/projects/files?project=" +
      encodeURIComponent(local) +
      "&cwd=" +
      encodeURIComponent(cwd) +
      "&q=nest",
  );
  assert.deepEqual(search.items, [{ path: "nested", name: "nested", dir: "", folder: false }]);
  const rootSearch = await request(
    "/projects/files?project=" + encodeURIComponent(local) + "&cwd=" + encodeURIComponent(cwd),
  );
  assert.ok(!rootSearch.items.some((item) => item.name === ".git"));
  await assert.rejects(request("/goals", { ...draft, execution: { cwd: path } }));
  const mobileState = "/state?project=" + local;
  const folders = await phoneAPI(mobileState);
  const remoteCwd = folders.projects.find((p) => p.id === local).path + "/src/开发 目录";
  assert.equal(remoteCwd, cwd.split(sep).join("/"));
  assert.equal(await phoneAPI(mobileState + "&since=" + folders.mobile.revision), null);
  assert.equal((await phoneAPI("/state?overview=1&since=" + folders.mobile.revision)).project, "");
  const first = (await phoneAPI("/goals", draft)).id;
  await phoneAPI("/goals/edit", {
    ...draft,
    id: first,
    title: "Review",
    execution: { cwd: remoteCwd },
    minutes: 30,
    reminder: "check",
    attachments: [
      { name: "brief.txt", mime: "text/plain", data: Buffer.from("brief").toString("base64") },
    ],
    keepAttachments: [],
  });
  const savedWithAtt = (await request("/state?project=" + local)).goals[0];
  assert.equal(savedWithAtt.execution.cwd, cwd);
  const changed = await phoneAPI(mobileState + "&since=" + folders.mobile.revision);
  assert.equal(changed.goals[0].execution.cwd, remoteCwd);
  assert.equal(savedWithAtt.attachments.length, 1);
  const briefPath = join(home, "attachments", savedWithAtt.attachments[0].id);
  assert.ok(existsSync(briefPath));
  const briefHash = sha256(Buffer.from("brief"));
  assert.equal((await attachment(savedWithAtt.attachments[0], true)).sha256, briefHash);
  const editDraft = { ...draft, id: first, execution: { cwd: remoteCwd } };
  const replaceBrief = {
    ...editDraft,
    keepAttachments: [],
    removeAttachments: [savedWithAtt.attachments[0].id],
  };
  async function editDuringUpload(form, change) {
    const { type, chunks } = streamForm(form);
    async function* stream() {
      yield (await chunks.next()).value;
      await change();
      yield* chunks;
    }
    return JSON.parse(await exchange(JSON.stringify({ path: "/goals/edit", type }), stream()));
  }
  if (camera || showDesktop) {
    // Keep the saved brief available while replacing it on a small volume.
    const brief = readFileSync(briefPath);
    await withLimitedAttachmentStorage(async (dir, bytes) => {
      writeFileSync(briefPath, brief);
      const { bavail, bsize } = statfsSync(realpathSync(dir));
      assert.ok(bavail * bsize >= bytes && bavail * bsize < 2 * bytes);
      const smallFiles = ["first.txt", "second.txt"].map((name) =>
        upload(name, "text/plain", Buffer.alloc(bytes, "x")),
      );
      const failed = await androidRequest("/goals/edit", attachmentForm(replaceBrief, smallFiles));
      assert.equal(failed.status, 507);
      assert.equal(JSON.parse(failed.data).error, storageFullResponse);
      assert.deepEqual(readdirSync(dir), [savedWithAtt.attachments[0].id]);
      assert.deepEqual(readFileSync(briefPath), brief);
      const unchanged = (await request(mobileState)).goals[0];
      assert.equal(unchanged.title, savedWithAtt.title);
      assert.deepEqual(unchanged.attachments, savedWithAtt.attachments);
      console.log("Android received 507 on the second attachment, kept the original brief and left no staged files");
    });
    assert.deepEqual(readFileSync(briefPath), brief);
    if (showDesktop) console.log("Windows restored the original attachment directory after the 64 MiB NTFS volume filled");
  }
  await request("/mobile/stop", {});
  await assert.rejects(androidRequest(mobileState), /Desktop offline/);
  await request("/mobile/start", { path: address });
  const resumedBrief = await phoneAPI(mobileState);
  assert.equal(resumedBrief.mobile.pairingRef, savedRef);
  assert.deepEqual(resumedBrief.goals[0].attachments, savedWithAtt.attachments);
  assert.equal((await attachment(savedWithAtt.attachments[0], true)).sha256, briefHash);
  console.log("Android restored the same pairing and downloaded the unchanged brief after the listener restarted");
  // The phone replaces the brief while the desktop adds a file with the same name.
  const phoneBrief = attachmentForm(replaceBrief, [upload("brief.txt", "text/plain", "phone")]);
  let desktopBrief;
  const replaced = await editDuringUpload(phoneBrief, async () => {
    await request("/goals/edit", {
      ...editDraft,
      attachments: [{ name: "brief.txt", mime: "text/plain", data: Buffer.from("desktop").toString("base64") }],
    });
    const current = (await request(mobileState)).goals[0].attachments;
    assert.equal(current.length, 2);
    desktopBrief = current[1];
  });
  assert.equal(replaced.status, 200);
  const merged = (await phoneAPI(mobileState)).goals[0].attachments;
  assert.equal(merged.length, 2, "Replacing the brief discarded the other device's attachment");
  assert.equal(merged[0].id, desktopBrief.id);
  assert.ok(!existsSync(briefPath));
  assert.equal(await attachment(savedWithAtt.attachments[0], true), null);
  for (const [index, contents] of ["desktop", "phone"].entries()) {
    const file = merged[index];
    assert.equal(file.name, "brief.txt");
    assert.equal(readFileSync(join(home, "attachments", file.id), "utf8"), contents);
    assert.equal((await attachment(file, true)).sha256, sha256(Buffer.from(contents)));
  }
  console.log("Android replaced only the selected attachment and kept the same-name desktop upload");
  console.log("Android downloaded both same-name files by ID and could no longer download the original");

  // Replace both attachments with a full set on the phone. The
  // original base64 request exceeded the service limit at six 20 MiB files.
  const sample = new File([Buffer.alloc(20 * 1024 * 1024, "design")], "sample.bin");
  const files = Array.from({ length: 6 }, (_, i) => ({
    name: `设计 ${i}.bin`,
    mime: "application/octet-stream",
    file: sample,
  }));
  await phoneAPI("/goals/edit", attachmentForm({ ...editDraft, keepAttachments: [] }, files));
  assert.ok(merged.every((file) => !existsSync(join(home, "attachments", file.id))));
  const uploaded = (await request("/state?project=" + local)).goals[0].attachments;
  assert.deepEqual(
    uploaded.map((a) => a.name),
    files.map((f) => f.name),
  );
  assert.ok(uploaded.every((a) => a.size === sample.size));
  console.log("Android replaced the brief with six 20 MiB attachments");
  const review = {
    ...draft,
    id: first,
    title: "Review",
    execution: { cwd },
    minutes: 30,
    reminder: "check",
  };
  await request("/goals/edit", {
    ...review,
    keepAttachments: [],
    attachments: [{ name: "notes.md", mime: "text/markdown", data: noteMd.toString("base64") }],
  });
  assert.ok(uploaded.every((a) => !existsSync(join(home, "attachments", a.id))));
  const saved = (await request("/state?project=" + local)).goals[0];
  assert.equal(saved.attachments.length, 1);
  const [reviewFile] = saved.attachments;
  const reviewPath = join(home, "attachments", reviewFile.id);
  assert.equal((await attachment(reviewFile, true)).sha256, sha256(noteMd));
  assert.equal(saved.title, "Review");
  assert.equal(saved.execution.cwd, cwd);
  assert.equal(saved.minutes, 30);
  assert.equal(saved.status, "resting");
  assert.equal(saved.session, "");
  assert.equal(saved.next, 0);
  assert.deepEqual(
    (await phoneAPI(mobileState + "&since=" + changed.mobile.revision)).goals[0].attachments,
    saved.attachments,
  );
  // The desktop has accepted the headers. Revoke while the paired Android
  // client is still sending the form and preserve the desktop's saved edit.
  const attachmentFiles = () => readdirSync(join(home, "attachments")).sort();
  const beforeRevoke = attachmentFiles();
  const replacement = attachmentForm(
    { ...editDraft, removeAttachments: [reviewFile.id], keepAttachments: [] },
    [upload(reviewFile.name, "text/markdown", spec)],
  );
  const revokedUpload = await editDuringUpload(replacement, () => request("/mobile/revoke", { id: deviceID }));
  assert.equal(revokedUpload.status, 401);
  assert.deepEqual((await request(mobileState)).goals[0], saved);
  assert.deepEqual(attachmentFiles(), beforeRevoke);
  assert.deepEqual(readFileSync(reviewPath), noteMd);
  assert.equal(await attachment(reviewFile, true), null);
  assert.equal((await androidRequest("/state")).status, 401);
  console.log("Android same-name replacement returned 401 during revocation, preserving the original and blocking download");
  await restartWithBusyPort(() => request("/mobile/stop", {}));
  assert.equal((await request("/mobile")).retrying, false);
  // The next startup must respect the user's decision even with the port free.
  await stopServer();
  await boot();
  assert.equal((await request("/mobile")).running, false);
  await assert.rejects(androidRequest("/state"));
  assert.deepEqual((await request(mobileState)).goals[0].attachments, saved.attachments);
  assert.deepEqual(readFileSync(reviewPath), noteMd);
  await request("/goals/edit", { ...review, removeAttachments: [reviewFile.id] });
  assert.ok(!existsSync(reviewPath));
  assert.deepEqual((await request(mobileState)).goals[0].attachments, []);
  console.log("Desktop retained the attachment across restart until explicit removal");
  passed(
    "Save a phone draft in a subfolder and edit it on desktop without starting the agent or timer",
  );

  const second = (
    await request("/goals", { ...draft, agent: "Claude", title: "Build", prompt: "build" })
  ).id;
  await Promise.all([first, second].map((id) => request("/goals/start", { id })));
  const parallel = await waitFor(
    (s) =>
      s.goals.length === 2 &&
      s.goals.every((g) => g.busy) &&
      s.turns.length === 2 &&
      s.turns.every((t) => t.body),
  );
  assert.ok(parallel.turns.some((p) => p.goal === first && p.body.endsWith("review @nested")));
  assert.ok(parallel.turns.some((p) => p.goal === second && p.body.endsWith("build")));
  for (const goal of parallel.goals) {
    assert.equal(goal.okr.keyResults[0].progress, goal.title);
    assert.equal(goal.okr.summary.progress, goal.title);
  }
  const running = (await request("/usage")).filter((g) => g.project === local);
  assert.equal(running.length, 2);
  assert.ok(running.every((g) => g.turns === 1 && g.running && g.reported === 0));
  passed("Two goals recall shared memory after restart and report to their own timelines");

  const uninstall = () => request("/agents/remove", { agent: "Codex" });
  await assert.rejects(uninstall, /暂停正在运行的目标/);
  await request("/goals/pause", { id: first });
  writeFileSync(join(folder, "ready"), "");
  await waitFor((s) => s.goals.every((g) => !g.busy));
  await Promise.all([first, second].map((id) => request("/goals/archive", { id })));
  await uninstall();
  const pausedAdapter = Number(readFileSync(join(cwd, "adapter.pid"), "utf8"));
  assert.ok(Number.isSafeInteger(pausedAdapter) && pausedAdapter > 0);
  assert.throws(() => process.kill(pausedAdapter, 0), { code: "ESRCH" });
  const after = await request("/state?project=" + local);
  assert.equal(after.agents.find((a) => a.name === "Codex").version, "");
  assert.equal(after.turns.length, 2);
  assert.equal(after.turns.find((t) => t.goal === first).status, "interrupted");
  assert.equal(after.turns.find((t) => t.goal === second).status, "completed");
  assert.ok(after.goals.every((g) => g.status === "archived"));
  const stopped = (await request("/usage")).find((g) => g.id === first);
  assert.ok(!stopped.running && stopped.turns === 1 && stopped.timed === 1);
  passed("Protect busy agents and retain project history after uninstall");

  assert.equal(count, 10, "One IDE 固定保留 10 条关键冒烟用例");
} finally {
  if (android?.exitCode === null && !android.signalCode) {
    const exited = once(android, "exit");
    android.stdin.end();
    await exited;
  }
  db?.close();
  try {
    await stopServer();
  } finally {
    rmSync(work, { recursive: true, force: true, maxRetries: 3 });
  }
}
