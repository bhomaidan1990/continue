import { createAsyncThunk } from "@reduxjs/toolkit";
import { ApplyState, ApplyToFilePayload } from "@continuedev/shared";
import { EDIT_MODE_STREAM_ID } from "@continuedev/shared/edit/constants";
import { isDesktopShell } from "../../util";
import { logAgentModeEditOutcome } from "../../util/editOutcomeLogger";
import { isDelegatedTurn } from "../../util/toolCallState";
import {
  selectApplyStateByToolCallId,
  selectToolCallById,
} from "../selectors/selectToolCalls";
import { updateEditStateApplyState } from "../slices/editState";
import {
  acceptToolCall,
  errorToolCall,
  updateApplyState,
  updateToolCallOutput,
} from "../slices/sessionSlice";
import { ThunkApiType } from "../store";
import { findToolCallById, logToolUsage } from "../util";
import { exitEdit } from "./edit";
import { streamResponseAfterToolCall } from "./streamResponseAfterToolCall";

export const handleApplyStateUpdate = createAsyncThunk<
  void,
  ApplyState,
  ThunkApiType
>(
  "apply/handleStateUpdate",
  async (applyState, { dispatch, getState, extra }) => {
    if (
      applyState.sessionId &&
      applyState.sessionId !== getState().session.id
    ) {
      dispatch(updateApplyState(applyState));
      return;
    }
    // Durable edit transaction outcome (PR-2.1): a closed state is
    // only a success when the transaction actually applied. Rejected /
    // conflicted / failed / expired edits wrote nothing.
    const txApplied =
      !applyState.txOutcome || applyState.txOutcome === "applied";
    if (applyState.streamId === EDIT_MODE_STREAM_ID) {
      dispatch(updateEditStateApplyState(applyState));

      if (applyState.status === "closed") {
        const toolCallState = findToolCallById(
          getState().session.history,
          applyState.toolCallId!,
        );
        if (toolCallState) {
          logToolUsage(toolCallState, txApplied, true, extra.ideMessenger);
        }
        void dispatch(exitEdit({}));
      }
    } else {
      // chat or agent
      dispatch(updateApplyState(applyState));

      // Handle apply status updates - use toolCallId from event payload
      if (applyState.toolCallId) {
        const toolCallState = findToolCallById(
          getState().session.history,
          applyState.toolCallId,
        );

        if (
          applyState.status === "done" &&
          !applyState.restored &&
          toolCallState?.toolCall.function.name &&
          getState().ui.toolSettings[toolCallState.toolCall.function.name] ===
            "allowedWithoutPermission" &&
          !isDelegatedTurn(getState().session.history, applyState.toolCallId)
        ) {
          // Auto-accept still settles through the durable
          // transaction path (auditable, conflict-checked).
          extra.ideMessenger.post("acceptDiff", {
            streamId: applyState.streamId,
            filepath: applyState.filepath,
            txId: applyState.txId,
            workspaceId: applyState.workspaceId,
            engineGeneration: applyState.engineGeneration,
          });
        }

        if (applyState.status === "closed") {
          if (toolCallState) {
            const accepted = txApplied && toolCallState.status !== "canceled";
            if (!txApplied && toolCallState.status === "calling") {
              dispatch(errorToolCall({ toolCallId: applyState.toolCallId }));
            }

            const succeeded = accepted && toolCallState.status !== "errored";
            logToolUsage(toolCallState, succeeded, true, extra.ideMessenger);

            // Log edit outcome for Agent Mode
            const newApplyState =
              getState().session.codeBlockApplyStates.states.find(
                (s) => s.streamId === applyState.streamId,
              );
            const newState = getState();
            if (newApplyState) {
              void logAgentModeEditOutcome(
                newState.session.history,
                newState.config.config,
                toolCallState,
                newApplyState,
                succeeded,
                extra.ideMessenger,
              );
            }

            // Rejecting a diff is a tool rejection: honour the same
            // continue-after-rejection setting as cancelToolCall.
            const continueAfterRejection =
              getState().config.config.ui?.continueAfterToolRejection;
            if (accepted || continueAfterRejection) {
              if (succeeded) {
                dispatch(
                  acceptToolCall({
                    toolCallId: applyState.toolCallId,
                  }),
                );

                // Add autoformatting diff to tool output if present
                if (applyState.autoFormattingDiff) {
                  dispatch(
                    updateToolCallOutput({
                      toolCallId: applyState.toolCallId,
                      contextItems: [
                        {
                          icon: "info",
                          name: "Auto-formatting Applied",
                          description: "Editor auto-formatting changes",
                          content: `Along with your edits, the editor applied the following auto-formatting:\n\n${applyState.autoFormattingDiff}\n\n(Note: Pay close attention to changes such as single quotes being converted to double quotes, semicolons being removed or added, long lines being broken into multiple lines, adjusting indentation style, adding/removing trailing commas, etc. This will help you ensure future SEARCH/REPLACE operations to this file are accurate.)`,
                          hidden: false,
                        },
                      ],
                    }),
                  );
                } else {
                  dispatch(
                    updateToolCallOutput({
                      toolCallId: applyState.toolCallId,
                      contextItems: [
                        {
                          name: "Edit Success",
                          content: `Successfully edited ${applyState.filepath}`,
                          description: "",
                          hidden: true,
                        },
                      ],
                    }),
                  );
                }
              } else if (!accepted) {
                dispatch(
                  updateToolCallOutput({
                    toolCallId: applyState.toolCallId,
                    contextItems: [
                      {
                        name: "Edit Failed",
                        content:
                          applyState.txOutcome &&
                          applyState.txOutcome !== "rejected"
                            ? `Edit to ${applyState.filepath} was not applied: ${applyState.txOutcome}.`
                            : `The user rejected the edit to ${applyState.filepath}; the file was not changed.`,
                        description: "",
                        hidden: true,
                      },
                    ],
                  }),
                );
              }

              void dispatch(
                streamResponseAfterToolCall({
                  toolCallId: applyState.toolCallId,
                }),
              );
            }
          }
        }
      }
    }
  },
);

