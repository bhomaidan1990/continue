import { v4 as uuidv4 } from "uuid";

import { WorkerDiffArtifact } from "@continuedev/shared/fleet/diff";
import {
  IntegrationCandidate,
  WorkerIntegration,
} from "@continuedev/shared/fleet/integration";
import {
  CheckpointBoundary,
  FLEET_CHECKPOINT_SCHEMA_VERSION,
  WorkerCheckpoint,
} from "@continuedev/shared/fleet/checkpoint";
import {
  FleetCheckpointStore,
  SqliteFleetCheckpointStore,
  validateCheckpoint,
} from "./checkpoint";
import {
  FLEET_EVENT_SCHEMA_VERSION,
  FleetEvent,
  StoredFleetEvent,
  fleetEventSchema,
} from "@continuedev/shared/fleet/events";
import { FleetEventPersistence, SqliteFleetEventStore } from "./eventStore";
import { FleetJournal, SqliteFleetJournal } from "./journal";
import { WorkerOperation } from "@continuedev/shared/fleet/journal";
import {
  LegacyCardInput,
  legacyCardEvents,
  projectFleetEvents,
} from "./projection";
import {
  WORKER_RESULT_VERSION,
  WorkerResult,
} from "@continuedev/shared/fleet/result";
import {
  resolveProfile,
  validateWorkerConfig,
} from "@continuedev/shared/fleet/profiles";
import {
  assertEnforceable,
  budgetLine,
  budgetUse,
  exceededBudget,
} from "./budget";
import { ResourcePools } from "./resources";
import {
  assertTransition,
  currentAttempt,
  ExecutionAttempt,
  ExecutionBudget,
  FleetRun,
  ResourceRef,
  resolveDependencies,
  SETTLED_WORKER_STATES,
  SteeringInstruction,
  TERMINAL_WORKER_STATES,
  TerminationKind,
  WorkerConfig,
  WorkerOutcome,
  WorkerPhase,
  WorkerRecord,
  WorkerState,
  WorkerUsage,
  WorkerWorkspace,
} from "@continuedev/shared/fleet/types";

export type { WorkerOutcome, WorkerRecord };

export interface ModelCallUsage {
  inputTokens: number;
  outputTokens: number;
  measured: boolean;
  contextWindow?: number;
  provider?: string;
  model?: string;
}

export interface WorkerTelemetry {
  modelCall(call: ModelCallUsage): void;
  toolCall(toolName: string, detail?: string): void;
  toolResult(toolName: string, ok: boolean, output?: string): void;
  message(role: NonNullable<FleetEvent["role"]>, text: string): void;
  takeSteering(): string[];
  approval(toolName: string, status: "requested" | "approved" | "denied"): void;
  progress(update: { phase?: WorkerPhase; message?: string }): void;
  /**
   * Execution journal hooks (#113), awaited by the worker runtime
   * around every tool invocation. Initiated is recorded after profile
   * authorization and approval, executing immediately before the tool
   * runs, and completed/failed with the result persisted before it is
   * handed back to the model. Errors propagate: the runtime fails
   * closed for side-effecting tools and may proceed for read-only
   * tools with the failure surfaced.
   */
  operationInitiated?(input: {
    toolName: string;
    actor?: string;
    argsSummary?: string;
    args?: unknown;
  }): Promise<WorkerOperation | undefined>;
  operationExecuting?(operationId: string): Promise<void>;
  operationCompleted?(
    operationId: string,
    outcome: { ok: boolean; output?: string; error?: string },
  ): Promise<void>;
}

type WorkerEvent = Omit<
  FleetEvent,
  "seq" | "at" | "runId" | "workerId" | "attempt"
>;

/** Snapshot fields persisted with an event for projection (#112). */
type StoredExtra = Omit<StoredFleetEvent, "version" | "eventId" | "event">;

export interface FleetServiceOptions {
  /** Durable event store; omit for in-memory only (tests). */
  eventStore?: FleetEventPersistence;
  /** Execution journal (#113); omit for in-memory only (tests). */
  journal?: FleetJournal;
  /** Execution checkpoints (#114); omit for in-memory only (tests). */
  checkpoints?: FleetCheckpointStore;
  /** Pre-#112 JSON cards, imported once into an empty store. */
  legacyCards?: () => LegacyCardInput[];
}

export type WorkerRuntime = (
  worker: WorkerRecord,
  signal: AbortSignal,
  telemetry: WorkerTelemetry,
) => Promise<WorkerOutcome>;

export type WorkerScheduler = (
  workers: WorkerRecord[],
  start: (worker: WorkerRecord) => Promise<void>,
) => Promise<unknown>;

export interface WorkerWorkspaces {
  entries(): (WorkerWorkspace & { workerId: string })[];
  create(runId: string, workerId: string): Promise<WorkerWorkspace>;
  cleanup(workerId: string): Promise<boolean>;
  collectDiff?(
    runId: string,
    workerId: string,
    attempt: number,
    reportedFiles: string[],
  ): Promise<WorkerDiffArtifact>;
  prepareIntegration?(workerIds: string[]): Promise<IntegrationCandidate>;
  acceptIntegration?(candidateId: string): Promise<IntegrationCandidate>;
  rejectIntegration?(workerId: string): Promise<WorkerIntegration>;
  disposeIntegration?(workerId: string): Promise<boolean>;
}

export interface StartRunRequest {
  workers: WorkerConfig[];
  runtime: WorkerRuntime;
  signal: AbortSignal;
  schedule?: WorkerScheduler;
  parentSessionId?: string;
  parentToolCallId?: string;
  budget?: ExecutionBudget;
  resourceFor?: (config: WorkerConfig) => ResourceRef;
  poolLimit?: (resource: ResourceRef) => number;
  workspaces?: WorkerWorkspaces;
}

