// Durable permission audit log (Phase 3 slice 3D).
//
// Append-only JSONL at ~/.continue/audit/permission-audit.jsonl:
// - Each append is a single O_APPEND write + fsync before it is reported
//   as recorded; the autonomy gate (autonomyPolicy.ts) only lets an
//   auto-approval execute after this succeeds.
// - Entries are hash-chained (seq + prevHash + sha256) so partial edits,
//   deletions, or reordering inside the retained window are detectable
//   via verify(). This is tamper-evidence, not tamper-proofing: a local
//   attacker with write access to ~/.continue can rewrite the whole file
//   and recompute the chain. It raises the bar over the previous
//   clearable, localStorage-only log; it is not a remote audit trail.
// - Capped by entry count and bytes; compaction keeps the newest entries
//   via tmp-file + atomic rename. The first retained entry's prevHash is
//   the anchor for verification of the retained window.
// - Strict allowlist validation + re-redaction on every append, so a
//   forged audit/append message cannot persist secrets or arbitrary
//   fields. Session ids are stored only as a truncated sha256 fingerprint.
// - No clear/delete API, by design. Recovery from a corrupt log is a
//   deliberate manual act (move the file aside); until then appends fail
//   and auto-approvals degrade to ask-first (fail closed), while denies
//   and asks are unaffected.
// - File 0600, directory 0700; a symlinked log path is refused.

import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";

import {
  PERMISSION_AUDIT_OUTCOMES,
  PERMISSION_MODES,
  PERMISSION_REASONS,
  PermissionAuditEntry,
  PermissionAuditOutcome,
  TOOL_RISKS,
  redactAuditSummary,
} from "../tools/permissions/permissionModes";
import { getAuditLogPath } from "../util/paths.js";

export interface AuditAppendInput extends PermissionAuditEntry {
  outcome: PermissionAuditOutcome;
  /** Raw session id; only its fingerprint is persisted. */
  sessionId?: string;
}

export interface DurableAuditEntry extends PermissionAuditEntry {
  outcome: PermissionAuditOutcome;
  seq: number;
  prevHash: string;
  hash: string;
  sessionFingerprint?: string;
}

export interface AuditVerification {
  ok: boolean;
  checked: number;
  error?: string;
}

export interface AuditListResult {
  entries: DurableAuditEntry[];
  total: number;
  verification: AuditVerification;
}

export const MAX_DURABLE_AUDIT_ENTRIES = 5000;
export const MAX_DURABLE_AUDIT_BYTES = 5 * 1024 * 1024;
export const MAX_AUDIT_LIST_LIMIT = 500;

const GENESIS_HASH = "0".repeat(64);
const TOOL_NAME_RE = /^[^\s\u0000-\u001f\u007f]{1,128}$/;

function hashEntry(e: Omit<DurableAuditEntry, "hash">): string {
  const canonical = JSON.stringify([
    e.seq,
    e.timestamp,
    e.toolName,
    e.risk,
    e.mode,
    e.reason,
    e.outcome,
    e.argSummary,
    e.sessionFingerprint ?? "",
    e.prevHash,
  ]);
  return crypto.createHash("sha256").update(canonical).digest("hex");
}

function sessionFingerprint(sessionId?: string): string | undefined {
  if (!sessionId) {
    return undefined;
  }
  return crypto
    .createHash("sha256")
    .update(sessionId)
    .digest("hex")
    .slice(0, 16);
}

