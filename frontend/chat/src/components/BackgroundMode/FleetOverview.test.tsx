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
  messenger.responseHandlers["fleet/events"] = async ({ runId, afterSeq }) =>
    copy(fleet.getEvents(runId, afterSeq));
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

test("opens a worker with live transcript, typed result and artifacts", async () => {
  const messenger = new MockIdeMessenger();
  const fleet = new FleetService();
  connect(messenger, fleet);
  const { store } = await renderWithProviders(<SubagentPanel expanded />, {
    mockIdeMessenger: messenger,
  });
  let finish: () => void = () => {};
  await act(async () => {
    fleet.startRun({
      workers: [{ title: "Parser", prompt: "Explain the parser" }],
      parentSessionId: store.getState().session.id,
      signal: new AbortController().signal,
      resourceFor: localGpu,
      runtime: (_worker, _signal, telemetry) =>
        new Promise((resolve) => {
          telemetry.message("parent", "Explain the parser");
          telemetry.toolCall("read_file", "filepath=src/parser.ts");
          telemetry.toolResult("read_file", true, "export function parse()");
          finish = () => {
            telemetry.message("worker", "parse() reads tokens");
            resolve({
              state: "completed",
              report: "parse() reads tokens",
              result: {
                version: 1,
                status: "completed",
                summary: "Parser reads tokens",
                findings: [
                  {
                    claim: "parse() reads tokens",
                    evidence: ["src/parser.ts"],
                  },
                ],
                evidence: ["src/parser.ts"],
                artifacts: [{ kind: "report", ref: "report-1" }],
                filesChanged: [],
                confidence: 0.9,
              },
            });
          };
        }),
    });
  });
  fireEvent.click(
    await screen.findByRole("button", { name: "Open details for Parser" }),
  );
  const detail = await screen.findByTestId("worker-detail");
  await waitFor(() =>
    expect(
      within(detail).getAllByTestId("transcript-entry").length,
    ).toBeGreaterThan(2),
  );
  const kinds = () =>
    within(detail)
      .getAllByTestId("transcript-entry")
      .map((entry) => entry.dataset.kind);
  expect(kinds()).toContain("message");
  expect(kinds()).toContain("tool");
  expect(within(detail).getByText("Parent to worker")).toBeVisible();
  expect(
    within(detail).getByText("Tool read_file started: filepath=src/parser.ts"),
  ).toBeVisible();
  expect(within(detail).getByText("Tool read_file completed")).toBeVisible();
  const usage = within(detail).getByTestId("worker-usage");
  fireEvent.click(within(usage).getByText("Usage and context"));
  expect(within(usage).getAllByText("not reported").length).toBeGreaterThan(0);

  await act(async () => finish());
  await waitFor(() =>
    expect(within(detail).getByText("parse() reads tokens")).toBeVisible(),
  );
  expect(within(detail).getByLabelText("Status: completed")).toBeVisible();

  fireEvent.click(within(detail).getByRole("tab", { name: "Result" }));
  const result = within(detail).getByTestId("worker-result");
  expect(within(result).getByText("Parser reads tokens")).toBeVisible();
  expect(within(result).getByText("90%")).toBeVisible();
  expect(within(result).getByText("(src/parser.ts)")).toBeVisible();
  expect(within(detail).queryAllByTestId("transcript-entry")).toHaveLength(0);

  fireEvent.click(within(detail).getByRole("tab", { name: "Artifacts" }));
  expect(within(detail).getByTestId("worker-artifact")).toHaveTextContent(
    "parse() reads tokens",
  );

  fireEvent.click(within(detail).getByText("Back to fleet"));
  expect(screen.queryByTestId("worker-detail")).toBeNull();
  fireEvent.click(
    screen.getByRole("button", { name: "Open details for Parser" }),
  );
  const reopened = await screen.findByTestId("worker-detail");
  await waitFor(() =>
    expect(within(reopened).getByText("parse() reads tokens")).toBeVisible(),
  );
});
