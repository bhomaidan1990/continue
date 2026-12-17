import { ToolPolicy } from "@continuedev/shared/tools/terminalSecurity";
import { Tool, ToolCallState } from "@continuedev/shared";
import { BuiltInToolNames } from "@continuedev/shared/tools/builtIn";
import {
  applyAuditGate,
  resolveAutonomySettings,
} from "@continuedev/shared/tools/permissions/autonomyPolicy";
import {
  classifyToolRisk,
  decidePermission,
  makeAuditEntry,
  outcomeForPolicy,
  PermissionAuditEntry,
  PermissionInput,
  PermissionMode,
  PermissionReason,
  PermissionRule,
  redactArgSummary,
} from "@continuedev/shared/tools/permissions/permissionModes";
import { IIdeMessenger } from "../../context/IdeMessenger";
import { isEditTool } from "../../util/toolCallState";
import { errorToolCall, updateToolCallOutput } from "../slices/sessionSlice";
import {
  addPermissionAudit,
  DEFAULT_TOOL_SETTING,
  pinnedToolPolicy,
  ToolGroupPolicies,
  ToolPolicies,
} from "../slices/uiSlice";
import { AppThunkDispatch } from "../store";

interface EvaluatedPolicy {
  policy: ToolPolicy;
  displayValue?: string;
  toolCallState: ToolCallState;
  auditEntry?: PermissionAuditEntry;
}

export interface PermissionSettings {
  mode: PermissionMode;
  rules: PermissionRule[];
  /** True only when the user opted into Autonomous for this session. */
  autonomousOptedIn: boolean;
  /** Session id; core persists only a fingerprint of it in the audit log. */
  sessionId?: string;
}

/**
 * Evaluates the tool policy for a tool call, including dynamic policy evaluation
 * Note that tool group policies are not considered here because activeTools already excludes disabled groups
 */
function getMostRestrictivePolicy(...policies: ToolPolicy[]): ToolPolicy {
  if (policies.includes("disabled")) return "disabled";
  if (policies.includes("allowedWithPermission"))
    return "allowedWithPermission";
  return "allowedWithoutPermission";
}

