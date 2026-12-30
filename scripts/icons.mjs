import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";

const output = "src-tauri/target/desktop-icons";
const assets = "../ios/OneIDE/Assets.xcassets";
const mark = readFileSync("src/one.svg", "utf8");
mkdirSync(output, { recursive: true });

// Match Handy Pick's 824px tile. iOS applies its own corner mask to the full tile.
function render(name, viewBox, radius, ...args) {
  const source = `${output}/${name}.svg`;
  writeFileSync(source, `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="${viewBox}">
    <rect x="100" y="100" width="824" height="824" rx="${radius}" fill="#fff"/>
    <g transform="translate(172 172) scale(${680 / 1024})">${mark}</g>
  </svg>`);
  execFileSync("pnpm", ["exec", "tauri", "icon", source, "--output", output, ...args], {
    stdio: "inherit",
  });
}

render("desktop", "0 0 1024 1024", 184);
render("phone", "100 100 824 824", 0, "--png", "1024");
for (const file of ["32x32.png", "64x64.png", "128x128.png", "128x128@2x.png", "icon.png", "icon.ico", "icon.icns"]) {
  copyFileSync(`${output}/${file}`, `src-tauri/icons/${file}`);
}
const macLayers = "src-tauri/icons/OneIDE.icon/Assets";
mkdirSync(macLayers, { recursive: true });
copyFileSync("src/one.svg", `${macLayers}/one.svg`);
copyFileSync("src/one.svg", `${assets}/one.imageset/one.svg`);
copyFileSync(`${output}/1024x1024.png`, `${assets}/AppIcon.appiconset/AppIcon.png`);
if (process.platform === "darwin") {
  // App Store Connect rejects iOS AppIcon PNGs that contain an alpha channel (ITMS-90717).
  const icon = `${assets}/AppIcon.appiconset/AppIcon.png`;
  execFileSync("swift", [
    "-e",
    `import Foundation; import ImageIO; import CoreGraphics; import UniformTypeIdentifiers
     let url = URL(fileURLWithPath: CommandLine.arguments[1])
     let src = CGImageSourceCreateWithURL(url as CFURL, nil)!
     let img = CGImageSourceCreateImageAtIndex(src, 0, nil)!
     let ctx = CGContext(data: nil, width: img.width, height: img.height, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)!
     ctx.setFillColor(red: 1, green: 1, blue: 1, alpha: 1)
     ctx.fill(CGRect(x: 0, y: 0, width: img.width, height: img.height))
     ctx.draw(img, in: CGRect(x: 0, y: 0, width: img.width, height: img.height))
     let out = ctx.makeImage()!
     let dst = CGImageDestinationCreateWithURL(url as CFURL, UTType.png.identifier as CFString, 1, nil)!
     CGImageDestinationAddImage(dst, out, nil)
     guard CGImageDestinationFinalize(dst) else { exit(1) }`,
    icon,
  ]);
}
