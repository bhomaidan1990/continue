import { describe, expect, it } from "vitest";

import { FleetService, WorkerRuntime } from "./fleetService";

const configs = [
  { title: "A", prompt: "ok" },
  { title: "B", prompt: "throw" },
  { title: "C", prompt: "fail" },
];

const runtime: WorkerRuntime = async (worker) => {
  if (worker.config.prompt === "throw") throw new Error("boom");
  if (worker.config.prompt === "fail") {
    return { state: "failed", report: "could not finish" };
  }
  return { state: "completed", report: `done ${worker.config.title}` };
};

describe("FleetService", () => {
  it("registers a run with independently tracked workers", async () => {
    const fleet = new FleetService();
    const run = fleet.startRun({
      workers: configs,
      runtime,
      signal: new AbortController().signal,
      parentSessionId: "parent",
    });
    expect(fleet.getRun(run.runId)?.parentSessionId).toBe("parent");
    expect(run.workerIds).toHaveLength(3);
    const records = await run.finished;
    expect(records.map((worker) => worker.state)).toEqual([
      "completed",
      "failed",
      "failed",
    ]);
    const [a, b, c] = run.workerIds.map((id) => fleet.getWorker(id)!);
    expect(a.outcome?.report).toBe("done A");
    expect(b.attempts[0].termination).toEqual({
      kind: "error",
      reason: "boom",
    });
    expect(c.attempts[0].termination?.reason).toBe("could not finish");
    expect(new Set(records.map((worker) => worker.sessionId)).size).toBe(3);
    expect(a.attempts[0].startedAt).toBeLessThanOrEqual(a.attempts[0].endedAt!);
  });

  it("keeps runs apart", async () => {
    const fleet = new FleetService();
    const signal = new AbortController().signal;
    const first = fleet.startRun({ workers: [configs[0]], runtime, signal });
    const second = fleet.startRun({ workers: [configs[0]], runtime, signal });
    await Promise.all([first.finished, second.finished]);
    expect(first.runId).not.toBe(second.runId);
    expect(fleet.getRunWorkers(first.runId).map((w) => w.workerId)).toEqual(
      first.workerIds,
    );
  });

  it("cancels queued workers without running them", async () => {
    const fleet = new FleetService();
    const controller = new AbortController();
    controller.abort();
    let calls = 0;
    const run = fleet.startRun({
      workers: [configs[0]],
      signal: controller.signal,
      runtime: async () => {
        calls++;
        return { state: "completed", report: "" };
      },
    });
    const [worker] = await run.finished;
    expect(calls).toBe(0);
    expect(worker.state).toBe("cancelled");
    expect(worker.attempts[0].startedAt).toBeUndefined();
  });

  it("uses the supplied scheduler", async () => {
    const fleet = new FleetService();
    const order: string[] = [];
    const run = fleet.startRun({
      workers: configs.slice(0, 2),
      signal: new AbortController().signal,
      runtime: async (worker) => {
        order.push(worker.config.title);
        return { state: "completed", report: "" };
      },
      schedule: async (workers, start) => {
        for (const worker of [...workers].reverse()) await start(worker);
      },
    });
    await run.finished;
    expect(order).toEqual(["B", "A"]);
  });
});
