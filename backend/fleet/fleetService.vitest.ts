import { describe, expect, it, vi } from "vitest";

import { fleetEventSchema } from "@continuedev/shared/fleet/events";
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

  it("cancels one running worker without touching its siblings", async () => {
    const fleet = new FleetService();
    const run = fleet.startRun({
      workers: [
        { title: "A", prompt: "hang" },
        { title: "B", prompt: "ok" },
      ],
      signal: new AbortController().signal,
      runtime: (worker, signal) =>
        worker.config.prompt === "hang"
          ? new Promise((resolve) =>
              signal.addEventListener("abort", () =>
                resolve({ state: "cancelled", report: "runtime stopped" }),
              ),
            )
          : Promise.resolve({ state: "completed", report: "B done" }),
    });
    const [hanging, sibling] = run.workerIds;
    expect(fleet.cancelWorker(hanging, "Not needed")).toBe(true);
    const [a, b] = await run.finished;
    expect(a.state).toBe("cancelled");
    expect(a.attempts[0].termination).toEqual({
      kind: "cancelled",
      reason: "Not needed",
    });
    expect(b.state).toBe("completed");
    expect(fleet.cancelWorker(sibling, "late")).toBe(false);
  });

  it("cancels a queued worker before it starts", async () => {
    const fleet = new FleetService();
    const started: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const run = fleet.startRun({
      workers: [
        { title: "A", prompt: "" },
        { title: "B", prompt: "" },
      ],
      signal: new AbortController().signal,
      schedule: async (workers, start) => {
        for (const worker of workers) await start(worker);
      },
      runtime: async (worker) => {
        started.push(worker.config.title);
        await gate;
        return { state: "completed", report: "" };
      },
    });
    expect(fleet.cancelWorker(run.workerIds[1], "Skip B")).toBe(true);
    expect(fleet.getWorker(run.workerIds[1])?.state).toBe("cancelled");
    release();
    const [, b] = await run.finished;
    expect(started).toEqual(["A"]);
    expect(b.attempts[0].startedAt).toBeUndefined();
    expect(b.outcome?.report).toBe("Skip B");
  });

  it("retries a failed worker as a new traceable attempt", async () => {
    const fleet = new FleetService();
    let calls = 0;
    const run = fleet.startRun({
      workers: [{ title: "A", prompt: "" }],
      signal: new AbortController().signal,
      runtime: async () =>
        ++calls === 1
          ? { state: "failed", report: "flaky" }
          : { state: "completed", report: "second time" },
    });
    const [worker] = await run.finished;
    expect(() => fleet.retryWorker("missing")).toThrow("cannot be retried");
    const attempt = fleet.retryWorker(worker.workerId);
    expect(attempt).toMatchObject({
      number: 2,
      reason: "retry",
      previousAttemptId: worker.attempts[0].attemptId,
    });
    await fleet.waitForRun(run.runId, 1000);
    expect(worker.state).toBe("completed");
    expect(worker.outcome?.report).toBe("second time");
    expect(worker.attempts[0].termination?.reason).toBe("flaky");
    expect(() => fleet.retryWorker(worker.workerId)).toThrow(
      "cannot be retried from completed",
    );
  });

  it("retries a worker after the whole run was stopped", async () => {
    const fleet = new FleetService();
    const controller = new AbortController();
    controller.abort();
    const run = fleet.startRun({
      workers: [{ title: "A", prompt: "" }],
      signal: controller.signal,
      runtime: async () => ({ state: "completed", report: "ran" }),
    });
    const [worker] = await run.finished;
    expect(worker.state).toBe("cancelled");
    fleet.retryWorker(worker.workerId);
    await fleet.waitForRun(run.runId, 1000);
    expect(worker.state).toBe("completed");
    expect(worker.attempts).toHaveLength(2);
  });

  it("records measured, estimated and missing usage per attempt", async () => {
    const fleet = new FleetService();
    const updates: string[] = [];
    fleet.onUpdate((worker) => updates.push(worker.state));
    const run = fleet.startRun({
      workers: [
        { title: "measured", prompt: "" },
        { title: "mixed", prompt: "" },
        { title: "silent", prompt: "" },
      ],
      signal: new AbortController().signal,
      runtime: async (worker, _signal, telemetry) => {
        const call = {
          contextWindow: 1000,
          provider: "ollama",
          model: "lfm3",
        };
        if (worker.config.title !== "silent") {
          telemetry.modelCall({
            ...call,
            inputTokens: 100,
            outputTokens: 10,
            measured: true,
          });
          telemetry.toolCall("read_file");
          telemetry.modelCall({
            ...call,
            inputTokens: 250,
            outputTokens: 20,
            measured: worker.config.title === "measured",
          });
        }
        return { state: "completed", report: "" };
      },
    });
    const [measured, mixed, silent] = await run.finished;
    expect(measured.attempts[0].usage).toEqual({
      source: "provider",
      modelCalls: 2,
      toolCalls: 1,
      inputTokens: 350,
      outputTokens: 30,
      contextWindow: 1000,
      contextUtilization: 0.25,
      provider: "ollama",
      model: "lfm3",
    });
    expect(mixed.attempts[0].usage?.source).toBe("estimated");
    expect(silent.attempts[0].usage).toEqual({
      source: "unavailable",
      modelCalls: 0,
      toolCalls: 0,
    });
    expect(silent.attempts[0].usage?.costUsd).toBeUndefined();
    expect(measured.lastActivityAt).toBeGreaterThanOrEqual(measured.createdAt);
    expect(updates.filter((state) => state === "completed")).toHaveLength(3);
  });

  const spin: WorkerRuntime = async (_worker, signal, telemetry) => {
    for (let i = 0; i < 20 && !signal.aborted; i++) {
      telemetry.modelCall({
        inputTokens: 100,
        outputTokens: 5,
        measured: true,
      });
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    return signal.aborted
      ? { state: "cancelled", report: "stopped" }
      : { state: "completed", report: "done" };
  };

  it("stops a worker over its own budget and leaves siblings alone", async () => {
    const fleet = new FleetService();
    const run = fleet.startRun({
      workers: [
        { title: "A", prompt: "", budget: { maxSteps: 2 } },
        { title: "B", prompt: "" },
      ],
      signal: new AbortController().signal,
      runtime: spin,
    });
    const [a, b] = await run.finished;
    expect(a.state).toBe("failed");
    expect(a.attempts[0].termination).toEqual({
      kind: "budget",
      reason: "Worker budget exceeded: steps 3 > 2",
    });
    expect(a.outcome?.result).toEqual({
      version: 1,
      status: "failed",
      error: { code: "budget", message: "Worker budget exceeded: steps 3 > 2" },
    });
    expect(a.attempts[0].usage?.modelCalls).toBe(3);
    expect(b.state).toBe("completed");
    expect(fleet.budgetStatus(a)).toBe("steps 3/2");
  });

  it("stops the whole run once the summed run budget is crossed", async () => {
    const fleet = new FleetService();
    const run = fleet.startRun({
      workers: [
        { title: "A", prompt: "" },
        { title: "B", prompt: "" },
        { title: "C", prompt: "" },
      ],
      budget: { maxInputTokens: 500 },
      signal: new AbortController().signal,
      schedule: async (workers, start) => {
        await Promise.all([start(workers[0]), start(workers[1])]);
        await start(workers[2]);
      },
      runtime: spin,
    });
    const [a, b, c] = await run.finished;
    expect([a.state, b.state, c.state]).toEqual([
      "failed",
      "failed",
      "cancelled",
    ]);
    for (const worker of [a, b, c]) {
      expect(worker.attempts[0].termination?.kind).toBe("budget");
      expect(worker.outcome?.report).toMatch(
        /^Run budget exceeded: inputTokens \d+ > 500$/,
      );
    }
    expect(c.attempts[0].startedAt).toBeUndefined();
    expect(fleet.runBudgetStatus(run.runId)).toMatch(/^inputTokens \d+\/500$/);
  });

  it("stops a worker that runs past its duration budget", async () => {
    const fleet = new FleetService();
    const run = fleet.startRun({
      workers: [{ title: "A", prompt: "", budget: { maxDurationMs: 20 } }],
      signal: new AbortController().signal,
      runtime: (_worker, signal) =>
        new Promise((resolve) =>
          signal.addEventListener("abort", () =>
            resolve({ state: "cancelled", report: "stopped" }),
          ),
        ),
    });
    const [worker] = await run.finished;
    expect(worker.state).toBe("failed");
    expect(worker.attempts[0].termination?.kind).toBe("budget");
    expect(worker.outcome?.report).toMatch(/durationMs \d+ > 20/);
  });

  it("counts earlier attempts, so a retry over budget never runs", async () => {
    const fleet = new FleetService();
    let calls = 0;
    const run = fleet.startRun({
      workers: [{ title: "A", prompt: "", budget: { maxSteps: 1 } }],
      signal: new AbortController().signal,
      runtime: async (worker, signal, telemetry) => {
        calls++;
        return spin(worker, signal, telemetry);
      },
    });
    const [worker] = await run.finished;
    expect(worker.state).toBe("failed");
    fleet.retryWorker(worker.workerId);
    await fleet.waitForRun(run.runId, 1000);
    expect(calls).toBe(1);
    expect(worker.state).toBe("cancelled");
    expect(worker.attempts[1].termination?.kind).toBe("budget");
  });

  it("keeps budget stops apart from manual cancellation", async () => {
    const fleet = new FleetService();
    const run = fleet.startRun({
      workers: [{ title: "A", prompt: "" }],
      signal: new AbortController().signal,
      runtime: spin,
    });
    fleet.cancelWorker(run.workerIds[0], "Manual");
    const [worker] = await run.finished;
    expect(worker.attempts[0].termination).toEqual({
      kind: "cancelled",
      reason: "Manual",
    });
  });

  it("refuses a cost budget before anything runs", () => {
    const fleet = new FleetService();
    expect(() =>
      fleet.startRun({
        workers: [{ title: "A", prompt: "", budget: { maxCostUsd: 1 } }],
        signal: new AbortController().signal,
        runtime: spin,
      }),
    ).toThrow("maxCostUsd cannot be enforced");
  });
});

