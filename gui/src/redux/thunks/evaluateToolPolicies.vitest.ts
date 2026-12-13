import { describe, expect, it, vi } from "vitest";
import { BuiltInToolNames } from "core/tools/builtIn";
import { callMcpToolTool } from "core/tools/definitions/callMcpTool";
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
    );
    expect(result.policy).toBe("allowedWithoutPermission");
  });

  it("rejects write-capable MCP tools in Plan mode", async () => {
    const request = vi.fn();
    const result = await evaluateToolPolicy(
      { request } as any,
      [callMcpToolTool],
      makeCallState(),
      {},
      [targetTool(false)],
      {},
      "plan",
    );
    expect(result.policy).toBe("disabled");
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
