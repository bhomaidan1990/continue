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

const MAX_VALIDATION_DEPTH = 8;
const MAX_VALIDATION_ERRORS = 12;

function typeMatches(type: string, value: unknown): boolean {
  switch (type) {
    case "array":
      return Array.isArray(value);
    case "object":
      return (
        typeof value === "object" && value !== null && !Array.isArray(value)
      );
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "null":
      return value === null;
    default:
      return typeof value === type;
  }
}

function validateValue(
  schema: any,
  value: unknown,
  path: string,
  errors: string[],
  depth: number,
): void {
  if (!schema || typeof schema !== "object" || depth > MAX_VALIDATION_DEPTH) {
    return;
  }
  if (errors.length >= MAX_VALIDATION_ERRORS) return;

  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    errors.push(
      `${path} must be one of ${schema.enum.map((v: any) => JSON.stringify(v)).join("|")}`,
    );
    return;
  }

  const variants = schema.anyOf ?? schema.oneOf;
  if (Array.isArray(variants) && variants.length > 0) {
    const ok = variants.some((variant: any) => {
      const variantErrors: string[] = [];
      validateValue(variant, value, path, variantErrors, depth + 1);
      return variantErrors.length === 0;
    });
    if (!ok) errors.push(`${path} does not match any allowed schema variant`);
    return;
  }
  if (Array.isArray(schema.allOf)) {
    for (const part of schema.allOf) {
      validateValue(part, value, path, errors, depth + 1);
    }
  }

  const types =
    schema.type === undefined
      ? undefined
      : Array.isArray(schema.type)
        ? schema.type
        : [schema.type];
  if (types && !types.some((t: string) => typeMatches(t, value))) {
    errors.push(`${path} must be ${types.join("|")}`);
    return;
  }

  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) {
      errors.push(`${path} must be >= ${schema.minimum}`);
    }
    if (typeof schema.maximum === "number" && value > schema.maximum) {
      errors.push(`${path} must be <= ${schema.maximum}`);
    }
    if (
      typeof schema.exclusiveMinimum === "number" &&
      value <= schema.exclusiveMinimum
    ) {
      errors.push(`${path} must be > ${schema.exclusiveMinimum}`);
    }
    if (
      typeof schema.exclusiveMaximum === "number" &&
      value >= schema.exclusiveMaximum
    ) {
      errors.push(`${path} must be < ${schema.exclusiveMaximum}`);
    }
  }

  if (typeof value === "string") {
    if (
      typeof schema.minLength === "number" &&
      value.length < schema.minLength
    ) {
      errors.push(`${path} must be at least ${schema.minLength} characters`);
    }
    if (
      typeof schema.maxLength === "number" &&
      value.length > schema.maxLength
    ) {
      errors.push(`${path} must be at most ${schema.maxLength} characters`);
    }
  }

  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) {
      errors.push(`${path} must contain at least ${schema.minItems} items`);
    }
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) {
      errors.push(`${path} must contain at most ${schema.maxItems} items`);
    }
    if (schema.items && typeof schema.items === "object") {
      value.forEach((item, index) =>
        validateValue(
          schema.items,
          item,
          `${path}[${index}]`,
          errors,
          depth + 1,
        ),
      );
    }
  }

  if (value && typeof value === "object" && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    const required = Array.isArray(schema.required) ? schema.required : [];
    for (const name of required) {
      if (typeof name !== "string") continue;
      const field = record[name];
      if (field === undefined || field === null || field === "") {
        errors.push(`missing required: ${path ? `${path}.` : ""}${name}`);
      }
    }
    const props =
      schema.properties && typeof schema.properties === "object"
        ? schema.properties
        : {};
    for (const [name, field] of Object.entries(record)) {
      if (field === undefined || !(name in props)) continue;
      // A required field already reported as missing above should not
      // also produce a redundant type error.
      if (required.includes(name) && (field === null || field === "")) continue;
      validateValue(
        props[name],
        field,
        path ? `${path}.${name}` : name,
        errors,
        depth + 1,
      );
    }
  }
}

export function validateMcpToolArguments(
  schema: unknown,
  args: Record<string, unknown>,
): string | undefined {
  const root = (
    schema && typeof schema === "object" ? schema : {}
  ) as JsonSchema;
  const summary = summarizeMcpInputSchema(root);
  const errors: string[] = [];
  validateValue({ type: "object", ...root }, args, "", errors, 0);
  if (!errors.length) return undefined;
  return `Invalid MCP tool arguments (${errors.join("; ")}). Needed fields: ${JSON.stringify(summary)}. Retry call_mcp_tool with corrected arguments.`;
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
