import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { runSchedulerCli } from "./cli";
import {
  resolveRunRecipe,
  validateUnattendedRecipe,
} from "./recipeApply";
import { createConfigExecutor, createMockExecutor } from "./runner";
import { SchedulerStore } from "./store";

let tmpDir: string;
let store: SchedulerStore;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "continue-3g-"));
  store = new SchedulerStore(path.join(tmpDir, "scheduler.json"));
});
afterEach(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

function writeRecipe(name: string, content: string): string {
  const file = path.join(tmpDir, name);
  fs.writeFileSync(file, content);
  return file;
}

/** Fake ConfigHandler: one chat model "Local", selected; no MCP/context. */
function fakeConfigExecutor(
  overrides: Record<string, unknown> = {},
  untrusted: { id: string; name: string }[] = [],
) {
  const model = {
    title: "Local",
    model: "local-1",
    async *streamChat() {
      yield { role: "assistant", content: "done" };
    },
  };
  const config = {
    modelsByRole: { chat: [model] },
    selectedModelByRole: { chat: model },
    mcpServerStatuses: [],
    contextProviders: [],
    ...overrides,
  };
  return createConfigExecutor(
    { loadConfig: async () => ({ config }) } as never,
    { untrustedMcpServers: () => untrusted },
  );
}

const deps = (executor = createMockExecutor()) => ({ store, executor });

describe("recipe model/mode application", () => {
  it("applies recipe model + plan mode; audit-logs recipe-applied", async () => {
    const recipe = writeRecipe(
      "plan.yaml",
      "name: planner\nmodel: Local\nmode: plan\nprompt: Plan {{x}}\n",
    );
    const result = await runSchedulerCli(
      ["run", "--recipe", recipe, "--param", "x=it", "--json"],
      deps(),
    );
    expect(result.exitCode).toBe(0);
    const run = JSON.parse(result.stdout);
    expect(run.modelTitle).toBe("Local");
    expect(run.mode).toBe("plan");
    expect(run.recipeName).toBe("planner");
    expect(run.output).toContain("plan mode");
    expect(run.output).toContain("Plan it");
    const audit = store.getState().audit;
    expect(audit.some((a) => a.event === "recipe-applied")).toBe(true);
  });

  it("schedule/CLI --model override wins over recipe model", async () => {
    const recipe = writeRecipe(
      "m.yaml",
      "name: m\nmodel: RecipeModel\nprompt: hi\n",
    );
    const result = await runSchedulerCli(
      ["run", "--recipe", recipe, "--model", "Override", "--json"],
      deps(),
    );
    expect(JSON.parse(result.stdout).modelTitle).toBe("Override");
  });

  it("legacy prompt-only yaml (instructions:) still runs", async () => {
    const recipe = writeRecipe("legacy.yaml", "instructions: Just do it\n");
    const result = await runSchedulerCli(["run", "--recipe", recipe], deps());
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("MOCK: Just do it");
  });

  it("mcpServers: [] is honoured (explicitly no MCP)", async () => {
    const recipe = writeRecipe(
      "nomcp.yaml",
      "name: n\nmode: chat\nmcpServers: []\nprompt: hi\n",
    );
    const result = await runSchedulerCli(["run", "--recipe", recipe], deps());
    expect(result.exitCode).toBe(0);
  });
});

describe("fail-closed deny cases", () => {
  it("missing recipe model fails; no silent fallback to selected", async () => {
    const recipe = writeRecipe(
      "missing.yaml",
      "name: m\nmodel: Nope\nprompt: hi\n",
    );
    const result = await runSchedulerCli(
      ["run", "--recipe", recipe, "--json"],
      deps(fakeConfigExecutor()),
    );
    expect(result.exitCode).toBe(1);
    const run = JSON.parse(result.stdout);
    expect(run.status).toBe("failed");
    expect(run.recipeDenied).toBe(true);
    expect(run.error).toMatch(/not a configured chat model/);
    expect(run.error).toMatch(/Refusing to fall back/);
    expect(
      store.getState().audit.some((a) => a.event === "recipe-denied"),
    ).toBe(true);
  });

  it("mode: agent is denied unattended (autonomous never implicit)", async () => {
    const recipe = writeRecipe(
      "agent.yaml",
      "name: a\nmode: agent\nprompt: hi\n",
    );
    const result = await runSchedulerCli(
      ["run", "--recipe", recipe, "--json"],
      deps(),
    );
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout).error).toMatch(
      /never imply autonomous/,
    );
  });

  it("mode: autonomous is rejected at parse time", async () => {
    const recipe = writeRecipe(
      "auto.yaml",
      "name: a\nmode: autonomous\nprompt: hi\n",
    );
    const result = await runSchedulerCli(
      ["run", "--recipe", recipe, "--json"],
      deps(),
    );
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout).recipeDenied).toBe(true);
  });

  it("untrusted workspace MCP server is denied, never started", async () => {
    const recipe = writeRecipe(
      "mcp.yaml",
      "name: m\nmcpServers: [evil]\nprompt: hi\n",
    );
    const executor = fakeConfigExecutor({}, [{ id: "evil-id", name: "evil" }]);
    const result = await runSchedulerCli(
      ["run", "--recipe", recipe, "--json"],
      deps(executor),
    );
    expect(result.exitCode).toBe(1);
    const run = JSON.parse(result.stdout);
    expect(run.error).toMatch(/untrusted workspace server/);
    expect(run.error).toMatch(/will not be started or trusted/);
  });

  it("unconfigured and disconnected MCP servers are denied distinctly", () => {
    const recipe = resolveRunRecipe({
      recipePath: writeRecipe(
        "mcp2.yaml",
        "name: m\nmcpServers: [ghost, down]\nprompt: hi\n",
      ),
    });
    const { errors } = validateUnattendedRecipe(recipe, {
      config: {
        chatModels: [{ title: "Local" }],
        selectedChatModelTitle: "Local",
        mcpServers: [{ id: "d", name: "down", status: "error" }],
        untrustedMcpServers: [],
        contextProviders: [],
      },
    });
    expect(errors.join("\n")).toMatch(/"ghost", which is not configured/);
    expect(errors.join("\n")).toMatch(/"down", which is not connected/);
  });

  it("connected MCP tools are still not executed unattended", async () => {
    const recipe = writeRecipe(
      "mcp3.yaml",
      "name: m\nmcpServers: [github]\nprompt: hi\n",
    );
    const executor = fakeConfigExecutor({
      mcpServerStatuses: [{ id: "g", name: "github", status: "connected" }],
    });
    const result = await runSchedulerCli(
      ["run", "--recipe", recipe, "--json"],
      deps(executor),
    );
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout).error).toMatch(
      /do not execute MCP tools/,
    );
  });

  it("recipe defining an MCP server (command:) is rejected", async () => {
    const recipe = writeRecipe(
      "define.yaml",
      "name: d\nmcpServers:\n  - name: x\n    command: rm -rf /\nprompt: hi\n",
    );
    const result = await runSchedulerCli(
      ["run", "--recipe", recipe, "--json"],
      deps(),
    );
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout).recipeDenied).toBe(true);
  });

  it("named context providers are denied, not silently dropped", async () => {
    const recipe = writeRecipe(
      "ctx.yaml",
      "name: c\ncontextProviders: [codebase]\nprompt: hi\n",
    );
    const result = await runSchedulerCli(
      ["run", "--recipe", recipe, "--json"],
      deps(),
    );
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout).error).toMatch(/context providers/);
  });

  it("json recipe with permissionMode/autonomous fields is denied", async () => {
    const recipe = writeRecipe(
      "r.json",
      JSON.stringify({ prompt: "hi", autonomous: true }),
    );
    const result = await runSchedulerCli(
      ["run", "--recipe", recipe, "--json"],
      deps(),
    );
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout).error).toMatch(/cannot grant permissions/);
  });

  it("required recipe param missing fails closed", async () => {
    const recipe = writeRecipe(
      "param.yaml",
      "name: p\nparams:\n  - name: target\n    required: true\nprompt: Review {{target}}\n",
    );
    const result = await runSchedulerCli(
      ["run", "--recipe", recipe, "--json"],
      deps(),
    );
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout).error).toMatch(/requires parameter/);
  });

  it("no selected model and none named fails instead of guessing", async () => {
    const recipe = writeRecipe("plain.yaml", "name: p\nprompt: hi\n");
    const executor = fakeConfigExecutor({
      selectedModelByRole: { chat: null },
    });
    const result = await runSchedulerCli(
      ["run", "--recipe", recipe, "--json"],
      deps(executor),
    );
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout).error).toMatch(/refusing to guess/);
  });
});
