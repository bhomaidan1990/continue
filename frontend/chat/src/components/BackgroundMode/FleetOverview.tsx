import type { FleetEvent } from "@continuedev/shared/fleet/events";
import {
  FleetRecoverySummary,
  recoveryLabel,
} from "@continuedev/shared/fleet/recovery";
import type {
  FleetRun,
  WorkerRecord,
  WorkerState,
} from "@continuedev/shared/fleet/types";
import { useContext, useEffect, useRef, useState } from "react";
import { IdeMessengerContext } from "../../context/IdeMessenger";
import { useWebviewListener } from "../../hooks/useWebviewListener";
import { DashboardStatusBadge } from "../dashboard/DashboardPrimitives";
import { ModelLocationBadge } from "../modelSelection/ModelLocationBadge";
import { FleetRecipes } from "./FleetRecipes";
import { WorkerDetail } from "./WorkerDetail";

export interface FleetRunView {
  run: FleetRun;
  workers: WorkerRecord[];
}

type Filter = "all" | "active" | WorkerState;

const FILTERS: { id: Filter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "active", label: "Active" },
  { id: "queued", label: "Queued" },
  { id: "blocked", label: "Blocked" },
  { id: "completed", label: "Completed" },
  { id: "failed", label: "Failed" },
  { id: "cancelled", label: "Cancelled" },
];

const FINISHED: WorkerState[] = ["completed", "failed", "cancelled"];

function matches(worker: WorkerRecord, filter: Filter) {
  return (
    filter === "all" ||
    worker.state === (filter === "active" ? "running" : filter)
  );
}

function seconds(ms: number) {
  return ms < 60_000
    ? `${(ms / 1000).toFixed(1)}s`
    : `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`;
}

export function useFleetRuns(sessionId: string): FleetRunView[] {
  const ideMessenger = useContext(IdeMessengerContext);
  const [runs, setRuns] = useState<FleetRunView[]>([]);
  const loading = useRef(new Map<string, boolean>());
  const foreign = useRef(new Set<string>());

  const load = async (runId: string) => {
    if (loading.current.has(runId)) {
      loading.current.set(runId, true);
      return;
    }
    loading.current.set(runId, false);
    const result = await ideMessenger
      .request("fleet/getRun", { runId })
      .catch(() => undefined);
    const again = loading.current.get(runId);
    loading.current.delete(runId);
    const view = result?.status === "success" ? result.content : undefined;
    if (
      view &&
      !view.run.historical &&
      view.run.parentSessionId !== sessionId
    ) {
      foreign.current.add(runId);
    } else if (view) {
      setRuns((prev) =>
        prev.some((r) => r.run.runId === runId)
          ? prev.map((r) => (r.run.runId === runId ? view : r))
          : [...prev, view],
      );
    }
    if (again) void load(runId);
  };

  useEffect(() => {
    void ideMessenger
      .request("fleet/listRuns", { parentSessionId: sessionId })
      .then((result) => {
        if (result.status === "success") {
          result.content.forEach((run) => void load(run.runId));
        }
      })
      .catch(() => {});
  }, [ideMessenger, sessionId]);

  useWebviewListener(
    "fleet/event",
    async (event: FleetEvent) => {
      if (!foreign.current.has(event.runId)) void load(event.runId);
    },
    [ideMessenger, sessionId],
  );

  return runs;
}

function WorkerRow({
  worker,
  now,
  onOpen,
}: {
  worker: WorkerRecord;
  now: number;
  onOpen: () => void;
}) {
  const attempt = worker.attempts.at(-1)!;
  const usage = attempt.usage;
  const resource = worker.resource;
  const host = resource?.poolId.split(":").slice(1).join(":");
  const model = worker.outcome?.model ?? usage?.model ?? worker.config.model;
  const elapsed =
    attempt.startedAt === undefined
      ? `queued ${seconds(now - attempt.queuedAt)}`
      : `${seconds((attempt.endedAt ?? now) - attempt.startedAt)}${
          attempt.startedAt > attempt.queuedAt
            ? ` (queued ${seconds(attempt.startedAt - attempt.queuedAt)})`
            : ""
        }`;
  const details = [
    worker.config.dependsOn?.length &&
      `after ${worker.config.dependsOn.join(", ")}`,
    worker.phase,
    model,
    resource && `pool ${resource.poolId}`,
    elapsed,
    usage?.inputTokens !== undefined &&
      `tokens ${usage.inputTokens}/${usage.outputTokens ?? 0}${
        usage.source === "estimated" ? " est." : ""
      }`,
    usage?.contextUtilization !== undefined &&
      `context ${Math.round(usage.contextUtilization * 100)}%`,
    worker.lastActivityAt !== undefined &&
      `active ${seconds(now - worker.lastActivityAt)} ago`,
    attempt.number > 1 && `attempt ${attempt.number}`,
    worker.diff &&
      `changes ${worker.diff.totals.files} file(s) +${worker.diff.totals.additions}/-${worker.diff.totals.deletions}`,
    worker.diff && `integration ${worker.integration?.state ?? "pending"}`,
    worker.recovery &&
      worker.recovery.state !== "history" &&
      recoveryLabel(worker.recovery.state),
  ].filter(Boolean);
  return (
    <li
      className="border-0 border-t border-solid border-vsc-input-border py-1.5"
      data-testid="fleet-worker"
      data-state={worker.state}
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <DashboardStatusBadge status={worker.state} />
        <button
          type="button"
          onClick={onOpen}
          aria-label={`Open details for ${worker.config.title}`}
          className="min-w-0 flex-1 cursor-pointer truncate border-0 bg-transparent p-0 text-left font-bold text-foreground hover:underline"
        >
          {worker.config.title}
        </button>
        {resource && (
          <ModelLocationBadge
            provider={resource.provider ?? usage?.provider}
            apiBase={resource.kind === "cloud" ? undefined : `http://${host}`}
            modelTitle={model}
          />
        )}
      </div>
      <div className="text-xs text-description">{details.join(" | ")}</div>
      {worker.state !== "running" &&
        worker.state !== "queued" &&
        attempt.termination?.reason && (
          <div className="line-clamp-2 text-xs text-description">
            {attempt.termination.reason}
          </div>
        )}
    </li>
  );
}

