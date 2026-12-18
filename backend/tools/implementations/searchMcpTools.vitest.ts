import { describe, expect, it } from "vitest";
import { searchMcpToolsImpl } from "./searchMcpTools";

function makeExtras(servers: any[]) {
  return { config: { mcpServerStatuses: servers } } as any;
}

describe("searchMcpToolsImpl", () => {
  it("returns relevant tools from connected servers with their schemas", async () => {
    const extras = makeExtras([
      {
        id: "github-id",
        name: "GitHub",
        status: "connected",
        tools: [
          {
            name: "create_pull_request",
            description: "Create a pull request in a repository",
            inputSchema: {
              type: "object",
              properties: { title: { type: "string" } },
            },
          },
          {
            name: "list_issues",
            description: "List repository issues",
            inputSchema: { type: "object" },
          },
        ],
      },
      {
        id: "filesystem-id",
        name: "Filesystem",
        status: "connected",
        tools: [
          {
            name: "read_file",
            description: "Read a file from disk",
            inputSchema: { type: "object" },
          },
        ],
      },
    ]);

    const results = await searchMcpToolsImpl(
      { query: "create pull request" },
      extras,
    );
    const payload = JSON.parse(results[0].content);
    expect(payload.tools).toHaveLength(1);
    expect(payload.tools[0]).toMatchObject({
      server_id: "github-id",
      server_name: "GitHub",
      tool_name: "create_pull_request",
      arguments: { required: [], properties: { title: "string" } },
    });
  });

  it("does not advertise tools from disconnected servers", async () => {
    const results = await searchMcpToolsImpl(
      { query: "read file" },
      makeExtras([
        {
          id: "offline",
          name: "Filesystem",
          status: "error",
          tools: [
            {
              name: "read_file",
              description: "Read a file from disk",
              inputSchema: { type: "object" },
            },
          ],
        },
      ]),
    );
    expect(results[0].content).toContain("No connected MCP tools matched");
  });

  it("supports natural-language questions about available MCP tools", async () => {
    const results = await searchMcpToolsImpl(
      { query: "what MCP tools are available to me" },
      makeExtras([
        {
          id: "server",
          name: "Custom",
          status: "connected",
          tools: [
            {
              name: "do_one",
              description: "First action",
              inputSchema: { type: "object" },
            },
            {
              name: "do_two",
              description: "Second action",
              inputSchema: { type: "object" },
            },
          ],
        },
      ]),
    );
    expect(JSON.parse(results[0].content).tools).toHaveLength(2);
  });

  it("supports broad discovery requests such as listing available tools", async () => {
    const results = await searchMcpToolsImpl(
      { query: "show all available tools" },
      makeExtras([
        {
          id: "server",
          name: "Custom",
          status: "connected",
          tools: [
            {
              name: "do_one",
              description: "First action",
              inputSchema: { type: "object" },
            },
            {
              name: "do_two",
              description: "Second action",
              inputSchema: { type: "object" },
            },
          ],
        },
      ]),
    );
    expect(JSON.parse(results[0].content).tools).toHaveLength(2);
  });

  it("limits the result set to avoid flooding model context", async () => {
    const tools = Array.from({ length: 20 }, (_, index) => ({
      name: `search_resource_${index}`,
      description: "Search resources",
      inputSchema: { type: "object" },
    }));
    const results = await searchMcpToolsImpl(
      { query: "search resources" },
      makeExtras([
        { id: "server", name: "Search", status: "connected", tools },
      ]),
    );
    expect(JSON.parse(results[0].content).tools).toHaveLength(5);
  });

  it("caps discovery size for huge REA-like schemas", async () => {
    const huge = Object.fromEntries(
      Array.from({ length: 80 }, (_, i) => [
        `arg_${i}`,
        {
          type: "object",
          description: "nested detail ".repeat(200),
          properties: Object.fromEntries(
            Array.from({ length: 40 }, (_, j) => [
              `nested_${j}`,
              { type: "string", description: "x".repeat(500) },
            ]),
          ),
        },
      ]),
    );
    const tools = Array.from({ length: 20 }, (_, i) => ({
      name: `inspect_artifact_${i}`,
      description: "Inspect artifact binary ".repeat(100),
      inputSchema: {
        type: "object",
        required: ["path"],
        properties: { path: { type: "string" }, ...huge },
      },
    }));
    const results = await searchMcpToolsImpl(
      { query: "inspect artifact binary" },
      makeExtras([{ id: "rea", name: "REA", status: "connected", tools }]),
    );
    const content = results[0].content;
    const payload = JSON.parse(content);
    expect(payload.tools).toHaveLength(5);
    expect(content.length).toBeLessThan(4000);
    expect(content).not.toContain("nested detail");
    expect(payload.tools[0].description.length).toBeLessThanOrEqual(200);
    expect(payload.tools[0].arguments).toMatchObject({
      required: ["path"],
      properties: { path: "string" },
    });
  });
});
