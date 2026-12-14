import { LoadedRecipe, Recipe, RecipeLaunchPlan, SubrecipeRef } from "./types";

/**
 * Pure recipe rendering: parameter substitution and sequential subrecipe
 * expansion. Safe to import from the GUI (no fs / yaml dependencies).
 *
 * Design adapted from aaif-goose/goose (Apache-2.0) recipes; reimplemented.
 */

export const MAX_SUBRECIPE_DEPTH = 5;

const PLACEHOLDER = /\{\{\s*([A-Za-z_][A-Za-z0-9_-]*)\s*\}\}/g;

export function slugifyRecipeName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
}

export function placeholdersIn(text: string): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(PLACEHOLDER)) {
    if (!found.includes(match[1])) {
      found.push(match[1]);
    }
  }
  return found;
}

function substitute(
  text: string,
  values: Record<string, string>,
  context: string,
): string {
  return text.replace(PLACEHOLDER, (_whole, name: string) => {
    if (!(name in values)) {
      throw new Error(
        `Recipe ${context} references unknown parameter "{{${name}}}". ` +
          `Declare it under params: or pass it when launching.`,
      );
    }
    return values[name];
  });
}

/**
 * Resolve declared params against supplied values: apply defaults, enforce
 * required, and coerce/validate number, boolean and select types.
 * The implicit `input` param carries free-form launch text (slash command).
 */
export function resolveRecipeParams(
  recipe: Recipe,
  supplied: Record<string, string> = {},
): Record<string, string> {
  const values: Record<string, string> = { input: supplied.input ?? "" };
  for (const param of recipe.params) {
    const raw = supplied[param.name] ?? param.default;
    if (raw === undefined || raw === "") {
      if (param.required) {
        throw new Error(
          `Recipe "${recipe.name}" requires parameter "${param.name}"` +
            (param.description ? ` (${param.description})` : "") +
            ".",
        );
      }
      values[param.name] = "";
      continue;
    }
    if (param.type === "number" && Number.isNaN(Number(raw))) {
      throw new Error(
        `Parameter "${param.name}" of recipe "${recipe.name}" must be a number, got "${raw}".`,
      );
    }
    if (
      param.type === "boolean" &&
      !["true", "false"].includes(raw.toLowerCase())
    ) {
      throw new Error(
        `Parameter "${param.name}" of recipe "${recipe.name}" must be true or false, got "${raw}".`,
      );
    }
    if (param.type === "select" && param.options?.length) {
      if (!param.options.includes(raw)) {
        throw new Error(
          `Parameter "${param.name}" of recipe "${recipe.name}" must be one of ` +
            `${param.options.join(", ")}, got "${raw}".`,
        );
      }
    }
    values[param.name] = param.type === "boolean" ? raw.toLowerCase() : raw;
  }
  // Pass through undeclared supplied values so subrecipe params and
  // {{input}}-style extras keep working; declared params win above.
  for (const [key, value] of Object.entries(supplied)) {
    if (!(key in values)) {
      values[key] = value;
    }
  }
  return values;
}

function findRecipe(
  name: string,
  available: LoadedRecipe[],
): LoadedRecipe | undefined {
  const wanted = slugifyRecipeName(name);
  const matches = available.filter((r) => slugifyRecipeName(r.name) === wanted);
  // Global wins over workspace for name lookup (anti-shadowing, see types.ts).
  return matches.find((r) => r.source === "global") ?? matches[0];
}

function renderStep(
  step: SubrecipeRef,
  parentValues: Record<string, string>,
  available: LoadedRecipe[],
  depth: number,
  seen: string[],
  warnings: string[],
): {
  title: string;
  prompt: string;
  recipe?: LoadedRecipe;
  plan?: RecipeLaunchPlan;
} {
  if (depth > MAX_SUBRECIPE_DEPTH) {
    throw new Error(
      `Subrecipes nested deeper than ${MAX_SUBRECIPE_DEPTH} levels; refusing to expand further.`,
    );
  }
  if (step.prompt) {
    return {
      title: step.name ?? "Step",
      prompt: substitute(step.prompt, parentValues, "subrecipe step"),
    };
  }
  if (!step.recipe) {
    throw new Error("Subrecipe step needs either `recipe:` or `prompt:`.");
  }
  const target = findRecipe(step.recipe, available);
  if (!target) {
    throw new Error(
      `Subrecipe "${step.recipe}" was not found in ~/.continue/recipes or workspace .continue/recipes.`,
    );
  }
  const key = `${target.source}:${target.path}`;
  if (seen.includes(key)) {
    throw new Error(
      `Subrecipe cycle detected: ${[...seen, key].join(" -> ")}.`,
    );
  }
  const childSupplied: Record<string, string> = {};
  for (const [k, v] of Object.entries(step.params ?? {})) {
    childSupplied[k] = substitute(
      v,
      parentValues,
      `subrecipe "${step.recipe}"`,
    );
  }
  // Inherit parent values for params the child declares but the step omits.
  for (const param of target.params) {
    if (!(param.name in childSupplied) && param.name in parentValues) {
      childSupplied[param.name] = parentValues[param.name];
    }
  }
  const childPlan = buildLaunchPlanInternal(
    target,
    childSupplied,
    available,
    depth + 1,
    [...seen, key],
    warnings,
  );
  return {
    title: step.name ?? target.name,
    prompt: childPlan.prompt,
    recipe: target,
    plan: childPlan,
  };
}

