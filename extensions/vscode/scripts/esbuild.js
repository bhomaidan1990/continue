const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const { writeBuildTimestamp } = require("./utils");

const esbuild = require("esbuild");

const flags = process.argv.slice(2);

const esbuildConfig = {
  entryPoints: ["src/extension.ts"],
  bundle: true,
  outfile: "out/extension.js",
  external: ["vscode", "esbuild", "@vscode/sqlite3", "./xhr-sync-worker.js"],
  format: "cjs",
  platform: "node",
  sourcemap: flags.includes("--sourcemap"),

  // To allow import.meta.path for transformers.js
  // https://github.com/evanw/esbuild/issues/1492#issuecomment-893144483
  inject: ["./scripts/importMetaUrl.js"],
  define: { "import.meta.url": "importMetaUrl" },
  loader: { ".node": "file" },
  supported: { "dynamic-import": false },
  metafile: true,
  plugins: [
    {
      // Native .node addons must be required at runtime so Node loads the
      // binary and returns its exports. esbuild's "file" loader instead
      // returns the emitted filename as a string, which breaks packages
      // like @vscode/sqlite3 that attach properties to the binding object
      // ("Cannot create property cached on string ...").
      name: "native-node",
      setup(build) {
        build.onResolve({ filter: /\.node$|crypt32-/ }, (args) => {
          if (
            args.namespace === "native-node" ||
            /-[0-9A-F]{8}\.node$/.test(args.path)
          ) {
            return { path: args.path, external: true };
          }
          const resolved = path.resolve(args.resolveDir, args.path);
          const withExt = resolved.endsWith(".node")
            ? resolved
            : resolved + ".node";
          if (!fs.existsSync(withExt)) {
            // NAPI-RS packages (e.g. @lancedb/lancedb) require
            // ./lancedb.<target>.node from dist/, but the binary actually
            // lives in the sibling platform package
            // @lancedb/lancedb-<target>/. Resolve it there; otherwise
            // esbuild file loader returns a filename string and the
            // require "succeeds" with a string instead of the binding.
            const base = path.basename(withExt, ".node");
            const dot = base.indexOf(".");
            if (dot > 0) {
              const candidate = path.join(
                args.resolveDir,
                "..",
                "..",
                base.slice(0, dot) + "-" + base.slice(dot + 1),
                path.basename(withExt),
              );
              if (fs.existsSync(candidate)) {
                return { path: candidate, namespace: "native-node" };
              }
            }
            return undefined;
          }
          return { path: withExt, namespace: "native-node" };
        });
        // Dynamic/glob requires (onnxruntime-node binding.js) bypass
        // onResolve, so also intercept .node loads in the file namespace;
        // otherwise the file loader emits filename strings and
        // binding.InferenceSession is not a constructor.
        build.onLoad({ filter: /\.node$/ }, (args) => {
          return loadNativeNode(args.path);
        });
        build.onLoad({ filter: /.*/, namespace: "native-node" }, (args) => {
          return loadNativeNode(args.path);
        });
        function loadNativeNode(filePath) {
          const args = { path: filePath };
          const contents = fs.readFileSync(args.path);
          const hash = crypto
            .createHash("sha256")
            .update(contents)
            .digest("hex")
            .slice(0, 8)
            .toUpperCase();
          const base = path.basename(args.path, ".node");
          const filename = base + "-" + hash + ".node";
          fs.mkdirSync(path.join(__dirname, "..", "out"), {
            recursive: true,
          });
          fs.writeFileSync(
            path.join(__dirname, "..", "out", filename),
            contents,
          );
          return {
            contents: 'module.exports = require("./' + filename + '");',
            loader: "js",
          };
        }
      },
    },
    {
      name: "on-end-plugin",
      setup(build) {
        build.onEnd((result) => {
          if (result.errors.length > 0) {
            console.error("Build failed with errors:", result.errors);
            throw new Error(result.errors);
          } else {
            try {
              fs.writeFileSync(
                "./build/meta.json",
                JSON.stringify(result.metafile, null, 2),
              );
            } catch (e) {
              console.error("Failed to write esbuild meta file", e);
            }
            console.log("VS Code Extension esbuild complete"); // used verbatim in vscode tasks to detect completion
          }
        });
      },
    },
  ],
};

void (async () => {
  // Create .buildTimestamp.js before starting the first build
  writeBuildTimestamp();
  // Bundles the extension into one file
  if (flags.includes("--watch")) {
    const ctx = await esbuild.context(esbuildConfig);
    await ctx.watch();
  } else if (flags.includes("--notify")) {
    const inFile = esbuildConfig.entryPoints[0];
    const outFile = esbuildConfig.outfile;

    // The watcher automatically notices changes to source files
    // so the only thing it needs to be notified about is if the
    // output file gets removed.
    if (fs.existsSync(outFile)) {
      console.log("VS Code Extension esbuild up to date");
      return;
    }

    fs.watchFile(outFile, (current, previous) => {
      if (current.size > 0) {
        console.log("VS Code Extension esbuild rebuild complete");
        fs.unwatchFile(outFile);
        process.exit(0);
      }
    });

    console.log("Triggering VS Code Extension esbuild rebuild...");
    writeBuildTimestamp();
  } else {
    await esbuild.build(esbuildConfig);
  }
})();
