import { ContextTokenBreakdown } from "@continuedev/shared";
import { describe, expect, it } from "vitest";
import {
  categoryRows,
  formatTokens,
  parseAutoCompactThresholdInput,
} from "./format";

const breakdown: ContextTokenBreakdown = {
  categories: {
    system: 1000,
    summary: 500,
    user: 2000,
    assistant: 3000,
    thinking: 0,
    toolOutputs: 4000,
    toolDefinitions: 1500,
    other: 0,
  },
  totalTokens: 12000,
  contextLength: 32768,
  availableTokens: 30000,
  contextPercentage: 0.4,
  prunedTokens: 0,
  summarizedToolOutputs: 0,
};

describe("categoryRows", () => {
  it("sorts descending, drops zero categories, percents sum to 100", () => {
    const rows = categoryRows(breakdown);
    expect(rows.map((r) => r.category)).toEqual([
      "toolOutputs",
      "assistant",
      "user",
      "toolDefinitions",
      "system",
      "summary",
    ]);
    const totalPercent = rows.reduce((s, r) => s + r.percentOfTotal, 0);
    expect(totalPercent).toBeCloseTo(100);
    const availablePercent = rows.reduce((s, r) => s + r.percentOfAvailable, 0);
    expect(availablePercent).toBeCloseTo(40);
  });
});

describe("formatTokens", () => {
  it("formats compactly", () => {
    expect(formatTokens(999)).toBe("999");
    expect(formatTokens(1000)).toBe("1k");
    expect(formatTokens(32768)).toBe("32.8k");
  });
});

describe("parseAutoCompactThresholdInput", () => {
  it("accepts in-range values incl. default 80 and bounds 50/95", () => {
    expect(parseAutoCompactThresholdInput("80")).toBe(80);
    expect(parseAutoCompactThresholdInput("50")).toBe(50);
    expect(parseAutoCompactThresholdInput(" 95 ")).toBe(95);
  });

  it("clamps out-of-range and rounds", () => {
    expect(parseAutoCompactThresholdInput("5")).toBe(50);
    expect(parseAutoCompactThresholdInput("500")).toBe(95);
    expect(parseAutoCompactThresholdInput("72.6")).toBe(73);
  });

  it("rejects empty/non-numeric so caller reverts", () => {
    expect(parseAutoCompactThresholdInput("")).toBeUndefined();
    expect(parseAutoCompactThresholdInput("  ")).toBeUndefined();
    expect(parseAutoCompactThresholdInput("abc")).toBeUndefined();
  });
});
