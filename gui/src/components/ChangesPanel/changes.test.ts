import { ApplyState, ToolCallState } from "core";
import { BuiltInToolNames } from "core/tools/builtIn";
import { describe, expect, it } from "vitest";
import {
  getReviewableApplyStates,
  groupConversationFileChanges,
  groupPendingFileChanges,
} from "./changes";

describe("Changes panel grouping", () => {
  it("groups pending operations by filepath and preserves their stream IDs", () => {
    const states: ApplyState[] = [
      {
        streamId: "a",
        filepath: "/workspace/src/a.ts",
        status: "done",
        numDiffs: 2,
      },
      {
        streamId: "b",
        filepath: "/workspace/src/b.ts",
        status: "streaming",
        numDiffs: 1,
      },
      {
        streamId: "c",
        filepath: "/workspace/src/a.ts",
        status: "done",
        numDiffs: 3,
      },
      {
        streamId: "d",
        filepath: "/workspace/src/old.ts",
        status: "closed",
        numDiffs: 4,
      },
    ];

    const groups = groupPendingFileChanges(states);

    expect(groups).toHaveLength(2);
    expect(groups[0]).toMatchObject({
      filepath: "/workspace/src/a.ts",
      diffCount: 5,
      applyStates: [{ streamId: "a" }, { streamId: "c" }],
    });
    expect(groups[1]).toMatchObject({
      filepath: "/workspace/src/b.ts",
      diffCount: 1,
    });
  });

  it("includes successfully created files without inventing review actions", () => {
    const createdFileToolCall = {
      status: "done",
      toolCall: {
        function: { name: BuiltInToolNames.CreateNewFile },
      },
      output: [
        {
          name: "newFeature.ts",
          description: "/workspace/src/newFeature.ts",
          content: "File created successfully",
          uri: {
            type: "file",
            value: "/workspace/src/newFeature.ts",
          },
        },
      ],
    } as unknown as ToolCallState;

    const files = groupConversationFileChanges([], [createdFileToolCall]);

    expect(files).toEqual([
      {
        filepath: "/workspace/src/newFeature.ts",
        applyStates: [],
        diffCount: 1,
        created: true,
      },
    ]);
  });

  it("exposes only completed diffs to accept/reject controls", () => {
    const states: ApplyState[] = [
      { streamId: "done", filepath: "a.ts", status: "done" },
      { streamId: "streaming", filepath: "b.ts", status: "streaming" },
      { streamId: "closed", filepath: "c.ts", status: "closed" },
    ];

    expect(
      getReviewableApplyStates(states).map((state) => state.streamId),
    ).toEqual(["done"]);
  });
});
