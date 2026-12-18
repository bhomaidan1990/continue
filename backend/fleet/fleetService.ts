import { v4 as uuidv4 } from "uuid";

import {
  assertTransition,
  currentAttempt,
  ExecutionBudget,
  FleetRun,
  TerminationKind,
  Worker,
  WorkerConfig,
  WorkerState,
} from "@continuedev/shared/fleet/types";

export interface WorkerOutcome {
  state: "completed" | "failed" | "cancelled";
  report: string;
  model?: string;
  toolCalls?: string[];
}

export interface WorkerRecord extends Worker {
  outcome?: WorkerOutcome;
}

export type WorkerRuntime = (
  worker: WorkerRecord,
  signal: AbortSignal,
) => Promise<WorkerOutcome>;

export type WorkerScheduler = (
  workers: WorkerRecord[],
  start: (worker: WorkerRecord) => Promise<void>,
) => Promise<unknown>;

export interface StartRunRequest {
  workers: WorkerConfig[];
  runtime: WorkerRuntime;
  signal: AbortSignal;
  schedule?: WorkerScheduler;
  parentSessionId?: string;
  parentToolCallId?: string;
  budget?: ExecutionBudget;
}

export interface RunReference {
  runId: string;
  workerIds: string[];
  finished: Promise<WorkerRecord[]>;
}

const runAll: WorkerScheduler = async (workers, start) => {
  await Promise.all(workers.map(start));
};

const terminationKind: Record<WorkerOutcome["state"], TerminationKind> = {
  completed: "completed",
  failed: "error",
  cancelled: "cancelled",
};

export class FleetService {
  private readonly runs = new Map<string, FleetRun>();
  private readonly workers = new Map<string, WorkerRecord>();
  private readonly finished = new Map<string, Promise<WorkerRecord[]>>();

  startRun(request: StartRunRequest): RunReference {
    const now = Date.now();
    const run: FleetRun = {
      runId: uuidv4(),
      parentSessionId: request.parentSessionId,
      parentToolCallId: request.parentToolCallId,
      createdAt: now,
      workerIds: [],
      budget: request.budget,
    };
    const workers = request.workers.map((config): WorkerRecord => {
      const worker: WorkerRecord = {
        runId: run.runId,
        workerId: uuidv4(),
        createdAt: now,
        updatedAt: now,
        config,
        state: "queued",
        sessionId: uuidv4(),
        attempts: [
          { attemptId: uuidv4(), number: 1, reason: "initial", queuedAt: now },
        ],
      };
      this.workers.set(worker.workerId, worker);
      run.workerIds.push(worker.workerId);
      return worker;
    });
    this.runs.set(run.runId, run);
    const schedule = request.schedule ?? runAll;
    const finished = schedule(workers, (worker) =>
      this.execute(worker, request.runtime, request.signal),
    ).then(() => workers);
    this.finished.set(run.runId, finished);
    return { runId: run.runId, workerIds: [...run.workerIds], finished };
  }

  getRun(runId: string): FleetRun | undefined {
    return this.runs.get(runId);
  }

  async waitForRun(runId: string, timeoutMs: number): Promise<void> {
    const finished = this.finished.get(runId);
    if (!finished || timeoutMs <= 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      finished,
      new Promise((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
    clearTimeout(timer);
  }

  getWorker(workerId: string): WorkerRecord | undefined {
    return this.workers.get(workerId);
  }

  getRunWorkers(runId: string): WorkerRecord[] {
    return (this.runs.get(runId)?.workerIds ?? []).flatMap((id) => {
      const worker = this.workers.get(id);
      return worker ? [worker] : [];
    });
  }

  private transition(worker: WorkerRecord, to: WorkerState): void {
    assertTransition(worker.state, to);
    worker.state = to;
    worker.updatedAt = Date.now();
  }

  private finish(worker: WorkerRecord, outcome: WorkerOutcome): void {
    this.transition(worker, outcome.state);
    worker.outcome = outcome;
    const attempt = currentAttempt(worker);
    attempt.endedAt = worker.updatedAt;
    attempt.termination = {
      kind: terminationKind[outcome.state],
      reason: outcome.state === "completed" ? undefined : outcome.report,
    };
  }

  private async execute(
    worker: WorkerRecord,
    runtime: WorkerRuntime,
    signal: AbortSignal,
  ): Promise<void> {
    if (signal.aborted) {
      this.finish(worker, { state: "cancelled", report: "Cancelled" });
      return;
    }
    this.transition(worker, "running");
    currentAttempt(worker).startedAt = worker.updatedAt;
    let outcome: WorkerOutcome;
    try {
      outcome = await runtime(worker, signal);
    } catch (e) {
      outcome = {
        state: signal.aborted ? "cancelled" : "failed",
        report: e instanceof Error ? e.message : `${e}`,
      };
    }
    this.finish(worker, outcome);
  }
}

export const fleetService = new FleetService();
