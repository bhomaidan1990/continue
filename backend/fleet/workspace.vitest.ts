import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { SqliteFleetEventStore } from "./eventStore";
import { FleetService } from "./fleetService";
import { WorkspaceManager } from "./workspace";

const roots: string[] = [];

function git(cwd: string, ...args: string[]) {
  return execFileSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
    { cwd, encoding: "utf8" },
  ).trim();
}

function repo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-worktrees-"));
  roots.push(root);
  git(root, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(root, "a.txt"), "one\n");
  git(root, "add", ".");
  git(root, "commit", "-qm", "first");
  fs.writeFileSync(path.join(root, "a.txt"), "two\n");
  git(root, "commit", "-qam", "second");
  return root;
}

afterEach(() => {
  roots
    .splice(0)
    .forEach((root) => fs.rmSync(root, { recursive: true, force: true }));
});

describe("WorkspaceManager", () => {
  it("gives each worker its own branch and worktree from the base revision", async () => {
    const root = repo();
    fs.writeFileSync(path.join(root, "a.txt"), "local edit\n");
    const manager = new WorkspaceManager(root);
    const [first, second] = await Promise.all([
      manager.create("run-a", "worker-1"),
      manager.create("run-a", "worker-2"),
    ]);
    const older = await manager.create("run-b", "worker-3", "HEAD~1");

    expect(first.path).not.toBe(second.path);
    expect(first.branch).toBe("continue/fleet/run-a/worker-1");
    expect(git(first.path, "branch", "--show-current")).toBe(first.branch);
    expect(first.baseRevision).toBe(git(root, "rev-parse", "HEAD"));
    expect(fs.readFileSync(path.join(first.path, "a.txt"), "utf8")).toBe(
      "two\n",
    );
    expect(fs.readFileSync(path.join(older.path, "a.txt"), "utf8")).toBe(
      "one\n",
    );
    expect(fs.readFileSync(path.join(root, "a.txt"), "utf8")).toBe(
      "local edit\n",
    );
    expect(git(root, "status", "--porcelain")).toBe("M a.txt");
    expect(manager.entries().map((entry) => entry.workerId)).toEqual([
      "worker-1",
      "worker-2",
      "worker-3",
    ]);
    await expect(manager.create("run-c", "worker-1")).rejects.toThrow(
      "already has a worktree",
    );
  });

  it("keeps worktrees with changes and removes clean ones", async () => {
    const root = repo();
    const manager = new WorkspaceManager(root);
    const clean = await manager.create("run", "clean");
    const dirty = await manager.create("run", "dirty");
    const committed = await manager.create("run", "committed");
    fs.writeFileSync(path.join(dirty.path, "new.txt"), "draft\n");
    fs.writeFileSync(path.join(committed.path, "a.txt"), "three\n");
    git(committed.path, "commit", "-qam", "worker change");

    const { workspaces } = await manager.status();
    expect(
      workspaces.map(({ workerId, dirty, commits }) => [
        workerId,
        dirty,
        commits,
      ]),
    ).toEqual([
      ["clean", false, 0],
      ["dirty", true, 0],
      ["committed", false, 1],
    ]);

    expect(await manager.cleanup("clean")).toBe(true);
    expect(await manager.cleanup("dirty")).toBe(false);
    expect(await manager.cleanup("committed")).toBe(false);
    expect(fs.existsSync(clean.path)).toBe(false);
    expect(git(root, "branch", "--list", clean.branch)).toBe("");
    expect(fs.readFileSync(path.join(dirty.path, "new.txt"), "utf8")).toBe(
      "draft\n",
    );
    expect(git(root, "log", "-1", "--format=%s", committed.branch)).toBe(
      "worker change",
    );

    expect(await manager.cleanup("dirty", true)).toBe(true);
    expect(fs.existsSync(dirty.path)).toBe(false);
    expect(manager.entries().map((entry) => entry.workerId)).toEqual([
      "committed",
    ]);
  });

  it("reconstructs ownership after restart and finds stale and orphaned worktrees", async () => {
    const root = repo();
    const before = new WorkspaceManager(root);
    const kept = await before.create("run", "kept");
    const stale = await before.create("run", "stale");
    fs.rmSync(stale.path, { recursive: true, force: true });
    const orphanPath = path.join(before.dir, "lost");
    git(
      root,
      "worktree",
      "add",
      "-q",
      "-b",
      "continue/fleet/run-x/worker-x",
      orphanPath,
    );

    const after = new WorkspaceManager(root);
    const { workspaces, orphans } = await after.status();
    expect(
      workspaces.map(({ workerId, runId, exists }) => [
        workerId,
        runId,
        exists,
      ]),
    ).toEqual([
      ["kept", "run", true],
      ["stale", "run", false],
    ]);
    expect(orphans).toEqual([
      {
        path: fs.realpathSync(orphanPath),
        branch: "continue/fleet/run-x/worker-x",
        runId: "run-x",
        workerId: "worker-x",
      },
    ]);
    expect(await after.cleanup("stale")).toBe(true);
    expect(after.entries().map((entry) => entry.path)).toEqual([kept.path]);
  });

  it("skips the orphan scan silently in a non-git workspace with no registry", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-photos-"));
    roots.push(root);
    fs.writeFileSync(path.join(root, "photo_0001.jpg"), "jpeg");
    const manager = new WorkspaceManager(root);
    await expect(manager.status()).resolves.toEqual({
      workspaces: [],
      orphans: [],
    });
    expect(fs.existsSync(path.join(root, ".continue"))).toBe(false);
  });

  it("still surfaces git errors when a registry exists but the repo is gone", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-gone-"));
    roots.push(root);
    const manager = new WorkspaceManager(root);
    fs.mkdirSync(manager.dir, { recursive: true });
    fs.writeFileSync(
      path.join(manager.dir, "registry.json"),
      JSON.stringify([
        {
          runId: "run",
          workerId: "worker",
          path: path.join(manager.dir, "run-worker"),
          branch: "continue/fleet/run/worker",
          baseRevision: "abc",
          createdAt: 1,
        },
      ]),
    );
    await expect(manager.status()).rejects.toThrow(/not a git repository/);
  });
});

