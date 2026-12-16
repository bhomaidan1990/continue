import * as fs from "node:fs";
import * as path from "node:path";

import { parseRecipe } from "../recipes/parseRecipe";
import { buildRecipeLaunchPlan } from "@continuedev/shared/recipes/renderRecipe";
import type { RecipeMode } from "@continuedev/shared/recipes/types";

import { readRecipePrompt, substituteParams } from "./recipePrompt";

/**
 * Apply a recipe's model / MCP / mode declarations to a scheduled or
 * headless run, fail-closed for unattended execution (slice 3G).
 *
 * Rules (deliberate, do not relax silently):
 * - A named model (schedule/CLI override first, then recipe `model:`) must
 *   match a configured chat model by title or model id. Missing = the run
 *   fails; there is never a silent fallback to the selected model.
 * - Recipe `mode: agent`, a non-empty `mcpServers:` list, or named
 *   `contextProviders:` all require tool/context execution with a human
 *   approver. An unattended run has none, and autonomous permission mode
 *   is never implied by a recipe or a schedule, so such runs are denied
 *   with a clear error instead of silently degrading to chat-only.
 * - Named MCP servers are additionally checked against config: an
 *   untrusted workspace server is reported as untrusted (it is never
 *   started or trusted on a recipe's say-so), an unconfigured or
 *   disconnected one is reported as such. Recipes may only name servers;
 *   defining one (command/url) is rejected by the recipe parser.
 * - `mode: chat` runs chat-only; `mode: plan` runs chat-only with a
 *   read-only planning instruction. `mcpServers: []` explicitly means
 *   no MCP and is honoured.
 */

export class RecipeDeniedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RecipeDeniedError";
  }
}

export interface ResolvedRunRecipe {
  prompt: string;
  recipeName?: string;
  /** Model named by the recipe, before schedule/CLI override. */
  recipeModel?: string;
  mode: RecipeMode;
  /** undefined = inherit (unattended: no MCP tools offered). */
  mcpServers?: string[];
  contextProviders: string[];
  warnings: string[];
}

const PLAN_PREFIX =
  "You are in plan mode for an unattended run: produce a read-only plan " +
  "only. Do not claim to have edited files, run commands, or called tools.\n\n";

/** Top-level YAML keys that make a file a full recipe (no legacy fallback). */
const RECIPE_METADATA_KEYS =
  /^(model|mode|mcpServers|contextProviders|subrecipes|activities|params|parameters|permissionMode|autonomous|tools)\s*:/m;

function readFile(recipePath: string): { resolved: string; content: string } {
  const resolved = path.resolve(recipePath);
  try {
    return { resolved, content: fs.readFileSync(resolved, "utf8") };
  } catch (err) {
    throw new Error(
      `Recipe file not readable: ${resolved} (${err instanceof Error ? err.message : String(err)})`,
    );
  }
}

function fromYaml(
  resolved: string,
  content: string,
  params?: Record<string, string>,
): ResolvedRunRecipe {
  let recipe;
  try {
    recipe = parseRecipe(
      content,
      path.basename(resolved).replace(/\.ya?ml$/i, ""),
    );
  } catch (err) {
    // Legacy prompt-only files (instructions:/description:, no recipe
    // metadata) keep working. Anything declaring model/mode/MCP/etc.
    // must parse as a valid recipe or the run fails closed.
    if (!RECIPE_METADATA_KEYS.test(content)) {
      return {
        prompt: substituteParams(readRecipePrompt(resolved), params),
        mode: "chat",
        contextProviders: [],
        warnings: [],
      };
    }
    throw new RecipeDeniedError(
      `Recipe ${resolved} is invalid and will not run unattended: ` +
        (err instanceof Error ? err.message : String(err)),
    );
  }
  // Named subrecipes need the recipe catalogue; inline steps render.
  // An unresolvable subrecipe fails closed in buildRecipeLaunchPlan.
  const plan = buildRecipeLaunchPlan(recipe, params ?? {}, []);
  return {
    prompt: plan.mode === "plan" ? PLAN_PREFIX + plan.prompt : plan.prompt,
    recipeName: plan.recipeName,
    recipeModel: plan.model,
    mode: plan.mode ?? "chat",
    mcpServers: plan.mcpServers,
    contextProviders: plan.contextProviders.map((p) => p.name),
    warnings: plan.warnings,
  };
}

