import { ChatHistoryItem, ToolCallState } from "@continuedev/shared";
import { fireEvent, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { MockIdeMessenger } from "../context/MockIdeMessenger";
import { renderWithProviders } from "../util/test/render";
import { describeActivity } from "./AgentActivityBar";
import ThinkingBlockPeek from "./mainInput/belowMainInput/ThinkingBlockPeek";
import { UnifiedTerminalCommand } from "./UnifiedTerminal/UnifiedTerminal";

function toolCall(id: string, status: ToolCallState["status"]): ToolCallState {
  return {
    toolCallId: id,
    toolCall: {
      id,
      type: "function",
      function: { name: "run_terminal_command", arguments: "{}" },
    },
    status,
    parsedArgs: {},
    startedAt: status === "calling" ? Date.now() - 3000 : undefined,
  };
}

describe("agent working view", () => {
  it("terminal Stop kills the running command", async () => {
    const messenger = new MockIdeMessenger();
    messenger.responses["process/killTerminalProcess"] = undefined;
    const request = vi.spyOn(messenger, "request");
    await renderWithProviders(
      <UnifiedTerminalCommand
        command="npm install"
        output="added 1 package"
        status="running"
        toolCallState={toolCall("t1", "calling")}
        toolCallId="t1"
      />,
      { mockIdeMessenger: messenger },
    );
    expect(screen.getByTestId("tool-call-meta").textContent).toMatch(
      /^\d+\.\ds$/,
    );
    fireEvent.click(screen.getByTestId("terminal-stop"));
    expect(request).toHaveBeenCalledWith("process/killTerminalProcess", {
      toolCallId: "t1",
    });
  });

  it("shows streaming thinking text while in progress", async () => {
    await renderWithProviders(
      <ThinkingBlockPeek
        content="Checking the lockfile for the deprecated packages"
        index={0}
        prevItem={null}
        inProgress
      />,
    );
    expect(screen.getByTestId("thinking-live").textContent).toContain(
      "deprecated packages",
    );
  });

  it("reports the current step out of the tool calls so far", () => {
    const history = [
      { message: { role: "user", content: "go" }, contextItems: [] },
      {
        message: { role: "assistant", content: "" },
        contextItems: [],
        toolCallStates: [
          toolCall("a", "done"),
          toolCall("b", "done"),
          toolCall("c", "calling"),
        ],
      },
    ] as unknown as ChatHistoryItem[];
    const activity = describeActivity(history, new Map());
    expect(activity.total).toBe(3);
    expect(activity.finished).toBe(2);
    expect(activity.label).toBe("running run terminal command");
  });
});
