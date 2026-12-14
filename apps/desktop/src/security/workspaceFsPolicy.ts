/**
 * workspaceFsPolicy — the sole path allow/deny entry point for workspace
 * filesystem access in the desktop app (ADR-01, PR-1.1).
 *
 * NodeIde (engine) and the main-process `fs:list/read/write` IPC handlers
 * must authorize every path through here; neither performs its own ad-hoc
 * containment check. Core code that touches the filesystem directly (config
 * loading, session history, indexing internals) is NOT covered by this
 * policy yet — do not describe the app as fully sandboxed on its basis.
 *
 * Deny-by-default:
 * - Relative paths resolve only against the workspace root, never the
 *   process CWD, and must stay lexically inside it (`..` escapes denied).
 * - Absolute paths must canonicalize (realpath of the target, or of the
 *   nearest existing ancestor for not-yet-created write targets) to a
 *   location inside the workspace root, or — for `read`/`list` only —
 *   inside an explicitly registered read-only root (the legitimate
 *   `~/.continue` config/rules/skills root; see defaultContinueReadRoots).
 *   Symlinks/junctions pointing outside are therefore denied; symlinks
 *   whose target stays inside are allowed.
 * - Sensitive paths (`.env*`, key material, `.git/`, cloud/SSH credential
 *   dirs, …; single source: `core/security/sensitivePaths.ts`, PR-1.6)
 *   are denied even inside an allowed root for the default `model` actor,
 *   checked on both the requested path and the canonical path,
 *   case-insensitively. The `user` actor (workbench explorer/editor IPC,
 *   where the human explicitly clicked the file) may open/edit their own
 *   sensitive files inside the workspace; containment, read-only roots,
 *   caller deny-segments, and the never-accessible tier (app trust state,
 *   git-hook writes) still apply to both actors. The model never gets a
 *   `user`-actor policy: NodeIde and tools are always `model`.
 * - Unknown intent, empty/NUL-bearing input, non-`file:` URIs, and an
 *   unresolvable workspace root all deny.
 *
 * Residual risk — TOCTOU: check-then-open is inherently racy. A symlink
 * swapped between the realpath check here and the caller's open can
 * redirect access. Node/Electron offer no portable openat2-style
 * dirfd-relative open, and `O_NOFOLLOW` would break legitimate
 * symlink-inside-workspace reads, so a documented residual TOCTOU window
 * remains against a local actor who can already write to the workspace
 * concurrently. Mitigations in place: canonicalization happens as late as
 * possible (immediately before the caller's fs call, on the exact path
 * returned), and sensitive paths are never followed. This residual is
 * accepted per ADR-01 and must not be described as fully closed.
 */
import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Relative import (not `core/...`) so the lightweight `node --test`
// security corpus can import this policy without installed deps/bundling.
import {
  SENSITIVE_PATH_EXPLANATION,
  isSensitiveEntryName,
  neverAccessibleReason,
  normalizePathSegment,
  sensitivePathMatch,
  splitPathSegments,
} from "../../../../core/security/sensitivePaths.ts";

export type FsIntent = "read" | "write" | "list" | "delete";

/**
 * Who initiated the access. `model` (default, fail-closed): engine/tools/
 * context — sensitive paths hard-denied and hidden from listings.
 * `user`: the human in the workbench explorer/editor — sensitive paths
 * visible (marked) and openable, never-accessible tier still denied.
 */
export type FsActor = "model" | "user";

const FS_INTENTS: ReadonlySet<string> = new Set([
  "read",
  "write",
  "list",
  "delete",
]);

/** A path that has passed the policy. Callers must not fabricate one. */
export type AuthorizedPath = string & {
  readonly __workspaceFsPolicyBrand: "AuthorizedPath";
};

export class WorkspaceFsPolicyError extends Error {
  readonly code = "WORKSPACE_FS_POLICY_DENIED";
  readonly reason: string;
  /** Shared user/model-facing explanation, when the deny is sensitive-path. */
  readonly explanation?: string;
  constructor(reason: string, explanation?: string) {
    super(
      `Workspace filesystem policy denied access: ${reason}` +
        (explanation ? `. ${explanation}` : ""),
    );
    this.name = "WorkspaceFsPolicyError";
    this.reason = reason;
    this.explanation = explanation;
  }
}

