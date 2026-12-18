import { ExecutionBudget, Worker } from "@continuedev/shared/fleet/types";

export interface BudgetUse {
  steps: number;
  toolCalls: number;
  inputTokens: number;
  outputTokens: number;
  durationMs: number;
}

const LIMITS = [
  ["maxSteps", "steps"],
  ["maxToolCalls", "toolCalls"],
  ["maxInputTokens", "inputTokens"],
  ["maxOutputTokens", "outputTokens"],
  ["maxDurationMs", "durationMs"],
] as const;

export function budgetUse(workers: Worker[], now: number): BudgetUse {
  const use: BudgetUse = {
    steps: 0,
    toolCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    durationMs: 0,
  };
  for (const attempt of workers.flatMap((worker) => worker.attempts)) {
    use.steps += attempt.usage?.modelCalls ?? 0;
    use.toolCalls += attempt.usage?.toolCalls ?? 0;
    use.inputTokens += attempt.usage?.inputTokens ?? 0;
    use.outputTokens += attempt.usage?.outputTokens ?? 0;
    if (attempt.startedAt !== undefined) {
      use.durationMs += (attempt.endedAt ?? now) - attempt.startedAt;
    }
  }
  return use;
}

export function exceededBudget(
  budget: ExecutionBudget | undefined,
  use: BudgetUse,
): string | undefined {
  for (const [limit, key] of LIMITS) {
    const max = budget?.[limit];
    if (max !== undefined && use[key] > max) {
      return `${key} ${use[key]} > ${max}`;
    }
  }
  return undefined;
}

export function budgetLine(budget: ExecutionBudget, use: BudgetUse): string {
  return LIMITS.flatMap(([limit, key]) =>
    budget[limit] === undefined ? [] : [`${key} ${use[key]}/${budget[limit]}`],
  ).join(", ");
}

export function assertEnforceable(budget: ExecutionBudget | undefined): void {
  if (budget?.maxCostUsd !== undefined) {
    throw new Error(
      "maxCostUsd cannot be enforced: no provider reports cost to Continue. Use token limits instead.",
    );
  }
}

export function parseBudget(raw: unknown): ExecutionBudget | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const input = raw as Record<string, unknown>;
  const positive = (value: unknown) =>
    typeof value === "number" && Number.isFinite(value) && value > 0
      ? value
      : undefined;
  const budget: ExecutionBudget = {
    maxSteps: positive(input.maxSteps),
    maxToolCalls: positive(input.maxToolCalls),
    maxInputTokens: positive(input.maxInputTokens),
    maxOutputTokens: positive(input.maxOutputTokens),
    maxDurationMs:
      positive(input.maxDurationSeconds) &&
      Number(input.maxDurationSeconds) * 1000,
    maxCostUsd: positive(input.maxCostUsd),
  };
  const defined = Object.fromEntries(
    Object.entries(budget).filter(([, value]) => value !== undefined),
  );
  return Object.keys(defined).length ? defined : undefined;
}
