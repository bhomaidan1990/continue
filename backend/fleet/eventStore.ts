// Durable fleet worker event storage (#112).
//
// Append-only SQLite store over the existing @vscode/sqlite3 binding
// (same driver as backend/data/devdataSqlite.ts), at
// ~/.continue/fleet-events.sqlite next to the JSON subagent cards: user
// data, never workspace content, so repo files cannot tamper with
// history and FleetService finds it without a UI or open workspace.
//
// Retention: history is bounded, never silently trimmed while recent.
// prune() keeps the newest MAX_FLEET_HISTORY_RUNS runs and drops runs
// whose last event is older than FLEET_HISTORY_MAX_AGE_MS; FleetService
// runs it once when loading history at startup. Payloads are redacted
// and size-capped on append so tool output cannot grow the DB without
// bound or persist secrets.
import * as fs from "fs";
import * as path from "path";

import { open, type Database } from "sqlite";
import * as sqlite3 from "@vscode/sqlite3";

import {
  FLEET_EVENT_SCHEMA_VERSION,
  StoredFleetEvent,
  storedFleetEventSchema,
} from "@continuedev/shared/fleet/events";
import { getFleetEventsSqlitePath } from "../util/paths";

export const MAX_FLEET_HISTORY_RUNS = 100;
export const FLEET_HISTORY_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_MESSAGE_CHARS = 4000;
const MAX_PROMPT_CHARS = 4000;

const SECRET_PATTERNS: RegExp[] = [
  /\bbearer\s+\S+/gi,
  /\b(api[_-]?key|access[_-]?token|auth[_-]?token|token|secret|password|passwd|authorization)\b\s*[:=]?\s*\S+/gi,
  /\b(sk-(ant-)?|ghp_|gho_|github_pat_)[A-Za-z0-9_-]{8,}\b/g,
];

export function redactFleetText(text: string): string {
  let out = text;
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, "[redacted]");
  }
  return out;
}

function cap(text: string | undefined, max: number): string | undefined {
  if (text === undefined) return undefined;
  const redacted = redactFleetText(text);
  return redacted.length > max
    ? `${redacted.slice(0, max)} [truncated ${redacted.length - max} chars]`
    : redacted;
}

/** Redact and cap a stored event before it is written. */
export function sanitizeStoredEvent(
  stored: StoredFleetEvent,
): StoredFleetEvent {
  const clean = structuredClone(stored);
  clean.event.message = cap(clean.event.message, MAX_MESSAGE_CHARS);
  if (clean.worker) {
    clean.worker.config.title =
      cap(clean.worker.config.title, 500) ?? clean.worker.config.title;
    clean.worker.config.prompt =
      cap(clean.worker.config.prompt, MAX_PROMPT_CHARS) ?? "";
    clean.worker.attemptInstruction = cap(
      clean.worker.attemptInstruction,
      MAX_MESSAGE_CHARS,
    );
  }
  if (clean.outcome) {
    clean.outcome.report = cap(clean.outcome.report, MAX_MESSAGE_CHARS) ?? "";
  }
  if (clean.diffError) {
    clean.diffError = cap(clean.diffError, MAX_MESSAGE_CHARS);
  }
  return storedFleetEventSchema.parse(clean);
}

export interface FleetEventPersistence {
  append(stored: StoredFleetEvent): Promise<void>;
  load(): Promise<StoredFleetEvent[]>;
  prune(opts?: {
    maxRuns?: number;
    maxAgeMs?: number;
    now?: number;
  }): Promise<number>;
  close(): Promise<void>;
}

