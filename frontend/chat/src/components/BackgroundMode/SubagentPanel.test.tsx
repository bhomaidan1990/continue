import type { SubagentCardRecord } from "@continuedev/shared";
import { serializeTool } from "@continuedev/shared/tools";
import { ContinueErrorReason } from "@continuedev/shared/util/errors";
import {
  createNewFileTool,
  delegateTool,
  editFileTool,
  readFileTool,
} from "@continuedev/shared/tools/definitions";
import { act, fireEvent, screen, within } from "@testing-library/react";
import { MockIdeMessenger } from "../../context/MockIdeMessenger";
import { Chat } from "../../pages/gui/Chat";
import { updateConfig } from "../../redux/slices/configSlice";
import { newSession } from "../../redux/slices/sessionSlice";
import { setPermissionMode, setToolPolicy } from "../../redux/slices/uiSlice";
import { callToolById } from "../../redux/thunks/callToolById";
import { streamNormalInput } from "../../redux/thunks/streamNormalInput";
import { addAndSelectChatModel } from "../../util/test/config";
import { renderWithProviders } from "../../util/test/render";
import { SubagentPanel } from "./SubagentPanel";

test("shows owner findings, bounded revision and restored escalation without resuming approval", async () => {
  const messenger = new MockIdeMessenger();
  messenger.responseHandlers["subagent/cards"] = async ({ sessionId } = {}) => [
    {
      id: "owner",
      sessionId,
      title: "Parser",
      role: "worker",
      ownerId: "owner",
      phase: "revision",
      revision: 1,
      status: "cancelled",
      lines: [
        "awaiting_approval read_file",
        "cancelled: interrupted by restart",
      ],
      createdAt: 1,
      updatedAt: 2,
    },
    {
      id: "prior",
      sessionId,
      title: "Lead",
      role: "lead",
      phase: "escalation",
      status: "error",
      lines: ["error: Unresolved after revision: invalid range"],
      createdAt: 1,
      updatedAt: 2,
    },
  ];
  const { store } = await renderWithProviders(<SubagentPanel expanded />, {
    mockIdeMessenger: messenger,
  });
  expect(screen.getByText("Worker: Parser")).toBeVisible();
  expect(screen.getByText(/cancelled \(restored\)/)).toBeVisible();
  expect(screen.getByText(/Revision 1 of 1/)).toBeVisible();
  expect(screen.getByText("Escalation")).toBeVisible();
  expect(
    screen.getByText("Unresolved after revision: invalid range"),
  ).toBeVisible();
  expect(screen.queryByTestId("subagent-approval")).toBeNull();
  const sessionId = store.getState().session.id;
  const reviewer = {
    sessionId,
    subagentId: "reviewer",
    role: "reviewer",
    title: "Review: Lexer",
    ownerId: "lexer",
    status: "running",
  } as const;
  act(() => {
    messenger.mockMessageToWebview("subagent/event", {
      ...reviewer,
      subagentId: "lexer",
      role: "worker",
      title: "Lexer",
      phase: "work",
      revision: 0,
    });
    messenger.mockMessageToWebview("subagent/event", {
      ...reviewer,
      phase: "findings",
      message: "Findings: missing case",
    });
  });
  expect(screen.getByText(/Read-only reviewer: Review: Lexer/)).toBeVisible();
  expect(screen.getByText(/Findings .*Owner: Lexer/)).toBeVisible();
  expect(screen.getByText("Findings: missing case")).toBeVisible();
  act(() => {
    messenger.mockMessageToWebview("subagent/event", {
      ...reviewer,
      phase: "review",
      status: "done",
      revision: 1,
      message: "Review passed",
    });
    messenger.mockMessageToWebview("subagent/event", {
      sessionId,
      subagentId: "lead",
      title: "Lead",
      role: "lead",
      phase: "synthesis",
      status: "done",
      message: "No edits applied. Submit changes for human Review.",
    });
  });
  expect(
    screen.getByText(/Independent review .*Owner: Lexer .*Revision 1 of 1/),
  ).toBeVisible();
  fireEvent.click(screen.getByText("Review passed"));
  expect(screen.getByText(/running: Findings: missing case/)).toBeVisible();
  expect(screen.getByText("Synthesis")).toBeVisible();
  expect(screen.getByText(/^No edits applied/)).toBeVisible();
});

