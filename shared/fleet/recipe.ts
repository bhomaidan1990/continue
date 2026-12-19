import { z } from "zod";

import { resolveProfile } from "./profiles";
import type {
  ExecutionBudget,
  ExternalResource,
  WorkerCapability,
  WorkerConfig,
  WorkerProfileId,
} from "./types";

/**
 * Reusable fleet recipes (#116): repeatable worker configurations for
 * common engineering workflows, stored as inspectable YAML files.
 *
 * A fleet recipe is not a workflow language and has no runtime of its
 * own. Launching one expands it into ordinary WorkerConfigs and starts
 * a normal fleet run through FleetService, so scheduling, resource
 * pools, budgets, capability profiles, typed results, events, journal,
 * checkpoints and recovery all apply exactly as they do for delegate.
 * The non-fleet YAML recipes in shared/recipes stay separate: those
 * drive a single chat session, these drive a fleet of workers.
 *
 * Example (.continue/fleet-recipes/review.yaml):
 *
 *   version: 1
 *   name: code-review
 *   description: Parallel review plus synthesis
 *   inputs:
 *     - name: target
 *       required: true
 *       description: What to review
 *   tasks:
 *     - id: architecture
 *       title: Architecture review
 *       profile: reviewer
 *       prompt: Review the architecture of {{target}}.
 *     - id: synthesis
 *       title: Synthesis
 *       profile: researcher
 *       dependsOn: [architecture]
 *       prompt: Combine the prerequisite reports for {{target}}.
 */

export const FLEET_RECIPE_VERSION = 1;

/** Hard caps so a recipe file cannot request unbounded execution. */
export const FLEET_RECIPE_LIMITS = {
  maxTasks: 32,
  maxSubRecipeDepth: 3,
  maxSteps: 25,
  maxToolCalls: 1000,
  maxTokens: 10_000_000,
  maxDurationMs: 4 * 60 * 60 * 1000,
} as const;

const budgetSchema = z
  .object({
    maxSteps: z.number().int().positive().max(FLEET_RECIPE_LIMITS.maxSteps),
    maxToolCalls: z
      .number()
      .int()
      .positive()
      .max(FLEET_RECIPE_LIMITS.maxToolCalls),
    maxInputTokens: z
      .number()
      .int()
      .positive()
      .max(FLEET_RECIPE_LIMITS.maxTokens),
    maxOutputTokens: z
      .number()
      .int()
      .positive()
      .max(FLEET_RECIPE_LIMITS.maxTokens),
    maxDurationMs: z
      .number()
      .int()
      .positive()
      .max(FLEET_RECIPE_LIMITS.maxDurationMs),
  })
  .partial()
  .strict();

export const fleetRecipeTaskSchema = z
  .object({
    id: z
      .string()
      .regex(
        /^[a-z][a-z0-9_-]*$/,
        "task id must start with a letter and use lowercase letters, digits, - or _",
      )
      .max(64),
    title: z.string().trim().min(1).max(120).optional(),
    /** Task template; {{input}} placeholders are substituted at launch. */
    prompt: z.string().trim().min(1).max(20000).optional(),
    /** Name of another fleet recipe to expand in place of this task. */
    recipe: z.string().trim().min(1).max(120).optional(),
    /** Input values passed to a sub-recipe; may use {{input}} templates. */
    inputs: z.record(z.string(), z.string().max(4000)).optional(),
    profile: z
      .enum(["researcher", "reviewer", "implementer", "tester", "integrator"])
      .optional(),
    capabilities: z
      .array(
        z.enum(["read", "search", "write", "shell", "inspectDiff", "runTests"]),
      )
      .optional(),
    /** Configured chat model title or model id preference. */
    model: z.string().trim().min(1).max(200).optional(),
    /** Provider preference, used when no model is named. */
    provider: z.string().trim().min(1).max(100).optional(),
    tools: z.array(z.string().trim().min(1)).max(32).optional(),
    files: z.array(z.string().trim().min(1)).max(64).optional(),
    directories: z.array(z.string().trim().min(1)).max(64).optional(),
    externalResources: z
      .array(
        z.enum(["docker", "database", "hardware", "shared-service", "network"]),
      )
      .optional(),
    dependsOn: z.array(z.string().trim().min(1)).max(32).optional(),
    onDependencyFailure: z.enum(["cancel", "run"]).optional(),
    /** Scheduler priority inside the resource pool (higher runs first). */
    priority: z.number().int().min(-100).max(100).optional(),
    /** Resource pool kind this task requires, if any. */
    resourceKind: z
      .enum(["local-gpu", "remote-gpu", "cloud", "cpu"])
      .optional(),
    budget: budgetSchema.optional(),
    /** Expected typed result status (#98); a mismatch fails the worker. */
    expectedResult: z.enum(["completed", "blocked", "failed"]).optional(),
  })
  .strict()
  .refine((task) => Boolean(task.prompt) !== Boolean(task.recipe), {
    message: "task needs exactly one of prompt or recipe",
  });

