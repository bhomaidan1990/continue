import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { parse } from "shell-quote";

import { ExternalResource } from "@continuedev/shared/fleet/types";
import {
  NETWORK_TOOLS,
  profileToolNames,
  WorkerProfile,
  WRITE_TOOLS,
} from "@continuedev/shared/fleet/profiles";
import { BuiltInToolNames } from "@continuedev/shared/tools/builtIn";

export * from "@continuedev/shared/fleet/profiles";

/**
 * Worker capability profiles and runtime enforcement (#109).
 *
 * A profile is a permission contract enforced here, in the runtime, on
 * every tool call a worker makes. It is not a prompt instruction: the
 * model cannot widen it, and a requested tool subset can only narrow it.
 *
 * Isolation model, stated plainly: a git worktree is a filesystem root,
 * not an operating system sandbox. What this module enforces is the tool
 * boundary:
 * - write tools may only create files inside the assigned worktree, and
 *   never in the main workspace tree (symlink escapes included);
 * - shell access is an allowlist (approved test commands, plus read-only
 *   git inspection for implementers), one command at a time, with no
 *   chaining, redirection, substitution or path arguments that leave the
 *   assigned root, and it still goes through the normal approval flow;
 * - Docker, databases, hardware, shared services and the network need an
 *   explicit grant on the worker config;
 * - profiles that write or run tests (implementer, integrator, tester)
 *   require an assigned worktree. Without one they fail closed: the
 *   worker does not start, and this module denies its tool calls.
 *
 * What this does not claim: an allowlisted test runner executes project
 * code on the host with the user's privileges, the same as the user
 * running the tests. That is why shell commands keep the existing
 * approval requirement and why no profile gets a general shell. A real
 * container runtime is out of scope for #109.
 */

export interface WorkerIsolation {
  profile: WorkerProfile;
  externalResources?: readonly ExternalResource[];
  /** Main workspace root on disk, when known. */
  mainRoot?: string;
  /** Assigned worktree root on disk, for worktree profiles. */
  worktreeRoot?: string;
}

export interface ToolAuthorization {
  allowed: boolean;
  reason?: string;
}

const allow: ToolAuthorization = { allowed: true };
const deny = (reason: string): ToolAuthorization => ({
  allowed: false,
  reason,
});

/** Root that bounds filesystem access for this worker. */
export function filesystemRoot(isolation: WorkerIsolation): string | undefined {
  return isolation.worktreeRoot ?? isolation.mainRoot;
}

function toFsPath(input: string): string {
  if (input.startsWith("file:")) {
    try {
      return fileURLToPath(input);
    } catch {
      return input;
    }
  }
  return input;
}

function isInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (!relative.startsWith(".." + path.sep) &&
      relative !== ".." &&
      !path.isAbsolute(relative))
  );
}

/**
 * Resolve a model-supplied path against the assigned root and verify the
 * result stays inside it, following symlinks for the deepest existing
 * ancestor so a symlinked directory cannot smuggle writes outside.
 */
export function resolveInsideRoot(
  root: string,
  input: string,
): string | undefined {
  const raw = toFsPath(input.trim());
  if (!raw || raw.includes("\0")) return undefined;
  const candidate = path.isAbsolute(raw)
    ? path.normalize(raw)
    : path.resolve(root, raw);
  if (!isInside(path.resolve(root), candidate)) return undefined;
  // Symlink check: realpath the deepest existing ancestor (and the root),
  // then re-attach the not-yet-existing remainder.
  let existing = candidate;
  const remainder: string[] = [];
  while (!fs.existsSync(existing)) {
    const parent = path.dirname(existing);
    if (parent === existing) break;
    remainder.unshift(path.basename(existing));
    existing = parent;
  }
  try {
    const realRoot = fs.existsSync(root) ? fs.realpathSync(root) : root;
    const realCandidate = path.join(fs.realpathSync(existing), ...remainder);
    if (!isInside(realRoot, realCandidate)) return undefined;
    return realCandidate;
  } catch {
    return undefined;
  }
}

const PATH_ARGS = ["filepath", "dirPath", "oldPath", "newPath"] as const;

/**
 * Authorize one worker tool call. This is the runtime enforcement point:
 * delegate calls it before approval and execution, so a denied call never
 * reaches the tool implementation.
 */
