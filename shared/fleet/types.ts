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

export type WorkerControlOperation = "cancel" | "retry" | "steer" | "followUp";

export type WorkerCapability =
  "read" | "search" | "write" | "shell" | "inspectDiff" | "runTests";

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

export type AttemptReason = "initial" | "retry" | "followUp";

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
  tools?: string[];
  files?: string[];
  directories?: string[];
  capabilities?: WorkerCapability[];
  budget?: ExecutionBudget;
  priority?: number;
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

export interface Worker extends WorkerIdentity {
  config: WorkerConfig;
  state: WorkerState;
  phase?: WorkerPhase;
  sessionId?: string;
  resource?: ResourceRef;
  attempts: ExecutionAttempt[];
  steering?: SteeringInstruction[];
  updatedAt: number;
  lastActivityAt?: number;
}

export interface FleetRun {
  runId: string;
  parentSessionId?: string;
  parentToolCallId?: string;
  createdAt: number;
  workerIds: string[];
  budget?: ExecutionBudget;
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
