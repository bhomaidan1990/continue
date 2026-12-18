import { screen } from "@testing-library/react";
import type { WorkerRecord } from "@continuedev/shared/fleet/types";
import { describe, expect, it } from "vitest";

import { renderWithProviders } from "../../util/test/render";
import { OperationsView } from "./WorkerDetail";

function workerWithOperations(): WorkerRecord {
  return {
    runId: "run-1",
    workerId: "worker-1",
    createdAt: 1,
    updatedAt: 2,
    config: { title: "A", prompt: "do it" },
    state: "cancelled",
    historical: true,
    attempts: [
      { attemptId: "a1", number: 1, reason: "initial", queuedAt: 1 },
    ],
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
    await renderWithProviders(<OperationsView worker={workerWithOperations()} />);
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
    expect(container.querySelector("[data-testid=worker-operations]")).toBeNull();
  });
});
