import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import { afterEach, describe, expect, it } from "vitest";

import { WorkerCheckpoint } from "@continuedev/shared/fleet/checkpoint";
import { WorkerRecord } from "@continuedev/shared/fleet/types";

import { SqliteFleetCheckpointStore } from "./checkpoint";
import { SqliteFleetEventStore } from "./eventStore";
import { FleetService, WorkerRuntime } from "./fleetService";
import { SqliteFleetJournal } from "./journal";
import {
  classifyWorkerRecovery,
  resumeContinuationInstruction,
} from "./recovery";
import { WorkspaceManager } from "./workspace";

const dirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function checkpoint(
  overrides: Partial<WorkerCheckpoint> = {},
): WorkerCheckpoint {
  return {
    version: 1,
    checkpointId: "cp-1",
    runId: "run-1",
    workerId: "worker-1",
    attempt: 1,
    attemptId: "attempt-1",
    boundary: "after-tool",
    createdAt: 1000,
    task: { title: "A", prompt: "create hello.txt" },
    profile: "implementer",
    capabilities: ["read", "search", "write", "inspectDiff"],
    externalResources: [],
    model: { provider: "ollama", model: "LFM-3 Coder" },
    workspace: null,
    session: { eventSeq: 5, messages: [{ role: "worker", text: "working" }] },
    progress: { state: "running", step: 2, toolCalls: 1 },
    budget: {
      limits: { maxSteps: 10 },
      use: {
        steps: 2,
        toolCalls: 1,
        inputTokens: 100,
        outputTokens: 20,
        durationMs: 1000,
      },
    },
    artifacts: [],
    pendingApproval: null,
    journal: { operationCount: 1, unknownOperationIds: [] },
    ...overrides,
  };
}

function interruptedWorker(
  overrides: Partial<WorkerRecord> = {},
): WorkerRecord {
  return {
    runId: "run-1",
    workerId: "worker-1",
    createdAt: 1,
    updatedAt: 2,
    config: { title: "A", prompt: "create hello.txt", profile: "implementer" },
    state: "cancelled",
    historical: true,
    attempts: [
      {
        attemptId: "attempt-1",
        number: 1,
        reason: "initial",
        queuedAt: 1,
        startedAt: 1,
        endedAt: 2,
        termination: { kind: "interrupted", reason: "restart" },
      },
    ],
    ...overrides,
  };
}

describe("recovery classification", () => {
  it("classifies settled and legacy workers as history, never resumable", () => {
    const settled = interruptedWorker({
      state: "completed",
      attempts: [
        {
          attemptId: "a",
          number: 1,
          reason: "initial",
          queuedAt: 1,
          endedAt: 2,
          termination: { kind: "completed" },
        },
      ],
    });
    expect(
      classifyWorkerRecovery({ worker: settled, checkpoint: checkpoint() })
        .state,
    ).toBe("history");
    const legacy = classifyWorkerRecovery({
      worker: interruptedWorker({ legacy: true }),
      checkpoint: checkpoint(),
    });
    expect(legacy.state).toBe("history");
    expect(legacy.reasons.join(" ")).toContain("Legacy JSON card");
  });

  it("classifies resumable, pending-approval and unrecoverable workers", () => {
    const worker = interruptedWorker();
    expect(
      classifyWorkerRecovery({
        worker,
        checkpoint: checkpoint(),
        validation: { restorable: true, reasons: [] },
      }).state,
    ).toBe("resumable");
    const pending = classifyWorkerRecovery({
      worker,
      checkpoint: checkpoint({
        boundary: "pending-approval",
        pendingApproval: { toolName: "create_new_file", requestedAt: 5 },
      }),
      validation: { restorable: true, reasons: [] },
    });
    expect(pending.state).toBe("pending-approval");
    expect(pending.pendingApproval?.toolName).toBe("create_new_file");
    expect(classifyWorkerRecovery({ worker }).reasons.join(" ")).toContain(
      "No checkpoint",
    );
    const invalid = classifyWorkerRecovery({
      worker,
      checkpoint: checkpoint(),
      validation: {
        restorable: false,
        reasons: ["Checkpoint worktree /tmp/x no longer exists"],
      },
    });
    expect(invalid.state).toBe("unrecoverable");
    expect(invalid.reasons.join(" ")).toContain("no longer exists");
    const exhausted = classifyWorkerRecovery({
      worker,
      checkpoint: checkpoint({
        budget: {
          limits: { maxSteps: 2 },
          use: {
            steps: 2,
            toolCalls: 1,
            inputTokens: 0,
            outputTokens: 0,
            durationMs: 0,
          },
        },
      }),
      validation: { restorable: true, reasons: [] },
    });
    expect(exhausted.state).toBe("unrecoverable");
    expect(exhausted.reasons.join(" ")).toContain("Budget exhausted");
    const unknown = classifyWorkerRecovery({
      worker,
      checkpoint: checkpoint(),
      validation: { restorable: true, reasons: [] },
      operations: [
        {
          operationId: "op-1",
          runId: "run-1",
          workerId: "worker-1",
          attempt: 1,
          toolName: "run_terminal_command",
          state: "unknown",
          idempotency: "side-effecting",
          recoverability: "never-retry",
          initiatedAt: 1,
        },
      ],
    });
    expect(unknown.state).toBe("unrecoverable");
    expect(unknown.reasons.join(" ")).toContain("manual review");
  });

  it("continuation lists completed operations and pending approval truth", () => {
    const instruction = resumeContinuationInstruction(
      interruptedWorker(),
      checkpoint({
        boundary: "pending-approval",
        pendingApproval: { toolName: "create_new_file", requestedAt: 5 },
      }),
      [
        {
          operationId: "op-1",
          runId: "run-1",
          workerId: "worker-1",
          attempt: 1,
          toolName: "read_file",
          state: "completed",
          idempotency: "read-only",
          recoverability: "safe-retry",
          initiatedAt: 1,
          argsSummary: "read_file filepath=README.md",
          resultSummary: "readme contents",
        },
      ],
    );
    expect(instruction).toContain("Do NOT repeat them");
    expect(instruction).toContain("readme contents");
    expect(instruction).toContain("was NOT approved");
    expect(instruction).toContain("Budget already consumed");
  });
});

