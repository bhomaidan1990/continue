import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { workerResultSchema } from "@continuedev/shared/fleet/result";

import { collectWorkerDiff, validateReportedFiles } from "./diff";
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-diff-"));
  roots.push(root);
  git(root, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(root, "a.txt"), "one\ntwo\n");
  fs.writeFileSync(path.join(root, "gone.txt"), "bye\n");
  fs.writeFileSync(path.join(root, "old-name.txt"), "same\ncontent\n");
  git(root, "add", ".");
  git(root, "commit", "-qm", "base");
  return root;
}

async function assigned(root: string) {
  const manager = new WorkspaceManager(root);
  const entry = await manager.create("run-1", "worker-1");
  return { manager, entry };
}

afterEach(() => {
  roots
    .splice(0)
    .forEach((root) => fs.rmSync(root, { recursive: true, force: true }));
});

describe("collectWorkerDiff", () => {
  it("collects modified, deleted, renamed, staged, untracked and binary files with stats", async () => {
    const root = repo();
    const { manager, entry } = await assigned(root);
    fs.writeFileSync(path.join(entry.path, "a.txt"), "one\nchanged\nextra\n");
    fs.rmSync(path.join(entry.path, "gone.txt"));
    git(entry.path, "mv", "old-name.txt", "new-name.txt");
    fs.writeFileSync(path.join(entry.path, "staged.txt"), "staged\n");
    git(entry.path, "add", "staged.txt");
    fs.writeFileSync(path.join(entry.path, "fresh.txt"), "hello\nworld\n");
    fs.writeFileSync(
      path.join(entry.path, "blob.bin"),
      Buffer.from([0, 1, 2, 0, 3]),
    );
    fs.writeFileSync(path.join(entry.path, "ignored.log"), "noise\n");
    fs.writeFileSync(path.join(entry.path, ".gitignore"), "*.log\n");

    const diff = await manager.collectDiff("run-1", "worker-1", 1, [
      "a.txt",
      "fresh.txt",
      "invented.txt",
      "../outside.txt",
    ]);

    expect(diff.workerId).toBe("worker-1");
    expect(diff.runId).toBe("run-1");
    expect(diff.ref).toBe("diff:worker-1:1");
    expect(diff.baseRevision).toBe(git(root, "rev-parse", "HEAD"));
    expect(diff.branch).toBe(entry.branch);
    expect(diff.uncommitted).toBe(true);
    expect(diff.commits).toBe(0);
    const byPath = Object.fromEntries(diff.files.map((f) => [f.path, f]));
    expect(byPath["a.txt"]).toMatchObject({
      status: "modified",
      additions: 2,
      deletions: 1,
    });
    expect(byPath["gone.txt"]).toMatchObject({
      status: "deleted",
      additions: 0,
      deletions: 1,
    });
    expect(byPath["new-name.txt"]).toMatchObject({
      status: "renamed",
      previousPath: "old-name.txt",
    });
    expect(byPath["staged.txt"]).toMatchObject({
      status: "added",
      additions: 1,
    });
    expect(byPath["fresh.txt"]).toMatchObject({
      status: "untracked",
      additions: 2,
      deletions: 0,
    });
    expect(byPath["blob.bin"]).toMatchObject({
      status: "untracked",
      binary: true,
      additions: 0,
    });
    expect(byPath["ignored.log"]).toBeUndefined();
    expect(diff.totals.files).toBe(diff.files.length);
    expect(diff.totals.additions).toBe(
      diff.files.reduce((sum, f) => sum + f.additions, 0),
    );
    expect(diff.validation.verified).toBe(false);
    expect(diff.validation.verifiedFiles).toEqual(["a.txt", "fresh.txt"]);
    expect(diff.validation.unverifiedFiles).toEqual([
      "invented.txt",
      "../outside.txt",
    ]);
    expect(diff.validation.unreportedFiles).toContain("gone.txt");
    // Patch and JSON artifact persist next to the registry.
    expect(fs.readFileSync(diff.patchPath!, "utf8")).toContain("fresh.txt");
    expect(
      JSON.parse(
        fs.readFileSync(
          path.join(manager.dir, "artifacts", "worker-1-1.json"),
          "utf8",
        ),
      ).ref,
    ).toBe("diff:worker-1:1");
    expect(manager.entries()[0].diff?.ref).toBe("diff:worker-1:1");
    // Main workspace untouched.
    expect(git(root, "status", "--porcelain")).toBe("");
  });

  it("reports an empty diff and committed changes", async () => {
    const root = repo();
    const { manager, entry } = await assigned(root);
    const empty = await manager.collectDiff("run-1", "worker-1", 1);
    expect(empty.files).toEqual([]);
    expect(empty.totals).toEqual({ files: 0, additions: 0, deletions: 0 });
    expect(empty.uncommitted).toBe(false);
    expect(empty.validation.verified).toBe(true);

    fs.writeFileSync(path.join(entry.path, "a.txt"), "committed\n");
    git(entry.path, "commit", "-qam", "worker commit");
    const committed = await manager.collectDiff("run-1", "worker-1", 1, [
      "a.txt",
    ]);
    expect(committed.commits).toBe(1);
    expect(committed.uncommitted).toBe(false);
    expect(committed.headRevision).toBe(git(entry.path, "rev-parse", "HEAD"));
    expect(committed.files.map((f) => f.path)).toEqual(["a.txt"]);
    expect(committed.validation.verified).toBe(true);
  });

  it("rejects references that do not belong to the assigned worktree", async () => {
    const root = repo();
    const { manager, entry } = await assigned(root);
    await expect(
      manager.collectDiff("other-run", "worker-1", 1),
    ).rejects.toThrow("No assigned worktree");
    await expect(manager.collectDiff("run-1", "nobody", 1)).rejects.toThrow(
      "No assigned worktree",
    );
    await expect(
      collectWorkerDiff({ ...entry, branch: "main" }, 1),
    ).rejects.toThrow("not the assigned");
    await expect(
      collectWorkerDiff({ ...entry, path: root }, 1),
    ).rejects.toThrow("not the assigned");
    await expect(
      collectWorkerDiff({ ...entry, baseRevision: "0".repeat(40) }, 1),
    ).rejects.toThrow("not a known commit");
    await expect(
      collectWorkerDiff({ ...entry, path: path.join(root, "missing") }, 1),
    ).rejects.toThrow("worktree is missing");
  });

  it("rejects reported paths escaping through a symlink", async () => {
    const root = repo();
    const { entry } = await assigned(root);
    fs.symlinkSync(root, path.join(entry.path, "escape"));
    const validation = validateReportedFiles(
      entry.path,
      ["escape/a.txt", path.join(root, "a.txt"), "a.txt"],
      [],
    );
    expect(validation.verified).toBe(false);
    expect(validation.unverifiedFiles).toEqual([
      "escape/a.txt",
      path.join(root, "a.txt"),
      "a.txt",
    ]);
    // The untracked symlink itself is collected without following it.
    const { artifact } = await collectWorkerDiff(entry, 1);
    expect(artifact.files).toEqual([
      expect.objectContaining({ path: "escape", status: "untracked" }),
    ]);
  });
});

