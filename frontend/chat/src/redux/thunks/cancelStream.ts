import { createAsyncThunk } from "@reduxjs/toolkit";
import { BuiltInToolNames } from "@continuedev/shared/tools/builtIn";
import {
  abortStream,
  cancelToolCall,
  clearDanglingMessages,
  setInactive,
} from "../slices/sessionSlice";
import { ThunkApiType } from "../store";

export const cancelStream = createAsyncThunk<void, undefined, ThunkApiType>(
  "chat/cancelStream",
  async (messages, { dispatch, extra, getState }) => {
    dispatch(setInactive());
    dispatch(abortStream());
    // Parent Stop must reach subagents too: abortStream only stops the
    // parent LLM stream, not an in-flight delegate tools/call in core.
    // Cancelling the trees aborts child streams, denies pending
    // approvals fail-closed, and kills running terminal tools.
    extra.ideMessenger.post("subagent/cancel", {
      sessionId: getState().session.id,
    });

    // Stop must also reach tool calls already running in this turn:
    // aborting the LLM stream does not kill a calling terminal process,
    // which would otherwise run to completion into a cancelled turn.
    const calling = getState().session.history.flatMap((item) =>
      (item.toolCallStates ?? []).filter((call) => call.status === "calling"),
    );
    await Promise.all(
      calling.map(async (call) => {
        if (
          call.toolCall.function?.name === BuiltInToolNames.RunTerminalCommand
        ) {
          try {
            await extra.ideMessenger.request("process/killTerminalProcess", {
              toolCallId: call.toolCallId,
            });
          } catch (error) {
            console.error(
              `Failed to kill terminal process ${call.toolCallId}:`,
              error,
            );
          }
        }
        dispatch(cancelToolCall({ toolCallId: call.toolCallId }));
      }),
    );

    // Clear any dangling incomplete tool calls, thinking messages, etc.
    dispatch(clearDanglingMessages());
  },
);