describe("FleetService events", () => {
  it("emits ordered, typed events that late consumers can replay", async () => {
    const fleet = new FleetService();
    const live: string[] = [];
    fleet.onEvent((event) => live.push(`${event.seq}:${event.type}`));
    const run = fleet.startRun({
      workers: [
        { title: "A", prompt: "fail" },
        { title: "B", prompt: "ok" },
      ],
      parentSessionId: "parent",
      signal: new AbortController().signal,
      schedule: async (workers, start) => {
        fleet.cancelWorker(workers[1].workerId, "not needed");
        await start(workers[0]);
      },
      runtime: async (worker, _signal, telemetry) => {
        telemetry.progress({ phase: "researching", message: "looking" });
        telemetry.progress({ phase: "researching" });
        return worker.attempts.length > 1
          ? { state: "completed", report: "done" }
          : { state: "failed", report: "could not finish" };
      },
    });
    await run.finished;
    const [a, b] = run.workerIds;
    const events = fleet.getEvents(run.runId);
    expect(events.map((e) => `${e.seq}:${e.type}`)).toEqual(live);
    expect(
      events.map((e) => [e.type, e.workerId ?? "", e.message ?? ""]),
    ).toEqual([
      ["run.created", "", ""],
      ["worker.queued", a, ""],
      ["worker.queued", b, ""],
      ["worker.cancelled", b, "not needed"],
      ["worker.started", a, ""],
      ["worker.phase", a, ""],
      ["worker.progress", a, "looking"],
      ["worker.failed", a, "could not finish"],
    ]);
    fleet.retryWorker(a);
    await fleet.waitForRun(run.runId, 1000);
    const retried = fleet.getEvents(run.runId, events.length);
    expect(retried.map((e) => [e.type, e.attempt])).toEqual([
      ["worker.queued", 2],
      ["worker.started", 2],
      ["worker.phase", 2],
      ["worker.progress", 2],
      ["worker.completed", 2],
    ]);
    expect(fleet.listRuns("parent").map((r) => r.runId)).toEqual([run.runId]);
    expect(fleet.listRuns("other")).toEqual([]);
    expect(() =>
      fleetEventSchema.parse({ ...events[0], type: "worker.exploded" }),
    ).toThrow();
  });
});

