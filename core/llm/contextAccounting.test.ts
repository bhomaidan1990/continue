import { ChatMessage, Tool } from "../index.js";
import {
  CONTEXT_TOKEN_CATEGORIES,
  computeContextTokenBreakdown,
} from "./contextAccounting.js";

// Deterministic fake counters: 1 token per 4 chars + 4 framing tokens.
const counters = {
  countMessageTokens: (m: ChatMessage) =>
    4 +
    Math.ceil(
      (typeof m.content === "string" ? m.content.length : 0) / 4,
    ),
  countTextTokens: (text: string) => Math.ceil(text.length / 4),
  countToolDefinitionTokens: (tools: Tool[]) => tools.length * 25,
};

describe("computeContextTokenBreakdown", () => {
  it("categories sum to the total and percentage uses available tokens", () => {
    const messages: ChatMessage[] = [
      {
        role: "system",
        content:
          "You are helpful. Rules here.\n\nPrevious conversation summary:\n\n" +
          "s".repeat(400),
      },
      { role: "user", content: "u".repeat(200) },
      { role: "assistant", content: "a".repeat(200) },
      { role: "tool", content: "t".repeat(400), toolCallId: "1" },
      { role: "thinking", content: "h".repeat(40) },
    ];
    const tools = [{}, {}] as Tool[];
    const breakdown = computeContextTokenBreakdown({
      counters,
      messages,
      tools,
      contextLength: 32768,
      availableTokens: 30000,
      prunedTokens: 123,
      summarizedToolOutputs: 2,
    });

    const sum = CONTEXT_TOKEN_CATEGORIES.reduce(
      (acc, c) => acc + breakdown.categories[c],
      0,
    );
    expect(sum).toBe(breakdown.totalTokens);
    expect(breakdown.categories.summary).toBeGreaterThan(90);
    expect(breakdown.categories.system).toBeGreaterThan(0);
    expect(breakdown.categories.system).toBeLessThan(
      breakdown.categories.summary,
    );
    expect(breakdown.categories.toolOutputs).toBe(104);
    expect(breakdown.categories.toolDefinitions).toBe(50);
    expect(breakdown.contextPercentage).toBeCloseTo(
      breakdown.totalTokens / 30000,
    );
    expect(breakdown.prunedTokens).toBe(123);
    expect(breakdown.summarizedToolOutputs).toBe(2);
  });

  it("handles empty messages and no tools", () => {
    const breakdown = computeContextTokenBreakdown({
      counters,
      messages: [],
      availableTokens: 1000,
    });
    expect(breakdown.totalTokens).toBe(0);
    expect(breakdown.contextPercentage).toBe(0);
  });
});
