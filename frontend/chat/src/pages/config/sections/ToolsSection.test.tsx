import type { ManagedMcpServer } from "@continuedev/shared";
import { screen } from "@testing-library/dom";
import { useSearchParams } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import { MockIdeMessenger } from "../../../context/MockIdeMessenger";
import { renderWithProviders } from "../../../util/test/render";
import { ToolsSection } from "./ToolsSection";
import { McpSection } from "./McpSection";

function Settings() {
  const [params] = useSearchParams();
  return params.get("tab") === "mcp" ? <McpSection /> : <ToolsSection />;
}

const echo: ManagedMcpServer = {
  id: "ws-echo",
  name: "echo",
  origin: "workspace-mcp-json",
  sourceFile: "file:///ws/.mcp.json",
  fingerprint: "reviewed-echo",
  status: "untrusted",
  trust: "untrusted",
  enabled: false,
  editable: true,
  transport: "stdio",
  command: "node",
  args: ["echo.mjs"],
  tools: [],
  prompts: [],
  resources: [],
  errors: [],
  infos: [],
  isProtectedResource: false,
};

describe("ToolsSection MCP servers", () => {
  it("shows untrusted manager servers instead of a false empty state", async () => {
    const mockIdeMessenger = new MockIdeMessenger();
    mockIdeMessenger.responses["mcp/listServers"] = [echo];
    await renderWithProviders(<ToolsSection />, { mockIdeMessenger });
    expect(
      await screen.findByTestId("tools-untrusted-mcp-echo"),
    ).toBeInTheDocument();
    expect(screen.getByText(/Awaiting trust/)).toBeInTheDocument();
    expect(
      screen.queryByText(/No MCP servers configured/),
    ).not.toBeInTheDocument();
  });

  it("opens an unsaved workspace draft, validates it, and leaves starting to explicit trust", async () => {
    const mockIdeMessenger = new MockIdeMessenger();
    mockIdeMessenger.responses["mcp/listServers"] = [];
    const add = vi.fn(async () => [echo]);
    const trust = vi.fn(async () => []);
    const createBlock = vi.fn();
    mockIdeMessenger.responseHandlers["mcp/addServers"] = add;
    mockIdeMessenger.responseHandlers["mcp/setServerTrust"] = trust;
    mockIdeMessenger.responseHandlers["config/addLocalWorkspaceBlock"] =
      createBlock;
    const { user } = await renderWithProviders(<Settings />, {
      mockIdeMessenger,
    });
    await user.click(screen.getByRole("button", { name: "Add MCP server" }));
    expect(createBlock).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Save to")).toHaveValue("workspace");
    await user.type(screen.getByLabelText("Name"), "echo");
    await user.click(screen.getByRole("button", { name: "Add" }));
    expect(screen.getByRole("alert")).toHaveFocus();
    expect(screen.getByLabelText("Name")).toHaveValue("echo");
    expect(add).not.toHaveBeenCalled();
    await user.type(screen.getByLabelText("Command"), "node");
    await user.type(screen.getByLabelText(/Arguments/), "echo.mjs");
    await user.click(screen.getByRole("button", { name: "Add" }));
    expect(add).toHaveBeenCalledWith({
      scope: "workspace",
      servers: [
        expect.objectContaining({
          name: "echo",
          command: "node",
          args: ["echo.mjs"],
        }),
      ],
    });
    expect(trust).not.toHaveBeenCalled();
    await user.click(
      screen.getByRole("button", { name: "Trust and start echo" }),
    );
    expect(trust).toHaveBeenCalledWith({
      id: echo.id,
      trusted: true,
      sourceFile: echo.sourceFile,
      fingerprint: echo.fingerprint,
    });
  });

  it("offers edit and confirmed removal for a legacy draft without offering to start it", async () => {
    const mockIdeMessenger = new MockIdeMessenger();
    mockIdeMessenger.responses["mcp/listServers"] = [
      {
        ...echo,
        command: "npx",
        args: ["-y", "<your-mcp-server>"],
        status: "not-connected",
      },
    ];
    const remove = vi.fn(async () => []);
    mockIdeMessenger.responseHandlers["mcp/removeServer"] = remove;
    const { user } = await renderWithProviders(<Settings />, {
      mockIdeMessenger,
    });
    await user.click(
      screen.getByRole("button", { name: /Edit or remove echo/ }),
    );
    expect(
      screen.queryByRole("button", { name: /trust|start|enable/i }),
    ).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Edit" }));
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(screen.getByRole("alert")).toHaveTextContent(/placeholder/);
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await user.click(screen.getByRole("button", { name: "Remove" }));
    expect(remove).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Confirm remove" }));
    expect(remove).toHaveBeenCalledWith({ id: echo.id });
  });

  it("distinguishes a manager failure from a server failure and retries both", async () => {
    const mockIdeMessenger = new MockIdeMessenger();
    const connected = {
      ...echo,
      status: "connected" as const,
      trust: "trusted" as const,
      enabled: true,
    };
    const retry = vi.fn();
    mockIdeMessenger.responseHandlers["mcp/listServers"] = async (request) => {
      if (retry.mock.calls.length) return [connected];
      if (request?.reload)
        return [
          { ...connected, status: "error", errors: ["Server process exited."] },
        ];
      throw new Error("private-value");
    };
    mockIdeMessenger.responseHandlers["mcp/reloadServer"] = retry;
    const { user } = await renderWithProviders(<McpSection />, {
      mockIdeMessenger,
    });
    expect(screen.getByRole("alert")).toHaveTextContent(
      /Could not load MCP servers/,
    );
    expect(
      screen.queryByText(/private-value|Loading MCP/),
    ).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /Refresh/ }));
    expect(screen.getByText(/Server process exited/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Retry" }));
    expect(retry).toHaveBeenCalledWith({ id: echo.id });
    expect(screen.getByText("Connected")).toBeInTheDocument();
    expect(screen.queryByText(/Server process exited/)).not.toBeInTheDocument();
  });
});
