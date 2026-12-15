import { BuiltInToolNames } from "core/tools/builtIn";
import { useAppDispatch, useAppSelector } from "../../../../redux/hooks";
import { selectPendingToolCalls } from "../../../../redux/selectors/selectToolCalls";
import { callToolById } from "../../../../redux/thunks/callToolById";
import { addPermissionRule } from "../../../../redux/slices/uiSlice";
import { cancelToolCallThunk } from "../../../../redux/thunks/cancelToolCall";
import {
  getAltKeyLabel,
  getMetaKeyLabel,
  isDesktopShell,
  isJetBrains,
} from "../../../../util";
import { Button } from "../../../ui";
import { SplitButton } from "../../../ui/SplitButton";
import { useMainEditor } from "../../TipTapEditor";

export const generateToolCallButtonTestId = (
  action: "accept" | "reject",
  toolCallId: string,
) => {
  return `${action}-tool-call-button-${toolCallId}`;
};

function RejectLabel({
  showShortcut,
  jetbrains,
}: {
  showShortcut: boolean;
  jetbrains: boolean;
}) {
  return (
    <>
      {/* JetBrains overrides cmd+backspace, so we have to use another shortcut */}
      {showShortcut && !isDesktopShell() && (
        <span className="mr-1 text-2xs">
          {jetbrains ? getAltKeyLabel() : getMetaKeyLabel()}⌫
        </span>
      )}
      <span>{isDesktopShell() ? "Deny" : "Reject"}</span>
    </>
  );
}

function AcceptLabel({ showShortcut }: { showShortcut: boolean }) {
  return (
    <>
      {showShortcut && !isDesktopShell() && (
        <span className="mr-1 text-2xs">{getMetaKeyLabel()}⏎</span>
      )}
      <span>{isDesktopShell() ? "Allow once" : "Accept"}</span>
    </>
  );
}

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

  const canRemember = (toolCall: (typeof pendingToolCalls)[number]) =>
    toolCall.toolCall.function.name !== BuiltInToolNames.CallMcpTool;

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
            {canRemember(toolCall) ? (
              <SplitButton
                variant="ghost"
                onClick={() => handleReject(toolCall.toolCallId)}
                testId={generateToolCallButtonTestId(
                  "reject",
                  toolCall.toolCallId,
                )}
                menuTestId={`reject-options-${toolCall.toolCallId}`}
                optionsLabel="More reject options"
                options={[
                  {
                    label: "Always deny",
                    title:
                      "Remember a deny rule for this tool (shell: this exact command) and reject",
                    testId: `always-deny-${toolCall.toolCallId}`,
                    onClick: () => handleRemember(toolCall, "deny"),
                  },
                ]}
              >
                <RejectLabel showShortcut={index === 0} jetbrains={jetbrains} />
              </SplitButton>
            ) : (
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
                <RejectLabel showShortcut={index === 0} jetbrains={jetbrains} />
              </Button>
            )}

            {canRemember(toolCall) ? (
              <SplitButton
                variant="primary"
                onClick={() => handleAccept(toolCall.toolCallId)}
                testId={generateToolCallButtonTestId(
                  "accept",
                  toolCall.toolCallId,
                )}
                menuTestId={`accept-options-${toolCall.toolCallId}`}
                optionsLabel="More accept options"
                options={[
                  {
                    label: "Always allow",
                    title:
                      "Remember an allow rule for this tool (shell: this exact command) and accept",
                    testId: `always-allow-${toolCall.toolCallId}`,
                    onClick: () => handleRemember(toolCall, "allow"),
                  },
                ]}
              >
                <AcceptLabel showShortcut={index === 0} />
              </SplitButton>
            ) : (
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
                <AcceptLabel showShortcut={index === 0} />
              </Button>
            )}
          </div>
        </div>
      ))}
    </div>
  );
}
