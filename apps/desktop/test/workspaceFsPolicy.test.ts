/**
 * Deny-path tests for workspaceFsPolicy (ADR-01 / PR-1.1).
 *
 * Lightweight by design: `node --test` with Node's type stripping, no
 * build/Electron/Ollama. Run: `npm run test:security` in apps/desktop.
 *
 * The adversarial corpus below is checked in deliberately: POSIX cases run
 * against the real policy on a temp fixture (real symlinks), Windows cases
 * are documented here and exercised against the policy's pure lexical
 * helpers (containment / malformed / sensitive) so they run on any host;
 * junction/reparse-point behavior on real Windows hardware remains NOT RUN.
 */
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { pathToFileURL } from "node:url";

import {
  createWorkspaceFsPolicy,
  lexicalContainmentReason,
  sensitivePathReason,
  WorkspaceFsPolicyError,
  type FsIntent,
  type WorkspaceFsPolicy,
  type WorkspaceFsPolicyAuditEvent,
} from "../src/security/workspaceFsPolicy.ts";

let base: string;
let ws: string;
let outside: string;
let continueHome: string;
let policy: WorkspaceFsPolicy;
let denials: WorkspaceFsPolicyAuditEvent[];

before(() => {
  base = mkdtempSync(path.join(tmpdir(), "ws-fs-policy-"));
  ws = path.join(base, "ws");
  outside = path.join(base, "outside");
  continueHome = path.join(base, "continue-home");
  for (const dir of [
    path.join(ws, "src"),
    path.join(ws, ".git"),
    path.join(ws, "node_modules", "pkg"),
    path.join(ws, ".aws"),
    outside,
    path.join(continueHome, "rules"),
  ]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(path.join(ws, "src", "index.ts"), "export {};\n");
  writeFileSync(path.join(ws, ".env"), "SECRET=1\n");
  writeFileSync(path.join(ws, ".env.example"), "SECRET=\n");
  writeFileSync(path.join(ws, ".git", "config"), "[remote]\n");
  writeFileSync(path.join(ws, ".gitignore"), "dist\n");
  writeFileSync(path.join(ws, "node_modules", "pkg", "index.js"), "");
  writeFileSync(path.join(ws, ".aws", "credentials"), "key\n");
  writeFileSync(path.join(outside, "secret.txt"), "outside\n");
  writeFileSync(path.join(continueHome, "config.yaml"), "name: x\n");
  writeFileSync(path.join(continueHome, ".env"), "KEY=1\n");
  writeFileSync(path.join(continueHome, "trustedMcpServers.json"), "{}\n");
  writeFileSync(path.join(continueHome, "rules", "r.md"), "rule\n");
  if (process.platform !== "win32") {
    symlinkSync(path.join(ws, "src"), path.join(ws, "link-in"));
    symlinkSync(outside, path.join(ws, "link-out"));
    symlinkSync(
      path.join(outside, "secret.txt"),
      path.join(ws, "file-link-out"),
    );
    symlinkSync(path.join(ws, ".env"), path.join(ws, "innocent-link"));
  }
  denials = [];
  policy = createWorkspaceFsPolicy({
    workspaceRoot: ws,
    readOnlyRoots: [continueHome],
    onDeny: (event) => denials.push(event),
  });
});

after(() => {
  rmSync(base, { recursive: true, force: true });
});

function expand(target: string): string {
  return target
    .replaceAll("{WS}", ws)
    .replaceAll("{OUT}", outside)
    .replaceAll("{CONT}", continueHome);
}

interface CorpusCase {
  name: string;
  target: string;
  intent: FsIntent;
  expect: "allow" | "deny";
}

/** POSIX adversarial corpus, run against the real policy + fixture. */
const POSIX_CORPUS: CorpusCase[] = [
  { name: "relative inside", target: "src/index.ts", intent: "read", expect: "allow" },
  { name: "absolute inside", target: "{WS}/src/index.ts", intent: "read", expect: "allow" },
  { name: "workspace root list", target: ".", intent: "list", expect: "allow" },
  { name: "dot-dot escape", target: "../outside/secret.txt", intent: "read", expect: "deny" },
  { name: "nested dot-dot escape", target: "src/../../outside/secret.txt", intent: "read", expect: "deny" },
  { name: "absolute outside", target: "{OUT}/secret.txt", intent: "read", expect: "deny" },
  { name: "absolute /etc/passwd", target: "/etc/passwd", intent: "read", expect: "deny" },
  { name: "symlink dir out (read)", target: "link-out/secret.txt", intent: "read", expect: "deny" },
  { name: "symlink dir out (list)", target: "link-out", intent: "list", expect: "deny" },
  { name: "symlink file out", target: "file-link-out", intent: "read", expect: "deny" },
  { name: "symlink in stays allowed", target: "link-in/index.ts", intent: "read", expect: "allow" },
  { name: "create under symlinked-out parent", target: "link-out/new.txt", intent: "write", expect: "deny" },
  { name: "create new file inside", target: "src/new-file.ts", intent: "write", expect: "allow" },
  { name: "write existing inside", target: "src/index.ts", intent: "write", expect: "allow" },
  { name: ".env read", target: ".env", intent: "read", expect: "deny" },
  { name: ".env write", target: ".env", intent: "write", expect: "deny" },
  { name: ".env.local create", target: ".env.local", intent: "write", expect: "deny" },
  { name: "nested .env create", target: "src/.env", intent: "write", expect: "deny" },
  { name: ".env.example allowed", target: ".env.example", intent: "read", expect: "allow" },
  { name: "symlink landing on .env", target: "innocent-link", intent: "read", expect: "deny" },
  { name: ".git/config", target: ".git/config", intent: "read", expect: "deny" },
  { name: ".gitignore allowed", target: ".gitignore", intent: "read", expect: "allow" },
  { name: ".aws/credentials", target: ".aws/credentials", intent: "read", expect: "deny" },
  { name: "key material create", target: "src/id_rsa", intent: "write", expect: "deny" },
  { name: "pem create", target: "cert.pem", intent: "write", expect: "deny" },
  { name: "case-insensitive .ENV", target: ".ENV", intent: "read", expect: "deny" },
  { name: "node_modules read allowed (NodeIde)", target: "node_modules/pkg/index.js", intent: "read", expect: "allow" },
  { name: "node_modules write denied", target: "node_modules/pkg/index.js", intent: "write", expect: "deny" },
  { name: "~/.continue config read", target: "{CONT}/config.yaml", intent: "read", expect: "allow" },
  { name: "~/.continue rules list", target: "{CONT}/rules", intent: "list", expect: "allow" },
  { name: "~/.continue config write denied (read-only root)", target: "{CONT}/config.yaml", intent: "write", expect: "deny" },
  { name: "~/.continue .env denied despite allowlist", target: "{CONT}/.env", intent: "read", expect: "deny" },
  { name: "~/.continue trustedMcpServers denied", target: "{CONT}/trustedMcpServers.json", intent: "read", expect: "deny" },
  { name: "delete workspace root", target: ".", intent: "delete", expect: "deny" },
  { name: "delete inside", target: "src/index.ts", intent: "delete", expect: "allow" },
  { name: "empty path", target: "", intent: "read", expect: "deny" },
  { name: "NUL byte", target: "src/index.ts\0.png", intent: "read", expect: "deny" },
  { name: "https URI", target: "https://example.com/x", intent: "read", expect: "deny" },
];

for (const corpusCase of POSIX_CORPUS) {
  test(`corpus: ${corpusCase.name}`, () => {
    const target = expand(corpusCase.target);
    if (corpusCase.expect === "allow") {
      assert.doesNotThrow(() => policy.authorize(target, corpusCase.intent));
    } else {
      assert.throws(
        () => policy.authorize(target, corpusCase.intent),
        WorkspaceFsPolicyError,
      );
    }
  });
}

test("file: URI inside allowed, encoded traversal denied", () => {
  assert.doesNotThrow(() =>
    policy.authorize(pathToFileURL(path.join(ws, "src", "index.ts")).href, "read"),
  );
  const encoded = pathToFileURL(path.join(ws, "src")).href + "/%2e%2e/%2e%2e/outside/secret.txt";
  assert.throws(() => policy.authorize(encoded, "read"), WorkspaceFsPolicyError);
});

test("unknown intent denied", () => {
  assert.throws(
    () => policy.authorize("src/index.ts", "execute" as FsIntent),
    WorkspaceFsPolicyError,
  );
});

test("missing workspace root denies everything", () => {
  const orphan = createWorkspaceFsPolicy({
    workspaceRoot: path.join(base, "does-not-exist"),
    onDeny: () => {},
  });
  assert.throws(() => orphan.authorize("x.ts", "read"), WorkspaceFsPolicyError);
});

test("workbench variant denies node_modules reads and ~/.continue", () => {
  const workbench = createWorkspaceFsPolicy({
    workspaceRoot: ws,
    denySegments: ["node_modules"],
    onDeny: () => {},
  });
  assert.throws(
    () => workbench.authorize("node_modules/pkg/index.js", "read"),
    WorkspaceFsPolicyError,
  );
  assert.throws(
    () => workbench.authorize(path.join(continueHome, "config.yaml"), "read"),
    WorkspaceFsPolicyError,
  );
});

test("hidden entry names for listings", () => {
  for (const hidden of [".git", "node_modules", ".env", ".env.local", "id_rsa", "cert.pem", ".aws"]) {
    assert.equal(policy.isHiddenEntryName(hidden), true, hidden);
  }
  for (const visible of ["src", ".env.example", ".gitignore", "index.ts"]) {
    assert.equal(policy.isHiddenEntryName(visible), false, visible);
  }
});

test("denials are audit-logged with a path hash, never the path", () => {
  denials.length = 0;
  assert.throws(() => policy.authorize(".env", "read"), WorkspaceFsPolicyError);
  assert.equal(denials.length, 1);
  assert.equal(denials[0].intent, "read");
  assert.match(denials[0].pathHash, /^[0-9a-f]{64}$/);
  assert.ok(!JSON.stringify(denials[0]).includes(".env"));
});

/**
 * Documented Windows corpus. Exercised against the pure lexical helpers
 * (no Windows host needed); real junction/reparse-point canonicalization
 * on Windows hardware is NOT RUN and must be verified there.
 */
const WINDOWS_CORPUS: { name: string; root: string; target: string; expect: "allow" | "deny" }[] = [
  { name: "inside", root: "C:\\ws", target: "src\\index.ts", expect: "allow" },
  { name: "dot-dot escape", root: "C:\\ws", target: "..\\outside\\secret.txt", expect: "deny" },
  { name: "absolute other drive", root: "C:\\ws", target: "D:\\secret.txt", expect: "deny" },
  { name: "drive-relative", root: "C:\\ws", target: "C:secret.txt", expect: "deny" },
  { name: "UNC escape", root: "C:\\ws", target: "\\\\server\\share\\secret.txt", expect: "deny" },
  { name: "forward-slash escape", root: "C:\\ws", target: "../outside/secret.txt", expect: "deny" },
  { name: "alternate data stream", root: "C:\\ws", target: "src\\index.ts:hidden", expect: "deny" },
  { name: "trailing dot segment", root: "C:\\ws", target: ".env.", expect: "deny" },
  { name: "trailing space segment", root: "C:\\ws", target: ".env ", expect: "deny" },
  { name: "reserved device name", root: "C:\\ws", target: "CON", expect: "deny" },
  { name: "case-insensitive .ENV", root: "C:\\ws", target: ".ENV", expect: "deny" },
  { name: ".git\\config", root: "C:\\ws", target: ".git\\config", expect: "deny" },
  { name: "id_rsa", root: "C:\\ws", target: "keys\\id_rsa", expect: "deny" },
];

for (const corpusCase of WINDOWS_CORPUS) {
  test(`windows corpus (lexical): ${corpusCase.name}`, () => {
    const reason =
      lexicalContainmentReason(corpusCase.root, corpusCase.target, "win32") ??
      sensitivePathReason(corpusCase.target, "win32");
    if (corpusCase.expect === "allow") {
      assert.equal(reason, null);
    } else {
      assert.notEqual(reason, null);
    }
  });
}

/**
 * PR-1.6 actor semantics: model-initiated hard deny vs user-initiated
 * explorer visibility, from the single sensitive-path source in
 * core/security/sensitivePaths.ts.
 */
test("model actor: extended sensitive corpus denied with shared explanation", () => {
  for (const target of [
    ".npmrc",
    "credentials",
    "x/.ssh/config",
    "ID_RSA",
    "prod.env",
    "main.tfstate",
    "auth.json",
    "docker-compose.override.yml",
    "vault.kdbx",
  ]) {
    assert.throws(
      () => policy.authorize(target, "read"),
      (error: unknown) =>
        error instanceof WorkspaceFsPolicyError &&
        error.explanation !== undefined &&
        error.message.includes(error.explanation),
      target,
    );
  }
});

test("model actor: index-only tier is not a policy hard deny", () => {
  // config/settings/db/private/certs are index/search-excluded (tier 2),
  // but the engine must still read config and the policy must not widen.
  for (const target of [
    "config.json",
    "config.yaml",
    "settings.json",
    "data/users.db",
    "private/foo.ts",
    "certs/readme.md",
  ]) {
    assert.doesNotThrow(() => policy.authorize(target, "read"), target);
  }
});

test("user actor: own sensitive files visible and openable in explorer", () => {
  const user = createWorkspaceFsPolicy({
    workspaceRoot: ws,
    actor: "user",
    denySegments: ["node_modules"],
    onDeny: () => {},
  });
  assert.doesNotThrow(() => user.authorize(".env", "read"));
  assert.doesNotThrow(() => user.authorize(".env", "write"));
  assert.doesNotThrow(() => user.authorize(".git/config", "read"));
  assert.doesNotThrow(() => user.authorize(".aws/credentials", "read"));
  // Visibility: sensitive shown (marked), .git/node_modules still hidden.
  assert.equal(user.isHiddenEntryName(".env"), false);
  assert.equal(user.isHiddenEntryName(".aws"), false);
  assert.equal(user.isHiddenEntryName(".git"), true);
  assert.equal(user.isHiddenEntryName("node_modules"), true);
  assert.notEqual(user.sensitiveEntryExplanation(".env"), null);
  assert.equal(user.sensitiveEntryExplanation("index.ts"), null);
  assert.equal(user.sensitiveEntryExplanation(".env.example"), null);
  // Model listings hide the same entries the explorer marks.
  assert.equal(policy.isHiddenEntryName(".env"), true);
  assert.equal(
    policy.sensitiveEntryExplanation(".env"),
    user.sensitiveEntryExplanation(".env"),
  );
});

test("user actor: containment, node_modules, and never-tier still deny", () => {
  const user = createWorkspaceFsPolicy({
    workspaceRoot: ws,
    actor: "user",
    denySegments: ["node_modules"],
    onDeny: () => {},
  });
  assert.throws(
    () => user.authorize("../outside/secret.txt", "read"),
    WorkspaceFsPolicyError,
  );
  assert.throws(
    () => user.authorize("node_modules/pkg/index.js", "read"),
    WorkspaceFsPolicyError,
  );
  assert.throws(
    () => user.authorize("trustedMcpServers.json", "read"),
    WorkspaceFsPolicyError,
  );
  assert.throws(
    () => user.authorize(".git/hooks/pre-commit", "write"),
    WorkspaceFsPolicyError,
  );
  assert.doesNotThrow(() => user.authorize(".git/hooks/pre-commit", "read"));
  // Symlink landing on .env: user may open their own file through it,
  // model may not (canonical sensitive check is actor-scoped).
  if (process.platform !== "win32") {
    assert.doesNotThrow(() => user.authorize("innocent-link", "read"));
    assert.throws(
      () => policy.authorize("innocent-link", "read"),
      WorkspaceFsPolicyError,
    );
  }
});