export type FleetRecipeTask = z.infer<typeof fleetRecipeTaskSchema>;

export const fleetRecipeInputSchema = z
  .object({
    name: z
      .string()
      .regex(/^[a-zA-Z][a-zA-Z0-9_]*$/, "input name must be an identifier")
      .max(64),
    description: z.string().trim().max(300).optional(),
    required: z.boolean().optional(),
    default: z.string().max(4000).optional(),
  })
  .strict();

export type FleetRecipeInput = z.infer<typeof fleetRecipeInputSchema>;

export const fleetRecipeSchema = z
  .object({
    version: z.literal(FLEET_RECIPE_VERSION),
    name: z
      .string()
      .regex(
        /^[a-z][a-z0-9_-]*$/,
        "recipe name must start with a letter and use lowercase letters, digits, - or _",
      )
      .max(64),
    description: z.string().trim().max(500).optional(),
    inputs: z.array(fleetRecipeInputSchema).max(16).optional(),
    /** Run-level execution budget, enforced across all workers. */
    budget: budgetSchema.optional(),
    tasks: z
      .array(fleetRecipeTaskSchema)
      .min(1)
      .max(FLEET_RECIPE_LIMITS.maxTasks),
  })
  .strict();

export type FleetRecipe = z.infer<typeof fleetRecipeSchema>;

/** Where a discovered recipe came from; workspace files are untrusted. */
export type FleetRecipeSource = "builtin" | "global" | "workspace";

export interface FleetRecipeProvenance {
  name: string;
  version: number;
  source: FleetRecipeSource;
  path?: string;
  /** SHA-256 of the recipe file content, when loaded from disk. */
  hash?: string;
}

export interface LoadedFleetRecipe {
  recipe: FleetRecipe;
  provenance: FleetRecipeProvenance;
}

export interface FleetRecipeLoadError {
  source: FleetRecipeSource;
  path?: string;
  message: string;
}

export interface FleetRecipeListResult {
  recipes: LoadedFleetRecipe[];
  errors: FleetRecipeLoadError[];
}

/**
 * Validate a parsed recipe beyond the schema: unique task and input
 * ids, dependency existence, dependency cycles, and profile or
 * capability escalation through the same resolveProfile the runtime
 * enforces (#109). Sub-recipe references are checked at expansion,
 * where the registry is known.
 */
