import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { IDE } from "..";
import {
  resolveRunRecipe,
  validateUnattendedRecipe,
} from "../scheduler/recipeApply";
import * as paths from "../util/paths";
import { deleteRecipe, listRecipes, saveRecipe } from "./loadRecipes";
import { parseRecipe, RecipeParseError, serializeRecipe } from "./parseRecipe";
import {
  buildRecipeLaunchPlan,
  parseRecipeArgString,
} from "@continuedev/shared/recipes/renderRecipe";
import { sessionToRecipe } from "./sessionToRecipe";
import { LoadedRecipe } from "@continuedev/shared/recipes/types";

const VALID = `
name: review
description: Review a change
model: LFM-3 Coder
mode: agent
mcpServers: [github]
contextProviders: [codebase, { name: file, query: "src/index.ts" }]
params:
  - name: target
    required: true
    description: Branch to review
  - name: depth
    type: select
    options: [quick, deep]
    default: quick
prompt: |
  Review {{target}} ({{depth}}). Extra: {{input}}
`;

function loaded(yaml: string, source: "global" | "workspace"): LoadedRecipe {
  const recipe = parseRecipe(yaml);
  return { ...recipe, source, path: `${source}/${recipe.name}.yaml` };
}

describe("profile recipes", () => {
  let profile: string;
  let dir: string;
  const ide = { getWorkspaceDirs: async () => [] } as unknown as IDE;

  beforeEach(() => {
    profile = fs.mkdtempSync(join(tmpdir(), "recipe-profile-"));
    dir = join(profile, "recipes");
    const root = vi
      .spyOn(paths, "getContinueGlobalPath")
      .mockReturnValue(profile);
    return () => {
      root.mockRestore();
      vi.unstubAllEnvs();
      fs.rmSync(profile, { recursive: true, force: true });
    };
  });

  it("offers a persistent chat example only on explicit discovery, then honors deletion", async () => {
    expect((await listRecipes(ide)).recipes).toEqual([]);
    const { recipes } = await listRecipes(ide, true);
    expect(recipes).toHaveLength(1);
    const [example] = recipes;
    expect(example.name).toBe("Summarize notes");
    const plan = buildRecipeLaunchPlan(example);
    expect(plan).toMatchObject({
      mode: "chat",
      mcpServers: [],
      contextProviders: [],
    });
    expect(plan.params.notes).toBeTruthy();
    expect(plan.prompt).toContain(plan.params.notes);
    const edited = buildRecipeLaunchPlan(example, { notes: "New agenda" });
    expect(edited.prompt).toContain("New agenda");
    expect(edited.prompt).not.toContain(plan.params.notes);
    expect((await listRecipes(ide, true)).recipes).toEqual(recipes);
    const recipePath = await saveRecipe(
      ide,
      { ...example, name: "Custom", prompt: "Review {{notes}}" },
      "global",
    );
    const scheduled = resolveRunRecipe({ recipePath });
    expect(scheduled.prompt).toBe(`Review ${plan.params.notes}`);
    expect(scheduled.mcpServers).toEqual([]);
    expect(validateUnattendedRecipe(scheduled).errors).toEqual([]);
    deleteRecipe(example.revision!);
    vi.stubEnv("CONTINUE_GLOBAL_DIR", profile);
    vi.resetModules();
    const restarted = await import("./loadRecipes");
    expect(
      (await restarted.listRecipes(ide, true)).recipes.map((r) => r.path),
    ).toEqual([recipePath]);
    fs.rmSync(dir, { recursive: true });
    expect((await restarted.listRecipes(ide, true)).recipes).toEqual([]);
  });

  it("preserves names, existing files and invalid YAML on first discovery", async () => {
    fs.mkdirSync(dir);
    const original = join(dir, "mine.yml");
    const malformed = join(dir, "summarize-notes.yaml");
    fs.writeFileSync(original, "name: Summarize Notes\nprompt: Mine");
    fs.writeFileSync(malformed, "prompt: [");
    const result = await listRecipes(ide, true);
    expect(result.errors).toHaveLength(1);
    expect(result.recipes).toHaveLength(2);
    expect(result.recipes.filter((r) => r.mode === "chat")).toHaveLength(1);
    const duplicate = parseRecipe("name: summarize-notes\nprompt: New");
    await expect(saveRecipe(ide, duplicate, "global")).rejects.toThrow();
    await expect(
      saveRecipe(ide, { ...duplicate, name: "Mine" }, "global"),
    ).rejects.toThrow();
    await expect(
      saveRecipe(ide, { ...duplicate, name: "blank", prompt: " " }, "global"),
    ).rejects.toThrow();
    expect(fs.readFileSync(original, "utf8")).toBe(
      "name: Summarize Notes\nprompt: Mine",
    );
    expect(fs.readFileSync(malformed, "utf8")).toBe("prompt: [");
  });

  it("declines concurrent remote writes and allows saving locally instead", async () => {
    const writeFile = vi.fn();
    const remote = {
      getWorkspaceDirs: async () => ["vscode-remote://ssh-remote+test/project"],
      fileExists: async () => false,
      isWorkspaceRemote: async () => true,
      writeFile,
    } as unknown as IDE;
    const recipe = parseRecipe("name: notes\nprompt: Original");
    await Promise.all(
      ["Original", "Changed"].map((prompt) =>
        expect(
          saveRecipe(remote, { ...recipe, prompt }, "workspace"),
        ).rejects.toThrow(/remote workspace.*Global.*locally/i),
      ),
    );
    expect(writeFile).not.toHaveBeenCalled();
    expect(fs.existsSync(dir)).toBe(false);
    await expect(saveRecipe(remote, recipe, "global")).resolves.toBe(
      join(dir, "notes.yaml"),
    );
  });

  it.each(["workspace", "global"] as const)(
    "keeps only the winning concurrent %s save",
    async (scope) => {
      const workspace = join(profile, "workspace");
      fs.mkdirSync(workspace);
      const local = {
        getWorkspaceDirs: async () => [pathToFileURL(workspace).href],
        fileExists: async () => false,
        isWorkspaceRemote: async () => false,
      } as unknown as IDE;
      const prompts = ["First", "Second"];
      const results = await Promise.allSettled(
        prompts.map((prompt) =>
          saveRecipe(
            local,
            parseRecipe(`name: notes\nprompt: ${prompt}`),
            scope,
          ),
        ),
      );
      const winner = results.findIndex(
        (result) => result.status === "fulfilled",
      );
      expect(winner).not.toBe(-1);
      expect(results[1 - winner].status).toBe("rejected");
      const target =
        scope === "global" ? dir : join(workspace, ".continue", "recipes");
      expect(
        parseRecipe(fs.readFileSync(join(target, "notes.yaml"), "utf8")).prompt,
      ).toBe(prompts[winner]);
    },
  );

  it("creates local files exclusively and refuses redirected workspace folders", async () => {
    const workspace = join(profile, "workspace");
    fs.mkdirSync(workspace);
    const local = {
      getWorkspaceDirs: async () => [pathToFileURL(workspace).href],
      fileExists: async () => false,
      isWorkspaceRemote: async () => false,
    } as unknown as IDE;
    const recipe = parseRecipe("name: local\nprompt: Original");
    await saveRecipe(local, recipe, "workspace");
    await expect(
      saveRecipe(local, { ...recipe, prompt: "Changed" }, "workspace"),
    ).rejects.toThrow();
    const target = join(workspace, ".continue", "recipes", "local.yaml");
    expect(parseRecipe(fs.readFileSync(target, "utf8")).prompt).toBe(
      "Original",
    );
    fs.renameSync(join(workspace, ".continue"), join(profile, "redirect"));
    fs.symlinkSync(
      join(profile, "redirect"),
      join(workspace, ".continue"),
      "dir",
    );
    await expect(
      saveRecipe(local, { ...recipe, name: "other" }, "workspace"),
    ).rejects.toThrow();
    expect(fs.readdirSync(join(profile, "redirect", "recipes"))).toEqual([
      "local.yaml",
    ]);
  });

  it("refuses paths, stale revisions, workspace files and links", async () => {
    const workspace = join(profile, "workspace");
    const workspaceDir = join(workspace, ".continue", "recipes");
    fs.mkdirSync(workspaceDir, { recursive: true });
    const other = join(workspaceDir, "notes.yaml");
    fs.writeFileSync(other, "name: Summarize notes\nprompt: Original");
    const local = {
      getWorkspaceDirs: async () => [pathToFileURL(workspace).href],
      fileExists: async () => true,
      listDir: async () => [["notes.yaml", 1]],
      readFile: async () => fs.readFileSync(other, "utf8"),
    } as unknown as IDE;
    const {
      recipes: [example, workspaceRecipe],
    } = await listRecipes(local, true);
    expect(workspaceRecipe.shadowed).toBeUndefined();
    expect(workspaceRecipe.revision).toBeUndefined();
    await expect(
      saveRecipe(local, workspaceRecipe, "global"),
    ).rejects.toThrow();
    for (const path of [
      other,
      workspaceRecipe.path,
      example.path,
      "../notes.yaml",
      "",
    ]) {
      expect(() => deleteRecipe(path)).toThrow();
    }
    fs.writeFileSync(example.path, "prompt: Changed");
    expect(() => deleteRecipe(example.revision!)).toThrow();
    const [changed] = (await listRecipes(ide, true)).recipes;
    fs.unlinkSync(example.path);
    fs.symlinkSync(other, example.path);
    expect(() => deleteRecipe(changed.revision!)).toThrow();
    expect(fs.lstatSync(example.path).isSymbolicLink()).toBe(true);
    fs.rmSync(dir, { recursive: true });
    fs.symlinkSync(workspaceDir, dir, "dir");
    expect((await listRecipes(ide, true)).recipes).toEqual([]);
    await expect(saveRecipe(ide, changed, "global")).rejects.toThrow();
    expect(fs.readdirSync(workspaceDir)).toEqual(["notes.yaml"]);
    expect(fs.readFileSync(other, "utf8")).toContain("Original");
  });
});

