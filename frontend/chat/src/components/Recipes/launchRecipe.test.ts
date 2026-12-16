import { BrowserSerializedContinueConfig } from "@continuedev/shared";
import type { RecipeLaunchPlan } from "@continuedev/shared/recipes/types";
import { describe, expect, it } from "vitest";
import { EMPTY_CONFIG } from "../../redux/slices/configSlice";
import { buildRecipeEditorState, validateRecipeLaunch } from "./launchRecipe";

const config: BrowserSerializedContinueConfig = {
  ...EMPTY_CONFIG,
  modelsByRole: {
    ...EMPTY_CONFIG.modelsByRole,
    chat: [{ title: "LFM-3 Coder", model: "lfm3-coder" } as any],
  },
  mcpServerStatuses: [
    { id: "github-id", name: "github", status: "connected" } as any,
    { id: "notes-id", name: "notes", status: "not-connected" } as any,
  ],
  contextProviders: [{ title: "codebase", displayTitle: "Codebase" } as any],
};

function plan(overrides: Partial<RecipeLaunchPlan>): RecipeLaunchPlan {
  return {
    recipeName: "review",
    prompt: "Review it",
    contextProviders: [],
    params: {},
    warnings: [],
    ...overrides,
  };
}

describe("validateRecipeLaunch", () => {
  it("accepts configured model (by id), connected MCP and provider", () => {
    expect(
      validateRecipeLaunch(
        plan({
          model: "lfm3-coder",
          mcpServers: ["github"],
          contextProviders: [{ name: "Codebase" }],
        }),
        config,
      ),
    ).toEqual([]);
  });

  it("fails closed for unknown model, MCP server and provider", () => {
    const errors = validateRecipeLaunch(
      plan({
        model: "nope",
        mcpServers: ["missing", "notes"],
        contextProviders: [{ name: "missing" }],
      }),
      config,
    );
    expect(errors).toHaveLength(4);
    expect(errors.join("\n")).toMatch(/not a configured chat model/);
    expect(errors.join("\n")).toMatch(/recipes cannot define MCP servers/);
    expect(errors.join("\n")).toMatch(/not connected/);
    expect(errors.join("\n")).toMatch(/context provider/);
  });
});

describe("buildRecipeEditorState", () => {
  it("emits context-provider mentions then prompt paragraphs", () => {
    const state = buildRecipeEditorState(
      plan({
        prompt: "Line one\nLine two",
        contextProviders: [{ name: "Codebase", query: "auth" }],
      }),
      config,
    );
    expect(state.content?.[0].content?.[0]).toMatchObject({
      type: "mention",
      attrs: { id: "codebase", itemType: "contextProvider", query: "auth" },
    });
    expect(state.content?.[1].content?.[0].text).toBe("Line one");
    expect(state.content?.[2].content?.[0].text).toBe("Line two");
  });
});
