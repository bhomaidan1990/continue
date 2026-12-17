import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  InternalSseMcpOptions,
  InternalStdioMcpOptions,
  InternalWebsocketMcpOptions,
} from "../..";
import * as ideUtils from "@continuedev/shared/util/ideUtils";
import MCPConnection from "./MCPConnection";
import { MCPManagerSingleton } from "./MCPManagerSingleton";

// Mock the shell path utility
vi.mock("../../util/shellPath", () => ({
  getEnvPathFromUserShell: vi
    .fn()
    .mockResolvedValue("/usr/local/bin:/usr/bin:/bin"),
}));

describe("MCPConnection", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  describe("constructor", () => {
    it("should create instance with stdio transport", () => {
      const options: InternalStdioMcpOptions = {
        name: "test-mcp",
        id: "test-id",
        type: "stdio",
        command: "test-cmd",
        args: ["--test"],
        env: { TEST: "true" },
      };

      const conn = new MCPConnection(options);
      expect(conn).toBeInstanceOf(MCPConnection);
      expect(conn.status).toBe("not-connected");
    });

    it("should create instance with stdio transport including cwd", () => {
      const options: InternalStdioMcpOptions = {
        name: "test-mcp",
        id: "test-id",
        type: "stdio",
        command: "test-cmd",
        args: ["--test"],
        env: { TEST: "true" },
        cwd: "/path/to/working/directory",
      };

      const conn = new MCPConnection(options);
      expect(conn).toBeInstanceOf(MCPConnection);
      expect(conn.status).toBe("not-connected");
      if (conn.options.type === "stdio") {
        expect(conn.options.cwd).toBe("/path/to/working/directory");
      }
    });

    it("should create instance with websocket transport", () => {
      const options: InternalWebsocketMcpOptions = {
        name: "test-mcp",
        id: "test-id",
        type: "websocket",
        url: "ws://test.com",
      };

      const conn = new MCPConnection(options);
      expect(conn).toBeInstanceOf(MCPConnection);
      expect(conn.status).toBe("not-connected");
    });

    it("should create instance with SSE transport", () => {
      const options: InternalSseMcpOptions = {
        name: "test-mcp",
        id: "test-id",
        type: "sse",
        url: "http://test.com/events",
      };

      const conn = new MCPConnection(options);
      expect(conn).toBeInstanceOf(MCPConnection);
      expect(conn.status).toBe("not-connected");
    });

    it("should create instance with SSE transport and custom headers", () => {
      const options: InternalSseMcpOptions = {
        name: "test-mcp",
        id: "test-id",
        type: "sse",
        url: "http://test.com/events",
        requestOptions: {
          headers: {
            Authorization: "Bearer token123",
            "X-Custom-Header": "custom-value",
          },
        },
      };

      const conn = new MCPConnection(options);
      expect(conn).toBeInstanceOf(MCPConnection);
      expect(conn.status).toBe("not-connected");
    });

    it("should throw on invalid transport type", async () => {
      const options = {
        name: "test-mcp",
        id: "test-id",
        type: "invalid" as any,
        url: "",
      };

      const conn = new MCPConnection(options);
      const abortController = new AbortController();

      // The validation now happens during connectClient, not constructor
      await conn.connectClient(false, abortController.signal);

      expect(conn.status).toBe("error");
      expect(conn.errors[0]).toContain("Unsupported transport type");
    });
  });

  describe("getStatus", () => {
    it("should return current status", () => {
      const options: InternalStdioMcpOptions = {
        name: "test-mcp",
        id: "test-id",
        type: "stdio",
        command: "test",
        args: [],
      };

      const conn = new MCPConnection(options);
      const status = conn.getStatus();

      expect(status).toEqual({
        ...options,
        errors: [],
        infos: [],
        isProtectedResource: false,
        prompts: [],
        resources: [],
        resourceTemplates: [],
        tools: [],
        status: "not-connected",
      });
    });
  });

  describe("disconnect", () => {
    it("closes active transports and replaces the closed client", async () => {
      const conn = new MCPConnection({
        name: "test-mcp",
        id: "test-id",
        type: "stdio",
        command: "test-command",
        args: [],
      });
      const oldClient = (conn as any).client;
      const clientClose = vi
        .spyOn(oldClient, "close")
        .mockResolvedValue(undefined);
      const transportClose = vi.fn().mockResolvedValue(undefined);
      (conn as any).transport = { close: transportClose };

      await conn.disconnect();

      expect(clientClose).toHaveBeenCalled();
      expect(transportClose).toHaveBeenCalled();
      expect((conn as any).client).not.toBe(oldClient);
      expect(conn.status).toBe("not-connected");
    });
  });

  describe("request headers", () => {
    it("applies stored OAuth tokens without mutating configured headers", () => {
      const options: InternalSseMcpOptions = {
        name: "test-mcp",
        id: "test-id",
        type: "sse",
        url: "https://example.com/mcp",
        requestOptions: {
          headers: {
            Authorization: "Bearer configured-token",
            "X-Request-Id": "request-1",
          },
        },
      };
      const conn = new MCPConnection(options);
      (conn as any).oauthAccessToken = "oauth-token";

      expect((conn as any).getRequestHeaders(options)).toEqual({
        Authorization: "Bearer oauth-token",
        "X-Request-Id": "request-1",
      });
      expect(options.requestOptions?.headers?.Authorization).toBe(
        "Bearer configured-token",
      );
    });

    it("uses explicit API keys after OAuth and retains configured headers when OAuth is absent", () => {
      const options: InternalSseMcpOptions = {
        name: "test-mcp",
        id: "test-id",
        type: "sse",
        url: "https://example.com/mcp",
        apiKey: "api-key",
        requestOptions: { headers: { "X-Request-Id": "request-2" } },
      };
      const conn = new MCPConnection(options);
      (conn as any).oauthAccessToken = "oauth-token";
      expect((conn as any).getRequestHeaders(options).Authorization).toBe(
        "Bearer api-key",
      );

      (conn as any).oauthAccessToken = undefined;
      expect((conn as any).getRequestHeaders(options)).toEqual({
        "X-Request-Id": "request-2",
        Authorization: "Bearer api-key",
      });
    });
  });

  describe("resolveCwd", () => {
    const baseOptions = {
      name: "test-mcp",
      id: "test-id",
      type: "stdio" as const,
      command: "test-cmd",
      args: [],
    };

    it("should return absolute cwd unchanged", async () => {
      const conn = new MCPConnection(baseOptions);

      await expect((conn as any).resolveCwd("/tmp/project")).resolves.toBe(
        "/tmp/project",
      );
    });

    it("should resolve relative cwd using IDE workspace", async () => {
      const ide = {} as any;
      const mockResolve = vi
        .spyOn(ideUtils, "resolveRelativePathInDir")
        .mockResolvedValue("file:///workspace/src");
      const conn = new MCPConnection(baseOptions, { ide });

      await expect((conn as any).resolveCwd("src")).resolves.toBe(
        "/workspace/src",
      );
      expect(mockResolve).toHaveBeenCalledWith("src", ide);
    });

    it("should fall back to homedir for remote URIs that cannot be used as local cwd", async () => {
      const ide = {} as any;
      vi.spyOn(ideUtils, "resolveRelativePathInDir").mockResolvedValue(
        "vscode-remote://ssh-remote+192.168.137.2/home/user/project",
      );
      const conn = new MCPConnection(baseOptions, { ide });

      const { homedir } = require("os");
      await expect((conn as any).resolveCwd("src")).resolves.toBe(homedir());
    });
  });

  describe("connectClient", () => {
    const options: InternalStdioMcpOptions = {
      name: "test-mcp",
      id: "test-id",
      type: "stdio",
      command: "test-cmd",
      args: [],
    };

    it("should connect successfully", async () => {
      const conn = new MCPConnection(options);
      const mockConnect = vi
        .spyOn(Client.prototype, "connect")
        .mockResolvedValue(undefined);
      const mockGetServerCapabilities = vi
        .spyOn(Client.prototype, "getServerCapabilities")
        .mockReturnValue({
          resources: {},
          tools: {},
          prompts: {},
        });

      const mockListResources = vi
        .spyOn(Client.prototype, "listResources")
        .mockResolvedValue({
          resources: [{ name: "test-resource", uri: "test-uri" }],
        });
      vi.spyOn(Client.prototype, "listResourceTemplates").mockResolvedValue({
        resourceTemplates: [],
      });
      const mockListTools = vi
        .spyOn(Client.prototype, "request")
        .mockResolvedValue({
          tools: [
            {
              name: "test-tool",
              inputSchema: {
                type: "object",
              },
            },
          ],
        });
      const mockListPrompts = vi
        .spyOn(Client.prototype, "listPrompts")
        .mockResolvedValue({ prompts: [{ name: "test-prompt" }] });

      const abortController = new AbortController();
      await conn.connectClient(false, abortController.signal);

      expect(conn.status).toBe("connected");
      expect(conn.resources).toHaveLength(1);
      expect(conn.tools).toHaveLength(1);
      expect(conn.prompts).toHaveLength(1);
      expect(mockConnect).toHaveBeenCalled();
    });

    it("publishes the discovered tools once when a second refresh joins pending discovery", async () => {
      const manager = MCPManagerSingleton.getInstance();
      manager.createConnection(options.id, options);
      const publish = vi.fn(() => manager.getStatuses()[0]);
      manager.onConnectionsRefreshed = publish;
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const connect = vi
        .spyOn(Client.prototype, "connect")
        .mockResolvedValue(undefined);
      vi.spyOn(Client.prototype, "getServerCapabilities").mockReturnValue({
        tools: {},
      });
      vi.spyOn(Client.prototype, "request").mockImplementation(async () => {
        started.resolve();
        await release.promise;
        return { tools: [{ name: "echo", inputSchema: { type: "object" } }] };
      });
      try {
        const first = manager.refreshConnections(false);
        await started.promise;
        const second = manager.refreshConnections(false);
        await new Promise((resolve) => setImmediate(resolve));
        expect(publish).not.toHaveBeenCalled();
        release.resolve();
        await Promise.all([first, second]);
        expect(connect).toHaveBeenCalledOnce();
        expect(publish).toHaveBeenCalledOnce();
        expect(publish.mock.results[0].value).toMatchObject({
          status: "connected",
          tools: [{ name: "echo" }],
        });
      } finally {
        release.resolve();
        manager.onConnectionsRefreshed = undefined;
        await manager.shutdown();
      }
    });

    it("should handle custom connection timeout", async () => {
      const conn = new MCPConnection({ ...options, timeout: 1500 });
      const mockConnect = vi
        .spyOn(Client.prototype, "connect")
        .mockImplementation(
          () => new Promise((resolve) => setTimeout(resolve, 1000)),
        );

      // Mock the required methods for successful connection
      const mockGetServerCapabilities = vi
        .spyOn(Client.prototype, "getServerCapabilities")
        .mockReturnValue({
          resources: {},
          tools: {},
          prompts: {},
        });

      const abortController = new AbortController();
      await conn.connectClient(false, abortController.signal);

      expect(conn.status).toBe("connected");
      expect(mockConnect).toHaveBeenCalled();
    });

    it("should handle connection timeout", async () => {
      const conn = new MCPConnection({ ...options, timeout: 50 });
      const mockConnect = vi
        .spyOn(Client.prototype, "connect")
        .mockImplementation(
          () => new Promise((resolve) => setTimeout(resolve, 100)),
        );

      const abortController = new AbortController();
      await conn.connectClient(false, abortController.signal);

      expect(conn.status).toBe("error");
      expect(conn.errors[0]).toContain("Failed to connect");
      // The connection should timeout before connect is called due to transport construction
      // Since transport construction happens first, and we're not mocking that,
      // the timeout will happen during transport construction or connect attempt
    });

    it("should handle already connected state", async () => {
      const conn = new MCPConnection(options);
      conn.status = "connected";

      const mockConnect = vi.spyOn(Client.prototype, "connect");
      const abortController = new AbortController();

      await conn.connectClient(false, abortController.signal);

      expect(mockConnect).not.toHaveBeenCalled();
      expect(conn.status).toBe("connected");
    });

    it("should handle transport errors", async () => {
      const conn = new MCPConnection(options);
      const mockConnect = vi
        .spyOn(Client.prototype, "connect")
        .mockRejectedValue(new Error("spawn test-cmd ENOENT"));

      const abortController = new AbortController();
      await conn.connectClient(false, abortController.signal);

      expect(conn.status).toBe("error");
      expect(conn.errors[0]).toContain(
        "Command or working directory not found",
      );
      expect(mockConnect).toHaveBeenCalled();
    });

    it("does not forward arbitrary transport errors to the UI", async () => {
      const conn = new MCPConnection(options);
      vi.spyOn(Client.prototype, "connect").mockRejectedValue(
        new Error("Authorization: Bearer private-value"),
      );
      await conn.connectClient(false, new AbortController().signal);
      expect(conn.errors).toEqual([expect.stringMatching(/retry/)]);
      expect(conn.errors[0]).not.toContain("private-value");
    });
  });

  describe.skip("actually connect to Filesystem MCP", () => {
    it("should connect and include correct tools", async () => {
      const conn = new MCPConnection({
        id: "filesystem",
        name: "Filesystem",
        type: "stdio",
        command: "npx",
        args: ["-y", "@modelcontextprotocol/server-filesystem", "."],
      });

      try {
        const abortController = new AbortController();
        await conn.connectClient(false, abortController.signal);
        expect(conn.status).toBe("connected");
      } finally {
        await conn.disconnect();
      }
    });
  });

  describe("resolveCommandForPlatform", () => {
    const baseOptions: InternalStdioMcpOptions = {
      name: "test-mcp",
      id: "test-id",
      type: "stdio",
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-filesystem", "."],
    };

    it("should NOT wrap with cmd.exe when Windows host connects to WSL remote", async () => {
      const mockIde = {
        getIdeInfo: vi.fn().mockResolvedValue({ remoteName: "wsl" }),
      } as any;

      const conn = new MCPConnection(baseOptions, { ide: mockIde });

      // Mock process.platform to be win32
      const originalPlatform = process.platform;
      Object.defineProperty(process, "platform", { value: "win32" });

      try {
        const result = await (conn as any).resolveCommandForPlatform("npx", [
          "-y",
          "test",
        ]);
        // Should NOT wrap with cmd.exe when in WSL
        expect(result.command).toBe("npx");
        expect(result.args).toEqual(["-y", "test"]);
      } finally {
        Object.defineProperty(process, "platform", { value: originalPlatform });
      }
    });

    it("should wrap with cmd.exe when Windows host is local (not WSL)", async () => {
      const mockIde = {
        getIdeInfo: vi.fn().mockResolvedValue({ remoteName: "" }),
      } as any;

      const conn = new MCPConnection(baseOptions, { ide: mockIde });

      const originalPlatform = process.platform;
      Object.defineProperty(process, "platform", { value: "win32" });

      try {
        const result = await (conn as any).resolveCommandForPlatform("npx", [
          "-y",
          "test",
        ]);
        // Should wrap with cmd.exe for local Windows
        expect(result.command).toBe("cmd.exe");
        expect(result.args).toEqual(["/c", "npx", "-y", "test"]);
      } finally {
        Object.defineProperty(process, "platform", { value: originalPlatform });
      }
    });

    it("should NOT wrap with cmd.exe on Linux regardless of batch command", async () => {
      const conn = new MCPConnection(baseOptions);

      const originalPlatform = process.platform;
      Object.defineProperty(process, "platform", { value: "linux" });

      try {
        const result = await (conn as any).resolveCommandForPlatform("npx", [
          "-y",
          "test",
        ]);
        expect(result.command).toBe("npx");
        expect(result.args).toEqual(["-y", "test"]);
      } finally {
        Object.defineProperty(process, "platform", { value: originalPlatform });
      }
    });

    it("should NOT wrap non-batch commands even on Windows", async () => {
      const mockIde = {
        getIdeInfo: vi.fn().mockResolvedValue({ remoteName: "" }),
      } as any;

      const conn = new MCPConnection(baseOptions, { ide: mockIde });

      const originalPlatform = process.platform;
      Object.defineProperty(process, "platform", { value: "win32" });

      try {
        const result = await (conn as any).resolveCommandForPlatform("python", [
          "script.py",
        ]);
        // python is not in WINDOWS_BATCH_COMMANDS, so no wrapping
        expect(result.command).toBe("python");
        expect(result.args).toEqual(["script.py"]);
      } finally {
        Object.defineProperty(process, "platform", { value: originalPlatform });
      }
    });
  });
});
