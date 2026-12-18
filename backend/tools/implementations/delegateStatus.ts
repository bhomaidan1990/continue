import {
  currentAttempt,
  TERMINAL_WORKER_STATES,
} from "@continuedev/shared/fleet/types";

import { ToolImpl } from ".";
import { fleetService, WorkerRecord } from "../../fleet/fleetService";
import { getStringArg } from "../parseArgs";

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)}s`;

export function telemetryLine(worker: WorkerRecord, now: number): string {
  const attempt = currentAttempt(worker);
  const usage = attempt.usage;
  const parts = attempt.number > 1 ? [`attempt ${attempt.number}`] : [];
  if (attempt.startedAt) {
    parts.push(
      `${seconds((attempt.endedAt ?? now) - attempt.startedAt)} running`,
      `${seconds(attempt.startedAt - attempt.queuedAt)} queued`,
    );
  }
  if (usage?.source === "provider" || usage?.source === "estimated") {
    parts.push(
      `${usage.inputTokens} in / ${usage.outputTokens} out tokens (${usage.source})`,
    );
    if (usage.contextUtilization !== undefined) {
      parts.push(
        `context ${Math.round(usage.contextUtilization * 100)}% of ${usage.contextWindow}`,
      );
    }
  } else {
    parts.push("tokens unavailable");
  }
  parts.push(`${usage?.toolCalls ?? 0} tool calls`);
  return parts.join(" · ");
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
  const waitSeconds = Math.min(
    300,
    Math.max(0, Number(args?.waitSeconds) || 0),
  );
  await fleetService.waitForRun(runId, waitSeconds * 1000);
  const workers = fleetService.getRunWorkers(runId);
  const finished = workers.filter((worker) =>
    TERMINAL_WORKER_STATES.includes(worker.state),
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
    )}).${finished.length < workers.length ? " Call delegate_status again later for the rest." : ""}`;
  const sections = workers.map((worker) => {
    const head = `## ${worker.config.title} [${worker.workerId}] ${worker.state}${worker.outcome?.model ? ` (${worker.outcome.model})` : ""}\n${telemetryLine(worker, Date.now())}`;
    return worker.outcome ? `${head}\n\n${worker.outcome.report}` : head;
  });
  return [
    {
      name: "Subagent run",
      description: `${finished.length}/${workers.length} subagent(s) finished`,
      content: [summary, ...sections].join("\n\n"),
    },
  ];
};