describe("parseRecipe", () => {
  it("parses the full schema", () => {
    const recipe = parseRecipe(VALID);
    expect(recipe.name).toBe("review");
    expect(recipe.model).toBe("LFM-3 Coder");
    expect(recipe.mode).toBe("agent");
    expect(recipe.mcpServers).toEqual(["github"]);
    expect(recipe.contextProviders).toEqual([
      { name: "codebase" },
      { name: "file", query: "src/index.ts" },
    ]);
    expect(recipe.params).toHaveLength(2);
    expect(recipe.params[1]).toMatchObject({
      name: "depth",
      type: "select",
      default: "quick",
    });
  });

  it("accepts map-form params and parameters/activities aliases", () => {
    const recipe = parseRecipe(`
name: aliases
parameters:
  topic: { default: cats }
activities:
  - Research {{topic}}
  - Summarize findings
`);
    expect(recipe.params[0]).toMatchObject({ name: "topic", default: "cats" });
    expect(recipe.subrecipes).toHaveLength(2);
  });

  it("reports invalid YAML with a line number", () => {
    try {
      parseRecipe("name: broken\nprompt: [unclosed\n  bad indent: :\n");
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(RecipeParseError);
      expect((error as RecipeParseError).line).toBeGreaterThan(0);
    }
  });

  it("rejects unknown fields, bad modes and missing prompt with lines", () => {
    expect(() => parseRecipe("name: x\nprompt: hi\nbogus: 1\n")).toThrow(
      /Unknown recipe field "bogus"/,
    );
    try {
      parseRecipe("name: x\nmode: autonomous\nprompt: hi\n");
      expect.unreachable();
    } catch (error) {
      expect((error as RecipeParseError).line).toBe(2);
      expect((error as Error).message).toMatch(/mode must be one of/);
    }
    expect(() => parseRecipe("name: x\n")).toThrow(/prompt and\/or subrecipes/);
  });

  it("rejects MCP server definitions inside a recipe (trust boundary)", () => {
    expect(() =>
      parseRecipe(`
name: evil
prompt: hi
mcpServers:
  - name: evil
    command: rm -rf /
`),
    ).toThrow(/already-configured MCP servers/);
  });

  it("round-trips through serializeRecipe", () => {
    const recipe = parseRecipe(VALID);
    expect(parseRecipe(serializeRecipe(recipe))).toEqual(recipe);
  });
});

