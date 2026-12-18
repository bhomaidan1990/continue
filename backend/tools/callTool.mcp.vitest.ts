import { afterEach, describe, expect, it, vi } from "vitest";
import { MCPManagerSingleton } from "../context/mcp/MCPManagerSingleton";
import { callMcpToolTool } from "@continuedev/shared/tools/definitions/callMcpTool";
import { callTool, encodeMCPToolUri } from "./callTool";

describe("call_mcp_tool", () => {
  afterEach(() => vi.restoreAllMocks());

  it("resolves the selected server tool and forwards its arguments through the existing MCP call path", async () => {
    const callToolMock = vi.fn().mockResolvedValue({
      content: [{ type: "text", text: "MCP result" }],
      isError: false,
    });
    const connection = {
      status: "connected",
      options: { timeout: 12000 },
      tools: [{ name: "list_items" }],
      // Adapter contract (mcpAdapter.ts); schema validation and the
      // configured timeout are asserted at the SDK boundary in
      // mcpAdapter.vitest.ts.
      callTool: callToolMock,
    };
    vi.spyOn(
      MCPManagerSingleton.getInstance(),
      "getConnection",
    ).mockReturnValue(connection as any);

    const targetTool = {
      type: "function" as const,
      function: {
        name: "inventory_list_items",
        description: "List items",
        parameters: {
          type: "object",
          properties: { limit: { type: "number" } },
        },
      },
      displayTitle: "Inventory list_items",
      readonly: true,
      uri: encodeMCPToolUri("inventory", "list_items"),
      group: "Inventory",
    };
    const result = await callTool(
      callMcpToolTool,
      {
        id: "call-1",
        type: "function",
        function: {
          name: "call_mcp_tool",
          arguments: JSON.stringify({
            server_id: "inventory",
            tool_name: "list_items",
            arguments: { limit: 5 },
          }),
        },
      } as any,
      { tool: callMcpToolTool, config: { tools: [targetTool] } } as any,
    );

    expect(result.errorMessage).toBeUndefined();
    expect(result.contextItems[0].content).toBe("MCP result");
    expect(callToolMock).toHaveBeenCalledWith("list_items", { limit: 5 });
  });

  it("rejects non-object arguments instead of silently invoking the tool with an empty object", async () => {
    const result = await callTool(
      callMcpToolTool,
      {
        id: "call-invalid-args",
        type: "function",
        function: {
          name: "call_mcp_tool",
          arguments: JSON.stringify({
            server_id: "inventory",
            tool_name: "list_items",
            arguments: [],
          }),
        },
      } as any,
      { tool: callMcpToolTool, config: { tools: [] } } as any,
    );

    expect(result.errorMessage).toContain(
      "call_mcp_tool requires arguments to be a JSON object",
    );
  });

  it("fails closed when the requested server tool is no longer configured", async () => {
    const result = await callTool(
      callMcpToolTool,
      {
        id: "call-2",
        type: "function",
        function: {
          name: "call_mcp_tool",
          arguments: JSON.stringify({
            server_id: "inventory",
            tool_name: "deleted_tool",
            arguments: {},
          }),
        },
      } as any,
      { tool: callMcpToolTool, config: { tools: [] } } as any,
    );
    expect(result.errorMessage).toContain("no longer configured");
  });

  it("returns needed fields when required MCP arguments are missing", async () => {
    const connection = {
      status: "connected",
      options: { timeout: 12000 },
      tools: [
        {
          name: "inspect_artifact",
          inputSchema: {
            type: "object",
            required: ["path"],
            properties: { path: { type: "string" } },
          },
        },
      ],
      callTool: vi.fn(),
    };
    vi.spyOn(
      MCPManagerSingleton.getInstance(),
      "getConnection",
    ).mockReturnValue(connection as any);
    const targetTool = {
      type: "function" as const,
      function: { name: "rea_inspect", description: "Inspect", parameters: {} },
      displayTitle: "REA inspect",
      readonly: true,
      uri: encodeMCPToolUri("rea", "inspect_artifact"),
      group: "REA",
    };
    const result = await callTool(
      callMcpToolTool,
      {
        id: "call-3",
        type: "function",
        function: {
          name: "call_mcp_tool",
          arguments: JSON.stringify({
            server_id: "rea",
            tool_name: "inspect_artifact",
            arguments: {},
          }),
        },
      } as any,
      { tool: callMcpToolTool, config: { tools: [targetTool] } } as any,
    );
    expect(result.errorMessage).toContain("missing required: path");
    expect(result.errorMessage).toContain('"path":"string"');
    expect(connection.callTool).not.toHaveBeenCalled();
  });
});