export async function evaluateToolPolicy(
  ideMessenger: IIdeMessenger,
  activeTools: Tool[],
  toolCallState: ToolCallState,
  toolPolicies: ToolPolicies,
  allTools: Tool[],
  toolGroupSettings: ToolGroupPolicies,
  mode: string,
  approvedDefinitions: Record<string, string> = {},
  permissions?: PermissionSettings,
): Promise<EvaluatedPolicy> {
  const requestedName = toolCallState.toolCall.function.name;
  // Fail closed when a caller forgets parent settings (slice 3D): Manual,
  // no Autonomous opt-in, instead of silently inheriting tool defaults.
  const autonomy = resolveAutonomySettings(permissions);
  const effectivePermissions: PermissionSettings = {
    mode: autonomy.mode,
    rules: permissions?.rules ?? [],
    autonomousOptedIn: autonomy.autonomousOptedIn,
    sessionId: permissions?.sessionId,
  };

  const denyEntry = (
    toolName: string,
    reason: PermissionReason,
    args?: Record<string, unknown>,
    isMcp?: boolean,
  ): PermissionAuditEntry => ({
    timestamp: Date.now(),
    toolName,
    risk: classifyToolRisk(toolName, { isMcp }),
    mode: effectivePermissions.mode,
    reason,
    outcome: "denied",
    argSummary: redactArgSummary(toolName, args ?? {}),
  });

  /**
   * Durable-audit gate (slice 3D): every outcome is appended to core's
   * hash-chained audit log. An auto-approval is effective only after the
   * append succeeds; on audit failure it degrades to ask-first. Denies
   * and asks never depend on the audit store.
   */
  const finish = async (
    policy: ToolPolicy,
    auditEntry: PermissionAuditEntry,
    displayValue?: string,
  ): Promise<EvaluatedPolicy> => {
    let auditOk = false;
    let stored: PermissionAuditEntry = auditEntry;
    try {
      const result = await ideMessenger.request("audit/append", {
        ...auditEntry,
        outcome: auditEntry.outcome ?? outcomeForPolicy(policy),
        sessionId: effectivePermissions.sessionId,
      });
      if (result.status === "success") {
        auditOk = true;
        stored = result.content;
      } else {
        console.error("Durable audit append failed", result.error);
      }
    } catch (e) {
      console.error("Durable audit append failed", e);
    }
    const gate = applyAuditGate(policy, auditOk);
    return {
      policy: gate.policy,
      displayValue,
      toolCallState,
      auditEntry: gate.downgraded
        ? { ...auditEntry, reason: "audit-unavailable", outcome: "ask" }
        : stored,
    };
  };

  // Terminal execution can have arbitrary side effects, so Plan mode never
  // grants shell access even when a caller supplies a misleading readonly tool.
  if (
    mode === "plan" &&
    requestedName === BuiltInToolNames.RunTerminalCommand
  ) {
    return finish(
      "disabled",
      denyEntry(requestedName, "plan-mode-deny", toolCallState.parsedArgs),
      "Terminal commands are disabled in Plan mode",
    );
  }

  const activeTool = activeTools.find(
    (tool) => tool.function.name === requestedName,
  );
  if (!activeTool) {
    return finish(
      "disabled",
      denyEntry(requestedName, "unknown-tool-deny", toolCallState.parsedArgs),
      requestedName,
    );
  }

  let toolName = requestedName;
  let parsedArgs = toolCallState.parsedArgs;
  let processedArgs = toolCallState.processedArgs;
  let basePolicy = pinnedToolPolicy(
    toolPolicies[requestedName] ??
      activeTool.defaultToolPolicy ??
      DEFAULT_TOOL_SETTING,
    activeTool,
    approvedDefinitions,
  );
  let displayValue: string | undefined;
  let resolvedTool = activeTool;

  if (requestedName === BuiltInToolNames.CallMcpTool) {
    // MCP annotations are advisory and cannot establish a security boundary.
    // Disable MCP invocation in Plan mode even if a server advertises readOnlyHint.
    if (mode === "plan") {
      return finish(
        "disabled",
        denyEntry(requestedName, "plan-mode-deny", {}, true),
        "MCP invocation is disabled in Plan mode",
      );
    }

    const wrapperArgs = toolCallState.parsedArgs ?? {};
    const serverId =
      typeof wrapperArgs.server_id === "string" ? wrapperArgs.server_id : "";
    const mcpToolName =
      typeof wrapperArgs.tool_name === "string" ? wrapperArgs.tool_name : "";
    const targetUri =
      serverId && mcpToolName
        ? `mcp://${encodeURIComponent(serverId)}/${encodeURIComponent(mcpToolName)}`
        : "";
    const targetTool = allTools.find(
      (candidate) => candidate.uri === targetUri,
    );

    if (!targetTool) {
      return finish(
        "disabled",
        denyEntry(requestedName, "unknown-tool-deny", {}, true),
        "Unknown or unavailable MCP tool",
      );
    }
    const targetArgs = wrapperArgs.arguments;
    if (
      targetArgs === null ||
      typeof targetArgs !== "object" ||
      Array.isArray(targetArgs)
    ) {
      return finish(
        "disabled",
        denyEntry(targetTool.function.name, "unknown-tool-deny", {}, true),
        `${targetTool.group}/${mcpToolName} (invalid arguments)`,
      );
    }
    if (toolGroupSettings[targetTool.group] === "exclude") {
      return finish(
        "disabled",
        denyEntry(targetTool.function.name, "base-disabled", {}, true),
        `${targetTool.group}/${mcpToolName}`,
      );
    }
    if (mode === "plan" && !targetTool.readonly) {
      return finish(
        "disabled",
        denyEntry(targetTool.function.name, "plan-mode-deny", {}, true),
        `${targetTool.group}/${mcpToolName} (not read-only)`,
      );
    }

    const targetPolicy = pinnedToolPolicy(
      toolPolicies[targetTool.function.name] ??
        targetTool.defaultToolPolicy ??
        DEFAULT_TOOL_SETTING,
      targetTool,
      approvedDefinitions,
    );
    basePolicy = getMostRestrictivePolicy(basePolicy, targetPolicy);
    resolvedTool = targetTool;
    toolName = targetTool.function.name;
    parsedArgs = targetArgs as Record<string, unknown>;
    processedArgs = parsedArgs;
    displayValue = `${targetTool.group}/${mcpToolName}`;
  }

  // A disabled base policy (per-tool setting, trust/pinning downgrade to
  // disabled, Plan mode) is final; never ask core to re-evaluate it.
  if (basePolicy === "disabled") {
    return finish(
      "disabled",
      denyEntry(
        toolName,
        "base-disabled",
        parsedArgs ?? {},
        requestedName === BuiltInToolNames.CallMcpTool ||
          resolvedTool.uri?.startsWith("mcp://"),
      ),
      displayValue ?? toolName,
    );
  }

  // Permission modes (Manual/Smart/Autonomous) + remembered rules. The
  // decision becomes the effective base policy; core dynamic evaluation
  // (terminal security, file access) can still only restrict it further,
  // so a remembered allow / Autonomous can never override a dynamic deny.
  const permissionInput: PermissionInput = {
    mode: effectivePermissions.mode,
    autonomousOptedIn: effectivePermissions.autonomousOptedIn,
    toolName,
    args: parsedArgs ?? {},
    basePolicy,
    defaultToolPolicy: resolvedTool.defaultToolPolicy,
    rules: effectivePermissions.rules,
    isMcp:
      requestedName === BuiltInToolNames.CallMcpTool ||
      resolvedTool.uri?.startsWith("mcp://"),
    readonly: resolvedTool.readonly,
  };
  const permissionDecision = decidePermission(permissionInput);
  if (permissionDecision.policy === "disabled") {
    return finish(
      "disabled",
      makeAuditEntry(permissionInput, permissionDecision),
      displayValue ?? toolName,
    );
  }
  basePolicy = permissionDecision.policy;

  // Edit tools produce a reviewable diff instead of applying silently, so
  // they bypass the ask step except in Manual mode (or a remembered deny,
  // handled above).
  if (
    isEditTool(toolCallState.toolCall.function.name) &&
    effectivePermissions.mode !== "manual"
  ) {
    return finish(
      "allowedWithoutPermission",
      makeAuditEntry(permissionInput, {
        policy: "allowedWithoutPermission",
        risk: "write",
        reason: "edit-diff-review",
        autoApproved: true,
      }),
    );
  }

  const result = await ideMessenger.request("tools/evaluatePolicy", {
    toolName,
    basePolicy,
    parsedArgs: parsedArgs ?? {},
    processedArgs,
  });

  // Evaluate the policy dynamically
  if (result.status === "error") {
    console.error(`Error evaluating tool policy for ${toolName}`, result.error);
    return finish(
      "disabled",
      makeAuditEntry(permissionInput, {
        policy: "disabled",
        risk: permissionDecision.risk,
        reason: "dynamic-policy-deny",
        autoApproved: false,
      }),
    );
  }

  const dynamicPolicy = result.content.policy;
  displayValue ??= result.content.displayValue;

  // Ensure dynamic policy cannot be more lenient than base policy
  // Policy hierarchy (most restrictive to least): disabled > allowedWithPermission > allowedWithoutPermission
  // (disabled base policy already returned above; it cannot be overridden)
  if (
    basePolicy === "allowedWithPermission" &&
    dynamicPolicy === "allowedWithoutPermission"
  ) {
    // Cannot make more lenient than the permission decision.
    return finish(
      "allowedWithPermission",
      makeAuditEntry(permissionInput, permissionDecision),
      displayValue,
    );
  }

  // Record the final outcome: dynamic evaluation may restrict an
  // auto-approval to ask/deny, and that restriction is what is audited.
  const finalDecision =
    dynamicPolicy === permissionDecision.policy
      ? permissionDecision
      : {
          policy: dynamicPolicy,
          risk: permissionDecision.risk,
          reason:
            dynamicPolicy === "disabled"
              ? ("dynamic-policy-deny" as const)
              : ("dynamic-policy-ask" as const),
          autoApproved: dynamicPolicy === "allowedWithoutPermission",
        };
  return finish(
    dynamicPolicy,
    makeAuditEntry(permissionInput, finalDecision),
    displayValue,
  );
}