describe("FleetService workspaces", () => {
  it("assigns worktrees only to write-capable workers and keeps unreviewed changes", async () => {
    const root = repo();
    const workspaces = new WorkspaceManager(root);
    const fleet = new FleetService();
    const seen: Record<string, string | undefined> = {};
    const run = fleet.startRun({
      workers: [
        { title: "reader", prompt: "read" },
        { title: "noop", prompt: "nothing", capabilities: ["write"] },
        { title: "writer", prompt: "write", capabilities: ["write"] },
        { title: "broken", prompt: "throw", capabilities: ["write"] },
      ],
      workspaces,
      signal: new AbortController().signal,
      runtime: async (worker) => {
        seen[worker.config.title] = worker.workspace?.path;
        if (worker.config.prompt === "throw") throw new Error("boom");
        if (worker.config.prompt === "write") {
          fs.writeFileSync(path.join(worker.workspace!.path, "b.txt"), "b\n");
        }
        return { state: "completed", report: "done" };
      },
    });
    const [reader, noop, writer, broken] = await run.finished;

    expect(seen.reader).toBeUndefined();
    expect(fs.existsSync(seen.noop!)).toBe(false);
    expect(noop.workspace).toBeUndefined();
    expect(writer.workspace?.path).toBe(seen.writer);
    expect(fs.readFileSync(path.join(seen.writer!, "b.txt"), "utf8")).toBe(
      "b\n",
    );
    expect(reader.state).toBe("completed");
    expect(broken.state).toBe("failed");
    expect(fs.existsSync(seen.broken!)).toBe(false);
    expect(workspaces.entries().map((entry) => entry.workerId)).toEqual([
      writer.workerId,
    ]);
  });

  it("loads history in a non-git workspace without an orphan scan warning", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-photos-"));
    roots.push(root);
    fs.writeFileSync(path.join(root, "photo_0001.jpg"), "jpeg");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const fleet = new FleetService({
        eventStore: new SqliteFleetEventStore(path.join(root, "fleet.sqlite")),
        workspaceRoot: async () => root,
      });
      await fleet.ensureHistoryLoaded();
      expect(fleet.getRecoverySummary().orphans).toEqual([]);
      expect(
        warn.mock.calls.some((call) =>
          String(call[0]).includes("orphan worktree scan failed"),
        ),
      ).toBe(false);
    } finally {
      warn.mockRestore();
    }
  });

  it("fails write-capable workers when no worktree can be provided", async () => {
    const fleet = new FleetService();
    let ran = false;
    const run = fleet.startRun({
      workers: [{ title: "writer", prompt: "w", capabilities: ["write"] }],
      signal: new AbortController().signal,
      runtime: async () => {
        ran = true;
        return { state: "completed", report: "done" };
      },
    });
    const [writer] = await run.finished;
    expect(ran).toBe(false);
    expect(writer.state).toBe("failed");
    expect(writer.outcome?.report).toContain("need an isolated worktree");
  });
});
