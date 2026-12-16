import * as YAML from "yaml";

import { slugifyRecipeName } from "@continuedev/shared/recipes/renderRecipe";
import {
  Recipe,
  RecipeContextProviderRef,
  RecipeMode,
  RecipeParam,
  RecipeParamType,
  SubrecipeRef,
} from "@continuedev/shared/recipes/types";

/**
 * Recipe YAML schema parsing/validation.
 * Design adapted from aaif-goose/goose (Apache-2.0) recipes; reimplemented.
 *
 * Example (~/.continue/recipes/review.yaml):
 *
 *   name: review
 *   description: Review a change
 *   model: LFM-3 Coder        # configured chat model title or model id
 *   mode: agent               # chat | agent | plan
 *   mcpServers: [github]      # already-configured servers, by name/id only
 *   contextProviders: [codebase]
 *   params:
 *     - name: target
 *       required: true
 *       description: Branch or PR to review
 *   prompt: |
 *     Review {{target}} for correctness and missing tests.
 *   subrecipes:
 *     - recipe: summarize
 *       params: { topic: "{{target}}" }
 */

export class RecipeParseError extends Error {
  line?: number;
  column?: number;
  constructor(message: string, line?: number, column?: number) {
    super(message);
    this.name = "RecipeParseError";
    this.line = line;
    this.column = column;
  }
}

const TOP_LEVEL_KEYS = new Set([
  "version",
  "name",
  "description",
  "prompt",
  "params",
  "parameters", // goose-style alias
  "model",
  "mode",
  "mcpServers",
  "contextProviders",
  "subrecipes",
  "activities", // goose-style alias for inline sequential steps
]);

const MODES: RecipeMode[] = ["chat", "agent", "plan"];
const PARAM_TYPES: RecipeParamType[] = [
  "string",
  "number",
  "boolean",
  "select",
];
const PARAM_NAME = /^[A-Za-z_][A-Za-z0-9_-]*$/;

/** 1-based line of a top-level (or any) `key:` in the source, for errors. */
function lineOfKey(content: string, key: string): number | undefined {
  const lines = content.split("\n");
  const pattern = new RegExp(`^\\s*-?\\s*${key}\\s*:`);
  const index = lines.findIndex((line) => pattern.test(line));
  return index === -1 ? undefined : index + 1;
}

function fail(content: string, message: string, key?: string): never {
  throw new RecipeParseError(
    message,
    key ? lineOfKey(content, key) : undefined,
  );
}

function asString(
  content: string,
  value: unknown,
  key: string,
): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== "string") {
    fail(content, `Recipe field "${key}" must be a string.`, key);
  }
  return value as string;
}

function parseParams(content: string, raw: unknown): RecipeParam[] {
  if (raw === undefined || raw === null) {
    return [];
  }
  // Accept list form [{name, ...}] and map form {name: {default, ...}}.
  const entries: Array<[string, Record<string, unknown>]> = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        fail(
          content,
          "Each entry in params must be a mapping with a name.",
          "params",
        );
      }
      const record = item as Record<string, unknown>;
      if (typeof record.name !== "string") {
        fail(content, "Each entry in params needs a string name.", "params");
      }
      entries.push([record.name as string, record]);
    }
  } else if (typeof raw === "object") {
    for (const [name, value] of Object.entries(raw as object)) {
      entries.push([
        name,
        value && typeof value === "object"
          ? (value as Record<string, unknown>)
          : { default: value },
      ]);
    }
  } else {
    fail(content, "params must be a list or a mapping.", "params");
  }

  const seen = new Set<string>();
  return entries.map(([name, record]) => {
    if (!PARAM_NAME.test(name)) {
      fail(
        content,
        `Invalid parameter name "${name}"; use letters, digits, "_" or "-".`,
        "params",
      );
    }
    if (name === "input") {
      fail(
        content,
        'Parameter name "input" is reserved for free-form launch text.',
        "params",
      );
    }
    if (seen.has(name)) {
      fail(content, `Duplicate parameter "${name}".`, "params");
    }
    seen.add(name);
    const type = (record.type as string | undefined) ?? "string";
    if (!PARAM_TYPES.includes(type as RecipeParamType)) {
      fail(
        content,
        `Parameter "${name}" has unknown type "${type}"; expected one of ${PARAM_TYPES.join(", ")}.`,
        "params",
      );
    }
    const options = Array.isArray(record.options)
      ? record.options.map(String)
      : undefined;
    if (type === "select" && (!options || options.length === 0)) {
      fail(
        content,
        `Parameter "${name}" is type select but has no options.`,
        "params",
      );
    }
    return {
      name,
      description:
        typeof record.description === "string" ? record.description : undefined,
      type: type as RecipeParamType,
      required: record.required === true,
      default:
        record.default === undefined || record.default === null
          ? undefined
          : String(record.default),
      options,
    };
  });
}

