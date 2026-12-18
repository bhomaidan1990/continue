// Safe execution checkpoint storage and validation (#114).
//
// Checkpoints live in fleet_checkpoints in the same SQLite file as the
// event store (#112) and execution journal (#113), so retention pruning
// removes a run's events, operations and checkpoints together and there
// is no second database to keep in sync. History is append-only per
// worker attempt, bounded to the newest MAX_CHECKPOINTS_PER_ATTEMPT so
// a long tool loop cannot grow the DB without bound; the latest
// checkpoint is what recovery (#115) validates and restores from.
//
// Capture is a read of runtime state plus one append. It never runs a
// tool, never replays an operation, and a write failure is surfaced by
// the caller without duplicating any side effect.
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as path from "path";

import { open, type Database } from "sqlite";
import * as sqlite3 from "@vscode/sqlite3";

import {
  CheckpointRestore,
  CheckpointValidation,
  FLEET_CHECKPOINT_SCHEMA_VERSION,
  parseCheckpoint,
  restoreFromCheckpoint,
  WorkerCheckpoint,
  workerCheckpointSchema,
} from "@continuedev/shared/fleet/checkpoint";
import { WorkerOperation } from "@continuedev/shared/fleet/journal";
import { getFleetEventsSqlitePath } from "../util/paths";
import { redactFleetText } from "./eventStore";

export const MAX_CHECKPOINTS_PER_ATTEMPT = 50;
const MAX_PROMPT_CHARS = 4000;
const MAX_MESSAGE_CHARS = 2000;
const MAX_MESSAGES = 20;

function cap(text: string | undefined, max: number): string | undefined {
  if (text === undefined) return undefined;
  const redacted = redactFleetText(text);
  return redacted.length > max
    ? `${redacted.slice(0, max)} [truncated ${redacted.length - max} chars]`
    : redacted;
}

/** Redact and cap a checkpoint before it is written. No secrets persist. */
export function sanitizeCheckpoint(
  checkpoint: WorkerCheckpoint,
): WorkerCheckpoint {
  const clean = structuredClone(checkpoint);
  clean.task.title = cap(clean.task.title, 500) ?? clean.task.title;
  clean.task.prompt = cap(clean.task.prompt, MAX_PROMPT_CHARS) ?? "";
  clean.task.instruction = cap(clean.task.instruction, MAX_PROMPT_CHARS);
  clean.session.messages = clean.session.messages
    .slice(-MAX_MESSAGES)
    .map((message) => ({
      role: message.role,
      text: cap(message.text, MAX_MESSAGE_CHARS) ?? "",
    }));
  // Model configuration is identifiers only; strip anything that looks
  // like a credential even if a caller put one in a name field.
  clean.model.provider = cap(clean.model.provider, 200);
  clean.model.model = cap(clean.model.model, 500);
  clean.model.configuredModel = cap(clean.model.configuredModel, 500);
  return workerCheckpointSchema.parse(clean);
}

export interface FleetCheckpointStore {
  save(checkpoint: WorkerCheckpoint): Promise<WorkerCheckpoint>;
  latestForWorker(workerId: string): Promise<WorkerCheckpoint | undefined>;
  listForWorker(workerId: string): Promise<WorkerCheckpoint[]>;
  close(): Promise<void>;
}

interface CheckpointRow {
  payload: string;
  schema_version: number;
}

function rowToCheckpoint(row: CheckpointRow): WorkerCheckpoint | undefined {
  if (row.schema_version > FLEET_CHECKPOINT_SCHEMA_VERSION) return undefined;
  try {
    const parsed = parseCheckpoint(JSON.parse(row.payload));
    return parsed.ok ? parsed.checkpoint : undefined;
  } catch {
    return undefined;
  }
}

export class SqliteFleetCheckpointStore implements FleetCheckpointStore {
  private db: Database<sqlite3.Database> | undefined;
  private opening: Promise<Database<sqlite3.Database>> | undefined;
  private chain: Promise<void> = Promise.resolve();

  constructor(private filepath?: string) {}