export interface WorkspaceFsPolicyAuditEvent {
  intent: string;
  actor: FsActor;
  reason: string;
  /** sha256 of the requested target; never the path or file contents. */
  pathHash: string;
}

export interface WorkspaceFsPolicyOptions {
  /** Workspace root: plain path or `file:` URI. Read/write/list/delete. */
  workspaceRoot: string;
  /** Initiator; defaults to `model` (fail-closed). See {@link FsActor}. */
  actor?: FsActor;
  /**
   * Extra roots allowed for `read`/`list` only (plain paths or `file:`
   * URIs). Writes/deletes there are denied. Sensitive paths inside them
   * are still denied (e.g. `~/.continue/.env`).
   */
  readOnlyRoots?: string[];
  /**
   * Extra path segments denied anywhere under an allowed root, beyond the
   * built-in sensitive list. The workbench IPC passes `["node_modules"]`
   * to preserve its previous explorer behavior; NodeIde does not, so
   * indexing/tool reads of dependencies keep working (writes/deletes
   * under `node_modules` are denied for every caller).
   */
  denySegments?: string[];
  /** Platform whose lexical path rules apply. Defaults to the host. */
  platform?: NodeJS.Platform;
  /** Denial audit sink. Defaults to a redacted `console.warn`. */
  onDeny?: (event: WorkspaceFsPolicyAuditEvent) => void;
}

export interface WorkspaceFsPolicy {
  authorize(target: string, intent: FsIntent): AuthorizedPath;
  /**
   * True for names listings must hide. Model actor: `.git`,
   * `node_modules`, caller deny-segments, and sensitive names. User
   * actor: sensitive names stay visible (marked, see below).
   */
  isHiddenEntryName(name: string): boolean;
  /**
   * Shared sensitive-path explanation when `name` is sensitive, else
   * null. The explorer marks such entries with it; model listings hide
   * them instead.
   */
  sensitiveEntryExplanation(name: string): string | null;
}

/**
 * The legitimate global Continue root (`$CONTINUE_GLOBAL_DIR` or
 * `~/.continue`): config, rules, skills, recipes and session data live
 * there and NodeIde reads them. Registered read-only; the sensitive
 * denylist still blocks `.env`, `trustedMcpServers.json`, etc. inside it.
 */
export function defaultContinueReadRoots(): string[] {
  return [process.env.CONTINUE_GLOBAL_DIR ?? path.join(homedir(), ".continue")];
}

// ---------------------------------------------------------------------------
// Sensitive-path denylist: single source in core/security/sensitivePaths.ts
// (PR-1.6). This wrapper keeps the policy's short audit reason; the shared
// explanation travels on the error for tools/explorer/search to show.
// ---------------------------------------------------------------------------

/**
 * Lexical sensitive-path check over every segment of `target` (callers pass
 * the path relative to the matched root, so a workspace that merely lives
 * under e.g. `~/.ssh` is judged by what is inside it). Returns a short
 * reason string, or null when the path is not sensitive.
 */
export function sensitivePathReason(
  target: string,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const match = sensitivePathMatch(target, platform);
  if (!match) {
    return null;
  }
  return match.kind === "segment" ? "sensitive path segment" : "sensitive file";
}

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/;

/**
 * Lexical well-formedness that must hold regardless of containment:
 * NUL bytes, and on Windows drive-relative paths (`C:foo`), alternate
 * data streams (`file.txt:hidden`), trailing dot/space segments (which
 * Windows silently strips, defeating naive name checks), and reserved
 * device names. Returns a reason string, or null when well-formed.
 */
export function malformedPathReason(
  target: string,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (target.includes("\0")) {
    return "NUL byte in path";
  }
  if (platform !== "win32") {
    return null;
  }
  if (/^[a-zA-Z]:(?![\\/])/.test(target)) {
    return "drive-relative path";
  }
  for (const segment of splitPathSegments(target, platform)) {
    if (/^[a-zA-Z]:$/.test(segment)) {
      continue; // the drive segment itself
    }
    if (segment.includes(":")) {
      return "alternate data stream";
    }
    if (/[. ]$/.test(segment) && segment !== "..") {
      return "trailing dot/space segment";
    }
    if (WINDOWS_RESERVED.test(segment.toLowerCase())) {
      return "reserved device name";
    }
  }
  return null;
}