function parseMcpServers(content: string, raw: unknown): string[] | undefined {
  if (raw === undefined || raw === null) {
    return undefined;
  }
  if (!Array.isArray(raw)) {
    fail(content, "mcpServers must be a list of server names.", "mcpServers");
  }
  return raw.map((entry) => {
    if (typeof entry !== "string" || !entry.trim()) {
      // Trust boundary: recipes name existing servers; they must not define
      // commands/URLs, which would bypass MCP workspace-trust/pinning.
      fail(
        content,
        "mcpServers entries must be names/ids of already-configured MCP " +
          "servers. Defining a server (command/url) inside a recipe is not " +
          "allowed; configure and trust it through MCP settings first.",
        "mcpServers",
      );
    }
    return (entry as string).trim();
  });
}

function parseContextProviders(
  content: string,
  raw: unknown,
): RecipeContextProviderRef[] | undefined {
  if (raw === undefined || raw === null) {
    return undefined;
  }
  if (!Array.isArray(raw)) {
    fail(
      content,
      "contextProviders must be a list of provider names.",
      "contextProviders",
    );
  }
  return raw.map((entry) => {
    if (typeof entry === "string" && entry.trim()) {
      return { name: entry.trim() };
    }
    if (entry && typeof entry === "object" && !Array.isArray(entry)) {
      const record = entry as Record<string, unknown>;
      const name = record.name ?? record.title;
      if (typeof name === "string" && name.trim()) {
        return {
          name: name.trim(),
          query: typeof record.query === "string" ? record.query : undefined,
        };
      }
    }
    return fail(
      content,
      "contextProviders entries must be names or {name, query} mappings.",
      "contextProviders",
    );
  });
}

function parseSubrecipes(
  content: string,
  raw: unknown,
  activities: unknown,
): SubrecipeRef[] | undefined {
  const steps: SubrecipeRef[] = [];
  if (raw !== undefined && raw !== null) {
    if (!Array.isArray(raw)) {
      fail(content, "subrecipes must be a list of steps.", "subrecipes");
    }
    for (const entry of raw as unknown[]) {
      if (typeof entry === "string") {
        steps.push({ recipe: entry });
        continue;
      }
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        fail(
          content,
          "Each subrecipe must be a recipe name or a mapping.",
          "subrecipes",
        );
      }
      const record = entry as Record<string, unknown>;
      const recipe =
        typeof record.recipe === "string" ? record.recipe : undefined;
      const prompt =
        typeof record.prompt === "string" ? record.prompt : undefined;
      if (recipe && prompt) {
        fail(
          content,
          "A subrecipe step cannot have both recipe: and prompt: in v1.",
          "subrecipes",
        );
      }
      if (!recipe && !prompt) {
        fail(
          content,
          "Each subrecipe step needs either recipe: or prompt:.",
          "subrecipes",
        );
      }
      const params: Record<string, string> = {};
      if (record.params && typeof record.params === "object") {
        for (const [k, v] of Object.entries(
          record.params as Record<string, unknown>,
        )) {
          params[k] = String(v);
        }
      }
      steps.push({
        recipe,
        prompt,
        name: typeof record.name === "string" ? record.name : undefined,
        params: Object.keys(params).length ? params : undefined,
      });
    }
  }
  if (activities !== undefined && activities !== null) {
    if (!Array.isArray(activities)) {
      fail(content, "activities must be a list of step prompts.", "activities");
    }
    for (const activity of activities as unknown[]) {
      if (typeof activity !== "string" || !activity.trim()) {
        fail(
          content,
          "activities entries must be non-empty strings.",
          "activities",
        );
      }
      steps.push({ prompt: activity as string });
    }
  }
  return steps.length ? steps : undefined;
}

