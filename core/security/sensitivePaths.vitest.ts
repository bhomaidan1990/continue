import { describe, expect, it } from "vitest";

import {
  INDEX_ONLY_DIR_GLOBS,
  INDEX_ONLY_FILE_GLOBS,
  SENSITIVE_INDEX_DIR_GLOBS,
  SENSITIVE_INDEX_FILE_GLOBS,
  SENSITIVE_PATH_EXPLANATION,
  isIndexOnlyExcluded,
  isSensitiveEntryName,
  neverAccessibleReason,
  sensitivePathMatch,
} from "./sensitivePaths";

/**
 * PR-1.6 adversarial corpus for the single sensitive-path source.
 * The three semantics pinned here:
 * - tier 1 `sensitivePathMatch`: model hard deny, explorer marked-visible;
 * - tier 2 `isIndexOnlyExcluded`: index/search omit, policy does not deny;
 * - never-accessible: denied for user and model actors alike.
 */
describe("sensitivePathMatch (tier 1, model hard deny)", () => {
  const sensitive = [
    ".env",
    ".env.local",
    "a/b/.env.production",
    "prod.env",
    "prod.env.local",
    ".ENV",
    "ID_RSA",
    "x/.ssh/id_ed25519",
    "x/.ssh/config",
    ".aws/credentials",
    "a/b/.aws/credentials",
    "credentials",
    ".npmrc",
    ".pypirc",
    ".netrc",
    ".envrc",
    "auth.json",
    "docker-compose.override.yml",
    ".git/config",
    ".git/hooks/pre-commit",
    "cert.pem",
    "key.p12",
    "vault.kdbx",
    "main.tfstate",
    "main.tfstate.backup",
    "api.token",
    "app.secret",
    "secrets/api.txt",
    "a/secrets/b/c.txt",
    ".kube/config",
    "trustedMcpServers.json",
    "permission-audit.jsonl",
    "audit/permission-audit.jsonl",
  ];
  it.each(sensitive)("denies %s", (target) => {
    const match = sensitivePathMatch(target, "posix");
    expect(match).not.toBeNull();
    expect(match?.explanation).toBe(SENSITIVE_PATH_EXPLANATION);
  });

  const allowed = [
    "src/index.ts",
    "src/config.ts",
    ".env.example",
    ".env.sample",
    ".gitignore",
    "credentials.py",
    "token-validator.ts",
    "environment.js",
    // Tier 2 only: index-excluded, but not a policy hard deny.
    "config.json",
    "config.yaml",
    "settings.json",
    "data/users.db",
    "server.crt",
    "private/foo.ts",
    "certs/readme.md",
    "keys/readme.md",
    "env/readme.md",
  ];
  it.each(allowed)("allows %s at tier 1", (target) => {
    expect(sensitivePathMatch(target, "posix")).toBeNull();
  });

  it("matches Windows spellings case-insensitively with ADS/trailing dot", () => {
    expect(sensitivePathMatch("keys\\ID_RSA", "win32")).not.toBeNull();
    expect(sensitivePathMatch(".env.", "win32")).not.toBeNull();
    expect(sensitivePathMatch(".env ", "win32")).not.toBeNull();
    expect(
      sensitivePathMatch("src\\.aws\\credentials", "win32"),
    ).not.toBeNull();
  });

  it("entry-name marking matches the path check", () => {
    expect(isSensitiveEntryName(".env", "posix")).toBe(true);
    expect(isSensitiveEntryName(".aws", "posix")).toBe(true);
    expect(isSensitiveEntryName(".env.example", "posix")).toBe(false);
    expect(isSensitiveEntryName("config.json", "posix")).toBe(false);
  });
});

describe("isIndexOnlyExcluded (tier 2, index/search omit only)", () => {
  const excluded = [
    "config.json",
    "a/config.yaml",
    "settings.json",
    "appsettings.production.json",
    "users.sqlite3",
    "config.json.bak",
    "server.crt",
    "private/foo.ts",
    "a/certs/server.txt",
    "keys/readme.md",
    "env/readme.md",
    ".tmp/x.txt",
  ];
  it.each(excluded)("excludes %s from index/search", (target) => {
    expect(isIndexOnlyExcluded(target, "posix")).toBe(true);
  });

  it("does not exclude normal source or env templates", () => {
    expect(isIndexOnlyExcluded("src/index.ts", "posix")).toBe(false);
    expect(isIndexOnlyExcluded(".env.example", "posix")).toBe(false);
    expect(isIndexOnlyExcluded("package.json", "posix")).toBe(false);
  });
});

describe("neverAccessibleReason (both actors)", () => {
  it("denies app trust state for read and write", () => {
    expect(
      neverAccessibleReason("trustedMcpServers.json", "read"),
    ).not.toBeNull();
    expect(
      neverAccessibleReason("sub/trustedMcpServers.json", "write"),
    ).not.toBeNull();
  });

  it("denies git-hook writes/deletes but allows user reads", () => {
    expect(
      neverAccessibleReason(".git/hooks/pre-commit", "write"),
    ).not.toBeNull();
    expect(
      neverAccessibleReason(".git/hooks/pre-commit", "delete"),
    ).not.toBeNull();
    expect(neverAccessibleReason(".git/hooks/pre-commit", "read")).toBeNull();
    expect(neverAccessibleReason(".git/config", "write")).toBeNull();
  });
});

describe("glob form stays consistent with the matcher (one source)", () => {
  it("every sensitive file glob sample is tier-1 sensitive", () => {
    for (const glob of SENSITIVE_INDEX_FILE_GLOBS) {
      const sample = glob.startsWith("*.")
        ? `test${glob.substring(1)}`
        : glob.replace("*", "test");
      expect(
        sensitivePathMatch(sample, "posix"),
        `${glob} -> ${sample}`,
      ).not.toBeNull();
    }
  });

  it("every sensitive dir glob is tier-1 sensitive", () => {
    for (const glob of SENSITIVE_INDEX_DIR_GLOBS) {
      expect(sensitivePathMatch(`${glob}file.txt`, "posix")).not.toBeNull();
    }
  });

  it("index-only globs are not tier-1 (no silent policy widening)", () => {
    for (const glob of INDEX_ONLY_FILE_GLOBS) {
      const sample = glob.startsWith("*.")
        ? `test${glob.substring(1)}`
        : glob.replace("*", "test");
      // *.bak-style samples of tier-1 names stay tier-1 via their own
      // rules; the index-only pattern itself must not add a hard deny.
      if (sample.includes(".env")) continue;
      expect(
        sensitivePathMatch(sample, "posix"),
        `${glob} -> ${sample}`,
      ).toBeNull();
    }
    for (const glob of INDEX_ONLY_DIR_GLOBS) {
      if (glob.includes("secrets")) continue; // tier-1 segment inside
      expect(sensitivePathMatch(`${glob}file.txt`, "posix")).toBeNull();
    }
  });
});
