import { copyFileSync, cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import esbuild from "esbuild";

const appDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const frontendDir = join(appDir, "..", "frontend");
const editorDir = join(frontendDir, "editor");
const guiDist = join(frontendDir, "chat", "dist");
const outDir = join(appDir, "out");

if (!existsSync(join(guiDist, "index.html"))) {
  console.error(
    "frontend/chat/dist is missing: run npm run build -w frontend/chat first",
  );
  process.exit(1);
}

await esbuild.build({
  entryPoints: {
    main: join(appDir, "src", "main", "main.ts"),
    preload: join(appDir, "src", "main", "preload.ts"),
    "workbench-preload": join(appDir, "src", "main", "workbench-preload.ts"),
  },
  outdir: outDir,
  outExtension: { ".js": ".cjs" },
  bundle: true,
  external: ["electron"],
  format: "cjs",
  platform: "node",
  target: "node24",
  sourcemap: true,
  logLevel: "warning",
});

const workbenchOut = join(outDir, "workbench");
mkdirSync(workbenchOut, { recursive: true });
await esbuild.build({
  entryPoints: {
    workbench: join(editorDir, "workbench.ts"),
    "editor.worker": createRequire(join(editorDir, "package.json")).resolve(
      "monaco-editor/editor/editor.worker.js",
    ),
  },
  outdir: workbenchOut,
  bundle: true,
  format: "iife",
  platform: "browser",
  target: "chrome140",
  loader: { ".ttf": "file" },
  minify: true,
  logLevel: "warning",
});
copyFileSync(join(editorDir, "index.html"), join(workbenchOut, "index.html"));
copyFileSync(join(editorDir, "icon.svg"), join(workbenchOut, "icon.svg"));
copyFileSync(join(appDir, "resources", "icon.png"), join(outDir, "icon.png"));

const guiOut = join(outDir, "gui");
rmSync(guiOut, { recursive: true, force: true });
cpSync(guiDist, guiOut, { recursive: true });
