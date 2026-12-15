import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { AuditAppendInput, DurableAuditLog } from "./durableAuditLog";

let dir: string;
let file: string;

const entry = (over: Partial<AuditAppendInput> = {}): AuditAppendInput => ({
  timestamp: 1700000000000,
  toolName: "run_terminal_command",
  risk: "shell",
  mode: "autonomous",
  reason: "autonomous-auto",
  outcome: "auto-approved",
  argSummary: "make test",
  ...over,
});

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "audit-test-"));
  file = path.join(dir, "audit", "permission-audit.jsonl");
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("DurableAuditLog", () => {
  it("appends hash-chained entries that survive a new instance", () => {
    const log = new DurableAuditLog(file);
    const a = log.append(entry());
    const b = log.append(
      entry({ reason: "remembered-deny", outcome: "denied" }),
    );
    expect(a.seq).toBe(1);
    expect(b.seq).toBe(2);
    expect(b.prevHash).toBe(a.hash);

    const reopened = new DurableAuditLog(file);
    const listed = reopened.list(10);
    expect(listed.total).toBe(2);
    expect(listed.verification).toEqual({ ok: true, checked: 2 });
    expect(listed.entries.map((e) => e.outcome)).toEqual([
      "auto-approved",
      "denied",
    ]);
    // Append after reopen continues the chain.
    expect(reopened.append(entry()).seq).toBe(3);
    expect(new DurableAuditLog(file).verify().ok).toBe(true);
  });

  it("writes 0600 and stores only a session fingerprint", () => {
    const log = new DurableAuditLog(file);
    const stored = log.append(entry({ sessionId: "session-secret-id" }));
    expect(stored.sessionFingerprint).toBeTruthy();
    const raw = fs.readFileSync(file, "utf8");
    expect(raw).not.toContain("session-secret-id");
    if (process.platform !== "win32") {
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    }
  });

  it("re-redacts secrets and drops unknown fields (forged append)", () => {
    const log = new DurableAuditLog(file);
    const forged = {
      ...entry({
        argSummary:
          "curl -H 'Authorization: Basic dXNlcjpwYXNz' --token ghp_1234567890abcdefghij",
      }),
      contents: "should-not-persist",
      apiKey: "sk-1234567890abcdefghij",
    } as AuditAppendInput;
    const stored = log.append(forged);
    const raw = fs.readFileSync(file, "utf8");
    expect(raw).not.toContain("dXNlcjpwYXNz");
    expect(raw).not.toContain("ghp_1234567890");
    expect(raw).not.toContain("should-not-persist");
    expect(raw).not.toContain("sk-1234567890");
    expect(stored.argSummary).toContain("[redacted]");
    expect(stored).not.toHaveProperty("contents");
  });

  it("rejects invalid enum/tool/timestamp values", () => {
    const log = new DurableAuditLog(file);
    expect(() => log.append(entry({ mode: "yolo" as any }))).toThrow();
    expect(() => log.append(entry({ reason: "whatever" as any }))).toThrow();
    expect(() => log.append(entry({ outcome: "allowed" as any }))).toThrow();
    expect(() => log.append(entry({ toolName: "a b\nc" }))).toThrow();
    expect(() => log.append(entry({ timestamp: NaN }))).toThrow();
    expect(fs.existsSync(file)).toBe(false);
  });

  it("detects tampering and refuses to extend a broken chain", () => {
    const log = new DurableAuditLog(file);
    log.append(entry());
    log.append(entry({ argSummary: "ls" }));
    const lines = fs.readFileSync(file, "utf8").trim().split("\n");
    const tampered = JSON.parse(lines[0]);
    tampered.argSummary = "rm -rf / # edited";
    fs.writeFileSync(
      file,
      [JSON.stringify(tampered), lines[1]].join("\n") + "\n",
    );

    const reopened = new DurableAuditLog(file);
    expect(reopened.verify().ok).toBe(false);
    expect(reopened.list().verification.ok).toBe(false);
    expect(() => reopened.append(entry())).toThrow(/verification/);
  });

  it("detects a deleted middle entry", () => {
    const log = new DurableAuditLog(file);
    log.append(entry());
    log.append(entry());
    log.append(entry());
    const lines = fs.readFileSync(file, "utf8").trim().split("\n");
    fs.writeFileSync(file, [lines[0], lines[2]].join("\n") + "\n");
    expect(new DurableAuditLog(file).verify().ok).toBe(false);
  });

  it("fails closed on a corrupt line", () => {
    const log = new DurableAuditLog(file);
    log.append(entry());
    fs.appendFileSync(file, "not json\n");
    const reopened = new DurableAuditLog(file);
    expect(reopened.verify().ok).toBe(false);
    expect(() => reopened.append(entry())).toThrow();
  });

  it("caps entries via atomic compaction, chain still verifies", () => {
    const log = new DurableAuditLog(file, { maxEntries: 5 });
    for (let i = 0; i < 12; i++) {
      log.append(entry({ argSummary: `cmd ${i}` }));
    }
    const listed = new DurableAuditLog(file, { maxEntries: 5 }).list(50);
    expect(listed.total).toBeLessThanOrEqual(5);
    expect(listed.verification.ok).toBe(true);
    expect(listed.entries[listed.entries.length - 1].argSummary).toBe("cmd 11");
    // Seq keeps increasing across compaction (no reuse).
    expect(listed.entries[listed.entries.length - 1].seq).toBe(12);
  });

  it("caps bytes via compaction", () => {
    const log = new DurableAuditLog(file, { maxBytes: 1500 });
    for (let i = 0; i < 20; i++) {
      log.append(entry({ argSummary: `cmd ${i} ${"x".repeat(80)}` }));
    }
    expect(fs.statSync(file).size).toBeLessThanOrEqual(2000);
    expect(new DurableAuditLog(file).verify().ok).toBe(true);
  });

  it("refuses a symlinked log path", () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const target = path.join(dir, "elsewhere.jsonl");
    fs.writeFileSync(target, "");
    fs.symlinkSync(target, file);
    const log = new DurableAuditLog(file);
    expect(() => log.append(entry())).toThrow(/symlink/);
    expect(fs.readFileSync(target, "utf8")).toBe("");
  });

  it("two instances interleaving appends keep one chain", () => {
    const a = new DurableAuditLog(file);
    const b = new DurableAuditLog(file);
    a.append(entry());
    b.append(entry());
    a.append(entry());
    const listed = new DurableAuditLog(file).list(10);
    expect(listed.entries.map((e) => e.seq)).toEqual([1, 2, 3]);
    expect(listed.verification.ok).toBe(true);
  });
});
