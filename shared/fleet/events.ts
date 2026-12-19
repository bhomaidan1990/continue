import { z } from "zod";

import { workerDiffArtifactSchema } from "./diff";
import { workerRecoverySchema } from "./recovery";
import { workerResultSchema } from "./result";

export const fleetEventSchema = z.object({
  seq: z.number().int().positive(),
  at: z.number(),
  runId: z.string().min(1),
  workerId: z.string().min(1).optional(),
  attempt: z.number().int().positive().optional(),
  type: z.enum([
    "run.created",
    "worker.queued",
    "worker.started",
    "worker.phase",
    "worker.progress",
    "worker.message",
    "worker.steer",
    "worker.tool",
    "worker.approval",
    "worker.usage",
    "worker.result",
    "worker.completed",
    "worker.blocked",
    "worker.failed",
    "worker.cancelled",
    "worker.recovery",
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
  message: z.string().optional(),
  role: z.enum(["parent", "worker", "reviewer", "result"]).optional(),
  toolName: z.string().optional(),
  status: z
    .enum([
      "requested",
      "delivered",
      "approved",
      "denied",
      "started",
      "completed",
      "failed",
    ])
    .optional(),
  usage: z
    .object({
      source: z.enum(["provider", "estimated", "unavailable"]),
      modelCalls: z.number().int().nonnegative(),
      toolCalls: z.number().int().nonnegative(),
      inputTokens: z.number().nonnegative().optional(),
      outputTokens: z.number().nonnegative().optional(),
      contextWindow: z.number().positive().optional(),
      contextUtilization: z.number().nonnegative().optional(),
      provider: z.string().optional(),
      model: z.string().optional(),
      costUsd: z.number().nonnegative().optional(),
    })
    .optional(),
  result: workerResultSchema.optional(),
});

export type FleetEvent = z.infer<typeof fleetEventSchema>;
export type FleetEventType = FleetEvent["type"];

/**
 * Durable worker event storage (#112). FleetService emits FleetEvents in
 * memory for the live UI; the same events are appended to a SQLite store
 * wrapped in this versioned envelope. The envelope carries the snapshots
 * a projection needs to rebuild runs, workers and transcripts from events
 * alone after a restart: run identity on run.created, worker config on
 * worker.queued, and outcome/workspace/diff/integration state on the
 * events that settle them. Payloads are redacted and size-capped by the
 * store before they are written.
 */
export const FLEET_EVENT_SCHEMA_VERSION = 1;

const executionBudgetSchema = z.object({
  maxSteps: z.number().optional(),
  maxDurationMs: z.number().optional(),
  maxToolCalls: z.number().optional(),
  maxInputTokens: z.number().optional(),
  maxOutputTokens: z.number().optional(),
  maxCostUsd: z.number().optional(),
});

const workerConfigSchema = z.object({
  title: z.string().min(1),
  prompt: z.string(),
  model: z.string().optional(),
  provider: z.string().optional(),
  tools: z.array(z.string()).optional(),
  files: z.array(z.string()).optional(),
  directories: z.array(z.string()).optional(),
  capabilities: z
    .array(
      z.enum(["read", "search", "write", "shell", "inspectDiff", "runTests"]),
    )
    .optional(),
  profile: z
    .enum(["researcher", "reviewer", "implementer", "tester", "integrator"])
    .optional(),
  externalResources: z
    .array(
      z.enum(["docker", "database", "hardware", "shared-service", "network"]),
    )
    .optional(),
  budget: executionBudgetSchema.optional(),
  priority: z.number().optional(),
  resourceKind: z.enum(["local-gpu", "remote-gpu", "cloud", "cpu"]).optional(),
  expectedResult: z.enum(["completed", "blocked", "failed"]).optional(),
  dependsOn: z.array(z.string()).optional(),
  onDependencyFailure: z.enum(["cancel", "run"]).optional(),
});

const workerWorkspaceSchema = z.object({
  path: z.string().min(1),
  branch: z.string().min(1),
  baseRevision: z.string().min(1),
  createdAt: z.number(),
});

const workerIntegrationSchema = z.object({
  state: z.enum([
    "pending",
    "candidate",
    "conflict",
    "accepted",
    "rejected",
    "disposed",
  ]),
  candidateId: z.string().optional(),
  conflicts: z
    .array(
      z.object({
        workerId: z.string(),
        ref: z.string(),
        files: z.array(z.string()),
        reason: z.string(),
      }),
    )
    .optional(),
  decidedAt: z.number().optional(),
  mainHead: z.string().optional(),
  reason: z.string().optional(),
});

export const storedFleetEventSchema = z.object({
  version: z.literal(FLEET_EVENT_SCHEMA_VERSION),
  /** Unique per event; deterministic for legacy card imports. */
  eventId: z.string().min(1),
  /** Imported from pre-#112 JSON subagent cards; never resumable. */
  legacy: z.boolean().optional(),
  event: fleetEventSchema,
  run: z
    .object({
      parentSessionId: z.string().optional(),
      parentToolCallId: z.string().optional(),
      createdAt: z.number(),
      budget: executionBudgetSchema.optional(),
      recipe: z
        .object({
          name: z.string().min(1),
          version: z.number().int().positive(),
          source: z.enum(["builtin", "global", "workspace"]),
          path: z.string().optional(),
          hash: z.string().optional(),
        })
        .optional(),
    })
    .optional(),
  worker: z
    .object({
      config: workerConfigSchema,
      sessionId: z.string().optional(),
      dependsOn: z.array(z.string()).optional(),
      resource: z
        .object({
          poolId: z.string(),
          kind: z.enum(["local-gpu", "remote-gpu", "cloud", "cpu"]),
          provider: z.string().optional(),
        })
        .optional(),
      createdAt: z.number(),
      attemptReason: z
        .enum(["initial", "retry", "followUp", "resume"])
        .optional(),
      attemptInstruction: z.string().optional(),
    })
    .optional(),
  outcome: z
    .object({
      state: z.enum(["completed", "blocked", "failed", "cancelled"]),
      report: z.string(),
      model: z.string().optional(),
      toolCalls: z.array(z.string()).optional(),
    })
    .optional(),
  /** Null clears a previously assigned workspace (disposal/cleanup). */
  workspace: workerWorkspaceSchema.nullable().optional(),
  diff: workerDiffArtifactSchema.optional(),
  diffError: z.string().nullable().optional(),
  integration: workerIntegrationSchema.optional(),
  /** Restart recovery classification snapshot (#115). */
  recovery: workerRecoverySchema.optional(),
});

export type StoredFleetEvent = z.infer<typeof storedFleetEventSchema>;
