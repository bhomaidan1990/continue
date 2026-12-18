import {
  recoveryDecision,
  unknownOperations,
} from "@continuedev/shared/fleet/journal";
import { WorkerResult } from "@continuedev/shared/fleet/result";
import { currentAttempt } from "@continuedev/shared/fleet/types";

import { ToolImpl } from ".";
import { fleetService, WorkerRecord } from "../../fleet/fleetService";
import { getStringArg } from "../parseArgs";

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)}s`;

function poolLine(poolId: string): string {
  const { active, queued, limit } = fleetService.pools.usage(poolId);
  return `${poolId} (${active}/${limit ?? "?"} active, ${queued} queued)`;
}

export function telemetryLine(worker: WorkerRecord, now: number): string {
  const attempt = currentAttempt(worker);
  const usage = attempt.usage;
  const parts = attempt.number > 1 ? [`attempt ${attempt.number}`] : [];
  if (attempt.startedAt) {
    parts.push(
      `${seconds((attempt.endedAt ?? now) - attempt.startedAt)} (queued ${seconds(attempt.startedAt - attempt.queuedAt)})`,
    );
  }
  if (usage?.source === "provider" || usage?.source === "estimated") {
    parts.push(
      `tokens ${usage.inputTokens}/${usage.outputTokens} ${usage.source}`,
    );
    if (usage.contextUtilization !== undefined) {
      parts.push(`context ${Math.round(usage.contextUtilization * 100)}%`);
    }
  } else {
    parts.push("tokens unavailable");
  }
  parts.push(`tools ${usage?.toolCalls ?? 0}`);
  return parts.join(", ");
}

function compactResult(result: WorkerResult) {
  const diff = result.status === "failed" ? undefined : result.diff;
  const { version, ...rest } = result;
  delete (rest as { diff?: unknown }).diff;
  const compactDiff = diff && {
    ref: diff.ref,
    baseRevision: diff.baseRevision,
    files: diff.files.map(
      (file) =>
        `${file.path} (${file.status} +${file.additions}/-${file.deletions}${file.binary ? " binary" : ""})`,
    ),
    totals: diff.totals,
    uncommitted: diff.uncommitted,
    commits: diff.commits,
    validation: diff.validation,
    patchPath: diff.patchPath,
  };
  return Object.fromEntries(
    Object.entries({
      ...rest,
      ...(compactDiff && { diff: compactDiff }),
    }).filter(
      ([key, value]) =>
        key !== "artifacts" && !(Array.isArray(value) && !value.length),
    ),
  );
}

export const delegateStatusImpl: ToolImpl = async (args, extras) => {
  const runId = getStringArg(args, "runId");
  const run = fleetService.getRun(runId);
  if (
    !run ||
    (run.parentSessionId && run.parentSessionId !== extras.sessionId)
  ) {
    throw new Error(`No delegated run ${runId} in this session`);
  }
  const workerId = typeof args?.workerId === "string" ? args.workerId : "";
  if (workerId) {
    const worker = fleetService.getWorker(workerId);
    if (worker?.runId !== runId) {
      throw new Error(`No worker ${workerId} in run ${runId}`);
    }
    return [
      {
        name: worker.config.title,
        description: `Full report of worker ${workerId}`,
        content: worker.outcome?.report ?? `Worker is ${worker.state}`,
      },
    ];
  }
  const waitSeconds = Math.min(
    300,
    Math.max(0, Number(args?.waitSeconds) || 0),
  );
  await fleetService.waitForRun(runId, waitSeconds * 1000);
  const workers = fleetService.getRunWorkers(runId);
  const finished = workers.filter(
    (worker) => worker.state !== "queued" && worker.state !== "running",
  );
  const counts = workers.reduce<Record<string, number>>((acc, worker) => {
    acc[worker.state] = (acc[worker.state] ?? 0) + 1;
    return acc;
  }, {});
  const summary = `Run ${runId}: ${finished.length}/${workers.length} finished (${Object.entries(
    counts,
  )
    .map(([state, count]) => `${state} ${count}`)
    .join(
      ", ",
    )}).${finished.length < workers.length ? " Call delegate_status again later for the rest." : ""} One JSON line per worker with its v1 result; tokens are in/out; pass workerId for the full report.`;
  const runBudget = fleetService.runBudgetStatus(runId);
  const persistenceError = fleetService.getPersistenceError();
  const now = Date.now();
  const lines = workers.map((worker) =>
    JSON.stringify({
      workerId: worker.workerId,
      title: worker.config.title,
      state: worker.state,
      model: worker.outcome?.model,
      pool: worker.resource && poolLine(worker.resource.poolId),
      telemetry: telemetryLine(worker, now),
      budget: fleetService.budgetStatus(worker),
      ...(worker.recovery
        ? {
            recovery: {
              state: worker.recovery.state,
              ...(worker.recovery.reasons.length
                ? { reasons: worker.recovery.reasons }
                : {}),
              ...(worker.recovery.pendingApproval
                ? { pendingApproval: worker.recovery.pendingApproval }
                : {}),
            },
          }
        : {}),
      ...(worker.checkpoint
        ? {
            checkpoint: {
              boundary: worker.checkpoint.boundary,
              attempt: worker.checkpoint.attempt,
              step: worker.checkpoint.progress.step,
              toolCalls: worker.checkpoint.progress.toolCalls,
              journalOperations: worker.checkpoint.journal.operationCount,
              eventSeq: worker.checkpoint.session.eventSeq,
              restorable: worker.checkpointValidation?.restorable,
              ...(worker.checkpointValidation?.reasons.length
                ? { reasons: worker.checkpointValidation.reasons }
                : {}),
            },
          }
        : {}),
      ...(unknownOperations(worker.operations).length
        ? {
            unknownOperations: unknownOperations(worker.operations).map(
              (operation) => ({
                operationId: operation.operationId,
                toolName: operation.toolName,
                state: operation.state,
                recovery: recoveryDecision(operation),
              }),
            ),
          }
        : {}),
      ...(worker.outcome?.result
        ? { result: compactResult(worker.outcome.result) }
        : worker.outcome && { report: worker.outcome.report }),
    }),
  );
  return [
    {
      name: "Subagent run",
      description: `${finished.length}/${workers.length} subagent(s) finished`,
      content: [
        [
          summary,
          runBudget && `Run budget: ${runBudget}.`,
          persistenceError &&
            `Warning: durable event persistence failed: ${persistenceError}`,
          workers.some(
            (worker) => unknownOperations(worker.operations).length,
          ) &&
            "Warning: some tool operations have unknown outcomes after interruption; they were not re-executed and need manual review (see unknownOperations per worker).",
        ]
          .filter(Boolean)
          .join(" "),
        ...lines,
      ].join("\n"),
    },
  ];
};
