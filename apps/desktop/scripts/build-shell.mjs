import { cpSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import esbuild from "esbuild";

const appDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const guiDist = join(appDir, "..", "..", "gui", "dist");
const outDir = join(appDir, "out");

if (!existsSync(join(guiDist, "index.html"))) {
  console.error("gui/dist is missing: run npm run build in gui first");
  process.exit(1);
}

await esbuild.build({
  entryPoints: {
    main: join(appDir, "src", "main", "main.ts"),
    preload: join(appDir, "src", "main", "preload.ts"),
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

cpSync(guiDist, join(outDir, "gui"), { recursive: true });
