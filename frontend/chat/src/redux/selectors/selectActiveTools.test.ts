import { describe, expect, it } from "vitest";
import { BuiltInToolNames } from "@continuedev/shared/tools/builtIn";
import { callMcpToolTool } from "@continuedev/shared/tools/definitions/callMcpTool";
import { createPlanTool } from "@continuedev/shared/tools/definitions/createPlan";
import { updatePlanTool } from "@continuedev/shared/tools/definitions/updatePlan";
import { searchMcpToolsTool } from "@continuedev/shared/tools/definitions/searchMcpTools";
import { takeScreenshotTool } from "@continuedev/shared/tools/definitions/takeScreenshot";

import { selectActiveTools } from "./selectActiveTools";

const terminalTool = {
  type: "function" as const,
  function: { name: BuiltInToolNames.RunTerminalCommand },
  displayTitle: "Run Terminal Command",
  readonly: true,
  group: "Built-in",
};

const mcpTool = {
  type: "function" as const,
  function: { name: "github_create_pull_request" },
  displayTitle: "GitHub create_pull_request",
  readonly: false,
  uri: "mcp://github/create_pull_request",
  group: "GitHub",
};

const customWriteTool = {
  type: "function" as const,
  function: { name: "custom_write" },
  displayTitle: "Custom Write",
  readonly: false,
  group: "Custom",
};

const customReadTool = {
  type: "function" as const,
  function: { name: "custom_read" },
  displayTitle: "Custom Read",
  readonly: true,
  group: "Custom",
};

const existingPlan = {
  id: "plan-1",
  title: "Test plan",
  objective: "Test objective",
  summary: "Test summary",
  tasks: [],
};

function select(
  mode: string,
  withPlan = true,
  images = true,
  extraTools: any[] = [],
) {
  return selectActiveTools({
    session: { mode, plan: withPlan ? existingPlan : undefined },
    config: {
      config: {
        tools: [
          mcpTool,
          searchMcpToolsTool,
          callMcpToolTool,
          createPlanTool,
          updatePlanTool,
          terminalTool,
          customWriteTool,
          customReadTool,
          takeScreenshotTool,
          ...extraTools,
        ],
        selectedModelByRole: {
          chat: {
            title: "Local model",
            provider: "ollama",
            model: "qwen3",
            capabilities: { uploadImage: images },
          },
        },
      },
    },
    ui: { toolSettings: {}, toolGroupSettings: {} },
  } as any);
}

describe("selectActiveTools with MCP discovery", () => {
  it("does not send the full MCP catalogue to the model", () => {
    const names = select("agent").map((tool) => tool.function.name);
    expect(names).not.toContain("github_create_pull_request");
    expect(names).toContain(BuiltInToolNames.SearchMcpTools);
    expect(names).toContain(BuiltInToolNames.CallMcpTool);
    expect(names).toContain(BuiltInToolNames.RunTerminalCommand);
    expect(names).toContain(BuiltInToolNames.UpdatePlan);
    expect(names).not.toContain(BuiltInToolNames.CreatePlan);
  });

  it("model payload excludes a 288-tool MCP catalogue (REA-sized)", () => {
    // Regression test for PR #83 review P1: registering every MCP tool
    // in config.tools must not leak their schemas into the per-turn
    // payload; only search_mcp_tools/call_mcp_tool represent MCP.
    const catalogue = Array.from({ length: 288 }, (_, i) => ({
      type: "function" as const,
      function: {
        name: `rea_inspect_artifact_${i}`,
        description: "Reverse-engineer artifact ".repeat(50),
        parameters: {
          type: "object",
          properties: Object.fromEntries(
            Array.from({ length: 40 }, (_, j) => [
              `arg_${j}`,
              { type: "object", description: "nested ".repeat(100) },
            ]),
          ),
        },
      },
      displayTitle: `REA inspect_artifact_${i}`,
      readonly: false,
      uri: `mcp://rea/inspect_artifact_${i}`,
      group: "REA",
    }));
    const active = select("agent", true, true, catalogue);
    const names = active.map((tool) => tool.function.name);
    expect(names).toContain(BuiltInToolNames.SearchMcpTools);
    expect(names).toContain(BuiltInToolNames.CallMcpTool);
    expect(names.some((name) => name.startsWith("rea_"))).toBe(false);
    expect(active.some((tool) => tool.uri?.startsWith("mcp://"))).toBe(false);
    const payload = JSON.stringify(active);
    expect(payload).not.toContain("rea_inspect_artifact_287");
    expect(payload.length).toBeLessThan(60_000);
  });

  it("does not expose plan progress controls before a plan exists", () => {
    const names = select("agent", false).map((tool) => tool.function.name);
    expect(names).not.toContain(BuiltInToolNames.UpdatePlan);
  });

  it("exposes only explicitly read-only custom tools in Plan mode", () => {
    const names = select("plan").map((tool) => tool.function.name);
    expect(names).toContain("custom_read");
    expect(names).not.toContain("custom_write");
  });

  it("exposes plan controls but never MCP invocation in Plan mode", () => {
    const names = select("plan").map((tool) => tool.function.name);
    expect(names).not.toContain("github_create_pull_request");
    expect(names).not.toContain(BuiltInToolNames.SearchMcpTools);
    expect(names).not.toContain(BuiltInToolNames.CallMcpTool);
    expect(names).not.toContain(BuiltInToolNames.RunTerminalCommand);
    expect(names).toContain(BuiltInToolNames.CreatePlan);
    expect(names).toContain(BuiltInToolNames.UpdatePlan);
  });

  it("offers screen capture only to models that accept images", () => {
    const names = (images: boolean) =>
      select("agent", true, images).map((tool) => tool.function.name);
    expect(names(true)).toContain(BuiltInToolNames.TakeScreenshot);
    expect(names(false)).not.toContain(BuiltInToolNames.TakeScreenshot);
  });
});