/*
    1. Get arg-dependent tool policies from core
    2. Mark any disabled ones as errored
    3. Mark others as generated
*/
export async function evaluateToolPolicies(
  dispatch: AppThunkDispatch,
  ideMessenger: IIdeMessenger,
  activeTools: Tool[],
  generatedToolCalls: ToolCallState[],
  toolPolicies: ToolPolicies,
  allTools: Tool[],
  toolGroupSettings: ToolGroupPolicies,
  mode: string,
  approvedDefinitions: Record<string, string> = {},
  permissions?: PermissionSettings,
): Promise<EvaluatedPolicy[]> {
  // Check if ALL tool calls are auto-approved using dynamic evaluation
  const policyResults = await Promise.all(
    generatedToolCalls.map((toolCallState) =>
      evaluateToolPolicy(
        ideMessenger,
        activeTools,
        toolCallState,
        toolPolicies,
        allTools,
        toolGroupSettings,
        mode,
        approvedDefinitions,
        permissions,
      ),
    ),
  );

  for (const { auditEntry } of policyResults) {
    if (auditEntry) {
      dispatch(addPermissionAudit(auditEntry));
    }
  }

  const disabledResults = policyResults.filter(
    ({ policy }) => policy === "disabled",
  );

  for (const { displayValue, toolCallState } of disabledResults) {
    dispatch(errorToolCall({ toolCallId: toolCallState.toolCallId }));

    // Use the displayValue from the policy evaluation, or fallback to function name
    const command = displayValue || toolCallState.toolCall.function.name;
    const unknown = !toolCallState.tool;
    const guidance = activeTools.length
      ? `Use only these tools: ${activeTools.map((tool) => tool.function.name).join(", ")}.`
      : "Respond without tools.";

    // Add error message explaining why it's disabled
    dispatch(
      updateToolCallOutput({
        toolCallId: toolCallState.toolCallId,
        contextItems: [
          {
            icon: "problems",
            name: unknown ? "Tool Call Error" : "Security Policy Violation",
            description: unknown ? "Unknown tool" : "Command Disabled",
            content: unknown
              ? `Tool "${command}" is unavailable.\n\n${guidance}`
              : `This command has been disabled by security policy:\n\n${command}\n\nThis command cannot be executed as it may pose a security risk.`,
            hidden: false,
          },
        ],
      }),
    );
  }

  return policyResults;
}
