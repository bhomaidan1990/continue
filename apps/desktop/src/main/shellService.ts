/**
 * Shell panel + recipe launch service (Phase 3 slice 3E).
 *
 * The workbench terminal panel and recipe launch run in the main process
 * and spawn *only* through the processExecution service (ADR-02 / PR-1.2,
 * `../security/processExecution.ts`). This module is Electron-free so the
 * deny paths are unit-testable with `node --test`; main.ts injects the
 * native confirmation dialog and the headless-engine launch command.
 *
 * Trust rules enforced here, below the renderer:
 *  - Argv is the default and only unconfirmed form. The renderer sends
 *    `{ executable, args }`; it is spawned with `shell: false`, so shell
 *    metacharacters in args are inert data, never syntax.
 *  - Raw shell is a separate permission class and is never auto-approved:
 *    the renderer cannot supply a grant. Any request carrying a
 *    permission/grant/auto-approve/env field is denied outright. The only
 *    `RawShellPermission` in the system is constructed in this module,
 *    after the injected `confirmRawShell` (a native dialog showing the
 *    exact command, in main.ts) resolves true for that one run. Grants
 *    are never cached or remembered: every raw-shell run re-confirms.
 *    With no confirmation channel configured, raw shell is always denied.
 *  - Recipe launch is argv execution of the headless engine
 *    (`engine.cjs run --recipe <path> --workspace <root> --json`), through
 *    the same service, caps, cancel and audit path as the panel. The
 *    recipe path must realpath-resolve inside
 *    `<workspace>/.continue/recipes/` or the global recipes dir, so a
 *    renderer (or a symlinked workspace recipe) cannot point the launcher
 *    at arbitrary files. Params/model travel as argv entries, never
 *    interpolated into a string command.
 *  - Every run is bounded by panel caps (tighter than the service
 *    ceilings): timeout, per-stream output bytes, arg count/length, and a
 *    concurrency limit. CWD is confined to the workspace root. The child
 *    environment is the processExecution allowlist; the renderer cannot
 *    add env vars, so provider secrets are never inherited. The only
 *    extra env is main-injected for the recipe child (e.g.
 *    `ELECTRON_RUN_AS_NODE`, `OLLAMA_HOST` — names audited, values not).
 *  - Runs are cancellable by id (AbortSignal -> process-tree kill in the
 *    service). Cancelling an unknown/finished id is a no-op `false`.
 */
import { randomUUID } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import path from "node:path";

import {
  executeArgv,
  executeRawShell,
  type ProcessAuditEvent,
  type ProcessRunResult,
  type RawShellPermission,
} from "../security/processExecution.ts";

export const SHELL_PANEL_LIMITS = {
  defaultTimeoutMs: 60_000,
  maxTimeoutMs: 300_000,
  defaultMaxOutputBytesPerStream: 262_144,
  maxOutputBytesPerStream: 1_048_576,
  maxArgs: 64,
  maxArgLength: 4_096,
  maxExecutableLength: 512,
  maxCommandLength: 8_192,
  maxRecipeParams: 32,
  maxConcurrentRuns: 4,
} as const;

export type ShellServiceErrorCode =
  | "INVALID_REQUEST"
  | "FORBIDDEN_FIELD"
  | "RAW_SHELL_NOT_GRANTED"
  | "RECIPE_PATH_NOT_ALLOWED"
  | "TOO_MANY_RUNS";

export class ShellServiceError extends Error {
  readonly code: ShellServiceErrorCode;

  constructor(code: ShellServiceErrorCode, message: string) {
    super(message);
    this.name = "ShellServiceError";
    this.code = code;
  }
}

export type ShellRunKind = "argv" | "raw-shell" | "recipe";

export interface ShellRunOutcome extends ProcessRunResult {
  runId: string;
  kind: ShellRunKind;
}

export interface ShellRunHandle {
  runId: string;
  done: Promise<ShellRunOutcome>;
}

/**
 * Renderer-supplied requests. Deliberately no permission, grant, env or
 * shell fields: presence of any of those keys is a deny, not an ignore,
 * so a compromised renderer cannot smuggle a grant past validation.
 */
export interface ArgvRunRequest {
  executable: string;
  args?: string[];
  /** Relative to the workspace root, or absolute inside it. */
  cwd?: string;
  timeoutMs?: number;
  maxOutputBytesPerStream?: number;
}