test("merges late history without replacing live completion or reviving approvals", async () => {
  const messenger = new MockIdeMessenger();
  const saved = Promise.withResolvers<SubagentCardRecord[]>();
  messenger.responseHandlers["subagent/cards"] = () => saved.promise;
  const { store } = await renderWithProviders(<SubagentPanel />, {
    mockIdeMessenger: messenger,
  });
  const reviewer = {
    sessionId: store.getState().session.id,
    subagentId: "reviewer",
    title: "Review: Lexer",
    role: "reviewer",
  } as const;
  act(() => {
    messenger.mockMessageToWebview("subagent/event", {
      ...reviewer,
      status: "awaiting_approval",
      toolName: "read_file",
    });
    messenger.mockMessageToWebview("subagent/event", {
      ...reviewer,
      status: "done",
      phase: "review",
      revision: 1,
      message: "Review passed",
    });
  });
  await act(async () => {
    saved.resolve([
      {
        ...reviewer,
        id: reviewer.subagentId,
        status: "awaiting_approval",
        revision: 0,
        phase: "findings",
        lines: [
          "running: Findings: missing case",
          "awaiting_approval read_file",
        ],
        createdAt: 1,
        updatedAt: 2,
      },
    ]);
  });
  const card = screen.getByTestId("subagent-card");
  expect(card).toHaveTextContent("done");
  expect(card).toHaveTextContent("Revision 1 of 1");
  fireEvent.click(screen.getByText("Review passed"));
  expect(card.querySelector("pre")?.textContent).toBe(
    "running: Findings: missing case\nawaiting_approval read_file\ndone: Review passed",
  );
  expect(screen.queryByTestId("subagent-approval")).toBeNull();
});

test("requires a live manual decision and clears a cancelled reviewer prompt", async () => {
  const { store, ideMessenger } = await renderWithProviders(<SubagentPanel />);
  const respond = vi.spyOn(ideMessenger, "respond");
  const request = {
    sessionId: store.getState().session.id,
    subagentId: "reviewer",
    title: "Review: Lexer",
    toolName: "read_file",
    readonly: true,
    args: { filepath: "lexer.ts" },
  };
  act(() => {
    store.dispatch(
      updateConfig({
        ...store.getState().config.config,
        experimental: { enableSubagents: true },
        tools: [serializeTool(readFileTool)],
      }),
    );
    store.dispatch(setPermissionMode("manual"));
  });
  for (const action of ["Reject", "Approve", "Superseded", "Stop"]) {
    await act(async () => {
      ideMessenger.mockMessageToWebview("subagent/event", {
        ...request,
        role: "reviewer",
        status: "awaiting_approval",
      });
      ideMessenger.mockMessageToWebview("subagent/requestApproval", request);
      ideMessenger.mockMessageToWebview("subagent/requestApproval", {
        ...request,
        args: { filepath: "duplicate.ts" },
      });
    });
    const prompt = screen.getByTestId("subagent-approval");
    expect(prompt).toHaveTextContent("lexer.ts");
    respond.mockClear();
    await act(async () => {
      if (action === "Stop" || action === "Superseded") {
        ideMessenger.mockMessageToWebview("subagent/event", {
          ...request,
          status: action === "Stop" ? "cancelled" : "awaiting_approval",
        });
      } else {
        fireEvent.click(within(prompt).getByRole("button", { name: action }));
      }
    });
    expect(respond).toHaveBeenCalledWith(
      "subagent/requestApproval",
      expect.objectContaining({ approved: action === "Approve" }),
      expect.any(String),
    );
    expect(screen.queryByTestId("subagent-approval")).toBeNull();
    expect(screen.queryByText(/lexer.ts/)).toBeNull();
  }

  ideMessenger.responseHandlers["tools/preprocessArgs"] = async () => ({
    errorReason: ContinueErrorReason.Unspecified,
    errorMessage: "Tool is unavailable",
  });
  await act(async () => {
    ideMessenger.mockMessageToWebview("subagent/event", {
      ...request,
      role: "reviewer",
      status: "awaiting_approval",
    });
    ideMessenger.mockMessageToWebview("subagent/requestApproval", request);
  });
  expect(respond).toHaveBeenLastCalledWith(
    "subagent/requestApproval",
    { approved: false, reason: "Tool preprocessing failed" },
    expect.any(String),
  );
  expect(screen.queryByTestId("subagent-approval")).toBeNull();
});

