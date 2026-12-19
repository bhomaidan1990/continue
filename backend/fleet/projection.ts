// Projection of durable fleet events (#112): rebuild runs, workers and
// transcripts from stored events alone. This is a pure reducer over the
// append-only log; FleetService merges the result with live state on
// startup. Workers left non-terminal by a restart are reconciled to
// cancelled/interrupted here; FleetService then classifies each one
// for recovery (#115) from its checkpoint, journal and worktree, and
// only a human resume action can run it again.
import {
  FLEET_EVENT_SCHEMA_VERSION,
  FleetEvent,
  StoredFleetEvent,
} from "@continuedev/shared/fleet/events";
import {
  ExecutionAttempt,
  FleetRun,
  TerminationKind,
  WorkerRecord,
  WorkerState,
} from "@continuedev/shared/fleet/types";

export interface FleetProjection {
  runs: FleetRun[];
  workers: WorkerRecord[];
  eventsByRun: Map<string, FleetEvent[]>;
}

const stateByEvent: Partial<Record<FleetEvent["type"], WorkerState>> = {
  "worker.queued": "queued",
  "worker.started": "running",
  "worker.blocked": "blocked",
  "worker.completed": "completed",
  "worker.failed": "failed",
  "worker.cancelled": "cancelled",
};

const terminationByState: Record<string, TerminationKind> = {
  completed: "completed",
  blocked: "blocked",
  failed: "error",
  cancelled: "cancelled",
};

function attemptFor(
  worker: WorkerRecord,
  stored: StoredFleetEvent,
): ExecutionAttempt {
  const number = stored.event.attempt ?? worker.attempts.length;
  let attempt = worker.attempts.find((a) => a.number === number);
  if (!attempt) {
    attempt = {
      attemptId: `${worker.workerId}-attempt-${number}`,
      number,
      reason: stored.worker?.attemptReason ?? "initial",
      queuedAt: stored.event.at,
      instruction: stored.worker?.attemptInstruction,
    };
    worker.attempts.push(attempt);
    worker.attempts.sort((a, b) => a.number - b.number);
  }
  return attempt;
}

