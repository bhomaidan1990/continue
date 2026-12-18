import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

import { WorkerDiffArtifact } from "@continuedev/shared/fleet/diff";
import { WorkerWorkspace } from "@continuedev/shared/fleet/types";

import { collectWorkerDiff } from "./diff";

const run = promisify(execFile);
const BRANCH_PREFIX = "continue/fleet/";

export interface WorkspaceEntry extends WorkerWorkspace {
  runId: string;
  workerId: string;
  /** Last collected diff artifact (#110), kept with the registry. */
  diff?: WorkerDiffArtifact;
}

export interface WorkspaceStatus extends WorkspaceEntry {
  exists: boolean;
  dirty: boolean;
  commits: number;
}

export interface OrphanWorktree {
  path: string;
  branch?: string;
  runId?: string;
  workerId?: string;
}

export class WorkspaceManager {
  readonly dir: string;
  private readonly registry: string;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly root: string) {
    this.dir = path.join(root, ".continue", "worktrees");
    this.registry = path.join(this.dir, "registry.json");
  }

  entries(): WorkspaceEntry[] {
    return fs.existsSync(this.registry)
      ? JSON.parse(fs.readFileSync(this.registry, "utf8"))
      : [];
  }

  create(
    runId: string,
    workerId: string,
    baseRevision = "HEAD",
  ): Promise<WorkspaceEntry> {
    return this.serialize(async () => {
      const entries = this.entries();
      if (entries.some((entry) => entry.workerId === workerId)) {
        throw new Error(`Worker ${workerId} already has a worktree`);
      }
      const base = await this.git([
        "rev-parse",
        "--verify",
        `${baseRevision}^{commit}`,
      ]);
      fs.mkdirSync(this.dir, { recursive: true });
      fs.writeFileSync(path.join(this.dir, ".gitignore"), "*\n");
      const branch = `${BRANCH_PREFIX}${runId}/${workerId}`;
      const target = path.join(this.dir, `${runId}-${workerId}`);
      await this.git(["worktree", "add", "-b", branch, target, base]);
      const entry: WorkspaceEntry = {
        runId,
        workerId,
        path: fs.realpathSync(target),
        branch,
        baseRevision: base,
        createdAt: Date.now(),
      };
      this.save([...entries, entry]);
      return entry;
    });
  }

  async status(): Promise<{
    workspaces: WorkspaceStatus[];
    orphans: OrphanWorktree[];
  }> {
    const listed = await this.worktrees();
    const entries = this.entries();
    const dir = fs.existsSync(this.dir) ? fs.realpathSync(this.dir) : this.dir;
    return {
      workspaces: await Promise.all(
        entries.map((entry) => this.inspect(entry, listed)),
      ),
      orphans: listed
        .filter(
          (worktree) =>
            worktree.path.startsWith(dir + path.sep) &&
            !entries.some((entry) => entry.path === worktree.path),
        )
        .map((worktree) => ({ ...worktree, ...owner(worktree.branch) })),
    };
  }

  /**
   * Collect and persist the worker diff artifact (#110). Ownership is
   * checked against the registry, so a caller cannot point collection at
   * another worker's worktree. The patch and a JSON copy of the artifact
   * are written next to the registry, so they stay inspectable after the
   * worker finishes and after a clean worktree is removed.
   */
  collectDiff(
    runId: string,
    workerId: string,
    attempt: number,
    reportedFiles: string[] = [],
  ): Promise<WorkerDiffArtifact> {
    return this.serialize(async () => {
      const entry = this.entries().find((e) => e.workerId === workerId);
      if (!entry || entry.runId !== runId) {
        throw new Error(
          `No assigned worktree for worker ${workerId} in run ${runId}`,
        );
      }
      const { artifact, patch } = await collectWorkerDiff(
        entry,
        attempt,
        reportedFiles,
      );
      if (workerId.includes("/") || workerId.includes("\\")) {
        throw new Error(`Invalid worker id: ${workerId}`);
      }
      const artifactsDir = path.join(this.dir, "artifacts");
      fs.mkdirSync(artifactsDir, { recursive: true });
      const patchPath = path.join(artifactsDir, `${workerId}-${attempt}.patch`);
      fs.writeFileSync(patchPath, patch);
      artifact.patchPath = patchPath;
      fs.writeFileSync(
        path.join(artifactsDir, `${workerId}-${attempt}.json`),
        JSON.stringify(artifact, null, 2),
      );
      this.save(
        this.entries().map((e) =>
          e.workerId === workerId ? { ...e, diff: artifact } : e,
        ),
      );
      return artifact;
    });
  }

  cleanup(workerId: string, discard = false): Promise<boolean> {
    return this.serialize(async () => {
      const entry = this.entries().find((e) => e.workerId === workerId);
      if (!entry) return false;
      const status = await this.inspect(entry, await this.worktrees());
      if (!discard && (status.dirty || status.commits > 0)) return false;
      if (status.exists) {
        await this.git([
          "worktree",
          "remove",
          ...(discard ? ["--force"] : []),
          entry.path,
        ]);
      } else {
        await this.git(["worktree", "prune"]);
      }
      if (await this.branchExists(entry.branch)) {
        await this.git(["branch", "-D", entry.branch]);
      }
      if (discard) {
        const artifactsDir = path.join(this.dir, "artifacts");
        if (fs.existsSync(artifactsDir)) {
          for (const name of fs.readdirSync(artifactsDir)) {
            if (new RegExp(`^${workerId}-\\d+\\.(patch|json)$`).test(name)) {
              fs.rmSync(path.join(artifactsDir, name), { force: true });
            }
          }
        }
      }
      this.save(this.entries().filter((e) => e.workerId !== workerId));
      return true;
    });
  }

  private async inspect(
    entry: WorkspaceEntry,
    listed: { path: string }[],
  ): Promise<WorkspaceStatus> {
    const exists =
      fs.existsSync(entry.path) &&
      listed.some((worktree) => worktree.path === entry.path);
    const commits = (await this.branchExists(entry.branch))
      ? Number(
          await this.git([
            "rev-list",
            "--count",
            `${entry.baseRevision}..${entry.branch}`,
          ]),
        )
      : 0;
    return {
      ...entry,
      exists,
      dirty:
        exists &&
        (await this.git(["status", "--porcelain"], entry.path)) !== "",
      commits,
    };
  }

  private async worktrees(): Promise<{ path: string; branch?: string }[]> {
    const output = await this.git(["worktree", "list", "--porcelain"]);
    return output.split("\n\n").map((block) => {
      const lines = block.split("\n");
      const value = (key: string) =>
        lines.find((line) => line.startsWith(`${key} `))?.slice(key.length + 1);
      return {
        path: value("worktree")!,
        branch: value("branch")?.replace(/^refs\/heads\//, ""),
      };
    });
  }

  private branchExists(branch: string): Promise<boolean> {
    return this.git(["show-ref", "--verify", "--quiet", `refs/heads/${branch}`])
      .then(() => true)
      .catch(() => false);
  }

  private git(args: string[], cwd = this.root): Promise<string> {
    return run("git", args, { cwd }).then(({ stdout }) => stdout.trim());
  }

  private save(entries: WorkspaceEntry[]): void {
    fs.mkdirSync(this.dir, { recursive: true });
    fs.writeFileSync(this.registry, JSON.stringify(entries, null, 2));
  }

  private serialize<T>(task: () => Promise<T>): Promise<T> {
    const result = this.queue.then(task);
    this.queue = result.catch(() => undefined);
    return result;
  }
}

function owner(branch?: string): { runId?: string; workerId?: string } {
  const [runId, workerId] = branch?.startsWith(BRANCH_PREFIX)
    ? branch.slice(BRANCH_PREFIX.length).split("/")
    : [];
  return { runId, workerId };
}
