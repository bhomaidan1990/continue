import { z } from "zod";

/**
 * Worker diff artifact (#110). Collected by the runtime from Git state in
 * the worker's assigned worktree against the recorded base revision, never
 * from model-generated descriptions. The artifact stays inspectable after
 * the worker finishes: it is stored with the worktree registry and the
 * patch is written next to it.
 */

export const workerDiffFileSchema = z.object({
  path: z.string().min(1),
  previousPath: z.string().min(1).optional(),
  status: z.enum([
    "added",
    "modified",
    "deleted",
    "renamed",
    "copied",
    "typechange",
    "untracked",
  ]),
  additions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
  binary: z.boolean(),
  truncated: z.boolean().optional(),
});

export type WorkerDiffFile = z.infer<typeof workerDiffFileSchema>;

export const workerDiffValidationSchema = z.object({
  /** Files the worker claimed to have modified, as reported. */
  reportedFiles: z.array(z.string()),
  /** Reported files confirmed by Git state in the assigned worktree. */
  verifiedFiles: z.array(z.string()),
  /**
   * Reported files Git state does not confirm, including paths that
   * escape the worktree. These are rejected as proof of changes.
   */
  unverifiedFiles: z.array(z.string()),
  /** Git-derived changed files the worker did not report. */
  unreportedFiles: z.array(z.string()),
  /** True only when every reported file was verified. */
  verified: z.boolean(),
});

export type WorkerDiffValidation = z.infer<typeof workerDiffValidationSchema>;

export const workerDiffArtifactSchema = z.object({
  /** Stable reference, also used as the artifact ref in worker results. */
  ref: z.string().min(1),
  runId: z.string().min(1),
  workerId: z.string().min(1),
  attempt: z.number().int().positive(),
  /** Recorded base revision the diff was collected against. */
  baseRevision: z.string().min(1),
  /** Worktree HEAD at collection time. */
  headRevision: z.string().min(1),
  branch: z.string().min(1),
  worktreePath: z.string().min(1),
  collectedAt: z.number(),
  files: z.array(workerDiffFileSchema),
  totals: z.object({
    files: z.number().int().nonnegative(),
    additions: z.number().int().nonnegative(),
    deletions: z.number().int().nonnegative(),
  }),
  /** True when staged, unstaged or untracked changes exist. */
  uncommitted: z.boolean(),
  /** Commits the worker made on top of the base revision. */
  commits: z.number().int().nonnegative(),
  /** Patch file on disk, next to the worktree registry. */
  patchPath: z.string().min(1).optional(),
  patchTruncated: z.boolean().optional(),
  validation: workerDiffValidationSchema,
});

export type WorkerDiffArtifact = z.infer<typeof workerDiffArtifactSchema>;
