import type { MCPTool } from "core";
import { describe, expect, it } from "vitest";
import { toolDefinition } from "../../../redux/slices/uiSlice";
import { mcpToolPinningState } from "./mcpPinning";

const tool: MCPTool = {
  name: "echo",
  description: "Echo text",
  inputSchema: { type: "object", properties: { text: { type: "string" } } },
};

describe("mcpToolPinningState", () => {
  it("defaults to ask-first", () => {
    const result = mcpToolPinningState(
      "echo-server",
      "echo-server",
      tool,
      {},
      {},
    );
    expect(result.functionName).toBe("echo_server_echo");
    expect(result.state).toBe("ask-first");
  });

  it("shows pinned auto-approval when the definition matches", () => {
    const approved = {
      echo_server_echo: toolDefinition({
        function: {
          name: "echo_server_echo",
          description: tool.description,
          parameters: tool.inputSchema,
        },
      } as any),
    };
    const result = mcpToolPinningState(
      "echo-server",
      "echo-server",
      tool,
      { echo_server_echo: "allowedWithoutPermission" },
      approved,
    );
    expect(result.state).toBe("auto-approved-pinned");
  });

  it("shows stale auto-approval when the server changed the tool", () => {
    const result = mcpToolPinningState(
      "echo-server",
      "echo-server",
      tool,
      { echo_server_echo: "allowedWithoutPermission" },
      { echo_server_echo: "old-definition" },
    );
    expect(result.state).toBe("auto-approved-stale");
  });

  it("shows disabled tools", () => {
    const result = mcpToolPinningState(
      "echo-server",
      "echo-server",
      tool,
      { echo_server_echo: "disabled" },
      {},
    );
    expect(result.state).toBe("disabled");
  });
});
