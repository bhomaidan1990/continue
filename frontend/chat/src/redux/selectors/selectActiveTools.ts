import { createSelector } from "@reduxjs/toolkit";
import { Tool } from "@continuedev/shared";
import { modelSupportsImages } from "@continuedev/shared/llm/modelCapabilities";
import { BuiltInToolNames } from "@continuedev/shared/tools/builtIn";
import { selectSelectedChatModel } from "../slices/configSlice";
import { DEFAULT_TOOL_SETTING } from "../slices/uiSlice";
import { RootState } from "../store";

export const selectActiveTools = createSelector(
  [
    (store: RootState) => store.session.mode,
    (store: RootState) => store.config.config.tools,
    (store: RootState) => store.ui.toolSettings,
    (store: RootState) => store.ui.toolGroupSettings,
    (store: RootState) => store.session.plan,
    (store: RootState) => store.ui.activeRecipeMcpServers,
    (store: RootState) => store.ui.memoryEnabled,
    selectSelectedChatModel,
  ],
  (
    mode,
    tools,
    policies,
    groupPolicies,
    plan,
    recipeMcpServers,
    memoryEnabled,
    chatModel,
  ): Tool[] => {
    if (mode === "chat") {
      return [];
    } else {
      const enabledTools = tools.filter((tool) => {
        if (
          !memoryEnabled &&
          (tool.function.name === BuiltInToolNames.RememberFact ||
            tool.function.name === BuiltInToolNames.RecallMemory ||
            tool.function.name === BuiltInToolNames.ForgetFact ||
            tool.function.name === BuiltInToolNames.SearchSessions)
        )
          return false;
        // MCP tools remain in config for individual permission controls, but
        // their full schemas are discovered on demand instead of sent each turn.
        if (tool.uri?.startsWith("mcp://")) return false;
        // A launched recipe may restrict MCP access: an empty list removes
        // MCP discovery/invocation entirely for the session.
        if (
          recipeMcpServers !== null &&
          recipeMcpServers !== undefined &&
          recipeMcpServers.length === 0 &&
          (tool.function.name === BuiltInToolNames.CallMcpTool ||
            tool.function.name === BuiltInToolNames.SearchMcpTools)
        ) {
          return false;
        }
        if (
          mode === "plan" &&
          (tool.function.name === BuiltInToolNames.CallMcpTool ||
            tool.function.name === BuiltInToolNames.SearchMcpTools ||
            tool.function.name === BuiltInToolNames.RunTerminalCommand)
        ) {
          return false;
        }
        if (
          mode !== "plan" &&
          tool.function.name === BuiltInToolNames.CreatePlan
        ) {
          return false;
        }
        // Progress updates only make sense after a plan exists. In Chat mode
        // all tools are already suppressed by the early return above.
        if (tool.function.name === BuiltInToolNames.UpdatePlan && !plan) {
          return false;
        }
        if (
          (tool.function.name === BuiltInToolNames.TakeScreenshot ||
            tool.function.name === BuiltInToolNames.ReadImage) &&
          !(
            chatModel &&
            modelSupportsImages(
              chatModel.provider,
              chatModel.model,
              chatModel.title,
              chatModel.capabilities,
            )
          )
        ) {
          return false;
        }
        const toolPolicy =
          policies[tool.function.name] ??
          tool.defaultToolPolicy ??
          DEFAULT_TOOL_SETTING;
        return (
          toolPolicy !== "disabled" && groupPolicies[tool.group] !== "exclude"
        );
      });
      if (mode === "plan") {
        // Plan mode is fail-closed: only explicitly read-only tools are exposed,
        // regardless of whether they are built-in, custom, or provided by config.
        return enabledTools.filter((tool) => tool.readonly === true);
      }
      return enabledTools;
    }
  },
);
