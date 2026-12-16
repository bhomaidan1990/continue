import { ToolCallState } from "@continuedev/shared";
import { describe, expect, it } from "vitest";
import { describeToolCallMeta } from "./ToolCallMeta";

const base = {
  toolCallId: "1",
  toolCall: {
    id: "1",
    type: "function",
    function: { name: "x", arguments: "{}" },
  },
  parsedArgs: {},
} as unknown as ToolCallState;

describe("describeToolCallMeta", () => {
  it("shows result count and duration for a finished multi-result call", () => {
    const state = {
      ...base,
      status: "done",
      startedAt: 1000,
      endedAt: 2800,
      output: [1, 2, 3, 4, 5].map((i) => ({
        name: `r${i}`,
        description: "",
        content: "x",
      })),
    } as ToolCallState;
    expect(describeToolCallMeta(state, 0)).toBe("5 results · 1.8s");
  });

  it("shows line count for a single result", () => {
    const state = {
      ...base,
      status: "done",
      startedAt: 1000,
      endedAt: 1100,
      output: [{ name: "f", description: "", content: "a\nb\nc" }],
    } as ToolCallState;
    expect(describeToolCallMeta(state, 0)).toBe("3 lines · 0.1s");
  });

  it("shows elapsed seconds with one decimal while running", () => {
    const state = {
      ...base,
      status: "calling",
      startedAt: 1000,
    } as ToolCallState;
    expect(describeToolCallMeta(state, 13500)).toBe("12.5s");
  });
});