test.each([false, true])(
  "denies a mixed edit when review fails (early approval: %s)",
  async (earlyApproval) => {
    const { store, ideMessenger } = await renderWithProviders(
      <SubagentPanel />,
    );
    const request = vi.spyOn(ideMessenger, "request");
    act(() => {
      addAndSelectChatModel(store, ideMessenger, {
        title: "Mock",
        model: "mock",
        provider: "mock",
        underlyingProviderName: "mock",
        capabilities: { tools: true },
      });
      store.dispatch(
        updateConfig({
          ...store.getState().config.config,
          experimental: { enableSubagents: true },
          tools: [serializeTool(delegateTool), serializeTool(editFileTool)],
        }),
      );
      store.dispatch(
        setToolPolicy({
          toolName: "delegate",
          policy: "allowedWithoutPermission",
        }),
      );
      store.dispatch(
        newSession({
          sessionId: "mixed",
          title: "Mixed",
          workspaceDirectory: "/w",
          history: [
            {
              message: { role: "user", content: "Delegate" },
              contextItems: [],
            },
          ],
        }),
      );
    });
    ideMessenger.chatResponse = [
      {
        role: "assistant",
        content: "",
        toolCalls: [
          {
            id: "early",
            function: {
              name: "edit_existing_file",
              arguments: '{"filepath":"a.ts","changes":"premature"}',
            },
          },
          {
            id: "delegate",
            function: { name: "delegate", arguments: '{"prompt":"Check"}' },
          },
        ],
      },
    ];
    ideMessenger.responseHandlers["tools/preprocessArgs"] = async ({
      toolName,
    }) => {
      if (earlyApproval && toolName === "edit_existing_file") {
        await store.dispatch(callToolById({ toolCallId: "early" })).unwrap();
      }
      return {};
    };
    ideMessenger.responseHandlers["tools/call"] = async () => {
      ideMessenger.setChatResponseText("Escalating unresolved findings");
      return {
        contextItems: [
          {
            name: "Subagent reports",
            description: "0/1 passed",
            content: "Unresolved after revision",
          },
        ],
      };
    };
    await act(async () => {
      await store.dispatch(streamNormalInput({})).unwrap();
      await store.dispatch(callToolById({ toolCallId: "early" })).unwrap();
    });
    expect(request).toHaveBeenCalledWith(
      "tools/call",
      expect.objectContaining({
        toolCall: expect.objectContaining({ id: "delegate" }),
      }),
    );
    expect(request).not.toHaveBeenCalledWith("applyToFile", expect.anything());
    expect(store.getState().ui.permissionAuditLog).toContainEqual(
      expect.objectContaining({
        toolName: "edit_existing_file",
        outcome: "denied",
      }),
    );
    expect(store.getState().session.history.at(-1)?.message.content).toBe(
      "Escalating unresolved findings",
    );
  },
);

afterEach(() => vi.unstubAllGlobals());

