import { z } from "zod";

/**
 * Safe execution checkpoints (#114). A checkpoint is a durable snapshot
 * taken only at a safe execution boundary: after a tool operation has
 * completed and its journal entry is persisted (#113), after a stable
 * model turn, when an approval becomes pending, or when the worker
 * settles. It captures or references everything recovery (#115) needs
 * to reconstruct the worker without guessing: identity, attempt, task,
 * profile and grants, model/provider identifiers, workspace and branch,
 * session position plus a capped redacted message snapshot, progress,
 * budget consumption, artifact references, pending approval, journal
 * position and event position.
 *
 * A checkpoint never snapshots an in-flight model request or a tool
 * operation that has not reached a recorded outcome, and creating one
 * never re-runs anything: it is a read of runtime state plus one
 * append. Model/provider configuration is identifiers only; secrets
 * stay in secret references and are never persisted here. This module
 * defines the format and the restore reconstruction; automatic resume
 * orchestration is #115.
 */
export const FLEET_CHECKPOINT_SCHEMA_VERSION = 1;

export type CheckpointBoundary =
  "after-tool" | "after-model-turn" | "pending-approval" | "settled";

export const CHECKPOINT_BOUNDARIES: readonly CheckpointBoundary[] = [
  "after-tool",
  "after-model-turn",
  "pending-approval",
  "settled",
];

const budgetSchema = z.object({
  maxSteps: z.number().positive().optional(),
  maxDurationMs: z.number().positive().optional(),
  maxToolCalls: z.number().positive().optional(),
  maxInputTokens: z.number().positive().optional(),
  maxOutputTokens: z.number().positive().optional(),
  maxCostUsd: z.number().positive().optional(),
});

export const workerCheckpointSchema = z.object({
  version: z.literal(FLEET_CHECKPOINT_SCHEMA_VERSION),
  checkpointId: z.string().min(1),
  runId: z.string().min(1),
  workerId: z.string().min(1),
  attempt: z.number().int().positive(),
  attemptId: z.string().min(1),
  boundary: z.enum([
    "after-tool",
    "after-model-turn",
    "pending-approval",
    "settled",
  ]),
  createdAt: z.number(),
  /** Task instructions, redacted and capped on capture. */
  task: z.object({
    title: z.string(),
    prompt: z.string(),
    instruction: z.string().optional(),
    files: z.array(z.string()).optional(),
    directories: z.array(z.string()).optional(),
  }),
  profile: z.enum([
    "researcher",
    "reviewer",
    "implementer",
    "tester",
    "integrator",
  ]),
  capabilities: z.array(
    z.enum(["read", "search", "write", "shell", "inspectDiff", "runTests"]),
  ),
  externalResources: z.array(
    z.enum(["docker", "database", "hardware", "shared-service", "network"]),
  ),
  /** Identifiers only. Never an API key or resolved secret value. */
  model: z.object({
    provider: z.string().optional(),
    model: z.string().optional(),
    configuredModel: z.string().optional(),
    contextWindow: z.number().positive().optional(),
  }),
  workspace: z
    .object({
      /** Assigned worktree path for write/test profiles. */
      path: z.string().min(1),
      branch: z.string().min(1),
      baseRevision: z.string().min(1),
    })
    .nullable(),
  session: z.object({
    sessionId: z.string().optional(),
    /** Last fleet event seq for this run at capture time (#112). */
    eventSeq: z.number().int().nonnegative(),
    /**
     * Capped, redacted snapshot of recent worker/reviewer messages.
     * The durable transcript is the event store; this is the tail a
     * resumed conversation needs without replaying the whole run.
     */
    messages: z.array(
      z.object({
        role: z.enum(["parent", "worker", "reviewer", "result"]),
        text: z.string(),
      }),
    ),
  }),
  progress: z.object({
    state: z.enum([
      "queued",
      "running",
      "blocked",
      "completed",
      "failed",
      "cancelled",
    ]),
    phase: z
      .enum([
        "planning",
        "researching",
        "implementing",
        "testing",
        "reviewing",
        "revising",
        "reporting",
      ])
      .optional(),
    /** Model calls so far in this attempt (budget steps). */
    step: z.number().int().nonnegative(),
    toolCalls: z.number().int().nonnegative(),
    startedAt: z.number().optional(),
  }),
  budget: z.object({
    limits: budgetSchema.optional(),
    runLimits: budgetSchema.optional(),
    use: z.object({
      steps: z.number().int().nonnegative(),
      toolCalls: z.number().int().nonnegative(),
      inputTokens: z.number().nonnegative(),
      outputTokens: z.number().nonnegative(),
      durationMs: z.number().nonnegative(),
    }),
    usage: z
      .object({
        source: z.enum(["provider", "estimated", "unavailable"]),
        modelCalls: z.number().int().nonnegative(),
        toolCalls: z.number().int().nonnegative(),
        inputTokens: z.number().nonnegative().optional(),
        outputTokens: z.number().nonnegative().optional(),
        costUsd: z.number().nonnegative().optional(),
      })
      .optional(),
  }),
  artifacts: z.array(
    z.object({
      kind: z.string().min(1),
      ref: z.string().min(1),
      patchPath: z.string().optional(),
      baseRevision: z.string().optional(),
    }),
  ),
  pendingApproval: z
    .object({
      toolName: z.string().min(1),
      requestedAt: z.number(),
      /** Journal operation, when approval follows initiation. */
      operationId: z.string().optional(),
    })
    .nullable(),
  journal: z.object({
    /** Operations recorded for this worker attempt at capture time. */
    operationCount: z.number().int().nonnegative(),
    lastOperationId: z.string().optional(),
    lastOperationState: z
      .enum(["initiated", "executing", "completed", "failed", "unknown"])
      .optional(),
    /** Operations still ambiguous at capture time; never replayed. */
    unknownOperationIds: z.array(z.string()),
  }),
});

