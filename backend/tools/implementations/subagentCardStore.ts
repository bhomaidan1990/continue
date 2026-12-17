// Persistent subagent cards (Phase 3 slice 3F).
//
// Patterns borrowed from the durable edit transactions of PR-2.1
// (desktop/src/engine/editTransactions.ts, ADR-03), adapted to a
// plain JSON file because cards are display state, not a settlement
// ledger: no conditional-UPDATE exactly-once claim is needed, and core
// (not just the desktop engine) must read/write them, where the native
// SQLite binding is not reliably loadable. What carries over:
//   * write-ahead: the `queued` card is committed BEFORE the subagent
//     runs, so a crash/restart mid-run restores the card instead of
//     losing it;
//   * an explicit state machine - illegal transitions (in particular
//     out of a terminal state) are dropped, never silently applied;
//   * restore reconciliation: a card left non-terminal by a crash or
//     restart becomes `cancelled` ("interrupted by restart"). Approval
//     NEVER resumes across a restart (same rule as 2.1 `approved` ->
//     re-review); a restored card is inert history, it cannot execute;
//   * TTL expiry + a hard cap, so the file cannot grow unboundedly;
//   * the file lives under ~/.continue (never in the workspace, where
//     repo content could tamper with it), mode 0600, atomic
//     tmp+rename writes, corrupt file quarantined aside (memoryStore
//     pattern) rather than destroyed.
//
// Card lines are display summaries. Tool-arg summaries go through the
// permission audit redaction (redactArgSummary) in delegate.ts before
// they reach an event; this store additionally strips secret-looking
// tokens from every persisted line as defence in depth.
import * as fs from "fs";
import * as path from "path";

import type { SubagentCardRecord, SubagentEvent } from "../..";
import { getSubagentCardsFilePath } from "../../util/paths.js";

export type SubagentCardStatus = SubagentEvent["status"];

export const SUBAGENT_CARD_TERMINAL: ReadonlySet<SubagentCardStatus> = new Set([
  "done",
  "error",
  "cancelled",
]);

/** Legal transitions; anything else is dropped (see module doc). */
export const SUBAGENT_CARD_TRANSITIONS: Record<
  SubagentCardStatus,
  SubagentCardStatus[]
> = {
  queued: [
    "running",
    "awaiting_approval",
    "tool_call",
    "done",
    "error",
    "cancelled",
  ],
  running: [
    "running",
    "awaiting_approval",
    "tool_call",
    "done",
    "error",
    "cancelled",
  ],
  awaiting_approval: [
    "running",
    "awaiting_approval",
    "tool_call",
    "done",
    "error",
    "cancelled",
  ],
  tool_call: [
    "running",
    "awaiting_approval",
    "tool_call",
    "done",
    "error",
    "cancelled",
  ],
  done: [],
  error: [],
  cancelled: [],
};

/** Cards older than this are pruned on read/write (2.1 TTL analogue). */
export const SUBAGENT_CARD_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const MAX_SUBAGENT_CARDS = 50;
export const MAX_SUBAGENT_CARD_LINES = 50;
const MAX_LINE_CHARS = 500;

const SECRET_PATTERNS: RegExp[] = [
  /\bbearer\s+\S+/gi,
  /\b(api[_-]?key|access[_-]?token|auth[_-]?token|token|secret|password|passwd|authorization)\b\s*[:=]?\s*\S+/gi,
  /\b(sk-(ant-)?|ghp_|gho_|github_pat_)[A-Za-z0-9_-]{8,}\b/g,
];

export function redactCardLine(line: string): string {
  let out = line;
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, "[redacted]");
  }
  return out.slice(0, MAX_LINE_CHARS);
}

function isValidCard(value: any): value is SubagentCardRecord {
  return (
    value &&
    typeof value.id === "string" &&
    typeof value.title === "string" &&
    typeof value.status === "string" &&
    value.status in SUBAGENT_CARD_TRANSITIONS &&
    Array.isArray(value.lines) &&
    typeof value.createdAt === "number" &&
    typeof value.updatedAt === "number"
  );
}

export class SubagentCardStore {
  constructor(private filepath: string = getSubagentCardsFilePath()) {}

  private read(): SubagentCardRecord[] {
    if (!fs.existsSync(this.filepath)) {
      return [];
    }
    const raw = fs.readFileSync(this.filepath, "utf8");
    if (!raw.trim()) {
      return [];
    }
    try {
      const parsed = JSON.parse(raw);
      const cards = Array.isArray(parsed) ? parsed : parsed?.cards;
      if (!Array.isArray(cards)) {
        throw new Error("subagent cards file has no cards array");
      }
      return cards.filter(isValidCard);
    } catch (e) {
      const backup = `${this.filepath}.corrupt-${Date.now()}`;
      try {
        fs.renameSync(this.filepath, backup);
        console.warn(
          `Subagent cards file ${this.filepath} was unreadable (${e}); moved to ${backup}`,
        );
      } catch {
        console.warn(
          `Subagent cards file ${this.filepath} was unreadable: ${e}`,
        );
      }
      return [];
    }
  }