export interface RunReference {
  runId: string;
  workerIds: string[];
  finished: Promise<WorkerRecord[]>;
}

const runAll: WorkerScheduler = async (workers, start) => {
  await Promise.all(workers.map(start));
};

const stateEvent: Record<WorkerState, FleetEvent["type"]> = {
  queued: "worker.queued",
  running: "worker.started",
  blocked: "worker.blocked",
  completed: "worker.completed",
  failed: "worker.failed",
  cancelled: "worker.cancelled",
};

const terminationKind: Record<WorkerOutcome["state"], TerminationKind> = {
  completed: "completed",
  blocked: "blocked",
  failed: "error",
  cancelled: "cancelled",
};

export class FleetService {
  private readonly runs = new Map<string, FleetRun>();
  private readonly workers = new Map<string, WorkerRecord>();
  private readonly finished = new Map<string, Promise<WorkerRecord[]>>();
  private readonly contexts = new Map<
    string,
    {
      runtime: WorkerRuntime;
      signal: AbortSignal;
      poolLimit: (resource: ResourceRef) => number;
      workspaces?: WorkerWorkspaces;
    }
  >();
  readonly pools = new ResourcePools();
  private readonly executions = new Map<string, Promise<void>>();
  private readonly controllers = new Map<string, AbortController>();
  private readonly cancelReasons = new Map<string, string>();
  private readonly budgetStops = new Map<string, string>();
  private readonly listeners = new Set<(worker: WorkerRecord) => void>();
  private readonly events = new Map<string, FleetEvent[]>();
  private readonly eventListeners = new Set<(event: FleetEvent) => void>();
  private readonly settleWaiters = new Map<string, (() => void)[]>();
  private readonly eventStore?: FleetEventPersistence;
  private readonly journal?: FleetJournal;
  private readonly checkpoints?: FleetCheckpointStore;
  private readonly pendingApprovals = new Map<
    string,
    { toolName: string; requestedAt: number }
  >();
  private persistence: Promise<void> = Promise.resolve();
  private persistenceError: string | undefined;
  private historyLoad: Promise<void> | undefined;
  /** Set by core wiring; imported once if the event store is empty. */
  legacyCardSource?: () => LegacyCardInput[];

  constructor(options: FleetServiceOptions = {}) {
    this.eventStore = options.eventStore;
    this.journal = options.journal;
    this.checkpoints = options.checkpoints;
    this.legacyCardSource = options.legacyCards;
  }

  /** Last durable-append failure, if any. Execution continues without it. */
  getPersistenceError(): string | undefined {
    return this.persistenceError;
  }

  /** Wait for queued durable appends (tests, shutdown, verification). */
  async flushEvents(): Promise<void> {
    await this.persistence;
  }

  /**
   * Startup journal reconciliation (#113): operations left initiated
   * or executing by workers that are not live in this process become
   * unknown (ambiguous outcome, never blindly re-executed), then each
   * historical worker gets its journal entries attached for inspection.
   */
  private async reconcileJournal(
    liveWorkerIds: ReadonlySet<string>,
  ): Promise<void> {
    if (!this.journal) return;
    await this.journal.reconcileUnknown(liveWorkerIds);
    for (const worker of this.workers.values()) {
      if (liveWorkerIds.has(worker.workerId)) continue;
      const operations = await this.journal.listForWorker(worker.workerId);
      if (operations.length) worker.operations = operations;
    }
  }

  /** Journal operations with ambiguous outcomes, newest state first. */
  async listUnknownOperations(): Promise<WorkerOperation[]> {
    return this.journal ? this.journal.listUnknown() : [];
  }

  /**
   * Attach the latest checkpoint to each historical worker (#114) with
   * its restore validation, so the GUI can show whether it is
   * restorable and why not. Inspection only: no resume happens here
   * (that is #115) and historical workers stay non-resumable.
   */
  private async attachCheckpoints(
    liveWorkerIds: ReadonlySet<string>,
  ): Promise<void> {
    if (!this.checkpoints) return;
    for (const worker of this.workers.values()) {
      if (liveWorkerIds.has(worker.workerId)) continue;
      const checkpoint = await this.checkpoints.latestForWorker(
        worker.workerId,
      );
      if (!checkpoint) continue;
      worker.checkpoint = checkpoint;
      const validation = validateCheckpoint(checkpoint, {
        runId: worker.runId,
        workerId: worker.workerId,
        operations: worker.operations,
      });
      worker.checkpointValidation = {
        restorable: validation.restorable,
        reasons: validation.reasons,
      };
    }
  }

  /** Latest checkpoint for a worker, from the durable store. */
  async latestCheckpoint(
    workerId: string,
  ): Promise<WorkerCheckpoint | undefined> {
    return this.checkpoints?.latestForWorker(workerId);
  }