export interface RawShellRunRequest {
  command: string;
  cwd?: string;
  timeoutMs?: number;
  maxOutputBytesPerStream?: number;
}

export interface RecipeLaunchRequest {
  /** Workspace-relative or absolute; must resolve into a recipes dir. */
  recipePath: string;
  params?: Record<string, string>;
  model?: string;
  timeoutMs?: number;
  maxOutputBytesPerStream?: number;
}

export interface ShellServiceOptions {
  /**
   * Explicit per-run user confirmation for raw shell (native dialog in
   * main). Must show the exact command. Absent = raw shell always denied.
   */
  confirmRawShell?: (request: {
    command: string;
    cwd: string;
  }) => Promise<boolean>;
  /** Headless engine launch argv prefix, e.g. [engine.cjs, "run"]. */
  recipeCommand?: { executable: string; argsPrefix: string[] };
  /** Main-injected env for the recipe child only (never renderer input). */
  recipeEnv?: Record<string, string> | (() => Record<string, string>);
  /** Global recipes dir (`~/.continue/recipes`); workspace dir is derived. */
  globalRecipesDir?: string;
  onAudit?: (event: ProcessAuditEvent) => void;
}

const FORBIDDEN_FIELDS = [
  "permission",
  "grant",
  "grantedBy",
  "autoApprove",
  "remember",
  "env",
  "envGrantNames",
  "shell",
  "allowWorkspaceExecutable",
] as const;

function assertPlainRequest(request: unknown): asserts request is object {
  if (!request || typeof request !== "object" || Array.isArray(request)) {
    throw new ShellServiceError(
      "INVALID_REQUEST",
      "Shell request must be an object.",
    );
  }
  for (const field of FORBIDDEN_FIELDS) {
    if (field in request) {
      throw new ShellServiceError(
        "FORBIDDEN_FIELD",
        `Shell requests may not carry "${field}": grants and environment ` +
          "are decided in the main process, never by the renderer. Raw " +
          "shell is never auto-approved.",
      );
    }
  }
}

function boundedString(
  value: unknown,
  label: string,
  maxLength: number,
): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > maxLength ||
    value.includes("\0")
  ) {
    throw new ShellServiceError(
      "INVALID_REQUEST",
      `${label} must be a non-empty string of at most ${maxLength} chars.`,
    );
  }
  return value;
}

function clampCap(
  value: number | undefined,
  fallback: number,
  ceiling: number,
  label: string,
): number {
  if (value === undefined) {
    return fallback;
  }
  if (!Number.isFinite(value) || value <= 0) {
    throw new ShellServiceError(
      "INVALID_REQUEST",
      `${label} must be a positive number; unbounded runs are not permitted.`,
    );
  }
  return Math.min(Math.floor(value), ceiling);
}

function resolveCwd(workspaceRoot: string, cwd: string | undefined): string {
  if (cwd === undefined) {
    return workspaceRoot;
  }
  boundedString(cwd, "cwd", 4_096);
  // Containment (incl. symlink escapes) is re-checked by
  // processExecution against workspaceRoots; resolve relative here so
  // the confirmation dialog shows the real directory.
  return path.isAbsolute(cwd) ? cwd : path.resolve(workspaceRoot, cwd);
}

function isInside(child: string, root: string): boolean {
  return child === root || child.startsWith(root + path.sep);
}

export class ShellRunManager {
  private readonly options: ShellServiceOptions;
  private readonly runs = new Map<string, AbortController>();

  constructor(options: ShellServiceOptions = {}) {
    this.options = options;
  }

  /** Cancel every running run (window close / quit). */
  cancelAll(): void {
    for (const controller of this.runs.values()) {
      controller.abort();
    }
  }

  get activeRuns(): number {
    return this.runs.size;
  }

  /** Cancel a running run by id. Unknown/finished ids return false. */
  cancel(runId: string): boolean {
    const controller = this.runs.get(runId);
    if (!controller) {
      return false;
    }
    controller.abort();
    return true;
  }

