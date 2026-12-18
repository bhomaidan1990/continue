// Restart recovery classification and resume continuation (#115).
//
// Classification is pure: FleetService gathers the projected worker,
// its latest checkpoint and validation, journal operations and budget
// consumption, and this module decides history vs resumable vs
// pending-approval vs unrecoverable with explicit reasons. Safety
// order matters: legacy cards and settled workers are history; an
// interrupted worker needs a valid checkpoint, no unknown
// side-effecting operation, its recorded worktree, and budget
// remaining before a human may resume it. Nothing here executes or
// replays anything.
import {
  CheckpointValidation,
  WorkerCheckpoint,
} from "@continuedev/shared/fleet/checkpoint";
import { WorkerOperation } from "@continuedev/shared/fleet/journal";
import { WorkerRecovery } from "@continuedev/shared/fleet/recovery";
import {
  currentAttempt,
  ExecutionBudget,
  WorkerRecord,
} from "@continuedev/shared/fleet/types";

import { BudgetUse } from "./budget";

export interface RecoveryInputs {
  worker: WorkerRecord;
  checkpoint?: WorkerCheckpoint;
  validation?: CheckpointValidation;
  operations?: WorkerOperation[];
  /** Budget consumption carried from the checkpoint, when present. */
  budgetUse?: BudgetUse;
  now?: number;
}

/** Budget dimensions with nothing left, as explicit reasons. */
export function exhaustedBudgetReasons(
  budget: ExecutionBudget | undefined,
  use: BudgetUse | undefined,
): string[] {
  if (!budget || !use) return [];
  const checks: [keyof ExecutionBudget, keyof BudgetUse][] = [
    ["maxSteps", "steps"],
    ["maxToolCalls", "toolCalls"],
    ["maxInputTokens", "inputTokens"],
    ["maxOutputTokens", "outputTokens"],
    ["maxDurationMs", "durationMs"],
  ];
  return checks.flatMap(([limit, key]) => {
    const max = budget[limit];
    return max !== undefined && use[key] >= max
      ? [`Budget exhausted: ${key} ${use[key]}/${max}, nothing remaining`]
      : [];
  });
}

/** Remaining steps for a resumed attempt, bounded by the budget. */
export function remainingSteps(
  budget: ExecutionBudget | undefined,
  use: BudgetUse | undefined,
  fallback: number,
): number {
  if (budget?.maxSteps === undefined || !use) return fallback;
  return Math.max(0, Math.min(fallback, budget.maxSteps - use.steps));
}

export function classifyWorkerRecovery(inputs: RecoveryInputs): WorkerRecovery {
  const { worker, checkpoint, validation } = inputs;
  const now = inputs.now ?? Date.now();
  const base = {
    checkpointId: checkpoint?.checkpointId,
    boundary: checkpoint?.boundary,
    reconciledAt: now,
  };
  if (worker.legacy) {
    return {
      ...base,
      state: "history",
      reasons: [
        "Legacy JSON card: no recorded execution state, never resumable",
      ],
    };
  }
  const attempt = currentAttempt(worker);
  const interrupted = attempt.termination?.kind === "interrupted";
  if (!interrupted) {
    return {
      ...base,
      state: "history",
      reasons: [`Worker settled as ${worker.state} before restart`],
    };
  }
  const reasons: string[] = [];
  if (!checkpoint) {
    reasons.push(
      "No checkpoint was captured before shutdown; execution state cannot be reconstructed safely",
    );
    return { ...base, state: "unrecoverable", reasons };
  }
  if (checkpoint.attempt !== attempt.number) {
    reasons.push(
      `Latest checkpoint is for attempt ${checkpoint.attempt}, but attempt ${attempt.number} was interrupted`,
    );
  }
  if (checkpoint.boundary === "settled") {
    reasons.push(
      "Latest checkpoint is a settled boundary; the attempt had already finished",
    );
  }
  if (validation && !validation.restorable) {
    reasons.push(...validation.reasons);
  }
  const unknown = (inputs.operations ?? []).filter(
    (operation) =>
      operation.attempt === attempt.number && operation.state === "unknown",
  );
  for (const operation of unknown) {
    reasons.push(
      operation.recoverability === "safe-retry" &&
        operation.idempotency === "read-only"
        ? `Read-only operation ${operation.toolName} (${operation.operationId}) has an unknown outcome; resume would need to re-run it`
        : `Operation ${operation.toolName} (${operation.operationId}) has an unknown outcome and needs manual review; it must not be replayed`,
    );
  }
  reasons.push(
    ...exhaustedBudgetReasons(
      checkpoint.budget.limits ?? worker.config.budget,
      inputs.budgetUse ?? checkpoint.budget.use,
    ),
  );
  if (reasons.length) {
    return { ...base, state: "unrecoverable", reasons };
  }
  if (
    checkpoint.boundary === "pending-approval" &&
    checkpoint.pendingApproval
  ) {
    return {
      ...base,
      state: "pending-approval",
      reasons: [
        `Approval for ${checkpoint.pendingApproval.toolName} was pending at shutdown and was never decided; resume re-presents it to a human`,
      ],
      pendingApproval: checkpoint.pendingApproval,
    };
  }
  return { ...base, state: "resumable", reasons: [] };
}