  /**
   * Capture a checkpoint at a safe boundary (#114). Reads current
   * runtime state and appends one record; it never runs a tool and
   * never replays an operation, so a capture failure cannot duplicate
   * a side effect. Failures surface via getPersistenceError and a
   * warning, exactly like event persistence, and execution continues.
   */
  private captureCheckpoint(
    worker: WorkerRecord,
    boundary: CheckpointBoundary,
    stateOverride?: WorkerState,
  ): Promise<void> {
    if (!this.checkpoints) return Promise.resolve();
    const attempt = currentAttempt(worker);
    const profile = resolveProfile(worker.config);
    const usage = attempt.usage;
    const operations = (worker.operations ?? []).filter(
      (operation) => operation.attempt === attempt.number,
    );
    const lastOperation = operations.at(-1);
    const events = this.events.get(worker.runId) ?? [];
    const messages = events
      .filter(
        (event) =>
          event.workerId === worker.workerId &&
          event.type === "worker.message" &&
          event.role &&
          event.message,
      )
      .slice(-20)
      .map((event) => ({ role: event.role!, text: event.message! }));
    const pending = this.pendingApprovals.get(worker.workerId);
    const checkpoint: WorkerCheckpoint = {
      version: FLEET_CHECKPOINT_SCHEMA_VERSION,
      checkpointId: uuidv4(),
      runId: worker.runId,
      workerId: worker.workerId,
      attempt: attempt.number,
      attemptId: attempt.attemptId,
      boundary,
      createdAt: Date.now(),
      task: {
        title: worker.config.title,
        prompt: worker.config.prompt,
        instruction: attempt.instruction,
        files: worker.config.files,
        directories: worker.config.directories,
      },
      profile: profile.id,
      capabilities: [...profile.capabilities],
      externalResources: [...(worker.config.externalResources ?? [])],
      model: {
        provider: usage?.provider,
        model: usage?.model,
        configuredModel: worker.config.model,
        contextWindow: usage?.contextWindow,
      },
      workspace: worker.workspace
        ? {
            path: worker.workspace.path,
            branch: worker.workspace.branch,
            baseRevision: worker.workspace.baseRevision,
          }
        : null,
      session: {
        sessionId: worker.sessionId,
        eventSeq: events.at(-1)?.seq ?? 0,
        messages,
      },
      progress: {
        state: stateOverride ?? worker.state,
        phase: worker.phase,
        step: usage?.modelCalls ?? 0,
        toolCalls: usage?.toolCalls ?? 0,
        startedAt: attempt.startedAt,
      },
      budget: {
        limits: worker.config.budget,
        runLimits: this.runs.get(worker.runId)?.budget,
        use: budgetUse([worker], Date.now()),
        usage: usage && {
          source: usage.source,
          modelCalls: usage.modelCalls,
          toolCalls: usage.toolCalls,
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          costUsd: usage.costUsd,
        },
      },
      artifacts: worker.diff
        ? [
            {
              kind: "diff",
              ref: worker.diff.ref,
              patchPath: worker.diff.patchPath,
              baseRevision: worker.diff.baseRevision,
            },
          ]
        : [],
      pendingApproval:
        boundary === "pending-approval" && pending
          ? { toolName: pending.toolName, requestedAt: pending.requestedAt }
          : null,
      journal: {
        operationCount: operations.length,
        lastOperationId: lastOperation?.operationId,
        lastOperationState: lastOperation?.state,
        unknownOperationIds: operations
          .filter((operation) => operation.state === "unknown")
          .map((operation) => operation.operationId),
      },
    };
    const save = this.persistence.then(() =>
      this.checkpoints!.save(checkpoint),
    );
    this.persistence = save.then(
      (saved) => {
        worker.checkpoint = saved;
        // Validate against the journal as captured: unknown operations
        // at capture time already make the checkpoint non-restorable
        // without manual review. Workspace probes are skipped live;
        // the worktree was just assigned by this process.
        const validation = validateCheckpoint(saved, {
          runId: worker.runId,
          workerId: worker.workerId,
          attempt: saved.attempt,
          operations: worker.operations,
          pathExists: () => true,
          branchOf: () => saved.workspace?.branch,
        });
        worker.checkpointValidation = {
          restorable: validation.restorable,
          reasons: validation.reasons,
        };
        this.touch(worker);
      },
      (e) => {
        this.persistenceError = e instanceof Error ? e.message : `${e}`;
        console.warn(
          `Fleet checkpoint persistence failed: ${this.persistenceError}`,
        );
      },
    );
    return this.persistence;
  }

  /**
   * Load durable history once and merge it with live state (#112).
   * Historical runs/workers are inspectable projections, never resumed:
   * non-terminal workers reconcile to cancelled/interrupted. If the
   * store is empty on first use, pre-#112 JSON cards are imported once
   * as legacy events; after that the store is the history and cards are
   * not re-imported, so fleet workers are not duplicated by their cards.
   */
  ensureHistoryLoaded(): Promise<void> {
    if (!this.eventStore && !this.journal && !this.checkpoints) {
      return Promise.resolve();
    }
    this.historyLoad ??= (async () => {
      const liveWorkerIds = new Set(this.workers.keys());
      const store = this.eventStore;
      if (!store) {
        await this.reconcileJournal(liveWorkerIds);
        await this.attachCheckpoints(liveWorkerIds);
        return;
      }
      await store.prune();
      let stored = await store.load();
      if (!stored.length && this.legacyCardSource) {
        const cards = this.legacyCardSource();
        for (const card of cards) {
          for (const event of legacyCardEvents(card)) {
            await store.append(event);
          }
        }
        if (cards.length) stored = await store.load();
      }
      const projection = projectFleetEvents(stored, {
        reconcileInterrupted: true,
      });
      for (const run of projection.runs) {
        if (this.runs.has(run.runId)) continue;
        this.runs.set(run.runId, run);
        this.events.set(run.runId, projection.eventsByRun.get(run.runId) ?? []);
      }
      for (const worker of projection.workers) {
        if (!this.workers.has(worker.workerId)) {
          this.workers.set(worker.workerId, worker);
        }
      }
      await this.reconcileJournal(liveWorkerIds);
      await this.attachCheckpoints(liveWorkerIds);
    })().catch((e) => {
      this.persistenceError = e instanceof Error ? e.message : `${e}`;
      console.warn(`Fleet history load failed: ${this.persistenceError}`);
      this.historyLoad = undefined;
    });
    return this.historyLoad;
  }

