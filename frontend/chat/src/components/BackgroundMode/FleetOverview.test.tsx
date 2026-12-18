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
  messenger.responseHandlers["fleet/steerWorker"] = async (data) =>
    copy(fleet.steerWorker(data.workerId, data.instruction));
  messenger.responseHandlers["fleet/followUpWorker"] = async (data) => ({
    attempt: fleet.followUpWorker(data.workerId, data.instruction).number,
  });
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
            _worker.diff = {
              ref: "diff:worker-1:1",
              runId: _worker.runId,
              workerId: _worker.workerId,
              attempt: 1,
              baseRevision: "a".repeat(40),
              headRevision: "a".repeat(40),
              branch: "continue/fleet/run/worker-1",
              worktreePath: "/tmp/worktree",
              collectedAt: Date.now(),
              files: [
                {
                  path: "hello.txt",
                  status: "untracked",
                  additions: 2,
                  deletions: 0,
                  binary: false,
                },
              ],
              totals: { files: 1, additions: 2, deletions: 0 },
              uncommitted: true,
              commits: 0,
              patchPath: "/tmp/artifacts/worker-1.patch",
              validation: {
                reportedFiles: ["hello.txt"],
                verifiedFiles: ["hello.txt"],
                unverifiedFiles: [],
                unreportedFiles: [],
                verified: true,
              },
            };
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
                artifacts: [
                  { kind: "report", ref: "report-1" },
                  { kind: "diff", ref: "diff:worker-1:1" },
                ],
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

  const changes = within(detail).getByTestId("worker-changes");
  expect(changes).toHaveTextContent("Changes (1 file(s), +2/-0)");
  expect(changes).toHaveTextContent("hello.txt (untracked +2/-0)");
  expect(changes).toHaveTextContent("a".repeat(40));
  expect(changes).toHaveTextContent("yes, kept in the assigned worktree");
  const integration = within(detail).getByTestId("worker-integration");
  expect(integration).toHaveTextContent("Integration: pending");
  expect(integration).toHaveTextContent("main workspace not modified");
  expect(within(integration).getByTestId("integration-prepare")).toBeVisible();
  expect(within(integration).getByTestId("integration-reject")).toBeVisible();
  expect(within(integration).queryByTestId("integration-accept")).toBeNull();

  fireEvent.click(within(detail).getByRole("tab", { name: "Artifacts" }));
  expect(within(detail).getAllByTestId("worker-artifact")[0]).toHaveTextContent(
    "parse() reads tokens",
  );
  expect(within(detail).getAllByTestId("worker-diff").length).toBeGreaterThan(
    0,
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

test("steers a running worker and follows up a completed one", async () => {
  const messenger = new MockIdeMessenger();
  const fleet = new FleetService();
  connect(messenger, fleet);
  const { store } = await renderWithProviders(<SubagentPanel expanded />, {
    mockIdeMessenger: messenger,
  });
  const finishers: (() => void)[] = [];
  await act(async () => {
    fleet.startRun({
      workers: [{ title: "Parser", prompt: "Explain the parser" }],
      parentSessionId: store.getState().session.id,
      signal: new AbortController().signal,
      resourceFor: localGpu,
      runtime: (worker, _signal, telemetry) =>
        new Promise((resolve) => {
          const number = worker.attempts.length;
          finishers.push(() => {
            telemetry.takeSteering();
            resolve({
              state: "completed",
              report: `report ${number}`,
              result: {
                version: 1,
                status: "completed",
                summary: `Summary ${number}`,
                findings: [],
                evidence: [],
                artifacts: [],
                filesChanged: [],
                confidence: 0.5,
              },
            });
          });
        }),
    });
  });
  fireEvent.click(
    await screen.findByRole("button", { name: "Open details for Parser" }),
  );
  const detail = await screen.findByTestId("worker-detail");
  await waitFor(() =>
    expect(within(detail).getByLabelText("Status: running")).toBeVisible(),
  );

  fireEvent.change(within(detail).getByLabelText("Steering instruction"), {
    target: { value: "Focus on errors" },
  });
  fireEvent.click(
    within(detail).getByRole("button", { name: "Send steering" }),
  );
  const steering = await within(detail).findByTestId("worker-steering");
  expect(within(steering).getByText("pending")).toBeVisible();

  await act(async () => finishers[0]());
  await waitFor(() =>
    expect(within(steering).getByText(/^delivered /)).toBeVisible(),
  );
  await waitFor(() =>
    expect(
      within(detail).getByText("Steering delivered: Focus on errors"),
    ).toBeVisible(),
  );
  await waitFor(() =>
    expect(within(detail).getByLabelText("Status: completed")).toBeVisible(),
  );

  fireEvent.change(within(detail).getByLabelText("Follow-up instruction"), {
    target: { value: "Now cover the lexer" },
  });
  fireEvent.click(
    within(detail).getByRole("button", { name: "Send follow-up" }),
  );
  await waitFor(() => expect(finishers).toHaveLength(2));
  const attempts = within(detail).getByTestId("worker-attempts");
  expect(
    within(attempts).getByText(/#2 followUp: Now cover the lexer/),
  ).toBeInTheDocument();
  expect(
    within(attempts).getByText("completed: Summary 1"),
  ).toBeInTheDocument();

  await act(async () => finishers[1]());
  await waitFor(() =>
    expect(
      within(attempts).getByText("completed: Summary 2"),
    ).toBeInTheDocument(),
  );
  expect(
    within(attempts).getByText("completed: Summary 1"),
  ).toBeInTheDocument();
});

test("shows prerequisites and the cancellation they cause", async () => {
  const messenger = new MockIdeMessenger();
  const fleet = new FleetService();
  connect(messenger, fleet);
  const { store } = await renderWithProviders(<SubagentPanel expanded />, {
    mockIdeMessenger: messenger,
  });
  let fail: () => void = () => {};
  await act(async () => {
    fleet.startRun({
      workers: [
        { title: "Design", prompt: "plan" },
        { title: "Impl", prompt: "build", dependsOn: ["Design"] },
      ],
      parentSessionId: store.getState().session.id,
      signal: new AbortController().signal,
      runtime: () =>
        new Promise((resolve) => {
          fail = () => resolve({ state: "failed", report: "no plan" });
        }),
    });
  });
  const row = (title: string) =>
    screen
      .getByText(title)
      .closest("[data-testid=fleet-worker]") as HTMLElement;
  await waitFor(() => expect(row("Design").dataset.state).toBe("running"));
  expect(row("Impl").dataset.state).toBe("queued");
  expect(within(row("Impl")).getByText(/^after Design/)).toBeVisible();

  await act(async () => fail());
  await waitFor(() => expect(row("Impl").dataset.state).toBe("cancelled"));
  expect(
    within(row("Impl")).getByText(
      'Prerequisite not completed: "Design" failed',
    ),
  ).toBeVisible();
});
