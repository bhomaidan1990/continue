/**
 * Deny-path tests for the shell panel / recipe launch service
 * (Phase 3 slice 3E). Lightweight: `node --test` with type stripping,
 * no build/Electron/Ollama. Run from apps/desktop:
 *   node --test test/shellService.test.ts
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

import {
  ShellRunManager,
  ShellServiceError,
  SHELL_PANEL_LIMITS,
} from "../src/main/shellService.ts";
import type { ProcessAuditEvent } from "../src/security/processExecution.ts";
import {
  parseArgvInput,
  parseRecipeParams,
} from "../src/workbench/shellPanelInput.ts";

let base: string;
let ws: string;
let outside: string;
let globalRecipes: string;
let stubRecipeRunner: string;

before(() => {
  base = mkdtempSync(path.join(tmpdir(), "shell-service-"));
  ws = path.join(base, "ws");
  outside = path.join(base, "outside");
  globalRecipes = path.join(base, "global-recipes");
  mkdirSync(path.join(ws, ".continue", "recipes"), { recursive: true });
  mkdirSync(outside);
  mkdirSync(globalRecipes);
  writeFileSync(
    path.join(ws, ".continue", "recipes", "hello.yaml"),
    "name: hello\nprompt: hi\n",
  );
  writeFileSync(path.join(globalRecipes, "global.yaml"), "name: g\n");
  writeFileSync(path.join(outside, "evil.yaml"), "name: evil\n");
  writeFileSync(path.join(ws, "not-a-recipe.yaml"), "name: x\n");
  // Stub headless engine: echoes its argv as JSON, like `run --json`.
  stubRecipeRunner = path.join(base, "stub-runner.mjs");
  writeFileSync(
    stubRecipeRunner,
    "console.log(JSON.stringify(process.argv.slice(2)));\n",
  );
});

after(() => {
  rmSync(base, { recursive: true, force: true });
});

const node = process.execPath;
const deniedWith =
  (code: string) =>
  (error: unknown): boolean =>
    error instanceof ShellServiceError && error.code === code;

test("argv run: metacharacters are inert args, cwd confined to workspace", async () => {
  const manager = new ShellRunManager();
  const outcome = await manager.startArgv(ws, {
    executable: node,
    args: [
      "-e",
      "console.log(JSON.stringify(process.argv.slice(1)))",
      "; rm -rf /",
      "$(id)",
      "a|b",
    ],
  }).done;
  assert.equal(outcome.kind, "argv");
  assert.equal(outcome.exitCode, 0);
  assert.deepEqual(JSON.parse(outcome.stdout), ["; rm -rf /", "$(id)", "a|b"]);

  // CWD escape is denied by processExecution workspaceRoots.
  await assert.rejects(
    manager.startArgv(ws, {
      executable: node,
      args: ["-e", ""],
      cwd: outside,
    }).done,
    (error: unknown) =>
      error instanceof Error &&
      (error as { code?: string }).code === "CWD_OUTSIDE_WORKSPACE",
  );
});

test("renderer-supplied grant/env fields are denied, not ignored", async () => {
  const manager = new ShellRunManager({
    confirmRawShell: async () => true,
  });
  for (const field of [
    "permission",
    "grant",
    "grantedBy",
    "autoApprove",
    "remember",
    "env",
    "envGrantNames",
    "shell",
    "allowWorkspaceExecutable",
  ]) {
    assert.throws(
      () =>
        manager.startRawShell(ws, {
          command: "echo hi",
          [field]: { kind: "raw-shell", grantedBy: "user-explicit" },
        } as never),
      deniedWith("FORBIDDEN_FIELD"),
      field,
    );
    assert.throws(
      () =>
        manager.startArgv(ws, {
          executable: "echo",
          [field]: true,
        } as never),
      deniedWith("FORBIDDEN_FIELD"),
      field,
    );
  }
});

test("raw shell denied without a confirmation channel", async () => {
  const manager = new ShellRunManager();
  await assert.rejects(
    manager.startRawShell(ws, { command: "echo hi" }).done,
    deniedWith("RAW_SHELL_NOT_GRANTED"),
  );
});

test("raw shell denied when confirmation declines or throws; grant never remembered", async () => {
  let calls = 0;
  const manager = new ShellRunManager({
    confirmRawShell: async () => {
      calls++;
      return calls === 1; // approve first run only
    },
  });
  const first = await manager.startRawShell(ws, {
    command: "echo raw-ok",
  }).done;
  assert.equal(first.exitCode, 0);
  assert.match(first.stdout, /raw-ok/);
  // Second identical command re-confirms and is denied: no remembered rule.
  await assert.rejects(
    manager.startRawShell(ws, { command: "echo raw-ok" }).done,
    deniedWith("RAW_SHELL_NOT_GRANTED"),
  );
  assert.equal(calls, 2);

  const broken = new ShellRunManager({
    confirmRawShell: async () => {
      throw new Error("dialog failed");
    },
  });
  await assert.rejects(
    broken.startRawShell(ws, { command: "echo hi" }).done,
    deniedWith("RAW_SHELL_NOT_GRANTED"),
  );
});

test("output caps are clamped to panel limits and truncation is reported", async () => {
  const audits: ProcessAuditEvent[] = [];
  const manager = new ShellRunManager({
    onAudit: (event) => audits.push(event),
  });
  const outcome = await manager.startArgv(ws, {
    executable: node,
    args: ["-e", "process.stdout.write('x'.repeat(100000))"],
    timeoutMs: 999_999_999,
    maxOutputBytesPerStream: 999_999_999,
  }).done;
  assert.equal(audits.length, 1);
  assert.equal(audits[0].timeoutMs, SHELL_PANEL_LIMITS.maxTimeoutMs);
  assert.equal(
    audits[0].maxOutputBytesPerStream,
    SHELL_PANEL_LIMITS.maxOutputBytesPerStream,
  );
  assert.equal(outcome.truncated.stdout, false); // 100k < 1MiB cap

  const capped = await manager.startArgv(ws, {
    executable: node,
    args: ["-e", "process.stdout.write('y'.repeat(5000))"],
    maxOutputBytesPerStream: 100,
  }).done;
  assert.equal(capped.truncated.stdout, true);
  assert.equal(capped.stdoutBytes, 5000);
  assert.match(capped.stdout, /output truncated at 100 bytes/);

  assert.throws(
    () =>
      manager.startArgv(ws, {
        executable: node,
        args: [],
        timeoutMs: 0,
      }),
    deniedWith("INVALID_REQUEST"),
  );
});

test("cancel kills a running run; unknown/finished ids are no-ops", async () => {
  const manager = new ShellRunManager();
  const handle = manager.startArgv(ws, {
    executable: node,
    args: ["-e", "setTimeout(() => {}, 30000)"],
  });
  assert.equal(manager.activeRuns, 1);
  assert.equal(manager.cancel("no-such-run"), false);
  assert.equal(manager.cancel(handle.runId), true);
  const outcome = await handle.done;
  assert.equal(outcome.killReason, "cancelled");
  assert.equal(manager.activeRuns, 0);
  assert.equal(manager.cancel(handle.runId), false);
});

test("concurrency cap denies excess runs", async () => {
  const manager = new ShellRunManager();
  const handles = Array.from(
    { length: SHELL_PANEL_LIMITS.maxConcurrentRuns },
    () =>
      manager.startArgv(ws, {
        executable: node,
        args: ["-e", "setTimeout(() => {}, 30000)"],
      }),
  );
  assert.throws(
    () => manager.startArgv(ws, { executable: node, args: ["-e", ""] }),
    deniedWith("TOO_MANY_RUNS"),
  );
  for (const handle of handles) {
    manager.cancel(handle.runId);
  }
  await Promise.all(handles.map((h) => h.done));
});

test("recipe launch goes through argv service with confined path and argv params", async () => {
  const audits: ProcessAuditEvent[] = [];
  const manager = new ShellRunManager({
    recipeCommand: { executable: node, argsPrefix: [stubRecipeRunner, "run"] },
    recipeEnv: { ELECTRON_RUN_AS_NODE: "1" },
    globalRecipesDir: globalRecipes,
    onAudit: (event) => audits.push(event),
  });
  const outcome = await manager.startRecipe(ws, {
    recipePath: ".continue/recipes/hello.yaml",
    params: { topic: "a; rm -rf /" },
    model: "local-model",
  }).done;
  assert.equal(outcome.kind, "recipe");
  assert.equal(outcome.exitCode, 0);
  const argv = JSON.parse(outcome.stdout) as string[];
  assert.equal(argv[0], "run");
  assert.equal(argv[1], "--recipe");
  assert.ok(argv[2].endsWith(path.join(".continue", "recipes", "hello.yaml")));
  assert.deepEqual(argv.slice(3), [
    "--workspace",
    ws,
    "--json",
    "--model",
    "local-model",
    "--param",
    "topic=a; rm -rf /", // inert argv data, never shell syntax
  ]);
  assert.deepEqual(audits[0].envNamesGranted, ["ELECTRON_RUN_AS_NODE"]);

  // Global recipes dir is allowed too.
  const global = await manager.startRecipe(ws, {
    recipePath: path.join(globalRecipes, "global.yaml"),
  }).done;
  assert.equal(global.exitCode, 0);
});

test("recipe path escapes are denied: outside dirs, workspace root, symlink, bad params", async () => {
  const manager = new ShellRunManager({
    recipeCommand: { executable: node, argsPrefix: [stubRecipeRunner, "run"] },
    globalRecipesDir: globalRecipes,
  });
  for (const recipePath of [
    path.join(outside, "evil.yaml"),
    "not-a-recipe.yaml", // in workspace but not in .continue/recipes
    "../outside/evil.yaml",
    ".continue/recipes/missing.yaml",
    ".continue/recipes/hello.txt",
  ]) {
    assert.throws(
      () => manager.startRecipe(ws, { recipePath }),
      deniedWith("RECIPE_PATH_NOT_ALLOWED"),
      recipePath,
    );
  }
  // Symlinked workspace recipe pointing outside is denied (realpath check).
  const link = path.join(ws, ".continue", "recipes", "link.yaml");
  try {
    symlinkSync(path.join(outside, "evil.yaml"), link);
    assert.throws(
      () => manager.startRecipe(ws, { recipePath: link }),
      deniedWith("RECIPE_PATH_NOT_ALLOWED"),
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EPERM") {
      throw error;
    }
  }
  assert.throws(
    () =>
      manager.startRecipe(ws, {
        recipePath: ".continue/recipes/hello.yaml",
        params: { "bad name;id": "x" },
      }),
    deniedWith("INVALID_REQUEST"),
  );
  // No recipe command configured: denied, never falls back to a shell.
  assert.throws(
    () =>
      new ShellRunManager().startRecipe(ws, {
        recipePath: ".continue/recipes/hello.yaml",
      }),
    deniedWith("INVALID_REQUEST"),
  );
});

test("panel argv tokenizer: quotes group, metacharacters stay literal", () => {
  assert.deepEqual(parseArgvInput('git commit -m "a; b" --short'), {
    executable: "git",
    args: ["commit", "-m", "a; b", "--short"],
  });
  assert.deepEqual(parseArgvInput("echo $(id) * a|b && x"), {
    executable: "echo",
    args: ["$(id)", "*", "a|b", "&&", "x"],
  });
  assert.deepEqual(parseArgvInput("echo 'it is' a\\ b \"\""), {
    executable: "echo",
    args: ["it is", "a b", ""],
  });
  assert.throws(() => parseArgvInput('echo "unterminated'));
  assert.throws(() => parseArgvInput("   "));
  assert.deepEqual(parseRecipeParams("a=1\n# note\nb = x=y\n"), {
    a: "1",
    b: "x=y",
  });
  assert.throws(() => parseRecipeParams("noequals"));
});
