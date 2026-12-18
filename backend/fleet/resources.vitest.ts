import { describe, expect, it, vi } from "vitest";

import { WorkerConfig } from "@continuedev/shared/fleet/types";
import { FleetService } from "./fleetService";
import { poolLimit, resourceForModel, ResourcePools } from "./resources";

const signal = () => new AbortController().signal;

describe("resource pools", () => {
  it("maps models to the shared resource they run on", () => {
    expect(resourceForModel({ providerName: "ollama" })).toEqual({
      poolId: "local-gpu:localhost:11434",
      kind: "local-gpu",
      provider: "ollama",
    });
    expect(
      resourceForModel({
        providerName: "ollama",
        apiBase: "http://127.0.0.1:11435/",
      }),
    ).toEqual({
      poolId: "local-gpu:127.0.0.1:11435",
      kind: "local-gpu",
      provider: "ollama",
    });
    expect(
      resourceForModel({
        providerName: "vllm",
        apiBase: "http://172.27.11.11:8000/v1",
      }),
    ).toEqual({
      poolId: "remote-gpu:172.27.11.11:8000",
      kind: "remote-gpu",
      provider: "vllm",
    });
    expect(resourceForModel({ providerName: "anthropic" })).toEqual({
      poolId: "cloud:anthropic",
      kind: "cloud",
      provider: "anthropic",
    });
  });

  it("resolves limits by pool, then kind, then defaults", () => {
    const local = { poolId: "local-gpu:localhost:11434", kind: "local-gpu" };
    const cloud = { poolId: "cloud:openai", kind: "cloud" };
    expect(poolLimit(local as any, {})).toBe(1);
    expect(poolLimit(cloud as any, {})).toBe(4);
    expect(poolLimit(cloud as any, { subagentMaxParallel: 6 })).toBe(6);
    expect(
      poolLimit(cloud as any, {
        subagentPoolLimits: { cloud: 8, "cloud:openai": 2 },
      }),
    ).toBe(2);
    expect(
      poolLimit(local as any, { subagentPoolLimits: { "local-gpu": 0 } }),
    ).toBe(1);
    expect(poolLimit(cloud as any, { subagentPoolLimits: { cloud: 99 } })).toBe(
      16,
    );
  });

  it("enforces concurrency per pool and keeps pools independent", async () => {
    const pools = new ResourcePools();
    const a1 = await pools.acquire("gpu-a", 1, 0, signal());
    const b1 = await pools.acquire("gpu-b", 1, 0, signal());
    let a2Granted = false;
    const a2 = pools.acquire("gpu-a", 1, 0, signal()).then((release) => {
      a2Granted = true;
      return release;
    });
    await Promise.resolve();
    expect(a2Granted).toBe(false);
    expect(pools.usage("gpu-a")).toEqual({ active: 1, queued: 1, limit: 1 });
    expect(pools.usage("gpu-b")).toEqual({ active: 1, queued: 0, limit: 1 });
    a1();
    a1();
    (await a2)();
    b1();
    expect(pools.usage("gpu-a").active).toBe(0);
    expect(pools.usage("gpu-b").active).toBe(0);
  });

  it("grants by priority, then arrival, and drops cancelled waiters", async () => {
    const pools = new ResourcePools();
    const first = await pools.acquire("p", 1, 0, signal());
    const order: string[] = [];
    const queue = (name: string, priority: number, s = signal()) =>
      pools.acquire("p", 1, priority, s).then(
        (release) => {
          order.push(name);
          release();
        },
        () => order.push(`${name} cancelled`),
      );
    const cancel = new AbortController();
    const waiting = [
      queue("low", 0),
      queue("dropped", 5, cancel.signal),
      queue("high", 5),
      queue("low2", 0),
    ];
    cancel.abort();
    await Promise.resolve();
    expect(pools.usage("p").queued).toBe(3);
    first();
    await Promise.all(waiting);
    expect(order).toEqual(["dropped cancelled", "high", "low", "low2"]);
    expect(pools.usage("p")).toEqual({ active: 0, queued: 0, limit: 1 });
  });
});

describe("FleetService resource scheduling", () => {
  const gpu = (config: WorkerConfig) => ({
    poolId: `gpu:${config.model}`,
    kind: "local-gpu" as const,
  });

  it("runs one worker per GPU, GPUs in parallel, and frees slots on failure and cancel", async () => {
    const fleet = new FleetService();
    const gates = new Map<string, PromiseWithResolvers<void>>();
    const running: string[] = [];
    const run = fleet.startRun({
      workers: [
        { title: "a1", prompt: "fail", model: "a" },
        { title: "a2", prompt: "ok", model: "a" },
        { title: "a3", prompt: "ok", model: "a" },
        { title: "b1", prompt: "ok", model: "b" },
      ],
      signal: signal(),
      resourceFor: gpu,
      poolLimit: () => 1,
      runtime: async (worker) => {
        running.push(worker.config.title);
        const gate = Promise.withResolvers<void>();
        gates.set(worker.config.title, gate);
        await gate.promise;
        if (worker.config.prompt === "fail") throw new Error("boom");
        return { state: "completed", report: "done" };
      },
    });
    const [a1, a2, a3, b1] = run.workerIds.map((id) => fleet.getWorker(id)!);
    await vi.waitFor(() => expect(running).toEqual(["a1", "b1"]));
    expect(a2.resource).toEqual({ poolId: "gpu:a", kind: "local-gpu" });
    expect([a1.state, a2.state, a3.state]).toEqual([
      "running",
      "queued",
      "queued",
    ]);
    expect(fleet.cancelWorker(a2.workerId, "not needed")).toBe(true);
    expect(fleet.pools.usage("gpu:a")).toMatchObject({ active: 1, queued: 1 });
    gates.get("a1")!.resolve();
    await vi.waitFor(() => expect(running).toEqual(["a1", "b1", "a3"]));
    gates.get("a3")!.resolve();
    gates.get("b1")!.resolve();
    await run.finished;
    expect([a1.state, a2.state, a3.state, b1.state]).toEqual([
      "failed",
      "cancelled",
      "completed",
      "completed",
    ]);
    expect(a3.attempts[0].startedAt! >= a1.attempts[0].endedAt!).toBe(true);
    expect(fleet.pools.usage("gpu:a")).toMatchObject({ active: 0, queued: 0 });
    expect(fleet.pools.usage("gpu:b")).toMatchObject({ active: 0, queued: 0 });
  });

  it("cancels every queued worker when the run stops", async () => {
    const fleet = new FleetService();
    const stop = new AbortController();
    const run = fleet.startRun({
      workers: [
        { title: "a1", prompt: "hang", model: "a" },
        { title: "a2", prompt: "hang", model: "a" },
      ],
      signal: stop.signal,
      resourceFor: gpu,
      runtime: (_worker, workerSignal) =>
        new Promise((resolve) =>
          workerSignal.addEventListener("abort", () =>
            resolve({ state: "cancelled", report: "stopped" }),
          ),
        ),
    });
    await vi.waitFor(() =>
      expect(fleet.pools.usage("gpu:a")).toMatchObject({
        active: 1,
        queued: 1,
      }),
    );
    stop.abort();
    const records = await run.finished;
    expect(records.map((worker) => worker.state)).toEqual([
      "cancelled",
      "cancelled",
    ]);
    expect(records[1].attempts[0].startedAt).toBeUndefined();
    expect(fleet.pools.usage("gpu:a")).toMatchObject({ active: 0, queued: 0 });
  });
});