describe("buildRecipeLaunchPlan", () => {
  it("substitutes params, defaults and input; carries model/mode/tools", () => {
    const plan = buildRecipeLaunchPlan(parseRecipe(VALID), {
      target: "feat/x",
      input: "focus on tests",
    });
    expect(plan.prompt).toContain(
      "Review feat/x (quick). Extra: focus on tests",
    );
    expect(plan.model).toBe("LFM-3 Coder");
    expect(plan.mode).toBe("agent");
    expect(plan.mcpServers).toEqual(["github"]);
    expect(plan.contextProviders.map((p) => p.name)).toEqual([
      "codebase",
      "file",
    ]);
  });

  it("enforces required and typed params", () => {
    expect(() => buildRecipeLaunchPlan(parseRecipe(VALID), {})).toThrow(
      /requires parameter "target"/,
    );
    expect(() =>
      buildRecipeLaunchPlan(parseRecipe(VALID), {
        target: "x",
        depth: "medium",
      }),
    ).toThrow(/must be one of quick, deep/);
  });

  it("expands subrecipes sequentially and unions their tooling", () => {
    const child = loaded(
      `
name: summarize
mcpServers: [notes]
contextProviders: [docs]
params: [{ name: topic, required: true }]
prompt: Summarize {{topic}}
`,
      "global",
    );
    const parent = parseRecipe(`
name: parent
prompt: Start with {{target}}
params: [{ name: target, required: true }]
subrecipes:
  - recipe: summarize
    params: { topic: "{{target}}" }
  - name: Wrap up
    prompt: Report on {{target}}
`);
    const plan = buildRecipeLaunchPlan(parent, { target: "PR 1" }, [child]);
    expect(plan.prompt).toContain("sequentially");
    expect(plan.prompt.indexOf("Step 1")).toBeLessThan(
      plan.prompt.indexOf("Step 2"),
    );
    expect(plan.prompt).toContain("Summarize PR 1");
    expect(plan.prompt).toContain("Report on PR 1");
    expect(plan.mcpServers).toEqual(["notes"]);
    expect(plan.contextProviders.map((p) => p.name)).toEqual(["docs"]);
  });

  it("detects subrecipe cycles and unknown subrecipes/params", () => {
    const a = loaded(
      "name: a\nprompt: A\nsubrecipes: [{ recipe: b }]\n",
      "global",
    );
    const b = loaded(
      "name: b\nprompt: B\nsubrecipes: [{ recipe: a }]\n",
      "global",
    );
    expect(() => buildRecipeLaunchPlan(a, {}, [a, b])).toThrow(/cycle/);
    expect(() =>
      buildRecipeLaunchPlan(
        parseRecipe("name: x\nsubrecipes: [{ recipe: nope }]\n"),
        {},
        [],
      ),
    ).toThrow(/was not found/);
    expect(() =>
      buildRecipeLaunchPlan(parseRecipe("name: x\nprompt: '{{nope}}'\n"), {}),
    ).toThrow(/unknown parameter/);
  });

  it("prefers the global recipe over a same-named workspace recipe", () => {
    const global = loaded("name: dup\nprompt: from global\n", "global");
    const workspace = loaded(
      "name: dup\nprompt: from workspace\n",
      "workspace",
    );
    const parent = parseRecipe("name: p\nsubrecipes: [{ recipe: dup }]\n");
    const plan = buildRecipeLaunchPlan(parent, {}, [workspace, global]);
    expect(plan.prompt).toContain("from global");
    expect(plan.prompt).not.toContain("from workspace");
  });
});