describe("FleetService steering and follow-up", () => {
  it("keeps steering pending until taken and follows up only completed workers", async () => {
    const fleet = new FleetService();
    const taken: string[][] = [];
    const run = fleet.startRun({
      workers: [
        { title: "A", prompt: "ok" },
        { title: "B", prompt: "fail" },
      ],
      signal: new AbortController().signal,
      schedule: async (workers, start) => {
        fleet.steerWorker(workers[0].workerId, "be brief");
        await Promise.all(workers.map(start));
      },
      runtime: async (worker, _signal, telemetry) => {
        taken.push(telemetry.takeSteering());
        taken.push(telemetry.takeSteering());
        return worker.config.prompt === "fail"
          ? { state: "failed", report: "nope" }
          : { state: "completed", report: `done ${worker.attempts.length}` };
      },
    });
    await run.finished;
    const [a, b] = run.workerIds.map((id) => fleet.getWorker(id)!);
    expect(taken.slice(0, 2)).toEqual([["be brief"], []]);
    expect(a.steering![0].deliveredAt).toBeDefined();
    expect(() => fleet.followUpWorker(b.workerId, "again")).toThrow(
      "accepts follow-ups only when completed",
    );
    expect(() => fleet.steerWorker(a.workerId, "late")).toThrow();
    fleet.followUpWorker(a.workerId, "more detail");
    await fleet.waitForRun(run.runId, 1000);
    expect(
      a.attempts.map((x) => [x.reason, x.instruction, x.outcome?.report]),
    ).toEqual([
      ["initial", undefined, "done 1"],
      ["followUp", "more detail", "done 2"],
    ]);
  });
});