export const applyForEditTool = createAsyncThunk<
  void,
  ApplyToFilePayload & { toolCallId: string },
  ThunkApiType
>("apply/editTool", async (payload, { dispatch, getState, extra }) => {
  const { toolCallId, streamId } = payload;
  dispatch(
    updateApplyState({
      streamId,
      toolCallId,
      status: "not-started",
    }),
  );

  let failure: string | undefined;
  try {
    const response = await extra.ideMessenger.request(
      "applyToFile",
      isDesktopShell()
        ? { ...payload, sessionId: getState().session.id }
        : payload,
    );
    if (response.status === "error") {
      failure = response.error;
    }
  } catch (e) {
    failure = e instanceof Error ? e.message : String(e);
  }
  if (failure !== undefined) {
    const state = getState();

    const toolCallState = selectToolCallById(state, toolCallId);
    const applyState = selectApplyStateByToolCallId(state, toolCallId);
    if (
      toolCallState &&
      applyState &&
      applyState.status !== "closed" &&
      toolCallState.status === "calling"
    ) {
      dispatch(
        errorToolCall({
          toolCallId,
        }),
      );
      dispatch(
        updateToolCallOutput({
          toolCallId,
          contextItems: [
            {
              icon: "problems",
              name: "Apply Error",
              description: "Failed to apply changes",
              content: `Failed to edit ${payload.filepath}: ${failure}`,
              hidden: false,
            },
          ],
        }),
      );
      void dispatch(
        handleApplyStateUpdate({
          status: "closed",
          streamId: applyState.streamId,
          filepath: payload.filepath,
          toolCallId,
        }),
      );
    }
  }
});
