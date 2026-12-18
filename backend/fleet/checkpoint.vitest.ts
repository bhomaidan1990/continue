import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import { afterEach, describe, expect, it } from "vitest";

import {
  parseCheckpoint,
  WorkerCheckpoint,
} from "@continuedev/shared/fleet/checkpoint";
import { WorkerOperation } from "@continuedev/shared/fleet/journal";
import {
  MAX_CHECKPOINTS_PER_ATTEMPT,
  restoreCheckpoint,
  SqliteFleetCheckpointStore,
  validateCheckpoint,
} from "./checkpoint";
import { SqliteFleetEventStore } from "./eventStore";
import { FleetService } from "./fleetService";
import { SqliteFleetJournal } from "./journal";

const dirs: string[] = [];

function tempFile(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-checkpoint-"));
  dirs.push(dir);
  return path.join(dir, "fleet-events.sqlite");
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
    model: {
      provider: "ollama",
      model: "LFM-3 Coder",
      configuredModel: "lfm3",
      contextWindow: 32768,
    },
    workspace: {
      path: "/tmp/worktree",
      branch: "fleet/run/worker",
      baseRevision: "abc123",
    },
    session: {
      sessionId: "session-1",
      eventSeq: 12,
      messages: [{ role: "worker", text: "Creating the file" }],
    },
    progress: { state: "running", step: 2, toolCalls: 1, startedAt: 500 },
    budget: {
      limits: { maxSteps: 10, maxToolCalls: 20 },
      use: {
        steps: 2,
        toolCalls: 1,
        inputTokens: 100,
        outputTokens: 20,
        durationMs: 400,
      },
      usage: {
        source: "estimated",
        modelCalls: 2,
        toolCalls: 1,
        inputTokens: 100,
        outputTokens: 20,
      },
    },
    artifacts: [
      {
        kind: "diff",
        ref: "diff-1",
        patchPath: "/tmp/worktree.patch",
        baseRevision: "abc123",
      },
    ],
    pendingApproval: null,
    journal: {
      operationCount: 1,
      lastOperationId: "op-1",
      lastOperationState: "completed",
      unknownOperationIds: [],
    },
    ...overrides,
  };
}

function operation(overrides: Partial<WorkerOperation> = {}): WorkerOperation {
  return {
    operationId: "op-1",
    runId: "run-1",
    workerId: "worker-1",
    attempt: 1,
    toolName: "create_new_file",
    state: "completed",
    idempotency: "side-effecting",
    recoverability: "manual-review",
    initiatedAt: 900,
    ...overrides,
  };
}

describe("checkpoint schema", () => {
  it("rejects incompatible versions and malformed payloads explicitly", () => {
    expect(parseCheckpoint(checkpoint()).ok).toBe(true);
    const newer = parseCheckpoint({ ...checkpoint(), version: 2 });
    expect(newer.ok).toBe(false);
    if (!newer.ok) expect(newer.reasons[0]).toContain("version 2");
    expect(parseCheckpoint({ version: 1 }).ok).toBe(false);
    expect(parseCheckpoint("nope").ok).toBe(false);
    const validation = validateCheckpoint({ ...checkpoint(), version: 99 });
    expect(validation.restorable).toBe(false);
    expect(validation.reasons[0]).toContain("Unsupported");
  });
});