  private async database(): Promise<Database<sqlite3.Database>> {
    if (this.db) return this.db;
    this.opening ??= (async () => {
      const filename = this.filepath ?? getFleetEventsSqlitePath();
      fs.mkdirSync(path.dirname(filename), { recursive: true });
      const db = await open({ filename, driver: sqlite3.Database });
      await db.exec("PRAGMA busy_timeout = 10000;");
      await db.exec("PRAGMA journal_mode = WAL;");
      await db.exec("PRAGMA synchronous = NORMAL;");
      await db.exec(
        `CREATE TABLE IF NOT EXISTS fleet_checkpoints (
          checkpoint_id TEXT PRIMARY KEY,
          run_id TEXT NOT NULL,
          worker_id TEXT NOT NULL,
          attempt INTEGER NOT NULL,
          boundary TEXT NOT NULL,
          schema_version INTEGER NOT NULL,
          created_at INTEGER NOT NULL,
          payload TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS fleet_checkpoints_worker
          ON fleet_checkpoints (worker_id, created_at);
        CREATE INDEX IF NOT EXISTS fleet_checkpoints_run
          ON fleet_checkpoints (run_id);`,
      );
      try {
        fs.chmodSync(filename, 0o600);
      } catch {
        // best effort (e.g. Windows)
      }
      this.db = db;
      return db;
    })();
    return this.opening;
  }

  /**
   * Serialize writes so checkpoints land in capture order. The file is
   * shared with the event store, journal and possibly other engine
   * processes, so a locked database is retried with backoff. Each save
   * is one insert plus a bounded prune, so retrying cannot duplicate a
   * checkpoint (the primary key also rejects a repeat).
   */
  private write<T>(
    fn: (db: Database<sqlite3.Database>) => Promise<T>,
  ): Promise<T> {
    const result = this.chain.then(async () => {
      const db = await this.database();
      let lastError: unknown;
      for (let attempt = 0; attempt < 6; attempt++) {
        try {
          return await fn(db);
        } catch (e) {
          lastError = e;
          const message = e instanceof Error ? e.message : `${e}`;
          if (!/SQLITE_BUSY|database is locked/i.test(message)) throw e;
          await new Promise((resolve) =>
            setTimeout(resolve, 100 * 2 ** attempt + Math.random() * 50),
          );
        }
      }
      throw lastError;
    });
    this.chain = result.then(
      () => {},
      () => {},
    );
    return result;
  }

