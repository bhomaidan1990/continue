import { z } from "zod";

import { BuiltInToolNames } from "../tools/builtIn";

/**
 * Execution journal contracts (#113). Every external tool operation a
 * worker runs gets a durable journal entry separate from the lifecycle
 * event transcript (#112), so an interrupted execution can be reconciled
 * without guessing: completed operations carry a persisted result
 * reference, operations left initiated or executing by a crash become
 * "unknown" and are never blindly re-executed. This is metadata and a
 * recovery decision only; no replay happens here (resume is #115) and
 * exactly-once is never claimed for arbitrary side effects.
 */
export const FLEET_JOURNAL_SCHEMA_VERSION = 1;

export type OperationState =
  "initiated" | "executing" | "completed" | "failed" | "unknown";

/**
 * How an operation behaves if it has to be considered again after an
 * interruption. "unknown" is the fail-closed default for tools with no
 * explicit classification.
 */
export type IdempotencyClass =
  "read-only" | "idempotent" | "side-effecting" | "unknown";

/** What recovery may do with an operation whose outcome is ambiguous. */
export type Recoverability = "safe-retry" | "manual-review" | "never-retry";

export interface ToolClassification {
  idempotency: IdempotencyClass;
  recoverability: Recoverability;
}

const READ_ONLY: ToolClassification = {
  idempotency: "read-only",
  recoverability: "safe-retry",
};

/**
 * Explicit per-tool classification for worker tools (#109 profiles).
 * Anything not listed, including MCP and HTTP tools (never worker
 * tools), defaults to side-effecting manual review.
 */
const TOOL_CLASSIFICATIONS: Record<string, ToolClassification> = {
  [BuiltInToolNames.ReadFile]: READ_ONLY,
  [BuiltInToolNames.ReadFileRange]: READ_ONLY,
  [BuiltInToolNames.LSTool]: READ_ONLY,
  [BuiltInToolNames.GrepSearch]: READ_ONLY,
  [BuiltInToolNames.FileGlobSearch]: READ_ONLY,
  [BuiltInToolNames.ViewSubdirectory]: READ_ONLY,
  [BuiltInToolNames.ReadSkill]: READ_ONLY,
  [BuiltInToolNames.ViewDiff]: READ_ONLY,
  // Network reads can observe different state on a retry and may have
  // server-side effects; never auto-retry them as if they were local.
  [BuiltInToolNames.SearchWeb]: {
    idempotency: "unknown",
    recoverability: "manual-review",
  },
  [BuiltInToolNames.FetchUrlContent]: {
    idempotency: "unknown",
    recoverability: "manual-review",
  },
  // Creating a file is verifiable after the fact (the diff artifact,
  // #110, shows whether it landed), but a blind retry would fail or
  // duplicate, so a human or the diff decides, not recovery.
  [BuiltInToolNames.CreateNewFile]: {
    idempotency: "side-effecting",
    recoverability: "manual-review",
  },
  // Shell and test commands execute project code with arbitrary side
  // effects. Never replay them automatically.
  [BuiltInToolNames.RunTerminalCommand]: {
    idempotency: "side-effecting",
    recoverability: "never-retry",
  },
};

export function classifyWorkerTool(toolName: string): ToolClassification {
  return (
    TOOL_CLASSIFICATIONS[toolName] ?? {
      idempotency: "unknown",
      recoverability: "manual-review",
    }
  );
}

export const workerOperationSchema = z.object({
  operationId: z.string().min(1),
  runId: z.string().min(1),
  workerId: z.string().min(1),
  attempt: z.number().int().positive(),
  /** Worker or reviewer actor that issued the call. */
  actor: z.string().optional(),
  toolName: z.string().min(1),
  state: z.enum(["initiated", "executing", "completed", "failed", "unknown"]),
  idempotency: z.enum(["read-only", "idempotent", "side-effecting", "unknown"]),
  recoverability: z.enum(["safe-retry", "manual-review", "never-retry"]),
  initiatedAt: z.number(),
  startedAt: z.number().optional(),
  completedAt: z.number().optional(),
  /** Redacted, capped argument summary. Never raw secret values. */
  argsSummary: z.string().optional(),
  /** SHA-256 of the canonical argument JSON, for identity checks. */
  argsDigest: z.string().optional(),
  /** Reference to the persisted result: journal result hash or event. */
  resultRef: z.string().optional(),
  /** Redacted, capped result summary persisted before model delivery. */
  resultSummary: z.string().optional(),
  errorSummary: z.string().optional(),
});

export type WorkerOperation = z.infer<typeof workerOperationSchema>;

export type RecoveryDecision =
  | { action: "none"; reason: string }
  | { action: "safe-retry"; reason: string }
  | { action: "manual-review"; reason: string }
  | { action: "never-retry"; reason: string };

/**
 * Decide what recovery may do with one journal entry. Only ambiguous
 * (unknown, or still initiated/executing for a non-live worker)
 * read-only and verified idempotent operations are safe to retry.
 * Side-effecting and unclassified operations always need a human.
 * This function never executes anything.
 */
export function recoveryDecision(
  operation: Pick<
    WorkerOperation,
    "state" | "idempotency" | "recoverability" | "toolName"
  >,
): RecoveryDecision {
  if (operation.state === "completed") {
    return {
      action: "none",
      reason: "Operation completed; its persisted result is authoritative.",
    };
  }
  if (operation.state === "failed") {
    return {
      action: "none",
      reason: "Operation failed with a recorded error; nothing to replay.",
    };
  }
  if (
    operation.recoverability === "safe-retry" &&
    (operation.idempotency === "read-only" ||
      operation.idempotency === "idempotent")
  ) {
    return {
      action: "safe-retry",
      reason: `${operation.toolName} is ${operation.idempotency}; re-running it cannot duplicate a side effect.`,
    };
  }
  if (operation.recoverability === "never-retry") {
    return {
      action: "never-retry",
      reason: `${operation.toolName} may have had arbitrary side effects; its outcome is ambiguous and it must not be replayed.`,
    };
  }
  return {
    action: "manual-review",
    reason: `${operation.toolName} outcome is ambiguous; inspect the workspace and diff before deciding.`,
  };
}

export function unknownOperations(
  operations: WorkerOperation[] | undefined,
): WorkerOperation[] {
  return (operations ?? []).filter(
    (operation) => operation.state === "unknown",
  );
}