function fromJson(
  resolved: string,
  content: string,
  params?: Record<string, string>,
): ResolvedRunRecipe {
  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(content) as Record<string, unknown>;
  } catch {
    throw new Error(`Recipe file ${resolved} is not valid JSON`);
  }
  for (const key of ["permissionMode", "autonomous", "tools"]) {
    if (key in obj) {
      throw new RecipeDeniedError(
        `Recipe field "${key}" cannot grant permissions to an unattended run.`,
      );
    }
  }
  const prompt = obj.prompt ?? obj.instructions;
  if (typeof prompt !== "string" || !prompt.trim()) {
    throw new Error(
      `Recipe file ${resolved} has no prompt/instructions string field`,
    );
  }
  const mode = obj.mode ?? "chat";
  if (mode !== "chat" && mode !== "agent" && mode !== "plan") {
    throw new RecipeDeniedError(
      `Recipe mode must be one of chat, agent, plan, got "${String(mode)}". ` +
        "Autonomous permission is never implied unattended.",
    );
  }
  let mcpServers: string[] | undefined;
  if (obj.mcpServers !== undefined) {
    if (
      !Array.isArray(obj.mcpServers) ||
      obj.mcpServers.some((s) => typeof s !== "string" || !s.trim())
    ) {
      throw new RecipeDeniedError(
        "mcpServers entries must be names/ids of already-configured MCP " +
          "servers. Defining a server (command/url) inside a recipe is not allowed.",
      );
    }
    mcpServers = (obj.mcpServers as string[]).map((s) => s.trim());
  }
  let contextProviders: string[] = [];
  if (obj.contextProviders !== undefined) {
    if (
      !Array.isArray(obj.contextProviders) ||
      obj.contextProviders.some((s) => typeof s !== "string" || !s.trim())
    ) {
      throw new RecipeDeniedError(
        "contextProviders entries must be provider names.",
      );
    }
    contextProviders = (obj.contextProviders as string[]).map((s) => s.trim());
  }
  if (obj.model !== undefined && typeof obj.model !== "string") {
    throw new RecipeDeniedError('Recipe field "model" must be a string.');
  }
  const rendered = substituteParams(prompt, params);
  return {
    prompt: mode === "plan" ? PLAN_PREFIX + rendered : rendered,
    recipeName: typeof obj.name === "string" ? obj.name : undefined,
    recipeModel: (obj.model as string | undefined)?.trim() || undefined,
    mode,
    mcpServers,
    contextProviders,
    warnings: [],
  };
}

/** Resolve prompt + recipe declarations for one unattended run. */
export function resolveRunRecipe(input: {
  prompt?: string;
  recipePath?: string;
  params?: Record<string, string>;
}): ResolvedRunRecipe {
  const hasPrompt = !!input.prompt?.trim();
  const hasRecipe = !!input.recipePath?.trim();
  if (hasPrompt === hasRecipe) {
    throw new Error("Provide exactly one of prompt or recipe file path");
  }
  if (hasPrompt) {
    return {
      prompt: substituteParams(input.prompt as string, input.params),
      mode: "chat",
      contextProviders: [],
      warnings: [],
    };
  }
  const { resolved, content } = readFile(input.recipePath as string);
  const ext = path.extname(resolved).toLowerCase();
  if (ext === ".yaml" || ext === ".yml") {
    return fromYaml(resolved, content, input.params);
  }
  if (ext === ".json") {
    return fromJson(resolved, content, input.params);
  }
  return {
    prompt: substituteParams(readRecipePrompt(resolved), input.params),
    mode: "chat",
    contextProviders: [],
    warnings: [],
  };
}

/** Minimal config shape needed for validation (real config or a fake). */
export interface UnattendedConfigView {
  chatModels: { title?: string; model?: string }[];
  selectedChatModelTitle?: string;
  mcpServers: { id: string; name: string; status: string }[];
  /** Workspace servers the trust filter refused to start. */
  untrustedMcpServers: { id: string; name: string }[];
  contextProviders: { title: string; displayTitle?: string }[];
}

export interface UnattendedValidation {
  /** Model the run must use; undefined only for the mock executor. */
  effectiveModelTitle?: string;
  errors: string[];
}