export class SqliteFleetEventStore implements FleetEventPersistence {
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
      await db.exec("PRAGMA busy_timeout = 1000;");
      await db.exec("PRAGMA journal_mode = WAL;");
      await db.exec("PRAGMA synchronous = NORMAL;");
      await db.exec(
        `CREATE TABLE IF NOT EXISTS fleet_events (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          event_id TEXT NOT NULL UNIQUE,
          run_id TEXT NOT NULL,
          worker_id TEXT,
          attempt INTEGER,
          type TEXT NOT NULL,
          schema_version INTEGER NOT NULL,
          at INTEGER NOT NULL,
          legacy INTEGER NOT NULL DEFAULT 0,
          payload TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS fleet_events_run_seq
          ON fleet_events (run_id, seq);
        CREATE INDEX IF NOT EXISTS fleet_events_worker_seq
          ON fleet_events (worker_id, seq);`,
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
   * Appends are serialized through a chain so stored order matches
   * emission order even though the driver is async. INSERT OR IGNORE
   * makes deterministic legacy event IDs idempotent. The database
   * file is shared with the journal and checkpoint stores (#113,
   * #114), so a locked database is retried with backoff instead of
   * dropping the event: a lost lifecycle event would make restart
   * recovery (#115) classify from incomplete history.
   */
  append(stored: StoredFleetEvent): Promise<void> {
    let clean: StoredFleetEvent;
    try {
      clean = sanitizeStoredEvent(stored);
    } catch (e) {
      return Promise.reject(e);
    }
    const write = this.chain.then(async () => {
      const db = await this.database();
      let lastError: unknown;
      for (let attempt = 0; attempt < 6; attempt++) {
        try {
          await db.run(
            `INSERT OR IGNORE INTO fleet_events
              (event_id, run_id, worker_id, attempt, type, schema_version, at, legacy, payload)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              clean.eventId,
              clean.event.runId,
              clean.event.workerId ?? null,
              clean.event.attempt ?? null,
              clean.event.type,
              clean.version,
              clean.event.at,
              clean.legacy ? 1 : 0,
              JSON.stringify(clean),
            ],
          );
          return;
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
    this.chain = write.catch(() => {});
    return write;
  }

  /** Retry a read/prune against a locked shared database (#115). */
  private async retryBusy<T>(fn: () => Promise<T>): Promise<T> {
    let lastError: unknown;
    for (let attempt = 0; attempt < 6; attempt++) {
      try {
        return await fn();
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
  }

  async load(): Promise<StoredFleetEvent[]> {
    await this.chain;
    const db = await this.database();
    const rows = await this.retryBusy(() =>
      db.all<{ payload: string; schema_version: number }[]>(
        "SELECT payload, schema_version FROM fleet_events ORDER BY seq ASC",
      ),
    );
    const events: StoredFleetEvent[] = [];
    let skipped = 0;
    for (const row of rows) {
      if (row.schema_version > FLEET_EVENT_SCHEMA_VERSION) {
        skipped++;
        continue;
      }
      try {
        events.push(storedFleetEventSchema.parse(JSON.parse(row.payload)));
      } catch {
        skipped++;
      }
    }
    if (skipped) {
      console.warn(
        `Fleet event store: skipped ${skipped} unreadable or newer-version event(s)`,
      );
    }
    return events;
  }

  async prune(
    opts: { maxRuns?: number; maxAgeMs?: number; now?: number } = {},
  ): Promise<number> {
    await this.chain;
    const db = await this.database();
    const maxRuns = opts.maxRuns ?? MAX_FLEET_HISTORY_RUNS;
    const cutoff =
      (opts.now ?? Date.now()) - (opts.maxAgeMs ?? FLEET_HISTORY_MAX_AGE_MS);
    const runs = await this.retryBusy(() =>
      db.all<{ run_id: string; last_at: number }[]>(
        `SELECT run_id, MAX(at) AS last_at FROM fleet_events
         GROUP BY run_id ORDER BY last_at DESC, run_id DESC`,
      ),
    );
    const doomed = runs
      .filter((run, index) => index >= maxRuns || run.last_at < cutoff)
      .map((run) => run.run_id);
    for (const runId of doomed) {
      await this.retryBusy(() =>
        db.run("DELETE FROM fleet_events WHERE run_id = ?", [runId]),
      );
      // Execution journal (#113) shares this database; its rows for a
      // pruned run go with the run. The table may not exist yet in a
      // store that has only ever held events.
      await db
        .run("DELETE FROM fleet_operations WHERE run_id = ?", [runId])
        .catch(() => {});
      // Execution checkpoints (#114) share this database too; they go
      // with their run so history, journal and recovery points prune
      // together.
      await db
        .run("DELETE FROM fleet_checkpoints WHERE run_id = ?", [runId])
        .catch(() => {});
    }
    return doomed.length;
  }

  async close(): Promise<void> {
    await this.chain;
    await this.db?.close();
    this.db = undefined;
    this.opening = undefined;
  }
}
