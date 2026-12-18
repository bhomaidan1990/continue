import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import { afterEach, describe, expect, it } from "vitest";

import {
  classifyWorkerTool,
  recoveryDecision,
} from "@continuedev/shared/fleet/journal";
import { SqliteFleetEventStore } from "./eventStore";
import { FleetService } from "./fleetService";
import { SqliteFleetJournal } from "./journal";

const dirs: string[] = [];

function tempFile(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-journal-"));
  dirs.push(dir);
  return path.join(dir, "fleet-events.sqlite");
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const base = { runId: "run-1", workerId: "worker-1", attempt: 1 };

describe("tool classification", () => {
  it("classifies read-only, side-effecting and unknown tools", () => {
    expect(classifyWorkerTool("read_file")).toEqual({
      idempotency: "read-only",
      recoverability: "safe-retry",
    });
    expect(classifyWorkerTool("ls").idempotency).toBe("read-only");
    expect(classifyWorkerTool("create_new_file")).toEqual({
      idempotency: "side-effecting",
      recoverability: "manual-review",
    });
    expect(classifyWorkerTool("run_terminal_command")).toEqual({
      idempotency: "side-effecting",
      recoverability: "never-retry",
    });
    // Unknown and MCP-style tools fail closed.
    expect(classifyWorkerTool("some_mcp_tool")).toEqual({
      idempotency: "unknown",
      recoverability: "manual-review",
    });
  });

  it("recovery decision never replays ambiguous side effects", () => {
    const op = (toolName: string, state: "unknown" | "completed") => ({
      toolName,
      state,
      ...classifyWorkerTool(toolName),
    });
    expect(recoveryDecision(op("read_file", "unknown")).action).toBe(
      "safe-retry",
    );
    expect(recoveryDecision(op("create_new_file", "unknown")).action).toBe(
      "manual-review",
    );
    expect(recoveryDecision(op("run_terminal_command", "unknown")).action).toBe(
      "never-retry",
    );
    expect(recoveryDecision(op("mystery", "unknown")).action).toBe(
      "manual-review",
    );
    expect(
      recoveryDecision(op("run_terminal_command", "completed")).action,
    ).toBe("none");
  });
});

describe("SqliteFleetJournal", () => {
  it("records initiated, executing and completed with a persisted result", async () => {
    const file = tempFile();
    const journal = new SqliteFleetJournal(file);
    const operation = await journal.initiate({
      ...base,
      actor: "worker",
      toolName: "create_new_file",
      argsSummary: "create_new_file filepath=hello.txt",
      args: { filepath: "hello.txt", contents: "hi" },
    });
    expect(operation.state).toBe("initiated");
    expect(operation.operationId).toBeTruthy();
    expect(operation.argsDigest).toHaveLength(64);
    await journal.markExecuting(operation.operationId);
    const completed = await journal.complete(operation.operationId, {
      ok: true,
      output: "Created hello.txt",
    });
    expect(completed?.state).toBe("completed");
    expect(completed?.resultRef).toContain(`journal:${operation.operationId}:`);
    expect(completed?.resultSummary).toBe("Created hello.txt");
    expect(completed?.completedAt).toBeGreaterThanOrEqual(
      completed!.initiatedAt,
    );
    await journal.close();

    // Restart: a fresh journal over the same file sees the result.
    const reopened = new SqliteFleetJournal(file);
    const operations = await reopened.listForWorker("worker-1");
    expect(operations).toHaveLength(1);
    expect(operations[0].state).toBe("completed");
    expect(operations[0].resultSummary).toBe("Created hello.txt");
    await reopened.close();
  });

  it("gives every operation a unique id and rejects bad transitions", async () => {
    const journal = new SqliteFleetJournal(tempFile());
    const a = await journal.initiate({ ...base, toolName: "read_file" });
    const b = await journal.initiate({ ...base, toolName: "read_file" });
    expect(a.operationId).not.toBe(b.operationId);
    await journal.markExecuting(a.operationId);
    await expect(journal.markExecuting(a.operationId)).rejects.toThrow(
      /not in initiated state/,
    );
    await journal.complete(a.operationId, { ok: false, error: "nope" });
    // Completing a settled operation is a no-op, not a rewrite.
    expect(
      await journal.complete(a.operationId, { ok: true, output: "late" }),
    ).toBeUndefined();
    const [first] = await journal.listForWorker("worker-1");
    expect(first.state).toBe("failed");
    expect(first.errorSummary).toBe("nope");
    await journal.close();
  });

  it("redacts secrets and caps summaries", async () => {
    const journal = new SqliteFleetJournal(tempFile());
    const operation = await journal.initiate({
      ...base,
      toolName: "run_terminal_command",
      argsSummary:
        "run_terminal_command command=curl -H 'Authorization: Bearer abc123secret'",
    });
    expect(operation.argsSummary).not.toContain("abc123secret");
    await journal.markExecuting(operation.operationId);
    const completed = await journal.complete(operation.operationId, {
      ok: true,
      output: `api_key=supersecretvalue ${"x".repeat(5000)}`,
    });
    expect(completed?.resultSummary).not.toContain("supersecretvalue");
    expect(completed?.resultSummary).toContain("[truncated");
    await journal.close();
  });

  it("reconciles interrupted operations to unknown, sparing live workers", async () => {
    const journal = new SqliteFleetJournal(tempFile());
    const done = await journal.initiate({ ...base, toolName: "read_file" });
    await journal.markExecuting(done.operationId);
    await journal.complete(done.operationId, { ok: true, output: "ok" });
    const interrupted = await journal.initiate({
      ...base,
      toolName: "run_terminal_command",
    });
    await journal.markExecuting(interrupted.operationId);
    const initiatedOnly = await journal.initiate({
      ...base,
      toolName: "create_new_file",
    });
    const live = await journal.initiate({
      runId: "run-2",
      workerId: "worker-live",
      attempt: 1,
      toolName: "create_new_file",
    });
    await journal.markExecuting(live.operationId);

    const reconciled = await journal.reconcileUnknown(new Set(["worker-live"]));
    expect(reconciled.map((op) => op.operationId).sort()).toEqual(
      [interrupted.operationId, initiatedOnly.operationId].sort(),
    );
    const unknown = await journal.listUnknown();
    expect(unknown).toHaveLength(2);
    expect(
      unknown.every((op) => recoveryDecision(op).action !== "safe-retry"),
    ).toBe(true);
    const liveOps = await journal.listForWorker("worker-live");
    expect(liveOps[0].state).toBe("executing");
    // Reconciling again changes nothing.
    expect(await journal.reconcileUnknown(new Set(["worker-live"]))).toEqual(
      [],
    );
    await journal.close();
  });

  it("event store pruning removes journal rows of pruned runs", async () => {
    const file = tempFile();
    const journal = new SqliteFleetJournal(file);
    const operation = await journal.initiate({
      ...base,
      toolName: "read_file",
    });
    await journal.complete(operation.operationId, { ok: true, output: "ok" });
    await journal.close();

    const store = new SqliteFleetEventStore(file);
    await store.append({
      version: 1,
      eventId: "event-1",
      event: {
        seq: 1,
        at: Date.now() - 40 * 24 * 60 * 60 * 1000,
        runId: "run-1",
        type: "run.created",
      },
    });
    expect(await store.prune()).toBe(1);
    await store.close();

    const reopened = new SqliteFleetJournal(file);
    expect(await reopened.listForWorker("worker-1")).toEqual([]);
    await reopened.close();
  });
});

describe("FleetService journal integration", () => {
  it("journals worker tool operations and reconciles them after restart", async () => {
    const file = tempFile();
    const service = new FleetService({
      eventStore: new SqliteFleetEventStore(file),
      journal: new SqliteFleetJournal(file),
    });
    const { finished } = service.startRun({
      workers: [{ title: "A", prompt: "do it", profile: "researcher" }],
      signal: new AbortController().signal,
      runtime: async (_worker, _signal, telemetry) => {
        const created = await telemetry.operationInitiated!({
          toolName: "create_new_file",
          actor: "worker",
          argsSummary: "create_new_file filepath=hello.txt",
          args: { filepath: "hello.txt" },
        });
        await telemetry.operationExecuting!(created!.operationId);
        await telemetry.operationCompleted!(created!.operationId, {
          ok: true,
          output: "Created hello.txt",
        });
        // Simulates a crash mid-shell-command: never completed.
        const shell = await telemetry.operationInitiated!({
          toolName: "run_terminal_command",
          actor: "worker",
          argsSummary: "run_terminal_command command=npm test",
        });
        await telemetry.operationExecuting!(shell!.operationId);
        return { state: "completed", report: "done" };
      },
    });
    const [worker] = await finished;
    expect(worker.operations).toHaveLength(2);
    expect(worker.operations![0].state).toBe("completed");
    expect(worker.operations![0].resultRef).toBeTruthy();
    await service.flushEvents();

    // Restart: new service over the same database.
    const restarted = new FleetService({
      eventStore: new SqliteFleetEventStore(file),
      journal: new SqliteFleetJournal(file),
    });
    await restarted.ensureHistoryLoaded();
    const historical = restarted.getWorker(worker.workerId);
    expect(historical?.historical).toBe(true);
    expect(historical?.operations).toHaveLength(2);
    const [created, shell] = historical!.operations!;
    expect(created.state).toBe("completed");
    expect(created.resultSummary).toBe("Created hello.txt");
    expect(shell.state).toBe("unknown");
    expect(recoveryDecision(shell).action).toBe("never-retry");
    const unknown = await restarted.listUnknownOperations();
    expect(unknown.map((op) => op.operationId)).toEqual([shell.operationId]);
  });
});
