import { describe, expect, it } from "vitest";

import {
  assertTransition,
  canTransition,
  currentAttempt,
  TERMINAL_WORKER_STATES,
  Worker,
  WORKER_TRANSITIONS,
  WorkerState,
} from "@continuedev/shared/fleet/types";

const states = Object.keys(WORKER_TRANSITIONS) as WorkerState[];

describe("worker lifecycle", () => {
  it("allows the normal path queued -> running -> completed", () => {
    expect(canTransition("queued", "running")).toBe(true);
    expect(canTransition("running", "completed")).toBe(true);
  });

  it("lets a blocked worker resume, finish or stop", () => {
    for (const to of ["running", "completed", "failed", "cancelled"] as const) {
      expect(canTransition("blocked", to)).toBe(true);
    }
  });

  it("rejects skipping execution and going backwards", () => {
    expect(canTransition("queued", "completed")).toBe(false);
    expect(canTransition("queued", "blocked")).toBe(false);
    expect(canTransition("running", "queued")).toBe(false);
    expect(() => assertTransition("queued", "failed")).toThrow(
      "Illegal worker transition queued -> failed",
    );
  });

  it("leaves terminal states only through a new queued attempt", () => {
    for (const from of TERMINAL_WORKER_STATES) {
      expect(WORKER_TRANSITIONS[from]).toEqual(["queued"]);
    }
  });

  it("never allows a self transition", () => {
    for (const state of states) {
      expect(canTransition(state, state)).toBe(false);
    }
  });

  it("keeps identity apart from attempts", () => {
    const worker: Worker = {
      runId: "run-1",
      workerId: "worker-1",
      createdAt: 1,
      updatedAt: 3,
      config: { title: "Scan", prompt: "List files" },
      state: "queued",
      attempts: [
        {
          attemptId: "a1",
          number: 1,
          reason: "initial",
          queuedAt: 1,
          endedAt: 2,
          termination: { kind: "error", reason: "boom" },
        },
        {
          attemptId: "a2",
          number: 2,
          reason: "retry",
          previousAttemptId: "a1",
          queuedAt: 3,
        },
      ],
    };
    expect(currentAttempt(worker).attemptId).toBe("a2");
    expect(currentAttempt(worker).previousAttemptId).toBe("a1");
    expect(worker.workerId).toBe("worker-1");
  });
});
