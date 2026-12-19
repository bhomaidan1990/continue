/**
 * Batch image rename workflow (#151): shared protocol types.
 *
 * The workflow is started only by an explicit human GUI action. It
 * enumerates image files in the current workspace, calls the selected
 * vision model once per image with only that image in context, and
 * records every planned, proposed, renamed, and undone step in a
 * manifest JSONL file inside the workspace. The manifest is the
 * review, resume, and undo record.
 */

export type ImageRenameMode = "propose" | "apply";

export type ImageRenameEntryStatus =
  "planned" | "proposed" | "renamed" | "undone" | "error";

export interface ImageRenameManifestEntry {
  ts: string;
  runId: string;
  oldName: string;
  newName: string;
  status: ImageRenameEntryStatus;
  model: string;
  mode: ImageRenameMode | "undo";
  error?: string;
}

export interface ImageRenameModelOption {
  title: string;
  model: string;
  provider: string;
  selected: boolean;
}

export interface ImageRenameStatus {
  state: "idle" | "running" | "paused" | "done" | "error";
  mode?: ImageRenameMode | "undo";
  model?: string;
  /** Image files found in the workspace root. */
  total: number;
  /** Entries completed in the current or last run. */
  processed: number;
  /** Entries skipped because the manifest already completed them. */
  skipped: number;
  current?: string;
  lastError?: string;
  /** Most recent manifest entries, newest last, capped for the GUI. */
  recent: ImageRenameManifestEntry[];
  manifestPath: string;
  models: ImageRenameModelOption[];
}

export interface ImageRenameStartInput {
  mode: ImageRenameMode;
  /** Configured chat model title; defaults to the selected model. */
  modelTitle?: string;
  /** Optional cap for a bounded first run; omit to process all. */
  limit?: number;
}
