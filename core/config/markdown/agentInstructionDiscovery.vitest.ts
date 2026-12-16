import { beforeEach, describe, expect, it, vi } from "vitest";
import { IDE } from "../..";
import { walkDirs } from "../../indexing/walkDir";
import { CodebaseRulesCache, loadCodebaseRules } from "./loadCodebaseRules";
import { loadMarkdownRules } from "./loadMarkdownRules";

vi.mock("../../indexing/walkDir", () => ({
  walkDirs: vi.fn(),
}));

vi.mock("../loadLocalAssistants", () => ({
  getAllDotContinueDefinitionFiles: vi.fn().mockResolvedValue([]),
}));

const contents: Record<string, string> = {
  "file:///ws-a/AGENTS.md": "root A",
  "file:///ws-a/CLAUDE.md": "claude A",
  "file:///ws-b/CLAUDE.md": "root B",
  "file:///ws-a/src/AGENTS.md": "nested src",
  "file:///ws-a/src/CLAUDE.md": "nested claude",
  "file:///ws-a/src/components/AGENT.md": "deep",
  "file:///ws-b/src/AGENTS.md": "nested B",
};

const mockIde = {
  fileExists: vi.fn(async (uri: string) => uri in contents),
  readFile: vi.fn(async (uri: string) => contents[uri] ?? ""),
  getWorkspaceDirs: vi.fn(async () => ["file:///ws-a", "file:///ws-b"]),
} as unknown as IDE;

describe("agent instruction discovery", () => {
  beforeEach(() => {
    vi.mocked(walkDirs).mockResolvedValue(Object.keys(contents));
  });

  it("loads a root agent file from every workspace with precedence", async () => {
    const { rules, errors } = await loadMarkdownRules(mockIde);
    expect(errors).toEqual([]);
    expect(rules.map((r) => r.sourceFile)).toEqual([
      "file:///ws-a/AGENTS.md",
      "file:///ws-b/CLAUDE.md",
    ]);
    // Multi-root: scoped, not always-apply (no cross-root leak).
    expect(rules.every((r) => r.alwaysApply === false)).toBe(true);
    expect(rules[0].scopeWorkspaceDirectory).toBe("file:///ws-a");
    expect(rules[1].scopeWorkspaceDirectory).toBe("file:///ws-b");
  });

  it("discovers nested agent files, skipping root and lower precedence", async () => {
    const { rules } = await loadCodebaseRules(mockIde);
    expect(rules.map((r) => r.sourceFile)).toEqual([
      "file:///ws-a/src/AGENTS.md",
      "file:///ws-a/src/components/AGENT.md",
      "file:///ws-b/src/AGENTS.md",
    ]);
    expect(rules.every((r) => r.source === "agentFile")).toBe(true);
    expect(rules[0].scopeDirectory).toBe("file:///ws-a/src");
    expect(rules[0].scopeWorkspaceDirectory).toBe("file:///ws-a");
    expect(rules[2].scopeWorkspaceDirectory).toBe("file:///ws-b");
  });

  it("cache update/remove handles create, precedence, delete (rename)", async () => {
    const cache = CodebaseRulesCache.getInstance();
    cache.rules = [];
    await cache.update(mockIde, "file:///ws-a/src/CLAUDE.md");
    expect(cache.rules.map((r) => r.sourceFile)).toEqual([
      "file:///ws-a/src/CLAUDE.md",
    ]);
    // Higher-precedence file created in same directory supersedes it.
    await cache.update(mockIde, "file:///ws-a/src/AGENTS.md");
    expect(cache.rules.map((r) => r.sourceFile)).toEqual([
      "file:///ws-a/src/AGENTS.md",
    ]);
    // Lower-precedence update does not displace it.
    await cache.update(mockIde, "file:///ws-a/src/CLAUDE.md");
    expect(cache.rules.map((r) => r.sourceFile)).toEqual([
      "file:///ws-a/src/AGENTS.md",
    ]);
    cache.remove("file:///ws-a/src/AGENTS.md");
    expect(cache.rules).toEqual([]);
    cache.rules = [];
  });
});
