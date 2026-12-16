import { describe, expect, it, vi } from "vitest";
import { BuiltInToolNames } from "@continuedev/shared/tools/builtIn";
import { callMcpToolTool } from "@continuedev/shared/tools/definitions/callMcpTool";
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

describe("permission modes integration", () => {
  const echoPolicy = () =>
    vi.fn(async (_method: string, params: any) => ({
      status: "success",
      content: { policy: params.basePolicy },
    }));
  const builtIn = (name: string, defaultToolPolicy: string, readonly = false) =>
    ({
      type: "function" as const,
      function: { name, parameters: { type: "object" } },
      displayTitle: name,
      readonly,
      group: "Built-In",
      defaultToolPolicy,
    }) as any;
  const callState = (name: string, parsedArgs: any = {}) =>
    ({
      toolCallId: "call-1",
      toolCall: { function: { name } },
      parsedArgs,
    }) as any;

  it("smart auto-approves grep, asks for shell, and audit-logs the auto-approval", async () => {
    const grep = builtIn("grep_search", "allowedWithoutPermission", true);
    const smart = {
      mode: "smart" as const,
      rules: [],
      autonomousOptedIn: false,
    };
    const read = await evaluateToolPolicy(
      { request: echoPolicy() } as any,
      [grep],
      callState("grep_search", { query: "x" }),
      {},
      [grep],
      {},
      "agent",
      {},
      smart,
    );
    expect(read.policy).toBe("allowedWithoutPermission");
    expect(read.auditEntry?.toolName).toBe("grep_search");
    expect(read.auditEntry?.argSummary).toBe("args: query");

    const shell = builtIn("run_terminal_command", "allowedWithPermission");
    const asked = await evaluateToolPolicy(
      { request: echoPolicy() } as any,
      [shell],
      callState("run_terminal_command", { command: "ls" }),
      {},
      [shell],
      {},
      "agent",
      {},
      smart,
    );
    expect(asked.policy).toBe("allowedWithPermission");
    expect(asked.auditEntry).toBeUndefined();
  });

  it("remembered shell allow rule auto-approves matching command only", async () => {
    const shell = builtIn("run_terminal_command", "allowedWithPermission");
    const permissions = {
      mode: "manual" as const,
      autonomousOptedIn: false,
      rules: [
        {
          id: "r1",
          toolName: "run_terminal_command",
          decision: "allow" as const,
          argPattern: "git status",
          createdAt: 0,
        },
      ],
    };
    const allowed = await evaluateToolPolicy(
      { request: echoPolicy() } as any,
      [shell],
      callState("run_terminal_command", { command: "git status --short" }),
      {},
      [shell],
      {},
      "agent",
      {},
      permissions,
    );
    expect(allowed.policy).toBe("allowedWithoutPermission");
    const other = await evaluateToolPolicy(
      { request: echoPolicy() } as any,
      [shell],
      callState("run_terminal_command", { command: "git push" }),
      {},
      [shell],
      {},
      "agent",
      {},
      permissions,
    );
    expect(other.policy).toBe("allowedWithPermission");
  });

  it("audit-logs edit-tool diff-review auto-approval in smart mode", async () => {
    const edit = builtIn("edit_existing_file", "allowedWithPermission");
    const result = await evaluateToolPolicy(
      { request: echoPolicy() } as any,
      [edit],
      callState("edit_existing_file", { filepath: "a.ts" }),
      {},
      [edit],
      {},
      "agent",
      {},
      { mode: "smart", rules: [], autonomousOptedIn: false },
    );
    expect(result.policy).toBe("allowedWithoutPermission");
    expect(result.auditEntry?.reason).toBe("edit-diff-review");
    expect(result.auditEntry?.argSummary).toBe("args: filepath");
  });

  it("autonomous without session opt-in asks; with opt-in auto-approves shell", async () => {
    const shell = builtIn("run_terminal_command", "allowedWithPermission");
    for (const [optedIn, expected] of [
      [false, "allowedWithPermission"],
      [true, "allowedWithoutPermission"],
    ] as const) {
      const result = await evaluateToolPolicy(
        { request: echoPolicy() } as any,
        [shell],
        callState("run_terminal_command", { command: "make test" }),
        {},
        [shell],
        {},
        "agent",
        {},
        { mode: "autonomous", rules: [], autonomousOptedIn: optedIn },
      );
      expect(result.policy).toBe(expected);
    }
  });
});
