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
