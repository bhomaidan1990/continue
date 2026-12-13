import { MCPServerStatus, ToolExtras } from "../..";
import { ToolImpl } from ".";

const MAX_DISCOVERY_RESULTS = 8;

interface McpToolMatch {
  server_id: string;
  server_name: string;
  tool_name: string;
  description: string;
  input_schema: MCPServerStatus["tools"][number]["inputSchema"];
  annotations?: MCPServerStatus["tools"][number]["annotations"];
}

function tokenize(value: string): string[] {
  return value
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length > 1);
}

function scoreMatch(
  queryTokens: string[],
  server: string,
  name: string,
  description: string,
) {
  const serverText = server.toLowerCase();
  const nameText = name.toLowerCase();
  const descriptionText = description.toLowerCase();
  return queryTokens.reduce((score, token) => {
    if (nameText === token) return score + 10;
    if (nameText.includes(token)) return score + 7;
    if (serverText.includes(token)) return score + 4;
    if (descriptionText.includes(token)) return score + 2;
    return score;
  }, 0);
}

export const searchMcpToolsImpl: ToolImpl = async (
  args,
  extras: ToolExtras,
) => {
  const query = typeof args.query === "string" ? args.query.trim() : "";
  if (!query) {
    return [
      {
        name: "MCP tool discovery",
        description: "A non-empty search query is required",
        content:
          "Describe the MCP operation you need, then call search_mcp_tools again.",
      },
    ];
  }
  const queryTokens = tokenize(query);
  const broadDiscoveryTokens = new Set([
    "all",
    "are",
    "available",
    "can",
    "connected",
    "do",
    "have",
    "i",
    "is",
    "list",
    "me",
    "mcp",
    "my",
    "of",
    "please",
    "show",
    "tell",
    "the",
    "there",
    "to",
    "tool",
    "tools",
    "use",
    "what",
    "which",
    "you",
  ]);
  const broadDiscoveryIntentTokens = new Set([
    "all",
    "available",
    "connected",
    "list",
    "mcp",
    "show",
    "tool",
    "tools",
  ]);
  const hasDiscoveryIntent = queryTokens.some((token) =>
    broadDiscoveryIntentTokens.has(token),
  );
  const isBroadDiscovery =
    hasDiscoveryIntent &&
    queryTokens.length > 0 &&
    queryTokens.every((token) => broadDiscoveryTokens.has(token));
  const candidates = (extras.config.mcpServerStatuses ?? [])
    .filter((server) => server.status === "connected")
    .flatMap((server) =>
      server.tools.map((tool) => ({
        score: isBroadDiscovery
          ? 1
          : scoreMatch(
              queryTokens,
              server.name,
              tool.name,
              tool.description ?? "",
            ),
        match: {
          server_id: server.id,
          server_name: server.name,
          tool_name: tool.name,
          description: tool.description ?? "",
          input_schema: tool.inputSchema,
          ...(tool.annotations ? { annotations: tool.annotations } : {}),
        } satisfies McpToolMatch,
      })),
    )
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, MAX_DISCOVERY_RESULTS);

  if (candidates.length === 0) {
    return [
      {
        name: "MCP tool discovery",
        description: "No matching connected MCP tools",
        content:
          "No connected MCP tools matched this query. Check the MCP server status in Tools settings, or search using different words that describe the operation.",
      },
    ];
  }

  return [
    {
      name: "MCP tool discovery",
      description: `Top ${candidates.length} matching MCP tools for: ${query}`,
      content: JSON.stringify(
        {
          query,
          tools: candidates.map(({ match }) => match),
          instruction:
            "Call call_mcp_tool with the exact server_id and tool_name from one result. Place the selected tool's arguments in the arguments object.",
        },
        null,
        2,
      ),
    },
  ];
};