export function projectFleetEvents(
  storedEvents: StoredFleetEvent[],
  opts: { reconcileInterrupted?: boolean } = {},
): FleetProjection {
  const runs = new Map<string, FleetRun>();
  const workers = new Map<string, WorkerRecord>();
  const eventsByRun = new Map<string, FleetEvent[]>();

  const runFor = (stored: StoredFleetEvent): FleetRun => {
    let run = runs.get(stored.event.runId);
    if (!run) {
      run = {
        runId: stored.event.runId,
        parentSessionId: stored.run?.parentSessionId,
        parentToolCallId: stored.run?.parentToolCallId,
        createdAt: stored.run?.createdAt ?? stored.event.at,
        workerIds: [],
        budget: stored.run?.budget,
        recipe: stored.run?.recipe,
        historical: true,
        legacy: stored.legacy || undefined,
      };
      runs.set(run.runId, run);
    }
    return run;
  };

  for (const stored of storedEvents) {
    const { event } = stored;
    const run = runFor(stored);
    const log = eventsByRun.get(event.runId) ?? [];
    log.push(event);
    eventsByRun.set(event.runId, log);
    if (!event.workerId) continue;

    let worker = workers.get(event.workerId);
    if (!worker) {
      worker = {
        runId: event.runId,
        workerId: event.workerId,
        createdAt: stored.worker?.createdAt ?? event.at,
        updatedAt: event.at,
        config: stored.worker?.config ?? {
          title: "Worker (config not recorded)",
          prompt: "",
        },
        sessionId: stored.worker?.sessionId,
        resource: stored.worker?.resource,
        dependsOn: stored.worker?.dependsOn,
        state: "queued",
        attempts: [],
        historical: true,
        legacy: stored.legacy || undefined,
      };
      workers.set(worker.workerId, worker);
      if (!run.workerIds.includes(worker.workerId)) {
        run.workerIds.push(worker.workerId);
      }
    }
    if (stored.worker?.config) {
      worker.config = stored.worker.config;
      worker.sessionId = stored.worker.sessionId ?? worker.sessionId;
      worker.dependsOn = stored.worker.dependsOn ?? worker.dependsOn;
      worker.resource = stored.worker.resource ?? worker.resource;
    }
    const attempt = attemptFor(worker, stored);
    worker.updatedAt = Math.max(worker.updatedAt, event.at);
    worker.lastActivityAt = event.at;

    const state = stateByEvent[event.type];
    if (state) {
      worker.state = state;
      if (state === "queued") {
        attempt.queuedAt = event.at;
        attempt.reason = stored.worker?.attemptReason ?? attempt.reason;
        attempt.instruction =
          stored.worker?.attemptInstruction ?? attempt.instruction;
        worker.outcome = undefined;
        worker.phase = undefined;
      }
      if (state === "running" && attempt.startedAt === undefined) {
        attempt.startedAt = event.at;
      }
      if (["completed", "blocked", "failed", "cancelled"].includes(state)) {
        attempt.endedAt = event.at;
        attempt.termination = {
          kind: terminationByState[state],
          reason:
            state === "completed"
              ? undefined
              : (stored.outcome?.report ?? event.message),
        };
        if (stored.outcome) {
          worker.outcome = {
            ...stored.outcome,
            result: worker.outcome?.result,
          };
          attempt.outcome = worker.outcome;
        } else if (!worker.outcome) {
          worker.outcome = {
            state: state as "completed" | "blocked" | "failed" | "cancelled",
            report: event.message ?? "",
          };
          attempt.outcome = worker.outcome;
        }
      }
    }
    if (event.type === "worker.phase" && event.phase) {
      worker.phase = event.phase;
    }
    if (event.type === "worker.usage" && event.usage) {
      attempt.usage = event.usage;
    }
    if (event.type === "worker.result" && event.result) {
      worker.outcome = {
        state: worker.outcome?.state ?? "completed",
        report: worker.outcome?.report ?? "",
        model: worker.outcome?.model,
        toolCalls: worker.outcome?.toolCalls,
        result: event.result,
      };
      attempt.outcome = worker.outcome;
    }
    if (event.type === "worker.steer" && event.message) {
      worker.steering ??= [];
      if (event.status === "requested") {
        worker.steering.push({
          steerId: stored.eventId,
          instruction: event.message,
          attempt: attempt.number,
          requestedAt: event.at,
        });
      } else if (event.status === "delivered") {
        const pending = worker.steering.find(
          (s) => s.instruction === event.message && !s.deliveredAt,
        );
        if (pending) pending.deliveredAt = event.at;
      }
    }
    if (stored.workspace !== undefined) {
      worker.workspace = stored.workspace ?? undefined;
    }
    if (stored.diff) worker.diff = stored.diff;
    if (stored.diffError !== undefined) {
      worker.diffError = stored.diffError ?? undefined;
    }
    if (stored.integration) worker.integration = stored.integration;
    if (stored.recovery) worker.recovery = stored.recovery;
  }

  if (opts.reconcileInterrupted) {
    for (const worker of workers.values()) {
      // A blocked worker whose attempt already ended settled before
      // shutdown; only attempts with no recorded end were interrupted.
      if (
        ["queued", "running", "blocked"].includes(worker.state) &&
        worker.attempts.at(-1)?.endedAt === undefined
      ) {
        worker.state = "cancelled";
        const attempt = worker.attempts.at(-1);
        if (attempt && attempt.endedAt === undefined) {
          attempt.endedAt = worker.updatedAt;
          attempt.termination = {
            kind: "interrupted",
            reason: "Interrupted by restart (not resumed)",
          };
        }
        worker.outcome = {
          state: "cancelled",
          report: "Interrupted by restart (not resumed)",
          result: worker.outcome?.result,
        };
        if (attempt) attempt.outcome = worker.outcome;
      }
    }
  }

  return {
    runs: [...runs.values()].sort((a, b) => a.createdAt - b.createdAt),
    workers: [...workers.values()],
    eventsByRun,
  };
}