describe("FleetService diff collection", () => {
  it("references the verified artifact from the result and keeps uncommitted work", async () => {
    const root = repo();
    const workspaces = new WorkspaceManager(root);
    const fleet = new FleetService();
    const run = fleet.startRun({
      workers: [{ title: "writer", prompt: "write", capabilities: ["write"] }],
      workspaces,
      signal: new AbortController().signal,
      runtime: async (worker) => {
        fs.writeFileSync(
          path.join(worker.workspace!.path, "hello.txt"),
          "hi\n",
        );
        return {
          state: "completed",
          report: "done",
          result: {
            version: 1 as const,
            status: "completed" as const,
            summary: "done",
            findings: [],
            evidence: [],
            artifacts: [{ kind: "report" as const, ref: worker.workerId }],
            filesChanged: ["hello.txt", "made-up.txt"],
            confidence: 0.9,
          },
        };
      },
    });
    const [worker] = await run.finished;
    expect(worker.state).toBe("completed");
    expect(worker.diff?.files.map((f) => f.path)).toEqual(["hello.txt"]);
    expect(worker.diff?.uncommitted).toBe(true);
    expect(worker.diff?.validation.unverifiedFiles).toEqual(["made-up.txt"]);
    // Worktree kept because changes are uncommitted.
    expect(worker.workspace?.path).toBe(worker.diff?.worktreePath);
    expect(fs.existsSync(path.join(worker.workspace!.path, "hello.txt"))).toBe(
      true,
    );
    const result = workerResultSchema.parse(worker.outcome?.result);
    expect(result.status).toBe("completed");
    if (result.status === "completed") {
      expect(result.filesChanged).toEqual(["hello.txt"]);
      expect(result.artifacts).toContainEqual({
        kind: "diff",
        ref: worker.diff!.ref,
      });
      expect(result.diff?.baseRevision).toBe(worker.diff!.baseRevision);
    }
    expect(git(root, "status", "--porcelain")).toBe("");
  });

  it("keeps an empty diff artifact inspectable after the clean worktree is removed", async () => {
    const root = repo();
    const workspaces = new WorkspaceManager(root);
    const fleet = new FleetService();
    const run = fleet.startRun({
      workers: [{ title: "noop", prompt: "nothing", capabilities: ["write"] }],
      workspaces,
      signal: new AbortController().signal,
      runtime: async () => ({ state: "completed", report: "done" }),
    });
    const [worker] = await run.finished;
    expect(worker.workspace).toBeUndefined();
    expect(worker.diff?.files).toEqual([]);
    expect(fs.existsSync(worker.diff!.patchPath!)).toBe(true);
    expect(workspaces.entries()).toEqual([]);
  });

  it("does not trust claimed files from a worker without a worktree", async () => {
    const fleet = new FleetService();
    const run = fleet.startRun({
      workers: [{ title: "reader", prompt: "read" }],
      signal: new AbortController().signal,
      runtime: async () => ({
        state: "completed",
        report: "done",
        result: {
          version: 1 as const,
          status: "completed" as const,
          summary: "done",
          findings: [],
          evidence: [],
          artifacts: [],
          filesChanged: ["a.txt"],
          confidence: 0.5,
        },
      }),
    });
    const [worker] = await run.finished;
    expect(worker.diff).toBeUndefined();
    const result = worker.outcome?.result;
    expect(result?.status === "completed" && result.filesChanged).toEqual([]);
  });
});
