import { describeCron, isValidCron } from "@continuedev/shared/scheduler/cron";
import type {
  Schedule,
  ScheduleRun,
  SchedulerState,
} from "@continuedev/shared/scheduler/types";
import { useCallback, useContext, useEffect, useState } from "react";

import { IdeMessengerContext } from "../../context/IdeMessenger";

import { CronPicker } from "./CronPicker";

/**
 * Schedules list + create form + run history.
 *
 * Design adapted from aaif-goose/goose schedule GUI (Apache-2.0):
 * https://github.com/aaif-goose/goose/tree/main/ui/desktop/src/components/schedule
 * Reimplemented in Continue's component style; no goose code copied.
 *
 * The scheduler is off by default and only fires while the desktop
 * app/engine is running. Unattended runs are chat-only: no tools/MCP
 * approvals are bypassed (see shared/scheduler/types.ts).
 */
export function SchedulePanel() {
  const ideMessenger = useContext(IdeMessengerContext);
  const [state, setState] = useState<SchedulerState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [cron, setCron] = useState("* * * * *");
  const [source, setSource] = useState<"prompt" | "recipe">("prompt");
  const [prompt, setPrompt] = useState("");
  const [recipePath, setRecipePath] = useState("");
  const [missed, setMissed] = useState<"skip" | "run-once">("skip");
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    const result = await ideMessenger.request("scheduler/list", undefined);
    if (result.status === "success") {
      setState(result.content);
      setError(null);
    } else {
      setError(result.error ?? "Failed to load schedules");
    }
  }, [ideMessenger]);

  useEffect(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), 15_000);
    return () => clearInterval(timer);
  }, [refresh]);

  const act = async (fn: () => Promise<void>) => {
    setBusy(true);
    try {
      await fn();
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const create = () =>
    act(async () => {
      const result = await ideMessenger.request("scheduler/create", {
        name: name.trim() || "Untitled schedule",
        cron,
        prompt: source === "prompt" ? prompt : undefined,
        recipePath: source === "recipe" ? recipePath : undefined,
        missedRunPolicy: missed,
        enabled: false,
      });
      if (result.status !== "success") {
        throw new Error(result.error ?? "Failed to create schedule");
      }
      setName("");
      setPrompt("");
      setRecipePath("");
    });

  const canCreate =
    isValidCron(cron) &&
    (source === "prompt" ? prompt.trim() : recipePath.trim());

  return (
    <div className="flex flex-col gap-4">
      <div>
        <h2 className="text-base font-semibold">Schedules</h2>
        <p className="text-xs text-description">
          Run a prompt or recipe file on a cron schedule. Schedules only fire
          while the desktop app/engine is running — closing it pauses them. Runs
          are chat-only: no tools are executed unattended and MCP
          trust/permission defaults are never bypassed.
        </p>
      </div>

      {error && <div className="text-sm text-error">{error}</div>}

      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          checked={state?.enabled ?? false}
          disabled={busy || !state}
          onChange={(e) =>
            void act(async () => {
              await ideMessenger.request("scheduler/setEnabled", {
                enabled: e.target.checked,
              });
            })
          }
        />
        Scheduler enabled (off by default)
      </label>

      <div className="flex flex-col gap-2">
        {(state?.schedules ?? []).map((schedule) => (
          <ScheduleRow
            key={schedule.id}
            schedule={schedule}
            busy={busy}
            onToggle={(enabled) =>
              void act(async () => {
                await ideMessenger.request("scheduler/update", {
                  id: schedule.id,
                  patch: { enabled },
                });
              })
            }
            onRunNow={() =>
              void act(async () => {
                const result = await ideMessenger.request("scheduler/runNow", {
                  id: schedule.id,
                });
                if (result.status !== "success") {
                  throw new Error(result.error ?? "Run failed");
                }
              })
            }
            onDelete={() =>
              void act(async () => {
                await ideMessenger.request("scheduler/delete", {
                  id: schedule.id,
                });
              })
            }
          />
        ))}
        {state && state.schedules.length === 0 && (
          <div className="text-sm text-description">No schedules yet.</div>
        )}
      </div>

      <div className="flex flex-col gap-2 rounded border border-solid border-border p-3">
        <div className="text-sm font-semibold">New schedule</div>
        <input
          className="text-vsc-input-foreground rounded border border-solid border-vsc-input-border bg-vsc-input-background px-2 py-1 text-sm"
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="Name"
          aria-label="Schedule name"
        />
        <CronPicker value={cron} onChange={setCron} />
        <div className="flex gap-3 text-sm">
          <label className="flex items-center gap-1">
            <input
              type="radio"
              checked={source === "prompt"}
              onChange={() => setSource("prompt")}
            />
            Prompt
          </label>
          <label className="flex items-center gap-1">
            <input
              type="radio"
              checked={source === "recipe"}
              onChange={() => setSource("recipe")}
            />
            Recipe file
          </label>
        </div>
        {source === "prompt" ? (
          <textarea
            className="text-vsc-input-foreground rounded border border-solid border-vsc-input-border bg-vsc-input-background px-2 py-1 text-sm"
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            placeholder="Prompt to run unattended (chat-only, no tools)"
            rows={3}
            aria-label="Prompt"
          />
        ) : (
          <input
            className="text-vsc-input-foreground rounded border border-solid border-vsc-input-border bg-vsc-input-background px-2 py-1 text-sm"
            value={recipePath}
            onChange={(e) => setRecipePath(e.target.value)}
            placeholder="/path/to/recipe.yaml"
            aria-label="Recipe file path"
          />
        )}
        <label className="flex items-center gap-2 text-xs text-description">
          If the app was closed at fire time:
          <select
            className="text-vsc-input-foreground rounded border border-solid border-vsc-input-border bg-vsc-input-background px-1 py-0.5"
            value={missed}
            onChange={(e) => setMissed(e.target.value as "skip" | "run-once")}
          >
            <option value="skip">Skip missed run</option>
            <option value="run-once">Run once on next start</option>
          </select>
        </label>
        <button
          className="bg-vsc-button-background text-vsc-button-foreground w-fit rounded px-3 py-1 text-sm disabled:opacity-50"
          disabled={busy || !canCreate}
          onClick={() => void create()}
        >
          Create (disabled until you enable it)
        </button>
      </div>

      <div>
        <div className="text-sm font-semibold">Run history</div>
        <div className="flex flex-col gap-1">
          {(state?.runs ?? [])
            .slice()
            .reverse()
            .slice(0, 20)
            .map((run) => (
              <RunRow key={run.id} run={run} />
            ))}
          {state && state.runs.length === 0 && (
            <div className="text-sm text-description">No runs yet.</div>
          )}
        </div>
      </div>
    </div>
  );
}

function ScheduleRow({
  schedule,
  busy,
  onToggle,
  onRunNow,
  onDelete,
}: {
  schedule: Schedule;
  busy: boolean;
  onToggle: (enabled: boolean) => void;
  onRunNow: () => void;
  onDelete: () => void;
}) {
  return (
    <div className="flex items-center gap-3 rounded border border-solid border-border p-2 text-sm">
      <input
        type="checkbox"
        checked={schedule.enabled}
        disabled={busy}
        onChange={(e) => onToggle(e.target.checked)}
        aria-label={`Enable ${schedule.name}`}
      />
      <div className="min-w-0 flex-1">
        <div className="truncate font-medium">{schedule.name}</div>
        <div className="text-xs text-description">
          {describeCron(schedule.cron)} ·{" "}
          {schedule.recipePath
            ? `recipe: ${schedule.recipePath}`
            : "inline prompt"}{" "}
          · missed: {schedule.missedRunPolicy}
          {schedule.nextRunAt
            ? ` · next ${new Date(schedule.nextRunAt).toLocaleString()}`
            : ""}
          {schedule.lastRunAt
            ? ` · last ${new Date(schedule.lastRunAt).toLocaleString()}`
            : ""}
        </div>
      </div>
      <button
        className="text-xs text-description hover:text-foreground"
        disabled={busy}
        onClick={onRunNow}
      >
        Run now
      </button>
      <button
        className="text-xs text-description hover:text-error"
        disabled={busy}
        onClick={onDelete}
      >
        Delete
      </button>
    </div>
  );
}

function RunRow({ run }: { run: ScheduleRun }) {
  const [expanded, setExpanded] = useState(false);
  return (
    <div className="rounded border border-solid border-border p-2 text-xs">
      <button
        className="flex w-full items-center gap-2 text-left"
        onClick={() => setExpanded(!expanded)}
      >
        <span>{run.status}</span>
        <span className="font-medium">{run.scheduleName}</span>
        <span className="text-description">
          {new Date(run.startedAt).toLocaleString()} · {run.trigger}
          {run.exitCode !== undefined ? ` · exit ${run.exitCode}` : ""}
          {run.modelTitle ? ` · ${run.modelTitle}` : ""}
          {run.recipeName ? ` · recipe ${run.recipeName}` : ""}
          {run.mode ? ` · ${run.mode}` : ""}
          {run.recipeDenied ? " · denied" : ""}
        </span>
      </button>
      {expanded && (
        <pre className="thin-scrollbar mt-1 max-h-48 overflow-auto whitespace-pre-wrap">
          {run.error ?? run.output ?? "(no output)"}
        </pre>
      )}
    </div>
  );
}