/**
 * Validate a resolved recipe for unattended execution. With no config
 * view (mock executor) only the mode/MCP/context ceilings are checked;
 * model existence is checked wherever a real config is available.
 */
export function validateUnattendedRecipe(
  recipe: ResolvedRunRecipe,
  opts: { modelOverride?: string; config?: UnattendedConfigView } = {},
): UnattendedValidation {
  const errors: string[] = [];
  const label = recipe.recipeName ? `Recipe "${recipe.recipeName}"` : "Run";
  const requestedModel = opts.modelOverride?.trim() || recipe.recipeModel;
  let effectiveModelTitle: string | undefined;

  if (opts.config) {
    const { config } = opts;
    if (requestedModel) {
      const match =
        config.chatModels.find((m) => m.title === requestedModel) ??
        config.chatModels.find((m) => m.model === requestedModel) ??
        config.chatModels.find(
          (m) => m.title?.toLowerCase() === requestedModel.toLowerCase(),
        );
      if (!match) {
        const available = config.chatModels
          .map((m) => m.title)
          .filter(Boolean)
          .join(", ");
        errors.push(
          `${label} requests model "${requestedModel}", which is not a ` +
            `configured chat model${available ? ` (available: ${available})` : ""}. ` +
            "Refusing to fall back to another model unattended.",
        );
      } else {
        effectiveModelTitle = match.title ?? requestedModel;
      }
    } else if (config.selectedChatModelTitle) {
      effectiveModelTitle = config.selectedChatModelTitle;
    } else {
      errors.push(
        "No chat model selected in config and the recipe/schedule names " +
          "none; refusing to guess unattended (or use --mock).",
      );
    }

    for (const name of recipe.mcpServers ?? []) {
      const untrusted = config.untrustedMcpServers.find(
        (s) => s.name === name || s.id === name,
      );
      if (untrusted) {
        errors.push(
          `${label} requests MCP server "${name}", which is an untrusted ` +
            "workspace server. It will not be started or trusted for an " +
            "unattended run; trust it explicitly in MCP settings first.",
        );
        continue;
      }
      const server = config.mcpServers.find(
        (s) => s.name === name || s.id === name,
      );
      if (!server) {
        errors.push(
          `${label} requests MCP server "${name}", which is not configured. ` +
            "Configure and trust it in MCP settings first; recipes cannot " +
            "define MCP servers.",
        );
      } else if (server.status !== "connected") {
        errors.push(
          `${label} requests MCP server "${name}", which is not connected ` +
            `(status: ${server.status}).`,
        );
      }
    }
    for (const name of recipe.contextProviders) {
      const exists = config.contextProviders.some(
        (p) => p.title === name || p.displayTitle === name,
      );
      if (!exists) {
        errors.push(
          `${label} requests context provider "${name}", which is not configured.`,
        );
      }
    }
  } else {
    effectiveModelTitle = requestedModel;
  }

  // Tool/context ceilings apply regardless of config availability, so the
  // mock executor cannot be used to smoke-test a run that would be denied.
  if (recipe.mode === "agent") {
    errors.push(
      `${label} declares mode: agent, which needs tool approvals. ` +
        "Unattended runs never imply autonomous permission; launch it " +
        "interactively or change the recipe to mode: chat/plan.",
    );
  }
  if ((recipe.mcpServers?.length ?? 0) > 0) {
    errors.push(
      `${label} requests MCP tools (${recipe.mcpServers?.join(", ")}), ` +
        "which need tool approvals. Unattended runs do not execute MCP " +
        "tools; launch it interactively or remove mcpServers.",
    );
  }
  if (recipe.contextProviders.length > 0) {
    errors.push(
      `${label} requests context providers (${recipe.contextProviders.join(", ")}), ` +
        "which unattended runs cannot resolve; refusing to silently drop them.",
    );
  }

  return { effectiveModelTitle, errors };
}

/** Throw RecipeDeniedError with all validation errors, or return the model. */
export function assertUnattendedRecipeAllowed(
  recipe: ResolvedRunRecipe,
  opts: { modelOverride?: string; config?: UnattendedConfigView } = {},
): string | undefined {
  const { effectiveModelTitle, errors } = validateUnattendedRecipe(
    recipe,
    opts,
  );
  if (errors.length > 0) {
    throw new RecipeDeniedError(errors.join("\n"));
  }
  return effectiveModelTitle;
}
