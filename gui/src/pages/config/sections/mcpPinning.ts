import type { MCPTool, Tool } from "core";
import { getToolNameFromMCPServer } from "core/tools/mcpToolName";
import {
  DEFAULT_TOOL_SETTING,
  pinnedToolPolicy,
  ToolPolicies,
  toolDefinition,
} from "../../../redux/slices/uiSlice";

/**
 * How an MCP tool's approval policy (#25 tool pinning) currently stands,
 * for display in the MCP manager. The policy itself is edited in the
 * Tools tab; this only surfaces it next to the server that provides it.
 */
export type McpToolPinningState =
  | "auto-approved-pinned"
  | "auto-approved-stale"
  | "ask-first"
  | "disabled";

export function mcpToolPinningState(
  serverId: string,
  serverName: string,
  tool: MCPTool,
  toolSettings: ToolPolicies,
  approvedToolDefinitions: Record<string, string>,
): { functionName: string; state: McpToolPinningState; label: string } {
  const functionName = getToolNameFromMCPServer(serverName, tool.name);
  const asTool = {
    function: {
      name: functionName,
      description: tool.description,
      parameters: tool.inputSchema,
    },
    uri: `mcp://${encodeURIComponent(serverId)}/${encodeURIComponent(tool.name)}`,
  } as unknown as Tool;
  const stored = toolSettings[functionName] ?? DEFAULT_TOOL_SETTING;
  const effective = pinnedToolPolicy(stored, asTool, approvedToolDefinitions);

  if (stored === "disabled" || effective === "disabled") {
    return { functionName, state: "disabled", label: "Disabled" };
  }
  if (stored === "allowedWithoutPermission") {
    return effective === "allowedWithoutPermission"
      ? {
          functionName,
          state: "auto-approved-pinned",
          label: "Auto-approved (pinned)",
        }
      : {
          functionName,
          state: "auto-approved-stale",
          label: "Definition changed — will ask again",
        };
  }
  return { functionName, state: "ask-first", label: "Ask first" };
}

export { toolDefinition };
