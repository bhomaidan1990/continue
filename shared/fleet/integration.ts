/**
 * Human-controlled diff integration (#111). A worker diff artifact (#110)
 * is never applied to the main workspace silently and never by a model:
 * a human prepares a candidate, inspects conflicts, and explicitly
 * accepts or rejects. Rejected changes stay inspectable until a human
 * explicitly disposes of them.
 */

export type IntegrationState =
  "pending" | "candidate" | "conflict" | "accepted" | "rejected" | "disposed";

export interface IntegrationConflict {
  workerId: string;
  /** Diff artifact reference that could not be integrated cleanly. */
  ref: string;
  /** Files involved in the conflict, from Git state. */
  files: string[];
  reason: string;
}

export interface WorkerIntegration {
  state: IntegrationState;
  /** Candidate this worker's diff was prepared into, when any. */
  candidateId?: string;
  /** Conflicts found for this worker during candidate preparation. */
  conflicts?: IntegrationConflict[];
  /** When the human accepted or rejected, epoch milliseconds. */
  decidedAt?: number;
  /** Main workspace HEAD the decision was validated against. */
  mainHead?: string;
  reason?: string;
}

export interface IntegrationCandidate {
  candidateId: string;
  /** Workers whose diffs were requested for this candidate. */
  workerIds: string[];
  /** Workers whose patches applied cleanly into the candidate. */
  appliedWorkerIds: string[];
  /** Diff artifact references, in request order. */
  refs: string[];
  /** Main workspace HEAD the candidate was prepared against. */
  mainHead: string;
  preparedAt: number;
  state: "candidate" | "conflict" | "accepted";
  /** Candidate worktree path, inspectable and testable before accept. */
  path: string;
  /** Combined patch file for the applied subset. */
  patchPath: string;
  files: { path: string; additions: number; deletions: number }[];
  totals: { files: number; additions: number; deletions: number };
  conflicts: IntegrationConflict[];
  acceptedAt?: number;
}
