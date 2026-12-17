import { resolveAutoCompactSettings } from "@continuedev/shared/util/compactionPolicy";
import { BookmarkIcon } from "@heroicons/react/24/outline";
import { useContext, useEffect, useMemo, useRef, useState } from "react";
import { IdeMessengerContext } from "../../context/IdeMessenger";
import { useAppDispatch, useAppSelector } from "../../redux/hooks";
import {
  setDialogMessage,
  setMemoryEnabled,
  setShowDialog,
} from "../../redux/slices/uiSlice";
import ContextXrayDialog from "../ContextXray/ContextXrayDialog";
import { ToolTip } from "../gui/Tooltip";

export function MemoryToggle() {
  const messenger = useContext(IdeMessengerContext);
  const dispatch = useAppDispatch();
  const enabled = useAppSelector((state) => state.ui.memoryEnabled);
  const [pending, setPending] = useState(true);
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    void messenger.request("memory/enabled", undefined).then((result) => {
      if (!active) return;
      if (result.status === "success")
        dispatch(setMemoryEnabled(result.content));
      else setError(result.error);
      setPending(false);
    });
    return () => {
      active = false;
    };
  }, [dispatch, messenger]);

  async function toggle() {
    setPending(true);
    const result = await messenger.request("memory/setEnabled", {
      enabled: !enabled,
    });
    if (result.status === "success") {
      dispatch(setMemoryEnabled(result.content));
      setError("");
    } else setError(result.error);
    setPending(false);
  }

  return (
    <button
      type="button"
      aria-label="Workspace memory"
      aria-pressed={!!enabled}
      title={
        error ||
        `Memory ${enabled ? "on" : "off"}. ${enabled ? "Stop" : "Enable"} automatic workspace saves and recall, including shared preferences.`
      }
      disabled={pending || enabled === undefined}
      onClick={() => void toggle()}
      className="flex w-fit shrink-0 cursor-pointer items-center gap-1 rounded border-none bg-transparent p-1 text-xs text-description hover:text-link focus-visible:outline disabled:opacity-50"
    >
      <BookmarkIcon
        className={`h-4 w-4 ${enabled ? "fill-current text-link" : ""}`}
        aria-hidden="true"
      />
      {error ? "Unavailable" : enabled ? "On" : "Off"}
    </button>
  );
}

const ContextMeter = ({ showLabel }: { showLabel: boolean }) => {
  const dispatch = useAppDispatch();
  const contextPercentage = useAppSelector(
    (state) => state.session.contextPercentage,
  );
  const selectedChatModel = useAppSelector(
    (state) => state.config.config.selectedModelByRole.chat?.model,
  );
  const previousHistoryLength = useRef<number | null>(null);
  const previousSelectedChatModel = useRef<string | null>(null);
  const history = useAppSelector((state) => state.session.history);
  const percent = Math.round((contextPercentage ?? 0) * 100);
  const isPruned = useAppSelector((state) => state.session.isPruned);
  // Primitive selectors: resolveAutoCompactSettings returns a fresh object.
  const autoCompactEnabled = useAppSelector(
    (state) =>
      resolveAutoCompactSettings(state.config.config.experimental).enabled,
  );
  const autoCompactThresholdPercent = useAppSelector(
    (state) =>
      resolveAutoCompactSettings(state.config.config.experimental)
        .thresholdPercent,
  );

  const isDifferentModelAndSameHistory = useMemo(() => {
    if (!selectedChatModel) return false;
    // only reset if history changes
    if (previousHistoryLength.current !== history.length) {
      previousHistoryLength.current = history.length;
      previousSelectedChatModel.current = selectedChatModel;
      return false;
    }
    return previousSelectedChatModel.current !== selectedChatModel;
  }, [history.length, selectedChatModel]);

  if (contextPercentage === undefined) {
    return null;
  }

  // if user changed to a different model, we shouldn't show the context status until the user sends a new message
  if (isDifferentModelAndSameHistory) {
    return null;
  }

  const barColorClass = isPruned
    ? "bg-error"
    : autoCompactEnabled && percent >= autoCompactThresholdPercent
      ? "bg-warning"
      : "bg-description";

  const openXray = () => {
    dispatch(setDialogMessage(<ContextXrayDialog />));
    dispatch(setShowDialog(true));
  };

  return (
    <div className="flex items-center gap-1.5">
      <ToolTip
        closeEvents={{
          mouseleave: true,
          click: true,
          mouseup: false,
        }}
        clickable
        content={
          <div className="flex flex-col gap-0 text-left text-xs">
            <span className="inline-block">
              {`${percent}% of context filled.`}
            </span>
            {isPruned && (
              <span className="inline-block">
                {`Oldest messages are being removed.`}
              </span>
            )}
            <button
              type="button"
              className="inline-block cursor-pointer border-none bg-transparent p-0 text-left text-inherit underline hover:text-link"
              onClick={openXray}
            >
              Open Context X-Ray
            </button>
          </div>
        }
      >
        <div
          className="relative h-[14px] w-[7px] cursor-pointer rounded-[1px] border-[0.5px] border-solid border-command-border md:h-[10px] md:w-[5px]"
          onClick={openXray}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              openXray();
            }
          }}
          role="button"
          tabIndex={0}
          data-testid="context-xray-button"
          aria-label={`Context ${percent}% full. Open Context X-Ray`}
          title="Context X-Ray"
        >
          <div
            className={`transition-height absolute bottom-0 left-0 w-full duration-300 ease-in-out ${barColorClass}`}
            style={{ height: `${Math.min(100, percent)}%` }}
          />
        </div>
      </ToolTip>
      {showLabel && <span>{percent}% context</span>}
    </div>
  );
};

export default function ContextStatus({
  showLabel = false,
}: {
  showLabel?: boolean;
}) {
  return (
    <>
      {showLabel && <MemoryToggle />}
      <ContextMeter showLabel={showLabel} />
    </>
  );
}
