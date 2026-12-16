import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListPromptsRequestSchema,
  ListResourcesRequestSchema,
  ListResourceTemplatesRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import MCPConnection from "./MCPConnection";
import { collectMcpPages } from "./mcpPagination";

/**
 * P0.6 protocol-feature tests against a real SDK server over an
 * in-memory transport pair: cursor pagination, list_changed refresh,
 * resources/updated, progress, cancellation, and negotiated
 * metadata. The connection's stdio transport construction is stubbed
 * to return the client end of the pair; everything above the
 * transport is the production code path.
 */

const tool = (name: string) => ({
  name,
  description: name,
  inputSchema: { type: "object" as const },
});

interface Harness {
  connection: MCPConnection;
  server: Server;
  state: {
    tools: ReturnType<typeof tool>[];
    prompts: { name: string }[];
    resources: { uri: string; name: string }[];
    templates: { uriTemplate: string; name: string }[];
    cancelledCalls: string[];
  };
  cleanup: () => Promise<void>;
}

async function connectHarness(): Promise<Harness> {
  const state: Harness["state"] = {
    tools: [tool("alpha"), tool("beta")],
    prompts: [{ name: "greet" }],
    resources: [{ uri: "file:///a.txt", name: "a" }],
    templates: [{ uriTemplate: "file:///{name}", name: "files" }],
    cancelledCalls: [],
  };
  const server = new Server(
    { name: "feature-test-server", version: "9.9.9" },
    {
      capabilities: {
        tools: { listChanged: true },
        prompts: { listChanged: true },
        resources: { listChanged: true, subscribe: true },
      },
    },
  );
  // Paginated tools/list: one tool per page, with a duplicate of the
  // first tool on the last page to pin de-duplication.
  server.setRequestHandler(ListToolsRequestSchema, async (request) => {
    const cursor = request.params?.cursor;
    const index = cursor ? Number(cursor) : 0;
    const items =
      index < state.tools.length ? [state.tools[index]] : [state.tools[0]];
    return {
      tools: items,
      ...(index < state.tools.length && {
        nextCursor: String(index + 1),
      }),
    };
  });
  server.setRequestHandler(ListPromptsRequestSchema, async () => ({
    prompts: state.prompts,
  }));
  server.setRequestHandler(ListResourcesRequestSchema, async () => ({
    resources: state.resources,
  }));
  server.setRequestHandler(ListResourceTemplatesRequestSchema, async () => ({
    resourceTemplates: state.templates,
  }));
  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const name = request.params.name;
    if (name === "progress-tool") {
      const progressToken = request.params._meta?.progressToken;
      if (progressToken !== undefined) {
        await extra.sendNotification({
          method: "notifications/progress",
          params: {
            progressToken,
            progress: 1,
            total: 2,
            message: "halfway",
          },
        });
      }
      return { content: [{ type: "text", text: "done" }] };
    }
    if (name === "slow-tool") {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 10_000);
        extra.signal.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            state.cancelledCalls.push(name);
            resolve();
          },
          { once: true },
        );
      });
      return { content: [{ type: "text", text: "slow done" }] };
    }
    return { content: [{ type: "text", text: `called ${name}` }] };
  });

  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);

  const connection = new MCPConnection({
    id: "feature-test",
    name: "feature-test",
    type: "stdio",
    command: "unused",
    args: [],
    timeout: 5000,
  });
  (connection as any).constructStdioTransport = async () => clientTransport;
  await connection.connectClient(false, new AbortController().signal);
  expect(connection.status).toBe("connected");

  return {
    connection,
    server,
    state,
    cleanup: async () => {
      await connection.disconnect();
      await server.close();
    },
  };
}

