import { ToolCallState } from "@continuedev/shared";
import { BuiltInToolNames } from "@continuedev/shared/tools/builtIn";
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

/**
 * Deny / Allow once split buttons for one pending tool call. Rendered
 * inline in the tool row on desktop (design page 1) and in the composer
 * toolbar elsewhere. Remembered allow/deny rules live behind the split
 * arrows (persisted; editable in Settings > Permissions). Shell rules are
 * scoped to the exact command shown, never a broad prefix the user did
 * not see. MCP wrapper calls are excluded: rules key on the resolved MCP
 * tool, and pinning must not be bypassed.
 */
export function ToolCallApprovalButtons({
  toolCall,
  showShortcut = false,
}: {
  toolCall: ToolCallState;
  showShortcut?: boolean;
}) {
  const dispatch = useAppDispatch();
  const jetbrains = isJetBrains();
  const pendingToolCalls = useAppSelector(selectPendingToolCalls);
  const editor = useMainEditor();
  const desktop = isDesktopShell();
  const size = desktop ? "md" : "sm";

  const handleAccept = (toolCallId: string) => {
    void dispatch(callToolById({ toolCallId }));
  };

  const handleReject = (toolCallId: string) => {
    // put cursor in editor after last rejection
    if (pendingToolCalls.length === 1) {
      editor.mainEditor?.commands.focus();
    }
    void dispatch(cancelToolCallThunk({ toolCallId }));
  };

  const handleRemember = (decision: "allow" | "deny") => {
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

  const canRemember =
    toolCall.toolCall.function.name !== BuiltInToolNames.CallMcpTool;

  return (
    <div
      className="flex shrink-0 items-center gap-2"
      data-testid={`tool-approval-${toolCall.toolCallId}`}
    >
      {canRemember ? (
        <SplitButton
          variant={desktop ? "outline" : "ghost"}
          size={size}
          onClick={() => handleReject(toolCall.toolCallId)}
          testId={generateToolCallButtonTestId("reject", toolCall.toolCallId)}
          menuTestId={`reject-options-${toolCall.toolCallId}`}
          optionsLabel="More reject options"
          options={[
            {
              label: "Always deny",
              title:
                "Remember a deny rule for this tool (shell: this exact command) and reject",
              testId: `always-deny-${toolCall.toolCallId}`,
              onClick: () => handleRemember("deny"),
            },
          ]}
        >
          <RejectLabel showShortcut={showShortcut} jetbrains={jetbrains} />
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
          <RejectLabel showShortcut={showShortcut} jetbrains={jetbrains} />
        </Button>
      )}

      {canRemember ? (
        <SplitButton
          variant="primary"
          size={size}
          onClick={() => handleAccept(toolCall.toolCallId)}
          testId={generateToolCallButtonTestId("accept", toolCall.toolCallId)}
          menuTestId={`accept-options-${toolCall.toolCallId}`}
          optionsLabel="More accept options"
          options={[
            {
              label: "Always allow",
              title:
                "Remember an allow rule for this tool (shell: this exact command) and accept",
              testId: `always-allow-${toolCall.toolCallId}`,
              onClick: () => handleRemember("allow"),
            },
          ]}
        >
          <AcceptLabel showShortcut={showShortcut} />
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
          <AcceptLabel showShortcut={showShortcut} />
        </Button>
      )}
    </div>
  );
}

export function PendingToolCallToolbar() {
  const pendingToolCalls = useAppSelector(selectPendingToolCalls);

  if (pendingToolCalls.length === 0) {
    return null;
  }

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
          <ToolCallApprovalButtons
            toolCall={toolCall}
            showShortcut={index === 0}
          />
        </div>
      ))}
    </div>
  );
}
