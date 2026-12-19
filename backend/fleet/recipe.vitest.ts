import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import { describe, expect, it } from "vitest";

import {
  BUILTIN_FLEET_RECIPES,
  expandFleetRecipe,
  FleetRecipe,
  fleetRecipeWorkerConfigs,
  parseFleetRecipe,
  resolveFleetRecipeInputs,
} from "@continuedev/shared/fleet/recipe";
import { FleetService, WorkerRuntime } from "./fleetService";
import {
  discoverFleetRecipes,
  findFleetRecipe,
  fleetRecipeResolver,
} from "./recipes";

const review: FleetRecipe = {
  version: 1,
  name: "review",
  inputs: [{ name: "target", required: true }],
  tasks: [
    {
      id: "arch",
      title: "Architecture",
      profile: "reviewer",
      prompt: "Review architecture of {{target}}",
      budget: { maxSteps: 5 },
    },
    {
      id: "sec",
      title: "Security",
      profile: "reviewer",
      prompt: "Review security of {{target}}",
    },
    {
      id: "synth",
      title: "Synthesis",
      profile: "researcher",
      dependsOn: ["arch", "sec"],
      prompt: "Combine reports for {{target}}",
      expectedResult: "completed",
    },
  ],
};

const completed = (summary: string) => ({
  version: 1 as const,
  status: "completed" as const,
  summary,
  findings: [],
  evidence: [],
  artifacts: [],
  filesChanged: [],
  confidence: 1,
});

describe("fleet recipe schema and validation", () => {
  it("parses a valid recipe and rejects unknown fields", () => {
    expect(parseFleetRecipe(review).name).toBe("review");
    expect(() => parseFleetRecipe({ ...review, shell: "rm -rf /" })).toThrow(
      /shell/,
    );
    expect(() =>
      parseFleetRecipe({
        ...review,
        tasks: [{ id: "a", prompt: "x", profile: "root" }],
      }),
    ).toThrow(/profile/);
  });

  it("rejects duplicate ids, unknown dependencies and cycles", () => {
    expect(() =>
      parseFleetRecipe({
        version: 1,
        name: "dup",
        tasks: [
          { id: "a", prompt: "x" },
          { id: "a", prompt: "y" },
        ],
      }),
    ).toThrow(/Duplicate task id/);
    expect(() =>
      parseFleetRecipe({
        version: 1,
        name: "unknown-dep",
        tasks: [{ id: "a", prompt: "x", dependsOn: ["ghost"] }],
      }),
    ).toThrow(/unknown task/);
    expect(() =>
      parseFleetRecipe({
        version: 1,
        name: "cycle",
        tasks: [
          { id: "a", prompt: "x", dependsOn: ["b"] },
          { id: "b", prompt: "y", dependsOn: ["a"] },
        ],
      }),
    ).toThrow(/Dependency cycle/);
  });

  it("rejects profile capability escalation and oversized budgets", () => {
    expect(() =>
      parseFleetRecipe({
        version: 1,
        name: "escalate",
        tasks: [
          {
            id: "a",
            prompt: "x",
            profile: "researcher",
            capabilities: ["write"],
          },
        ],
      }),
    ).toThrow(/does not grant/);
    expect(() =>
      parseFleetRecipe({
        version: 1,
        name: "greedy",
        tasks: [{ id: "a", prompt: "x", budget: { maxSteps: 10000 } }],
      }),
    ).toThrow(/maxSteps/);
  });

  it("rejects execution fields on sub-recipe tasks and undeclared placeholders", () => {
    expect(() =>
      parseFleetRecipe({
        version: 1,
        name: "sub-fields",
        tasks: [{ id: "a", recipe: "inner", profile: "implementer" }],
      }),
    ).toThrow(/must not set: profile/);
    expect(() =>
      parseFleetRecipe({
        version: 1,
        name: "typo",
        tasks: [{ id: "a", prompt: "Review {{targte}}" }],
      }),
    ).toThrow(/undeclared input/);
  });

  it("resolves inputs with defaults and rejects missing or unknown", () => {
    const recipe: FleetRecipe = {
      version: 1,
      name: "inputs",
      inputs: [
        { name: "target", required: true },
        { name: "focus", default: "tests" },
      ],
      tasks: [{ id: "a", prompt: "{{target}} {{focus}}" }],
    };
    expect(resolveFleetRecipeInputs(recipe, { target: "src" })).toEqual({
      target: "src",
      focus: "tests",
    });
    expect(() => resolveFleetRecipeInputs(recipe, {})).toThrow(
      /requires input/,
    );
    expect(() =>
      resolveFleetRecipeInputs(recipe, { target: "src", nope: "x" }),
    ).toThrow(/no input/);
  });
});