/**
 * Pure lexical containment (no filesystem access): resolves `target`
 * against `root` when relative and reports why it escapes, or null when
 * lexically contained. This is the check applied to relative paths, and
 * the documented Windows corpus is exercised against it on POSIX hosts;
 * absolute paths are ultimately judged by canonical (realpath)
 * containment in `authorize`, which also allows alternate spellings of a
 * symlinked root.
 */
export function lexicalContainmentReason(
  root: string,
  target: string,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const malformed = malformedPathReason(target, platform);
  if (malformed) {
    return malformed;
  }
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  const resolvedRoot = pathApi.resolve(root);
  const resolvedTarget = pathApi.resolve(resolvedRoot, target);
  const rel = pathApi.relative(resolvedRoot, resolvedTarget);
  if (
    rel === ".." ||
    rel.startsWith(".." + pathApi.sep) ||
    pathApi.isAbsolute(rel)
  ) {
    return "path escapes the workspace root";
  }
  return null;
}

// ---------------------------------------------------------------------------
// The policy itself.
// ---------------------------------------------------------------------------

interface RegisteredRoot {
  /** Lexically resolved root as registered. */
  lexical: string;
  /** Realpath of the root, or null when it does not exist (yet). */
  canonical: string | null;
  readOnly: boolean;
}

function toPlainPath(target: string): string {
  if (typeof target !== "string" || target.length === 0) {
    throw new WorkspaceFsPolicyError("empty or non-string path");
  }
  if (/^file:/i.test(target)) {
    try {
      return fileURLToPath(target);
    } catch {
      throw new WorkspaceFsPolicyError("unparseable file: URI");
    }
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(target)) {
    throw new WorkspaceFsPolicyError("non-file URI");
  }
  return target;
}

function canonicalize(absolutePath: string): string {
  // Realpath the nearest existing ancestor and re-append the remainder, so
  // not-yet-created write targets under a symlinked directory are judged
  // by where they would actually land.
  const remainder: string[] = [];
  let current = absolutePath;
  while (!existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    remainder.unshift(path.basename(current));
    current = parent;
  }
  const canonicalAncestor = realpathSync(current);
  return remainder.length === 0
    ? canonicalAncestor
    : path.join(canonicalAncestor, ...remainder);
}

function relativeInside(root: string, target: string): string | null {
  const rel = path.relative(root, target);
  if (rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) {
    return null;
  }
  return rel;
}