describe("SqliteFleetCheckpointStore", () => {
  it("saves, lists in capture order and survives reopen", async () => {
    const file = tempFile();
    const store = new SqliteFleetCheckpointStore(file);
    await store.save(checkpoint());
    await store.save(
      checkpoint({
        checkpointId: "cp-2",
        boundary: "settled",
        createdAt: 2000,
        progress: { state: "completed", step: 3, toolCalls: 1 },
      }),
    );
    expect(
      (await store.listForWorker("worker-1")).map((cp) => cp.checkpointId),
    ).toEqual(["cp-1", "cp-2"]);
    expect((await store.latestForWorker("worker-1"))?.boundary).toBe("settled");
    await store.close();

    const reopened = new SqliteFleetCheckpointStore(file);
    const latest = await reopened.latestForWorker("worker-1");
    expect(latest?.checkpointId).toBe("cp-2");
    expect(latest?.budget.use.inputTokens).toBe(100);
    expect(latest?.artifacts[0].ref).toBe("diff-1");
    await reopened.close();
  });

  it("redacts secrets and caps the message snapshot", async () => {
    const file = tempFile();
    const store = new SqliteFleetCheckpointStore(file);
    const saved = await store.save(
      checkpoint({
        task: { title: "A", prompt: "use api_key=sk-secretvalue123 please" },
        session: {
          eventSeq: 1,
          messages: Array.from({ length: 30 }, (_, i) => ({
            role: "worker" as const,
            text: `message ${i} token=abc123secret`,
          })),
        },
      }),
    );
    expect(saved.task.prompt).not.toContain("sk-secretvalue123");
    expect(saved.session.messages).toHaveLength(20);
    expect(saved.session.messages[0].text).toContain("message 10");
    expect(JSON.stringify(saved)).not.toContain("abc123secret");
    await store.close();
  });

  it("bounds history per attempt and prunes with the run", async () => {
    const file = tempFile();
    const store = new SqliteFleetCheckpointStore(file);
    for (let i = 0; i < MAX_CHECKPOINTS_PER_ATTEMPT + 5; i++) {
      await store.save(
        checkpoint({ checkpointId: `cp-${i}`, createdAt: 1000 + i }),
      );
    }
    const list = await store.listForWorker("worker-1");
    expect(list).toHaveLength(MAX_CHECKPOINTS_PER_ATTEMPT);
    expect(list[0].checkpointId).toBe("cp-5");
    await store.close();

    const events = new SqliteFleetEventStore(file);
    await events.append({
      version: 1,
      eventId: "event-1",
      event: {
        seq: 1,
        at: Date.now() - 40 * 24 * 60 * 60 * 1000,
        runId: "run-1",
        type: "run.created",
      },
    });
    expect(await events.prune()).toBe(1);
    await events.close();

    const reopened = new SqliteFleetCheckpointStore(file);
    expect(await reopened.listForWorker("worker-1")).toEqual([]);
    await reopened.close();
  });
});

describe("checkpoint validation and restore", () => {
  const exists = () => true;
  const branch = () => "fleet/run/worker";

  it("restores session, budget, workspace, artifacts and journal position", () => {
    const restored = restoreCheckpoint(checkpoint(), {
      runId: "run-1",
      workerId: "worker-1",
      attempt: 1,
      operations: [operation()],
      pathExists: exists,
      branchOf: branch,
    });
    expect(restored.ok).toBe(true);
    if (!restored.ok) return;
    expect(restored.state.config.profile).toBe("implementer");
    expect(restored.state.config.budget?.maxSteps).toBe(10);
    expect(restored.state.session.messages[0].text).toBe("Creating the file");
    expect(restored.state.session.eventSeq).toBe(12);
    expect(restored.state.budget.use.outputTokens).toBe(20);
    expect(restored.state.workspace?.branch).toBe("fleet/run/worker");
    expect(restored.state.artifacts[0].patchPath).toBe("/tmp/worktree.patch");
    expect(restored.state.journal.lastOperationId).toBe("op-1");
    expect(restored.state.progress.step).toBe(2);
  });

  it("rejects wrong identity, missing worktree and branch mismatch", () => {
    const wrong = validateCheckpoint(checkpoint(), {
      workerId: "worker-2",
      pathExists: exists,
      branchOf: branch,
    });
    expect(wrong.restorable).toBe(false);
    expect(wrong.reasons[0]).toContain("does not match worker");

    const missing = validateCheckpoint(checkpoint(), {
      pathExists: () => false,
    });
    expect(missing.reasons[0]).toContain("no longer exists");

    const mismatched = validateCheckpoint(checkpoint(), {
      pathExists: exists,
      branchOf: () => "main",
    });
    expect(mismatched.reasons[0]).toContain("does not match current branch");
  });

  it("rejects journal operations recorded after the checkpoint", () => {
    const ambiguous = validateCheckpoint(checkpoint(), {
      operations: [
        operation(),
        operation({
          operationId: "op-2",
          toolName: "run_terminal_command",
          state: "unknown",
          recoverability: "never-retry",
        }),
      ],
      pathExists: exists,
      branchOf: branch,
    });
    expect(ambiguous.restorable).toBe(false);
    expect(ambiguous.reasons[0]).toContain("ambiguous state unknown");
    expect(ambiguous.reasons[0]).toContain("must not be replayed");

    const completedAfter = validateCheckpoint(checkpoint(), {
      operations: [operation(), operation({ operationId: "op-2" })],
      pathExists: exists,
      branchOf: branch,
    });
    expect(completedAfter.reasons[0]).toContain("rewind past it");

    const missingPosition = validateCheckpoint(checkpoint(), {
      operations: [operation({ operationId: "op-9" })],
      pathExists: exists,
      branchOf: branch,
    });
    expect(missingPosition.reasons[0]).toContain(
      "not in the execution journal",
    );
  });

  it("requires manual review for unknown operations at capture time", () => {
    const validation = validateCheckpoint(
      checkpoint({
        journal: {
          operationCount: 1,
          lastOperationId: "op-1",
          lastOperationState: "unknown",
          unknownOperationIds: ["op-1"],
        },
      }),
      {
        operations: [operation({ state: "unknown" })],
        pathExists: exists,
        branchOf: branch,
      },
    );
    expect(validation.restorable).toBe(false);
    expect(validation.reasons[0]).toContain("manual review");
  });
});

