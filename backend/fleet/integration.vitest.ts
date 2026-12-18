import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { validatePatchPaths } from "./integration";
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "fleet-integration-"));
  roots.push(root);
  git(root, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(root, "a.txt"), "one\n");
  git(root, "add", ".");
  git(root, "commit", "-qm", "base");
  return root;
}

async function worker(
  manager: WorkspaceManager,
  workerId: string,
  change: (worktree: string) => void,
) {
  const entry = await manager.create("run", workerId);
  change(entry.path);
  const diff = await manager.collectDiff("run", workerId, 1, []);
  return { entry, diff };
}

afterEach(() => {
  roots
    .splice(0)
    .forEach((root) => fs.rmSync(root, { recursive: true, force: true }));
});

describe("human-controlled diff integration (#111)", () => {
  it("combines independent patches and applies only on explicit accept", async () => {
    const root = repo();
    const manager = new WorkspaceManager(root);
    await worker(manager, "w1", (wt) =>
      fs.writeFileSync(path.join(wt, "b.txt"), "b\n"),
    );
    await worker(manager, "w2", (wt) =>
      fs.writeFileSync(path.join(wt, "c.txt"), "c\n"),
    );

    const candidate = await manager.prepareIntegration(["w1", "w2"]);
    expect(candidate.state).toBe("candidate");
    expect(candidate.appliedWorkerIds).toEqual(["w1", "w2"]);
    expect(candidate.totals.files).toBe(2);
    // Candidate preparation must not touch the main workspace.
    expect(fs.existsSync(path.join(root, "b.txt"))).toBe(false);
    expect(fs.existsSync(path.join(root, "c.txt"))).toBe(false);
    expect(git(root, "status", "--porcelain")).toBe("");

    const accepted = await manager.acceptIntegration(candidate.candidateId);
    expect(accepted.state).toBe("accepted");
    expect(fs.readFileSync(path.join(root, "b.txt"), "utf8")).toBe("b\n");
    expect(fs.readFileSync(path.join(root, "c.txt"), "utf8")).toBe("c\n");
    expect(manager.entries().map((e) => e.integration?.state)).toEqual([
      "accepted",
      "accepted",
    ]);
    await expect(
      manager.acceptIntegration(candidate.candidateId),
    ).rejects.toThrow("already accepted");
  });

  it("reports conflicting patches and never applies the incompatible one", async () => {
    const root = repo();
    const manager = new WorkspaceManager(root);
    await worker(manager, "w1", (wt) =>
      fs.writeFileSync(path.join(wt, "a.txt"), "first\n"),
    );
    await worker(manager, "w2", (wt) =>
      fs.writeFileSync(path.join(wt, "a.txt"), "second\n"),
    );

    const candidate = await manager.prepareIntegration(["w1", "w2"]);
    expect(candidate.state).toBe("conflict");
    expect(candidate.appliedWorkerIds).toEqual(["w1"]);
    expect(candidate.conflicts).toHaveLength(1);
    expect(candidate.conflicts[0].workerId).toBe("w2");
    expect(candidate.conflicts[0].files).toContain("a.txt");
    expect(fs.readFileSync(path.join(root, "a.txt"), "utf8")).toBe("one\n");

    await manager.acceptIntegration(candidate.candidateId);
    expect(fs.readFileSync(path.join(root, "a.txt"), "utf8")).toBe("first\n");
    const states = Object.fromEntries(
      manager.entries().map((e) => [e.workerId, e.integration?.state]),
    );
    expect(states).toEqual({ w1: "accepted", w2: "conflict" });
    // Competing proposal stays inspectable.
    const w2 = manager.entries().find((e) => e.workerId === "w2")!;
    expect(fs.existsSync(w2.path)).toBe(true);
    expect(fs.existsSync(w2.diff!.patchPath!)).toBe(true);
  });

  it("detects conflicts when main moved since the worker base", async () => {
    const root = repo();
    const manager = new WorkspaceManager(root);
    await worker(manager, "w1", (wt) =>
      fs.writeFileSync(path.join(wt, "a.txt"), "worker\n"),
    );
    fs.writeFileSync(path.join(root, "a.txt"), "main\n");
    git(root, "commit", "-qam", "main change");

    const candidate = await manager.prepareIntegration(["w1"]);
    expect(candidate.state).toBe("conflict");
    expect(candidate.appliedWorkerIds).toEqual([]);
    expect(candidate.conflicts[0].files).toContain("a.txt");
    await expect(
      manager.acceptIntegration(candidate.candidateId),
    ).rejects.toThrow("no cleanly applied");
    expect(fs.readFileSync(path.join(root, "a.txt"), "utf8")).toBe("main\n");
  });

  it("reject retains the artifact and blocks stale candidate acceptance", async () => {
    const root = repo();
    const manager = new WorkspaceManager(root);
    const { entry, diff } = await worker(manager, "w1", (wt) =>
      fs.writeFileSync(path.join(wt, "b.txt"), "b\n"),
    );
    const candidate = await manager.prepareIntegration(["w1"]);
    const rejected = await manager.rejectIntegration("w1");
    expect(rejected.state).toBe("rejected");
    expect(fs.existsSync(entry.path)).toBe(true);
    expect(fs.existsSync(diff.patchPath!)).toBe(true);

    await expect(
      manager.acceptIntegration(candidate.candidateId),
    ).rejects.toThrow("rejected or disposed");
    expect(fs.existsSync(path.join(root, "b.txt"))).toBe(false);

    expect(await manager.disposeIntegration("w1")).toBe(true);
    expect(fs.existsSync(entry.path)).toBe(false);
    expect(fs.existsSync(diff.patchPath!)).toBe(false);
    expect(manager.entries()).toEqual([]);
  });

  it("revalidates at accept time when main moved or is dirty", async () => {
    const root = repo();
    const manager = new WorkspaceManager(root);
    await worker(manager, "w1", (wt) =>
      fs.writeFileSync(path.join(wt, "b.txt"), "b\n"),
    );
    const stale = await manager.prepareIntegration(["w1"]);
    fs.writeFileSync(path.join(root, "other.txt"), "other\n");
    git(root, "add", ".");
    git(root, "commit", "-qm", "unrelated");
    await expect(manager.acceptIntegration(stale.candidateId)).rejects.toThrow(
      "moved since the candidate was prepared",
    );
    expect(fs.existsSync(path.join(root, "b.txt"))).toBe(false);

    const fresh = await manager.prepareIntegration(["w1"]);
    fs.writeFileSync(path.join(root, "b.txt"), "local\n");
    await expect(manager.acceptIntegration(fresh.candidateId)).rejects.toThrow(
      "uncommitted changes in candidate files",
    );
    expect(fs.readFileSync(path.join(root, "b.txt"), "utf8")).toBe("local\n");
  });

  it("integrates renames and lists the new path in the candidate", async () => {
    const root = repo();
    const manager = new WorkspaceManager(root);
    await worker(manager, "w1", (wt) => git(wt, "mv", "a.txt", "renamed.txt"));
    const candidate = await manager.prepareIntegration(["w1"]);
    expect(candidate.state).toBe("candidate");
    expect(candidate.files.map((f) => f.path)).toContain("renamed.txt");
    await manager.acceptIntegration(candidate.candidateId);
    expect(fs.existsSync(path.join(root, "a.txt"))).toBe(false);
    expect(fs.readFileSync(path.join(root, "renamed.txt"), "utf8")).toBe(
      "one\n",
    );
    const { orphans } = await manager.status();
    expect(orphans).toEqual([]);
  });

  it("rejects patches with paths escaping the workspace", async () => {
    expect(() =>
      validatePatchPaths(
        "diff --git a/../evil.txt b/../evil.txt\n--- a/../evil.txt\n+++ b/../evil.txt\n",
      ),
    ).toThrow("escapes the workspace");
    expect(() =>
      validatePatchPaths("diff --git a/.git/config b/.git/config\n"),
    ).toThrow("escapes the workspace");

    const root = repo();
    const manager = new WorkspaceManager(root);
    const { diff } = await worker(manager, "w1", (wt) =>
      fs.writeFileSync(path.join(wt, "b.txt"), "b\n"),
    );
    fs.writeFileSync(
      diff.patchPath!,
      "diff --git a/../evil.txt b/../evil.txt\nnew file mode 100644\n--- /dev/null\n+++ b/../evil.txt\n@@ -0,0 +1 @@\n+evil\n",
    );
    const candidate = await manager.prepareIntegration(["w1"]);
    expect(candidate.state).toBe("conflict");
    expect(candidate.conflicts[0].reason).toContain("escapes the workspace");
    expect(fs.existsSync(path.join(path.dirname(root), "evil.txt"))).toBe(
      false,
    );
    expect(fs.existsSync(path.join(root, "b.txt"))).toBe(false);
  });
});