export function validateFleetRecipe(recipe: FleetRecipe): FleetRecipe {
  const inputNames = new Set<string>();
  for (const input of recipe.inputs ?? []) {
    if (inputNames.has(input.name)) {
      throw new Error(`Duplicate recipe input "${input.name}"`);
    }
    inputNames.add(input.name);
    if (input.required && input.default !== undefined) {
      throw new Error(
        `Recipe input "${input.name}" cannot be both required and have a default`,
      );
    }
  }
  const ids = new Set<string>();
  for (const task of recipe.tasks) {
    if (ids.has(task.id)) {
      throw new Error(
        `Duplicate task id "${task.id}" in recipe "${recipe.name}"`,
      );
    }
    ids.add(task.id);
  }
  for (const task of recipe.tasks) {
    for (const dependency of task.dependsOn ?? []) {
      if (!ids.has(dependency)) {
        throw new Error(
          `Task "${task.id}" depends on unknown task "${dependency}" in recipe "${recipe.name}"`,
        );
      }
      if (dependency === task.id) {
        throw new Error(`Task "${task.id}" depends on itself`);
      }
    }
    if (!task.recipe) {
      // Rejects unknown profiles and capabilities the profile does not
      // grant, exactly as worker creation does.
      resolveProfile({
        profile: task.profile as WorkerProfileId | undefined,
        capabilities: task.capabilities as WorkerCapability[] | undefined,
        externalResources: task.externalResources as
          ExternalResource[] | undefined,
      });
    } else {
      // Execution fields belong to the sub-recipe's own tasks; setting
      // them on the referencing task would silently do nothing.
      const ignored = (
        [
          "profile",
          "capabilities",
          "model",
          "provider",
          "tools",
          "files",
          "directories",
          "externalResources",
          "priority",
          "resourceKind",
          "budget",
          "expectedResult",
        ] as const
      ).filter((field) => task[field] !== undefined);
      if (ignored.length) {
        throw new Error(
          `Task "${task.id}" references sub-recipe "${task.recipe}" and must not set: ${ignored.join(", ")}`,
        );
      }
    }
    // Template placeholders must name declared inputs, so a typo fails
    // at load time instead of at launch.
    const templates = [task.prompt ?? "", ...Object.values(task.inputs ?? {})];
    for (const template of templates) {
      for (const match of template.matchAll(
        /\{\{\s*([a-zA-Z][a-zA-Z0-9_]*)\s*\}\}/g,
      )) {
        if (!inputNames.has(match[1])) {
          throw new Error(
            `Task "${task.id}" uses undeclared input "${match[1]}" in recipe "${recipe.name}"`,
          );
        }
      }
    }
  }
  const visiting = new Set<string>();
  const done = new Set<string>();
  const byId = new Map(recipe.tasks.map((task) => [task.id, task]));
  const visit = (id: string, path: string[]) => {
    if (done.has(id)) return;
    if (visiting.has(id)) {
      throw new Error(
        `Dependency cycle in recipe "${recipe.name}": ${[...path.slice(path.indexOf(id)), id].join(" -> ")}`,
      );
    }
    visiting.add(id);
    for (const dependency of byId.get(id)?.dependsOn ?? []) {
      visit(dependency, [...path, id]);
    }
    visiting.delete(id);
    done.add(id);
  };
  recipe.tasks.forEach((task) => visit(task.id, []));
  return recipe;
}

export function parseFleetRecipe(raw: unknown): FleetRecipe {
  const parsed = fleetRecipeSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(
      parsed.error.issues
        .slice(0, 5)
        .map((issue) => `${issue.path.join(".") || "root"}: ${issue.message}`)
        .join("; "),
    );
  }
  return validateFleetRecipe(parsed.data);
}

/** Substitute {{name}} placeholders; unknown names are an error. */
export function renderFleetTemplate(
  template: string,
  inputs: Record<string, string>,
  context: string,
): string {
  return template.replace(
    /\{\{\s*([a-zA-Z][a-zA-Z0-9_]*)\s*\}\}/g,
    (_, name) => {
      if (!(name in inputs)) {
        throw new Error(`Missing input "${name}" for ${context}`);
      }
      return inputs[name];
    },
  );
}

/**
 * Resolve launch inputs against the recipe declaration: defaults fill
 * gaps, missing required inputs and undeclared inputs are rejected
 * before anything is queued.
 */
