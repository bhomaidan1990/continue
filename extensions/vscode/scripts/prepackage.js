const fs = require("fs");
const path = require("path");

const ncp = require("ncp").ncp;
const { rimrafSync } = require("rimraf");

const {
  validateFilesPresent,
  execCmdSync,
  autodetectPlatformAndArch,
} = require("../../../scripts/util/index");

const { generateAndCopyConfigYamlSchema } = require("./generate-copy-config");
const { installAndCopyNodeModules } = require("./install-copy-nodemodule");
const { npmInstall } = require("./npm-install");
const { writeBuildTimestamp, continueDir } = require("./utils");

// Clear folders that will be packaged to ensure clean slate
rimrafSync(path.join(__dirname, "..", "bin"));
rimrafSync(path.join(__dirname, "..", "out"));
fs.mkdirSync(path.join(__dirname, "..", "out", "node_modules"), {
  recursive: true,
});
const guiDist = path.join(__dirname, "..", "..", "..", "gui", "dist");
if (!fs.existsSync(guiDist)) {
  fs.mkdirSync(guiDist, { recursive: true });
}

const skipInstalls = process.env.SKIP_INSTALLS === "true";
const skipNpmInstalls = process.env.SKIP_NPM_INSTALLS === "true";

// Get the target to package for
let target = undefined;
const args = process.argv;
if (args[2] === "--target") {
  target = args[3];
}
if (!target) {
  const envTarget =
    process.env.CONTINUE_VSCODE_TARGET ||
    process.env.CONTINUE_BUILD_TARGET ||
    process.env.VSCODE_TARGET;
  if (envTarget && typeof envTarget === "string") {
    target = envTarget.trim();
  }
}

let os;
let arch;
if (target) {
  [os, arch] = target.split("-");
} else {
  [os, arch] = autodetectPlatformAndArch();
}

const isAlpineTarget = os === "alpine";
if (isAlpineTarget) {
  os = "linux";
}
if (arch === "armhf") {
  arch = "arm64";
}
target = `${os}-${arch}`;
console.log("[info] Using target: ", target);

const exe = os === "win32" ? ".exe" : "";

const isWinTarget = target?.startsWith("win");
const isLinuxTarget = target?.startsWith("linux");
const isMacTarget = target?.startsWith("darwin");

const hostTarget = `${process.platform}-${process.arch}`;
if (target !== hostTarget) {
  throw new Error(
    `Native SQLite bindings are built for the host (${hostTarget}). ` +
      `Run packaging on a matching host instead of targeting ${target}.`,
  );
}

if (isLinuxTarget) {
  const runtimeReport = process.report?.getReport?.();
  const hostUsesGlibc = Boolean(runtimeReport?.header?.glibcVersionRuntime);
  if (isAlpineTarget === hostUsesGlibc) {
    throw new Error(
      `Linux target libc does not match the build host (target: ${
        isAlpineTarget ? "musl" : "glibc"
      }).`,
    );
  }
}

