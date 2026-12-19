import type { CheckpointValidation, WorkerCheckpoint } from "./checkpoint";
import type { WorkerDiffArtifact } from "./diff";
import type { WorkerIntegration } from "./integration";
import type { WorkerOperation } from "./journal";
import type { FleetRecipeProvenance } from "./recipe";
import type { WorkerRecovery } from "./recovery";
import type { WorkerResult } from "./result";

export type WorkerState =
  "queued" | "running" | "blocked" | "completed" | "failed" | "cancelled";

export type WorkerPhase =
  | "planning"
  | "researching"
  | "implementing"
  | "testing"
  | "reviewing"
  | "revising"
  | "reporting";

export type WorkerControlOperation =
  "cancel" | "retry" | "steer" | "followUp" | "resume";

export type WorkerCapability =
  "read" | "search" | "write" | "shell" | "inspectDiff" | "runTests";

/**
 * Reusable capability profile for a worker (#109). The profile is the
 * permission contract: the runtime derives the tool set, filesystem root
 * and shell policy from it and enforces them on every tool call. A prompt
 * cannot widen it. Omitting the profile means "researcher" (read-only),
 * which preserves the pre-#109 delegate behaviour.
 */
export type WorkerProfileId =
  "researcher" | "reviewer" | "implementer" | "tester" | "integrator";

/**
 * Resources outside the assigned filesystem root. Each one needs an
 * explicit grant on the worker config; without a grant the runtime denies
 * commands and tools that reach for it.
 */
export type ExternalResource =
  "docker" | "database" | "hardware" | "shared-service" | "network";

export type TerminationKind =
  | "completed"
  | "blocked"
  | "error"
  | "cancelled"
  | "budget"
  | "timeout"
  | "interrupted";

export type UsageSource = "provider" | "estimated" | "unavailable";

export interface WorkerUsage {
  source: UsageSource;
  modelCalls: number;
  toolCalls: number;
  inputTokens?: number;
  outputTokens?: number;
  contextWindow?: number;
  contextUtilization?: number;
  provider?: string;
  model?: string;
  costUsd?: number;
}

export type AttemptReason = "initial" | "retry" | "followUp" | "resume";

export interface WorkerIdentity {
  runId: string;
  workerId: string;
  parentWorkerId?: string;
  createdAt: number;
}

export interface ResourceRef {
  poolId: string;
  kind: "local-gpu" | "remote-gpu" | "cloud" | "cpu";
  provider?: string;
}

export interface ExecutionBudget {
  maxSteps?: number;
  maxDurationMs?: number;
  maxToolCalls?: number;
  maxInputTokens?: number;
  maxOutputTokens?: number;
  maxCostUsd?: number;
}

export interface WorkerConfig {
  title: string;
  prompt: string;
  model?: string;
  /** Provider preference when no model is named (#116). */
  provider?: string;
  tools?: string[];
  files?: string[];
  directories?: string[];
  capabilities?: WorkerCapability[];
  profile?: WorkerProfileId;
  externalResources?: ExternalResource[];
  budget?: ExecutionBudget;
  priority?: number;
  /** Resource pool kind this worker requires, if any (#116). */
  resourceKind?: ResourceRef["kind"];
  /** Expected typed result status; a mismatch fails the worker (#116). */
  expectedResult?: "completed" | "blocked" | "failed";
  dependsOn?: string[];
  onDependencyFailure?: "cancel" | "run";
}

export interface Termination {
  kind: TerminationKind;
  reason?: string;
}

export interface ExecutionAttempt {
  attemptId: string;
  number: number;
  reason: AttemptReason;
  previousAttemptId?: string;
  queuedAt: number;
  startedAt?: number;
  endedAt?: number;
  termination?: Termination;
  usage?: WorkerUsage;
  instruction?: string;
  outcome?: WorkerOutcome;
}

export interface SteeringInstruction {
  steerId: string;
  instruction: string;
  attempt: number;
  requestedAt: number;
  deliveredAt?: number;
}

export interface WorkerWorkspace {
  path: string;
  branch: string;
  baseRevision: string;
  createdAt: number;
}

