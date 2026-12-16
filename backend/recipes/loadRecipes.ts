import * as fs from "fs";
import * as path from "path";

import type { FileType, IDE } from "..";
import { getContinueGlobalPath } from "../util/paths";
import { localPathOrUriToPath } from "../util/pathToUri";
import { joinPathsToUri } from "@continuedev/shared/util/uri";
import { parseRecipe, RecipeParseError, serializeRecipe } from "./parseRecipe";
import { slugifyRecipeName } from "@continuedev/shared/recipes/renderRecipe";
import {
  LoadedRecipe,
  Recipe,
  RecipeListResult,
  RecipeLoadError,
  RecipeSource,
} from "@continuedev/shared/recipes/types";

/**
 * Recipe discovery: ~/.continue/recipes/*.yaml (global, user-owned) and
 * <workspace>/.continue/recipes/*.yaml (workspace, repo-supplied).
 *
 * Reading is inert: nothing here executes a recipe, starts an MCP server, or
 * grants permission. Workspace recipes are only ever launched by an explicit
 * user action in the GUI or an explicit /recipe slash command, and they can
 * only name already-configured/trusted MCP servers (see parseRecipe).
 * Symlinked workspace recipe files are skipped so a repo cannot point the
 * loader at files outside the workspace recipes folder.
 */

export const RECIPES_DIR_NAME = "recipes";
const MAX_RECIPE_BYTES = 256 * 1024;
const MAX_RECIPES_PER_DIR = 200;

export function getGlobalRecipesDir(): string {
  return path.join(getContinueGlobalPath(), RECIPES_DIR_NAME);
}

function isRecipeFile(name: string): boolean {
  return name.endsWith(".yaml") || name.endsWith(".yml");
}

function basenameWithoutExt(name: string): string {
  return name.replace(/\.ya?ml$/i, "");
}

function toLoadError(
  error: unknown,
  filePath: string,
  source: RecipeSource,
): RecipeLoadError {
  if (error instanceof RecipeParseError) {
    return {
      path: filePath,
      source,
      message: error.message,
      line: error.line,
      column: error.column,
    };
  }
  return {
    path: filePath,
    source,
    message: error instanceof Error ? error.message : String(error),
  };
}

function loadGlobalRecipes(
  recipes: LoadedRecipe[],
  errors: RecipeLoadError[],
): void {
  const dir = getGlobalRecipesDir();
  let entries: string[];
  try {
    entries = fs.readdirSync(dir).filter(isRecipeFile).sort();
  } catch {
    return; // No global recipes folder yet — normal, not an error.
  }
  for (const entry of entries.slice(0, MAX_RECIPES_PER_DIR)) {
    const filePath = path.join(dir, entry);
    try {
      const stat = fs.statSync(filePath);
      if (!stat.isFile()) continue;
      if (stat.size > MAX_RECIPE_BYTES) {
        errors.push({
          path: filePath,
          source: "global",
          message: `Recipe file is larger than ${MAX_RECIPE_BYTES / 1024} KB; skipped.`,
        });
        continue;
      }
      const content = fs.readFileSync(filePath, "utf8");
      const recipe = parseRecipe(content, basenameWithoutExt(entry));
      recipes.push({ ...recipe, source: "global", path: filePath });
    } catch (error) {
      errors.push(toLoadError(error, filePath, "global"));
    }
  }
}

