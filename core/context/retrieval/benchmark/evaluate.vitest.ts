import { describe, expect, it } from "vitest";

import { evaluateRetrievalCases } from "./evaluate.mjs";

describe("retrieval benchmark evaluator", () => {
  it("compares legacy and listwise context using hit rate, recall, and MRR", () => {
    const result = evaluateRetrievalCases(
      [
        {
          query: "find the parser",
          expectedPaths: ["src/parser.ts", "src/tokenizer.ts"],
          baselinePaths: ["src/other.ts", "src/parser.ts"],
          selectedPaths: ["src/tokenizer.ts", "src/parser.ts"],
        },
        {
          query: "fix the cache",
          expectedPaths: ["src/cache.ts"],
          baselinePaths: ["src/cache.ts"],
          selectedPaths: ["src/other.ts"],
        },
      ],
      2,
    );

    expect(result.queries).toBe(2);
    expect(result.baseline.hits).toBe(2);
    expect(result.listwise.hits).toBe(1);
    expect(result.baseline.recall).toBeCloseTo(2 / 3);
    expect(result.listwise.recall).toBeCloseTo(2 / 3);
    expect(result.baseline.mrr).toBe(0.75);
    expect(result.listwise.mrr).toBe(0.5);
    expect(result.delta.hits).toBe(-1);
  });

  it("rejects empty or incomplete benchmark inputs", () => {
    expect(() => evaluateRetrievalCases([])).toThrow();
    expect(() =>
      evaluateRetrievalCases([
        {
          query: "missing fields",
          expectedPaths: [],
          baselinePaths: [],
          selectedPaths: [],
        },
      ]),
    ).toThrow();
  });
});
