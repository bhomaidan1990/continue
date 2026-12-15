import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import MCPConnection from "./MCPConnection";

/**
 * Acceptance-level checks against the desktop echo fixture:
 * a GUI-added stdio server connects, its tool is callable, disabling
 * removes its tools, and a broken command surfaces error + stderr
 * instead of crashing.
 */
const here = path.dirname(fileURLToPath(import.meta.url));
const echoFixtureSource = path.join(
  here,
  "..",
  "..",
  "..",
  "apps",
  "desktop",
  "test",
  "fixtures",
  "mcp-echo.mjs",
);

// The fixture imports @modelcontextprotocol/sdk and zod. In the desktop
// app those resolve from apps/desktop/node_modules; here, run a copy next
// to a symlink to the workspace node_modules so the test is self-contained.
function stagedEchoFixture(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-echo-"));
  const fixture = path.join(dir, "mcp-echo.mjs");
  fs.copyFileSync(echoFixtureSource, fixture);
  fs.symlinkSync(
    path.join(here, "..", "..", "..", "node_modules"),
    path.join(dir, "node_modules"),
    "dir",
  );
  return fixture;
}

describe("MCP echo server (manager acceptance)", () => {
  it("connects, lists and calls the echo tool, then disables cleanly", async () => {
    const connection = new MCPConnection({
      id: "echo",
      name: "echo",
      type: "stdio",
      command: process.execPath,
      args: [stagedEchoFixture()],
      timeout: 15000,
    });
    await connection.connectClient(false, new AbortController().signal);
    expect(connection.status).toBe("connected");
    expect(connection.tools.map((tool) => tool.name)).toContain("echo");

    const result: any = await connection.client.callTool({
      name: "echo",
      arguments: { text: "hello" },
    });
    expect(JSON.stringify(result)).toContain("echo: hello");

    await connection.disconnect(true);
    expect(connection.status).toBe("disabled");
    expect(connection.tools).toEqual([]);
  }, 30000);

  it("broken command reports an error and keeps stderr, without throwing", async () => {
    const connection = new MCPConnection({
      id: "broken",
      name: "broken",
      type: "stdio",
      command: process.execPath,
      args: ["-e", "console.error('boom from broken server'); process.exit(1)"],
      timeout: 15000,
    });
    await connection.connectClient(false, new AbortController().signal);
    expect(connection.status).toBe("error");
    expect(connection.errors.join("\n")).toContain("Failed to connect");
    expect(connection.getStatus().lastStderr).toContain(
      "boom from broken server",
    );
  }, 30000);

  it("missing command reports not found", async () => {
    const connection = new MCPConnection({
      id: "missing",
      name: "missing",
      type: "stdio",
      command: "continue-definitely-not-a-real-command",
      timeout: 15000,
    });
    await connection.connectClient(false, new AbortController().signal);
    expect(connection.status).toBe("error");
    expect(connection.errors.join("\n")).toMatch(/not found|ENOENT/i);
  }, 30000);
});
