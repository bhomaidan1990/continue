import { copyFileSync, cpSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import esbuild from "esbuild";

const appDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const guiDist = join(appDir, "..", "..", "frontend", "chat", "dist");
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
    workbench: join(appDir, "src", "workbench", "workbench.ts"),
    "editor.worker": join(
      appDir,
      "node_modules",
      "monaco-editor",
      "esm",
      "vs",
      "editor",
      "editor.worker.js",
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
copyFileSync(
  join(appDir, "src", "workbench", "index.html"),
  join(workbenchOut, "index.html"),
);
copyFileSync(
  join(appDir, "src", "workbench", "icon.svg"),
  join(workbenchOut, "icon.svg"),
);
copyFileSync(join(appDir, "resources", "icon.png"), join(outDir, "icon.png"));

cpSync(guiDist, join(outDir, "gui"), { recursive: true });
