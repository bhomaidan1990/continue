import { Session } from "@continuedev/shared";
import { afterEach, describe, expect, it } from "vitest";
import {
  INITIAL_SESSION_STATE,
  newSession,
  sessionSlice,
} from "../slices/sessionSlice";
import { resolveSessionForWorkspace } from "./session";

function makeSession(workspaceDirectory: string): Session {
  return {
    sessionId: "session-a",
    title: "Skill review",
    workspaceDirectory,
    history: [
      {
        message: { role: "user", content: "review the skill file" },
        contextItems: [],
      },
      {
        message: { role: "assistant", content: "done" },
        contextItems: [],
      },
    ] as Session["history"],
  };
}

describe("resolveSessionForWorkspace", () => {
  afterEach(() => {
    (window as any).workspacePaths = undefined;
  });

  it("keeps a foreign-workspace session out and starts fresh with a notice", () => {
    (window as any).workspacePaths = ["file:///home/belal/Deutsch/vokable"];
    const actions: any[] = [];
    const resolved = resolveSessionForWorkspace(
      (action) => actions.push(action),
      makeSession("file:///home/belal/workspace/continue"),
      false,
    );
    expect(resolved).toBeNull();
    expect(actions.map((a) => a.type)).toEqual([
      "session/newSession",
      "session/setWorkspaceSwitchNotice",
    ]);
    expect(actions[1].payload).toEqual({
      fromWorkspace: "/home/belal/workspace/continue",
      toWorkspace: "/home/belal/Deutsch/vokable",
      preservedSessionId: "session-a",
    });
  });

  it("loads a session from the current workspace untouched", () => {
    (window as any).workspacePaths = ["file:///home/belal/workspace/continue"];
    const actions: any[] = [];
    const session = makeSession("/home/belal/workspace/continue");
    const resolved = resolveSessionForWorkspace(
      (action) => actions.push(action),
      session,
      false,
    );
    expect(resolved).toBe(session);
    expect(actions).toEqual([]);
  });

  it("adopts a legacy session only on explicit open", () => {
    (window as any).workspacePaths = ["file:///home/belal/workspace/continue"];
    const legacy = makeSession("");
    const adopted = resolveSessionForWorkspace(() => {}, legacy, true);
    expect(adopted?.workspaceDirectory).toBe("/home/belal/workspace/continue");
    const actions: any[] = [];
    const automatic = resolveSessionForWorkspace(
      (action) => actions.push(action),
      legacy,
      false,
    );
    expect(automatic).toBeNull();
    expect(actions[1].payload.fromWorkspace).toBe("");
  });
});

describe("session workspace ownership in the slice", () => {
  afterEach(() => {
    (window as any).workspacePaths = undefined;
  });

  it("stamps a brand-new session with the open workspace", () => {
    (window as any).workspacePaths = ["file:///home/belal/Deutsch/vokable"];
    const next = sessionSlice.reducer(INITIAL_SESSION_STATE, newSession());
    expect(next.workspaceDirectory).toBe("file:///home/belal/Deutsch/vokable");
    expect(next.history).toEqual([]);
  });

  it("keeps the recorded workspace when loading a session", () => {
    (window as any).workspacePaths = ["file:///home/belal/Deutsch/vokable"];
    const next = sessionSlice.reducer(
      INITIAL_SESSION_STATE,
      newSession(makeSession("file:///home/belal/workspace/continue")),
    );
    expect(next.workspaceDirectory).toBe(
      "file:///home/belal/workspace/continue",
    );
  });
});
