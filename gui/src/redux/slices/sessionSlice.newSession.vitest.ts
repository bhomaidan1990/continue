import { describe, expect, it } from "vitest";
import {
  INITIAL_SESSION_STATE,
  newSession,
  sessionSlice,
} from "./sessionSlice";

describe("sessionSlice newSession", () => {
  it("clears transient composer and edit state and starts a new chat in Agent mode", () => {
    const initial = {
      ...INITIAL_SESSION_STATE,
      mode: "plan" as const,
      isInEdit: true,
      mainEditorContentTrigger: {
        type: "doc",
        content: [{ type: "paragraph" }],
      },
      newestToolbarPreviewForInput: { input: "preview" },
      compactionLoading: { 1: true },
    };

    const next = sessionSlice.reducer(initial, newSession());

    expect(next.mode).toBe("agent");
    expect(next.isInEdit).toBe(false);
    expect(next.mainEditorContentTrigger).toBeUndefined();
    expect(next.newestToolbarPreviewForInput).toEqual({});
    expect(next.compactionLoading).toEqual({});
  });

  it("restores the saved mode when loading a session", () => {
    const next = sessionSlice.reducer(
      { ...INITIAL_SESSION_STATE, mode: "agent" as const },
      newSession({
        sessionId: "session-plan",
        title: "Plan session",
        workspaceDirectory: "/workspace",
        history: [],
        mode: "plan",
      }),
    );

    expect(next.mode).toBe("plan");
    expect(next.id).toBe("session-plan");
  });
});
