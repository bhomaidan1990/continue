import { ToolExtras } from "../..";
import { ToolImpl } from ".";

const MAX_DISCOVERY_RESULTS = 5;
const MAX_DESCRIPTION_CHARS = 200;
const MAX_SCHEMA_PROPERTIES = 24;

interface McpToolMatch {
  server_id: string;
  server_name: string;
  tool_name: string;
  description: string;
  arguments: {
    required: string[];
    properties: Record<string, string>;
  };
}

type JsonSchema = Record<string, any>;

function compactType(schema: any): string {
  if (!schema || typeof schema !== "object") return "any";
  if (Array.isArray(schema.enum)) {
    return schema.enum
      .slice(0, 8)
      .map((v: any) => JSON.stringify(v))
      .join("|");
  }
  const variants = schema.anyOf ?? schema.oneOf;
  if (Array.isArray(variants)) {
    return variants.slice(0, 4).map(compactType).join("|");
  }
  const type = Array.isArray(schema.type) ? schema.type.join("|") : schema.type;
  if (type === "array") return `${compactType(schema.items)}[]`;
  if (type === "object") return "object";
  return typeof type === "string" ? type : "any";
}

export function summarizeMcpInputSchema(schema: unknown) {
  const root = (
    schema && typeof schema === "object" ? schema : {}
  ) as JsonSchema;
  const props =
    root.properties && typeof root.properties === "object"
      ? Object.entries(root.properties)
      : [];
  return {
    required: Array.isArray(root.required)
      ? root.required
          .filter((v: any) => typeof v === "string")
          .slice(0, MAX_SCHEMA_PROPERTIES)
      : [],
    properties: Object.fromEntries(
      props
        .slice(0, MAX_SCHEMA_PROPERTIES)
        .map(([name, prop]) => [name, compactType(prop)]),
    ),
  };
}

export function validateMcpToolArguments(
  schema: unknown,
  args: Record<string, unknown>,
): string | undefined {
  const root = (
    schema && typeof schema === "object" ? schema : {}
  ) as JsonSchema;
  const summary = summarizeMcpInputSchema(root);
  const missing = summary.required.filter(
    (name) =>
      args[name] === undefined || args[name] === null || args[name] === "",
  );
  const wrongType: string[] = [];
  const props = root.properties ?? {};
  for (const [name, value] of Object.entries(args)) {
    const expected = props[name]?.type;
    if (!expected || value === undefined || value === null) continue;
    const types = Array.isArray(expected) ? expected : [expected];
    const ok = types.some((t: string) =>
      t === "array"
        ? Array.isArray(value)
        : t === "object"
          ? typeof value === "object" && !Array.isArray(value)
          : t === "integer" || t === "number"
            ? typeof value === "number"
            : typeof value === t,
    );
    if (!ok) wrongType.push(`${name} must be ${types.join("|")}`);
  }
  if (!missing.length && !wrongType.length) return undefined;
  const parts = [
    missing.length ? `missing required: ${missing.join(", ")}` : "",
    ...wrongType,
  ].filter(Boolean);
  return `Invalid MCP tool arguments (${parts.join("; ")}). Needed fields: ${JSON.stringify(summary)}. Retry call_mcp_tool with corrected arguments.`;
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
          description: (tool.description ?? "").slice(0, MAX_DESCRIPTION_CHARS),
          arguments: summarizeMcpInputSchema(tool.inputSchema),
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
      content: JSON.stringify({
        query,
        tools: candidates.map(({ match }) => match),
        instruction:
          "Call call_mcp_tool with the exact server_id and tool_name from one result. Place the selected tool's arguments in the arguments object.",
      }),
    },
  ];
};
