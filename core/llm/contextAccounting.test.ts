import { ChatMessage, Tool } from "../index.js";
import {
  CONTEXT_TOKEN_CATEGORIES,
  computeContextTokenBreakdown,
} from "./contextAccounting.js";

// Deterministic fake counters: 1 token per 4 chars + 4 framing tokens.
const counters = {
  countMessageTokens: (m: ChatMessage) =>
    4 + Math.ceil((typeof m.content === "string" ? m.content.length : 0) / 4),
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

import { compileChatMessages } from "./countTokens.js";

describe("compileChatMessages breakdown (32k model)", () => {
  it("categories sum to request tokens and old tool outputs are summarized", () => {
    const bigTool = (id: string): ChatMessage => ({
      role: "tool",
      content: `output ${id}\n` + "log line with some words here\n".repeat(400),
      toolCallId: id,
    });
    const messages: ChatMessage[] = [
      { role: "system", content: "You are a coding assistant." },
      { role: "user", content: "start" },
      {
        role: "assistant",
        content: "calling tools",
        toolCalls: [
          {
            id: "1",
            type: "function",
            function: { name: "run", arguments: "{}" },
          },
        ] as any,
      },
      bigTool("1"),
      bigTool("2"),
      bigTool("3"),
      bigTool("4"),
      bigTool("5"),
      bigTool("6"),
      { role: "user", content: "continue please" },
    ];
    const result = compileChatMessages({
      modelName: "llama2",
      msgs: messages,
      knownContextLength: 32768,
      maxTokens: 4096,
      supportsImages: false,
      tools: [
        {
          type: "function",
          function: {
            name: "run",
            description: "run a command",
            parameters: { type: "object", properties: {} },
          },
        } as any,
      ],
    });
    expect(result.breakdown).toBeDefined();
    const breakdown = result.breakdown!;
    const sum = CONTEXT_TOKEN_CATEGORIES.reduce(
      (acc, c) => acc + breakdown.categories[c],
      0,
    );
    expect(sum).toBe(breakdown.totalTokens);
    // Breakdown total matches the reported context percentage.
    expect(breakdown.contextPercentage).toBeCloseTo(
      result.contextPercentage,
      5,
    );
    expect(breakdown.summarizedToolOutputs).toBeGreaterThan(0);
    expect(breakdown.categories.toolOutputs).toBeGreaterThan(0);
    expect(breakdown.categories.toolDefinitions).toBeGreaterThan(0);
    // Original messages untouched (history keeps full tool outputs).
    expect((messages[3].content as string).length).toBeGreaterThan(5000);
    const sentOld = result.compiledChatMessages.find(
      (m) => m.role === "tool" && m.toolCallId === "1",
    );
    if (sentOld) {
      expect(sentOld.content as string).toContain("summarized");
    }
  });
});
