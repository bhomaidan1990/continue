import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  MAX_SUBAGENT_CARDS,
  redactCardLine,
  SUBAGENT_CARD_TTL_MS,
  SubagentCardStore,
} from "./subagentCardStore";

let dir: string;
let filepath: string;
let store: SubagentCardStore;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "subagent-cards-"));
  filepath = path.join(dir, "subagent-cards.json");
  store = new SubagentCardStore(filepath);
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const event = (status: any, message?: string) => ({
  subagentId: "child-1",
  parentToolCallId: "parent-1",
  title: "Investigate",
  model: "mock",
  status,
  message,
});

describe("SubagentCardStore", () => {
  it("persists cards across a restart (new store instance, same file)", () => {
    store.record(event("queued", "look at alpha"), { sessionId: "s1" });
    store.record(event("running"));
    store.record(event("done", "found it"));
    const restored = new SubagentCardStore(filepath).restore();
    expect(restored).toHaveLength(1);
    expect(restored[0].status).toBe("done");
    expect(restored[0].sessionId).toBe("s1");
    expect(restored[0].lines.join("\n")).toContain("found it");
    if (process.platform !== "win32") {
      expect(fs.statSync(filepath).mode & 0o777).toBe(0o600);
    }
  });

  it("reconciles a non-terminal card to cancelled on restore, never resumes it", () => {
    store.record(event("queued"));
    store.record(event("awaiting_approval", "run_terminal_command"));
    // Simulate crash/restart: fresh instance, no live tree owns the card.
    const restored = new SubagentCardStore(filepath).restore();
    expect(restored[0].status).toBe("cancelled");
    expect(restored[0].lines.join("\n")).toContain("interrupted by restart");
    // Reconciliation is itself persisted.
    expect(new SubagentCardStore(filepath).list()[0].status).toBe("cancelled");
  });

  it("leaves cards owned by a live tree untouched on restore", () => {
    store.record(event("running"));
    const restored = store.restore({ liveIds: new Set(["child-1"]) });
    expect(restored[0].status).toBe("running");
  });

  it("terminal states are immutable: late events are dropped", () => {
    store.record(event("queued"));
    store.record(event("cancelled", "parent Stop"));
    expect(store.record(event("done", "late finish"))).toBeUndefined();
    expect(store.record(event("tool_call"))).toBeUndefined();
    const cards = store.list();
    expect(cards[0].status).toBe("cancelled");
    expect(cards[0].lines.join("\n")).not.toContain("late finish");
  });

  it("quarantines a corrupt file instead of destroying it", () => {
    fs.writeFileSync(filepath, "{not json");
    expect(store.list()).toEqual([]);
    const files = fs.readdirSync(dir);
    expect(files.some((f) => f.includes(".corrupt-"))).toBe(true);
  });

  it("prunes by TTL and caps the number of cards", () => {
    const now = Date.now();
    store.record(
      { ...event("done"), subagentId: "old" },
      { now: now - SUBAGENT_CARD_TTL_MS - 1 },
    );
    for (let i = 0; i < MAX_SUBAGENT_CARDS + 5; i++) {
      store.record({ ...event("done"), subagentId: `c-${i}` }, { now });
    }
    const cards = store.list();
    expect(cards.length).toBe(MAX_SUBAGENT_CARDS);
    expect(cards.some((c) => c.id === "old")).toBe(false);
  });

  it("redacts secret-looking tokens from persisted lines", () => {
    store.record(event("tool_call", "Authorization: Bearer abcdefghijklmnop"));
    const raw = fs.readFileSync(filepath, "utf8");
    expect(raw).not.toContain("abcdefghijklmnop");
    expect(redactCardLine("api_key=supersecretvalue")).not.toContain(
      "supersecretvalue",
    );
  });
});