export function resolveFleetRecipeInputs(
  recipe: FleetRecipe,
  supplied: Record<string, string> = {},
): Record<string, string> {
  const declared = new Map(
    (recipe.inputs ?? []).map((input) => [input.name, input]),
  );
  for (const name of Object.keys(supplied)) {
    if (!declared.has(name)) {
      throw new Error(`Recipe "${recipe.name}" has no input "${name}"`);
    }
  }
  const resolved: Record<string, string> = {};
  for (const input of recipe.inputs ?? []) {
    const value = supplied[input.name] ?? input.default;
    if (value === undefined || value.trim() === "") {
      if (input.required) {
        throw new Error(
          `Recipe "${recipe.name}" requires input "${input.name}"`,
        );
      }
      continue;
    }
    resolved[input.name] = value;
  }
  return resolved;
}

export interface ExpandedFleetTask {
  /** Namespaced id, unique across sub-recipe expansion. */
  id: string;
  task: FleetRecipeTask;
  /** Expanded dependency ids. */
  dependsOn: string[];
  /** Inputs in scope for this task's templates. */
  inputs: Record<string, string>;
}

/**
 * Expand sub-recipes into a flat task list. A task that references a
 * recipe is replaced by that recipe's tasks with namespaced ids
 * ("<taskId>/<subTaskId>"); dependencies on the referencing task become
 * dependencies on every leaf task of the expansion, and the referencing
 * task's own dependencies apply to every root task of the expansion.
 * Cycles and nesting deeper than the cap are rejected.
 */
export function expandFleetRecipe(
  recipe: FleetRecipe,
  resolveSubRecipe: (name: string) => FleetRecipe | undefined,
  inputs: Record<string, string> = {},
): ExpandedFleetTask[] {
  const expand = (
    current: FleetRecipe,
    scope: Record<string, string>,
    prefix: string,
    stack: string[],
  ): ExpandedFleetTask[] => {
    if (stack.length > FLEET_RECIPE_LIMITS.maxSubRecipeDepth) {
      throw new Error(
        `Sub-recipe nesting deeper than ${FLEET_RECIPE_LIMITS.maxSubRecipeDepth}: ${stack.join(" -> ")}`,
      );
    }
    const expanded: ExpandedFleetTask[] = [];
    const leavesByTaskId = new Map<string, string[]>();
    const rootsByTaskId = new Map<string, string[]>();
    for (const task of current.tasks) {
      const id = prefix ? `${prefix}/${task.id}` : task.id;
      if (!task.recipe) {
        expanded.push({ id, task, dependsOn: [], inputs: scope });
        leavesByTaskId.set(task.id, [id]);
        rootsByTaskId.set(task.id, [id]);
        continue;
      }
      if (stack.includes(task.recipe)) {
        throw new Error(
          `Sub-recipe cycle: ${[...stack, task.recipe].join(" -> ")}`,
        );
      }
      const sub = resolveSubRecipe(task.recipe);
      if (!sub) {
        throw new Error(
          `Task "${task.id}" references unknown fleet recipe "${task.recipe}"`,
        );
      }
      const subSupplied = Object.fromEntries(
        Object.entries(task.inputs ?? {}).map(([name, value]) => [
          name,
          renderFleetTemplate(value, scope, `task "${task.id}"`),
        ]),
      );
      const subInputs = resolveFleetRecipeInputs(sub, subSupplied);
      const subExpanded = expand(sub, subInputs, id, [...stack, task.recipe]);
      expanded.push(...subExpanded);
      leavesByTaskId.set(
        task.id,
        subExpanded
          .filter(
            (entry) =>
              !subExpanded.some((other) => other.dependsOn.includes(entry.id)),
          )
          .map((entry) => entry.id),
      );
      rootsByTaskId.set(
        task.id,
        subExpanded
          .filter((entry) => entry.dependsOn.length === 0)
          .map((entry) => entry.id),
      );
    }
    // Wire dependencies declared at this level.
    for (const task of current.tasks) {
      const dependencies = (task.dependsOn ?? []).flatMap(
        (dependency) => leavesByTaskId.get(dependency) ?? [],
      );
      if (!dependencies.length) continue;
      for (const rootId of rootsByTaskId.get(task.id) ?? []) {
        const entry = expanded.find((candidate) => candidate.id === rootId)!;
        entry.dependsOn = [...new Set([...entry.dependsOn, ...dependencies])];
      }
    }
    return expanded;
  };
  const expanded = expand(recipe, inputs, "", [recipe.name]);
  if (expanded.length > FLEET_RECIPE_LIMITS.maxTasks) {
    throw new Error(
      `Expanded recipe "${recipe.name}" has ${expanded.length} tasks, over the limit of ${FLEET_RECIPE_LIMITS.maxTasks}`,
    );
  }
  return expanded;
}