describe("FleetService checkpoint integration", () => {
  it("captures at safe boundaries once per tool and attaches after restart", async () => {
    const file = tempFile();
    const service = new FleetService({
      eventStore: new SqliteFleetEventStore(file),
      journal: new SqliteFleetJournal(file),
      checkpoints: new SqliteFleetCheckpointStore(file),
    });
    let sideEffects = 0;
    const { finished } = service.startRun({
      workers: [
        {
          title: "A",
          prompt: "create hello.txt",
          profile: "researcher",
          budget: { maxSteps: 10 },
        },
      ],
      signal: new AbortController().signal,
      runtime: async (_worker, _signal, telemetry) => {
        telemetry.approval("create_new_file", "requested");
        telemetry.approval("create_new_file", "approved");
        telemetry.modelCall({
          inputTokens: 100,
          outputTokens: 20,
          measured: false,
          provider: "ollama",
          model: "LFM-3 Coder",
          contextWindow: 32768,
        });
        telemetry.message("worker", "Creating the file");
        const created = await telemetry.operationInitiated!({
          toolName: "create_new_file",
          actor: "worker",
          argsSummary: "create_new_file filepath=hello.txt",
          args: { filepath: "hello.txt" },
        });
        await telemetry.operationExecuting!(created!.operationId);
        sideEffects++;
        await telemetry.operationCompleted!(created!.operationId, {
          ok: true,
          output: "Created hello.txt",
        });
        telemetry.toolResult("create_new_file", true, "Created hello.txt");
        return { state: "completed", report: "done" };
      },
    });
    const [worker] = await finished;
    await service.flushEvents();
    // Checkpoint capture never re-runs the tool.
    expect(sideEffects).toBe(1);
    expect(worker.checkpoint?.boundary).toBe("settled");
    expect(worker.checkpoint?.progress.state).toBe("completed");
    expect(worker.checkpointValidation?.restorable).toBe(true);

    const store = new SqliteFleetCheckpointStore(file);
    const list = await store.listForWorker(worker.workerId);
    expect(list.map((cp) => cp.boundary)).toEqual([
      "pending-approval",
      "after-model-turn",
      "after-tool",
      "settled",
    ]);
    const pending = list[0];
    expect(pending.pendingApproval?.toolName).toBe("create_new_file");
    const afterTool = list[2];
    expect(afterTool.journal.operationCount).toBe(1);
    expect(afterTool.journal.lastOperationState).toBe("completed");
    expect(afterTool.session.messages.map((m) => m.text)).toContain(
      "Creating the file",
    );
    expect(afterTool.budget.use.inputTokens).toBe(100);
    expect(afterTool.budget.limits?.maxSteps).toBe(10);
    expect(afterTool.model.provider).toBe("ollama");
    expect(afterTool.profile).toBe("researcher");
    await store.close();

    // Restart: historical worker carries the latest checkpoint with
    // restore validation, inspectable but not resumed.
    const restarted = new FleetService({
      eventStore: new SqliteFleetEventStore(file),
      journal: new SqliteFleetJournal(file),
      checkpoints: new SqliteFleetCheckpointStore(file),
    });
    await restarted.ensureHistoryLoaded();
    const historical = restarted.getWorker(worker.workerId);
    expect(historical?.historical).toBe(true);
    expect(historical?.checkpoint?.boundary).toBe("settled");
    expect(historical?.checkpoint?.journal.operationCount).toBe(1);
    expect(historical?.checkpointValidation?.restorable).toBe(true);
    expect(sideEffects).toBe(1);
  });

  it("checkpoint write failure surfaces without failing execution", async () => {
    const service = new FleetService({
      checkpoints: {
        save: async () => {
          throw new Error("disk full");
        },
        latestForWorker: async () => undefined,
        listForWorker: async () => [],
        close: async () => {},
      },
    });
    const { finished } = service.startRun({
      workers: [{ title: "A", prompt: "do it", profile: "researcher" }],
      signal: new AbortController().signal,
      runtime: async (_worker, _signal, telemetry) => {
        telemetry.message("worker", "working");
        return { state: "completed", report: "done" };
      },
    });
    const [worker] = await finished;
    await service.flushEvents();
    expect(worker.state).toBe("completed");
    expect(service.getPersistenceError()).toContain("disk full");
  });
});
