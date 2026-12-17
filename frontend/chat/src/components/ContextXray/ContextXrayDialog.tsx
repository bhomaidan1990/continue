// Design adapted from aaif-goose/goose (Apache-2.0) Context X-Ray
// (ui/desktop/src/components/context_xray): capacity meter + per-category
// breakdown. Reimplemented in Continue's component style; no goose code or
// branding copied.

import {
  SharedConfigSchema,
  modifyAnyConfigWithSharedConfig,
} from "@continuedev/shared/config/sharedConfig";
import {
  MAX_AUTO_COMPACT_THRESHOLD_PERCENT,
  MIN_AUTO_COMPACT_THRESHOLD_PERCENT,
  resolveAutoCompactSettings,
} from "@continuedev/shared/util/compactionPolicy";
import { useContext, useEffect, useState } from "react";
import { IdeMessengerContext } from "../../context/IdeMessenger";
import { useAppDispatch, useAppSelector } from "../../redux/hooks";
import { updateConfig } from "../../redux/slices/configSlice";
import { setShowDialog } from "../../redux/slices/uiSlice";
import { saveCurrentSession } from "../../redux/thunks/session";
import { useCompactConversation } from "../../util/compactConversation";
import {
  categoryRows,
  formatTokens,
  parseAutoCompactThresholdInput,
} from "./format";