function buildLaunchPlanInternal(
  recipe: Recipe & Partial<Pick<LoadedRecipe, "source" | "path">>,
  supplied: Record<string, string>,
  available: LoadedRecipe[],
  depth: number,
  seen: string[],
  warnings: string[],
): RecipeLaunchPlan {
  const values = resolveRecipeParams(recipe, supplied);
  const sections: string[] = [];
  if (recipe.prompt?.trim()) {
    sections.push(substitute(recipe.prompt.trim(), values, `"${recipe.name}"`));
  }

  const mcpServers = new Set(recipe.mcpServers ?? []);
  let mcpRestricted = recipe.mcpServers !== undefined;
  const contextProviders = [...(recipe.contextProviders ?? [])];

  const steps = recipe.subrecipes ?? [];
  if (steps.length > 0) {
    const rendered = steps.map((step, i) => {
      const {
        title,
        prompt,
        recipe: child,
        plan: childPlan,
      } = renderStep(step, values, available, depth, seen, warnings);
      // A subrecipe may narrow/extend tooling for the whole sequential run;
      // union it so later steps still have their servers/providers. Model
      // and mode stay with the top-level recipe (single agent session v1).
      if (childPlan?.mcpServers !== undefined) {
        mcpRestricted = true;
        childPlan.mcpServers.forEach((s) => mcpServers.add(s));
      }
      for (const provider of childPlan?.contextProviders ?? []) {
        if (!contextProviders.some((p) => p.name === provider.name)) {
          contextProviders.push(provider);
        }
      }
      if (child?.model && recipe.model && child.model !== recipe.model) {
        warnings.push(
          `Subrecipe "${child.name}" requests model "${child.model}" but v1 runs ` +
            `all steps in one session on "${recipe.model}".`,
        );
      }
      return `### Step ${i + 1}: ${title}\n\n${prompt}`;
    });
    sections.push(
      "Complete the following steps sequentially, in order. Finish and " +
        "briefly report each step before starting the next; stop and ask " +
        "if a step fails.\n\n" +
        rendered.join("\n\n"),
    );
  }

  if (sections.length === 0) {
    throw new Error(
      `Recipe "${recipe.name}" has neither a prompt nor subrecipes.`,
    );
  }

  return {
    recipeName: recipe.name,
    source: recipe.source,
    path: recipe.path,
    prompt: sections.join("\n\n"),
    model: recipe.model,
    mode: recipe.mode,
    mcpServers: mcpRestricted ? [...mcpServers] : undefined,
    contextProviders,
    params: values,
    warnings,
  };
}

/**
 * Build the launch plan for an explicit user launch. This only renders text
 * and metadata; the caller applies model/mode/tool restrictions and sends
 * the prompt through the normal chat/agent path (with normal approvals).
 */
export function buildRecipeLaunchPlan(
  recipe: Recipe & Partial<Pick<LoadedRecipe, "source" | "path">>,
  supplied: Record<string, string> = {},
  available: LoadedRecipe[] = [],
): RecipeLaunchPlan {
  const warnings: string[] = [];
  const seen =
    "path" in recipe && recipe.path
      ? [`${recipe.source ?? "global"}:${recipe.path}`]
      : [];
  return buildLaunchPlanInternal(
    recipe,
    supplied,
    available,
    0,
    seen,
    warnings,
  );
}

/** Parse `name=value` / `name="quoted value"` pairs from slash-command input. */
export function parseRecipeArgString(input: string): {
  recipeName: string;
  params: Record<string, string>;
  rest: string;
} {
  const trimmed = input.trim();
  const firstSpace = trimmed.search(/\s/);
  const recipeName = firstSpace === -1 ? trimmed : trimmed.slice(0, firstSpace);
  let rest = firstSpace === -1 ? "" : trimmed.slice(firstSpace + 1).trim();
  const params: Record<string, string> = {};
  const pair = /^([A-Za-z_][A-Za-z0-9_-]*)=(?:"([^"]*)"|'([^']*)'|(\S+))\s*/;
  let match: RegExpExecArray | null;
  while ((match = pair.exec(rest)) !== null) {
    params[match[1]] = match[2] ?? match[3] ?? match[4] ?? "";
    rest = rest.slice(match[0].length).trimStart();
  }
  return { recipeName, params, rest };
}
