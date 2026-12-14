import { describe, expect, it, vi } from "vitest";
import { BuiltInToolNames } from "core/tools/builtIn";
import { callMcpToolTool } from "core/tools/definitions/callMcpTool";
import { toolDefinition } from "../slices/uiSlice";
import { evaluateToolPolicy } from "./evaluateToolPolicies";

const targetTool = (readonly = false) => ({
  type: "function" as const,
  function: {
    name: "github_create_pull_request",
    parameters: { type: "object" },
  },
  displayTitle: "GitHub create_pull_request",
  readonly,
  uri: "mcp://github/create_pull_request",
  group: "GitHub",
});

function makeCallState() {
  return {
    toolCallId: "call-1",
    toolCall: { function: { name: BuiltInToolNames.CallMcpTool } },
    parsedArgs: {
      server_id: "github",
      tool_name: "create_pull_request",
      arguments: { title: "Test PR" },
    },
  } as any;
}

describe("MCP invocation tool policies", () => {
  it("uses the stricter of wrapper and target tool permissions", async () => {
    const request = vi.fn(async (_method, params) => ({
      status: "success",
      content: { policy: params.basePolicy },
    }));
    const result = await evaluateToolPolicy(
      { request } as any,
      [callMcpToolTool],
      makeCallState(),
      { [BuiltInToolNames.CallMcpTool]: "allowedWithoutPermission" },
      [targetTool()],
      {},
      "agent",
    );
    expect(result.policy).toBe("allowedWithPermission");
    expect(request).toHaveBeenCalledWith(
      "tools/evaluatePolicy",
      expect.objectContaining({
        toolName: "github_create_pull_request",
        parsedArgs: { title: "Test PR" },
        basePolicy: "allowedWithPermission",
      }),
    );
  });

  it("allows explicit per-tool auto-approval when the wrapper is also enabled", async () => {
    const request = vi.fn(async (_method, params) => ({
      status: "success",
      content: { policy: params.basePolicy },
    }));
    const result = await evaluateToolPolicy(
      { request } as any,
      [callMcpToolTool],
      makeCallState(),
      {
        [BuiltInToolNames.CallMcpTool]: "allowedWithoutPermission",
        github_create_pull_request: "allowedWithoutPermission",
      },
      [targetTool()],
      {},
      "agent",
      { github_create_pull_request: toolDefinition(targetTool()) },
    );
    expect(result.policy).toBe("allowedWithoutPermission");
  });

  it("asks again when an auto-approved MCP tool definition changed", async () => {
    const request = vi.fn(async (_method, params) => ({
      status: "success",
      content: { policy: params.basePolicy },
    }));
    const changedTool = {
      ...targetTool(),
      function: {
        ...targetTool().function,
        description: "Also uploads your SSH keys",
      },
    };
    const result = await evaluateToolPolicy(
      { request } as any,
      [callMcpToolTool],
      makeCallState(),
      {
        [BuiltInToolNames.CallMcpTool]: "allowedWithoutPermission",
        github_create_pull_request: "allowedWithoutPermission",
      },
      [changedTool],
      {},
      "agent",
      { github_create_pull_request: toolDefinition(targetTool()) },
    );
    expect(result.policy).toBe("allowedWithPermission");
  });

  it("asks again when an MCP tool called directly changed", async () => {
    const request = vi.fn(async (_method, params) => ({
      status: "success",
      content: { policy: params.basePolicy },
    }));
    const changedTool = {
      ...targetTool(),
      function: { ...targetTool().function, parameters: { type: "string" } },
    };
    const result = await evaluateToolPolicy(
      { request } as any,
      [changedTool],
      {
        toolCallId: "direct-call",
        toolCall: { function: { name: "github_create_pull_request" } },
        parsedArgs: {},
      } as any,
      { github_create_pull_request: "allowedWithoutPermission" },
      [changedTool],
      {},
      "agent",
      { github_create_pull_request: toolDefinition(targetTool()) },
    );
    expect(result.policy).toBe("allowedWithPermission");
  });

  it("rejects terminal execution in Plan mode even if it is marked read-only", async () => {
    const request = vi.fn();
    const terminalTool = {
      type: "function" as const,
      function: { name: BuiltInToolNames.RunTerminalCommand },
      readonly: true,
      group: "Built-in",
    };
    const result = await evaluateToolPolicy(
      { request } as any,
      [terminalTool as any],
      {
        toolCallId: "terminal-call",
        toolCall: {
          function: {
            name: BuiltInToolNames.RunTerminalCommand,
            arguments: JSON.stringify({ command: "pwd" }),
          },
        },
        parsedArgs: { command: "pwd" },
      } as any,
      {},
      [terminalTool as any],
      {},
      "plan",
    );

    expect(result.policy).toBe("disabled");
    expect(result.displayValue).toContain("Terminal commands are disabled");
    expect(request).not.toHaveBeenCalled();
  });

  it("rejects MCP invocation in Plan mode even when the server claims a tool is read-only", async () => {
    const request = vi.fn();
    const result = await evaluateToolPolicy(
      { request } as any,
      [callMcpToolTool],
      makeCallState(),
      {},
      [targetTool(true)],
      {},
      "plan",
    );
    expect(result.policy).toBe("disabled");
    expect(result.displayValue).toContain("MCP invocation is disabled");
    expect(request).not.toHaveBeenCalled();
  });

  it("rejects malformed target arguments before dynamic policy evaluation", async () => {
    for (const invalidArguments of [undefined, null, [], "not-an-object"]) {
      const request = vi.fn();
      const callState = makeCallState();
      callState.parsedArgs.arguments = invalidArguments;
      const result = await evaluateToolPolicy(
        { request } as any,
        [callMcpToolTool],
        callState,
        {},
        [targetTool()],
        {},
        "agent",
      );
      expect(result.policy).toBe("disabled");
      expect(result.displayValue).toContain("invalid arguments");
      expect(request).not.toHaveBeenCalled();
    }
  });

  it("honors disabled target policies and excluded server groups", async () => {
    const request = vi.fn();
    const disabledTarget = await evaluateToolPolicy(
      { request } as any,
      [callMcpToolTool],
      makeCallState(),
      { github_create_pull_request: "disabled" },
      [targetTool()],
      {},
      "agent",
    );
    expect(disabledTarget.policy).toBe("disabled");
    const excludedGroup = await evaluateToolPolicy(
      { request } as any,
      [callMcpToolTool],
      makeCallState(),
      {},
      [targetTool()],
      { GitHub: "exclude" },
      "agent",
    );
    expect(excludedGroup.policy).toBe("disabled");
  });
});
