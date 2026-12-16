import { Tool, ToolCallState } from "@continuedev/shared";
import { serializeTool } from "@continuedev/shared/tools";
import {
  grepSearchTool,
  runTerminalCommandTool,
} from "@continuedev/shared/tools/definitions";
import { describe, expect, it } from "vitest";
import { MockIdeMessenger } from "../../context/MockIdeMessenger";
import { evaluateToolPolicy, PermissionSettings } from "./evaluateToolPolicies";

const grepTool = serializeTool(grepSearchTool) as Tool;
const terminalTool = serializeTool(runTerminalCommandTool) as Tool;

function toolCall(
  name: string,
  args: Record<string, unknown> = {},
): ToolCallState {
  return {
    toolCallId: "tc-1",
    toolCall: {
      id: "tc-1",
      type: "function",
      function: { name, arguments: JSON.stringify(args) },
    },
    status: "generated",
    parsedArgs: args,
  } as ToolCallState;
}

const smart: PermissionSettings = {
  mode: "smart",
  rules: [],
  autonomousOptedIn: false,
  sessionId: "session-1",
};

function auditFailingMessenger(): MockIdeMessenger {
  const messenger = new MockIdeMessenger();
  messenger.responseHandlers["audit/append"] = async () => {
    throw new Error("audit log corrupt");
  };
  return messenger;
}

describe("evaluateToolPolicy durable audit gate (slice 3D)", () => {
  it("smart read auto-approves only after audit append succeeds", async () => {
    const messenger = new MockIdeMessenger();
    const result = await evaluateToolPolicy(
      messenger,
      [grepTool],
      toolCall(grepTool.function.name, { query: "x" }),
      {},
      [grepTool],
      {},
      "agent",
      {},
      smart,
    );
    expect(result.policy).toBe("allowedWithoutPermission");
    expect(result.auditEntry?.outcome).toBe("auto-approved");
    expect(result.auditEntry?.reason).toBe("smart-read-auto");
  });

  it("audit failure downgrades auto-approval to ask-first", async () => {
    const result = await evaluateToolPolicy(
      auditFailingMessenger(),
      [grepTool],
      toolCall(grepTool.function.name, { query: "x" }),
      {},
      [grepTool],
      {},
      "agent",
      {},
      smart,
    );
    expect(result.policy).toBe("allowedWithPermission");
    expect(result.auditEntry?.reason).toBe("audit-unavailable");
    expect(result.auditEntry?.outcome).toBe("ask");
  });

  it("audit failure downgrades Autonomous shell auto-approval to ask", async () => {
    const result = await evaluateToolPolicy(
      auditFailingMessenger(),
      [terminalTool],
      toolCall(terminalTool.function.name, { command: "make test" }),
      {},
      [terminalTool],
      {},
      "agent",
      {},
      { mode: "autonomous", rules: [], autonomousOptedIn: true },
    );
    expect(result.policy).toBe("allowedWithPermission");
    expect(result.auditEntry?.reason).toBe("audit-unavailable");
  });

  it("remembered deny is audited and stays denied even if audit fails", async () => {
    const permissions: PermissionSettings = {
      mode: "autonomous",
      autonomousOptedIn: true,
      rules: [
        {
          id: "r1",
          toolName: terminalTool.function.name,
          decision: "deny",
          createdAt: 0,
        },
      ],
    };
    for (const messenger of [new MockIdeMessenger(), auditFailingMessenger()]) {
      const result = await evaluateToolPolicy(
        messenger,
        [terminalTool],
        toolCall(terminalTool.function.name, { command: "rm -rf x" }),
        {},
        [terminalTool],
        {},
        "agent",
        {},
        permissions,
      );
      expect(result.policy).toBe("disabled");
      expect(result.auditEntry?.outcome).toBe("denied");
      expect(result.auditEntry?.reason).toBe("remembered-deny");
    }
  });

  it("plan-mode shell deny and unknown-tool deny are audited", async () => {
    const plan = await evaluateToolPolicy(
      new MockIdeMessenger(),
      [terminalTool],
      toolCall(terminalTool.function.name, { command: "ls" }),
      {},
      [terminalTool],
      {},
      "plan",
      {},
      smart,
    );
    expect(plan.policy).toBe("disabled");
    expect(plan.auditEntry?.reason).toBe("plan-mode-deny");
    expect(plan.auditEntry?.outcome).toBe("denied");

    const unknown = await evaluateToolPolicy(
      new MockIdeMessenger(),
      [grepTool],
      toolCall("no_such_tool"),
      {},
      [grepTool],
      {},
      "agent",
      {},
      smart,
    );
    expect(unknown.policy).toBe("disabled");
    expect(unknown.auditEntry?.reason).toBe("unknown-tool-deny");
  });

  it("missing permission settings fail closed to Manual ask", async () => {
    const result = await evaluateToolPolicy(
      new MockIdeMessenger(),
      [grepTool],
      toolCall(grepTool.function.name, { query: "x" }),
      { [grepTool.function.name]: "allowedWithoutPermission" },
      [grepTool],
      {},
      "agent",
      {},
      undefined,
    );
    expect(result.policy).toBe("allowedWithPermission");
    expect(result.auditEntry?.mode).toBe("manual");
    expect(result.auditEntry?.outcome).toBe("ask");
  });

  it("ask decisions are audited too, not just auto-approvals", async () => {
    const result = await evaluateToolPolicy(
      new MockIdeMessenger(),
      [terminalTool],
      toolCall(terminalTool.function.name, { command: "ls" }),
      {},
      [terminalTool],
      {},
      "agent",
      {},
      smart,
    );
    expect(result.policy).toBe("allowedWithPermission");
    expect(result.auditEntry?.outcome).toBe("ask");
    expect(result.auditEntry?.reason).toBe("smart-ask");
  });
});