async function loadWorkspaceRecipes(
  ide: IDE,
  recipes: LoadedRecipe[],
  errors: RecipeLoadError[],
): Promise<void> {
  let workspaceDirs: string[] = [];
  try {
    workspaceDirs = await ide.getWorkspaceDirs();
  } catch {
    return;
  }
  for (const workspaceDir of workspaceDirs) {
    const dir = joinPathsToUri(workspaceDir, ".continue", RECIPES_DIR_NAME);
    let entries: [string, FileType][];
    try {
      if (!(await ide.fileExists(dir))) continue;
      entries = await ide.listDir(dir);
    } catch {
      continue;
    }
    const files = entries
      .filter(([name]) => isRecipeFile(name))
      .sort(([a], [b]) => a.localeCompare(b))
      .slice(0, MAX_RECIPES_PER_DIR);
    for (const [name, fileType] of files) {
      const fileUri = joinPathsToUri(dir, name);
      if (fileType === (64 as FileType.SymbolicLink)) {
        errors.push({
          path: fileUri,
          source: "workspace",
          message:
            "Symlinked workspace recipe skipped (recipes must be regular " +
            "files inside .continue/recipes).",
        });
        continue;
      }
      if (fileType !== (1 as FileType.File)) continue;
      try {
        const content = await ide.readFile(fileUri);
        if (content.length > MAX_RECIPE_BYTES) {
          errors.push({
            path: fileUri,
            source: "workspace",
            message: `Recipe file is larger than ${MAX_RECIPE_BYTES / 1024} KB; skipped.`,
          });
          continue;
        }
        const recipe = parseRecipe(content, basenameWithoutExt(name));
        recipes.push({ ...recipe, source: "workspace", path: fileUri });
      } catch (error) {
        errors.push(toLoadError(error, fileUri, "workspace"));
      }
    }
  }
}

export async function listRecipes(ide: IDE): Promise<RecipeListResult> {
  const recipes: LoadedRecipe[] = [];
  const errors: RecipeLoadError[] = [];
  loadGlobalRecipes(recipes, errors);
  await loadWorkspaceRecipes(ide, recipes, errors);

  // Mark name collisions: global wins name-based lookup, so a workspace
  // recipe cannot silently shadow the user's own recipe of the same name.
  const globalNames = new Set(
    recipes
      .filter((r) => r.source === "global")
      .map((r) => slugifyRecipeName(r.name)),
  );
  for (const recipe of recipes) {
    if (
      recipe.source === "workspace" &&
      globalNames.has(slugifyRecipeName(recipe.name))
    ) {
      recipe.shadowed = true;
    }
  }
  recipes.sort(
    (a, b) => a.source.localeCompare(b.source) || a.name.localeCompare(b.name),
  );
  return { recipes, errors };
}

/**
 * Save a recipe as YAML. Refuses to overwrite an existing file unless
 * `overwrite` is set, so create/save-session cannot clobber a recipe the
 * user already has. Returns the path/URI written.
 */
export async function saveRecipe(
  ide: IDE,
  recipe: Recipe,
  scope: RecipeSource,
  overwrite = false,
): Promise<string> {
  // Re-validate through the parser so GUI-created recipes obey the schema.
  const validated = parseRecipe(serializeRecipe(recipe), recipe.name);
  const filename = `${slugifyRecipeName(validated.name)}.yaml`;
  const contents = serializeRecipe(validated);

  if (scope === "global") {
    const dir = getGlobalRecipesDir();
    fs.mkdirSync(dir, { recursive: true });
    const filePath = path.join(dir, filename);
    if (!overwrite && fs.existsSync(filePath)) {
      throw new Error(
        `A global recipe already exists at ${filePath}. Rename the recipe or overwrite explicitly.`,
      );
    }
    fs.writeFileSync(filePath, contents, "utf8");
    return filePath;
  }

  const workspaceDirs = await ide.getWorkspaceDirs();
  if (workspaceDirs.length === 0) {
    throw new Error(
      "No workspace folder is open to save a workspace recipe into.",
    );
  }
  const dirUri = joinPathsToUri(
    workspaceDirs[0],
    ".continue",
    RECIPES_DIR_NAME,
  );
  const fileUri = joinPathsToUri(dirUri, filename);
  if (!overwrite && (await ide.fileExists(fileUri))) {
    throw new Error(
      `A workspace recipe already exists at ${fileUri}. Rename the recipe or overwrite explicitly.`,
    );
  }
  if (await ide.isWorkspaceRemote()) {
    // Remote: go through the IDE so the file lands on the remote host.
    // (Parent dir creation is the IDE's responsibility in this path.)
    await ide.writeFile(fileUri, contents);
  } else {
    const dirPath = localPathOrUriToPath(dirUri);
    fs.mkdirSync(dirPath, { recursive: true });
    fs.writeFileSync(path.join(dirPath, filename), contents, "utf8");
  }
  return fileUri;
}
