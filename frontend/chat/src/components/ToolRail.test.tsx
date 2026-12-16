import { act, fireEvent, render, screen } from "@testing-library/react";
import { BuiltInToolNames } from "@continuedev/shared/tools/builtIn";
import {
  runTerminalCommandTool,
  searchWebTool,
  takeScreenshotTool,
} from "@continuedev/shared/tools/definitions";
import { Provider } from "react-redux";
import { describe, expect, it } from "vitest";
import { IdeMessengerContext } from "../context/IdeMessenger";
import { RootState } from "../redux/store";
import { createMockStore, getEmptyRootState } from "../util/test/mockStore";
import { ToolRail } from "./ToolRail";

function server(name: string, status = "connected") {
  return {
    id: `id-${name}`,
    name,
    status,
    errors: [],
    infos: [],
    isProtectedResource: false,
    prompts: [],
    tools: [],
    resources: [],
    resourceTemplates: [],
  };
}

function setup({
  mode = "agent",
  reasoning = true,
  images = true,
  isInEdit = false,
  servers = [
    server("GitHub"),
    server("Atlassian", "error"),
    server("Slack"),
    server("Linear"),
  ],
}: {
  mode?: string;
  reasoning?: boolean;
  images?: boolean;
  isInEdit?: boolean;
  servers?: ReturnType<typeof server>[];
} = {}) {
  const empty = getEmptyRootState();
  const { mockIdeMessenger, ...store } = createMockStore({
    config: {
      ...empty.config,
      config: {
        ...empty.config.config,
        tools: [searchWebTool, takeScreenshotTool, runTerminalCommandTool],
        mcpServerStatuses: servers as any,
        selectedModelByRole: {
          ...empty.config.config.selectedModelByRole,
          chat: {
            title: "Local model",
            provider: "ollama",
            model: "qwen3",
            underlyingProviderName: "ollama",
            completionOptions: { reasoning },
            capabilities: { uploadImage: images },
          } as any,
        },
      },
    },
    session: { ...empty.session, mode: mode as any, isInEdit },
  });
  render(
    <Provider store={store}>
      <IdeMessengerContext.Provider value={mockIdeMessenger}>
        <ToolRail />
      </IdeMessengerContext.Provider>
    </Provider>,
  );
  return store;
}

const button = (testId: string) => screen.getByTestId(testId);

describe("ToolRail", () => {
  it("shows Think, Web, Screen, Shell and the first three MCP servers", () => {
    setup();
    for (const id of [
      "tool-rail-thinking",
      `tool-rail-${BuiltInToolNames.SearchWeb}`,
      `tool-rail-${BuiltInToolNames.TakeScreenshot}`,
      `tool-rail-${BuiltInToolNames.RunTerminalCommand}`,
      "tool-rail-mcp-GitHub",
      "tool-rail-mcp-Atlassian",
      "tool-rail-mcp-Slack",
    ]) {
      expect(button(id)).toBeInTheDocument();
    }
    expect(screen.queryByTestId("tool-rail-mcp-Linear")).toBeNull();
    expect(button("tool-rail-more")).toHaveTextContent("+1");
  });

  it("toggles model reasoning with the Think button", () => {
    const store = setup();
    const think = button("tool-rail-thinking");
    const before = !!(store.getState() as RootState).session
      .hasReasoningEnabled;

    fireEvent.click(think);
    expect((store.getState() as RootState).session.hasReasoningEnabled).toBe(
      !before,
    );
    expect(
      (store.getState() as RootState).ui.reasoningSettings["Local model"],
    ).toBe(!before);
    expect(think).toHaveAttribute("aria-pressed", String(!before));

    fireEvent.click(think);
    expect((store.getState() as RootState).session.hasReasoningEnabled).toBe(
      before,
    );
  });

  it.each([
    [BuiltInToolNames.SearchWeb, "allowedWithoutPermission"],
    [BuiltInToolNames.TakeScreenshot, "allowedWithPermission"],
    [BuiltInToolNames.RunTerminalCommand, "allowedWithPermission"],
  ])(
    "turns %s off and back on to its default policy",
    (toolName, defaultPolicy) => {
      const store = setup();
      const toggle = button(`tool-rail-${toolName}`);
      expect(toggle).toHaveAttribute("aria-pressed", "true");

      fireEvent.click(toggle);
      expect((store.getState() as RootState).ui.toolSettings[toolName]).toBe(
        "disabled",
      );
      expect(toggle).toHaveAttribute("aria-pressed", "false");

      fireEvent.click(toggle);
      expect((store.getState() as RootState).ui.toolSettings[toolName]).toBe(
        defaultPolicy,
      );
      expect(toggle).toHaveAttribute("aria-pressed", "true");
    },
  );

  it("disables Screen with a hint when the model is text-only", () => {
    const store = setup({ images: false });
    const screenButton = button(`tool-rail-${BuiltInToolNames.TakeScreenshot}`);
    expect(screenButton).toHaveAttribute("aria-disabled", "true");
    expect(screenButton).toHaveAttribute("aria-pressed", "false");
    expect(screenButton.getAttribute("aria-label")).toContain(
      "Local model is text-only",
    );

    fireEvent.click(screenButton);
    expect(
      (store.getState() as RootState).ui.toolSettings[
        BuiltInToolNames.TakeScreenshot
      ],
    ).toBeUndefined();
  });

  it("excludes and re-includes an MCP server's tools", () => {
    const store = setup();
    const github = button("tool-rail-mcp-GitHub");

    fireEvent.click(github);
    expect((store.getState() as RootState).ui.toolGroupSettings.GitHub).toBe(
      "exclude",
    );
    expect(github).toHaveAttribute("aria-pressed", "false");

    fireEvent.click(github);
    expect((store.getState() as RootState).ui.toolGroupSettings.GitHub).toBe(
      "include",
    );
  });

  it("marks a server that failed to connect", () => {
    setup();
    expect(button("tool-rail-mcp-Atlassian-warning")).toBeInTheDocument();
    expect(screen.queryByTestId("tool-rail-mcp-GitHub-warning")).toBeNull();
  });

  it("opens the overflow menu with the remaining servers", async () => {
    const store = setup();
    await act(async () => {
      fireEvent.click(button("tool-rail-more"));
    });
    const linear = await screen.findByTestId("tool-rail-mcp-Linear");
    fireEvent.click(linear);
    expect((store.getState() as RootState).ui.toolGroupSettings.Linear).toBe(
      "exclude",
    );
  });

  it("hides disabled MCP servers", () => {
    setup({ servers: [server("GitHub"), server("Off", "disabled")] });
    expect(screen.queryByTestId("tool-rail-mcp-Off")).toBeNull();
    expect(screen.queryByTestId("tool-rail-more")).toBeNull();
  });

  it("shows only Think in Chat mode, where tools are off", () => {
    setup({ mode: "chat" });
    expect(button("tool-rail-thinking")).toBeInTheDocument();
    expect(
      screen.queryByTestId(`tool-rail-${BuiltInToolNames.SearchWeb}`),
    ).toBeNull();
    expect(screen.queryByTestId("tool-rail-mcp-GitHub")).toBeNull();
  });

  it("hides tool buttons while editing", () => {
    setup({ isInEdit: true });
    expect(
      screen.queryByTestId(`tool-rail-${BuiltInToolNames.RunTerminalCommand}`),
    ).toBeNull();
  });

  it("renders nothing when there is nothing to toggle", () => {
    setup({ mode: "chat", reasoning: false });
    expect(screen.queryByTestId("tool-rail")).toBeNull();
  });
});
