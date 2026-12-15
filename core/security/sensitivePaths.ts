/**
 * Sensitive-path policy: the single config source (PR-1.6, ADR-01).
 *
 * Three surfaces consume this module with deliberately different
 * semantics; the lists live here once so they cannot drift apart the way
 * the desktop `workspaceFsPolicy` denylist (PR-1.1) and the core indexing
 * security ignores previously did:
 *
 * 1. **Model-initiated hard deny** (`sensitivePathMatch`): tools, context
 *    providers, autocomplete, and the engine IDE (`NodeIde` via
 *    `workspaceFsPolicy` with the default `model` actor) must never read,
 *    write, list, or reveal a sensitive path, even inside the workspace.
 * 2. **Index/search exclude** (`SENSITIVE_INDEX_*_GLOBS` +
 *    `INDEX_ONLY_*_GLOBS`): indexing, `walkDir`, and ripgrep search omit
 *    everything in tier 1 *plus* an index-only tier (`config.json`,
 *    `*.db`, backups, `private/`/`certs/`/`keys/` dirs, …). The index-only
 *    tier is NOT a hard deny: `~/.continue/config.yaml` must stay readable
 *    by the engine, and a user may legitimately ask about `config.json`.
 *    Explicit model tool reads (`readFile` etc.) still refuse the
 *    index-only tier via `isSecurityConcern` in `core/indexing/ignore.ts`,
 *    preserving pre-1.6 behavior there.
 * 3. **Explorer visibility** (user-initiated): the workbench explorer
 *    *shows* sensitive entries, marked with `SENSITIVE_PATH_EXPLANATION`,
 *    and the user may open/edit their own `.env`/key files there
 *    (`workspaceFsPolicy` with the `user` actor). Only the
 *    never-accessible tier below stays denied for both actors. Hiding the
 *    user's own files from the user (the PR-1.1 behavior) only teaches
 *    them to work around the editor; the model is the untrusted actor.
 *
 * Matching is lexical and case-insensitive on every platform (a
 * case-insensitive filesystem must not turn `ID_RSA` into a bypass, and
 * fail-closed on case-sensitive ones costs only exotic filenames).
 * Callers that know the workspace root (the fs policy) pass the path
 * relative to that root, so a workspace that merely lives under e.g.
 * `~/secrets/` is judged by what is inside it. Callers without a root
 * (`isSecurityConcern`) match any segment, which can false-positive on a
 * workspace nested under a `secrets/`-named ancestor — fail-closed, and
 * the fs policy remains the precise gate.
 *
 * This module is pure (no fs, no deps) so core, the desktop policy, and
 * the lightweight `node --test` security corpus can all import it.
 */

/**
 * The one explanation shown wherever a sensitive path is denied or
 * omitted — explorer tooltip, tool error, search/ls omission note, and
 * fs-policy denial all use this exact text.
 */
export const SENSITIVE_PATH_EXPLANATION =
  "Sensitive path: credential/secret material is denied to " +
  "model-initiated access (tools, context, indexing, search). " +
  "You can open it yourself in the explorer.";

/** Directory names that make everything under them sensitive (tier 1). */
export const SENSITIVE_SEGMENTS: ReadonlySet<string> = new Set([
  ".git",
  ".aws",
  ".ssh",
  ".gnupg",
  ".gpg",
  ".kube",
  ".azure",
  ".gcp",
  ".docker",
  "secrets",
  ".secrets",
]);

/** Exact file names that are sensitive anywhere (tier 1, lowercased). */
export const SENSITIVE_BASENAMES: ReadonlySet<string> = new Set([
  ".npmrc",
  ".pypirc",
  ".netrc",
  ".envrc",
  "credentials",
  "auth.json",
  "docker-compose.override.yml",
  "docker-compose.override.yaml",
  "trustedmcpservers.json",
  // Durable permission audit log: model-initiated access denied so the
  // model cannot read/rewrite its own audit trail as a workspace file.
  "permission-audit.jsonl",
]);

/** File-name patterns that are sensitive anywhere (tier 1, lowercased). */
export const SENSITIVE_BASENAME_PATTERNS: readonly RegExp[] = [
  /^\.env($|\.)/, // .env, .env.local, … (examples exempted below)
  /\.env($|\.)/, // prod.env, prod.env.local
  /^id_(rsa|ed25519|ecdsa|dsa)/,
  /\.(pem|key|p12|pfx|jks|keystore|truststore|kdbx|ppk|gpg)$/,
  /\.tfstate($|\.)/,
  /\.(secret|secrets|token)$/,
];

