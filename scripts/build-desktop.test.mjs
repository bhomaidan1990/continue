// Light packaging tests: no installs, no Electron download.
// Run: node --test scripts/build-desktop.test.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { buildPlan } from "./build-desktop.mjs";
import {
  normalizeVersion,
  resolveVersion,
  stampVersion,
  versionFromDescribe,
} from "./desktop-version.mjs";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const desktopPkg = JSON.parse(
  readFileSync(join(repoRoot, "desktop/package.json"), "utf8"),
);
const desktopLock = JSON.parse(
  readFileSync(join(repoRoot, "desktop/package-lock.json"), "utf8"),
);

test("version floor: historical 0.x tags raise only the major to 2", () => {
  assert.equal(normalizeVersion("desktop-v0.10.0"), "2.10.0");
  assert.equal(normalizeVersion("v0.2.0"), "2.2.0");
  assert.equal(normalizeVersion("0.11.0"), "2.11.0");
  assert.equal(normalizeVersion("v2.2.3"), "2.2.3");
  assert.equal(normalizeVersion("vv2.2.2"), "2.2.2");
  assert.throws(() => normalizeVersion("not-a-version"));
});

test("version from git describe: exact tag and dev builds", () => {
  assert.equal(versionFromDescribe("desktop-v0.10.0-0-gabc1234"), "2.10.0");
  assert.equal(
    versionFromDescribe("desktop-v0.10.0-14-gb87d39d05"),
    "2.10.1-dev.14",
  );
  assert.equal(versionFromDescribe("garbage"), undefined);
});

test("resolveVersion never returns the 0.0.1 placeholder", () => {
  assert.equal(
    resolveVersion({ envVersion: "0.11.0", packageVersion: "0.0.1" }),
    "2.11.0",
  );
  assert.equal(resolveVersion({ packageVersion: "0.0.1" }), "2.0.0-dev.0");
  assert.equal(resolveVersion({ packageVersion: "2.10.0" }), "2.10.0");
});

test("committed desktop version is floored, not 0.0.1", () => {
  assert.notEqual(desktopPkg.version, "0.0.1");
  assert.ok(Number(desktopPkg.version.split(".")[0]) >= 2);
  assert.equal(desktopLock.version, desktopPkg.version);
  assert.equal(desktopLock.packages[""].version, desktopPkg.version);
});

test("desktop lock tracks the backend runtime dependencies", () => {
  const backend = JSON.parse(
    readFileSync(join(repoRoot, "backend/package.json"), "utf8"),
  );
  const core = desktopLock.packages["node_modules/core"];
  assert.equal(core.resolved, "file:../backend");
  assert.deepEqual(core.dependencies, backend.dependencies);
});

test("stampVersion writes package.json and lockfile roots", () => {
  const dir = mkdtempSync(join(tmpdir(), "desktop-version-"));
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name: "x", version: "0.0.1" }),
  );
  writeFileSync(
    join(dir, "package-lock.json"),
    JSON.stringify({ version: "0.0.1", packages: { "": { version: "0.0.1" } } }),
  );
  assert.equal(stampVersion("desktop-v0.12.0", dir), "2.12.0");
  assert.equal(
    JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).version,
    "2.12.0",
  );
  const lock = JSON.parse(readFileSync(join(dir, "package-lock.json"), "utf8"));
  assert.equal(lock.version, "2.12.0");
  assert.equal(lock.packages[""].version, "2.12.0");
});

test("build plan enforces workspace -> desktop install -> backend -> chat -> desktop", () => {
  const ids = buildPlan({ dist: true, ci: true }).map((s) => s.id);
  const order = [
    "stamp-version",
    "native-install-workspace",
    "native-install-desktop",
    "backend-build",
    "chat-build",
    "desktop-build",
  ];
  assert.deepEqual(ids, order);
  const native = buildPlan({}).filter((s) => s.native).map((s) => s.id);
  assert.deepEqual(native, [
    "native-install-workspace",
    "native-install-desktop",
  ]);
  // --skip-install drops installs but keeps build order.
  assert.deepEqual(
    buildPlan({ skipInstall: true }).map((s) => s.id),
    ["stamp-version", "backend-build", "chat-build", "desktop-build"],
  );
});

test("dry-run prints the ordered plan without executing it", () => {
  const out = execFileSync(
    process.execPath,
    [join(repoRoot, "scripts/build-desktop.mjs"), "--dry-run", "--dist"],
    { encoding: "utf8" },
  );
  const positions = [
    "native-install-workspace",
    "native-install-desktop",
    "backend-build",
    "chat-build",
    "desktop-build",
  ].map((id) => out.indexOf(id));
  assert.ok(positions.every((p) => p >= 0));
  assert.deepEqual([...positions].sort((a, b) => a - b), positions);
});

test("asar is on and native/binary/worker/model paths are unpacked", () => {
  assert.equal(desktopPkg.build.asar, true);
  const unpack = desktopPkg.build.asarUnpack.join("\n");
  // Every esbuild-external native/binary dep in build-engine.mjs must
  // be reachable as a real file, not only inside app.asar.
  const engineBuild = readFileSync(
    join(repoRoot, "desktop/scripts/build-engine.mjs"),
    "utf8",
  );
  for (const external of [
    "@vscode/sqlite3",
    "@vscode/ripgrep",
    "@lancedb/lancedb",
    "onnxruntime-node",
    "@parcel/watcher",
    "puppeteer",
  ]) {
    assert.ok(engineBuild.includes(`"${external}"`), `${external} external`);
    const root = external.startsWith("@")
      ? external.split("/").slice(0, 2).join("/")
      : external;
    assert.ok(
      unpack.includes(root) ||
        unpack.includes(`${external.split("/")[0]}/**`) ||
        unpack.includes(`${external.split("/")[0]}*/`),
      `${external} covered by asarUnpack`,
    );
  }
  for (const pattern of ["models/**", "out/*.wasm", "out/tree-sitter-wasms/**"]) {
    assert.ok(unpack.includes(pattern), pattern);
  }
});
