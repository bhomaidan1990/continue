import { createAsyncThunk } from "@reduxjs/toolkit";
import {
  abortStream,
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
    extra.ideMessenger.post("subagent/cancel", {});

    // Clear any dangling incomplete tool calls, thinking messages, etc.
    dispatch(clearDanglingMessages());
  },
);