  private write(cards: SubagentCardRecord[]): void {
    fs.mkdirSync(path.dirname(this.filepath), { recursive: true });
    const tmp = `${this.filepath}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, cards }, undefined, 2), {
      mode: 0o600,
    });
    fs.renameSync(tmp, this.filepath);
    try {
      fs.chmodSync(this.filepath, 0o600);
    } catch {
      // best effort (e.g. Windows)
    }
  }

  private prune(
    cards: SubagentCardRecord[],
    now: number,
  ): SubagentCardRecord[] {
    return cards
      .filter((c) => now - c.updatedAt <= SUBAGENT_CARD_TTL_MS)
      .sort((a, b) => a.createdAt - b.createdAt)
      .slice(-MAX_SUBAGENT_CARDS);
  }

  /**
   * Fold one live event into the persisted card. Returns the card, or
   * undefined if the transition is illegal (e.g. a late event arriving
   * after a terminal state - dropped, terminal is immutable).
   */
  record(
    event: SubagentEvent,
    opts: { sessionId?: string; now?: number } = {},
  ): SubagentCardRecord | undefined {
    const now = opts.now ?? Date.now();
    const cards = this.prune(this.read(), now);
    const line = redactCardLine(
      `${event.status}${event.toolName ? ` ${event.toolName}` : ""}${
        event.message ? `: ${event.message}` : ""
      }`,
    );
    const existing = cards.find((c) => c.id === event.subagentId);
    if (!existing) {
      const card: SubagentCardRecord = {
        id: event.subagentId,
        parentToolCallId: event.parentToolCallId,
        sessionId: opts.sessionId ?? event.sessionId,
        role: event.role,
        ownerId: event.ownerId,
        phase: event.phase,
        revision: event.revision,
        title: redactCardLine(event.title),
        model: event.model,
        status: event.status,
        lines: [line],
        createdAt: now,
        updatedAt: now,
      };
      cards.push(card);
      this.write(this.prune(cards, now));
      return card;
    }
    if (!SUBAGENT_CARD_TRANSITIONS[existing.status].includes(event.status)) {
      return undefined;
    }
    existing.title = redactCardLine(event.title);
    existing.model = event.model ?? existing.model;
    existing.parentToolCallId =
      event.parentToolCallId ?? existing.parentToolCallId;
    existing.sessionId =
      opts.sessionId ?? event.sessionId ?? existing.sessionId;
    existing.phase = event.phase ?? existing.phase;
    existing.revision = event.revision ?? existing.revision;
    existing.status = event.status;
    existing.lines = [
      ...existing.lines.slice(-(MAX_SUBAGENT_CARD_LINES - 1)),
      line,
    ];
    existing.updatedAt = now;
    this.write(cards);
    return existing;
  }

  /**
   * Restore after restart: non-terminal cards were interrupted (their
   * process/approval channel is gone) and become `cancelled`; they are
   * never resumed. `liveIds` are cards owned by a tree running in THIS
   * process and are left untouched. Returns all cards, oldest first.
   */
  restore(
    opts: { liveIds?: ReadonlySet<string>; now?: number } = {},
  ): SubagentCardRecord[] {
    const now = opts.now ?? Date.now();
    const cards = this.prune(this.read(), now);
    let changed = false;
    for (const card of cards) {
      if (
        !SUBAGENT_CARD_TERMINAL.has(card.status) &&
        !opts.liveIds?.has(card.id)
      ) {
        card.status = "cancelled";
        card.lines = [
          ...card.lines.slice(-(MAX_SUBAGENT_CARD_LINES - 1)),
          "cancelled: interrupted by restart (not resumed)",
        ];
        card.updatedAt = now;
        changed = true;
      }
    }
    if (changed) {
      this.write(cards);
    }
    return cards;
  }

  list(sessionId?: string): SubagentCardRecord[] {
    const cards = this.prune(this.read(), Date.now());
    return sessionId
      ? cards.filter((c) => !c.sessionId || c.sessionId === sessionId)
      : cards;
  }

  clear(): void {
    this.write([]);
  }
}

let singleton: SubagentCardStore | undefined;

export function getSubagentCardStore(): SubagentCardStore {
  if (!singleton) {
    singleton = new SubagentCardStore();
  }
  return singleton;
}
