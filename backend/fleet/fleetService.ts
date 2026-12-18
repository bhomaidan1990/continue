import { v4 as uuidv4 } from "uuid";

import {
  assertTransition,
  currentAttempt,
  ExecutionAttempt,
  ExecutionBudget,
  FleetRun,
  TERMINAL_WORKER_STATES,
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
  private readonly contexts = new Map<
    string,
    { runtime: WorkerRuntime; signal: AbortSignal }
  >();
  private readonly executions = new Map<string, Promise<void>>();
  private readonly controllers = new Map<string, AbortController>();
  private readonly cancelReasons = new Map<string, string>();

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
    this.contexts.set(run.runId, {
      runtime: request.runtime,
      signal: request.signal,
    });
    const schedule = request.schedule ?? runAll;
    const finished = schedule(workers, (worker) => this.start(worker)).then(
      () => workers,
    );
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
      finished.then(() =>
        Promise.all(
          this.runs.get(runId)!.workerIds.map((id) => this.executions.get(id)),
        ),
      ),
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

  cancelWorker(workerId: string, reason: string): boolean {
    const worker = this.workers.get(workerId);
    if (!worker || TERMINAL_WORKER_STATES.includes(worker.state)) {
      return false;
    }
    this.cancelReasons.set(workerId, reason);
    if (worker.state === "queued") {
      this.finish(worker, { state: "cancelled", report: reason });
    } else {
      this.controllers.get(workerId)?.abort();
    }
    return true;
  }

  retryWorker(workerId: string): ExecutionAttempt {
    const worker = this.workers.get(workerId);
    if (worker?.state !== "failed" && worker?.state !== "cancelled") {
      throw new Error(
        `Worker ${workerId} cannot be retried from ${worker?.state ?? "an unknown state"}`,
      );
    }
    const previous = currentAttempt(worker);
    this.transition(worker, "queued");
    worker.outcome = undefined;
    const attempt: ExecutionAttempt = {
      attemptId: uuidv4(),
      number: previous.number + 1,
      reason: "retry",
      previousAttemptId: previous.attemptId,
      queuedAt: worker.updatedAt,
    };
    worker.attempts.push(attempt);
    const context = this.contexts.get(worker.runId)!;
    if (context.signal.aborted) {
      context.signal = new AbortController().signal;
    }
    void this.start(worker);
    return attempt;
  }

  private start(worker: WorkerRecord): Promise<void> {
    const execution = this.execute(worker);
    this.executions.set(worker.workerId, execution);
    return execution;
  }

  private transition(worker: WorkerRecord, to: WorkerState): void {
    assertTransition(worker.state, to);
    worker.state = to;
    worker.updatedAt = Date.now();
  }

  private finish(worker: WorkerRecord, outcome: WorkerOutcome): void {
    const reason = this.cancelReasons.get(worker.workerId);
    this.cancelReasons.delete(worker.workerId);
    if (reason && outcome.state === "cancelled") {
      outcome = { ...outcome, report: reason };
    }
    this.transition(worker, outcome.state);
    worker.outcome = outcome;
    const attempt = currentAttempt(worker);
    attempt.endedAt = worker.updatedAt;
    attempt.termination = {
      kind: terminationKind[outcome.state],
      reason: outcome.state === "completed" ? undefined : outcome.report,
    };
  }

  private async execute(worker: WorkerRecord): Promise<void> {
    if (worker.state !== "queued") return;
    const { runtime, signal } = this.contexts.get(worker.runId)!;
    if (signal.aborted) {
      this.finish(worker, { state: "cancelled", report: "Cancelled" });
      return;
    }
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal.addEventListener("abort", abort, { once: true });
    this.controllers.set(worker.workerId, controller);
    this.transition(worker, "running");
    currentAttempt(worker).startedAt = worker.updatedAt;
    let outcome: WorkerOutcome;
    try {
      outcome = await runtime(worker, controller.signal);
    } catch (e) {
      outcome = {
        state: controller.signal.aborted ? "cancelled" : "failed",
        report: e instanceof Error ? e.message : `${e}`,
      };
    } finally {
      signal.removeEventListener("abort", abort);
      this.controllers.delete(worker.workerId);
    }
    this.finish(worker, outcome);
  }
}

export const fleetService = new FleetService();
