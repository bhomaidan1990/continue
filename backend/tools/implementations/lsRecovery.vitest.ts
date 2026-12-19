import { beforeEach, describe, expect, test, vi } from "vitest";

import { lsTool } from "@continuedev/shared/tools/definitions/ls";

import { ToolExtras } from "../..";
import * as walkDirModule from "../../indexing/walkDir";
import { lsToolImpl } from "./lsTool";
import {
  MAX_DIRECTORY_ROOT_ENTRIES,
  resetMissingPathRecordsForTests,
} from "./missingFileRecovery";

vi.mock("../../indexing/walkDir");

// FileType: File = 1, Directory = 2.
const ROOT_ENTRIES: [string, number][] = [
  ["backend", 2],
  ["frontend", 2],
  ["shared", 2],
  ["README.md", 1],
  ["package.json", 1],
  [".env", 1],
];

function makeExtras(
  sessionId = "session-1",
  rootEntries: [string, number][] = ROOT_ENTRIES,
) {
  const existing = new Set([
    "file:///workspace",
    "file:///workspace/backend",
    "file:///workspace/frontend",
    "file:///workspace/shared",
    "file:///workspace/backend/tools",
    "file:///workspace/backend/util",
  ]);
  const listDir = vi.fn(async (uri: string) => {
    if (uri === "file:///workspace") {
      return rootEntries;
    }
    if (uri === "file:///workspace/backend") {
      return [
        ["tools", 2],
        ["util", 2],
        ["index.ts", 1],
      ] as [string, number][];
    }
    // Anything outside the workspace root (for example its parent)
    // would expose a similarly named sibling. Recovery must never
    // list it.
    return [["alist-sibling", 2]] as [string, number][];
  });
  const ide = {
    getWorkspaceDirs: async () => ["file:///workspace"],
    fileExists: async (uri: string) => existing.has(uri.replace(/\/+$/, "")),
    listDir,
  };
  const extras = { ide, sessionId } as unknown as ToolExtras;
  return { extras, listDir, existing };
}

async function lsError(
  args: Record<string, unknown>,
  extras: ToolExtras,
): Promise<string> {
  try {
    await lsToolImpl(args, extras);
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error("expected ls to throw");
}

beforeEach(() => {
  resetMissingPathRecordsForTests();
  vi.spyOn(walkDirModule, "walkDir").mockResolvedValue([
    "backend/",
    "README.md",
  ]);
});

describe("ls missing-directory recovery (issue #141)", () => {
  test("invented directory returns root listing and recovery guidance", async () => {
    const { extras, listDir } = makeExtras();
    const message = await lsError({ dirPath: "alist" }, extras);
    expect(message).toContain('Directory "alist" does not exist');
    expect(message).toContain("never invent directory names");
    expect(message).toContain('Workspace root (".") contains:');
    expect(message).toContain("- backend/");
    expect(message).toContain("- README.md");
    expect(message).not.toContain(".env");
    expect(message).toContain("answer now from the workspace root listing");
    expect(message).toContain('dirPath "."');
    expect(message).toContain(
      'do not call ls again for "alist" or for any name that is absent from a listing',
    );
    // No leak from outside the workspace root.
    expect(message).not.toContain("alist-sibling");
    for (const [uri] of listDir.mock.calls) {
      expect(uri.startsWith("file:///workspace")).toBe(true);
    }
  });

  test("near-miss directory gets did-you-mean suggestions", async () => {
    const { extras } = makeExtras();
    const message = await lsError({ dirPath: "backnd" }, extras);
    expect(message).toContain(
      "Did you mean one of these existing directories?",
    );
    expect(message).toContain("- backend");
  });

  test("nested missing directory suggests sibling directories", async () => {
    const { extras } = makeExtras();
    const message = await lsError({ dirPath: "backend/toolz" }, extras);
    expect(message).toContain("- backend/tools");
    expect(message).toContain('Workspace root (".") contains:');
  });

  test("root entries in the error are bounded", async () => {
    const many: [string, number][] = Array.from(
      { length: 60 },
      (_, i) => [`dir${i}`, 2] as [string, number],
    );
    const { extras } = makeExtras("session-1", many);
    const message = await lsError({ dirPath: "alist" }, extras);
    const rootSection = message.split('Workspace root (".") contains:')[1];
    const listed = rootSection
      .split("\n")
      .filter((line) => line.startsWith("- dir"));
    expect(listed.length).toBe(MAX_DIRECTORY_ROOT_ENTRIES);
    expect(message).toContain("root listing truncated");
  });

  test("identical repeat in same session is blocked without re-listing", async () => {
    const { extras, listDir } = makeExtras();
    await lsError({ dirPath: "alist" }, extras);
    const callsAfterFirst = listDir.mock.calls.length;
    const message = await lsError({ dirPath: "alist" }, extras);
    expect(message).toMatch(/already failed in this session.*blocked/s);
    expect(message).toContain("- backend/");
    expect(listDir.mock.calls.length).toBe(callsAfterFirst);
  });

  test("repeat guard is per session and clears once the directory exists", async () => {
    const { extras, existing } = makeExtras("session-a");
    await lsError({ dirPath: "alist" }, extras);

    const { extras: otherSession } = makeExtras("session-b");
    const otherMessage = await lsError({ dirPath: "alist" }, otherSession);
    expect(otherMessage).not.toContain("blocked");

    existing.add("file:///workspace/alist");
    const result = await lsToolImpl({ dirPath: "alist" }, extras);
    expect(result[0].content).toContain("backend/");
  });

  test("existing directory and workspace root still list normally", async () => {
    const { extras } = makeExtras();
    const root = await lsToolImpl({}, extras);
    expect(root[0].content).toContain("README.md");
    const backend = await lsToolImpl({ dirPath: "backend" }, extras);
    expect(backend[0].content).toContain("backend/");
  });

  test("absolute missing directory inside workspace gets root recovery", async () => {
    const { extras } = makeExtras();
    const message = await lsError({ dirPath: "/workspace/alist" }, extras);
    expect(message).toContain('Directory "alist" does not exist');
    expect(message).toContain("- backend/");
    expect(message).not.toContain("alist-sibling");
  });

  test("absolute directory outside workspace is not pre-empted", async () => {
    // fileExists cannot distinguish denied from missing outside the
    // workspace and listDir owns read approval, so ls must reach the
    // walk instead of throwing a missing-directory error.
    const { extras, listDir } = makeExtras();
    const result = await lsToolImpl({ dirPath: "/elsewhere/real" }, extras);
    expect(result[0].content).toContain("README.md");
    expect(listDir).not.toHaveBeenCalled();
  });

  test("parent-escaping directory gets no suggestions or root entries", async () => {
    const { extras, listDir } = makeExtras();
    const message = await lsError({ dirPath: "../alist" }, extras);
    expect(message).toContain("never invent directory names");
    expect(message).not.toContain("alist-sibling");
    expect(message).not.toContain('Workspace root (".") contains:');
    expect(listDir).not.toHaveBeenCalled();
  });
});

describe("ls tool prompt grounding", () => {
  test("description forbids invented directory names", () => {
    const description = lsTool.function.description ?? "";
    expect(description).toContain("Never invent or guess a directory name");
    expect(description).toContain('use dirPath "."');
    expect(description).toContain("copied exactly from an earlier listing");
    expect(description).toContain(
      "do not call ls for it; answer from that listing instead",
    );
    expect(
      lsTool.function.parameters?.properties?.dirPath.description,
    ).toContain("Never a guessed or invented directory name");
    expect(lsTool.systemMessageDescription?.prefix).toContain(
      "Never invent directory names",
    );
  });
});
