#!/usr/bin/env node
// Install a freedesktop entry + icon so Continue Desktop shows its
// real icon in the start menu / app grid instead of the generic
// gear used for unpackaged Electron dev launches. Linux only.
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import electron from "electron";

if (process.platform !== "linux") {
  console.error("install-desktop-entry is Linux only");
  process.exit(1);
}
const appDir = dirname(dirname(fileURLToPath(import.meta.url)));
const iconSrc = join(appDir, "resources", "icon.png");
const mainJs = join(appDir, "out", "main.cjs");
if (!existsSync(iconSrc) || !existsSync(mainJs)) {
  console.error(
    "Build first: npm run build (needs resources/icon.png and out/main.cjs)",
  );
  process.exit(1);
}
const dataHome =
  process.env.XDG_DATA_HOME || join(homedir(), ".local", "share");
const iconDir = join(dataHome, "icons", "hicolor", "512x512", "apps");
const appsDir = join(dataHome, "applications");
mkdirSync(iconDir, { recursive: true });
mkdirSync(appsDir, { recursive: true });
copyFileSync(iconSrc, join(iconDir, "continue-desktop.png"));
const entry = `[Desktop Entry]
Type=Application
Name=Continue Desktop
Comment=Continue desktop editor for local and bring-your-own-key LLMs
Exec=${electron} ${mainJs} %U
Icon=continue-desktop
Terminal=false
Categories=Development;IDE;
StartupWMClass=continue-desktop
`;
const entryPath = join(appsDir, "continue-desktop.desktop");
writeFileSync(entryPath, entry);
console.log(`Installed ${entryPath} and icon continue-desktop.png`);
