import { CheckIcon, XMarkIcon } from "@heroicons/react/24/outline";
import { ApplyState } from "@continuedev/shared";
import { useContext } from "react";
import { IdeMessengerContext } from "../context/IdeMessenger";
import { useAppDispatch } from "../redux/hooks";
import { cancelToolCall } from "../redux/slices/sessionSlice";
import { getMetaKeyLabel } from "../util";
import { ToolTip } from "./gui/Tooltip";

export interface AcceptRejectAllButtonsProps {
  applyStates: ApplyState[];
  onAcceptOrReject?: (outcome: AcceptOrRejectOutcome) => void;
  /**
   * Distinguishes simultaneous instances (e.g. ChangesPanel header,
   * per-file rows, and the Lump toolbar) so their data-testid values
   * stay unique in the DOM. Omit for the historical edit-* ids.
   */
  testIdPrefix?: string;
  /** "labeled": Reject all / Accept all pills. "icon": ✓ / ✕ squares. */
  variant?: "default" | "labeled" | "icon";
}

export type AcceptOrRejectOutcome = "acceptDiff" | "rejectDiff";

export default function AcceptRejectAllButtons({
  applyStates,
  onAcceptOrReject,
  testIdPrefix,
  variant = "default",
}: AcceptRejectAllButtonsProps) {
  const pendingApplyStates = applyStates.filter(
    (state) => state.status === "done",
  );
  const ideMessenger = useContext(IdeMessengerContext);
  const dispatch = useAppDispatch();
  async function handleAcceptOrReject(status: AcceptOrRejectOutcome) {
    // For reject operations, cancel all tool calls associated with pending apply states
    if (status === "rejectDiff") {
      for (const applyState of pendingApplyStates) {
        if (applyState.toolCallId && applyState.status === "done") {
          dispatch(
            cancelToolCall({
              toolCallId: applyState.toolCallId,
            }),
          );
        }
      }
    }

    // Process all pending apply states
    for (const {
      filepath = "",
      streamId,
      txId,
      workspaceId,
      engineGeneration,
    } of pendingApplyStates) {
      ideMessenger.post(status, {
        filepath,
        streamId,
        txId,
        workspaceId,
        engineGeneration,
      });
    }

    if (onAcceptOrReject) {
      onAcceptOrReject(status);
    }
  }

  const rejectShortcut = `${getMetaKeyLabel()}⇧⌫`;
  const acceptShortcut = `${getMetaKeyLabel()}⇧⏎`;

  if (variant !== "default") {
    const labeled = variant === "labeled";
    return (
      <div
        className={`flex flex-row items-center gap-2 ${labeled ? "" : "flex-row-reverse"}`}
        data-testid={
          testIdPrefix
            ? `${testIdPrefix}-accept-reject-all-buttons`
            : "accept-reject-all-buttons"
        }
      >
        <button
          type="button"
          aria-label={labeled ? "Reject all" : "Reject"}
          title={labeled ? "Reject all" : "Reject"}
          className={
            labeled
              ? "cursor-pointer whitespace-nowrap rounded-lg border border-solid border-[#f26d6d55] bg-transparent px-2.5 py-1 text-[13px] text-error hover:brightness-125"
              : "flex h-6 w-6 cursor-pointer items-center justify-center rounded-md border border-solid border-[#f26d6d55] bg-[#fde8e8] text-error hover:brightness-125 dark:bg-[#2a1418]"
          }
          onClick={() => handleAcceptOrReject("rejectDiff")}
          data-testid={
            testIdPrefix
              ? `${testIdPrefix}-reject-button`
              : "edit-reject-button"
          }
        >
          {labeled ? "Reject all" : <XMarkIcon className="h-3.5 w-3.5" />}
        </button>
        <button
          type="button"
          aria-label={labeled ? "Accept all" : "Accept"}
          title={labeled ? "Accept all" : "Accept"}
          className={
            labeled
              ? "cursor-pointer whitespace-nowrap rounded-lg border-none bg-[#1f9d63] px-2.5 py-1 text-[13px] font-medium text-white hover:brightness-110"
              : "flex h-6 w-6 cursor-pointer items-center justify-center rounded-md border border-solid border-[#3ecf8e55] bg-[#dcf3e8] text-success hover:brightness-125 dark:bg-[#12251d]"
          }
          onClick={() => handleAcceptOrReject("acceptDiff")}
          data-testid={
            testIdPrefix
              ? `${testIdPrefix}-accept-button`
              : "edit-accept-button"
          }
        >
          {labeled ? "Accept all" : <CheckIcon className="h-3.5 w-3.5" />}
        </button>
      </div>
    );
  }

  return (
    <div
      className="flex flex-row items-center justify-evenly gap-3 px-3"
      data-testid={
        testIdPrefix
          ? `${testIdPrefix}-accept-reject-all-buttons`
          : "accept-reject-all-buttons"
      }
    >
      <ToolTip content={`Reject All (${rejectShortcut})`}>
        <button
          className="flex cursor-pointer flex-row flex-wrap justify-center gap-1 border-none bg-transparent p-0 text-xs text-foreground opacity-80 hover:opacity-100 hover:brightness-125"
          onClick={() => handleAcceptOrReject("rejectDiff")}
          data-testid={
            testIdPrefix
              ? `${testIdPrefix}-reject-button`
              : "edit-reject-button"
          }
        >
          <div className="flex flex-row items-center gap-1">
            <XMarkIcon className="h-4 w-4 text-error" />
            <span className="hidden sm:inline">Reject</span>
            <span className="-ml-1.5 hidden scale-75 text-xs text-lightgray md:inline">
              {rejectShortcut}
            </span>
          </div>
        </button>
      </ToolTip>

      <ToolTip content={`Accept All (${acceptShortcut})`}>
        <button
          className="flex cursor-pointer flex-row flex-wrap justify-center gap-1 border-none bg-transparent p-0 text-xs text-foreground opacity-80 hover:opacity-100 hover:brightness-125"
          onClick={() => handleAcceptOrReject("acceptDiff")}
          data-testid={
            testIdPrefix
              ? `${testIdPrefix}-accept-button`
              : "edit-accept-button"
          }
        >
          <div className="flex flex-row items-center gap-1">
            <CheckIcon className="h-4 w-4 text-success" />
            <span className="hidden sm:inline">Accept</span>
            <span className="-ml-1.5 hidden scale-75 text-xs text-lightgray md:inline">
              {acceptShortcut}
            </span>
          </div>
        </button>
      </ToolTip>
    </div>
  );
}
