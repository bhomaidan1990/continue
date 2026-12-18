import { screen } from "@testing-library/react";
import type { WorkerRecord } from "@continuedev/shared/fleet/types";
import { describe, expect, it } from "vitest";

import { renderWithProviders } from "../../util/test/render";
import { CheckpointView, OperationsView, RecoveryView } from "./WorkerDetail";

function workerWithOperations(): WorkerRecord {
  return {
    runId: "run-1",
    workerId: "worker-1",
    createdAt: 1,
    updatedAt: 2,
    config: { title: "A", prompt: "do it" },
    state: "cancelled",
    historical: true,
    attempts: [{ attemptId: "a1", number: 1, reason: "initial", queuedAt: 1 }],
    operations: [
      {
        operationId: "op-1",
        runId: "run-1",
        workerId: "worker-1",
        attempt: 1,
        toolName: "create_new_file",
        state: "completed",
        idempotency: "side-effecting",
        recoverability: "manual-review",
        initiatedAt: 1,
        resultRef: "journal:op-1:abc123",
      },
      {
        operationId: "op-2",
        runId: "run-1",
        workerId: "worker-1",
        attempt: 1,
        toolName: "run_terminal_command",
        state: "unknown",
        idempotency: "side-effecting",
        recoverability: "never-retry",
        initiatedAt: 2,
      },
    ],
  };
}

describe("OperationsView", () => {
  it("shows journal operations and flags unknown ones for manual review", async () => {
    await renderWithProviders(
      <OperationsView worker={workerWithOperations()} />,
    );
    expect(screen.getByTestId("worker-operations")).toBeTruthy();
    expect(screen.getAllByTestId("worker-operation")).toHaveLength(2);
    expect(screen.getByTestId("worker-unknown-ops").textContent).toContain(
      "not re-executed",
    );
    expect(screen.getByText(/run_terminal_command: unknown/)).toBeTruthy();
    expect(screen.getByText(/Recovery: never-retry/)).toBeTruthy();
    expect(screen.getByText(/journal:op-1:abc123/)).toBeTruthy();
  });

  it("renders nothing without operations", async () => {
    const worker = workerWithOperations();
    worker.operations = undefined;
    const { container } = await renderWithProviders(
      <OperationsView worker={worker} />,
    );
    expect(
      container.querySelector("[data-testid=worker-operations]"),
    ).toBeNull();
  });
});

describe("CheckpointView", () => {
  it("shows latest checkpoint and restorable state", async () => {
    const worker = workerWithOperations();
    worker.checkpoint = {
      version: 1,
      checkpointId: "cp-1",
      runId: "run-1",
      workerId: "worker-1",
      attempt: 1,
      attemptId: "a1",
      boundary: "settled",
      createdAt: 3000,
      task: { title: "A", prompt: "do it" },
      profile: "implementer",
      capabilities: ["read", "write"],
      externalResources: [],
      model: { provider: "ollama", model: "LFM-3 Coder" },
      workspace: {
        path: "/tmp/worktree",
        branch: "fleet/run/worker",
        baseRevision: "abc123",
      },
      session: { eventSeq: 12, messages: [] },
      progress: { state: "completed", step: 3, toolCalls: 2 },
      budget: {
        use: {
          steps: 3,
          toolCalls: 2,
          inputTokens: 100,
          outputTokens: 20,
          durationMs: 400,
        },
      },
      artifacts: [],
      pendingApproval: null,
      journal: {
        operationCount: 2,
        lastOperationId: "op-2",
        lastOperationState: "completed",
        unknownOperationIds: [],
      },
    };
    worker.checkpointValidation = { restorable: true, reasons: [] };
    await renderWithProviders(<CheckpointView worker={worker} />);
    expect(screen.getByTestId("worker-checkpoint")).toBeTruthy();
    expect(screen.getByText(/Checkpoint \(settled, restorable\)/)).toBeTruthy();
    expect(screen.getByText(/2 operation\(s\), last completed/)).toBeTruthy();
  });

  it("shows incompatibility reasons when not restorable", async () => {
    const worker = workerWithOperations();
    worker.checkpoint = {
      version: 1,
      checkpointId: "cp-1",
      runId: "run-1",
      workerId: "worker-1",
      attempt: 1,
      attemptId: "a1",
      boundary: "after-tool",
      createdAt: 3000,
      task: { title: "A", prompt: "do it" },
      profile: "implementer",
      capabilities: ["read", "write"],
      externalResources: [],
      model: {},
      workspace: {
        path: "/tmp/gone",
        branch: "fleet/run/worker",
        baseRevision: "abc123",
      },
      session: { eventSeq: 5, messages: [] },
      progress: { state: "running", step: 1, toolCalls: 1 },
      budget: {
        use: {
          steps: 1,
          toolCalls: 1,
          inputTokens: 10,
          outputTokens: 5,
          durationMs: 100,
        },
      },
      artifacts: [],
      pendingApproval: null,
      journal: { operationCount: 1, unknownOperationIds: [] },
    };
    worker.checkpointValidation = {
      restorable: false,
      reasons: ["Checkpoint worktree /tmp/gone no longer exists"],
    };
    await renderWithProviders(<CheckpointView worker={worker} />);
    expect(
      screen.getByTestId("worker-checkpoint-reasons").textContent,
    ).toContain("no longer exists");
  });
});

describe("RecoveryView", () => {
  it("shows resume for a resumable interrupted worker", async () => {
    const worker = workerWithOperations();
    worker.operations = [];
    worker.recovery = {
      state: "resumable",
      reasons: [],
      boundary: "after-tool",
      reconciledAt: 3,
    };
    await renderWithProviders(<RecoveryView worker={worker} />);
    expect(screen.getByTestId("worker-recovery").textContent).toContain(
      "interrupted, resumable",
    );
    expect(screen.getByTestId("worker-resume")).toBeTruthy();
  });

  it("shows pending approval and no resume when unrecoverable", async () => {
    const worker = workerWithOperations();
    worker.recovery = {
      state: "pending-approval",
      reasons: ["Approval for create_new_file was pending at shutdown"],
      pendingApproval: { toolName: "create_new_file", requestedAt: 2 },
      reconciledAt: 3,
    };
    await renderWithProviders(<RecoveryView worker={worker} />);
    expect(screen.getByTestId("worker-recovery").textContent).toContain(
      "approval pending",
    );
    expect(screen.getByTestId("worker-resume").textContent).toContain(
      "re-present approval",
    );

    const blocked = workerWithOperations();
    blocked.recovery = {
      state: "unrecoverable",
      reasons: ["Operation run_terminal_command has an unknown outcome"],
      reconciledAt: 3,
    };
    await renderWithProviders(<RecoveryView worker={blocked} />);
    expect(
      screen.getAllByTestId("worker-recovery-reason").length,
    ).toBeGreaterThan(0);
    expect(
      screen.getAllByTestId("worker-recovery-unknown").length,
    ).toBeGreaterThan(0);
  });
});