describe("MCP protocol features (P0.6)", () => {
  let harness: Harness | undefined;
  afterEach(async () => {
    await harness?.cleanup();
    harness = undefined;
    vi.restoreAllMocks();
  });

  it("paginates tools/list with de-duplication and lists other primitives", async () => {
    harness = await connectHarness();
    expect(harness.connection.tools.map((t) => t.name)).toEqual([
      "alpha",
      "beta",
    ]);
    expect(harness.connection.prompts.map((p) => p.name)).toEqual(["greet"]);
    expect(harness.connection.resources.map((r) => r.uri)).toEqual([
      "file:///a.txt",
    ]);
    expect(
      harness.connection.resourceTemplates.map((t) => t.uriTemplate),
    ).toEqual(["file:///{name}"]);
  });

  it("surfaces negotiated server name/version and protocol version, no secrets", async () => {
    harness = await connectHarness();
    expect(harness.connection.serverInfo).toMatchObject({
      name: "feature-test-server",
      version: "9.9.9",
    });
    expect(harness.connection.serverInfo?.protocolVersion).toBeTruthy();
    const status = harness.connection.getStatus();
    expect(status.serverInfo).toEqual(harness.connection.serverInfo);
    expect(JSON.stringify(status)).not.toMatch(
      /authorization|bearer|access_token/i,
    );
  });

  it("refreshes cached tools on tools/list_changed and notifies listeners", async () => {
    harness = await connectHarness();
    const kinds: string[] = [];
    const unsubscribe = harness.connection.onListChanged((kind) =>
      kinds.push(kind),
    );
    harness.state.tools = [tool("alpha"), tool("gamma")];
    await harness.server.sendToolListChanged();
    await vi.waitFor(() => {
      expect(harness!.connection.tools.map((t) => t.name)).toEqual([
        "alpha",
        "gamma",
      ]);
    });
    expect(kinds).toEqual(["tools"]);
    unsubscribe();
  });

  it("refreshes prompts and resources/templates on list_changed", async () => {
    harness = await connectHarness();
    harness.state.prompts = [{ name: "farewell" }];
    harness.state.resources = [{ uri: "file:///b.txt", name: "b" }];
    harness.state.templates = [
      { uriTemplate: "https://example.com/{id}", name: "web" },
    ];
    await harness.server.sendPromptListChanged();
    await harness.server.sendResourceListChanged();
    await vi.waitFor(() => {
      expect(harness!.connection.prompts.map((p) => p.name)).toEqual([
        "farewell",
      ]);
      expect(harness!.connection.resources.map((r) => r.uri)).toEqual([
        "file:///b.txt",
      ]);
      expect(
        harness!.connection.resourceTemplates.map((t) => t.uriTemplate),
      ).toEqual(["https://example.com/{id}"]);
    });
  });

  it("tracks resources/updated and notifies listeners", async () => {
    harness = await connectHarness();
    const seen: string[] = [];
    harness.connection.onResourceUpdated((uri) => seen.push(uri));
    await harness.server.sendResourceUpdated({ uri: "file:///a.txt" });
    await vi.waitFor(() => {
      expect(seen).toEqual(["file:///a.txt"]);
    });
    expect(harness.connection.updatedResourceUris).toEqual(["file:///a.txt"]);
  });

  it("propagates progress notifications to the callTool callback", async () => {
    harness = await connectHarness();
    const progress: unknown[] = [];
    const result = await harness.connection.callTool(
      "progress-tool",
      {},
      { onProgress: (p) => progress.push(p) },
    );
    expect(JSON.stringify(result)).toContain("done");
    expect(progress).toEqual([{ progress: 1, total: 2, message: "halfway" }]);
  });

  it("cancels an in-flight tool call via AbortSignal", async () => {
    harness = await connectHarness();
    const controller = new AbortController();
    const call = harness.connection.callTool(
      "slow-tool",
      {},
      { signal: controller.signal },
    );
    // Let the request reach the server, then cancel.
    await new Promise((resolve) => setTimeout(resolve, 50));
    controller.abort();
    await expect(call).rejects.toThrow();
    await vi.waitFor(() => {
      expect(harness!.state.cancelledCalls).toEqual(["slow-tool"]);
    });
  });
});

describe("collectMcpPages caps and de-duplication (P0.6)", () => {
  it("de-duplicates by key across pages, first occurrence wins", async () => {
    const fetchPage = vi
      .fn()
      .mockResolvedValueOnce({
        items: [
          { name: "a", v: 1 },
          { name: "b", v: 1 },
        ],
        nextCursor: "2",
      })
      .mockResolvedValueOnce({ items: [{ name: "a", v: 2 }] });
    await expect(
      collectMcpPages<{ name: string; v: number }>(fetchPage, {
        dedupeKey: (item) => item.name,
      }),
    ).resolves.toEqual([
      { name: "a", v: 1 },
      { name: "b", v: 1 },
    ]);
  });

  it("fails closed past the item cap instead of truncating", async () => {
    const fetchPage = vi.fn().mockResolvedValue({
      items: [1, 2, 3],
      nextCursor: "more",
    });
    await expect(collectMcpPages(fetchPage, { maxItems: 2 })).rejects.toThrow(
      "exceeded the 2-item safety limit",
    );
  });

  it("rejects invalid item limits", async () => {
    await expect(collectMcpPages(vi.fn(), { maxItems: 0 })).rejects.toThrow(
      "maxItems must be a positive safe integer",
    );
  });
});