  save(checkpoint: WorkerCheckpoint): Promise<WorkerCheckpoint> {
    let clean: WorkerCheckpoint;
    try {
      clean = sanitizeCheckpoint(checkpoint);
    } catch (e) {
      return Promise.reject(e);
    }
    return this.write(async (db) => {
      await db.run(
        `INSERT OR IGNORE INTO fleet_checkpoints
          (checkpoint_id, run_id, worker_id, attempt, boundary,
           schema_version, created_at, payload)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          clean.checkpointId,
          clean.runId,
          clean.workerId,
          clean.attempt,
          clean.boundary,
          clean.version,
          clean.createdAt,
          JSON.stringify(clean),
        ],
      );
      // Bounded history per attempt: keep the newest checkpoints, the
      // latest is the recovery point and older ones are inspection.
      await db.run(
        `DELETE FROM fleet_checkpoints
         WHERE worker_id = ? AND attempt = ? AND checkpoint_id NOT IN (
           SELECT checkpoint_id FROM fleet_checkpoints
           WHERE worker_id = ? AND attempt = ?
           ORDER BY created_at DESC, checkpoint_id DESC LIMIT ?
         )`,
        [
          clean.workerId,
          clean.attempt,
          clean.workerId,
          clean.attempt,
          MAX_CHECKPOINTS_PER_ATTEMPT,
        ],
      );
      return clean;
    });
  }

  async latestForWorker(
    workerId: string,
  ): Promise<WorkerCheckpoint | undefined> {
    const list = await this.listForWorker(workerId);
    return list.at(-1);
  }

  async listForWorker(workerId: string): Promise<WorkerCheckpoint[]> {
    await this.chain;
    const db = await this.database();
    const rows = await db.all<CheckpointRow[]>(
      `SELECT payload, schema_version FROM fleet_checkpoints
       WHERE worker_id = ? ORDER BY created_at ASC, checkpoint_id ASC`,
      [workerId],
    );
    return rows
      .map(rowToCheckpoint)
      .filter((checkpoint): checkpoint is WorkerCheckpoint => !!checkpoint);
  }

  async close(): Promise<void> {
    await this.chain;
    await this.db?.close();
    this.db = undefined;
    this.opening = undefined;
  }
}

export interface CheckpointValidationContext {
  /** Expected identity; a mismatch is an explicit incompatibility. */
  runId?: string;
  workerId?: string;
  attempt?: number;
  /** Current journal entries for the worker, when available. */
  operations?: WorkerOperation[];
  /** Filesystem probe, injectable for tests. */
  pathExists?: (path: string) => boolean;
  /** Current branch of a worktree, injectable for tests. */
  branchOf?: (worktreePath: string) => string | undefined;
}

function defaultBranchOf(worktreePath: string): string | undefined {
  try {
    const branch = execFileSync(
      "git",
      ["-C", worktreePath, "branch", "--show-current"],
      { encoding: "utf8", timeout: 5000 },
    ).trim();
    return branch || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Validate a checkpoint for restore. Every incompatibility is an
 * explicit reason, never a silent coercion: wrong version or identity,
 * a missing worktree, a branch that no longer matches, or journal
 * operations recorded after the checkpoint whose outcome is ambiguous
 * (unknown, initiated or executing). Operations after the checkpoint
 * that completed are also reported, because restoring would rewind
 * past recorded side effects; #115 decides how to reconcile, this
 * layer only refuses to call it cleanly restorable.
 */
export function validateCheckpoint(
  raw: unknown,
  context: CheckpointValidationContext = {},
): CheckpointValidation & { checkpoint?: WorkerCheckpoint } {
  const parsed = parseCheckpoint(raw);
  if (!parsed.ok) return { restorable: false, reasons: parsed.reasons };
  const checkpoint = parsed.checkpoint;
  const reasons: string[] = [];
  if (context.runId && checkpoint.runId !== context.runId) {
    reasons.push(
      `Checkpoint run ${checkpoint.runId} does not match run ${context.runId}`,
    );
  }
  if (context.workerId && checkpoint.workerId !== context.workerId) {
    reasons.push(
      `Checkpoint worker ${checkpoint.workerId} does not match worker ${context.workerId}`,
    );
  }
  if (context.attempt && checkpoint.attempt !== context.attempt) {
    reasons.push(
      `Checkpoint attempt ${checkpoint.attempt} does not match attempt ${context.attempt}`,
    );
  }
  if (checkpoint.workspace) {
    const exists = context.pathExists ?? fs.existsSync;
    if (!exists(checkpoint.workspace.path)) {
      reasons.push(
        `Checkpoint worktree ${checkpoint.workspace.path} no longer exists`,
      );
    } else {
      const branch = (context.branchOf ?? defaultBranchOf)(
        checkpoint.workspace.path,
      );
      if (branch && branch !== checkpoint.workspace.branch) {
        reasons.push(
          `Checkpoint worktree branch ${checkpoint.workspace.branch} does not match current branch ${branch}`,
        );
      }
    }
  }
  if (context.operations) {
    const attemptOps = context.operations.filter(
      (operation) => operation.attempt === checkpoint.attempt,
    );
    const position = checkpoint.journal.lastOperationId
      ? attemptOps.findIndex(
          (operation) =>
            operation.operationId === checkpoint.journal.lastOperationId,
        )
      : -1;
    if (checkpoint.journal.lastOperationId && position === -1) {
      reasons.push(
        `Checkpoint journal position ${checkpoint.journal.lastOperationId} is not in the execution journal`,
      );
    }
    const after = position === -1 ? [] : attemptOps.slice(position + 1);
    for (const operation of after) {
      reasons.push(
        operation.state === "completed" || operation.state === "failed"
          ? `Journal operation ${operation.toolName} (${operation.operationId}) was recorded after this checkpoint; restoring would rewind past it`
          : `Journal operation ${operation.toolName} (${operation.operationId}) after this checkpoint has ambiguous state ${operation.state}; it must not be replayed`,
      );
    }
    const unknownAtCapture = checkpoint.journal.unknownOperationIds.filter(
      (operationId) =>
        attemptOps.some(
          (operation) =>
            operation.operationId === operationId &&
            operation.state === "unknown",
        ),
    );
    for (const operationId of unknownAtCapture) {
      reasons.push(
        `Journal operation ${operationId} had an unknown outcome at capture time; manual review is required before resume`,
      );
    }
  }
  return { restorable: reasons.length === 0, reasons, checkpoint };
}

/**
 * Restore worker state from a checkpoint, or reject it explicitly.
 * Pure reconstruction: no execution, no replay, pending approval stays
 * pending. Automatic resume orchestration is #115.
 */
export function restoreCheckpoint(
  raw: unknown,
  context: CheckpointValidationContext = {},
): CheckpointRestore {
  const validation = validateCheckpoint(raw, context);
  if (!validation.restorable || !validation.checkpoint) {
    return { ok: false, reasons: validation.reasons };
  }
  return { ok: true, state: restoreFromCheckpoint(validation.checkpoint) };
}
