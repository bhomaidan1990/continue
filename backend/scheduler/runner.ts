import { randomUUID } from "node:crypto";

import type { ConfigHandler } from "../config/ConfigHandler";

import {
  assertUnattendedRecipeAllowed,
  RecipeDeniedError,
  ResolvedRunRecipe,
  resolveRunRecipe,
} from "./recipeApply";
import {
  DEFAULT_RUN_TIMEOUT_MS,
  RunTrigger,
  Schedule,
  ScheduleRun,
} from "@continuedev/shared/scheduler/types";

/**
 * A headless run executor: prompt in, text out. Injected so the scheduler
 * and CLI can be tested with a mock and no model configured.
 */
export interface RunExecutor {
  readonly label: string;
  execute(input: {
    prompt: string;
    /** Schedule/CLI model override; recipe model is in `recipe`. */
    modelTitle?: string;
    workspaceDir?: string;
    signal: AbortSignal;
    /**
     * Resolved recipe declarations. Executors MUST validate them with
     * assertUnattendedRecipeAllowed (mock: ceilings only; config: full
     * model/MCP/context checks) before calling any model.
     */
    recipe: ResolvedRunRecipe;
  }): Promise<{ output: string; modelTitle?: string }>;
}

/** Deterministic executor for smoke tests / CI without a model. */
export function createMockExecutor(): RunExecutor {
  return {
    label: "mock",
    async execute({ prompt, modelTitle, recipe }) {
      const effective = assertUnattendedRecipeAllowed(recipe, {
        modelOverride: modelTitle,
      });
      return { output: `MOCK: ${prompt}`, modelTitle: effective ?? "mock" };
    },
  };
}

/**
 * Real executor backed by the user's configured chat model.
 *
 * Unattended-safety contract:
 * - Chat-only: no `tools` are passed in completion options, so the model
 *   cannot invoke tools/MCP during a scheduled or headless run and no
 *   tool-approval prompt is bypassed (there is nobody to approve).
 * - Config loads through the normal ConfigHandler path, so MCP workspace
 *   trust (#24) and tool pinning (#25) apply exactly as in the GUI; this
 *   code never grants trust or starts an untrusted workspace MCP server.
 * - Permission defaults are untouched: nothing here widens what the
 *   interactive agent may do.
 */
export function createConfigExecutor(
  configHandler: ConfigHandler,
  opts: {
    /** Workspace MCP servers the trust filter refused to start. Injected
     * so importing this module stays light for --mock/CLI listing. */
    untrustedMcpServers?: () => { id: string; name: string }[];
  } = {},
): RunExecutor {
  return {
    label: "config",
    async execute({ prompt, modelTitle, signal, recipe }) {
      const { config } = await configHandler.loadConfig();
      if (!config) {
        throw new Error(
          "No Continue config loaded; configure a chat model first (or use --mock)",
        );
      }
      const candidates = config.modelsByRole.chat ?? [];
      // Fail-closed recipe application: named model must exist (no silent
      // fallback), named MCP must be configured/connected/trusted, and
      // agent/MCP/context tool use is denied unattended (see recipeApply).
      const effectiveModelTitle = assertUnattendedRecipeAllowed(recipe, {
        modelOverride: modelTitle,
        config: {
          chatModels: candidates.map((m) => ({
            title: m.title,
            model: m.model,
          })),
          selectedChatModelTitle:
            config.selectedModelByRole.chat?.title ?? undefined,
          mcpServers: (config.mcpServerStatuses ?? []).map((s) => ({
            id: s.id,
            name: s.name,
            status: s.status,
          })),
          untrustedMcpServers: opts.untrustedMcpServers?.() ?? [],
          contextProviders: (config.contextProviders ?? []).map((p) => ({
            title: p.description.title,
            displayTitle: p.description.displayTitle,
          })),
        },
      });
      const model = candidates.find((m) => m.title === effectiveModelTitle);
      if (!model) {
        // Validation passed but selection vanished: still fail, never guess.
        throw new Error(
          `Chat model "${effectiveModelTitle}" is no longer in config`,
        );
      }
      let output = "";
      const gen = model.streamChat(
        [{ role: "user", content: prompt }],
        signal,
        {}, // no tools: unattended runs must not bypass approvals/trust
      );
      for await (const chunk of gen) {
        if (chunk.role !== "assistant") continue;
        if (typeof chunk.content === "string") {
          output += chunk.content;
        } else if (Array.isArray(chunk.content)) {
          for (const part of chunk.content) {
            if (part.type === "text") output += part.text;
          }
        }
      }
      return { output, modelTitle: model.title };
    },
  };
}

export interface HeadlessRunInput {
  name: string;
  prompt?: string;
  recipePath?: string;
  params?: Record<string, string>;
  workspaceDir?: string;
  modelTitle?: string;
  timeoutMs?: number;
  trigger: RunTrigger;
  scheduleId?: string | null;
}

/**
 * Execute one headless run and return its record. Never throws for run
 * failures: they are captured as status "failed" + exitCode 1 so callers
 * (scheduler, CLI) can persist/report uniformly.
 */
export async function executeHeadlessRun(
  executor: RunExecutor,
  input: HeadlessRunInput,
  onUpdate?: (run: ScheduleRun) => void,
): Promise<ScheduleRun> {
  const run: ScheduleRun = {
    id: randomUUID(),
    scheduleId: input.scheduleId ?? null,
    scheduleName: input.name,
    trigger: input.trigger,
    status: "running",
    startedAt: new Date().toISOString(),
  };
  onUpdate?.({ ...run });
  const timeoutMs = input.timeoutMs ?? DEFAULT_RUN_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const recipe = resolveRunRecipe(input);
    run.recipeName = recipe.recipeName;
    run.mode = recipe.mode;
    run.mcpServers = recipe.mcpServers;
    const result = await Promise.race([
      executor.execute({
        prompt: recipe.prompt,
        modelTitle: input.modelTitle,
        workspaceDir: input.workspaceDir,
        signal: controller.signal,
        recipe,
      }),
      new Promise<never>((_, reject) => {
        controller.signal.addEventListener("abort", () =>
          reject(new Error(`Run timed out after ${timeoutMs}ms`)),
        );
      }),
    ]);
    run.status = "succeeded";
    run.exitCode = 0;
    run.output = result.output;
    run.modelTitle = result.modelTitle;
  } catch (err) {
    run.recipeDenied = err instanceof RecipeDeniedError;
    run.status = "failed";
    run.exitCode = 1;
    run.error = err instanceof Error ? err.message : String(err);
  } finally {
    clearTimeout(timer);
    run.finishedAt = new Date().toISOString();
    onUpdate?.({ ...run });
  }
  return run;
}

export function scheduleToRunInput(
  schedule: Schedule,
  trigger: RunTrigger,
): HeadlessRunInput {
  return {
    name: schedule.name,
    prompt: schedule.prompt,
    recipePath: schedule.recipePath,
    params: schedule.params,
    workspaceDir: schedule.workspaceDir,
    modelTitle: schedule.modelTitle,
    timeoutMs: schedule.timeoutMs,
    trigger,
    scheduleId: schedule.id,
  };
}