describe("fleet recipe expansion", () => {
  it("expands sub-recipes with namespaced ids and wired dependencies", () => {
    const inner: FleetRecipe = {
      version: 1,
      name: "inner",
      inputs: [{ name: "topic", required: true }],
      tasks: [
        { id: "one", prompt: "One {{topic}}" },
        { id: "two", prompt: "Two {{topic}}", dependsOn: ["one"] },
      ],
    };
    const outer: FleetRecipe = {
      version: 1,
      name: "outer",
      inputs: [{ name: "target", required: true }],
      tasks: [
        { id: "prep", prompt: "Prep {{target}}" },
        {
          id: "deep",
          recipe: "inner",
          inputs: { topic: "{{target}}" },
          dependsOn: ["prep"],
        },
        { id: "final", prompt: "Final", dependsOn: ["deep"] },
      ],
    };
    const expanded = expandFleetRecipe(
      outer,
      (name) => (name === "inner" ? inner : undefined),
      { target: "src" },
    );
    expect(expanded.map((entry) => entry.id)).toEqual([
      "prep",
      "deep/one",
      "deep/two",
      "final",
    ]);
    const byId = new Map(expanded.map((entry) => [entry.id, entry]));
    expect(byId.get("deep/one")!.dependsOn).toEqual(["prep"]);
    expect(byId.get("deep/two")!.dependsOn).toEqual(["deep/one"]);
    expect(byId.get("final")!.dependsOn).toEqual(["deep/two"]);
    const configs = fleetRecipeWorkerConfigs(expanded);
    expect(configs[1].prompt).toBe("One src");
    expect(configs[3].dependsOn).toEqual(["deep/two"]);
  });

  it("rejects sub-recipe cycles, unknown recipes and deep nesting", () => {
    const selfRef: FleetRecipe = {
      version: 1,
      name: "self",
      tasks: [{ id: "again", recipe: "self" }],
    };
    expect(() => expandFleetRecipe(selfRef, () => selfRef, {})).toThrow(
      /Sub-recipe cycle/,
    );
    expect(() =>
      expandFleetRecipe(
        { version: 1, name: "x", tasks: [{ id: "a", recipe: "ghost" }] },
        () => undefined,
        {},
      ),
    ).toThrow(/unknown fleet recipe/);
    const chain = (name: string, next?: string): FleetRecipe => ({
      version: 1,
      name,
      tasks: next
        ? [{ id: "next", recipe: next }]
        : [{ id: "leaf", prompt: "leaf" }],
    });
    const recipes = new Map([
      ["l1", chain("l1", "l2")],
      ["l2", chain("l2", "l3")],
      ["l3", chain("l3", "l4")],
      ["l4", chain("l4", "l5")],
      ["l5", chain("l5")],
    ]);
    expect(() =>
      expandFleetRecipe(chain("l0", "l1"), (name) => recipes.get(name), {}),
    ).toThrow(/nesting deeper/);
  });
});

