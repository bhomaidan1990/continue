import { ToolPolicy } from "@continuedev/terminal-security";
import { Tool, ToolCallState } from "core";
import { BuiltInToolNames } from "core/tools/builtIn";
import {
  decidePermission,
  makeAuditEntry,
  PermissionAuditEntry,
  PermissionInput,
  PermissionMode,
  PermissionRule,
} from "core/tools/permissions/permissionModes";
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

  // Terminal execution can have arbitrary side effects, so Plan mode never
  // grants shell access even when a caller supplies a misleading readonly tool.
  if (
    mode === "plan" &&
    requestedName === BuiltInToolNames.RunTerminalCommand
  ) {
    return {
      policy: "disabled",
      displayValue: "Terminal commands are disabled in Plan mode",
      toolCallState,
    };
  }

  const activeTool = activeTools.find(
    (tool) => tool.function.name === requestedName,
  );
  if (!activeTool) {
    return { policy: "disabled", displayValue: requestedName, toolCallState };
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
      return {
        policy: "disabled",
        displayValue: "MCP invocation is disabled in Plan mode",
        toolCallState,
      };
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
      return {
        policy: "disabled",
        displayValue: "Unknown or unavailable MCP tool",
        toolCallState,
      };
    }
    const targetArgs = wrapperArgs.arguments;
    if (
      targetArgs === null ||
      typeof targetArgs !== "object" ||
      Array.isArray(targetArgs)
    ) {
      return {
        policy: "disabled",
        displayValue: `${targetTool.group}/${mcpToolName} (invalid arguments)`,
        toolCallState,
      };
    }
    if (toolGroupSettings[targetTool.group] === "exclude") {
      return {
        policy: "disabled",
        displayValue: `${targetTool.group}/${mcpToolName}`,
        toolCallState,
      };
    }
    if (mode === "plan" && !targetTool.readonly) {
      return {
        policy: "disabled",
        displayValue: `${targetTool.group}/${mcpToolName} (not read-only)`,
        toolCallState,
      };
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
    return {
      policy: "disabled",
      displayValue: displayValue ?? toolName,
      toolCallState,
    };
  }

  // Permission modes (Manual/Smart/Autonomous) + remembered rules. The
  // decision becomes the effective base policy; core dynamic evaluation
  // (terminal security, file access) can still only restrict it further,
  // so a remembered allow / Autonomous can never override a dynamic deny.
  let permissionInput: PermissionInput | undefined;
  let permissionDecision: ReturnType<typeof decidePermission> | undefined;
  if (permissions) {
    permissionInput = {
      mode: permissions.mode,
      autonomousOptedIn: permissions.autonomousOptedIn,
      toolName,
      args: parsedArgs ?? {},
      basePolicy,
      defaultToolPolicy: resolvedTool.defaultToolPolicy,
      rules: permissions.rules,
      isMcp:
        requestedName === BuiltInToolNames.CallMcpTool ||
        resolvedTool.uri?.startsWith("mcp://"),
      readonly: resolvedTool.readonly,
    };
    permissionDecision = decidePermission(permissionInput);
    if (permissionDecision.policy === "disabled") {
      return {
        policy: "disabled",
        displayValue: displayValue ?? toolName,
        toolCallState,
      };
    }
    basePolicy = permissionDecision.policy;
  }

  // Edit tools produce a reviewable diff instead of applying silently, so
  // they bypass the ask step except in Manual mode (or a remembered deny,
  // handled above).
  if (
    isEditTool(toolCallState.toolCall.function.name) &&
    permissions?.mode !== "manual"
  ) {
    return {
      policy: "allowedWithoutPermission",
      toolCallState,
      auditEntry: permissionInput
        ? makeAuditEntry(permissionInput, {
            policy: "allowedWithoutPermission",
            risk: "write",
            reason: "edit-diff-review",
            autoApproved: true,
          })
        : undefined,
    };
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
    return { policy: "disabled", toolCallState };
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
    return { policy: "allowedWithPermission", displayValue, toolCallState }; // Cannot make more lenient
  }

  const auditEntry =
    dynamicPolicy === "allowedWithoutPermission" &&
    permissionInput &&
    permissionDecision?.autoApproved
      ? makeAuditEntry(permissionInput, permissionDecision)
      : undefined;
  return { policy: dynamicPolicy, displayValue, toolCallState, auditEntry };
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

    // Add error message explaining why it's disabled
    dispatch(
      updateToolCallOutput({
        toolCallId: toolCallState.toolCallId,
        contextItems: [
          {
            icon: "problems",
            name: "Security Policy Violation",
            description: "Command Disabled",
            content: `This command has been disabled by security policy:\n\n${command}\n\nThis command cannot be executed as it may pose a security risk.`,
            hidden: false,
          },
        ],
      }),
    );
  }

  return policyResults;
}
