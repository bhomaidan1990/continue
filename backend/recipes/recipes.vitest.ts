import { describe, expect, it } from "vitest";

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