export type WorkerCheckpoint = z.infer<typeof workerCheckpointSchema>;

export interface CheckpointValidation {
  restorable: boolean;
  /** Explicit incompatibility reasons; empty when restorable. */
  reasons: string[];
}

/**
 * Worker state reconstructed from a valid checkpoint, for #115 to
 * consume. Reconstruction is pure data: nothing is executed, no tool
 * is replayed, and a pending approval stays pending for a human.
 */
export interface RestoredWorkerState {
  runId: string;
  workerId: string;
  attempt: number;
  attemptId: string;
  boundary: CheckpointBoundary;
  checkpointId: string;
  config: {
    title: string;
    prompt: string;
    profile: WorkerCheckpoint["profile"];
    capabilities: WorkerCheckpoint["capabilities"];
    externalResources: WorkerCheckpoint["externalResources"];
    model?: string;
    budget?: WorkerCheckpoint["budget"]["limits"];
    files?: string[];
    directories?: string[];
  };
  model: WorkerCheckpoint["model"];
  workspace: WorkerCheckpoint["workspace"];
  session: WorkerCheckpoint["session"];
  progress: WorkerCheckpoint["progress"];
  budget: WorkerCheckpoint["budget"];
  artifacts: WorkerCheckpoint["artifacts"];
  pendingApproval: WorkerCheckpoint["pendingApproval"];
  journal: WorkerCheckpoint["journal"];
}

export type CheckpointRestore =
  { ok: true; state: RestoredWorkerState } | { ok: false; reasons: string[] };

/**
 * Parse an unknown payload as a checkpoint. Incompatible formats are
 * rejected explicitly with reasons instead of being coerced: a newer
 * schema version, a missing version, or a malformed body.
 */
export function parseCheckpoint(
  raw: unknown,
):
  | { ok: true; checkpoint: WorkerCheckpoint }
  | { ok: false; reasons: string[] } {
  if (!raw || typeof raw !== "object") {
    return { ok: false, reasons: ["Checkpoint payload is not an object"] };
  }
  const version = (raw as { version?: unknown }).version;
  if (version !== FLEET_CHECKPOINT_SCHEMA_VERSION) {
    return {
      ok: false,
      reasons: [
        `Unsupported checkpoint schema version ${String(version)} (expected ${FLEET_CHECKPOINT_SCHEMA_VERSION})`,
      ],
    };
  }
  const parsed = workerCheckpointSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      reasons: parsed.error.issues
        .slice(0, 5)
        .map((issue) => `${issue.path.join(".")}: ${issue.message}`),
    };
  }
  return { ok: true, checkpoint: parsed.data };
}

/** Reconstruct worker state from a checkpoint already validated. */
export function restoreFromCheckpoint(
  checkpoint: WorkerCheckpoint,
): RestoredWorkerState {
  return {
    runId: checkpoint.runId,
    workerId: checkpoint.workerId,
    attempt: checkpoint.attempt,
    attemptId: checkpoint.attemptId,
    boundary: checkpoint.boundary,
    checkpointId: checkpoint.checkpointId,
    config: {
      title: checkpoint.task.title,
      prompt: checkpoint.task.prompt,
      profile: checkpoint.profile,
      capabilities: [...checkpoint.capabilities],
      externalResources: [...checkpoint.externalResources],
      model: checkpoint.model.configuredModel,
      budget: checkpoint.budget.limits,
      files: checkpoint.task.files,
      directories: checkpoint.task.directories,
    },
    model: { ...checkpoint.model },
    workspace: checkpoint.workspace ? { ...checkpoint.workspace } : null,
    session: {
      ...checkpoint.session,
      messages: checkpoint.session.messages.map((message) => ({ ...message })),
    },
    progress: { ...checkpoint.progress },
    budget: structuredClone(checkpoint.budget),
    artifacts: checkpoint.artifacts.map((artifact) => ({ ...artifact })),
    pendingApproval: checkpoint.pendingApproval
      ? { ...checkpoint.pendingApproval }
      : null,
    journal: {
      ...checkpoint.journal,
      unknownOperationIds: [...checkpoint.journal.unknownOperationIds],
    },
  };
}
