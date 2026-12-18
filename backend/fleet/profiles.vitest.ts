import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { FleetService } from "./fleetService";
import {
  authorizeWorkerToolCall,
  profileToolNames,
  resolveProfile,
  WORKER_PROFILES,
  WorkerIsolation,
} from "./profiles";
import { WorkspaceManager } from "./workspace";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function repo(): { main: string; worktree: string } {
  const main = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-profiles-"));
  dirs.push(main);
  const git = (args: string[]) =>
    execFileSync("git", args, { cwd: main, stdio: "pipe" });
  git(["init", "-q"]);
  git(["config", "user.email", "fleet@example.test"]);
  git(["config", "user.name", "Fleet Test"]);
  fs.writeFileSync(path.join(main, "README.md"), "main\n");
  git(["add", "."]);
  git(["commit", "-qm", "init"]);
  const worktree = path.join(main, ".continue", "worktrees", "run-worker");
  fs.mkdirSync(path.dirname(worktree), { recursive: true });
  git(["worktree", "add", "-q", "-b", "continue/fleet/run/worker", worktree]);
  return { main: fs.realpathSync(main), worktree: fs.realpathSync(worktree) };
}

function isolation(
  profile: keyof typeof WORKER_PROFILES,
  roots: { main: string; worktree: string },
  extra: Partial<WorkerIsolation> = {},
): WorkerIsolation {
  return {
    profile: WORKER_PROFILES[profile],
    mainRoot: roots.main,
    worktreeRoot: WORKER_PROFILES[profile].requiresWorktree
      ? roots.worktree
      : undefined,
    ...extra,
  };
}

describe("worker capability profiles", () => {
  it("defines the five profiles with their capability ceilings", () => {
    expect(WORKER_PROFILES.researcher.capabilities).toEqual(["read", "search"]);
    expect(WORKER_PROFILES.reviewer.capabilities).toContain("inspectDiff");
    expect(WORKER_PROFILES.reviewer.capabilities).not.toContain("write");
    expect(WORKER_PROFILES.implementer.capabilities).toContain("write");
    expect(WORKER_PROFILES.implementer.shell).toBe("restricted");
    expect(WORKER_PROFILES.tester.capabilities).toContain("runTests");
    expect(WORKER_PROFILES.tester.capabilities).not.toContain("write");
    expect(WORKER_PROFILES.integrator.capabilities).toContain("write");
    expect(WORKER_PROFILES.integrator.shell).toBe("none");
    for (const id of ["implementer", "tester", "integrator"] as const) {
      expect(WORKER_PROFILES[id].requiresWorktree).toBe(true);
    }
  });

  it("defaults to researcher and maps legacy capabilities narrowly", () => {
    expect(resolveProfile({}).id).toBe("researcher");
    expect(resolveProfile({ capabilities: ["write"] }).id).toBe("implementer");
    expect(resolveProfile({ capabilities: ["runTests"] }).id).toBe("tester");
    expect(resolveProfile({ capabilities: ["inspectDiff"] }).id).toBe(
      "reviewer",
    );
  });

  it("rejects unknown profiles, resources and capability escalation", () => {
    expect(() => resolveProfile({ profile: "root" as never })).toThrow(
      /Unknown worker profile/,
    );
    expect(() =>
      resolveProfile({ externalResources: ["gpu" as never] }),
    ).toThrow(/Unknown external resource/);
    expect(() =>
      resolveProfile({ profile: "researcher", capabilities: ["write"] }),
    ).toThrow(/does not grant/);
    expect(() => resolveProfile({ capabilities: ["shell"] })).toThrow(
      /explicit worker profile/,
    );
    expect(() =>
      resolveProfile({ capabilities: ["teleport" as never] }),
    ).toThrow(/Unknown worker capability/);
  });

  it("only exposes network tools with an explicit network grant", () => {
    expect(profileToolNames(WORKER_PROFILES.researcher)).not.toContain(
      "search_web",
    );
    expect(profileToolNames(WORKER_PROFILES.researcher, ["network"])).toContain(
      "search_web",
    );
  });
});

