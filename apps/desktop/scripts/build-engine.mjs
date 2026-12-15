import { cpSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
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
// Drop stale worker copies from pre-bundle builds; they would ship
// with bare imports that fail in the packaged app.
for (const stale of ["llamaTokenizer.mjs"]) {
  rmSync(join(outDir, stale), { force: true });
}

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

await esbuild.build({
  entryPoints: [
    join(coreDir, "llm", "llamaTokenizerWorkerPool.mjs"),
    join(coreDir, "llm", "tiktokenWorkerPool.mjs"),
  ],
  outdir: outDir,
  outExtension: { ".js": ".mjs" },
  banner: {
    js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
  },
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node24",
  logLevel: "warning",
});

cpSync(
  join(coreDir, "vendor", "tree-sitter.wasm"),
  join(outDir, "tree-sitter.wasm"),
);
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

// The packaged app has no node_modules for these: a bare import in a
// bundled worker is exactly the startup failure this bundling fixes.
for (const worker of [
  "llamaTokenizerWorkerPool.mjs",
  "tiktokenWorkerPool.mjs",
]) {
  const text = readFileSync(join(outDir, worker), "utf8");
  if (/from\s*["']workerpool["']|require\(["']workerpool["']\)/.test(text)) {
    throw new Error(`${worker} still imports bare "workerpool"`);
  }
}