void (async () => {
  const startTime = Date.now();
  console.log(
    `[info] Packaging extension for target ${target} - started at ${new Date().toISOString()}`,
  );

  // Make sure we have an initial timestamp file
  writeBuildTimestamp();

  if (!skipInstalls) {
    const installStart = Date.now();
    console.log(`[timer] Starting npm installs at ${new Date().toISOString()}`);
    const installTasks = [generateAndCopyConfigYamlSchema()];
    if (!skipNpmInstalls) {
      installTasks.push(npmInstall());
    }
    await Promise.all(installTasks);
    console.log(
      `[timer] npm installs completed in ${Date.now() - installStart}ms`,
    );
  }

  process.chdir(path.join(continueDir, "gui"));

  // Then copy over the dist folder to the VSCode extension //
  const vscodeGuiPath = path.join("../extensions/vscode/gui");
  rimrafSync(vscodeGuiPath);
  fs.mkdirSync(vscodeGuiPath, { recursive: true });
  const vscodeCopyStart = Date.now();
  console.log(`[timer] Starting VSCode copy at ${new Date().toISOString()}`);
  await new Promise((resolve, reject) => {
    ncp("dist", vscodeGuiPath, (error) => {
      if (error) {
        console.log(
          "Error copying React app build to VSCode extension: ",
          error,
        );
        reject(error);
      } else {
        console.log("Copied gui build to VSCode extension");
        resolve();
      }
    });
  });
  console.log(
    `[timer] VSCode copy completed in ${Date.now() - vscodeCopyStart}ms`,
  );

  if (!fs.existsSync(path.join("dist", "assets", "index.js"))) {
    throw new Error("gui build did not produce index.js");
  }
  if (!fs.existsSync(path.join("dist", "assets", "index.css"))) {
    throw new Error("gui build did not produce index.css");
  }

  // Copy over native / wasm modules //
  process.chdir("../extensions/vscode");

  fs.mkdirSync("bin", { recursive: true });

  // onnxruntime-node
  const onnxCopyStart = Date.now();
  console.log(
    `[timer] Starting onnxruntime copy at ${new Date().toISOString()}`,
  );
  await new Promise((resolve, reject) => {
    ncp(
      path.join(__dirname, "../../../core/node_modules/onnxruntime-node/bin"),
      path.join(__dirname, "../bin"),
      {
        dereference: true,
      },
      (error) => {
        if (error) {
          console.warn("[info] Error copying onnxruntime-node files", error);
          reject(error);
        }
        resolve();
      },
    );
  });
  console.log(
    `[timer] onnxruntime copy completed in ${Date.now() - onnxCopyStart}ms`,
  );
  if (target) {
    // If building for production, only need the binaries for current platform
    try {
      if (!target.startsWith("darwin")) {
        rimrafSync(path.join(__dirname, "../bin/napi-v3/darwin"));
      }
      if (!target.startsWith("linux")) {
        rimrafSync(path.join(__dirname, "../bin/napi-v3/linux"));
      }
      if (!target.startsWith("win")) {
        rimrafSync(path.join(__dirname, "../bin/napi-v3/win32"));
      }

      // Also don't want to include cuda/shared/tensorrt binaries, they are too large
      if (target.startsWith("linux")) {
        const filesToRemove = [
          "libonnxruntime_providers_cuda.so",
          "libonnxruntime_providers_shared.so",
          "libonnxruntime_providers_tensorrt.so",
        ];
        filesToRemove.forEach((file) => {
          const filepath = path.join(
            __dirname,
            "../bin/napi-v3/linux/x64",
            file,
          );
          if (fs.existsSync(filepath)) {
            fs.rmSync(filepath);
          }
        });
      }
    } catch (e) {
      console.warn("[info] Error removing unused binaries", e);
    }
  }
  console.log("[info] Copied onnxruntime-node");
  // The bundled onnxruntime_binding.node is emitted into out/ and dlopens
  // libonnxruntime.so from its own directory, so ship the shared library
  // next to it or local embeddings fail to load.
  fs.mkdirSync(path.join(__dirname, "../out"), { recursive: true });
  for (const file of fs.readdirSync(
    path.join(__dirname, "../bin/napi-v3", process.platform, process.arch),
  )) {
    if (file.startsWith("libonnxruntime")) {
      fs.copyFileSync(
        path.join(
          __dirname,
          "../bin/napi-v3",
          process.platform,
          process.arch,
          file,
        ),
        path.join(__dirname, "../out", file),
      );
    }
  }

  // tree-sitter-wasm
  fs.mkdirSync("out", { recursive: true });

  await new Promise((resolve, reject) => {
    ncp(
      path.join(__dirname, "../../../core/node_modules/tree-sitter-wasms/out"),
      path.join(__dirname, "../out/tree-sitter-wasms"),
      { dereference: true },
      (error) => {
        if (error) {
          console.warn("[error] Error copying tree-sitter-wasm files", error);
          reject(error);
        } else {
          resolve();
        }
      },
    );
  });

  const filesToCopy = [
    "../../../core/vendor/tree-sitter.wasm",
    "../../../core/llm/llamaTokenizerWorkerPool.mjs",
    "../../../core/llm/llamaTokenizer.mjs",
    "../../../core/llm/tiktokenWorkerPool.mjs",
    "../../../core/util/start_ollama.sh",
  ];

  for (const f of filesToCopy) {
    fs.copyFileSync(
      path.join(__dirname, f),
      path.join(__dirname, "..", "out", path.basename(f)),
    );
    console.log(`[info] Copied ${path.basename(f)}`);
  }

  // tree-sitter tag query files
  // ncp(
  //   path.join(
  //     __dirname,
  //     "../../../core/node_modules/llm-code-highlighter/dist/tag-qry",
  //   ),
  //   path.join(__dirname, "../out/tag-qry"),
  //   (error) => {
  //     if (error)
  //       console.warn("Error copying code-highlighter tag-qry files", error);
  //   },
  // );

  // textmate-syntaxes
  await new Promise((resolve, reject) => {
    ncp(
      path.join(__dirname, "../textmate-syntaxes"),
      path.join(__dirname, "../gui/textmate-syntaxes"),
      (error) => {
        if (error) {
          console.warn("[error] Error copying textmate-syntaxes", error);
          reject(error);
        } else {
          resolve();
        }
      },
    );
  });

  const lancedbTarget = isLinuxTarget
    ? `${target}-${isAlpineTarget ? "musl" : "gnu"}`
    : isWinTarget
      ? `${target}-msvc`
      : target;

  const lancedbPackagesByTarget = {
    "darwin-arm64": "@lancedb/lancedb-darwin-arm64",
    "darwin-x64": "@lancedb/lancedb-darwin-x64",
    "linux-arm64-gnu": "@lancedb/lancedb-linux-arm64-gnu",
    "linux-arm64-musl": "@lancedb/lancedb-linux-arm64-musl",
    "linux-x64-gnu": "@lancedb/lancedb-linux-x64-gnu",
    "linux-x64-musl": "@lancedb/lancedb-linux-x64-musl",
    "win32-x64-msvc": "@lancedb/lancedb-win32-x64-msvc",
    "win32-arm64-msvc": "@lancedb/lancedb-win32-arm64-msvc",
  };

  const packageToInstall = lancedbPackagesByTarget[lancedbTarget];
  let packageDirName;
  let expectedPackagePath;
  if (packageToInstall) {
    packageDirName = packageToInstall.split("/").pop();
    expectedPackagePath = path.join(
      __dirname,
      "..",
      "node_modules",
      "@lancedb",
      packageDirName,
    );

    if (!fs.existsSync(expectedPackagePath)) {
      console.log(
        `[info] Installing LanceDB binary for ${target}: ${packageToInstall}`,
      );
      const lancedbVersion = require(
        path.join(
          __dirname,
          "..",
          "node_modules",
          "@lancedb",
          "lancedb",
          "package.json",
        ),
      ).version;
      await installAndCopyNodeModules(
        `${packageToInstall}@${lancedbVersion}`,
        "@lancedb",
      );
      if (!fs.existsSync(expectedPackagePath)) {
        throw new Error(
          `Failed to install LanceDB binary at ${expectedPackagePath}`,
        );
      }
    } else {
      console.log(
        `[info] LanceDB binary already present for ${target} at ${expectedPackagePath}`,
      );
    }
  } else {
    console.warn(
      `[warn] No LanceDB package mapping found for target ${target}`,
    );
  }

  // Keep sqlite3 as a real Node.js package at runtime. Bundling its JavaScript
  // wrapper turns the native binding path into a string, which breaks the
  // package's binding loader (and prevents the extension from activating).
  console.log("[info] Copying @vscode/sqlite3 runtime package from core");
  fs.mkdirSync(path.join(__dirname, "../out/node_modules/@vscode"), {
    recursive: true,
  });
  await new Promise((resolve, reject) => {
    ncp(
      path.join(__dirname, "../../../core/node_modules/@vscode/sqlite3"),
      path.join(__dirname, "../out/node_modules/@vscode/sqlite3"),
      { dereference: true },
      (error) => {
        if (error) {
          console.error(
            "[error] Error copying @vscode/sqlite3 runtime package",
            error,
          );
          reject(error);
        } else {
          const packageJson = path.join(
            __dirname,
            "../out/node_modules/@vscode/sqlite3/package.json",
          );
          if (!fs.existsSync(packageJson)) {
            reject(new Error("@vscode/sqlite3 package.json was not copied"));
          } else {
            console.log(
              "[info] Copied @vscode/sqlite3 runtime package and native binding",
            );
            resolve();
          }
        }
      },
    );
  });

  // Copy node_modules for pre-built binaries
  // LanceDB's JavaScript modules are already bundled into out/extension.js.
  // Its platform-specific native package is copied explicitly below; copying
  // the entire @lancedb scope here would ship a second, unused JS copy.
  const NODE_MODULES_TO_COPY = ["@vscode/ripgrep", "workerpool"];

  fs.mkdirSync("out/node_modules", { recursive: true });

  await Promise.all(
    NODE_MODULES_TO_COPY.map(
      (mod) =>
        new Promise((resolve, reject) => {
          fs.mkdirSync(`out/node_modules/${mod}`, { recursive: true });
          ncp(
            `node_modules/${mod}`,
            `out/node_modules/${mod}`,
            { dereference: true },
            function (error) {
              if (error) {
                console.error(`[error] Error copying ${mod}`, error);
                reject(error);
              } else {
                console.log(`[info] Copied ${mod}`);
                resolve();
              }
            },
          );
        }),
    ),
  );

  console.log(`[info] Copied ${NODE_MODULES_TO_COPY.join(", ")}`);

  // @vscode/ripgrep >= 1.16 ships the binary in a platform package
  // (@vscode/ripgrep-<os>-<arch>/bin/rg); the extension spawns it from
  // out/node_modules/@vscode/ripgrep/bin/rg, so place it there.
  const ripgrepBinarySource = path.join(
    __dirname,
    "..",
    "node_modules",
    "@vscode",
    `ripgrep-${os}-${arch}`,
    "bin",
    `rg${exe}`,
  );
  const ripgrepBinaryDest = path.join(
    __dirname,
    "..",
    "out",
    "node_modules",
    "@vscode",
    "ripgrep",
    "bin",
    `rg${exe}`,
  );
  if (!fs.existsSync(ripgrepBinaryDest)) {
    if (!fs.existsSync(ripgrepBinarySource)) {
      throw new Error(
        `Ripgrep binary not found at ${ripgrepBinarySource}. ` +
          `Ensure @vscode/ripgrep-${os}-${arch} is installed.`,
      );
    }
    fs.mkdirSync(path.dirname(ripgrepBinaryDest), { recursive: true });
    fs.copyFileSync(ripgrepBinarySource, ripgrepBinaryDest);
    fs.chmodSync(ripgrepBinaryDest, 0o755);
    console.log(`[info] Copied ripgrep binary to ${ripgrepBinaryDest}`);
  }

  if (packageDirName && expectedPackagePath) {
    const expectedOutPackagePath = path.join(
      __dirname,
      "..",
      "out",
      "node_modules",
      "@lancedb",
      packageDirName,
    );
    const expectedOutIndexPath = path.join(
      expectedOutPackagePath,
      `lancedb.${lancedbTarget}.node`,
    );
    if (!fs.existsSync(expectedOutIndexPath)) {
      rimrafSync(expectedOutPackagePath);
      fs.mkdirSync(expectedOutPackagePath, { recursive: true });
      fs.cpSync(expectedPackagePath, expectedOutPackagePath, {
        recursive: true,
        dereference: true,
      });
      console.log(`[info] Copied LanceDB binary to ${expectedOutPackagePath}`);
    } else {
      console.log(
        `[info] LanceDB binary already copied at ${expectedOutIndexPath}`,
      );
    }
  }

  // Copy over any worker files
  fs.cpSync(
    "node_modules/jsdom/lib/jsdom/living/xhr/xhr-sync-worker.js",
    "out/xhr-sync-worker.js",
  );

  // Validate the all of the necessary files are present
  validateFilesPresent([
    // Queries used to create the index for @code context provider
    "tree-sitter/code-snippet-queries/c_sharp.scm",

    // Queries used for @outline and @highlights context providers
    "tag-qry/tree-sitter-c_sharp-tags.scm",

    // onnx runtime bindngs
    `bin/napi-v3/${os}/${arch}/onnxruntime_binding.node`,
    `bin/napi-v3/${os}/${arch}/${
      isMacTarget
        ? "libonnxruntime.1.14.0.dylib"
        : isLinuxTarget
          ? "libonnxruntime.so.1.14.0"
          : "onnxruntime.dll"
    }`,

    // Code/styling for the sidebar
    "gui/assets/index.js",
    "gui/assets/index.css",

    // Tutorial
    "media/move-chat-panel-right.md",
    "continue_tutorial.py",
    "config_schema.json",

    // Embeddings model
    "models/all-MiniLM-L6-v2/config.json",
    "models/all-MiniLM-L6-v2/special_tokens_map.json",
    "models/all-MiniLM-L6-v2/tokenizer_config.json",
    "models/all-MiniLM-L6-v2/tokenizer.json",
    "models/all-MiniLM-L6-v2/vocab.txt",
    "models/all-MiniLM-L6-v2/onnx/model_quantized.onnx",

    // out directory (where the extension.js lives)
    // "out/extension.js", This is generated afterward by vsce
    // web-tree-sitter
    "out/tree-sitter.wasm",
    // Worker required by jsdom
    "out/xhr-sync-worker.js",
    // SQLite3 Node native module
    "out/node_modules/@vscode/sqlite3/build/Release/vscode-sqlite3.node",

    // out/node_modules (to be accessed by extension.js)
    `out/node_modules/@vscode/ripgrep/bin/rg${exe}`,
    `out/node_modules/@lancedb/lancedb-${lancedbTarget}/lancedb.${lancedbTarget}.node`,
  ]);

  console.log(
    `[timer] Prepackage completed in ${Date.now() - startTime}ms - finished at ${new Date().toISOString()}`,
  );
  process.exit(0);
})();