describe("runtime enforcement", () => {
  it("allows researcher reads inside the main workspace and denies writes and shell", () => {
    const roots = repo();
    const iso = isolation("researcher", roots);
    expect(
      authorizeWorkerToolCall(iso, "read_file", { filepath: "README.md" })
        .allowed,
    ).toBe(true);
    expect(
      authorizeWorkerToolCall(iso, "grep_search", { query: "main" }).allowed,
    ).toBe(true);
    expect(
      authorizeWorkerToolCall(iso, "create_new_file", {
        filepath: "evil.txt",
        contents: "x",
      }).allowed,
    ).toBe(false);
    expect(
      authorizeWorkerToolCall(iso, "run_terminal_command", {
        command: "npm test",
      }).allowed,
    ).toBe(false);
    expect(
      authorizeWorkerToolCall(iso, "read_file", {
        filepath: "../outside.txt",
      }).allowed,
    ).toBe(false);
    expect(
      authorizeWorkerToolCall(iso, "read_file", { filepath: "/etc/passwd" })
        .allowed,
    ).toBe(false);
  });

  it("allows implementer writes inside the worktree only, never the main tree", () => {
    const roots = repo();
    const iso = isolation("implementer", roots);
    expect(
      authorizeWorkerToolCall(iso, "create_new_file", {
        filepath: "src/new.ts",
        contents: "x",
      }).allowed,
    ).toBe(true);
    expect(
      authorizeWorkerToolCall(iso, "read_file", { filepath: "README.md" })
        .allowed,
    ).toBe(true);
    // Relative escape, absolute main-tree path and main-tree read all deny.
    for (const filepath of [
      "../evil.txt",
      "../../evil.txt",
      path.join(roots.main, "evil.txt"),
      path.join(roots.main, "README.md"),
    ]) {
      const decision = authorizeWorkerToolCall(iso, "create_new_file", {
        filepath,
        contents: "x",
      });
      expect(decision.allowed, filepath).toBe(false);
    }
    expect(
      authorizeWorkerToolCall(iso, "read_file", {
        filepath: path.join(roots.main, "README.md"),
      }).allowed,
    ).toBe(false);
  });

  it("denies symlink escapes from the worktree into the main tree", () => {
    const roots = repo();
    fs.symlinkSync(roots.main, path.join(roots.worktree, "escape"));
    const iso = isolation("implementer", roots);
    expect(
      authorizeWorkerToolCall(iso, "create_new_file", {
        filepath: "escape/evil.txt",
        contents: "x",
      }).allowed,
    ).toBe(false);
    expect(
      authorizeWorkerToolCall(iso, "read_file", {
        filepath: "escape/README.md",
      }).allowed,
    ).toBe(false);
  });

  it("fails closed for write/test profiles without an assigned worktree", () => {
    const roots = repo();
    for (const id of ["implementer", "tester", "integrator"] as const) {
      const iso: WorkerIsolation = {
        profile: WORKER_PROFILES[id],
        mainRoot: roots.main,
      };
      const decision = authorizeWorkerToolCall(iso, "read_file", {
        filepath: "README.md",
      });
      expect(decision.allowed, id).toBe(false);
      expect(decision.reason).toContain("fail-closed");
    }
  });

  it("restricts shell to approved tests and read-only git inspection", () => {
    const roots = repo();
    const implementer = isolation("implementer", roots);
    const tester = isolation("tester", roots);
    const reviewer = isolation("reviewer", roots);
    for (const command of [
      "npm test",
      "npm run test:unit",
      "npx vitest run backend/fleet/profiles.vitest.ts",
      "pytest -q",
    ]) {
      expect(
        authorizeWorkerToolCall(tester, "run_terminal_command", { command })
          .allowed,
        command,
      ).toBe(true);
    }
    expect(
      authorizeWorkerToolCall(implementer, "run_terminal_command", {
        command: "git status --porcelain",
      }).allowed,
    ).toBe(true);
    expect(
      authorizeWorkerToolCall(reviewer, "run_terminal_command", {
        command: "npm test",
      }).allowed,
    ).toBe(true);
    for (const command of [
      "rm -rf .",
      "npm install",
      "npm test && curl https://example.test",
      "npm test > out.txt",
      "npm test; cat /etc/passwd",
      "echo $(whoami)",
      "git push origin main",
      "git commit -am x",
      "git branch -D main",
      "node -e process.exit()",
      "npm run build",
      "cat ../README.md",
      `npm test --prefix ${roots.main}`,
    ]) {
      expect(
        authorizeWorkerToolCall(implementer, "run_terminal_command", {
          command,
        }).allowed,
        command,
      ).toBe(false);
    }
    // Tester gets tests only, no git inspection shell.
    expect(
      authorizeWorkerToolCall(tester, "run_terminal_command", {
        command: "git status",
      }).allowed,
    ).toBe(false);
    // Integrator has no shell at all.
    expect(
      authorizeWorkerToolCall(
        isolation("integrator", roots),
        "run_terminal_command",
        {
          command: "npm test",
        },
      ).allowed,
    ).toBe(false);
  });

  it("denies external resources without a grant and allows them with one", () => {
    const roots = repo();
    const tester = isolation("tester", roots);
    for (const command of [
      "docker ps",
      "psql -c 'select 1'",
      "nvidia-smi",
      "ssh example.test true",
      "curl https://example.test",
    ]) {
      const decision = authorizeWorkerToolCall(tester, "run_terminal_command", {
        command,
      });
      expect(decision.allowed, command).toBe(false);
      expect(decision.reason).toContain("explicit grant");
    }
    const granted = isolation("tester", roots, {
      externalResources: ["docker"],
    });
    expect(
      authorizeWorkerToolCall(granted, "run_terminal_command", {
        command: "docker ps",
      }).allowed,
    ).toBe(true);
    // A grant does not unlock chaining or other resources.
    expect(
      authorizeWorkerToolCall(granted, "run_terminal_command", {
        command: "docker ps && rm -rf .",
      }).allowed,
    ).toBe(false);
    expect(
      authorizeWorkerToolCall(granted, "run_terminal_command", {
        command: "curl https://example.test",
      }).allowed,
    ).toBe(false);
    // Network tools and MCP tools follow the same rule.
    expect(
      authorizeWorkerToolCall(tester, "search_web", { query: "x" }).allowed,
    ).toBe(false);
    expect(
      authorizeWorkerToolCall(
        isolation("researcher", roots, { externalResources: ["network"] }),
        "search_web",
        { query: "x" },
      ).allowed,
    ).toBe(true);
    expect(
      authorizeWorkerToolCall(tester, "some_mcp_tool", {}, "mcp://server/tool")
        .allowed,
    ).toBe(false);
  });
});