export function authorizeWorkerToolCall(
  isolation: WorkerIsolation,
  toolName: string,
  args: Record<string, unknown>,
  toolUri?: string,
): ToolAuthorization {
  const { profile } = isolation;
  const grants = isolation.externalResources ?? [];
  if (profile.requiresWorktree && !isolation.worktreeRoot) {
    return deny(
      `Profile "${profile.id}" requires an isolated worktree and none is assigned; denied fail-closed`,
    );
  }
  if (toolUri) {
    return deny(
      `Tool "${toolName}" is an external (MCP/HTTP) tool; workers may not use external tools`,
    );
  }
  if (!profileToolNames(profile, grants).includes(toolName)) {
    if (NETWORK_TOOLS.includes(toolName)) {
      return deny(
        `Tool "${toolName}" needs an explicit "network" external resource grant`,
      );
    }
    return deny(`Profile "${profile.id}" may not use tool "${toolName}"`);
  }

  const root = filesystemRoot(isolation);
  const isWrite = WRITE_TOOLS.includes(toolName);
  if (isWrite && !profile.capabilities.includes("write")) {
    return deny(`Profile "${profile.id}" is read-only; writes are denied`);
  }

  // Filesystem confinement for path-bearing tools.
  for (const key of PATH_ARGS) {
    const value = args[key];
    if (typeof value !== "string" || !value.trim()) continue;
    if (!root) {
      if (isWrite || path.isAbsolute(toFsPath(value))) {
        return deny(
          `No filesystem root is assigned, so path "${value}" cannot be verified; denied fail-closed`,
        );
      }
      if (value.split(/[\\/]/).includes("..")) {
        return deny(`Path "${value}" escapes the workspace root`);
      }
      continue;
    }
    const resolved = resolveInsideRoot(root, value);
    if (!resolved) {
      return deny(
        isWrite
          ? `Write path "${value}" is outside the assigned worktree; writes into the main workspace are denied`
          : `Path "${value}" is outside the assigned root for profile "${profile.id}"`,
      );
    }
    if (
      isWrite &&
      isolation.mainRoot &&
      isolation.worktreeRoot &&
      isInside(path.resolve(isolation.mainRoot), resolved) &&
      !isInside(path.resolve(isolation.worktreeRoot), resolved)
    ) {
      return deny(
        `Write path "${value}" targets the main workspace; write-enabled workers may only write inside their assigned worktree`,
      );
    }
  }
  if (toolName === BuiltInToolNames.FileGlobSearch) {
    const pattern = args.pattern;
    if (
      typeof pattern === "string" &&
      (path.isAbsolute(pattern) ||
        pattern.split(/[\\/]/).includes("..") ||
        pattern.startsWith("~"))
    ) {
      return deny(`Glob pattern "${pattern}" escapes the assigned root`);
    }
  }

  if (toolName === BuiltInToolNames.RunTerminalCommand) {
    const command = args.command;
    if (typeof command !== "string" || !command.trim()) {
      return deny("Shell command is empty");
    }
    return authorizeShellCommand(isolation, command);
  }
  return allow;
}

/** Commands that reach an external resource, by resource kind. */
const EXTERNAL_COMMANDS: Record<string, ExternalResource> = {
  docker: "docker",
  podman: "docker",
  kubectl: "docker",
  helm: "docker",
  psql: "database",
  mysql: "database",
  mariadb: "database",
  "redis-cli": "database",
  mongosh: "database",
  mongo: "database",
  "nvidia-smi": "hardware",
  lsusb: "hardware",
  lspci: "hardware",
  ssh: "shared-service",
  scp: "shared-service",
  rsync: "shared-service",
  curl: "network",
  wget: "network",
  nc: "network",
  netcat: "network",
  ping: "network",
};

const TEST_SCRIPT = /^(test|check|lint|typecheck|tsc)([:_-].*)?$/;

/** Approved test/check commands, matched on argv (never a raw string). */
function isApprovedTestCommand(argv: string[]): boolean {
  const [cmd, sub, arg] = argv;
  switch (cmd) {
    case "npm":
      return (
        sub === "test" ||
        (sub === "run" && typeof arg === "string" && TEST_SCRIPT.test(arg))
      );
    case "npx":
      return ["vitest", "jest", "tsc"].includes(sub);
    case "yarn":
    case "pnpm":
    case "bun":
      return (
        sub === "test" ||
        (sub === "run" && typeof arg === "string" && TEST_SCRIPT.test(arg))
      );
    case "pytest":
      return true;
    case "python":
    case "python3":
      return sub === "-m" && arg === "pytest";
    case "cargo":
      return sub === "test" || sub === "check";
    case "go":
      return sub === "test" || sub === "vet";
    case "make":
      return sub === "test" || sub === "check";
    case "mvn":
      return sub === "test";
    case "./gradlew":
      return sub === "test";
    default:
      return false;
  }
}

