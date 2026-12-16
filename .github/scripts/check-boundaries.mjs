import { isBuiltin } from "node:module";
import { dirname, relative, resolve, sep } from "node:path";
import ts from "typescript";
import desktop from "../../desktop/package.json" with { type: "json" };

const root = resolve(import.meta.dirname, "../..");
const sources = {
  backend: "backend",
  desktop: "desktop/src",
  "frontend/chat": "frontend/chat/src",
  "frontend/editor": "frontend/editor",
  shared: "shared",
};
const entryPoints = new Map([
  ["core/engine", "backend/engine.ts"],
  ["core/scheduler", "backend/scheduler/index.ts"],
]);

function projectPath(file) {
  return relative(root, file).split(sep).join("/");
}

function allowed(layer, source, name, target) {
  if (name === "electron" || name.startsWith("electron/")) {
    return layer === "desktop";
  }
  if (isBuiltin(name) || name.startsWith("node:")) {
    return (
      layer === "backend" ||
      layer === "desktop" ||
      (layer === "frontend/editor" && source.endsWith(".test.ts"))
    );
  }
  if (/^(?:@continuedev\/)?core(?:\/|$)/.test(name)) {
    return (
      source.startsWith("desktop/src/engine/") &&
      entryPoints.get(name) === target
    );
  }
  if (
    layer === "desktop" &&
    target === name &&
    Object.hasOwn(desktop.dependencies, name)
  ) {
    return true;
  }
  if (target.split("/").includes("node_modules")) {
    return true;
  }
  return (
    target.startsWith(`${sources[layer]}/`) || target.startsWith("shared/")
  );
}

for (const [layer, dir] of Object.entries(sources)) {
  const { options } = ts.getParsedCommandLineOfConfigFile(
    resolve(root, layer, "tsconfig.json"),
    {},
    {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic(error) {
        throw new Error(
          ts.flattenDiagnosticMessageText(error.messageText, "\n"),
        );
      },
    },
  );
  const cache = ts.createModuleResolutionCache(
    root,
    ts.createGetCanonicalFileName(ts.sys.useCaseSensitiveFileNames),
    options,
  );
  const files = ts.sys.readDirectory(
    resolve(root, dir),
    [".ts", ".tsx", ".js", ".jsx", ".mts", ".cts", ".mjs", ".cjs"],
    ["node_modules", "dist", "out", "vendor"],
  );
  for (const file of files) {
    const source = projectPath(file);
    const { importedFiles } = ts.preProcessFile(
      ts.sys.readFile(file),
      true,
      true,
    );
    for (const { fileName: name } of importedFiles) {
      const { resolvedModule } = ts.resolveModuleName(
        name,
        file,
        options,
        ts.sys,
        cache,
      );
      const target = resolvedModule
        ? projectPath(ts.sys.realpath(resolvedModule.resolvedFileName))
        : name.startsWith(".")
          ? projectPath(resolve(dirname(file), name))
          : name;
      if (!allowed(layer, source, name, target)) {
        console.error(`${source}: forbidden import "${name}" (${target})`);
        process.exitCode = 1;
      }
    }
  }
}
