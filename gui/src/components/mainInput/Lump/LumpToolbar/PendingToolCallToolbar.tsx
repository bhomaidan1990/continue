import { BuiltInToolNames } from "core/tools/builtIn";
import { useAppDispatch, useAppSelector } from "../../../../redux/hooks";
import { selectPendingToolCalls } from "../../../../redux/selectors/selectToolCalls";
import { callToolById } from "../../../../redux/thunks/callToolById";
import { addPermissionRule } from "../../../../redux/slices/uiSlice";
import { cancelToolCallThunk } from "../../../../redux/thunks/cancelToolCall";
import { getAltKeyLabel, getMetaKeyLabel, isJetBrains } from "../../../../util";
import { Button } from "../../../ui";
import { useMainEditor } from "../../TipTapEditor";

export const generateToolCallButtonTestId = (
  action: "accept" | "reject",
  toolCallId: string,
) => {
  return `${action}-tool-call-button-${toolCallId}`;
};

export function PendingToolCallToolbar() {
  const dispatch = useAppDispatch();
  const jetbrains = isJetBrains();
  const pendingToolCalls = useAppSelector(selectPendingToolCalls);
  const editor = useMainEditor();

  if (pendingToolCalls.length === 0) {
    return null;
  }

  const handleAccept = (toolCallId: string) => {
    void dispatch(callToolById({ toolCallId }));
  };

  // Remembered allow/deny rules (persisted; editable in Settings >
  // Permissions). Shell rules are scoped to the exact command shown, never
  // a broad prefix the user did not see. MCP wrapper calls are excluded:
  // rules key on the resolved MCP tool, and pinning must not be bypassed.
  const handleRemember = (
    toolCall: (typeof pendingToolCalls)[number],
    decision: "allow" | "deny",
  ) => {
    const toolName = toolCall.toolCall.function.name;
    const command = toolCall.parsedArgs?.command;
    dispatch(
      addPermissionRule({
        id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`,
        toolName,
        decision,
        argPattern:
          toolName === BuiltInToolNames.RunTerminalCommand &&
          typeof command === "string" &&
          command.trim()
            ? command.trim()
            : undefined,
        createdAt: Date.now(),
      }),
    );
    if (decision === "allow") {
      handleAccept(toolCall.toolCallId);
    } else {
      handleReject(toolCall.toolCallId);
    }
  };

  const handleReject = (toolCallId: string) => {
    // put cursor in editor after last rejection
    if (pendingToolCalls.length === 1) {
      editor.mainEditor?.commands.focus();
    }
    void dispatch(cancelToolCallThunk({ toolCallId }));
  };

  return (
    <div className="flex w-full flex-col pb-0.5">
      {pendingToolCalls.map((toolCall, index) => (
        <div
          key={toolCall.toolCallId}
          className="flex items-center gap-2 rounded border border-input bg-input"
        >
          <span className="flex-1 truncate text-xs italic text-description">
            {toolCall.tool?.displayTitle ?? toolCall.toolCall.function.name}
          </span>

          <div className="flex items-center gap-1">
            {toolCall.toolCall.function.name !==
              BuiltInToolNames.CallMcpTool && (
              <>
                <Button
                  variant="ghost"
                  size="sm"
                  className="my-1 font-medium text-description-muted"
                  title="Remember a deny rule for this tool (shell: this exact command) and reject"
                  onClick={() => handleRemember(toolCall, "deny")}
                >
                  Always deny
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  className="my-1 font-medium text-description-muted"
                  title="Remember an allow rule for this tool (shell: this exact command) and accept"
                  onClick={() => handleRemember(toolCall, "allow")}
                >
                  Always allow
                </Button>
              </>
            )}
            <Button
              variant="ghost"
              size="sm"
              className="my-1 font-medium text-description-muted"
              onClick={() => handleReject(toolCall.toolCallId)}
              data-testid={generateToolCallButtonTestId(
                "reject",
                toolCall.toolCallId,
              )}
            >
              {/* JetBrains overrides cmd+backspace, so we have to use another shortcut */}
              {index === 0 && (
                <span className="mr-1 text-2xs">
                  {jetbrains ? getAltKeyLabel() : getMetaKeyLabel()}⌫
                </span>
              )}
              <span>Reject</span>
            </Button>

            <Button
              variant="primary"
              size="sm"
              className="my-1 font-medium"
              onClick={() => handleAccept(toolCall.toolCallId)}
              data-testid={generateToolCallButtonTestId(
                "accept",
                toolCall.toolCallId,
              )}
            >
              {index === 0 && (
                <span className="mr-1 text-2xs">{getMetaKeyLabel()}⏎</span>
              )}
              <span>Accept</span>
            </Button>
          </div>
        </div>
      ))}
    </div>
  );
}