function service(file: string, root?: string): FleetService {
  return new FleetService({
    eventStore: new SqliteFleetEventStore(file),
    journal: new SqliteFleetJournal(file),
    checkpoints: new SqliteFleetCheckpointStore(file),
    workspaceRoot: root ? async () => root : undefined,
  });
}

const hang: WorkerRuntime = () => new Promise(() => {});

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe("FleetService restart recovery", () => {
  it(
    "resumes an interrupted worker as a new attempt with budget carried",
    { timeout: 20000 },
    async () => {
      const file = path.join(tempDir("fleet-recovery-"), "fleet.sqlite");
      const first = service(file);
      const reached = deferred();
      const run = first.startRun({
        workers: [
          {
            title: "A",
            prompt: "create hello.txt",
            profile: "researcher",
            budget: { maxSteps: 3 },
          },
        ],
        signal: new AbortController().signal,
        runtime: async (_worker, _signal, telemetry) => {
          telemetry.modelCall({
            inputTokens: 100,
            outputTokens: 20,
            measured: false,
          });
          telemetry.message("worker", "Creating the file");
          const op = await telemetry.operationInitiated!({
            toolName: "create_new_file",
            actor: "worker",
            argsSummary: "create_new_file filepath=hello.txt",
            args: { filepath: "hello.txt" },
          });
          await telemetry.operationExecuting!(op!.operationId);
          await telemetry.operationCompleted!(op!.operationId, {
            ok: true,
            output: "Created hello.txt",
          });
          reached.resolve();
          return hang(_worker, _signal, telemetry);
        },
      });
      await reached.promise;
      await first.flushEvents();
      expect(first.getPersistenceError()).toBeUndefined();
      expect(
        (await new SqliteFleetEventStore(file).load()).length,
      ).toBeGreaterThan(0);
      const workerId = run.workerIds[0];

      const restarted = service(file);
      await restarted.ensureHistoryLoaded();
      const historical = restarted.getWorker(workerId)!;
      expect(restarted.getPersistenceError()).toBeUndefined();
      expect(restarted.listRuns().map((r) => r.runId)).toContain(run.runId);
      expect(historical.historical).toBe(true);
      expect(historical.recovery?.state).toBe("resumable");
      expect(historical.outcome?.report).toContain("Interrupted by restart");

      // Idempotent restart: no second recovery event is appended.
      const recoveryEvents = restarted
        .getEvents(run.runId)
        .filter((event) => event.type === "worker.recovery").length;
      const again = service(file);
      await again.ensureHistoryLoaded();
      expect(
        again
          .getEvents(run.runId)
          .filter((event) => event.type === "worker.recovery").length,
      ).toBe(recoveryEvents);
      expect(again.getWorker(workerId)?.recovery?.state).toBe("resumable");

      let instruction = "";
      const { attempt, finished } = restarted.resumeWorker(workerId, {
        signal: new AbortController().signal,
        runtime: async (record, signal, telemetry) => {
          instruction = record.attempts.at(-1)!.instruction ?? "";
          // Budget carried: 1 step used before restart, 3 more exceed 3.
          for (let i = 0; i < 3; i++) {
            telemetry.modelCall({
              inputTokens: 10,
              outputTokens: 5,
              measured: false,
            });
          }
          return signal.aborted
            ? { state: "cancelled", report: "aborted" }
            : { state: "completed", report: "resumed and done" };
        },
      });
      expect(attempt.number).toBe(2);
      expect(attempt.reason).toBe("resume");
      const worker = await finished;
      expect(instruction).toContain("Created hello.txt");
      expect(instruction).toContain("Do NOT repeat them");
      expect(worker.historical).toBe(false);
      expect(worker.state).toBe("failed");
      expect(worker.outcome?.report).toContain("budget exceeded");
    },
  );

  it(
    "restores pending approval and re-presents it on resume",
    { timeout: 20000 },
    async () => {
      const file = path.join(tempDir("fleet-recovery-"), "fleet.sqlite");
      const first = service(file);
      const reached = deferred();
      const run = first.startRun({
        workers: [{ title: "A", prompt: "create hello.txt" }],
        signal: new AbortController().signal,
        runtime: async (_worker, _signal, telemetry) => {
          telemetry.approval("create_new_file", "requested");
          reached.resolve();
          return hang(_worker, _signal, telemetry);
        },
      });
      await reached.promise;
      await first.flushEvents();
      const restarted = service(file);
      await restarted.ensureHistoryLoaded();
      const historical = restarted.getWorker(run.workerIds[0])!;
      expect(historical.recovery?.state).toBe("pending-approval");
      expect(historical.recovery?.pendingApproval?.toolName).toBe(
        "create_new_file",
      );
      const approvals: string[] = [];
      const { finished } = restarted.resumeWorker(run.workerIds[0], {
        signal: new AbortController().signal,
        runtime: async (record, _signal, telemetry) => {
          expect(record.attempts.at(-1)!.instruction).toContain(
            "was NOT approved",
          );
          // The approval is asked again before any journal entry exists.
          telemetry.approval("create_new_file", "requested");
          approvals.push("requested");
          telemetry.approval("create_new_file", "approved");
          approvals.push("approved");
          const op = await telemetry.operationInitiated!({
            toolName: "create_new_file",
            actor: "worker",
            args: { filepath: "hello.txt" },
          });
          await telemetry.operationExecuting!(op!.operationId);
          await telemetry.operationCompleted!(op!.operationId, {
            ok: true,
            output: "Created hello.txt",
          });
          return { state: "completed", report: "done after re-approval" };
        },
      });
      const worker = await finished;
      expect(approvals).toEqual(["requested", "approved"]);
      expect(worker.state).toBe("completed");
      expect(
        worker.operations?.filter((op) => op.state === "completed"),
      ).toHaveLength(1);
    },
  );

  it(
    "blocks resume on unknown operations and missing checkpoints",
    { timeout: 20000 },
    async () => {
      const file = path.join(tempDir("fleet-recovery-"), "fleet.sqlite");
      const first = service(file);
      const reached = deferred();
      const unknownRun = first.startRun({
        workers: [{ title: "U", prompt: "run tests" }],
        signal: new AbortController().signal,
        runtime: async (_worker, _signal, telemetry) => {
          telemetry.message("worker", "Running");
          const op = await telemetry.operationInitiated!({
            toolName: "run_terminal_command",
            actor: "worker",
            args: { command: "npm test" },
          });
          await telemetry.operationExecuting!(op!.operationId);
          reached.resolve();
          return hang(_worker, _signal, telemetry);
        },
      });
      const bareReached = deferred();
      const bareRun = first.startRun({
        workers: [{ title: "B", prompt: "think" }],
        signal: new AbortController().signal,
        runtime: async (_worker, _signal, telemetry) => {
          bareReached.resolve();
          return hang(_worker, _signal, telemetry);
        },
      });
      await Promise.all([reached.promise, bareReached.promise]);
      await first.flushEvents();
      const restarted = service(file);
      await restarted.ensureHistoryLoaded();
      const unknown = restarted.getWorker(unknownRun.workerIds[0])!;
      expect(unknown.recovery?.state).toBe("unrecoverable");
      expect(unknown.recovery?.reasons.join(" ")).toContain("unknown");
      expect(() =>
        restarted.resumeWorker(unknownRun.workerIds[0], {
          signal: new AbortController().signal,
          runtime: hang,
        }),
      ).toThrow(/not resumable/);
      const bare = restarted.getWorker(bareRun.workerIds[0])!;
      expect(bare.recovery?.state).toBe("unrecoverable");
      expect(bare.recovery?.reasons.join(" ")).toContain("No checkpoint");
    },
  );

  it(
    "legacy cards are history and never resumable",
    { timeout: 20000 },
    async () => {
      const file = path.join(tempDir("fleet-recovery-"), "fleet.sqlite");
      const restarted = new FleetService({
        eventStore: new SqliteFleetEventStore(file),
        journal: new SqliteFleetJournal(file),
        checkpoints: new SqliteFleetCheckpointStore(file),
        legacyCards: () => [
          {
            id: "card-1",
            title: "Old worker",
            status: "running",
            lines: ["working"],
            createdAt: 1,
            updatedAt: 2,
          },
        ],
      });
      await restarted.ensureHistoryLoaded();
      const worker = restarted.getWorker("card-1")!;
      expect(worker.legacy).toBe(true);
      expect(worker.recovery?.state).toBe("history");
      expect(() =>
        restarted.resumeWorker("card-1", {
          signal: new AbortController().signal,
          runtime: hang,
        }),
      ).toThrow(/not resumable/);
    },
  );

  it(
    "restores worktree ownership, orphans and historical integration",
    { timeout: 20000 },
    async () => {
      const root = tempDir("fleet-recovery-ws-");
      execFileSync("git", ["init", "-q", "-b", "main"], { cwd: root });
      execFileSync("git", ["config", "user.name", "t"], { cwd: root });
      execFileSync("git", ["config", "user.email", "t@example.com"], {
        cwd: root,
      });
      fs.writeFileSync(path.join(root, "README.md"), "# ws\n");
      execFileSync("git", ["add", "."], { cwd: root });
      execFileSync("git", ["commit", "-qm", "base"], { cwd: root });
      const file = path.join(tempDir("fleet-recovery-"), "fleet.sqlite");
      const manager = new WorkspaceManager(root);
      const first = service(file, root);
      const run = first.startRun({
        workers: [
          { title: "A", prompt: "create hello.txt", profile: "implementer" },
        ],
        signal: new AbortController().signal,
        workspaces: manager,
        runtime: async (record) => {
          fs.writeFileSync(
            path.join(record.workspace!.path, "hello.txt"),
            "hello\n",
          );
          return {
            state: "completed",
            report: "created hello.txt",
            result: {
              version: 1,
              status: "completed",
              summary: "created hello.txt",
              findings: [],
              evidence: ["hello.txt"],
              artifacts: [{ kind: "report", ref: record.workerId }],
              filesChanged: ["hello.txt"],
              confidence: 1,
            },
          };
        },
      });
      const [done] = await run.finished;
      await first.flushEvents();
      expect(done.diff?.files.map((f) => f.path)).toEqual(["hello.txt"]);
      // Orphan registry entry with no matching worker.
      await manager.create("run-orphan", "worker-orphan");

      const restarted = service(file, root);
      await restarted.ensureHistoryLoaded();
      const historical = restarted.getWorker(run.workerIds[0])!;
      expect(historical.recovery?.state).toBe("history");
      expect(historical.workspace?.path).toBe(done.workspace?.path);
      expect(historical.diff?.files.map((f) => f.path)).toEqual(["hello.txt"]);
      const summary = restarted.getRecoverySummary();
      expect(summary.counts.history).toBeGreaterThanOrEqual(1);
      expect(
        summary.orphans.some((orphan) => orphan.workerId === "worker-orphan"),
      ).toBe(true);
      // Candidate re-prepared after restart, then human accept applies.
      const candidate = await restarted.prepareIntegration([run.workerIds[0]]);
      expect(candidate.files.map((f) => f.path)).toEqual(["hello.txt"]);
      expect(fs.existsSync(path.join(root, "hello.txt"))).toBe(false);
      await restarted.acceptIntegration(
        candidate.candidateId,
        run.workerIds[0],
      );
      expect(fs.readFileSync(path.join(root, "hello.txt"), "utf8")).toBe(
        "hello\n",
      );
    },
  );
});