/**
 * Convert expanded tasks to ordinary worker configs. Titles carry the
 * namespaced id so dependency references by title (the existing
 * WorkerConfig contract) stay unambiguous.
 */
export function fleetRecipeWorkerConfigs(
  expanded: ExpandedFleetTask[],
): WorkerConfig[] {
  const titleById = new Map(
    expanded.map((entry) => [
      entry.id,
      entry.task.title ? `${entry.task.title} (${entry.id})` : entry.id,
    ]),
  );
  return expanded.map((entry) => {
    const { task } = entry;
    const profile = resolveProfile({
      profile: task.profile as WorkerProfileId | undefined,
      capabilities: task.capabilities as WorkerCapability[] | undefined,
      externalResources: task.externalResources as
        ExternalResource[] | undefined,
    });
    const prompt = renderFleetTemplate(
      task.prompt ?? "",
      entry.inputs,
      `task "${entry.id}"`,
    );
    return {
      title: titleById.get(entry.id)!,
      prompt: task.expectedResult
        ? `${prompt}\n\nExpected result type: ${task.expectedResult}. Report that status in your structured result.`
        : prompt,
      model: task.model,
      provider: task.provider,
      tools: task.tools,
      files: task.files,
      directories: task.directories,
      profile: profile.id,
      capabilities: [...profile.capabilities],
      externalResources: task.externalResources as
        ExternalResource[] | undefined,
      budget: task.budget as ExecutionBudget | undefined,
      priority: task.priority,
      resourceKind: task.resourceKind,
      expectedResult: task.expectedResult,
      dependsOn: entry.dependsOn.map((id) => titleById.get(id)!),
      onDependencyFailure: task.onDependencyFailure,
    };
  });
}

/** Built-in example, inspectable and launchable from the GUI. */
export const BUILTIN_FLEET_RECIPES: FleetRecipe[] = [
  validateFleetRecipe({
    version: FLEET_RECIPE_VERSION,
    name: "code-review",
    description:
      "Architecture, security and test reviewers in parallel, then a synthesis worker combining their typed reports.",
    inputs: [
      {
        name: "target",
        description: "What to review, for example a folder, file or change",
        required: true,
      },
    ],
    tasks: [
      {
        id: "architecture",
        title: "Architecture review",
        profile: "reviewer",
        prompt:
          "Review the architecture of {{target}} in this workspace. Report structure, coupling and the riskiest design choices with file evidence. Do not change files.",
        budget: { maxSteps: 12 },
        expectedResult: "completed",
      },
      {
        id: "security",
        title: "Security review",
        profile: "reviewer",
        prompt:
          "Review {{target}} in this workspace for security problems: trust boundaries, secret handling, injection and unsafe execution. Report findings with file evidence. Do not change files.",
        budget: { maxSteps: 12 },
        expectedResult: "completed",
      },
      {
        id: "tests",
        title: "Test review",
        profile: "reviewer",
        prompt:
          "Review the tests covering {{target}} in this workspace. Report coverage gaps and brittle tests with file evidence. Do not change files.",
        budget: { maxSteps: 12 },
        expectedResult: "completed",
      },
      {
        id: "synthesis",
        title: "Synthesis",
        profile: "researcher",
        dependsOn: ["architecture", "security", "tests"],
        prompt:
          "Combine the prerequisite review reports for {{target}} into one prioritized summary. Keep only findings backed by evidence in those reports.",
        budget: { maxSteps: 8 },
        expectedResult: "completed",
      },
    ],
  }),
];