export function FleetOverview({
  runs,
  sessionId,
}: {
  runs: FleetRunView[];
  sessionId?: string;
}) {
  const ideMessenger = useContext(IdeMessengerContext);
  const [recovery, setRecovery] = useState<FleetRecoverySummary>();
  useEffect(() => {
    void ideMessenger
      .request("fleet/recovery", undefined)
      .then((result) => {
        if (result.status === "success") setRecovery(result.content);
      })
      .catch(() => {});
  }, [ideMessenger, runs]);
  const [filter, setFilter] = useState<Filter>("all");
  const [hidden, setHidden] = useState(new Set<string>());
  const [now, setNow] = useState(Date.now());
  const [selected, setSelected] = useState<string>();
  const workers = runs.flatMap((r) => r.workers);
  const live = workers.some((w) => !FINISHED.includes(w.state));

  useEffect(() => {
    setNow(Date.now());
    if (!live) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [live, runs]);

  const open = workers.find((w) => w.workerId === selected);
  if (open) {
    return (
      <WorkerDetail
        key={open.workerId}
        worker={open}
        onBack={() => setSelected(undefined)}
      />
    );
  }

  const visible = (worker: WorkerRecord) => !hidden.has(worker.workerId);
  const finished = workers.filter(
    (w) => visible(w) && FINISHED.includes(w.state),
  );

  return (
    <section aria-label="Fleet" data-testid="fleet-overview" className="py-1">
      <FleetRecipes sessionId={sessionId} />
      {workers.length > 0 && (
        <div className="flex flex-wrap items-center gap-1" role="group">
          {FILTERS.map(({ id, label }) => (
            <button
              key={id}
              type="button"
              aria-pressed={filter === id}
              onClick={() => setFilter(id)}
              className={`cursor-pointer rounded-full border border-solid px-2 py-0.5 text-xs ${
                filter === id
                  ? "border-[#7c8cff] bg-[#e3e7f7] text-foreground dark:border-[#4b56a8] dark:bg-[#1d2340]"
                  : "border-vsc-input-border bg-transparent text-description hover:text-foreground"
              }`}
            >
              {label}{" "}
              {workers.filter((w) => visible(w) && matches(w, id)).length}
            </button>
          ))}
          {finished.length > 0 && (
            <button
              type="button"
              className="ml-auto cursor-pointer border-0 bg-transparent text-xs text-description underline hover:text-foreground"
              onClick={() =>
                setHidden(
                  new Set([...hidden, ...finished.map((w) => w.workerId)]),
                )
              }
            >
              Clear finished
            </button>
          )}
        </div>
      )}
      {recovery && recovery.orphans.length > 0 && (
        <div
          className="my-2 rounded border border-solid border-vsc-input-border px-3 py-2 text-xs"
          data-testid="fleet-orphans"
        >
          <div className="font-bold">
            Orphaned worktrees ({recovery.orphans.length})
          </div>
          <div className="text-description">
            Reported only, never auto-deleted; they may hold unreviewed changes.
          </div>
          <ul className="m-0 list-none p-0">
            {recovery.orphans.map((orphan) => (
              <li key={`${orphan.path}-${orphan.reason}`}>
                <span className="font-mono">{orphan.path}</span>
                {orphan.branch && ` (${orphan.branch})`}: {orphan.reason}
              </li>
            ))}
          </ul>
        </div>
      )}
      {runs.map(({ run, workers: runWorkers }) => {
        const shown = runWorkers.filter(
          (w) => visible(w) && matches(w, filter),
        );
        if (!shown.length) return null;
        const done = runWorkers.filter((w) =>
          FINISHED.includes(w.state),
        ).length;
        return (
          <div
            key={run.runId}
            className="my-2 rounded border border-solid border-vsc-input-border px-3 py-2 text-sm"
            data-testid="fleet-run"
          >
            <div className="text-xs text-description">
              Run {run.runId.slice(0, 8)} | {done}/{runWorkers.length} finished
              | started {seconds(now - run.createdAt)} ago
              {run.recipe &&
                ` | recipe ${run.recipe.name} v${run.recipe.version} (${run.recipe.source})`}
              {run.historical &&
                (run.legacy ? " | legacy history" : " | history")}
            </div>
            <ul className="m-0 list-none p-0">
              {shown.map((worker) => (
                <WorkerRow
                  key={worker.workerId}
                  worker={worker}
                  now={now}
                  onOpen={() => setSelected(worker.workerId)}
                />
              ))}
            </ul>
          </div>
        );
      })}
    </section>
  );
}
