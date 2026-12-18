// Execution journal (#113): durable record of external tool operations,
// separate from the lifecycle event transcript (#112) but in the same
// SQLite file, so retention pruning removes both together and there is
// no second database to keep in sync.
//
// Lifecycle: initiated (accepted for execution, after profile
// authorization and approval) -> executing (immediately before the tool
// is invoked) -> completed/failed (result persisted before it is handed
// back to the model). An operation still initiated or executing when
// its worker is no longer live has an ambiguous outcome: startup
// reconciliation marks it "unknown" and recovery never replays it
// blindly. See shared/fleet/journal.ts for classification and the
// recovery decision; actual resume is #115.
import { createHash } from "crypto";
import * as fs from "fs";
import * as path from "path";

import { open, type Database } from "sqlite";
import * as sqlite3 from "@vscode/sqlite3";
import { v4 as uuidv4 } from "uuid";

import {
  classifyWorkerTool,
  FLEET_JOURNAL_SCHEMA_VERSION,
  WorkerOperation,
  workerOperationSchema,
} from "@continuedev/shared/fleet/journal";
import { getFleetEventsSqlitePath } from "../util/paths";
import { redactFleetText } from "./eventStore";

const MAX_SUMMARY_CHARS = 2000;

function cap(text: string | undefined): string | undefined {
  if (text === undefined) return undefined;
  const redacted = redactFleetText(text);
  return redacted.length > MAX_SUMMARY_CHARS
    ? `${redacted.slice(0, MAX_SUMMARY_CHARS)} [truncated ${redacted.length - MAX_SUMMARY_CHARS} chars]`
    : redacted;
}

