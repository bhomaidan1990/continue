import fs from "node:fs";
import path from "node:path";

const repositoryRoot = process.cwd();
const configTypesDirectory = path.join(repositoryRoot, "packages", "config-types");
const configTypesPackage = JSON.parse(
  fs.readFileSync(path.join(configTypesDirectory, "package.json"), "utf8"),
);
const packageMetadata = {
  name: configTypesPackage.name,
  version: configTypesPackage.version,
  ...(configTypesPackage.license ? { license: configTypesPackage.license } : {}),
  ...(configTypesPackage.dependencies
    ? { dependencies: configTypesPackage.dependencies }
    : {}),
  ...(configTypesPackage.optionalDependencies
    ? { optionalDependencies: configTypesPackage.optionalDependencies }
    : {}),
  ...(configTypesPackage.peerDependencies
    ? { peerDependencies: configTypesPackage.peerDependencies }
    : {}),
  ...(configTypesPackage.devDependencies
    ? { devDependencies: configTypesPackage.devDependencies }
    : {}),
  ...(configTypesPackage.engines ? { engines: configTypesPackage.engines } : {}),
};

const directories = [
  ".",
  "gui",
  "core",
  "extensions/vscode",
  "packages/config-yaml",
  "packages/fetch",
  "packages/llm-info",
  "packages/openai-adapters",
  "packages/terminal-security",
];

let changedLockfiles = 0;
let changedLinks = 0;

for (const directory of directories) {
  const lockfilePath = path.join(repositoryRoot, directory, "package-lock.json");
  if (!fs.existsSync(lockfilePath)) {
    continue;
  }

  const lockfile = JSON.parse(fs.readFileSync(lockfilePath, "utf8"));
  const packages = lockfile.packages ?? {};
  const linkEntries = Object.keys(packages).filter(
    (packagePath) =>
      packagePath === "node_modules/@continuedev/config-types" ||
      packagePath.endsWith("/node_modules/@continuedev/config-types"),
  );

  if (linkEntries.length === 0) {
    continue;
  }

  const localPackagePath = path
    .relative(
      path.dirname(lockfilePath),
      configTypesDirectory,
    )
    .split(path.sep)
    .join("/");

  for (const linkEntry of linkEntries) {
    const currentEntry = packages[linkEntry];
    if (
      currentEntry.version &&
      currentEntry.version !== configTypesPackage.version
    ) {
      throw new Error(
        `Cannot link ${linkEntry} in ${directory}: lockfile version ${currentEntry.version} does not match local ${configTypesPackage.version}.`,
      );
    }

    const nextEntry = { resolved: localPackagePath, link: true };
    if (JSON.stringify(currentEntry) !== JSON.stringify(nextEntry)) {
      packages[linkEntry] = nextEntry;
      changedLinks += 1;
    }

    // Dependencies of a linked package are described by its local package.json,
    // not by stale nested entries from the registry package.
    for (const packagePath of Object.keys(packages)) {
      if (packagePath.startsWith(`${linkEntry}/node_modules/`)) {
        delete packages[packagePath];
      }
    }
  }

  packages[localPackagePath] = packageMetadata;
  lockfile.packages = packages;
  fs.writeFileSync(lockfilePath, `${JSON.stringify(lockfile, null, 2)}\n`);
  changedLockfiles += 1;
  console.log(
    `Linked local @continuedev/config-types in ${directory} (${linkEntries.length} link(s)).`,
  );
}

console.log(
  `Updated ${changedLockfiles} lockfile(s) and ${changedLinks} link entr(y/ies).`,
);
