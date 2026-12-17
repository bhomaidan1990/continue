import { createHash } from "crypto";
import * as fs from "fs";
import * as path from "path";

import type { FileType, IDE } from "..";
import { resolveWithinRoot } from "../util/globalPathGuard";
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

function globalFiles(): string[] {
  const dir = getGlobalRecipesDir();
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!stat) return [];
  if (!stat.isDirectory()) {
    throw new Error(
      "Global recipes must be in a regular directory, not a link.",
    );
  }
  return fs.readdirSync(dir).filter(isRecipeFile).sort();
}

function globalRecipe(filePath: string): LoadedRecipe {
  const stat = fs.lstatSync(filePath);
  if (!stat.isFile()) throw new Error("Expected a regular recipe file.");
  if (stat.size > MAX_RECIPE_BYTES) {
    throw new Error(
      `Recipe file is larger than ${MAX_RECIPE_BYTES / 1024} KB; skipped.`,
    );
  }
  const content = fs.readFileSync(filePath, "utf8");
  const recipe = parseRecipe(
    content,
    basenameWithoutExt(path.basename(filePath)),
  );
  const revision = createHash("sha256")
    .update(filePath)
    .update(`\0${stat.ino}:${stat.ctimeMs}\0`)
    .update(content)
    .digest("hex");
  return { ...recipe, source: "global", path: filePath, revision };
}

function loadGlobalRecipes(
  entries: string[],
  recipes: LoadedRecipe[],
  errors: RecipeLoadError[],
): void {
  const dir = getGlobalRecipesDir();
  for (const entry of entries.slice(0, MAX_RECIPES_PER_DIR)) {
    const filePath = path.join(dir, entry);
    try {
      recipes.push(globalRecipe(filePath));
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

function reservedNames(entries: string[], recipes: LoadedRecipe[]) {
  return new Set([
    ...entries.map((entry) => slugifyRecipeName(basenameWithoutExt(entry))),
    ...recipes.map((recipe) => slugifyRecipeName(recipe.name)),
  ]);
}

function createGlobalRecipe(name: string, contents: string, entries: string[]) {
  if (entries.length >= MAX_RECIPES_PER_DIR) {
    throw new Error("Global recipes folder is full.");
  }
  const dir = getGlobalRecipesDir();
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, `${slugifyRecipeName(name)}.yaml`);
  fs.writeFileSync(filePath, contents, { flag: "wx" });
  return filePath;
}

function seedExample(entries: string[], recipes: LoadedRecipe[]) {
  const marker = path.join(getContinueGlobalPath(), ".recipe-example-seeded");
  if (fs.existsSync(marker)) return;
  const names = reservedNames(entries, recipes);
  let name = "Summarize notes";
  for (let i = 2; names.has(slugifyRecipeName(name)); i++) {
    name = `Summarize notes ${i}`;
  }
  const contents = serializeRecipe({
    version: 1,
    name,
    description:
      "Example: replace the sample notes to get a summary and action items. Chat only, no tools.",
    mode: "chat",
    mcpServers: [],
    params: [
      {
        name: "notes",
        type: "string",
        required: true,
        default:
          "We agreed to ship on Friday. Sam will send the release notes by Thursday.",
      },
    ],
    prompt:
      "Summarize the following notes and list action items with owners and deadlines. Use only the supplied text.\n\n{{notes}}\n{{input}}",
  });
  fs.writeFileSync(marker, "", { flag: "wx" });
  let filePath: string;
  try {
    filePath = createGlobalRecipe(name, contents, entries);
  } catch (error) {
    fs.unlinkSync(marker);
    throw error;
  }
  recipes.push(globalRecipe(filePath));
}

export async function listRecipes(
  ide: IDE,
  includeExample = false,
): Promise<RecipeListResult> {
  const recipes: LoadedRecipe[] = [];
  const errors: RecipeLoadError[] = [];
  await loadWorkspaceRecipes(ide, recipes, errors);
  try {
    const entries = globalFiles();
    loadGlobalRecipes(entries, recipes, errors);
    if (includeExample) seedExample(entries, recipes);
  } catch (error) {
    errors.push(toLoadError(error, getGlobalRecipesDir(), "global"));
  }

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

export function deleteRecipe(revision: string): void {
  const recipes: LoadedRecipe[] = [];
  loadGlobalRecipes(globalFiles(), recipes, []);
  const recipe = recipes.find((r) => r.revision === revision);
  if (!recipe || globalRecipe(recipe.path).revision !== revision) {
    throw new Error(
      "Global recipe changed or not found. Refresh and try again.",
    );
  }
  fs.unlinkSync(recipe.path);
}

/**
 * Save a recipe as YAML. Refuses to overwrite an existing file.
 * Returns the path/URI written.
 */
export async function saveRecipe(
  ide: IDE,
  recipe: Recipe,
  scope: RecipeSource,
): Promise<string> {
  // Re-validate through the parser so GUI-created recipes obey the schema.
  const validated = parseRecipe(serializeRecipe(recipe));
  const slug = slugifyRecipeName(validated.name);
  const contents = serializeRecipe(validated);
  if (Buffer.byteLength(contents) > MAX_RECIPE_BYTES) {
    throw new Error(`Recipe exceeds ${MAX_RECIPE_BYTES / 1024} KB.`);
  }
  if (scope === "workspace" && (await ide.isWorkspaceRemote())) {
    throw new Error(
      "Remote workspace saves cannot guarantee that existing recipes are preserved. Choose Global to save locally.",
    );
  }

  const recipes: LoadedRecipe[] = [];
  await loadWorkspaceRecipes(ide, recipes, []);
  const entries = globalFiles();
  loadGlobalRecipes(entries, recipes, []);
  if (reservedNames(entries, recipes).has(slug)) {
    throw new Error(
      "A recipe with this name already exists. Choose another name.",
    );
  }
  if (scope === "global") {
    return createGlobalRecipe(validated.name, contents, entries);
  }
  if (scope !== "workspace") throw new Error("Invalid recipe scope.");

  const filename = `${slug}.yaml`;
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
  if (await ide.fileExists(fileUri)) {
    throw new Error(
      `A workspace recipe already exists at ${fileUri}. Choose another name.`,
    );
  }
  const dirPath = resolveWithinRoot(
    localPathOrUriToPath(workspaceDirs[0]),
    ".continue",
    RECIPES_DIR_NAME,
  );
  fs.mkdirSync(dirPath, { recursive: true });
  fs.writeFileSync(path.join(dirPath, filename), contents, { flag: "wx" });
  return fileUri;
}
