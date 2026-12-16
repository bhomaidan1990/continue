import { screen } from "@testing-library/dom";
import { describe, expect, it } from "vitest";
import { MockIdeMessenger } from "../../../context/MockIdeMessenger";
import { renderWithProviders } from "../../../util/test/render";
import { ToolsSection } from "./ToolsSection";

describe("ToolsSection MCP servers", () => {
  it("shows untrusted manager servers instead of a false empty state", async () => {
    const mockIdeMessenger = new MockIdeMessenger();
    mockIdeMessenger.responses["mcp/listServers"] = [
      {
        id: "ws-echo",
        name: "echo",
        origin: "workspace-mcp-json",
        status: "untrusted",
        trust: "untrusted",
        enabled: true,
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
      },
    ];
    await renderWithProviders(<ToolsSection />, { mockIdeMessenger });
    expect(
      await screen.findByTestId("tools-untrusted-mcp-echo"),
    ).toBeInTheDocument();
    expect(screen.getByText(/Not trusted — not started/)).toBeInTheDocument();
    expect(
      screen.queryByText(/No MCP servers configured/),
    ).not.toBeInTheDocument();
  });
});
