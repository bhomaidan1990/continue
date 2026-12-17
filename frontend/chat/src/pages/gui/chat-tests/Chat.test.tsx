import { act, fireEvent, screen, within } from "@testing-library/react";
import { Route, Routes } from "react-router-dom";
import { vi } from "vitest";
import { HistoryTableRow } from "../../../components/History/HistoryTableRow";
import { MockIdeMessenger } from "../../../context/MockIdeMessenger";
import { updateConfig } from "../../../redux/slices/configSlice";
import {
  abortStream,
  newSession,
  setMode,
} from "../../../redux/slices/sessionSlice";
import { streamNormalInput } from "../../../redux/thunks/streamNormalInput";
import { addAndSelectMockLlm } from "../../../util/test/config";
import { renderWithProviders } from "../../../util/test/render";
import {
  getElementByTestId,
  getElementByText,
  getMainEditor,
  sendInputWithMockedResponse,
} from "../../../util/test/utils";
import { Chat } from "../Chat";

test("should render input box", async () => {
  await renderWithProviders(<Chat />);
  await getElementByTestId("continue-input-box-main-editor-input");
});

describe("desktop task views", () => {
  beforeEach(() => {
    vi.stubGlobal("isDesktopShell", true);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test("renders a review with tables, math and an actionable code block", async () => {
    const { store, ideMessenger, container } = await renderWithProviders(
      <Chat />,
    );
    act(() => addAndSelectMockLlm(store, ideMessenger));
    await sendInputWithMockedResponse(ideMessenger, "Review calc.py", [
      {
        role: "assistant",
        content:
          "| File | Line |\n|:---|---:|\n| calc.py | 2 |\n\n$$x^2$$\n\n```python calc.py\nreturn a + b\n```",
      },
    ]);
    expect(await screen.findByRole("cell", { name: "2" })).toHaveStyle({
      textAlign: "right",
    });
    expect(container.querySelector(".katex")).toBeInTheDocument();
    expect(
      container.querySelector("pre code.language-python"),
    ).toHaveTextContent("return a + b");
    expect(screen.getAllByText("calc.py").length).toBeGreaterThan(1);
  });

  test("shows the last compiled request and keeps the composer mounted", async () => {
    const { store, ideMessenger } = await renderWithProviders(<Chat />);
    const composer = screen.getByTestId("continue-input-box-main-editor-input");
    expect(screen.queryByTestId("changes-panel")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Review" }));
    expect(screen.getByTestId("changes-panel")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Context" }));
    expect(screen.getByText("Context X-Ray")).toBeVisible();
    act(() => addAndSelectMockLlm(store, ideMessenger));
    ideMessenger.responses["llm/compileChat"] = {
      compiledChatMessages: [{ role: "user", content: "Test context" }],
      didPrune: true,
      contextPercentage: 0.2,
      breakdown: {
        categories: {
          system: 30,
          user: 50,
          summary: 0,
          assistant: 0,
          thinking: 0,
          toolOutputs: 20,
          toolDefinitions: 0,
          other: 0,
        },
        totalTokens: 100,
        availableTokens: 500,
        contextPercentage: 0.2,
        prunedTokens: 24,
        summarizedToolOutputs: 1,
      },
    };
    await sendInputWithMockedResponse(ideMessenger, "Test context", [
      { role: "assistant", content: "Response" },
    ]);
    expect(screen.getByRole("button", { name: "Task" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    fireEvent.click(screen.getByRole("button", { name: "Context" }));
    expect(screen.getByText(/Included in the last request/)).toBeVisible();
    expect(screen.getByText(/400 tokens remaining/)).toBeVisible();
    expect(screen.getByText(/24 tokens dropped/)).toBeVisible();
    expect(screen.getByText(/1 older tool output summarized/)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Agents" }));
    expect(screen.getByText(/Subagents are disabled/)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Task" }));
    expect(screen.getByTestId("continue-input-box-main-editor-input")).toBe(
      composer,
    );
    act(() => {
      store.dispatch(newSession());
    });
    fireEvent.click(screen.getByRole("button", { name: "Context" }));
    expect(screen.getByText(/No request breakdown/)).toBeVisible();
  });

  test.each(["switch", "abort"])(
    "ignores a late compilation after %s",
    async (operation) => {
      const { store, ideMessenger } = await renderWithProviders(<Chat />);
      const request = vi.spyOn(ideMessenger, "request");
      const stream = vi.spyOn(ideMessenger, "llmStreamChat");
      await act(async () => {
        addAndSelectMockLlm(store, ideMessenger);
        store.dispatch(
          newSession({
            sessionId: "before",
            title: "Before",
            workspaceDirectory: "/w",
            history: [
              {
                message: { role: "user", content: "Old session" },
                contextItems: [],
              },
            ],
          }),
        );
        const pending = store.dispatch(streamNormalInput({}));
        expect(request).toHaveBeenCalledWith(
          "llm/compileChat",
          expect.anything(),
        );
        store.dispatch(operation === "switch" ? newSession() : abortStream());
        await pending.unwrap();
      });
      expect(store.getState().session.contextPercentage).toBeUndefined();
      expect(stream).not.toHaveBeenCalled();
    },
  );

  test("reviews only actionable files, advances after settlement and opens the editor", async () => {
    const { ideMessenger, store } = await renderWithProviders(<Chat />);
    const editor = await getMainEditor();
    act(() => editor.view.dom.focus());
    const post = vi.spyOn(ideMessenger, "post");
    const first = {
      streamId: "first",
      filepath: "z.ts",
      txId: "tx1",
      workspaceId: "w",
      engineGeneration: 2,
    };
    act(() => {
      ideMessenger.mockMessageToWebview("updateApplyState", {
        streamId: "waiting",
        filepath: "a.ts",
        status: "streaming",
      });
      ideMessenger.mockMessageToWebview("updateApplyState", {
        streamId: "first",
        status: "not-started",
      });
      ideMessenger.mockMessageToWebview("updateApplyState", {
        ...first,
        status: "done",
        originalFileContent: "before",
        fileContent: "after",
      });
      ideMessenger.mockMessageToWebview("updateApplyState", {
        streamId: "second",
        filepath: "b.ts",
        status: "done",
      });
    });
    const review = within(screen.getByTestId("changes-panel"));
    expect(editor.view.dom).toHaveFocus();
    expect(screen.getByRole("button", { name: "Review 2" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(review.getByText("after")).toBeVisible();
    fireEvent.click(review.getByRole("button", { name: "Open in editor" }));
    expect(post).toHaveBeenCalledWith("showFile", {
      filepath: first.filepath,
      txId: first.txId,
    });
    fireEvent.click(review.getByRole("button", { name: "Accept" }));
    expect(post).toHaveBeenCalledWith("acceptDiff", first);
    act(() => {
      ideMessenger.mockMessageToWebview("updateApplyState", {
        ...first,
        status: "closed",
        txOutcome: "applied",
      });
    });
    expect(review.getByRole("tab", { selected: true })).toHaveTextContent(
      "b.ts",
    );
    fireEvent.click(review.getByRole("button", { name: "Reject" }));
    expect(post).toHaveBeenCalledWith(
      "rejectDiff",
      expect.objectContaining({ streamId: "second" }),
    );
    act(() => {
      store.dispatch(newSession());
      ideMessenger.mockMessageToWebview("updateApplyState", {
        streamId: "second",
        filepath: "b.ts",
        status: "closed",
        txOutcome: "rejected",
      });
    });
    expect(store.getState().session.codeBlockApplyStates.states).toHaveLength(
      0,
    );
    expect(screen.getByRole("button", { name: "Task" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });

  test("restores the saved draft after New chat and History remount the editor", async () => {
    const session = {
      sessionId: "draft",
      title: "Earlier chat",
      workspaceDirectory: "/w",
      history: [
        {
          message: { role: "user" as const, content: "Earlier message" },
          contextItems: [],
        },
      ],
    };
    const { store, ideMessenger } = await renderWithProviders(
      <Routes>
        <Route path="/" element={<Chat />} />
        <Route
          path="/history"
          element={
            <table>
              <tbody>
                <HistoryTableRow
                  sessionMetadata={{ ...session, dateCreated: "1" }}
                  index={0}
                />
              </tbody>
            </table>
          }
        />
      </Routes>,
    );
    ideMessenger.responseHandlers["history/save"] = async (saved) => {
      ideMessenger.responses["history/load"] = saved;
    };
    await act(async () => {
      store.dispatch(newSession(session));
    });
    const editor = await getMainEditor();
    act(() => {
      editor.commands.insertContent("Original draft");
      editor.commands.insertContent(" plus sample");
    });
    const draft = editor.getJSON();
    await act(async () => {
      screen.getByTestId("chat-header-new").click();
    });
    expect(editor.getText()).toBe("");
    expect(ideMessenger.responses["history/load"]?.composerState).toEqual(
      draft,
    );
    fireEvent.click(screen.getByTestId("chat-header-history"));
    await act(async () => {
      screen.getByTestId("history-row-0").click();
    });
    expect(store.getState().session.id).toBe(session.sessionId);
    expect((await getMainEditor()).getJSON()).toEqual(draft);
    expect(store.getState().session.composerDraft).toEqual(draft);
  });

  test("scopes desktop reviews and stale editor clicks to the active chat", async () => {
    const { store, ideMessenger } = await renderWithProviders(<Chat />);
    const post = vi.spyOn(ideMessenger, "post");
    const request = vi.spyOn(ideMessenger, "request");
    const sessionId = store.getState().session.id;
    const edit = {
      sessionId,
      workspaceId: "w",
      streamId: "s",
      txId: "tx",
      filepath: "unit.py",
      status: "done" as const,
    };
    act(() => ideMessenger.mockMessageToWebview("updateApplyState", edit));
    expect(post).toHaveBeenCalledWith("desktop/reviewState", {
      sessionId,
      txIds: ["tx"],
    });
    await act(async () => {
      screen.getByTestId("chat-header-new").click();
    });
    expect(request).toHaveBeenCalledWith(
      "history/save",
      expect.objectContaining({ sessionId }),
    );
    expect(store.getState().session.id).not.toBe(sessionId);
    expect(post).toHaveBeenCalledWith("desktop/reviewState", {
      sessionId: store.getState().session.id,
      txIds: [],
    });
    const click = { sessionId, txId: "tx", workspaceId: "w", accept: true };
    act(() => {
      ideMessenger.mockMessageToWebview("desktop/settleReview", click);
      ideMessenger.mockMessageToWebview("updateApplyState", {
        ...edit,
        txId: "replay",
        restored: true,
      });
    });
    expect(post).not.toHaveBeenCalledWith("acceptDiff", expect.anything());
    expect(store.getState().session.codeBlockApplyStates.states).toEqual([]);
    act(() => {
      store.dispatch(
        newSession({
          sessionId,
          title: "Original",
          workspaceDirectory: "/w",
          history: [],
        }),
      );
    });
    expect(post).toHaveBeenCalledWith("desktop/reviewState", {
      sessionId,
      txIds: ["tx", "replay"],
    });
    act(() => ideMessenger.mockMessageToWebview("desktop/settleReview", click));
    expect(post).toHaveBeenCalledWith(
      "acceptDiff",
      expect.objectContaining({ txId: "tx", workspaceId: "w" }),
    );
    post.mockClear();
    act(() => {
      ideMessenger.mockMessageToWebview("updateApplyState", {
        ...edit,
        status: "closed",
      });
      ideMessenger.mockMessageToWebview("desktop/settleReview", click);
    });
    expect(post).not.toHaveBeenCalledWith("acceptDiff", expect.anything());
  });

  test("offers review without interrupting an unsent draft", async () => {
    const { store, ideMessenger } = await renderWithProviders(<Chat />);
    const editor = await getMainEditor();
    const post = vi.spyOn(ideMessenger, "post");
    await act(async () => {
      addAndSelectMockLlm(store, ideMessenger);
      editor.commands.insertContent("My draft");
    });
    act(() => {
      for (const streamId of ["one", "two"]) {
        ideMessenger.mockMessageToWebview("updateApplyState", {
          streamId,
          filepath: "a.ts",
          status: "done",
          kind: "create",
        });
      }
    });
    expect(screen.queryByTestId("changes-panel")).toBeNull();
    fireEvent.click(
      screen.getByRole("button", { name: "Review 1 pending file" }),
    );
    expect(screen.getByTestId("changes-panel")).toBeVisible();
    fireEvent.click(screen.getByTestId("submit-input-button"));
    expect(post).not.toHaveBeenCalledWith("rejectDiff", expect.anything());
    expect(editor.getText()).toBe("My draft");
    fireEvent.click(screen.getByRole("button", { name: "Reject all" }));
    for (const streamId of ["one", "two"]) {
      expect(post).toHaveBeenCalledWith(
        "rejectDiff",
        expect.objectContaining({ streamId }),
      );
      act(() =>
        ideMessenger.mockMessageToWebview("updateApplyState", {
          streamId,
          status: "closed",
          txOutcome: "rejected",
        }),
      );
    }
    expect(screen.getByRole("button", { name: "Review" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Open in editor" })).toBeNull();
  });

  test("enables delegation, switches mode and inserts a sample without sending", async () => {
    const { ideMessenger, store } = await renderWithProviders(<Chat />);
    const post = vi.spyOn(ideMessenger, "post");
    const editor = await getMainEditor();
    act(() => {
      addAndSelectMockLlm(store, ideMessenger);
      store.dispatch(setMode("chat"));
      editor.commands.insertContent("Do not overwrite");
    });
    fireEvent.click(screen.getByRole("button", { name: "Agents" }));
    fireEvent.click(screen.getByRole("button", { name: "Enable subagents" }));
    expect(post).toHaveBeenCalledWith("config/updateSharedConfig", {
      enableSubagents: true,
    });
    act(() => {
      const config = store.getState().config.config;
      store.dispatch(
        updateConfig({
          ...config,
          experimental: { ...config.experimental, enableSubagents: true },
          tools: [
            {
              type: "function",
              function: { name: "delegate" },
              displayTitle: "Delegate",
              readonly: false,
              group: "Built-In",
            },
          ],
        }),
      );
    });
    fireEvent.click(
      screen.getByRole("button", { name: "Switch to Agent mode" }),
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Insert sample delegation" }),
    );
    expect(editor.getText()).toMatch(
      /Do not overwrite\s+Use the delegate tool/,
    );
    expect(store.getState().session.history).toHaveLength(0);
  });

  test("isolates restored and live delegated work by session", async () => {
    const messenger = new MockIdeMessenger();
    const cards = vi.fn(async () =>
      ["one", "two"].map((id) => ({
        id,
        sessionId: id,
        title: `Saved ${id}`,
        status: "done" as const,
        lines: [],
        createdAt: 1,
        updatedAt: 1,
      })),
    );
    messenger.responseHandlers["subagent/cards"] = cards;
    const { store } = await renderWithProviders(<Chat />, {
      mockIdeMessenger: messenger,
    });
    const firstSession = {
      sessionId: "one",
      title: "First",
      workspaceDirectory: "/w",
      history: [
        {
          message: { role: "assistant" as const, content: "Checking" },
          contextItems: [],
          toolCallStates: [
            {
              toolCallId: "call",
              toolCall: {
                type: "function" as const,
                id: "call",
                function: { name: "delegate", arguments: "{}" },
              },
              status: "calling" as const,
              parsedArgs: {},
            },
          ],
        },
      ],
    };
    await act(async () => {
      store.dispatch(newSession(firstSession));
    });
    fireEvent.click(screen.getByRole("button", { name: "Agents" }));
    expect(cards).toHaveBeenCalledWith({ sessionId: "one" });
    expect(screen.getByText(/Saved one/)).toBeVisible();
    expect(screen.queryByText(/Saved two/)).toBeNull();
    const event = {
      subagentId: "live",
      parentToolCallId: "call",
      title: "Live task",
      status: "running" as const,
    };
    act(() => messenger.mockMessageToWebview("subagent/event", event));
    expect(screen.getByText(/1 running/)).toBeVisible();
    await act(async () => {
      store.dispatch(
        newSession({ ...firstSession, sessionId: "two", history: [] }),
      );
    });
    act(() => messenger.mockMessageToWebview("subagent/event", event));
    fireEvent.click(screen.getByRole("button", { name: "Agents" }));
    expect(screen.queryByText(/Live task|Saved one/)).toBeNull();
    expect(screen.getByText(/Saved two/)).toBeVisible();
  });
});

test("should be able to toggle modes", async () => {
  await renderWithProviders(<Chat />);
  await getElementByText("Agent");

  // Simulate cmd+. keyboard shortcut to toggle modes
  act(() => {
    document.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: ".",
        metaKey: true, // cmd key on Mac
      }),
    );
  });

  // Check that it switched to Chat mode
  await getElementByText("Chat");

  act(() => {
    document.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: ".",
        metaKey: true, // cmd key on Mac
      }),
    );
  });

  // Check that it switched to Plan mode
  await getElementByText("Plan");

  act(() => {
    document.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: ".",
        metaKey: true, // cmd key on Mac
      }),
    );
  });

  await getElementByText("Agent");
});

test("should send a message and receive a response", async () => {
  const { ideMessenger, store } = await renderWithProviders(<Chat />);

  // First add and select the mock LLM
  await act(async () => {
    addAndSelectMockLlm(store, ideMessenger);
  });

  const CONTENT = "Expected response";
  const INPUT = "User input";

  await sendInputWithMockedResponse(ideMessenger, INPUT, [
    { role: "assistant", content: CONTENT },
  ]);

  await getElementByText(CONTENT);
});
