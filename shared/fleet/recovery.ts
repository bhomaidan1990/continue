import { z } from "zod";

/**
 * Restart recovery classification (#115). On startup every historical
 * worker is classified exactly once per restart, and the outcome is
 * persisted as a worker.recovery event so the reasons survive and a
 * second restart is idempotent:
 *
 * - history: the worker settled before shutdown (or is a legacy JSON
 *   card). Inspectable, never resumable.
 * - resumable: interrupted by the restart, latest checkpoint validates,
 *   no unknown side-effecting operations, worktree present on the
 *   recorded branch, budget remaining. Resume is an explicit human
 *   action; nothing auto-resumes on startup.
 * - pending-approval: like resumable, but the checkpoint boundary was
 *   a pending tool approval. The approval was never decided, so resume
 *   re-presents it to a human before anything executes; it is never
 *   auto-approved and no journal entry exists for it yet.
 * - unrecoverable: interrupted, but resume would be unsafe or
 *   impossible. Reasons are explicit: no checkpoint, invalid
 *   checkpoint, unknown operation needing manual review, missing
 *   worktree, exhausted budget, or a legacy card with no recorded
 *   execution state.
 */
export type WorkerRecoveryState =
  "history" | "resumable" | "pending-approval" | "unrecoverable";

export interface WorkerRecovery {
  state: WorkerRecoveryState;
  /** Explicit reasons; empty only for a plain resumable worker. */
  reasons: string[];
  checkpointId?: string;
  boundary?: string;
  /** Tool whose approval was pending at shutdown, when applicable. */
  pendingApproval?: { toolName: string; requestedAt: number };
  reconciledAt: number;
}

export const workerRecoverySchema = z.object({
  state: z.enum(["history", "resumable", "pending-approval", "unrecoverable"]),
  reasons: z.array(z.string()),
  checkpointId: z.string().optional(),
  boundary: z.string().optional(),
  pendingApproval: z
    .object({ toolName: z.string().min(1), requestedAt: z.number() })
    .optional(),
  reconciledAt: z.number(),
});

/**
 * A worktree the fleet cannot attach to a live or historical worker,
 * or a worker whose recorded worktree is gone. Orphans are reported,
 * never auto-deleted: they may hold unreviewed changes.
 */
export interface OrphanWorktreeInfo {
  path: string;
  branch?: string;
  runId?: string;
  workerId?: string;
  reason: string;
}

export interface FleetRecoverySummary {
  orphans: OrphanWorktreeInfo[];
  counts: Record<WorkerRecoveryState, number>;
}

export function recoveryLabel(state: WorkerRecoveryState): string {
  switch (state) {
    case "history":
      return "history";
    case "resumable":
      return "interrupted, resumable";
    case "pending-approval":
      return "interrupted, approval pending";
    case "unrecoverable":
      return "interrupted, unrecoverable";
  }
}

export function isResumable(
  recovery: WorkerRecovery | undefined,
): recovery is WorkerRecovery {
  return (
    recovery?.state === "resumable" || recovery?.state === "pending-approval"
  );
}