/** Validate + sanitize an append request. Throws on anything off-spec. */
export function sanitizeAuditAppendInput(
  input: AuditAppendInput,
): Omit<DurableAuditEntry, "seq" | "prevHash" | "hash"> {
  if (!input || typeof input !== "object") {
    throw new Error("Audit entry must be an object");
  }
  if (
    typeof input.timestamp !== "number" ||
    !Number.isFinite(input.timestamp) ||
    input.timestamp <= 0
  ) {
    throw new Error("Audit entry timestamp is invalid");
  }
  if (
    typeof input.toolName !== "string" ||
    !TOOL_NAME_RE.test(input.toolName)
  ) {
    throw new Error("Audit entry toolName is invalid");
  }
  if (!(TOOL_RISKS as readonly string[]).includes(input.risk)) {
    throw new Error("Audit entry risk is invalid");
  }
  if (!(PERMISSION_MODES as readonly string[]).includes(input.mode)) {
    throw new Error("Audit entry mode is invalid");
  }
  if (!(PERMISSION_REASONS as readonly string[]).includes(input.reason)) {
    throw new Error("Audit entry reason is invalid");
  }
  if (
    !(PERMISSION_AUDIT_OUTCOMES as readonly string[]).includes(input.outcome)
  ) {
    throw new Error("Audit entry outcome is invalid");
  }
  // Only allowlisted fields survive; argSummary is re-redacted here even
  // though the GUI already redacted it (defense in depth, no secrets).
  const fingerprint = sessionFingerprint(
    typeof input.sessionId === "string" ? input.sessionId : undefined,
  );
  return {
    timestamp: Math.floor(input.timestamp),
    toolName: input.toolName,
    risk: input.risk,
    mode: input.mode,
    reason: input.reason,
    outcome: input.outcome,
    argSummary: redactAuditSummary(
      typeof input.argSummary === "string" ? input.argSummary : "",
    ),
    ...(fingerprint ? { sessionFingerprint: fingerprint } : {}),
  };
}

function isDurableEntry(value: any): value is DurableAuditEntry {
  return (
    value &&
    typeof value.seq === "number" &&
    typeof value.prevHash === "string" &&
    typeof value.hash === "string" &&
    typeof value.timestamp === "number" &&
    typeof value.toolName === "string" &&
    typeof value.argSummary === "string"
  );
}

interface TailState {
  size: number;
  count: number;
  lastSeq: number;
  lastHash: string;
}

export class DurableAuditLog {
  private tail: TailState | undefined;

  constructor(
    private filepath: string = getAuditLogPath(),
    private opts: { maxEntries?: number; maxBytes?: number } = {},
  ) {}

  private get maxEntries(): number {
    return this.opts.maxEntries ?? MAX_DURABLE_AUDIT_ENTRIES;
  }

  private get maxBytes(): number {
    return this.opts.maxBytes ?? MAX_DURABLE_AUDIT_BYTES;
  }

  private ensureDir(): void {
    fs.mkdirSync(path.dirname(this.filepath), {
      recursive: true,
      mode: 0o700,
    });
  }

  private assertNotSymlink(): void {
    try {
      if (fs.lstatSync(this.filepath).isSymbolicLink()) {
        throw new Error(
          `Refusing to use symlinked audit log: ${this.filepath}`,
        );
      }
    } catch (e: any) {
      if (e?.code !== "ENOENT") {
        throw e;
      }
    }
  }

  /** Parse the whole log. Throws on any corrupt line (fail closed). */
  private readAll(): DurableAuditEntry[] {
    this.assertNotSymlink();
    if (!fs.existsSync(this.filepath)) {
      return [];
    }
    const raw = fs.readFileSync(this.filepath, "utf8");
    const entries: DurableAuditEntry[] = [];
    for (const line of raw.split("\n")) {
      if (!line.trim()) {
        continue;
      }
      let parsed: any;
      try {
        parsed = JSON.parse(line);
      } catch {
        throw new Error("Durable audit log is corrupt (unparseable line)");
      }
      if (!isDurableEntry(parsed)) {
        throw new Error("Durable audit log is corrupt (invalid entry)");
      }
      entries.push(parsed);
    }
    return entries;
  }