  private begin(kind: ShellRunKind): {
    runId: string;
    signal: AbortSignal;
    finish: (result: ProcessRunResult) => ShellRunOutcome;
    fail: (error: unknown) => never;
  } {
    if (this.runs.size >= SHELL_PANEL_LIMITS.maxConcurrentRuns) {
      throw new ShellServiceError(
        "TOO_MANY_RUNS",
        `At most ${SHELL_PANEL_LIMITS.maxConcurrentRuns} shell runs may ` +
          "run at once; cancel one first.",
      );
    }
    const runId = randomUUID();
    const controller = new AbortController();
    this.runs.set(runId, controller);
    return {
      runId,
      signal: controller.signal,
      finish: (result) => {
        this.runs.delete(runId);
        return { ...result, runId, kind };
      },
      fail: (error) => {
        this.runs.delete(runId);
        throw error;
      },
    };
  }

  private bounds(request: {
    timeoutMs?: number;
    maxOutputBytesPerStream?: number;
  }): { timeoutMs: number; maxOutputBytesPerStream: number } {
    return {
      timeoutMs: clampCap(
        request.timeoutMs,
        SHELL_PANEL_LIMITS.defaultTimeoutMs,
        SHELL_PANEL_LIMITS.maxTimeoutMs,
        "timeoutMs",
      ),
      maxOutputBytesPerStream: clampCap(
        request.maxOutputBytesPerStream,
        SHELL_PANEL_LIMITS.defaultMaxOutputBytesPerStream,
        SHELL_PANEL_LIMITS.maxOutputBytesPerStream,
        "maxOutputBytesPerStream",
      ),
    };
  }

  /** Argv execution: the panel default. No shell, no confirmation. */
  startArgv(workspaceRoot: string, request: ArgvRunRequest): ShellRunHandle {
    assertPlainRequest(request);
    const executable = boundedString(
      request.executable,
      "executable",
      SHELL_PANEL_LIMITS.maxExecutableLength,
    );
    const args = request.args ?? [];
    if (!Array.isArray(args) || args.length > SHELL_PANEL_LIMITS.maxArgs) {
      throw new ShellServiceError(
        "INVALID_REQUEST",
        `args must be an array of at most ${SHELL_PANEL_LIMITS.maxArgs} strings.`,
      );
    }
    for (const arg of args) {
      if (
        typeof arg !== "string" ||
        arg.length > SHELL_PANEL_LIMITS.maxArgLength ||
        arg.includes("\0")
      ) {
        throw new ShellServiceError(
          "INVALID_REQUEST",
          `Each arg must be a string of at most ${SHELL_PANEL_LIMITS.maxArgLength} chars.`,
        );
      }
    }
    const run = this.begin("argv");
    const done = executeArgv({
      executable,
      args,
      cwd: resolveCwd(workspaceRoot, request.cwd),
      workspaceRoots: [workspaceRoot],
      ...this.bounds(request),
      signal: run.signal,
      context: { permissionMode: "argv", approver: "user" },
      onAudit: this.options.onAudit,
    }).then(run.finish, run.fail);
    return { runId: run.runId, done };
  }

  /**
   * Raw shell: denied unless the injected confirmation approves this
   * exact command for this run. The grant object is minted here, after
   * confirmation, and is never accepted from the caller or remembered.
   */
  startRawShell(
    workspaceRoot: string,
    request: RawShellRunRequest,
  ): ShellRunHandle {
    assertPlainRequest(request);
    const command = boundedString(
      request.command,
      "command",
      SHELL_PANEL_LIMITS.maxCommandLength,
    );
    const cwd = resolveCwd(workspaceRoot, request.cwd);
    const bounds = this.bounds(request);
    const run = this.begin("raw-shell");
    const done = (async (): Promise<ShellRunOutcome> => {
      const confirm = this.options.confirmRawShell;
      let granted = false;
      if (confirm) {
        try {
          granted = (await confirm({ command, cwd })) === true;
        } catch {
          granted = false; // A broken dialog denies, never grants.
        }
      }
      if (!granted || run.signal.aborted) {
        throw new ShellServiceError(
          "RAW_SHELL_NOT_GRANTED",
          "Raw shell requires explicit per-run user confirmation of the " +
            "exact command; it is never auto-approved.",
        );
      }
      const permission: RawShellPermission = {
        kind: "raw-shell",
        grantedBy: "user-explicit",
      };
      const result = await executeRawShell({
        command,
        permission,
        cwd,
        workspaceRoots: [workspaceRoot],
        ...bounds,
        signal: run.signal,
        context: { permissionMode: "raw-shell", approver: "user-explicit" },
        onAudit: this.options.onAudit,
      });
      return run.finish(result);
    })().catch(run.fail);
    return { runId: run.runId, done };
  }