export interface Worker extends WorkerIdentity {
  config: WorkerConfig;
  state: WorkerState;
  phase?: WorkerPhase;
  sessionId?: string;
  resource?: ResourceRef;
  attempts: ExecutionAttempt[];
  steering?: SteeringInstruction[];
  dependsOn?: string[];
  workspace?: WorkerWorkspace;
  /** Git-derived diff artifact collected at the end of the last attempt. */
  diff?: WorkerDiffArtifact;
  /** Why diff collection failed, when it did. The worktree is kept then. */
  diffError?: string;
  /** Human integration decision for the diff (#111). */
  integration?: WorkerIntegration;
  /** Execution journal entries for tool operations (#113). */
  operations?: WorkerOperation[];
  /** Latest safe execution checkpoint (#114). */
  checkpoint?: WorkerCheckpoint;
  /** Whether the latest checkpoint is restorable, and why not. */
  checkpointValidation?: CheckpointValidation;
  /** Restored from the durable event store after a restart (#112). */
  historical?: boolean;
  /** Restart recovery classification (#115); set on historical workers. */
  recovery?: WorkerRecovery;
  /** Imported from pre-#112 JSON subagent cards; never resumable. */
  legacy?: boolean;
  updatedAt: number;
  lastActivityAt?: number;
}

export interface FleetRun {
  runId: string;
  /** Restored from the durable event store after a restart (#112). */
  historical?: boolean;
  /** Imported from pre-#112 JSON subagent cards; never resumable. */
  legacy?: boolean;
  parentSessionId?: string;
  parentToolCallId?: string;
  createdAt: number;
  workerIds: string[];
  budget?: ExecutionBudget;
  /** Recipe that launched this run, when launched from one (#116). */
  recipe?: FleetRecipeProvenance;
}

export const WORKER_TRANSITIONS: Record<WorkerState, readonly WorkerState[]> = {
  queued: ["running", "cancelled"],
  running: ["blocked", "completed", "failed", "cancelled"],
  blocked: ["running", "completed", "failed", "cancelled"],
  completed: ["queued"],
  failed: ["queued"],
  cancelled: ["queued"],
};

export const TERMINAL_WORKER_STATES: readonly WorkerState[] = [
  "completed",
  "failed",
  "cancelled",
];

export const SETTLED_WORKER_STATES: readonly WorkerState[] = [
  ...TERMINAL_WORKER_STATES,
  "blocked",
];

export function resolveDependencies(configs: WorkerConfig[]): number[][] {
  const dependencies = configs.map((config) =>
    (config.dependsOn ?? []).map((title) => {
      const matches = configs.flatMap((other, index) =>
        other.title === title ? [index] : [],
      );
      if (matches.length !== 1) {
        throw new Error(
          `Worker "${config.title}" depends on ${matches.length ? "ambiguous" : "unknown"} worker "${title}"`,
        );
      }
      return matches[0];
    }),
  );
  const visited = new Map<number, "visiting" | "done">();
  const visit = (index: number, path: number[]) => {
    if (visited.get(index) === "done") return;
    if (visited.get(index) === "visiting") {
      const cycle = [...path.slice(path.indexOf(index)), index];
      throw new Error(
        `Dependency cycle: ${cycle.map((i) => configs[i].title).join(" -> ")}`,
      );
    }
    visited.set(index, "visiting");
    dependencies[index].forEach((next) => visit(next, [...path, index]));
    visited.set(index, "done");
  };
  configs.forEach((_, index) => visit(index, []));
  return dependencies;
}

export function canTransition(from: WorkerState, to: WorkerState): boolean {
  return WORKER_TRANSITIONS[from].includes(to);
}

export function assertTransition(from: WorkerState, to: WorkerState): void {
  if (!canTransition(from, to)) {
    throw new Error(`Illegal worker transition ${from} -> ${to}`);
  }
}

export function currentAttempt(worker: Worker): ExecutionAttempt {
  return worker.attempts[worker.attempts.length - 1];
}

export interface WorkerOutcome {
  state: "completed" | "blocked" | "failed" | "cancelled";
  report: string;
  result?: WorkerResult;
  model?: string;
  toolCalls?: string[];
}

export interface WorkerRecord extends Worker {
  outcome?: WorkerOutcome;
}