  startRun(request: StartRunRequest): RunReference {
    assertEnforceable(request.budget);
    request.workers.forEach((config) => {
      assertEnforceable(config.budget);
      // #109: reject unknown profiles and capability escalation up front,
      // before any worker is queued.
      validateWorkerConfig(config);
    });
    const dependencies = resolveDependencies(request.workers);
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
        resource: request.resourceFor?.(config),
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
    workers.forEach((worker, index) => {
      if (dependencies[index].length) {
        worker.dependsOn = dependencies[index].map((i) => workers[i].workerId);
      }
    });
    this.runs.set(run.runId, run);
    this.events.set(run.runId, []);
    void this.ensureHistoryLoaded();
    this.emit(
      run.runId,
      { type: "run.created" },
      {
        run: {
          parentSessionId: run.parentSessionId,
          parentToolCallId: run.parentToolCallId,
          createdAt: run.createdAt,
          budget: run.budget,
        },
      },
    );
    workers.forEach((worker) =>
      this.emitWorker(
        worker,
        { type: "worker.queued" },
        {
          worker: {
            config: worker.config,
            sessionId: worker.sessionId,
            dependsOn: worker.dependsOn,
            resource: worker.resource,
            createdAt: worker.createdAt,
            attemptReason: "initial",
          },
        },
      ),
    );
    if (run.budget?.maxDurationMs) {
      const timer = setTimeout(
        () => this.enforceRun(run.runId),
        run.budget.maxDurationMs + 1,
      ) as number | { unref?: () => void };
      if (typeof timer === "object") timer.unref?.();
    }
    this.contexts.set(run.runId, {
      runtime: request.runtime,
      signal: request.signal,
      poolLimit: request.poolLimit ?? (() => 1),
      workspaces: request.workspaces,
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

  listRuns(parentSessionId?: string): FleetRun[] {
    return [...this.runs.values()].filter(
      (run) =>
        !parentSessionId ||
        run.parentSessionId === parentSessionId ||
        run.historical,
    );
  }

  getEvents(runId: string, afterSeq = 0): FleetEvent[] {
    return (this.events.get(runId) ?? []).filter(
      (event) => event.seq > afterSeq,
    );
  }

  onEvent(listener: (event: FleetEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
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

  onUpdate(listener: (worker: WorkerRecord) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  cancelWorker(workerId: string, reason: string): boolean {
    const worker = this.workers.get(workerId);
    if (
      !worker ||
      worker.historical ||
      TERMINAL_WORKER_STATES.includes(worker.state)
    ) {
      return false;
    }
    this.cancelReasons.set(workerId, reason);
    if (worker.state === "queued" || worker.state === "blocked") {
      this.finish(worker, { state: "cancelled", report: reason });
    }
    this.controllers.get(workerId)?.abort();
    return true;
  }

  retryWorker(workerId: string): ExecutionAttempt {
    const worker = this.workers.get(workerId);
    if (worker?.historical) {
      throw new Error(`Worker ${workerId} is historical and cannot be resumed`);
    }
    if (worker?.state !== "failed" && worker?.state !== "cancelled") {
      throw new Error(
        `Worker ${workerId} cannot be retried from ${worker?.state ?? "an unknown state"}`,
      );
    }
    return this.requeue(worker, "retry");
  }

  followUpWorker(workerId: string, instruction: string): ExecutionAttempt {
    const worker = this.workers.get(workerId);
    if (worker?.historical) {
      throw new Error(`Worker ${workerId} is historical and cannot be resumed`);
    }
    if (worker?.state !== "completed") {
      throw new Error(
        `Worker ${workerId} accepts follow-ups only when completed, not ${worker?.state ?? "unknown"}`,
      );
    }
    return this.requeue(worker, "followUp", instruction);
  }

  steerWorker(workerId: string, instruction: string): SteeringInstruction {
    const worker = this.workers.get(workerId);
    if (worker?.historical) {
      throw new Error(`Worker ${workerId} is historical and cannot be steered`);
    }
    if (worker?.state !== "running" && worker?.state !== "queued") {
      throw new Error(
        `Worker ${workerId} can be steered only while queued or running, not ${worker?.state ?? "unknown"}`,
      );
    }
    const steer: SteeringInstruction = {
      steerId: uuidv4(),
      instruction,
      attempt: currentAttempt(worker).number,
      requestedAt: Date.now(),
    };
    (worker.steering ??= []).push(steer);
    this.emitWorker(worker, {
      type: "worker.steer",
      status: "requested",
      message: instruction,
    });
    this.touch(worker);
    return steer;
  }

  private requeue(
    worker: WorkerRecord,
    reason: "retry" | "followUp",
    instruction?: string,
  ): ExecutionAttempt {
    assertTransition(worker.state, "queued");
    const previous = currentAttempt(worker);
    worker.outcome = undefined;
    worker.diff = undefined;
    worker.diffError = undefined;
    worker.integration = undefined;
    worker.checkpoint = undefined;
    worker.checkpointValidation = undefined;
    worker.phase = undefined;
    const attempt: ExecutionAttempt = {
      attemptId: uuidv4(),
      number: previous.number + 1,
      reason,
      previousAttemptId: previous.attemptId,
      queuedAt: Date.now(),
      instruction,
    };
    worker.attempts.push(attempt);
    this.transition(worker, "queued", {
      worker: {
        config: worker.config,
        sessionId: worker.sessionId,
        dependsOn: worker.dependsOn,
        resource: worker.resource,
        createdAt: worker.createdAt,
        attemptReason: reason,
        attemptInstruction: instruction,
      },
    });
    const context = this.contexts.get(worker.runId)!;
    if (context.signal.aborted) {
      context.signal = new AbortController().signal;
    }
    void this.start(worker);
    return attempt;
  }

  /**
   * Human-controlled diff integration (#111). These run only from GUI
   * actions; no delegate tool exposes them, so a model cannot accept
   * its own or another worker's changes into the main workspace.
   */
  private integrationWorkspaces(workerId: string): WorkerWorkspaces {
    const worker = this.workers.get(workerId);
    if (!worker) throw new Error(`Unknown worker ${workerId}`);
    const workspaces = this.contexts.get(worker.runId)?.workspaces;
    if (!workspaces?.prepareIntegration) {
      throw new Error("Diff integration is not configured for this run");
    }
    return workspaces;
  }

  async prepareIntegration(workerIds: string[]): Promise<IntegrationCandidate> {
    if (!workerIds.length) throw new Error("No workers selected");
    const candidate = await this.integrationWorkspaces(workerIds[0])
      .prepareIntegration!(workerIds);
    for (const workerId of workerIds) {
      const worker = this.workers.get(workerId);
      if (!worker) continue;
      const conflicts = candidate.conflicts.filter(
        (c) => c.workerId === workerId,
      );
      worker.integration = {
        state: conflicts.length ? "conflict" : "candidate",
        candidateId: candidate.candidateId,
        conflicts: conflicts.length ? conflicts : undefined,
        mainHead: candidate.mainHead,
      };
      this.emitWorker(
        worker,
        {
          type: "worker.progress",
          message: conflicts.length
            ? `Integration candidate prepared with conflicts: ${conflicts.map((c) => c.reason).join("; ")}`
            : `Integration candidate prepared: ${candidate.totals.files} file(s), +${candidate.totals.additions}/-${candidate.totals.deletions}, awaiting human accept`,
        },
        { integration: worker.integration },
      );
      this.touch(worker);
    }
    return candidate;
  }

  async acceptIntegration(
    candidateId: string,
    workerId: string,
  ): Promise<IntegrationCandidate> {
    const candidate =
      await this.integrationWorkspaces(workerId).acceptIntegration!(
        candidateId,
      );
    for (const id of candidate.appliedWorkerIds) {
      const worker = this.workers.get(id);
      if (!worker) continue;
      worker.integration = {
        state: "accepted",
        candidateId,
        decidedAt: candidate.acceptedAt,
        mainHead: candidate.mainHead,
      };
      this.emitWorker(
        worker,
        {
          type: "worker.progress",
          message:
            "Worker changes accepted by human and applied to the main workspace",
        },
        { integration: worker.integration },
      );
      this.touch(worker);
    }
    return candidate;
  }

  async rejectIntegration(workerId: string): Promise<WorkerIntegration> {
    const integration =
      await this.integrationWorkspaces(workerId).rejectIntegration!(workerId);
    const worker = this.workers.get(workerId)!;
    worker.integration = integration;
    this.emitWorker(
      worker,
      {
        type: "worker.progress",
        message:
          "Worker changes rejected by human; diff and worktree retained for inspection",
      },
      { integration: worker.integration },
    );
    this.touch(worker);
    return integration;
  }

  async disposeIntegration(workerId: string): Promise<boolean> {
    const disposed =
      await this.integrationWorkspaces(workerId).disposeIntegration!(workerId);
    const worker = this.workers.get(workerId)!;
    if (disposed) {
      worker.integration = { state: "disposed", decidedAt: Date.now() };
      worker.workspace = undefined;
      this.emitWorker(
        worker,
        {
          type: "worker.progress",
          message: "Worker worktree and diff artifacts disposed by human",
        },
        { integration: worker.integration, workspace: null },
      );
      this.touch(worker);
    }
    return disposed;
  }

  budgetStatus(worker: WorkerRecord): string | undefined {
    return worker.config.budget
      ? budgetLine(worker.config.budget, budgetUse([worker], Date.now()))
      : undefined;
  }

  runBudgetStatus(runId: string): string | undefined {
    const run = this.runs.get(runId);
    return run?.budget ? budgetLine(run.budget, this.runUse(runId)) : undefined;
  }

  private runUse(runId: string) {
    const now = Date.now();
    return {
      ...budgetUse(this.getRunWorkers(runId), now),
      durationMs: now - this.runs.get(runId)!.createdAt,
    };
  }

  private enforce(worker: WorkerRecord): void {
    const own = exceededBudget(
      worker.config.budget,
      budgetUse([worker], Date.now()),
    );
    if (own) {
      this.stopForBudget(worker, `Worker budget exceeded: ${own}`);
    }
    this.enforceRun(worker.runId);
  }

  private enforceRun(runId: string): void {
    const over = exceededBudget(
      this.runs.get(runId)?.budget,
      this.runUse(runId),
    );
    if (!over) return;
    for (const worker of this.getRunWorkers(runId)) {
      this.stopForBudget(worker, `Run budget exceeded: ${over}`);
    }
  }

  private stopForBudget(worker: WorkerRecord, reason: string): void {
    if (
      TERMINAL_WORKER_STATES.includes(worker.state) ||
      this.budgetStops.has(worker.workerId)
    ) {
      return;
    }
    this.budgetStops.set(worker.workerId, reason);
    if (worker.state === "queued" || worker.state === "blocked") {
      this.finish(worker, { state: "cancelled", report: reason });
    }
    this.controllers.get(worker.workerId)?.abort();
  }

  private start(worker: WorkerRecord): Promise<void> {
    const execution = this.execute(worker);
    this.executions.set(worker.workerId, execution);
    return execution;
  }

  private transition(
    worker: WorkerRecord,
    to: WorkerState,
    extra?: StoredExtra,
  ): void {
    assertTransition(worker.state, to);
    worker.state = to;
    worker.updatedAt = Date.now();
    if (SETTLED_WORKER_STATES.includes(to)) {
      this.settleWaiters.get(worker.workerId)?.forEach((resolve) => resolve());
      this.settleWaiters.delete(worker.workerId);
    }
    this.emitWorker(
      worker,
      {
        type: stateEvent[to],
        message: currentAttempt(worker).termination?.reason,
      },
      extra,
    );
    this.touch(worker);
  }

  private emit(
    runId: string,
    event: Omit<FleetEvent, "seq" | "at" | "runId">,
    extra?: StoredExtra,
  ) {
    const log = this.events.get(runId)!;
    const parsed = fleetEventSchema.parse({
      ...event,
      seq: log.length + 1,
      at: Date.now(),
      runId,
    });
    log.push(parsed);
    if (this.eventStore) {
      // Durable append is queued in emission order and never blocks or
      // crashes worker execution; failures surface via
      // getPersistenceError and a single warning per failure.
      const stored: StoredFleetEvent = {
        version: FLEET_EVENT_SCHEMA_VERSION,
        eventId: uuidv4(),
        event: parsed,
        ...extra,
      };
      const append = this.persistence.then(() =>
        this.eventStore!.append(stored),
      );
      this.persistence = append.catch((e) => {
        this.persistenceError = e instanceof Error ? e.message : `${e}`;
        console.warn(
          `Fleet event persistence failed: ${this.persistenceError}`,
        );
      });
    }
    for (const listener of this.eventListeners) {
      listener(parsed);
    }
  }

  private emitWorker(
    worker: WorkerRecord,
    event: WorkerEvent,
    extra?: StoredExtra,
  ): void {
    this.emit(
      worker.runId,
      {
        ...event,
        workerId: worker.workerId,
        attempt: currentAttempt(worker).number,
      },
      extra,
    );
  }

  private touch(worker: WorkerRecord): void {
    worker.lastActivityAt = Date.now();
    for (const listener of this.listeners) {
      listener(worker);
    }
  }

  private telemetry(worker: WorkerRecord): WorkerTelemetry {
    const usage: WorkerUsage = {
      source: "unavailable",
      modelCalls: 0,
      toolCalls: 0,
    };
    currentAttempt(worker).usage = usage;
    return {
      modelCall: (call) => {
        usage.source =
          call.measured && usage.source !== "estimated"
            ? "provider"
            : "estimated";
        usage.modelCalls++;
        usage.inputTokens = (usage.inputTokens ?? 0) + call.inputTokens;
        usage.outputTokens = (usage.outputTokens ?? 0) + call.outputTokens;
        usage.provider = call.provider;
        usage.model = call.model;
        usage.contextWindow = call.contextWindow;
        usage.contextUtilization = call.contextWindow
          ? call.inputTokens / call.contextWindow
          : undefined;
        this.emitWorker(worker, { type: "worker.usage", usage: { ...usage } });
        this.touch(worker);
        this.enforce(worker);
      },
      toolCall: (toolName, detail) => {
        usage.toolCalls++;
        this.emitWorker(worker, {
          type: "worker.tool",
          toolName,
          status: "started",
          message: detail,
        });
        this.touch(worker);
        this.enforce(worker);
      },
      toolResult: (toolName, ok, output) => {
        this.emitWorker(worker, {
          type: "worker.tool",
          toolName,
          status: ok ? "completed" : "failed",
          message: output,
        });
        this.touch(worker);
        // With a journal, the after-tool checkpoint is captured in
        // operationCompleted once the journal entry is persisted.
        // Without one, tool completion is still a safe boundary.
        if (!this.journal) {
          void this.captureCheckpoint(worker, "after-tool");
        }
      },
      operationInitiated: async (input) => {
        if (!this.journal) return undefined;
        try {
          const operation = await this.journal.initiate({
            runId: worker.runId,
            workerId: worker.workerId,
            attempt: currentAttempt(worker).number,
            actor: input.actor,
            toolName: input.toolName,
            argsSummary: input.argsSummary,
            args: input.args,
          });
          worker.operations = [...(worker.operations ?? []), operation];
          this.touch(worker);
          return operation;
        } catch (e) {
          this.persistenceError = e instanceof Error ? e.message : `${e}`;
          throw e;
        }
      },
      operationExecuting: async (operationId) => {
        if (!this.journal) return;
        try {
          await this.journal.markExecuting(operationId);
        } catch (e) {
          this.persistenceError = e instanceof Error ? e.message : `${e}`;
          throw e;
        }
        worker.operations = (worker.operations ?? []).map((operation) =>
          operation.operationId === operationId
            ? {
                ...operation,
                state: "executing" as const,
                startedAt: Date.now(),
              }
            : operation,
        );
        this.touch(worker);
      },
      operationCompleted: async (operationId, outcome) => {
        if (!this.journal) return;
        let completed: WorkerOperation | undefined;
        try {
          completed = await this.journal.complete(operationId, outcome);
        } catch (e) {
          this.persistenceError = e instanceof Error ? e.message : `${e}`;
          throw e;
        }
        worker.operations = (worker.operations ?? []).map((operation) =>
          operation.operationId === operationId
            ? (completed ?? {
                ...operation,
                state: outcome.ok
                  ? ("completed" as const)
                  : ("failed" as const),
                completedAt: Date.now(),
              })
            : operation,
        );
        this.touch(worker);
        // Safe boundary (#114): the tool outcome is recorded in the
        // journal, so a checkpoint referencing it can never cause the
        // operation to be replayed. Capture failure is surfaced, not
        // thrown: the tool already ran and must not run again.
        await this.captureCheckpoint(worker, "after-tool");
      },
      takeSteering: () => {
        const pending = (worker.steering ?? []).filter(
          (steer) => steer.deliveredAt === undefined,
        );
        for (const steer of pending) {
          steer.deliveredAt = Date.now();
          this.emitWorker(worker, {
            type: "worker.steer",
            status: "delivered",
            message: steer.instruction,
          });
        }
        return pending.map((steer) => steer.instruction);
      },
      message: (role, text) => {
        if (!text) return;
        this.emitWorker(worker, {
          type: "worker.message",
          role,
          message: text,
        });
        this.touch(worker);
        // A completed worker/reviewer message is a stable model-turn
        // boundary (#114): usage is recorded and no request is in
        // flight. Parent/result messages are not worker execution.
        if (role === "worker" || role === "reviewer") {
          void this.captureCheckpoint(worker, "after-model-turn");
        }
      },
      approval: (toolName, status) => {
        this.emitWorker(worker, { type: "worker.approval", toolName, status });
        this.touch(worker);
        if (status === "requested") {
          this.pendingApprovals.set(worker.workerId, {
            toolName,
            requestedAt: Date.now(),
          });
          // Pending approval is a safe boundary (#114): nothing has
          // executed yet and the approval stays pending for a human.
          void this.captureCheckpoint(worker, "pending-approval");
        } else {
          this.pendingApprovals.delete(worker.workerId);
        }
      },
      progress: ({ phase, message }) => {
        if (phase && phase !== worker.phase) {
          worker.phase = phase;
          this.emitWorker(worker, { type: "worker.phase", phase });
        }
        if (message) {
          this.emitWorker(worker, { type: "worker.progress", message });
        }
        this.touch(worker);
      },
    };
  }

  private finish(worker: WorkerRecord, outcome: WorkerOutcome): void {
    const reason = this.cancelReasons.get(worker.workerId);
    this.cancelReasons.delete(worker.workerId);
    if (reason && outcome.state === "cancelled") {
      outcome = { ...outcome, report: reason };
    }
    const budget = this.budgetStops.get(worker.workerId);
    this.budgetStops.delete(worker.workerId);
    const budgetStop = budget !== undefined && outcome.state !== "completed";
    if (budgetStop) {
      outcome = {
        ...outcome,
        state: worker.state === "queued" ? "cancelled" : "failed",
        report: budget,
        result: {
          version: WORKER_RESULT_VERSION,
          status: "failed",
          error: { code: "budget", message: budget },
        },
      };
    }
    assertTransition(worker.state, outcome.state);
    worker.outcome = outcome;
    if (outcome.result) {
      this.emitWorker(worker, {
        type: "worker.result",
        result: outcome.result,
      });
    }
    const attempt = currentAttempt(worker);
    attempt.outcome = outcome;
    attempt.endedAt = Date.now();
    attempt.termination = {
      kind: budgetStop ? "budget" : terminationKind[outcome.state],
      reason: outcome.state === "completed" ? undefined : outcome.report,
    };
    this.transition(worker, outcome.state, {
      outcome: {
        state: outcome.state,
        report: outcome.report,
        model: outcome.model,
        toolCalls: outcome.toolCalls,
      },
      workspace: worker.workspace ?? null,
      diff: worker.diff,
      diffError: worker.diffError ?? null,
      integration: worker.integration,
    });
  }

  /**
   * #110: collect the worker diff from Git state in the assigned
   * worktree and reference the verified artifact from the result.
   * Worker-reported files are validated, never trusted: the result
   * filesChanged list is replaced with the Git-derived set. Collection
   * failure keeps the worktree so uncommitted changes are not lost.
   */
  private async collectDiff(
    worker: WorkerRecord,
    outcome: WorkerOutcome,
    workspaces?: WorkerWorkspaces,
  ): Promise<WorkerOutcome> {
    if (!workspaces?.collectDiff) {
      worker.diffError = "No diff collector is configured";
      return outcome;
    }
    const reported =
      outcome.result?.status === "completed" ? outcome.result.filesChanged : [];
    try {
      const diff = await workspaces.collectDiff(
        worker.runId,
        worker.workerId,
        currentAttempt(worker).number,
        reported,
      );
      worker.diff = diff;
      worker.diffError = undefined;
      this.emitWorker(
        worker,
        {
          type: "worker.progress",
          message:
            `Diff collected: ${diff.totals.files} file(s), ` +
            `+${diff.totals.additions}/-${diff.totals.deletions} ` +
            `against ${diff.baseRevision.slice(0, 8)}` +
            (diff.uncommitted ? ", uncommitted changes kept in worktree" : "") +
            (diff.validation.verified
              ? ""
              : `; unverified reported files rejected: ${diff.validation.unverifiedFiles.join(", ")}`),
        },
        { diff, diffError: null, workspace: worker.workspace },
      );
      const result = outcome.result;
      if (result?.status === "completed") {
        return {
          ...outcome,
          result: {
            ...result,
            filesChanged: diff.files.map((file) => file.path),
            artifacts: [
              ...result.artifacts.filter((a) => a.kind !== "diff"),
              { kind: "diff" as const, ref: diff.ref },
            ],
            diff,
          },
        };
      }
      if (result?.status === "blocked") {
        return {
          ...outcome,
          result: {
            ...result,
            artifacts: [
              ...result.artifacts.filter((a) => a.kind !== "diff"),
              { kind: "diff" as const, ref: diff.ref },
            ],
            diff,
          },
        };
      }
      return outcome;
    } catch (e) {
      worker.diffError = e instanceof Error ? e.message : `${e}`;
      this.emitWorker(
        worker,
        {
          type: "worker.progress",
          message: `Diff collection failed, worktree kept: ${worker.diffError}`,
        },
        { diffError: worker.diffError },
      );
      return outcome;
    }
  }

  private settled(worker: WorkerRecord): Promise<void> {
    if (SETTLED_WORKER_STATES.includes(worker.state)) return Promise.resolve();
    return new Promise((resolve) => {
      const waiters = this.settleWaiters.get(worker.workerId) ?? [];
      this.settleWaiters.set(worker.workerId, [...waiters, resolve]);
    });
  }

  private async prerequisitesMet(worker: WorkerRecord): Promise<boolean> {
    const prerequisites = (worker.dependsOn ?? []).map((id) =>
      this.workers.get(id)!,
    );
    const attempt = currentAttempt(worker);
    const waiting = prerequisites.filter(
      (prerequisite) => !SETTLED_WORKER_STATES.includes(prerequisite.state),
    );
    if (waiting.length) {
      this.emitWorker(worker, {
        type: "worker.progress",
        message: `Waiting for ${waiting.map((p) => p.config.title).join(", ")}`,
      });
      await Promise.all(
        waiting.map((prerequisite) => this.settled(prerequisite)),
      );
    }
    if (worker.state !== "queued" || currentAttempt(worker) !== attempt) {
      return false;
    }
    const unmet = prerequisites.filter((p) => p.state !== "completed");
    if (!unmet.length || worker.config.onDependencyFailure === "run") {
      return true;
    }
    this.finish(worker, {
      state: "cancelled",
      report: `Prerequisite not completed: ${unmet
        .map((p) => `"${p.config.title}" ${p.state}`)
        .join(", ")}`,
    });
    return false;
  }

  private async execute(worker: WorkerRecord): Promise<void> {
    if (worker.state !== "queued") return;
    if (worker.dependsOn && !(await this.prerequisitesMet(worker))) return;
    const { runtime, signal, poolLimit, workspaces } = this.contexts.get(
      worker.runId,
    )!;
    if (signal.aborted) {
      this.finish(worker, { state: "cancelled", report: "Cancelled" });
      return;
    }
    this.enforce(worker);
    if (worker.state !== "queued") return;
    const attempt = currentAttempt(worker);
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal.addEventListener("abort", abort, { once: true });
    this.controllers.set(worker.workerId, controller);
    const cleanup = () => {
      signal.removeEventListener("abort", abort);
      if (this.controllers.get(worker.workerId) === controller) {
        this.controllers.delete(worker.workerId);
      }
    };
    const granted = worker.resource
      ? await this.pools
          .acquire(
            worker.resource.poolId,
            poolLimit(worker.resource),
            worker.config.priority ?? 0,
            controller.signal,
          )
          .catch(() => undefined)
      : () => {};
    if (controller.signal.aborted) granted?.();
    const release = controller.signal.aborted ? undefined : granted;
    const current = () =>
      currentAttempt(worker) === attempt && worker.state === "queued";
    if (!release) {
      cleanup();
      if (current()) {
        this.finish(worker, { state: "cancelled", report: "Cancelled" });
      }
      return;
    }
    if (current()) this.enforce(worker);
    if (!current()) {
      release();
      cleanup();
      return;
    }
    this.transition(worker, "running");
    currentAttempt(worker).startedAt = worker.updatedAt;
    const maxDurationMs = worker.config.budget?.maxDurationMs;
    const timer =
      maxDurationMs &&
      setTimeout(
        () => this.enforce(worker),
        maxDurationMs - budgetUse([worker], Date.now()).durationMs + 1,
      );
    let outcome: WorkerOutcome;
    try {
      // #109: write and test profiles run in an assigned worktree.
      // assignWorkspace throws when none can be provided, so the worker
      // fails closed instead of running in the main workspace.
      if (resolveProfile(worker.config).requiresWorktree) {
        worker.workspace = await assignWorkspace(worker, workspaces);
        this.emitWorker(
          worker,
          {
            type: "worker.progress",
            message: `Worktree assigned: ${worker.workspace.branch} at ${worker.workspace.baseRevision.slice(0, 8)}`,
          },
          { workspace: worker.workspace },
        );
      }
      outcome = await runtime(
        worker,
        controller.signal,
        this.telemetry(worker),
      );
    } catch (e) {
      outcome = {
        state: controller.signal.aborted ? "cancelled" : "failed",
        report: e instanceof Error ? e.message : `${e}`,
      };
    } finally {
      clearTimeout(timer || undefined);
      release();
      cleanup();
    }
    if (worker.workspace) {
      outcome = await this.collectDiff(worker, outcome, workspaces);
    } else if (outcome.result?.status === "completed") {
      // No assigned worktree means no Git state to verify against, so a
      // worker claim of changed files is never trusted as proof.
      outcome = {
        ...outcome,
        result: { ...outcome.result, filesChanged: [] },
      };
    }
    // Settled boundary (#114): capture before worktree cleanup so the
    // checkpoint retains the workspace, branch and diff artifact refs.
    await this.captureCheckpoint(worker, "settled", outcome.state);
    if (
      worker.workspace &&
      !worker.diffError &&
      (await workspaces!.cleanup(worker.workerId).catch(() => false))
    ) {
      worker.workspace = undefined;
    }
    this.finish(worker, outcome);
  }
}

async function assignWorkspace(
  worker: WorkerRecord,
  workspaces?: WorkerWorkspaces,
) {
  if (!workspaces) {
    throw new Error(
      "Workers with this profile need an isolated worktree, and none is configured; denied fail-closed",
    );
  }
  return (
    workspaces.entries().find((entry) => entry.workerId === worker.workerId) ??
    (await workspaces.create(worker.runId, worker.workerId))
  );
}

export const fleetService = new FleetService({
  eventStore: new SqliteFleetEventStore(),
  journal: new SqliteFleetJournal(),
  checkpoints: new SqliteFleetCheckpointStore(),
});
