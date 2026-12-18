import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import { afterEach, describe, expect, it } from "vitest";

import {
  FLEET_EVENT_SCHEMA_VERSION,
  StoredFleetEvent,
} from "@continuedev/shared/fleet/events";
import { SqliteFleetEventStore } from "./eventStore";
import { FleetService } from "./fleetService";
import {
  legacyCardEvents,
  projectFleetEvents,
  transcriptFromEvents,
} from "./projection";

const dirs: string[] = [];

function tempStore(): { store: SqliteFleetEventStore; file: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-events-"));
  dirs.push(dir);
  const file = path.join(dir, "fleet-events.sqlite");
  return { store: new SqliteFleetEventStore(file), file };
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function stored(
  partial: Partial<StoredFleetEvent> & {
    type: StoredFleetEvent["event"]["type"];
    seq: number;
  },
): StoredFleetEvent {
  const { type, seq, ...rest } = partial;
  return {
    version: FLEET_EVENT_SCHEMA_VERSION,
    eventId: `event-${seq}`,
    event: {
      seq,
      at: Date.now() + seq,
      runId: "run-1",
      workerId: type === "run.created" ? undefined : "worker-1",
      attempt: type === "run.created" ? undefined : 1,
      type,
    },
    ...rest,
  };
}

describe("SqliteFleetEventStore", () => {
  it("appends in emission order and reloads after reopen (restart)", async () => {
    const { store, file } = tempStore();
    await Promise.all([
      store.append(stored({ type: "run.created", seq: 1 })),
      store.append(
        stored({
          type: "worker.queued",
          seq: 2,
          worker: {
            config: { title: "A", prompt: "do it" },
            createdAt: Date.now() - 1000,
          },
        }),
      ),
      store.append(
        stored({
          type: "worker.completed",
          seq: 3,
          outcome: { state: "completed", report: "done" },
        }),
      ),
    ]);
    await store.close();

    const reopened = new SqliteFleetEventStore(file);
    const loaded = await reopened.load();
    expect(loaded.map((e) => e.event.type)).toEqual([
      "run.created",
      "worker.queued",
      "worker.completed",
    ]);
    expect(loaded.map((e) => e.event.seq)).toEqual([1, 2, 3]);
    expect(loaded[0].version).toBe(FLEET_EVENT_SCHEMA_VERSION);
    const projection = projectFleetEvents(loaded, {
      reconcileInterrupted: true,
    });
    expect(projection.runs).toHaveLength(1);
    expect(projection.workers[0].state).toBe("completed");
    expect(projection.workers[0].config.title).toBe("A");
    expect(projection.workers[0].outcome?.report).toBe("done");
    expect(projection.workers[0].historical).toBe(true);
    await reopened.close();
  });

  it("rejects invalid events and redacts and caps payloads", async () => {
    const { store } = tempStore();
    await expect(
      store.append({
        ...stored({ type: "worker.message", seq: 1 }),
        version: 99 as never,
      }),
    ).rejects.toThrow();
    const long = "x".repeat(5000);
    await store.append({
      ...stored({ type: "worker.message", seq: 2 }),
      event: {
        ...stored({ type: "worker.message", seq: 2 }).event,
        message: `api_key=supersecretvalue ${long}`,
      },
    });
    const [loaded] = await store.load();
    expect(loaded.event.message).not.toContain("supersecretvalue");
    expect(loaded.event.message).toContain("[redacted]");
    expect(loaded.event.message).toContain("[truncated");
    expect(loaded.event.message!.length).toBeLessThan(4200);
    await store.close();
  });

  it("prunes by run count and age, keeping recent runs", async () => {
    const { store } = tempStore();
    for (let run = 1; run <= 4; run++) {
      await store.append({
        ...stored({ type: "run.created", seq: run }),
        eventId: `run-${run}`,
        event: {
          seq: 1,
          at: run * 1000,
          runId: `run-${run}`,
          type: "run.created",
        },
      });
    }
    const pruned = await store.prune({ maxRuns: 2, now: 4000, maxAgeMs: 1e9 });
    expect(pruned).toBe(2);
    expect((await store.load()).map((e) => e.event.runId)).toEqual([
      "run-3",
      "run-4",
    ]);
    const aged = await store.prune({
      maxRuns: 100,
      now: 100_000,
      maxAgeMs: 1000,
    });
    expect(aged).toBe(2);
    expect(await store.load()).toEqual([]);
    await store.close();
  });

  it("legacy card import is deterministic and idempotent", async () => {
    const { store } = tempStore();
    const card = {
      id: "card-1",
      title: "Old worker",
      status: "running",
      lines: ["running: searching", "tool_call read_file"],
      createdAt: Date.now() - 1000,
      updatedAt: 2000,
    };
    for (const event of legacyCardEvents(card)) await store.append(event);
    for (const event of legacyCardEvents(card)) await store.append(event);
    const loaded = await store.load();
    expect(loaded).toHaveLength(legacyCardEvents(card).length);
    const projection = projectFleetEvents(loaded, {
      reconcileInterrupted: true,
    });
    expect(projection.workers[0].legacy).toBe(true);
    expect(projection.workers[0].state).toBe("cancelled");
    expect(projection.workers[0].outcome?.report).toContain(
      "Interrupted by restart",
    );
    const transcript = transcriptFromEvents(
      projection.eventsByRun.get("legacy:card-1")!,
    );
    expect(transcript.map((t) => t.text)).toContain("tool_call read_file");
    await store.close();
  });
});

describe("FleetService durable history", () => {
  it("persists a full run and reconstructs it in a new service", async () => {
    const { store, file } = tempStore();
    const fleet = new FleetService({ eventStore: store });
    const run = fleet.startRun({
      workers: [{ title: "A", prompt: "ok", profile: "researcher" }],
      signal: new AbortController().signal,
      parentSessionId: "session-1",
      runtime: async (_worker, _signal, telemetry) => {
        telemetry.message("worker", "working on it");
        telemetry.toolCall("read_file", "README.md");
        telemetry.toolResult("read_file", true, "contents");
        telemetry.approval("read_file", "approved");
        telemetry.modelCall({
          inputTokens: 10,
          outputTokens: 5,
          measured: true,
          model: "local",
        });
        return {
          state: "completed",
          report: "done A",
          result: {
            version: 1,
            status: "completed",
            summary: "done A",
            findings: [],
            evidence: [],
            artifacts: [],
            filesChanged: [],
            confidence: 1,
          },
        };
      },
    });
    await run.finished;
    await fleet.flushEvents();
    expect(fleet.getPersistenceError()).toBeUndefined();
    await store.close();

    // Simulated restart: new store connection, new service, no UI.
    const store2 = new SqliteFleetEventStore(file);
    const restarted = new FleetService({ eventStore: store2 });
    await restarted.ensureHistoryLoaded();
    const runs = restarted.listRuns("some-other-session");
    expect(runs.map((r) => r.runId)).toContain(run.runId);
    const [worker] = restarted.getRunWorkers(run.runId);
    expect(worker.state).toBe("completed");
    expect(worker.historical).toBe(true);
    expect(worker.config.title).toBe("A");
    expect(worker.outcome?.report).toBe("done A");
    expect(worker.outcome?.result?.status).toBe("completed");
    expect(worker.attempts[0].usage?.inputTokens).toBe(10);
    const events = restarted.getEvents(run.runId);
    expect(events.map((e) => e.type)).toContain("worker.approval");
    expect(events.map((e) => e.type)).toContain("worker.tool");
    expect(transcriptFromEvents(events).map((t) => t.text)).toContain(
      "working on it",
    );
    expect(restarted.cancelWorker(worker.workerId, "x")).toBe(false);
    expect(() => restarted.retryWorker(worker.workerId)).toThrow(/historical/);
    await store2.close();
  });

  it("imports legacy cards once into an empty store, never twice", async () => {
    const { store, file } = tempStore();
    const cards = [
      {
        id: "card-9",
        title: "Legacy",
        status: "done",
        lines: ["done: finished"],
        createdAt: Date.now() - 1000,
        updatedAt: 2000,
      },
    ];
    const first = new FleetService({
      eventStore: store,
      legacyCards: () => cards,
    });
    await first.ensureHistoryLoaded();
    expect(first.listRuns()).toHaveLength(1);
    expect(first.getRunWorkers("legacy:card-9")[0].state).toBe("completed");
    await store.close();

    const store2 = new SqliteFleetEventStore(file);
    const second = new FleetService({
      eventStore: store2,
      legacyCards: () => cards,
    });
    await second.ensureHistoryLoaded();
    expect(second.listRuns()).toHaveLength(1);
    // Legacy events plus the one persisted recovery classification
    // (#115); the second load adds nothing (idempotent restart).
    expect((await store2.load()).length).toBe(
      legacyCardEvents(cards[0]).length + 1,
    );
    await store2.close();
  });

  it("reconciles a worker left running at restart to cancelled", async () => {
    const { store, file } = tempStore();
    await store.append(
      stored({
        type: "run.created",
        seq: 1,
        run: { createdAt: Date.now() },
      }),
    );
    await store.append(
      stored({
        type: "worker.queued",
        seq: 2,
        worker: { config: { title: "A", prompt: "ok" }, createdAt: Date.now() },
      }),
    );
    await store.append(stored({ type: "worker.started", seq: 3 }));
    await store.close();

    const store2 = new SqliteFleetEventStore(file);
    const restarted = new FleetService({ eventStore: store2 });
    await restarted.ensureHistoryLoaded();
    const [worker] = restarted.getRunWorkers("run-1");
    expect(worker.state).toBe("cancelled");
    expect(worker.attempts[0].termination?.kind).toBe("interrupted");
    await store2.close();
  });
});