/**
 * Parse and validate one recipe file. `fallbackName` (file basename) is used
 * when the YAML omits `name:`. Throws RecipeParseError with line/column for
 * YAML syntax errors and a best-effort line for schema errors.
 */
export function parseRecipe(content: string, fallbackName?: string): Recipe {
  const doc = YAML.parseDocument(content);
  if (doc.errors.length > 0) {
    const error = doc.errors[0];
    const pos = (error as any).linePos?.[0] as
      { line: number; col: number } | undefined;
    throw new RecipeParseError(
      `Invalid YAML: ${error.message.split("\n")[0]}`,
      pos?.line,
      pos?.col,
    );
  }
  const raw = doc.toJS() as unknown;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new RecipeParseError(
      "Recipe file must contain a YAML mapping with name/prompt fields.",
      1,
    );
  }
  const record = raw as Record<string, unknown>;

  for (const key of Object.keys(record)) {
    if (!TOP_LEVEL_KEYS.has(key)) {
      fail(
        content,
        `Unknown recipe field "${key}". Allowed fields: ${[...TOP_LEVEL_KEYS].join(", ")}.`,
        key,
      );
    }
  }

  if (
    record.version !== undefined &&
    record.version !== 1 &&
    record.version !== "1"
  ) {
    fail(
      content,
      `Unsupported recipe version "${String(record.version)}"; this build supports version 1.`,
      "version",
    );
  }

  const name =
    asString(content, record.name, "name")?.trim() ||
    (fallbackName ? slugifyRecipeName(fallbackName) : "");
  if (!name || !slugifyRecipeName(name)) {
    fail(content, "Recipe needs a non-empty name.", "name");
  }

  const prompt = asString(content, record.prompt, "prompt");
  const subrecipes = parseSubrecipes(
    content,
    record.subrecipes,
    record.activities,
  );
  if (!prompt?.trim() && !subrecipes?.length) {
    fail(content, "Recipe needs a prompt and/or subrecipes steps.", "prompt");
  }

  const mode = asString(content, record.mode, "mode");
  if (mode !== undefined && !MODES.includes(mode as RecipeMode)) {
    fail(
      content,
      `Recipe mode must be one of ${MODES.join(", ")}, got "${mode}".`,
      "mode",
    );
  }

  return {
    version: 1,
    name,
    description: asString(content, record.description, "description"),
    prompt,
    params: parseParams(content, record.params ?? record.parameters),
    model: asString(content, record.model, "model")?.trim() || undefined,
    mode: mode as RecipeMode | undefined,
    mcpServers: parseMcpServers(content, record.mcpServers),
    contextProviders: parseContextProviders(content, record.contextProviders),
    subrecipes,
  };
}

/** Serialize a recipe back to YAML (create / save-session-as-recipe). */
export function serializeRecipe(recipe: Recipe): string {
  const out: Record<string, unknown> = {
    version: 1,
    name: recipe.name,
  };
  if (recipe.description) out.description = recipe.description;
  if (recipe.model) out.model = recipe.model;
  if (recipe.mode) out.mode = recipe.mode;
  if (recipe.mcpServers?.length) out.mcpServers = recipe.mcpServers;
  if (recipe.contextProviders?.length) {
    out.contextProviders = recipe.contextProviders.map((p) =>
      p.query ? { name: p.name, query: p.query } : p.name,
    );
  }
  if (recipe.params.length) {
    out.params = recipe.params.map((param) => ({
      name: param.name,
      ...(param.description ? { description: param.description } : {}),
      ...(param.type !== "string" ? { type: param.type } : {}),
      ...(param.required ? { required: true } : {}),
      ...(param.default !== undefined ? { default: param.default } : {}),
      ...(param.options?.length ? { options: param.options } : {}),
    }));
  }
  if (recipe.prompt) out.prompt = recipe.prompt;
  if (recipe.subrecipes?.length) out.subrecipes = recipe.subrecipes;
  return YAML.stringify(out, { lineWidth: 0 });
}
