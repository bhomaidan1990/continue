import {
  act,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import {
  FleetService,
  WorkerRuntime,
} from "../../../../../backend/fleet/fleetService";
import { MockIdeMessenger } from "../../context/MockIdeMessenger";
import { renderWithProviders } from "../../util/test/render";
import { SubagentPanel } from "./SubagentPanel";

function connect(messenger: MockIdeMessenger, fleet: FleetService) {
  const copy = <T,>(value: T): T => JSON.parse(JSON.stringify(value ?? null));
  messenger.responseHandlers["fleet/listRuns"] = async (data) =>
    copy(fleet.listRuns(data?.parentSessionId));
  messenger.responseHandlers["fleet/getRun"] = async ({ runId }) => {
    const run = fleet.getRun(runId);
    return copy(
      run && {
        run,
        workers: fleet.getRunWorkers(runId),
        lastSeq: fleet.getEvents(runId).length,
      },
    );
  };
  fleet.onEvent((event) =>
    messenger.mockMessageToWebview("fleet/event", copy(event)),
  );
}

function gatedRuntime() {
  const gates = new Map<string, () => void>();
  const runtime: WorkerRuntime = (worker, _signal, telemetry) =>
    new Promise((resolve) => {
      telemetry.progress({ phase: "researching" });
      telemetry.modelCall({
        inputTokens: 1200,
        outputTokens: 80,
        measured: true,
        contextWindow: 8000,
        provider: "ollama",
        model: "lfm3-vl:latest",
      });
      gates.set(worker.config.title, () =>
        resolve({ state: "completed", report: "done" }),
      );
    });
  return { gates, runtime };
}

const localGpu = () => ({
  poolId: "local-gpu:localhost:11434",
  kind: "local-gpu" as const,
});

test("groups live backend workers by run with filters and clearing", async () => {
  const messenger = new MockIdeMessenger();
  const fleet = new FleetService();
  connect(messenger, fleet);
  const { gates, runtime } = gatedRuntime();
  const { store } = await renderWithProviders(<SubagentPanel expanded />, {
    mockIdeMessenger: messenger,
  });
  const sessionId = store.getState().session.id;
  const start = (titles: string[], parentSessionId = sessionId) =>
    fleet.startRun({
      workers: titles.map((title) => ({ title, prompt: title })),
      parentSessionId,
      signal: new AbortController().signal,
      resourceFor: localGpu,
      runtime,
    });

  await act(async () => {
    start(["Parser", "Lexer"]);
    start(["Elsewhere"], "other-session");
  });
  await waitFor(() =>
    expect(screen.getAllByTestId("fleet-run")).toHaveLength(1),
  );
  await act(async () => {
    start(["Docs"]);
  });
  await waitFor(() =>
    expect(screen.getAllByTestId("fleet-run")).toHaveLength(2),
  );
  expect(screen.queryByText("Elsewhere")).toBeNull();

  const row = (title: string) =>
    screen
      .getByText(title)
      .closest("[data-testid=fleet-worker]") as HTMLElement;
  await waitFor(() => expect(row("Parser").dataset.state).toBe("running"));
  expect(row("Lexer").dataset.state).toBe("queued");
  expect(row("Docs").dataset.state).toBe("queued");
  expect(within(row("Parser")).getByText(/researching/)).toBeVisible();
  expect(within(row("Parser")).getByText(/tokens 1200\/80/)).toBeVisible();
  expect(within(row("Parser")).getByText(/context 15%/)).toBeVisible();
  expect(
    within(row("Parser")).getByText(/pool local-gpu:localhost:11434/),
  ).toBeVisible();
  expect(within(row("Lexer")).getByText(/queued \d/)).toBeVisible();
  expect(
    within(row("Parser")).getByTestId("model-location-badge").dataset
      .modelLocation,
  ).toBe("local");

  fireEvent.click(screen.getByRole("button", { name: "Queued 2" }));
  expect(screen.queryByText("Parser")).toBeNull();
  expect(screen.getByText("Lexer")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Active 1" }));
  expect(screen.getByText("Parser")).toBeVisible();
  expect(screen.queryByText("Lexer")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "All 3" }));

  await act(async () => gates.get("Parser")!());
  await waitFor(() => expect(row("Parser").dataset.state).toBe("completed"));
  await waitFor(() => expect(row("Lexer").dataset.state).toBe("running"));
  fireEvent.click(screen.getByRole("button", { name: "Completed 1" }));
  expect(screen.getAllByTestId("fleet-worker")).toHaveLength(1);
  fireEvent.click(screen.getByRole("button", { name: "All 3" }));

  fireEvent.click(screen.getByRole("button", { name: "Clear finished" }));
  expect(screen.queryByText("Parser")).toBeNull();
  expect(row("Lexer").dataset.state).toBe("running");
  expect(row("Docs").dataset.state).toBe("queued");
  expect(screen.getByRole("button", { name: "All 2" })).toBeVisible();
});