describe("FleetService profile integration", () => {
  it("rejects invalid profiles before queueing any worker", () => {
    const fleet = new FleetService();
    expect(() =>
      fleet.startRun({
        workers: [{ title: "bad", prompt: "x", profile: "root" as never }],
        signal: new AbortController().signal,
        runtime: async () => ({ state: "completed", report: "done" }),
      }),
    ).toThrow(/Unknown worker profile/);
  });

  it("fails an implementer closed when no worktree provider is configured", async () => {
    const fleet = new FleetService();
    let ran = false;
    const run = fleet.startRun({
      workers: [{ title: "impl", prompt: "x", profile: "implementer" }],
      signal: new AbortController().signal,
      runtime: async () => {
        ran = true;
        return { state: "completed", report: "done" };
      },
    });
    const [worker] = await run.finished;
    expect(ran).toBe(false);
    expect(worker.state).toBe("failed");
    expect(worker.outcome?.report).toContain("fail-closed");
  });

  it("assigns a worktree to tester and integrator profiles, not researcher", async () => {
    const roots = repo();
    const fleet = new FleetService();
    const seen: Record<string, string | undefined> = {};
    const run = fleet.startRun({
      workers: [
        { title: "research", prompt: "x", profile: "researcher" },
        { title: "test", prompt: "x", profile: "tester" },
        { title: "integrate", prompt: "x", profile: "integrator" },
      ],
      workspaces: new WorkspaceManager(roots.main),
      signal: new AbortController().signal,
      runtime: async (worker) => {
        seen[worker.config.title] = worker.workspace?.path;
        return { state: "completed", report: "done" };
      },
    });
    await run.finished;
    expect(seen.research).toBeUndefined();
    expect(seen.test).toContain(path.join(".continue", "worktrees"));
    expect(seen.integrate).toContain(path.join(".continue", "worktrees"));
    expect(seen.test).not.toBe(seen.integrate);
  });
});