export default function ContextXrayDialog() {
  const dispatch = useAppDispatch();
  const ideMessenger = useContext(IdeMessengerContext);
  const config = useAppSelector((state) => state.config.config);
  const breakdown = useAppSelector((state) => state.session.contextBreakdown);
  const isPruned = useAppSelector((state) => state.session.isPruned);
  const historyLength = useAppSelector((state) => state.session.history.length);
  const isCompacting = useAppSelector((state) =>
    Object.values(state.session.compactionLoading).some(Boolean),
  );
  const compactConversation = useCompactConversation();

  const settings = resolveAutoCompactSettings(config.experimental);

  // Local text state: committing on every keystroke rewrote "5" (typing 50)
  // to the clamped 50, then "500" to 95. Commit on blur/Enter instead.
  const [thresholdText, setThresholdText] = useState(
    String(settings.thresholdPercent),
  );
  useEffect(() => {
    setThresholdText(String(settings.thresholdPercent));
  }, [settings.thresholdPercent]);

  function commitThreshold() {
    const value = parseAutoCompactThresholdInput(thresholdText);
    if (value === undefined) {
      setThresholdText(String(settings.thresholdPercent));
      return;
    }
    setThresholdText(String(value));
    if (value !== settings.thresholdPercent) {
      handleUpdate({ autoCompactThresholdPercent: value });
    }
  }

  function handleUpdate(sharedConfig: SharedConfigSchema) {
    dispatch(
      updateConfig(modifyAnyConfigWithSharedConfig(config, sharedConfig)),
    );
    ideMessenger.post("config/updateSharedConfig", sharedConfig);
  }

  const percent = breakdown ? Math.round(breakdown.contextPercentage * 100) : 0;
  const rows = breakdown ? categoryRows(breakdown) : [];

  return (
    <div className="box-border w-[420px] max-w-full px-4 py-3 text-left">
      <div className="mb-1 text-sm font-semibold">Context X-Ray</div>
      {!breakdown ? (
        <div className="text-xs text-description">
          No request breakdown available for this session. Send a message to see
          what was included.
        </div>
      ) : (
        <>
          <div className="mb-2 text-xs text-description">
            Estimated input: {breakdown.totalTokens.toLocaleString()} of{" "}
            {breakdown.availableTokens.toLocaleString()} usable tokens (
            {percent}%).{" "}
            {Math.max(
              0,
              breakdown.availableTokens - breakdown.totalTokens,
            ).toLocaleString()}{" "}
            tokens remaining.
            {breakdown.outputReserve === undefined &&
            breakdown.contextLength &&
            breakdown.contextLength > breakdown.availableTokens
              ? ` ${formatTokens(breakdown.contextLength - breakdown.availableTokens)} reserved for output and safety.`
              : ""}
          </div>
          {breakdown.demandTokens !== undefined && (
            <dl className="mb-3 mt-0 grid grid-cols-[1fr_auto] gap-x-2 gap-y-1 text-xs tabular-nums">
              <dt>Estimated input before pruning</dt>
              <dd className="m-0 text-right">
                {breakdown.demandTokens.toLocaleString()}
              </dd>
              <dt>Effective window</dt>
              <dd className="m-0 text-right">
                {breakdown.contextLength?.toLocaleString() ?? "Unknown"}
              </dd>
              <dt>Reserved for response / safety</dt>
              <dd className="m-0 text-right">
                {breakdown.outputReserve?.toLocaleString()} /{" "}
                {breakdown.safetyTokens?.toLocaleString()}
              </dd>
              {breakdown.providerUsage && (
                <>
                  <dt>Provider-reported input / output</dt>
                  <dd className="m-0 text-right">
                    {breakdown.providerUsage.promptTokens.toLocaleString()} /{" "}
                    {breakdown.providerUsage.completionTokens.toLocaleString()}
                  </dd>
                </>
              )}
            </dl>
          )}
          {/* Capacity meter: one segment per category */}
          <div
            className="flex h-3 w-full overflow-hidden rounded border border-solid border-command-border"
            role="img"
            aria-label={`Context ${percent}% full`}
          >
            {rows.map((row) => (
              <div
                key={row.category}
                style={{
                  width: `${Math.min(100, row.percentOfAvailable)}%`,
                  backgroundColor: row.color,
                }}
                title={`${row.label}: ${row.tokens} tokens`}
              />
            ))}
          </div>
          <div className="mt-3 flex flex-col gap-1">
            <div className="text-xs font-semibold">
              Included in the last request
            </div>
            {rows.map((row) => (
              <div
                key={row.category}
                className="flex items-center gap-2 text-xs"
              >
                <span
                  className="inline-block h-2 w-2 shrink-0 rounded-sm"
                  style={{ backgroundColor: row.color }}
                />
                <span className="flex-1">{row.label}</span>
                <span className="text-description">
                  {row.tokens.toLocaleString()} tokens (
                  {row.percentOfTotal.toFixed(1)}%)
                </span>
              </div>
            ))}
          </div>
          {!!breakdown.recalledMemory?.length && (
            <details className="mt-3 text-xs">
              <summary className="cursor-pointer">
                Recalled memory ({breakdown.recalledMemory.length})
              </summary>
              <ul className="max-h-40 overflow-auto break-words pl-4">
                {breakdown.recalledMemory.map((text) => (
                  <li key={text}>{text}</li>
                ))}
              </ul>
            </details>
          )}
          <div className="mt-3 text-xs font-semibold">
            Omissions and summaries
          </div>
          {isPruned || breakdown.prunedTokens > 0 ? (
            <div className="mt-1 text-xs text-description">
              {breakdown.prunedTokens.toLocaleString()} tokens dropped from
              history or optional evidence to fit the input budget.
            </div>
          ) : (
            <div className="mt-1 text-xs text-description">
              No messages pruned for space.
            </div>
          )}
          {breakdown.summarizedToolOutputs > 0 && (
            <div className="mt-2 text-xs text-description">
              {breakdown.summarizedToolOutputs} older tool output
              {breakdown.summarizedToolOutputs === 1 ? "" : "s"} summarized in
              the request; originals remain in history.
            </div>
          )}
        </>
      )}

      <div className="mt-4 border-0 border-t border-solid border-border pt-3">
        <label className="flex items-center gap-2 text-xs">
          <input
            type="checkbox"
            data-testid="context-xray-auto-compact"
            checked={settings.enabled}
            onChange={(e) =>
              handleUpdate({ autoCompactEnabled: e.target.checked })
            }
          />
          Auto-compact conversation
        </label>
        <label className="mt-2 flex items-center gap-2 text-xs">
          <span className="flex-1">
            Threshold (% of usable context, {MIN_AUTO_COMPACT_THRESHOLD_PERCENT}
            –{MAX_AUTO_COMPACT_THRESHOLD_PERCENT})
          </span>
          <input
            type="number"
            className="w-16 rounded border border-solid border-vsc-input-border bg-vsc-input-background px-1 py-0.5 text-right text-foreground disabled:opacity-50"
            min={MIN_AUTO_COMPACT_THRESHOLD_PERCENT}
            max={MAX_AUTO_COMPACT_THRESHOLD_PERCENT}
            data-testid="context-xray-threshold"
            value={thresholdText}
            disabled={!settings.enabled}
            onChange={(e) => setThresholdText(e.target.value)}
            onBlur={commitThreshold}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                commitThreshold();
              }
            }}
          />
        </label>
        <div className="mt-1 text-xs text-description">
          When the previous request filled at least this share, older history is
          replaced by a summary message before your next message. Original
          messages stay visible (dimmed); deleting the summary reverts.
        </div>
      </div>

      {historyLength > 0 && (
        <div className="mt-3 flex gap-4 text-xs">
          <button
            type="button"
            data-testid="context-xray-compact-now"
            className="cursor-pointer border-none bg-transparent p-0 text-foreground underline hover:text-link disabled:cursor-not-allowed disabled:opacity-50"
            disabled={isCompacting}
            onClick={() => {
              dispatch(setShowDialog(false));
              void compactConversation(historyLength - 1);
            }}
          >
            Compact now (/compact)
          </button>
          <button
            type="button"
            data-testid="context-xray-new-session"
            className="cursor-pointer border-none bg-transparent p-0 text-foreground underline hover:text-link"
            onClick={() => {
              dispatch(setShowDialog(false));
              void dispatch(
                saveCurrentSession({
                  openNewSession: true,
                  generateTitle: false,
                }),
              );
            }}
          >
            Start a new session
          </button>
        </div>
      )}
    </div>
  );
}