/** Read-only inspection commands for the implementer restricted shell. */
function isInspectionCommand(argv: string[]): boolean {
  const [cmd, sub] = argv;
  if (cmd === "pwd" || cmd === "ls") return true;
  if (cmd === "git") {
    if (!["status", "diff", "log", "show", "branch"].includes(sub)) {
      return false;
    }
    // "git branch" with a name or -D/-m writes refs; inspection only.
    if (sub === "branch") {
      return argv
        .slice(2)
        .every((arg) =>
          ["-a", "-v", "-vv", "--list", "--show-current"].includes(arg),
        );
    }
    return true;
  }
  return false;
}

const WRITE_FLAGS = [
  "--output",
  "--output-file",
  "--write",
  "--fix",
  "--updateSnapshot",
  "-u",
  "--ext-diff",
  "--textconv",
  "--exec",
];

/**
 * Shell policy: exactly one allowlisted command, no operators,
 * substitution, redirection or environment assignment, no write flags,
 * and no path argument that leaves the assigned root. External-resource
 * commands additionally need their explicit grant, and even then stay
 * single-command and root-confined.
 */
export function authorizeShellCommand(
  isolation: WorkerIsolation,
  command: string,
): ToolAuthorization {
  const { profile } = isolation;
  if (profile.shell === "none") {
    return deny(`Profile "${profile.id}" has no shell access`);
  }
  if (/[\n\r`$]/.test(command) || command.includes("$(")) {
    return deny(
      "Shell substitution, variables and multi-line commands are denied for workers",
    );
  }
  let tokens: ReturnType<typeof parse>;
  try {
    tokens = parse(command);
  } catch {
    return deny("Shell command could not be parsed; denied fail-closed");
  }
  const argv: string[] = [];
  for (const token of tokens) {
    if (typeof token !== "string") {
      return deny(
        "Shell operators, chaining, pipes, redirection and globs are denied for workers",
      );
    }
    argv.push(token);
  }
  if (!argv.length) return deny("Shell command is empty");
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(argv[0])) {
    return deny("Environment assignment prefixes are denied for workers");
  }
  const root = filesystemRoot(isolation);
  for (const arg of argv.slice(1)) {
    if (
      WRITE_FLAGS.some((flag) => arg === flag || arg.startsWith(flag + "="))
    ) {
      return deny(`Shell flag "${arg}" writes files and is denied for workers`);
    }
    if (arg.startsWith("~") || arg.split(/[\\/]/).includes("..")) {
      return deny(`Shell argument "${arg}" escapes the assigned root`);
    }
    if (path.isAbsolute(arg)) {
      if (!root || !resolveInsideRoot(root, arg)) {
        return deny(
          `Shell argument "${arg}" is outside the assigned root for profile "${profile.id}"`,
        );
      }
    }
    if (
      isolation.mainRoot &&
      isolation.worktreeRoot &&
      arg.includes(isolation.mainRoot) &&
      !arg.includes(isolation.worktreeRoot)
    ) {
      return deny(
        "Shell argument targets the main workspace; write-enabled workers are confined to their assigned worktree",
      );
    }
  }
  const external = EXTERNAL_COMMANDS[path.basename(argv[0])];
  if (external) {
    if (!(isolation.externalResources ?? []).includes(external)) {
      return deny(
        `Command "${argv[0]}" uses the "${external}" external resource, which needs an explicit grant`,
      );
    }
    return allow;
  }
  if (isApprovedTestCommand(argv)) return allow;
  if (profile.shell === "restricted" && isInspectionCommand(argv)) {
    return allow;
  }
  return deny(
    profile.shell === "tests"
      ? `Profile "${profile.id}" may only run approved test commands; "${argv.join(" ")}" is not one`
      : `Command "${argv.join(" ")}" is not in the restricted shell allowlist for profile "${profile.id}"`,
  );
}
