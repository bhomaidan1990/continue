import { ArrowRightIcon } from "@heroicons/react/24/outline";
import { ToolCallState } from "@continuedev/shared";
import { BuiltInToolNames } from "@continuedev/shared/tools/builtIn";
import { takeScreenshotTool } from "@continuedev/shared/tools/definitions/takeScreenshot";
import { useState } from "react";
import { useAppSelector } from "../../../redux/hooks";
import { isDesktopShell } from "../../../util";
import { RootState } from "../../../redux/store";
import FunctionSpecificToolCallDiv from "./FunctionSpecificToolCallDiv";
import { GroupedToolCallHeader } from "./GroupedToolCallHeader";
import { McpAppRenderer } from "./MCPAppRenderer";
import { SimpleToolCallUI } from "./SimpleToolCallUI";
import { ToolCallDisplay } from "./ToolCallDisplay";
import { ToolCallApprovalButtons } from "../../../components/mainInput/Lump/LumpToolbar/PendingToolCallToolbar";
import { getIconByName, getStatusIcon } from "./utils";

interface ToolCallDivProps {
  toolCallStates: ToolCallState[];
  historyIndex: number;
}

export function ToolCallDiv({
  toolCallStates,
  historyIndex,
}: ToolCallDivProps) {
  const [open, setOpen] = useState(true);
  const availableTools = useAppSelector(
    (state: RootState) => state.config.config.tools,
  );
  const applyStates = useAppSelector(
    (state: RootState) => state.session.codeBlockApplyStates.states,
  );

  if (!toolCallStates?.length) return null;

  const isStreamingComplete = toolCallStates.every(
    (toolCall) => toolCall.status !== "generating",
  );

  const shouldShowGroupedUI = toolCallStates.length > 1 && isStreamingComplete;
  const activeCalls = toolCallStates.filter(
    (call) => call.status !== "canceled",
  );
  const pendingCalls = toolCallStates.filter((call) => call.status !== "done");

  const renderToolCall = (toolCallState: ToolCallState) => {
    const functionName = toolCallState.toolCall.function?.name;
    const tool =
      availableTools.find((tool) => functionName === tool.function.name) ??
      (functionName === BuiltInToolNames.TakeScreenshot
        ? takeScreenshotTool
        : undefined);
    const icon =
      functionName && tool?.toolCallIcon
        ? getIconByName(tool.toolCallIcon)
        : undefined;

    if (toolCallState.mcpUiState) {
      return (
        <ToolCallDisplay
          icon={getStatusIcon(toolCallState.status)}
          tool={tool}
          toolCallState={toolCallState}
          historyIndex={historyIndex}
        >
          <McpAppRenderer toolCallState={toolCallState} />
        </ToolCallDisplay>
      );
    }

    if (icon) {
      return (
        <SimpleToolCallUI
          tool={tool}
          toolCallState={toolCallState}
          icon={toolCallState.status === "generated" ? ArrowRightIcon : icon}
          historyIndex={historyIndex}
        />
      );
    }

    // Trying this out while it's an experimental feature
    // Obviously missing the truncate and args buttons
    // All the info from args is displayed here
    // But we'd need a nicer place to put the truncate button and the X icon when tool call fails
    if (
      functionName === BuiltInToolNames.SingleFindAndReplace ||
      functionName === BuiltInToolNames.MultiEdit ||
      functionName === BuiltInToolNames.RunTerminalCommand
    ) {
      return (
        <div className="flex flex-col px-1">
          <FunctionSpecificToolCallDiv
            toolCallState={toolCallState}
            historyIndex={historyIndex}
          />
        </div>
      );
    }

    return (
      <ToolCallDisplay
        icon={getStatusIcon(toolCallState.status)}
        tool={tool}
        toolCallState={toolCallState}
        historyIndex={historyIndex}
      >
        <FunctionSpecificToolCallDiv
          toolCallState={toolCallState}
          historyIndex={historyIndex}
        />
      </ToolCallDisplay>
    );
  };

  if (isDesktopShell()) {
    // Design page 1: file edits are represented by the Edited card +
    // Changes panel, not per-edit tool rows. Keep the row only while it
    // needs the user (permission) or failed/was canceled.
    const editTools = new Set<string>([
      BuiltInToolNames.SingleFindAndReplace,
      BuiltInToolNames.MultiEdit,
      BuiltInToolNames.EditExistingFile,
      BuiltInToolNames.CreateNewFile,
    ]);
    const visible = toolCallStates.filter((call) => {
      if (!editTools.has(call.toolCall.function?.name ?? "")) {
        return true;
      }
      // A rejected diff is carried by the Edited card ("rejected");
      // other failures keep their row so the error stays visible.
      const rejected = applyStates.some(
        (state) =>
          state.toolCallId === call.toolCallId &&
          state.status === "closed" &&
          state.txOutcome &&
          state.txOutcome !== "applied",
      );
      if (rejected) {
        return false;
      }
      return (
        call.status === "generated" ||
        call.status === "generating" ||
        call.status === "errored" ||
        call.status === "canceled"
      );
    });
    if (visible.length === 0) {
      return null;
    }
    return (
      <div
        className="mx-4 divide-y divide-solid divide-vsc-input-border rounded-xl border border-solid border-vsc-input-border bg-[#f1f3f8] px-4 dark:bg-[#10131a]"
        data-testid="tool-call-group"
      >
        {visible.map((toolCallState) => (
          <div
            className="flex items-start gap-2 py-1"
            key={toolCallState.toolCallId}
          >
            <div className="min-w-0 flex-1">
              {renderToolCall(toolCallState)}
            </div>
            {toolCallState.status === "generated" && (
              <ToolCallApprovalButtons toolCall={toolCallState} />
            )}
          </div>
        ))}
      </div>
    );
  }

  if (shouldShowGroupedUI) {
    return (
      <div className="rounded-lg border border-border px-4 py-3 pb-0">
        <GroupedToolCallHeader
          toolCallStates={toolCallStates}
          activeCalls={pendingCalls.length > 0 ? pendingCalls : activeCalls}
          open={open}
          onToggle={() => setOpen(!open)}
        />
        <div
          className={`overflow-y-auto transition-all duration-300 ease-in-out ${
            open ? "max-h-[50vh] opacity-100" : "max-h-0 opacity-0"
          }`}
        >
          {toolCallStates.map((toolCallState) => (
            <div className="py-1 pl-6" key={toolCallState.toolCallId}>
              {renderToolCall(toolCallState)}
            </div>
          ))}
        </div>
      </div>
    );
  }

  return toolCallStates.map((toolCallState) => (
    <div className="py-1" key={toolCallState.toolCallId}>
      {renderToolCall(toolCallState)}
    </div>
  ));
}