/**
 * Continuation instruction for a resumed attempt. It tells the model
 * exactly what already completed (from the journal, never from model
 * memory), what must not be repeated, and that a pending approval was
 * never granted. Completed operations are listed with their persisted
 * result summaries so the model can use the outcomes without
 * re-running anything.
 */
export function resumeContinuationInstruction(
  worker: WorkerRecord,
  checkpoint: WorkerCheckpoint,
  operations: WorkerOperation[],
): string {
  const attemptOps = operations.filter(
    (operation) => operation.attempt === checkpoint.attempt,
  );
  const completed = attemptOps.filter((op) => op.state === "completed");
  const failed = attemptOps.filter((op) => op.state === "failed");
  const lines = [
    "You are resuming a worker task that was interrupted by an application restart. A human explicitly chose to resume it from a safe checkpoint.",
    `Original task: ${checkpoint.task.prompt}`,
    ...(checkpoint.task.instruction
      ? [`Attempt instruction: ${checkpoint.task.instruction}`]
      : []),
    `Checkpoint boundary: ${checkpoint.boundary}, step ${checkpoint.progress.step}, tool calls ${checkpoint.progress.toolCalls}. Budget already consumed: ${checkpoint.budget.use.steps} step(s), ${checkpoint.budget.use.toolCalls} tool call(s), ${checkpoint.budget.use.inputTokens} input tokens, ${checkpoint.budget.use.outputTokens} output tokens. That consumption counts against your budget.`,
  ];
  if (checkpoint.workspace) {
    lines.push(
      `Your assigned worktree is unchanged: branch ${checkpoint.workspace.branch} against base ${checkpoint.workspace.baseRevision}. Changes already in the worktree are yours; inspect before writing.`,
    );
  }
  if (completed.length) {
    lines.push(
      "These tool operations already completed before the restart. Do NOT repeat them; use their recorded outcomes:",
      ...completed.map(
        (op) =>
          `- ${op.toolName}${op.argsSummary ? ` (${op.argsSummary})` : ""}: ${op.resultSummary ?? op.resultRef ?? "completed"}`,
      ),
    );
  }
  if (failed.length) {
    lines.push(
      "These tool operations already failed with recorded errors. Do not blindly retry them:",
      ...failed.map(
        (op) =>
          `- ${op.toolName}${op.argsSummary ? ` (${op.argsSummary})` : ""}: ${op.errorSummary ?? "failed"}`,
      ),
    );
  }
  if (checkpoint.pendingApproval) {
    lines.push(
      `An approval request for ${checkpoint.pendingApproval.toolName} was pending when the application stopped. It was NOT approved and the tool did NOT run. If that call is still needed, make it again and a human will be asked to decide; do not assume approval.`,
    );
  }
  if (checkpoint.session.messages.length) {
    lines.push(
      "Recent messages before the interruption (tail of the transcript):",
      ...checkpoint.session.messages.map(
        (message) => `- [${message.role}] ${message.text}`,
      ),
    );
  }
  lines.push(
    `Worker title: ${worker.config.title}. Continue the task from this point and finish it. Verify current file state before writing, because earlier operations may already have created or changed files.`,
  );
  return lines.join("\n");
}

/** Same classification outcome, ignoring the reconciliation timestamp. */
export function sameRecovery(
  a: WorkerRecovery | undefined,
  b: WorkerRecovery,
): boolean {
  return (
    !!a &&
    a.state === b.state &&
    a.checkpointId === b.checkpointId &&
    a.boundary === b.boundary &&
    a.pendingApproval?.toolName === b.pendingApproval?.toolName &&
    a.reasons.length === b.reasons.length &&
    a.reasons.every((reason, index) => reason === b.reasons[index])
  );
}