describe("FleetService dependencies", () => {
  function gated() {
    const gates = new Map<string, (state: "completed" | "failed") => void>();
    const started: string[] = [];
    const runtime: WorkerRuntime = (worker) =>
      new Promise((resolve) => {
        started.push(worker.config.title);
        gates.set(worker.config.title, (state) =>
          resolve({ state, report: `${worker.config.title} ${state}` }),
        );
      });
    const settle = async (
      title: string,
      state: "completed" | "failed" = "completed",
    ) => {
      await vi.waitFor(() => expect(gates.has(title)).toBe(true));
      gates.get(title)!(state);
      gates.delete(title);
    };
    return { runtime, started, settle };
  }

  it("starts workers once their prerequisites complete, in parallel where possible", async () => {
    const fleet = new FleetService();
    const { runtime, started, settle } = gated();
    const run = fleet.startRun({
      workers: [
        { title: "Integration", prompt: "i", dependsOn: ["Tests", "Docs"] },
        { title: "Tests", prompt: "t", dependsOn: ["Backend"] },
        { title: "Docs", prompt: "d", dependsOn: ["Backend"] },
        { title: "Backend", prompt: "b", dependsOn: ["Architecture"] },
        { title: "Architecture", prompt: "a" },
      ],
      runtime,
      signal: new AbortController().signal,
    });
    const [integration, tests, , backend, architecture] = run.workerIds;
    expect(fleet.getWorker(integration)!.dependsOn).toEqual([
      tests,
      run.workerIds[2],
    ]);
    expect(fleet.getWorker(backend)!.dependsOn).toEqual([architecture]);
    await settle("Architecture");
    await settle("Backend");
    await vi.waitFor(() => expect(started).toHaveLength(4));
    expect(started).toEqual(["Architecture", "Backend", "Tests", "Docs"]);
    expect(fleet.getWorker(integration)!.state).toBe("queued");
    await settle("Tests");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(started).toHaveLength(4);
    await settle("Docs");
    await settle("Integration");
    const records = await run.finished;
    expect(records.every((worker) => worker.state === "completed")).toBe(true);
    expect(
      fleet
        .getEvents(run.runId)
        .filter(
          (e) => e.workerId === integration && e.type === "worker.progress",
        )
        .map((e) => e.message),
    ).toEqual(["Waiting for Tests, Docs"]);
  });

  it("rejects cycles and unknown or ambiguous prerequisites before anything starts", () => {
    const fleet = new FleetService();
    const start = (workers: { title: string; dependsOn?: string[] }[]) =>
      fleet.startRun({
        workers: workers.map((worker) => ({ ...worker, prompt: "p" })),
        runtime,
        signal: new AbortController().signal,
      });
    expect(() =>
      start([
        { title: "A", dependsOn: ["C"] },
        { title: "B", dependsOn: ["A"] },
        { title: "C", dependsOn: ["B"] },
      ]),
    ).toThrow("Dependency cycle: A -> C -> B -> A");
    expect(() => start([{ title: "A", dependsOn: ["A"] }])).toThrow(
      "Dependency cycle: A -> A",
    );
    expect(() => start([{ title: "A", dependsOn: ["Z"] }])).toThrow(
      'Worker "A" depends on unknown worker "Z"',
    );
    expect(() =>
      start([{ title: "A" }, { title: "A" }, { title: "B", dependsOn: ["A"] }]),
    ).toThrow('Worker "B" depends on ambiguous worker "A"');
    expect(fleet.listRuns()).toEqual([]);
  });

  it("cancels dependents of a failed prerequisite unless they opt to run", async () => {
    const fleet = new FleetService();
    const { runtime, started, settle } = gated();
    const run = fleet.startRun({
      workers: [
        { title: "A", prompt: "a" },
        { title: "B", prompt: "b", dependsOn: ["A"] },
        { title: "C", prompt: "c", dependsOn: ["B"] },
        {
          title: "D",
          prompt: "d",
          dependsOn: ["A"],
          onDependencyFailure: "run",
        },
      ],
      runtime,
      signal: new AbortController().signal,
    });
    await settle("A", "failed");
    await settle("D");
    const [, b, c, d] = await run.finished;
    expect(started).toEqual(["A", "D"]);
    expect(b.state).toBe("cancelled");
    expect(b.attempts[0].termination).toEqual({
      kind: "cancelled",
      reason: 'Prerequisite not completed: "A" failed',
    });
    expect(c.attempts[0].termination?.reason).toBe(
      'Prerequisite not completed: "B" cancelled',
    );
    expect(d.state).toBe("completed");

    fleet.retryWorker(run.workerIds[0]);
    await settle("A");
    await vi.waitFor(() =>
      expect(fleet.getWorker(run.workerIds[0])!.state).toBe("completed"),
    );
    fleet.retryWorker(b.workerId);
    await settle("B");
    await vi.waitFor(() =>
      expect(fleet.getWorker(b.workerId)!.state).toBe("completed"),
    );
    expect(started).toEqual(["A", "D", "A", "B"]);
  });
});
