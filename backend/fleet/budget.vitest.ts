import { describe, expect, it } from "vitest";

import {
  assertEnforceable,
  budgetLine,
  budgetUse,
  exceededBudget,
  parseBudget,
} from "./budget";

describe("budget helpers", () => {
  it("parses positive limits only and converts seconds", () => {
    expect(
      parseBudget({
        maxSteps: 3,
        maxToolCalls: -1,
        maxInputTokens: "9",
        maxDurationSeconds: 2,
        other: 1,
      }),
    ).toEqual({ maxSteps: 3, maxDurationMs: 2000 });
    expect(parseBudget({ maxSteps: 0 })).toBeUndefined();
    expect(parseBudget("x")).toBeUndefined();
  });

  it("sums every attempt and stops only after a limit is crossed", () => {
    const worker = {
      attempts: [
        {
          startedAt: 0,
          endedAt: 10,
          usage: { modelCalls: 2, toolCalls: 1, inputTokens: 50 },
        },
        { startedAt: 20, usage: { modelCalls: 1, toolCalls: 0 } },
      ],
    } as any;
    const use = budgetUse([worker], 25);
    expect(use).toEqual({
      steps: 3,
      toolCalls: 1,
      inputTokens: 50,
      outputTokens: 0,
      durationMs: 15,
    });
    expect(exceededBudget({ maxSteps: 3 }, use)).toBeUndefined();
    expect(exceededBudget({ maxSteps: 2 }, use)).toBe("steps 3 > 2");
    expect(budgetLine({ maxSteps: 4, maxDurationMs: 100 }, use)).toBe(
      "steps 3/4, durationMs 15/100",
    );
  });

  it("refuses cost limits that cannot be enforced", () => {
    expect(() => assertEnforceable({ maxCostUsd: 1 })).toThrow(
      "maxCostUsd cannot be enforced",
    );
    expect(() => assertEnforceable({ maxSteps: 1 })).not.toThrow();
  });
});
