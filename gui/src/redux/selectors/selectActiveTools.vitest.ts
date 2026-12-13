import { describe, expect, it } from "vitest";
import { BuiltInToolNames } from "core/tools/builtIn";
import { callMcpToolTool } from "core/tools/definitions/callMcpTool";
import { searchMcpToolsTool } from "core/tools/definitions/searchMcpTools";
import { selectActiveTools } from "./selectActiveTools";

const mcpTool = {
  type: "function" as const,
  function: { name: "github_create_pull_request" },
  displayTitle: "GitHub create_pull_request",
  readonly: false,
  uri: "mcp://github/create_pull_request",
  group: "GitHub",
};

function select(mode: string) {
  return selectActiveTools({
    session: { mode },
    config: {
      config: { tools: [mcpTool, searchMcpToolsTool, callMcpToolTool] },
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
  });

  it("keeps the discovery and guarded invocation tools available in Plan mode", () => {
    const names = select("plan").map((tool) => tool.function.name);
    expect(names).not.toContain("github_create_pull_request");
    expect(names).toContain(BuiltInToolNames.SearchMcpTools);
    expect(names).toContain(BuiltInToolNames.CallMcpTool);
  });
});