  /**
   * Recipe launch through the same argv service: headless engine
   * `run --recipe <path> --workspace <root> --json [--model m]
   * [--param k=v ...]`. The recipe itself stays inert data until the
   * engine parses it; this layer only confines the path and argv.
   */
  startRecipe(
    workspaceRoot: string,
    request: RecipeLaunchRequest,
  ): ShellRunHandle {
    assertPlainRequest(request);
    const recipePath = this.resolveRecipePath(workspaceRoot, request);
    const params = request.params ?? {};
    if (
      typeof params !== "object" ||
      Array.isArray(params) ||
      Object.keys(params).length > SHELL_PANEL_LIMITS.maxRecipeParams
    ) {
      throw new ShellServiceError(
        "INVALID_REQUEST",
        `params must be an object of at most ${SHELL_PANEL_LIMITS.maxRecipeParams} entries.`,
      );
    }
    const paramArgs: string[] = [];
    for (const [name, value] of Object.entries(params)) {
      if (!/^[A-Za-z0-9_-]+$/.test(name)) {
        throw new ShellServiceError(
          "INVALID_REQUEST",
          `Invalid recipe param name: ${name}`,
        );
      }
      boundedString(value, `param ${name}`, SHELL_PANEL_LIMITS.maxArgLength);
      paramArgs.push("--param", `${name}=${value}`);
    }
    const model =
      request.model === undefined
        ? undefined
        : boundedString(request.model, "model", 256);
    const command = this.options.recipeCommand;
    if (!command) {
      throw new ShellServiceError(
        "INVALID_REQUEST",
        "Recipe launch is not configured in this process.",
      );
    }
    const run = this.begin("recipe");
    const done = executeArgv({
      executable: command.executable,
      args: [
        ...command.argsPrefix,
        "--recipe",
        recipePath,
        "--workspace",
        workspaceRoot,
        "--json",
        ...(model ? ["--model", model] : []),
        ...paramArgs,
      ],
      cwd: workspaceRoot,
      workspaceRoots: [workspaceRoot],
      ...this.bounds(request),
      env:
        typeof this.options.recipeEnv === "function"
          ? this.options.recipeEnv()
          : this.options.recipeEnv,
      signal: run.signal,
      context: { permissionMode: "recipe", approver: "user" },
      onAudit: this.options.onAudit,
    }).then(run.finish, run.fail);
    return { runId: run.runId, done };
  }

  private resolveRecipePath(
    workspaceRoot: string,
    request: RecipeLaunchRequest,
  ): string {
    const raw = boundedString(
      request.recipePath,
      "recipePath",
      SHELL_PANEL_LIMITS.maxArgLength,
    );
    if (!/\.ya?ml$/i.test(raw)) {
      throw new ShellServiceError(
        "RECIPE_PATH_NOT_ALLOWED",
        "Recipe path must be a .yaml/.yml file in a recipes directory.",
      );
    }
    const candidate = path.isAbsolute(raw)
      ? raw
      : path.resolve(workspaceRoot, raw);
    let real: string;
    try {
      real = realpathSync(candidate);
      if (!statSync(real).isFile()) {
        throw new Error("not a file");
      }
    } catch {
      throw new ShellServiceError(
        "RECIPE_PATH_NOT_ALLOWED",
        `Recipe file not found: ${raw}`,
      );
    }
    const allowedRoots = [
      path.join(workspaceRoot, ".continue", "recipes"),
      ...(this.options.globalRecipesDir
        ? [this.options.globalRecipesDir]
        : []),
    ]
      .map((root) => {
        try {
          return realpathSync(root);
        } catch {
          return null;
        }
      })
      .filter((root): root is string => root !== null);
    if (!allowedRoots.some((root) => isInside(real, root))) {
      throw new ShellServiceError(
        "RECIPE_PATH_NOT_ALLOWED",
        "Recipe must live in <workspace>/.continue/recipes/ or the " +
          "global recipes directory; symlinks escaping those dirs are denied.",
      );
    }
    return real;
  }
}