export function createWorkspaceFsPolicy(
  options: WorkspaceFsPolicyOptions,
): WorkspaceFsPolicy {
  const platform = options.platform ?? process.platform;
  const actor: FsActor = options.actor ?? "model";
  const extraDenySegments = new Set(
    (options.denySegments ?? []).map((segment) =>
      normalizePathSegment(segment, platform),
    ),
  );
  const onDeny =
    options.onDeny ??
    ((event: WorkspaceFsPolicyAuditEvent) => {
      console.warn(
        `[workspaceFsPolicy] denied actor=${event.actor} intent=${event.intent} ` +
          `reason=${JSON.stringify(event.reason)} pathHash=${event.pathHash}`,
      );
    });

  function registerRoot(root: string, readOnly: boolean): RegisteredRoot {
    const lexical = path.resolve(toPlainPath(root));
    let canonical: string | null = null;
    try {
      canonical = realpathSync(lexical);
    } catch {
      canonical = null;
    }
    return { lexical, canonical, readOnly };
  }

  function deny(
    intent: string,
    target: string,
    reason: string,
    explanation?: string,
  ): never {
    onDeny({
      intent,
      actor,
      reason,
      pathHash: createHash("sha256").update(String(target)).digest("hex"),
    });
    throw new WorkspaceFsPolicyError(reason, explanation);
  }

  function authorize(target: string, intent: FsIntent): AuthorizedPath {
    if (!FS_INTENTS.has(intent)) {
      deny(String(intent), target, `unknown intent: ${String(intent)}`);
    }
    let plain: string;
    try {
      plain = toPlainPath(target);
    } catch (error) {
      deny(
        intent,
        target,
        error instanceof WorkspaceFsPolicyError
          ? error.reason
          : "unparseable path",
      );
    }
    const malformed = malformedPathReason(plain!, platform);
    if (malformed) {
      deny(intent, target, malformed);
    }

    // Roots are re-canonicalized per call: a workspace root swapped for a
    // symlink after construction must not silently widen the allowance.
    const workspace = registerRoot(options.workspaceRoot, false);
    if (workspace.canonical === null) {
      deny(intent, target, "workspace root does not exist");
    }
    const roots: RegisteredRoot[] = [
      workspace,
      ...(options.readOnlyRoots ?? []).map((root) => registerRoot(root, true)),
    ].filter((root) => root.canonical !== null);

    const isRelative = !path.isAbsolute(plain!);
    if (isRelative) {
      // Relative paths resolve only against the workspace root and must
      // stay lexically inside it — no `..` excursions, even ones that
      // would land back inside through a symlink.
      const escape = lexicalContainmentReason(
        workspace.lexical,
        plain!,
        platform,
      );
      if (escape) {
        deny(intent, target, escape);
      }
    }
    const requested = isRelative
      ? path.resolve(workspace.lexical, plain!)
      : path.resolve(plain!);

    let canonical: string;
    try {
      canonical = canonicalize(requested);
    } catch {
      deny(intent, target, "path cannot be canonicalized");
    }

    // Longest matching root wins (e.g. a workspace inside ~/.continue).
    let matched: { root: RegisteredRoot; rel: string } | null = null;
    for (const root of roots) {
      const rel = relativeInside(root.canonical!, canonical!);
      if (
        rel !== null &&
        (matched === null ||
          root.canonical!.length > matched.root.canonical!.length)
      ) {
        matched = { root, rel };
      }
    }
    if (matched === null) {
      deny(intent, target, "path is outside every registered root");
    }
    const { root, rel } = matched!;

    if (root.readOnly && intent !== "read" && intent !== "list") {
      deny(intent, target, "read-only root");
    }
    if (rel === "" && intent === "delete") {
      deny(intent, target, "refusing to delete a registered root");
    }

    // Sensitive check on the canonical relative path (catches symlinks
    // landing on `.env` etc.) and on the requested spelling relative to
    // the matched root's lexical form (catches a symlink *named* `.env`
    // pointing at an innocent file).
    const requestedRel = relativeInside(root.lexical, requested);
    for (const candidate of [rel, requestedRel]) {
      if (candidate === null || candidate === "") {
        continue;
      }
      const never = neverAccessibleReason(candidate, intent, platform);
      if (never) {
        deny(intent, target, never, SENSITIVE_PATH_EXPLANATION);
      }
      if (actor === "model") {
        const sensitive = sensitivePathReason(candidate, platform);
        if (sensitive) {
          deny(intent, target, sensitive, SENSITIVE_PATH_EXPLANATION);
        }
      }
      const segments = splitPathSegments(candidate, platform).map((segment) =>
        normalizePathSegment(segment, platform),
      );
      if (
        segments.some((segment) => extraDenySegments.has(segment)) ||
        ((intent === "write" || intent === "delete") &&
          segments.includes("node_modules"))
      ) {
        deny(intent, target, "path segment denied for this caller/intent");
      }
    }

    return canonical! as AuthorizedPath;
  }

  function isHiddenEntryName(name: string): boolean {
    const normalized = normalizePathSegment(name, platform);
    return (
      normalized === ".git" ||
      normalized === "node_modules" ||
      extraDenySegments.has(normalized) ||
      (actor === "model" && isSensitiveEntryName(name, platform))
    );
  }

  function sensitiveEntryExplanation(name: string): string | null {
    return isSensitiveEntryName(name, platform)
      ? SENSITIVE_PATH_EXPLANATION
      : null;
  }

  return { authorize, isHiddenEntryName, sensitiveEntryExplanation };
}
