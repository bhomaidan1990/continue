/**
 * Recipes: YAML-packaged, explicitly launched agent workflows.
 *
 * Design adapted from aaif-goose/goose (Apache-2.0) recipes
 * (crates/goose/src/recipe), reimplemented in TypeScript for Continue.
 * No goose code or branding is copied.
 *
 * Trust model: a recipe is inert data. Listing/parsing a recipe never runs
 * it, never starts an MCP server, and never grants tool permission. A recipe
 * may only *name* MCP servers and context providers that are already
 * configured (and, for workspace MCP servers, already trusted through the
 * existing MCP trust flow); it cannot define server commands or URLs.
 */

export type RecipeMode = "chat" | "agent" | "plan";

export type RecipeParamType = "string" | "number" | "boolean" | "select";

export interface RecipeParam {
  name: string;
  description?: string;
  type: RecipeParamType;
  required: boolean;
  default?: string;
  options?: string[];
}

export interface RecipeContextProviderRef {
  name: string;
  query?: string;
}

export interface SubrecipeRef {
  /** Name of another recipe to run as a sequential step. */
  recipe?: string;
  /** Inline step label (with `prompt`) or display name for a referenced recipe. */
  name?: string;
  /** Inline step prompt; mutually exclusive with `recipe` in v1. */
  prompt?: string;
  /** Parameter values for the referenced recipe; may contain {{placeholders}}. */
  params?: Record<string, string>;
}

export interface Recipe {
  version: 1;
  name: string;
  description?: string;
  prompt?: string;
  params: RecipeParam[];
  /** Chat model title or model id, matched against configured chat models. */
  model?: string;
  mode?: RecipeMode;
  /** Names/ids of already-configured MCP servers only. Never definitions. */
  mcpServers?: string[];
  contextProviders?: RecipeContextProviderRef[];
  subrecipes?: SubrecipeRef[];
}

export type RecipeSource = "global" | "workspace";

export interface LoadedRecipe extends Recipe {
  source: RecipeSource;
  /** Absolute path (global) or URI (workspace) the recipe was read from. */
  path: string;
  revision?: string;
  /**
   * True when another recipe with the same name takes precedence for
   * name-based lookup (global wins over workspace, so a workspace recipe
   * cannot silently shadow a user's own recipe). Explicit launch by path
   * from the GUI still works.
   */
  shadowed?: boolean;
}

export interface RecipeLoadError {
  path: string;
  source: RecipeSource;
  message: string;
  /** 1-based line in the YAML file, when known. */
  line?: number;
  /** 1-based column in the YAML file, when known. */
  column?: number;
}

export interface RecipeListResult {
  recipes: LoadedRecipe[];
  errors: RecipeLoadError[];
}

/** Fully resolved, ready-to-launch form of a recipe. */
export interface RecipeLaunchPlan {
  recipeName: string;
  source?: RecipeSource;
  path?: string;
  /** Rendered prompt including sequential subrecipe steps. */
  prompt: string;
  model?: string;
  mode?: RecipeMode;
  mcpServers?: string[];
  contextProviders: RecipeContextProviderRef[];
  params: Record<string, string>;
  warnings: string[];
}
