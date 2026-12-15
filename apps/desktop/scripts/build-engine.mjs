import { cpSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import esbuild from "esbuild";

const appDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const repoDir = join(appDir, "..", "..");
const coreDir = join(repoDir, "core");
const outDir = join(appDir, "out");

const bundleCoreSource = {
  name: "bundle-core-source",
  setup(build) {
    build.onResolve({ filter: /^core(\/|$)/ }, (args) =>
      build.resolve(`./${args.path.slice("core".length)}`, {
        kind: args.kind,
        resolveDir: coreDir,
      }),
    );
  },
};

mkdirSync(outDir, { recursive: true });

await esbuild.build({
  entryPoints: [join(appDir, "src", "engine", "index.ts")],
  outfile: join(outDir, "engine.cjs"),
  bundle: true,
  external: [
    "@vscode/sqlite3",
    "@vscode/ripgrep",
    "@lancedb/lancedb",
    "onnxruntime-node",
    "@parcel/watcher",
    "esbuild",
    "puppeteer",
    "puppeteer-chromium-resolver",
    "./xhr-sync-worker.js",
  ],
  format: "cjs",
  platform: "node",
  target: "node24",
  sourcemap: true,
  inject: [join(appDir, "scripts", "importMetaUrl.js")],
  define: { "import.meta.url": "importMetaUrl" },
  plugins: [bundleCoreSource],
  logLevel: "warning",
});

for (const file of [
  "vendor/tree-sitter.wasm",
  "llm/llamaTokenizerWorkerPool.mjs",
  "llm/llamaTokenizer.mjs",
  "llm/tiktokenWorkerPool.mjs",
]) {
  cpSync(join(coreDir, file), join(outDir, basename(file)));
}
cpSync(
  join(
    appDir,
    "node_modules",
    "jsdom",
    "lib",
    "jsdom",
    "living",
    "xhr",
    "xhr-sync-worker.js",
  ),
  join(outDir, "xhr-sync-worker.js"),
);
cpSync(
  join(
    dirname(
      createRequire(join(coreDir, "package.json")).resolve(
        "tree-sitter-wasms/package.json",
      ),
    ),
    "out",
  ),
  join(outDir, "tree-sitter-wasms"),
  { recursive: true, dereference: true },
);
cpSync(
  join(coreDir, "models", "all-MiniLM-L6-v2"),
  join(appDir, "models", "all-MiniLM-L6-v2"),
  { recursive: true },
);