describe("fleet recipe discovery", () => {
  it("loads workspace and global recipes, reports errors, keeps builtin", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-recipe-"));
    try {
      const workspace = path.join(root, "ws");
      const globalDir = path.join(root, "global");
      fs.mkdirSync(path.join(workspace, ".continue", "fleet-recipes"), {
        recursive: true,
      });
      fs.mkdirSync(globalDir, { recursive: true });
      fs.writeFileSync(
        path.join(workspace, ".continue", "fleet-recipes", "review.yaml"),
        [
          "version: 1",
          "name: ws-review",
          "tasks:",
          "  - id: look",
          "    profile: researcher",
          "    prompt: Look at the workspace",
          "",
        ].join("\n"),
      );
      fs.writeFileSync(
        path.join(workspace, ".continue", "fleet-recipes", "broken.yaml"),
        "version: 1\nname: broken\ntasks: []\n",
      );
      fs.writeFileSync(
        path.join(globalDir, "global.yaml"),
        "version: 1\nname: global-one\ntasks:\n  - id: a\n    prompt: hi\n",
      );
      const result = discoverFleetRecipes({
        workspaceRoots: [workspace],
        globalDir,
      });
      expect(result.recipes.map((loaded) => loaded.recipe.name)).toEqual([
        "code-review",
        "global-one",
        "ws-review",
      ]);
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0].source).toBe("workspace");
      const found = findFleetRecipe(result, "ws-review", "workspace")!;
      expect(found.provenance.hash).toMatch(/^[a-f0-9]{64}$/);
      expect(fleetRecipeResolver(result)("code-review")).toBe(
        BUILTIN_FLEET_RECIPES[0],
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("fleet recipe launch", () => {
  it("creates a normal run, respects dependencies, records provenance", async () => {
    const fleet = new FleetService();
    const order: string[] = [];
    const runtime: WorkerRuntime = async (worker) => {
      order.push(worker.config.title);
      return {
        state: "completed",
        report: `done ${worker.config.title}`,
        result: completed(worker.config.title),
      };
    };
    const run = fleet.launchRecipe({
      recipe: review,
      provenance: { name: "review", version: 1, source: "workspace" },
      inputs: { target: "src/fleet" },
      resolveSubRecipe: () => undefined,
      runtime,
      signal: new AbortController().signal,
      parentSessionId: "session-1",
    });
    const records = await run.finished;
    expect(records.map((worker) => worker.state)).toEqual([
      "completed",
      "completed",
      "completed",
    ]);
    expect(order.at(-1)).toContain("Synthesis");
    expect(fleet.getRun(run.runId)?.recipe).toEqual({
      name: "review",
      version: 1,
      source: "workspace",
    });
    const synthesis = records.find((worker) =>
      worker.config.title.includes("Synthesis"),
    )!;
    expect(synthesis.config.prompt).toContain("src/fleet");
    expect(synthesis.config.expectedResult).toBe("completed");
    expect(synthesis.dependsOn).toHaveLength(2);
  });

  it("blocks dependents of a failed task with an explicit state", async () => {
    const fleet = new FleetService();
    const runtime: WorkerRuntime = async (worker) =>
      worker.config.title.includes("Architecture")
        ? { state: "failed", report: "boom" }
        : {
            state: "completed",
            report: "ok",
            result: completed("ok"),
          };
    const run = fleet.launchRecipe({
      recipe: review,
      provenance: { name: "review", version: 1, source: "builtin" },
      inputs: { target: "src" },
      resolveSubRecipe: () => undefined,
      runtime,
      signal: new AbortController().signal,
    });
    const records = await run.finished;
    const synthesis = records.find((worker) =>
      worker.config.title.includes("Synthesis"),
    )!;
    expect(synthesis.state).toBe("cancelled");
    expect(synthesis.outcome?.report).toContain("Prerequisite not completed");
  });

  it("fails a worker whose typed result misses the expected type", async () => {
    const fleet = new FleetService();
    const runtime: WorkerRuntime = async () => ({
      state: "blocked",
      report: "stuck",
      result: {
        version: 1 as const,
        status: "blocked" as const,
        summary: "stuck",
        blockers: ["missing input"],
        requiredActions: [],
        artifacts: [],
      },
    });
    const run = fleet.launchRecipe({
      recipe: {
        version: 1,
        name: "expect",
        tasks: [{ id: "a", prompt: "x", expectedResult: "completed" }],
      },
      provenance: { name: "expect", version: 1, source: "builtin" },
      resolveSubRecipe: () => undefined,
      runtime,
      signal: new AbortController().signal,
    });
    const [worker] = await run.finished;
    expect(worker.state).toBe("failed");
    expect(worker.outcome?.report).toContain("Expected result type");
  });

  it("rejects a resource kind mismatch before queueing", () => {
    const fleet = new FleetService();
    expect(() =>
      fleet.launchRecipe({
        recipe: {
          version: 1,
          name: "gpu",
          tasks: [{ id: "a", prompt: "x", resourceKind: "local-gpu" }],
        },
        provenance: { name: "gpu", version: 1, source: "builtin" },
        resolveSubRecipe: () => undefined,
        runtime: async () => ({ state: "completed", report: "" }),
        signal: new AbortController().signal,
        resourceFor: () => ({ poolId: "cloud:openai", kind: "cloud" }),
      }),
    ).toThrow(/requires a local-gpu/);
    expect(fleet.listRuns()).toHaveLength(0);
  });

  it("rejects missing required inputs before queueing", () => {
    const fleet = new FleetService();
    expect(() =>
      fleet.launchRecipe({
        recipe: review,
        provenance: { name: "review", version: 1, source: "builtin" },
        resolveSubRecipe: () => undefined,
        runtime: async () => ({ state: "completed", report: "" }),
        signal: new AbortController().signal,
      }),
    ).toThrow(/requires input/);
    expect(fleet.listRuns()).toHaveLength(0);
  });
});