  private verifyEntries(entries: DurableAuditEntry[]): AuditVerification {
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      const { hash, ...rest } = entry;
      if (hashEntry(rest) !== hash) {
        return {
          ok: false,
          checked: i,
          error: `hash mismatch at seq ${entry.seq}`,
        };
      }
      if (i > 0) {
        const prev = entries[i - 1];
        if (entry.prevHash !== prev.hash) {
          return {
            ok: false,
            checked: i,
            error: `chain break at seq ${entry.seq}`,
          };
        }
        if (entry.seq !== prev.seq + 1) {
          return {
            ok: false,
            checked: i,
            error: `seq gap at seq ${entry.seq}`,
          };
        }
      }
    }
    return { ok: true, checked: entries.length };
  }

  verify(): AuditVerification {
    try {
      return this.verifyEntries(this.readAll());
    } catch (e) {
      return {
        ok: false,
        checked: 0,
        error: e instanceof Error ? e.message : String(e),
      };
    }
  }

  list(limit: number = 50): AuditListResult {
    const capped = Math.max(
      1,
      Math.min(
        Number.isFinite(limit) ? Math.floor(limit) : 50,
        MAX_AUDIT_LIST_LIMIT,
      ),
    );
    let entries: DurableAuditEntry[];
    try {
      entries = this.readAll();
    } catch (e) {
      return {
        entries: [],
        total: 0,
        verification: {
          ok: false,
          checked: 0,
          error: e instanceof Error ? e.message : String(e),
        },
      };
    }
    return {
      entries: entries.slice(-capped),
      total: entries.length,
      verification: this.verifyEntries(entries),
    };
  }

  private refreshTail(): TailState {
    this.assertNotSymlink();
    let size = 0;
    try {
      size = fs.statSync(this.filepath).size;
    } catch (e: any) {
      if (e?.code !== "ENOENT") {
        throw e;
      }
    }
    if (this.tail && this.tail.size === size) {
      return this.tail;
    }
    // External change (or first use): re-read and verify before extending
    // the chain. A corrupt/tampered log refuses new appends.
    const entries = this.readAll();
    const verification = this.verifyEntries(entries);
    if (!verification.ok) {
      throw new Error(
        `Durable audit log failed verification (${verification.error}); ` +
          `refusing to append. Move ${this.filepath} aside manually to recover.`,
      );
    }
    const last = entries[entries.length - 1];
    this.tail = {
      size,
      count: entries.length,
      lastSeq: last?.seq ?? 0,
      lastHash: last?.hash ?? GENESIS_HASH,
    };
    return this.tail;
  }

  append(input: AuditAppendInput): DurableAuditEntry {
    const sanitized = sanitizeAuditAppendInput(input);
    this.ensureDir();
    const tail = this.refreshTail();
    const withoutHash: Omit<DurableAuditEntry, "hash"> = {
      ...sanitized,
      seq: tail.lastSeq + 1,
      prevHash: tail.lastHash,
    };
    const entry: DurableAuditEntry = {
      ...withoutHash,
      hash: hashEntry(withoutHash),
    };
    const line = `${JSON.stringify(entry)}\n`;
    const fd = fs.openSync(this.filepath, "a", 0o600);
    try {
      fs.writeSync(fd, line);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    try {
      fs.chmodSync(this.filepath, 0o600);
    } catch {
      // best effort (e.g. Windows)
    }
    this.tail = {
      size: tail.size + Buffer.byteLength(line),
      count: tail.count + 1,
      lastSeq: entry.seq,
      lastHash: entry.hash,
    };
    if (this.tail.count > this.maxEntries || this.tail.size > this.maxBytes) {
      this.compact();
    }
    return entry;
  }

  /** Keep the newest entries; atomic tmp + rename + dir fsync. */
  private compact(): void {
    const entries = this.readAll();
    let kept = entries.slice(-this.maxEntries);
    while (
      kept.length > 1 &&
      Buffer.byteLength(kept.map((e) => JSON.stringify(e)).join("\n")) >
        this.maxBytes
    ) {
      kept = kept.slice(Math.ceil(kept.length / 2));
    }
    const body = kept.map((e) => JSON.stringify(e)).join("\n") + "\n";
    const tmp = `${this.filepath}.tmp-${process.pid}`;
    const fd = fs.openSync(tmp, "w", 0o600);
    try {
      fs.writeSync(fd, body);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, this.filepath);
    try {
      const dirFd = fs.openSync(path.dirname(this.filepath), "r");
      try {
        fs.fsyncSync(dirFd);
      } finally {
        fs.closeSync(dirFd);
      }
    } catch {
      // directory fsync is best effort (unsupported on some platforms)
    }
    const last = kept[kept.length - 1];
    this.tail = {
      size: Buffer.byteLength(body),
      count: kept.length,
      lastSeq: last?.seq ?? 0,
      lastHash: last?.hash ?? GENESIS_HASH,
    };
  }
}

let singleton: DurableAuditLog | undefined;

export function getDurableAuditLog(): DurableAuditLog {
  if (!singleton) {
    singleton = new DurableAuditLog();
  }
  return singleton;
}