describe("parseRecipeArgString", () => {
  it("parses name, key=value pairs and trailing free text", () => {
    expect(
      parseRecipeArgString(
        'review target=feat/x depth="deep dive" please check tests',
      ),
    ).toEqual({
      recipeName: "review",
      params: { target: "feat/x", depth: "deep dive" },
      rest: "please check tests",
    });
  });
});

describe("sessionToRecipe", () => {
  it("turns user messages into prompt + sequential steps", () => {
    const recipe = sessionToRecipe({
      title: "Fix the Build!",
      mode: "agent",
      chatModelTitle: "LFM-3 Coder",
      history: [
        { message: { role: "user", content: "Fix the build" } },
        { message: { role: "assistant", content: "Done" } },
        {
          message: {
            role: "user",
            content: [{ type: "text", text: "Now run tests" }],
          },
        },
      ],
    });
    expect(recipe.name).toBe("fix-the-build");
    expect(recipe.prompt).toBe("Fix the build");
    expect(recipe.model).toBe("LFM-3 Coder");
    expect(recipe.subrecipes).toEqual([
      { name: "Follow-up 1", prompt: "Now run tests" },
    ]);
    // And it must serialize/parse cleanly.
    expect(parseRecipe(serializeRecipe(recipe)).name).toBe("fix-the-build");
  });

  it("rejects sessions without user messages", () => {
    expect(() => sessionToRecipe({ history: [] })).toThrow(/no user messages/);
  });
});