export interface TranscriptEntry {
  at: number;
  kind: FleetEvent["type"];
  role?: FleetEvent["role"];
  text: string;
}

/** Human-readable transcript reconstructed from events alone. */
export function transcriptFromEvents(events: FleetEvent[]): TranscriptEntry[] {
  return events.flatMap((event) => {
    const text =
      event.message ??
      (event.type === "worker.tool"
        ? `${event.toolName ?? "tool"} ${event.status ?? ""}`.trim()
        : event.type === "worker.result"
          ? event.result?.status === "completed" ||
            event.result?.status === "blocked"
            ? event.result.summary
            : event.result?.error.message
          : event.type === "worker.phase"
            ? `phase: ${event.phase}`
            : undefined);
    return text
      ? [{ at: event.at, kind: event.type, role: event.role, text }]
      : [];
  });
}

/** Structural subset of a pre-#112 JSON subagent card. */
export interface LegacyCardInput {
  id: string;
  parentToolCallId?: string;
  sessionId?: string;
  title: string;
  model?: string;
  status: string;
  lines: string[];
  createdAt: number;
  updatedAt: number;
}

/**
 * One-time migration of JSON card history into stored events. Event IDs
 * are deterministic (`legacy:<cardId>:<n>`) so re-importing the same
 * cards is idempotent at the store. Cards carry no prompt, config or
 * result, so imported workers are marked legacy and never resumable;
 * non-terminal cards become cancelled/interrupted, matching the card
 * store restore rule.
 */
export function legacyCardEvents(card: LegacyCardInput): StoredFleetEvent[] {
  const runId = `legacy:${card.id}`;
  const terminal: Record<string, FleetEvent["type"]> = {
    done: "worker.completed",
    error: "worker.failed",
    cancelled: "worker.cancelled",
  };
  const events: StoredFleetEvent[] = [];
  let seq = 0;
  const push = (
    event: Omit<FleetEvent, "seq" | "runId">,
    extra: Partial<StoredFleetEvent> = {},
  ) => {
    seq++;
    events.push({
      version: FLEET_EVENT_SCHEMA_VERSION,
      eventId: `legacy:${card.id}:${seq}`,
      legacy: true,
      event: { ...event, seq, runId },
      ...extra,
    });
  };
  push(
    { type: "run.created", at: card.createdAt },
    {
      run: {
        parentSessionId: card.sessionId,
        parentToolCallId: card.parentToolCallId,
        createdAt: card.createdAt,
      },
    },
  );
  push(
    {
      type: "worker.queued",
      at: card.createdAt,
      workerId: card.id,
      attempt: 1,
    },
    {
      worker: {
        config: {
          title: card.title,
          prompt: "(legacy card; prompt was not recorded)",
          model: card.model,
        },
        createdAt: card.createdAt,
        attemptReason: "initial",
      },
    },
  );
  for (const line of card.lines) {
    push({
      type: "worker.message",
      at: card.updatedAt,
      workerId: card.id,
      attempt: 1,
      role: "worker",
      message: line,
    });
  }
  const type = terminal[card.status] ?? "worker.cancelled";
  const state = type.replace("worker.", "") as
    "completed" | "failed" | "cancelled";
  push(
    {
      type,
      at: card.updatedAt,
      workerId: card.id,
      attempt: 1,
      message:
        state === "cancelled" && !terminal[card.status]
          ? "Interrupted by restart (not resumed)"
          : undefined,
    },
    {
      outcome: {
        state,
        report:
          state === "cancelled" && !terminal[card.status]
            ? "Interrupted by restart (not resumed)"
            : (card.lines.at(-1) ?? ""),
        model: card.model,
      },
    },
  );
  return events;
}