/**
 * Template env files carry placeholders, not secrets, and are a normal
 * thing to ask the model about; exempt from tier 1 on every surface.
 * (The `ignore`-package form expresses the exemption with the negations
 * below, so indexing/ls include them; the ripgrep brace glob cannot, so
 * search still omits them — a documented tier-2-only divergence.)
 */
const ENV_EXAMPLE = /^\.env\.(example|sample|template|dist)$/;

/**
 * Tier 1 in gitignore/ripgrep glob form, for the `ignore` package and
 * ripgrep `--iglob`. Kept beside the matcher above; the corpus tests pin
 * that every glob here is also matched by `sensitivePathMatch` (modulo
 * the `.env.example` exemption) and vice versa for representative paths.
 */
export const SENSITIVE_INDEX_FILE_GLOBS: readonly string[] = [
  ".env",
  ".env.*",
  "*.env",
  "*.env.*",
  ".npmrc",
  ".pypirc",
  ".netrc",
  ".envrc",
  "credentials",
  "auth.json",
  "docker-compose.override.yml",
  "docker-compose.override.yaml",
  "trustedMcpServers.json",
  "permission-audit.jsonl",
  "id_rsa*",
  "id_dsa*",
  "id_ecdsa*",
  "id_ed25519*",
  "*.pem",
  "*.key",
  "*.p12",
  "*.pfx",
  "*.jks",
  "*.keystore",
  "*.truststore",
  "*.kdbx",
  "*.ppk",
  "*.gpg",
  "*.tfstate",
  "*.tfstate.*",
  "*.secret",
  "*.secrets",
  "*.token",
];

/** Negations for the `ignore` package form (env templates, see above). */
export const SENSITIVE_INDEX_NEGATIONS: readonly string[] = [
  "!.env.example",
  "!.env.sample",
  "!.env.template",
  "!.env.dist",
];

export const SENSITIVE_INDEX_DIR_GLOBS: readonly string[] = [
  ".git/",
  ".aws/",
  ".ssh/",
  ".gnupg/",
  ".gpg/",
  ".kube/",
  ".azure/",
  ".gcp/",
  ".docker/",
  "secrets/",
  ".secrets/",
];

/**
 * Tier 2, index/search-exclude only (plus explicit tool-read refusal via
 * `isSecurityConcern`). Never add a pattern here expecting the fs policy
 * to enforce it, and never move one to tier 1 without checking legitimate
 * engine reads (config, settings) and explorer false positives.
 */
export const INDEX_ONLY_FILE_GLOBS: readonly string[] = [
  // Configuration files that often embed secrets, but are also
  // legitimate engine/user reads.
  "config.json",
  "config.yaml",
  "config.yml",
  "settings.json",
  "appsettings.json",
  "appsettings.*.json",
  // Certificates (public material, but noise/secret-adjacent in index).
  "*.crt",
  "*.cer",
  // Databases and backups that may contain sensitive data.
  "*.db",
  "*.sqlite",
  "*.sqlite3",
  "*.mdb",
  "*.accdb",
  "*.bak",
  "*.backup",
  "*.old",
  "*.orig",
];

export const INDEX_ONLY_DIR_GLOBS: readonly string[] = [
  ".env/",
  "env/",
  "private/",
  ".private/",
  "certs/",
  "certificates/",
  "keys/",
  "tmp/secrets/",
  "temp/secrets/",
  ".tmp/",
];

/**
 * Never accessible through the fs policy for either actor:
 * - `trustedMcpServers.json` is app-managed trust state; no surface may
 *   read or rewrite it as a workspace file.
 * - Writes/deletes under `.git/hooks/` are code execution on the next git
 *   operation; the user can still read/list hooks in the explorer and
 *   edit them with a real editor, but this app will not write them.
 */
const NEVER_BASENAMES: ReadonlySet<string> = new Set([
  "trustedmcpservers.json",
]);

export function normalizePathSegment(
  segment: string,
  platform: string,
): string {
  let normalized = segment.toLowerCase();
  if (platform === "win32") {
    // Windows strips trailing dots/spaces and treats `name:stream` as an
    // alternate data stream of `name`; compare against the effective name.
    normalized = normalized.replace(/[. ]+$/, "");
    const ads = normalized.indexOf(":");
    if (ads > 0) {
      normalized = normalized.slice(0, ads);
    }
  }
  return normalized;
}