function digest(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export interface InitiateOperation {
  runId: string;
  workerId: string;
  attempt: number;
  actor?: string;
  toolName: string;
  /** Redacted argument summary from the caller; capped again here. */
  argsSummary?: string;
  /** Raw arguments, hashed for identity and never persisted. */
  args?: unknown;
}

export interface FleetJournal {
  initiate(input: InitiateOperation): Promise<WorkerOperation>;
  markExecuting(operationId: string): Promise<void>;
  complete(
    operationId: string,
    outcome: { ok: boolean; output?: string; error?: string },
  ): Promise<WorkerOperation | undefined>;
  listForWorker(workerId: string): Promise<WorkerOperation[]>;
  listUnknown(): Promise<WorkerOperation[]>;
  /**
   * Mark initiated/executing operations of workers that are not live
   * as unknown. Returns the reconciled operations. Never executes or
   * retries anything.
   */
  reconcileUnknown(
    liveWorkerIds: ReadonlySet<string>,
  ): Promise<WorkerOperation[]>;
  close(): Promise<void>;
}

interface OperationRow {
  operation_id: string;
  run_id: string;
  worker_id: string;
  attempt: number;
  actor: string | null;
  tool_name: string;
  state: string;
  idempotency: string;
  recoverability: string;
  initiated_at: number;
  started_at: number | null;
  completed_at: number | null;
  args_summary: string | null;
  args_digest: string | null;
  result_ref: string | null;
  result_summary: string | null;
  error_summary: string | null;
}

function rowToOperation(row: OperationRow): WorkerOperation {
  return workerOperationSchema.parse({
    operationId: row.operation_id,
    runId: row.run_id,
    workerId: row.worker_id,
    attempt: row.attempt,
    actor: row.actor ?? undefined,
    toolName: row.tool_name,
    state: row.state,
    idempotency: row.idempotency,
    recoverability: row.recoverability,
    initiatedAt: row.initiated_at,
    startedAt: row.started_at ?? undefined,
    completedAt: row.completed_at ?? undefined,
    argsSummary: row.args_summary ?? undefined,
    argsDigest: row.args_digest ?? undefined,
    resultRef: row.result_ref ?? undefined,
    resultSummary: row.result_summary ?? undefined,
    errorSummary: row.error_summary ?? undefined,
  });
}

export class SqliteFleetJournal implements FleetJournal {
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
        `CREATE TABLE IF NOT EXISTS fleet_operations (
          operation_id TEXT PRIMARY KEY,
          run_id TEXT NOT NULL,
          worker_id TEXT NOT NULL,
          attempt INTEGER NOT NULL,
          actor TEXT,
          tool_name TEXT NOT NULL,
          state TEXT NOT NULL,
          idempotency TEXT NOT NULL,
          recoverability TEXT NOT NULL,
          schema_version INTEGER NOT NULL,
          initiated_at INTEGER NOT NULL,
          started_at INTEGER,
          completed_at INTEGER,
          args_summary TEXT,
          args_digest TEXT,
          result_ref TEXT,
          result_summary TEXT,
          error_summary TEXT
        );
        CREATE INDEX IF NOT EXISTS fleet_operations_worker
          ON fleet_operations (worker_id, initiated_at);
        CREATE INDEX IF NOT EXISTS fleet_operations_state
          ON fleet_operations (state, initiated_at);
        CREATE INDEX IF NOT EXISTS fleet_operations_run
          ON fleet_operations (run_id);`,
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
   * Serialize writes so transitions land in call order. The database
   * file is shared with the event store and possibly other engine
   * processes, so a locked database is retried with backoff instead
   * of failing a side-effecting operation closed on contention alone.
   * Each write is a single atomic statement (complete also reads the
   * row back), so retrying cannot duplicate an operation.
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

  initiate(input: InitiateOperation): Promise<WorkerOperation> {
    const classification = classifyWorkerTool(input.toolName);
    const operation: WorkerOperation = {
      operationId: uuidv4(),
      runId: input.runId,
      workerId: input.workerId,
      attempt: input.attempt,
      actor: input.actor,
      toolName: input.toolName,
      state: "initiated",
      idempotency: classification.idempotency,
      recoverability: classification.recoverability,
      initiatedAt: Date.now(),
      argsSummary: cap(input.argsSummary),
      argsDigest:
        input.args === undefined
          ? undefined
          : digest(JSON.stringify(input.args) ?? "null"),
    };
    return this.write(async (db) => {
      await db.run(
        `INSERT INTO fleet_operations
          (operation_id, run_id, worker_id, attempt, actor, tool_name,
           state, idempotency, recoverability, schema_version,
           initiated_at, args_summary, args_digest)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          operation.operationId,
          operation.runId,
          operation.workerId,
          operation.attempt,
          operation.actor ?? null,
          operation.toolName,
          operation.state,
          operation.idempotency,
          operation.recoverability,
          FLEET_JOURNAL_SCHEMA_VERSION,
          operation.initiatedAt,
          operation.argsSummary ?? null,
          operation.argsDigest ?? null,
        ],
      );
      return operation;
    });
  }

  markExecuting(operationId: string): Promise<void> {
    return this.write(async (db) => {
      const result = await db.run(
        `UPDATE fleet_operations SET state = 'executing', started_at = ?
         WHERE operation_id = ? AND state = 'initiated'`,
        [Date.now(), operationId],
      );
      if (!result.changes) {
        throw new Error(
          `Journal operation ${operationId} is not in initiated state`,
        );
      }
    });
  }

  complete(
    operationId: string,
    outcome: { ok: boolean; output?: string; error?: string },
  ): Promise<WorkerOperation | undefined> {
    return this.write(async (db) => {
      const output = outcome.output ?? "";
      const resultRef = outcome.ok
        ? `journal:${operationId}:${digest(output).slice(0, 16)}`
        : undefined;
      const result = await db.run(
        `UPDATE fleet_operations
         SET state = ?, completed_at = ?, result_ref = ?,
             result_summary = ?, error_summary = ?
         WHERE operation_id = ? AND state IN ('initiated', 'executing')`,
        [
          outcome.ok ? "completed" : "failed",
          Date.now(),
          resultRef ?? null,
          outcome.ok ? (cap(output) ?? null) : null,
          outcome.ok ? null : (cap(outcome.error ?? output) ?? null),
          operationId,
        ],
      );
      if (!result.changes) return undefined;
      const row = await db.get<OperationRow>(
        "SELECT * FROM fleet_operations WHERE operation_id = ?",
        [operationId],
      );
      return row ? rowToOperation(row) : undefined;
    });
  }

  async listForWorker(workerId: string): Promise<WorkerOperation[]> {
    await this.chain;
    const db = await this.database();
    const rows = await db.all<OperationRow[]>(
      `SELECT * FROM fleet_operations WHERE worker_id = ?
       ORDER BY initiated_at ASC, operation_id ASC`,
      [workerId],
    );
    return rows.map(rowToOperation);
  }

  async listUnknown(): Promise<WorkerOperation[]> {
    await this.chain;
    const db = await this.database();
    const rows = await db.all<OperationRow[]>(
      `SELECT * FROM fleet_operations WHERE state = 'unknown'
       ORDER BY initiated_at ASC, operation_id ASC`,
    );
    return rows.map(rowToOperation);
  }

  reconcileUnknown(
    liveWorkerIds: ReadonlySet<string>,
  ): Promise<WorkerOperation[]> {
    return this.write(async (db) => {
      const rows = await db.all<OperationRow[]>(
        `SELECT * FROM fleet_operations
         WHERE state IN ('initiated', 'executing')
         ORDER BY initiated_at ASC, operation_id ASC`,
      );
      const ambiguous = rows.filter((row) => !liveWorkerIds.has(row.worker_id));
      for (const row of ambiguous) {
        await db.run(
          `UPDATE fleet_operations SET state = 'unknown'
           WHERE operation_id = ? AND state IN ('initiated', 'executing')`,
          [row.operation_id],
        );
      }
      return ambiguous.map((row) =>
        rowToOperation({ ...row, state: "unknown" }),
      );
    });
  }

  async close(): Promise<void> {
    await this.chain;
    await this.db?.close();
    this.db = undefined;
    this.opening = undefined;
  }
}
