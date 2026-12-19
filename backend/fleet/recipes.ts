import { createHash } from "crypto";
import * as fs from "fs";
import * as path from "path";

import * as YAML from "yaml";

import {
  BUILTIN_FLEET_RECIPES,
  FleetRecipe,
  FleetRecipeListResult,
  FleetRecipeLoadError,
  FleetRecipeSource,
  LoadedFleetRecipe,
  parseFleetRecipe,
} from "@continuedev/shared/fleet/recipe";
import { getContinueGlobalPath } from "../util/paths";

/**
 * Fleet recipe discovery (#116): built-in examples,
 * ~/.continue/fleet-recipes/*.yaml (global, user-owned) and
 * <workspace>/.continue/fleet-recipes/*.yaml (workspace, repo-supplied).
 *
 * Reading is inert: nothing here executes a recipe or grants anything.
 * Workspace recipes are untrusted content; they only ever launch from
 * an explicit human action in the GUI, after the confirmation shows
 * every task profile, external resource grant and budget, and the
 * runtime still enforces profiles and budgets per worker. Symlinked
 * recipe files are skipped so a repo cannot point the loader outside
 * the recipes folder. This mirrors the non-fleet recipe loader in
 * backend/recipes/loadRecipes.ts; the formats stay distinct because a
 * chat recipe and a fleet recipe do different things.
 */

export const FLEET_RECIPES_DIR_NAME = "fleet-recipes";
const MAX_RECIPE_BYTES = 256 * 1024;
const MAX_RECIPES_PER_DIR = 100;

function isRecipeFile(name: string): boolean {
  return name.endsWith(".yaml") || name.endsWith(".yml");
}

function loadDir(
  dir: string,
  source: Exclude<FleetRecipeSource, "builtin">,
  recipes: LoadedFleetRecipe[],
  errors: FleetRecipeLoadError[],
): void {
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isDirectory()) {
    errors.push({
      source,
      path: dir,
      message: "Fleet recipes must be in a regular directory, not a link.",
    });
    return;
  }
  const entries = fs.readdirSync(dir).filter(isRecipeFile).sort();
  for (const entry of entries.slice(0, MAX_RECIPES_PER_DIR)) {
    const filePath = path.join(dir, entry);
    try {
      const fileStat = fs.lstatSync(filePath);
      if (!fileStat.isFile()) {
        throw new Error("Expected a regular recipe file; links are skipped.");
      }
      if (fileStat.size > MAX_RECIPE_BYTES) {
        throw new Error(
          `Recipe file is larger than ${MAX_RECIPE_BYTES / 1024} KB; skipped.`,
        );
      }
      const content = fs.readFileSync(filePath, "utf8");
      const recipe = parseFleetRecipe(YAML.parse(content));
      recipes.push({
        recipe,
        provenance: {
          name: recipe.name,
          version: recipe.version,
          source,
          path: filePath,
          hash: createHash("sha256").update(content).digest("hex"),
        },
      });
    } catch (error) {
      errors.push({
        source,
        path: filePath,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

export interface FleetRecipeDiscoveryOptions {
  /** Open workspace roots; recipes load from each .continue folder. */
  workspaceRoots?: string[];
  /** Override for tests; defaults to the Continue global directory. */
  globalDir?: string;
  includeBuiltin?: boolean;
}

export function discoverFleetRecipes(
  options: FleetRecipeDiscoveryOptions = {},
): FleetRecipeListResult {
  const recipes: LoadedFleetRecipe[] = [];
  const errors: FleetRecipeLoadError[] = [];
  if (options.includeBuiltin !== false) {
    for (const recipe of BUILTIN_FLEET_RECIPES) {
      recipes.push({
        recipe,
        provenance: {
          name: recipe.name,
          version: recipe.version,
          source: "builtin",
        },
      });
    }
  }
  loadDir(
    options.globalDir ??
      path.join(getContinueGlobalPath(), FLEET_RECIPES_DIR_NAME),
    "global",
    recipes,
    errors,
  );
  for (const root of options.workspaceRoots ?? []) {
    loadDir(
      path.join(root, ".continue", FLEET_RECIPES_DIR_NAME),
      "workspace",
      recipes,
      errors,
    );
  }
  // Later sources shadow earlier ones by name for sub-recipe lookup and
  // launch-by-name, but every discovered recipe stays listed with its
  // provenance so the GUI can show exactly what would run.
  const seen = new Map<string, LoadedFleetRecipe>();
  for (const loaded of recipes) {
    const key = `${loaded.provenance.source}:${loaded.recipe.name}`;
    const duplicate = seen.get(key);
    if (duplicate) {
      errors.push({
        source: loaded.provenance.source,
        path: loaded.provenance.path,
        message: `Duplicate ${loaded.provenance.source} fleet recipe "${loaded.recipe.name}" also defined in ${duplicate.provenance.path ?? "built-in recipes"}; keeping the first.`,
      });
      continue;
    }
    seen.set(key, loaded);
  }
  return { recipes: [...seen.values()], errors };
}

/**
 * Sub-recipe resolver over a discovery result. Workspace recipes shadow
 * global ones, which shadow built-ins, matching launch-by-name.
 */
export function fleetRecipeResolver(
  result: FleetRecipeListResult,
): (name: string) => FleetRecipe | undefined {
  const byName = new Map<string, LoadedFleetRecipe>();
  for (const loaded of result.recipes) {
    byName.set(loaded.recipe.name, loaded);
  }
  return (name) => byName.get(name)?.recipe;
}

export function findFleetRecipe(
  result: FleetRecipeListResult,
  name: string,
  source?: FleetRecipeSource,
): LoadedFleetRecipe | undefined {
  const matches = result.recipes.filter(
    (loaded) =>
      loaded.recipe.name === name &&
      (source === undefined || loaded.provenance.source === source),
  );
  return matches.at(-1);
}