export function splitPathSegments(target: string, platform: string): string[] {
  const separators = platform === "win32" ? /[\\/]+/ : /\/+/;
  return target.split(separators).filter((part) => part !== "" && part !== ".");
}

function defaultPlatform(): string {
  return typeof process !== "undefined" ? process.platform : "posix";
}

export interface SensitivePathMatch {
  kind: "segment" | "file";
  /** The normalized segment/basename that matched (never file contents). */
  matched: string;
  explanation: string;
}

/**
 * Tier-1 lexical check over every segment of `target`. Returns the match
 * (with the shared explanation), or null when the path is not sensitive.
 */
export function sensitivePathMatch(
  target: string,
  platform: string = defaultPlatform(),
): SensitivePathMatch | null {
  const segments = splitPathSegments(target, platform).map((segment) =>
    normalizePathSegment(segment, platform),
  );
  for (const segment of segments) {
    if (SENSITIVE_SEGMENTS.has(segment)) {
      return {
        kind: "segment",
        matched: segment,
        explanation: SENSITIVE_PATH_EXPLANATION,
      };
    }
  }
  const basename = segments[segments.length - 1];
  if (basename !== undefined && !ENV_EXAMPLE.test(basename)) {
    if (
      SENSITIVE_BASENAMES.has(basename) ||
      SENSITIVE_BASENAME_PATTERNS.some((pattern) => pattern.test(basename))
    ) {
      return {
        kind: "file",
        matched: basename,
        explanation: SENSITIVE_PATH_EXPLANATION,
      };
    }
  }
  return null;
}

export function isSensitivePath(
  target: string,
  platform: string = defaultPlatform(),
): boolean {
  return sensitivePathMatch(target, platform) !== null;
}

/** True when a single directory entry name is sensitive (explorer mark). */
export function isSensitiveEntryName(
  name: string,
  platform: string = defaultPlatform(),
): boolean {
  return sensitivePathMatch(name, platform) !== null;
}

/**
 * Never-accessible check for the fs policy. `intent` is the policy intent
 * (`read`/`write`/`list`/`delete`); hooks are only never-writable.
 */
export function neverAccessibleReason(
  target: string,
  intent: string,
  platform: string = defaultPlatform(),
): string | null {
  const segments = splitPathSegments(target, platform).map((segment) =>
    normalizePathSegment(segment, platform),
  );
  const basename = segments[segments.length - 1];
  if (basename !== undefined && NEVER_BASENAMES.has(basename)) {
    return "app-managed trust state is never accessible as a file";
  }
  if (intent === "write" || intent === "delete") {
    for (let i = 0; i + 1 < segments.length; i++) {
      if (segments[i] === ".git" && segments[i + 1] === "hooks") {
        return "writing git hooks is never allowed through this app";
      }
    }
    // Writing the hooks directory itself (e.g. creating `.git/hooks/x`
    // is covered above; a bare `.git/hooks` write target is a file
    // named hooks, also refuse).
    if (
      segments.length >= 2 &&
      segments[segments.length - 2] === ".git" &&
      basename === "hooks"
    ) {
      return "writing git hooks is never allowed through this app";
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Tier-2 (index-only) matching, for callers without the `ignore` package
// handy (`isSecurityConcern`). Glob forms used above are deliberately
// simple: `*.ext`, `name.*.ext`, exact names, and dir segment sequences.
// ---------------------------------------------------------------------------

function globToRegExp(glob: string): RegExp {
  const escaped = glob
    .toLowerCase()
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`);
}

const INDEX_ONLY_FILE_REGEXPS = INDEX_ONLY_FILE_GLOBS.map(globToRegExp);
const INDEX_ONLY_DIR_SEQUENCES = INDEX_ONLY_DIR_GLOBS.map((glob) =>
  glob.replace(/\/$/, "").toLowerCase().split("/"),
);

/** Tier-2 check: excluded from index/search, refused by explicit tools. */
export function isIndexOnlyExcluded(
  target: string,
  platform: string = defaultPlatform(),
): boolean {
  const segments = splitPathSegments(target, platform).map((segment) =>
    normalizePathSegment(segment, platform),
  );
  const basename = segments[segments.length - 1];
  if (
    basename !== undefined &&
    INDEX_ONLY_FILE_REGEXPS.some((pattern) => pattern.test(basename))
  ) {
    return true;
  }
  for (const sequence of INDEX_ONLY_DIR_SEQUENCES) {
    for (let i = 0; i + sequence.length <= segments.length; i++) {
      if (sequence.every((part, j) => segments[i + j] === part)) {
        return true;
      }
    }
  }
  return false;
}