test("routes the lead's edit to human Review even with always-allow enabled", async () => {
  vi.stubGlobal("isDesktopShell", true);
  const { store, ideMessenger } = await renderWithProviders(<Chat />);
  const post = vi.spyOn(ideMessenger, "post");
  const request = vi.spyOn(ideMessenger, "request");
  const stream = vi.spyOn(ideMessenger, "llmStreamChat");
  const toolCall = {
    id: "delegate-1",
    type: "function" as const,
    function: { name: "delegate", arguments: "{}" },
  };
  act(() => {
    addAndSelectChatModel(store, ideMessenger, {
      title: "Mock",
      model: "mock",
      provider: "mock",
      underlyingProviderName: "mock",
      capabilities: { tools: true },
    });
    store.dispatch(
      updateConfig({
        ...store.getState().config.config,
        experimental: { enableSubagents: true },
        tools: [
          delegateTool,
          editFileTool,
          createNewFileTool,
          readFileTool,
        ].map((tool) => serializeTool(tool)),
      }),
    );
    store.dispatch(
      setToolPolicy({
        toolName: "edit_existing_file",
        policy: "allowedWithoutPermission",
      }),
    );
    store.dispatch(
      newSession({
        sessionId: "delegated",
        title: "Test",
        workspaceDirectory: "/w",
        history: [
          { message: { role: "user", content: "Delegate" }, contextItems: [] },
          {
            message: { role: "assistant", content: "", toolCalls: [toolCall] },
            contextItems: [],
            toolCallStates: [
              {
                toolCall,
                toolCallId: toolCall.id,
                status: "done",
                parsedArgs: {},
              },
            ],
          },
          {
            message: {
              role: "tool",
              toolCallId: toolCall.id,
              content: "Review passed",
            },
            contextItems: [],
          },
        ],
      }),
    );
  });
  fireEvent.click(screen.getByRole("button", { name: "Agents" }));
  ideMessenger.chatResponse = [
    {
      role: "assistant",
      content: "",
      toolCalls: [
        {
          id: "edit-1",
          function: {
            name: "edit_existing_file",
            arguments: JSON.stringify({ filepath: "lexer.ts", changes: "fix" }),
          },
        },
        {
          id: "create-1",
          function: {
            name: "create_new_file",
            arguments: JSON.stringify({
              filepath: "new.ts",
              contents: "direct",
            }),
          },
        },
      ],
    },
  ];
  await act(async () => {
    await store.dispatch(streamNormalInput({})).unwrap();
  });
  const tools = stream.mock.calls[0][0].completionOptions?.tools?.map(
    (tool) => tool.function.name,
  );
  expect(tools).toContain("read_file");
  expect(tools).not.toContain("create_new_file");
  expect(request).not.toHaveBeenCalledWith("tools/call", expect.anything());
  expect(store.getState().ui.permissionAuditLog).toContainEqual(
    expect.objectContaining({ toolName: "create_new_file", outcome: "denied" }),
  );
  const apply = request.mock.calls.find(
    ([name]) => name === "applyToFile",
  )?.[1];
  expect(apply).toMatchObject({ toolCallId: "edit-1" });
  act(() =>
    ideMessenger.mockMessageToWebview("updateApplyState", {
      streamId: apply.streamId,
      toolCallId: "edit-1",
      filepath: "lexer.ts",
      status: "done",
      originalFileContent: "before",
      fileContent: "fix",
    }),
  );
  expect(post).not.toHaveBeenCalledWith("acceptDiff", expect.anything());
  fireEvent.click(
    screen.getByRole("button", { name: "Review 1 pending file" }),
  );
  const review = within(screen.getByTestId("changes-panel"));
  expect(review.getByText("fix")).toBeVisible();
  fireEvent.click(review.getByRole("button", { name: "Accept" }));
  expect(post).toHaveBeenCalledWith(
    "acceptDiff",
    expect.objectContaining({ streamId: apply.streamId }),
  );
});

test("prompts for an implementer write and denies a researcher write (#109)", async () => {
  const { store, ideMessenger } = await renderWithProviders(<SubagentPanel />);
  const respond = vi.spyOn(ideMessenger, "respond");
  act(() => {
    store.dispatch(
      updateConfig({
        ...store.getState().config.config,
        experimental: { enableSubagents: true },
        tools: [serializeTool(createNewFileTool)],
      }),
    );
    store.dispatch(setPermissionMode("manual"));
  });
  const base = {
    sessionId: store.getState().session.id,
    subagentId: "impl",
    title: "impl",
    toolName: "create_new_file",
    readonly: false,
    args: { filepath: "hello.txt", contents: "hello" },
  };
  // Researcher write: denied without a prompt.
  await act(async () => {
    ideMessenger.mockMessageToWebview("subagent/event", {
      ...base,
      role: "worker",
      status: "awaiting_approval",
    });
    ideMessenger.mockMessageToWebview("subagent/requestApproval", {
      ...base,
      profile: "researcher",
    });
  });
  expect(screen.queryByTestId("subagent-approval")).toBeNull();
  expect(respond).toHaveBeenCalledWith(
    "subagent/requestApproval",
    expect.objectContaining({ approved: false }),
    expect.any(String),
  );
  respond.mockClear();
  // Implementer write: manual prompt naming the profile, Approve resolves.
  await act(async () => {
    ideMessenger.mockMessageToWebview("subagent/event", {
      ...base,
      role: "worker",
      status: "awaiting_approval",
    });
    ideMessenger.mockMessageToWebview("subagent/requestApproval", {
      ...base,
      profile: "implementer",
    });
  });
  const prompt = screen.getByTestId("subagent-approval");
  expect(prompt).toHaveTextContent("implementer profile");
  expect(prompt).toHaveTextContent("hello.txt");
  await act(async () => {
    fireEvent.click(within(prompt).getByRole("button", { name: "Approve" }));
  });
  expect(respond).toHaveBeenCalledWith(
    "subagent/requestApproval",
    expect.objectContaining({ approved: true }),
    expect.any(String),
  );
});
