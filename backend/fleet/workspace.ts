import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

import { randomUUID } from "node:crypto";

import { WorkerDiffArtifact } from "@continuedev/shared/fleet/diff";
import {
  IntegrationCandidate,
  WorkerIntegration,
} from "@continuedev/shared/fleet/integration";
import { WorkerWorkspace } from "@continuedev/shared/fleet/types";

import { collectWorkerDiff } from "./diff";
import {
  acceptCandidate,
  prepareCandidate,
  removeCandidateWorktree,
} from "./integration";

const run = promisify(execFile);
const BRANCH_PREFIX = "continue/fleet/";

export interface WorkspaceEntry extends WorkerWorkspace {
  runId: string;
  workerId: string;
  /** Last collected diff artifact (#110), kept with the registry. */
  diff?: WorkerDiffArtifact;
  /** Human integration decision for the diff (#111). */
  integration?: WorkerIntegration;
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
    const entries = this.entries();
    // Fleet worktrees need git. A non-git workspace with no registry
    // (for example a photo folder) has nothing to scan, so skip
    // silently instead of logging a git failure on every history
    // load (#149). With registry entries present, a missing repo is
    // a real error and still throws below.
    if (!entries.length && !(await this.isGitRepository())) {
      return { workspaces: [], orphans: [] };
    }
    const listed = await this.worktrees();
    const dir = fs.existsSync(this.dir) ? fs.realpathSync(this.dir) : this.dir;
    return {
      workspaces: await Promise.all(
        entries.map((entry) => this.inspect(entry, listed)),
      ),
      orphans: listed
        .filter(
          (worktree) =>
            worktree.path.startsWith(dir + path.sep) &&
            !worktree.path.startsWith(
              path.join(dir, "candidates") + path.sep,
            ) &&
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

  candidates(): IntegrationCandidate[] {
    const file = path.join(this.dir, "integrations.json");
    return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : [];
  }

  /**
   * Prepare a candidate integration from one or more worker diffs
   * (#111). Ownership and artifact presence are checked against the
   * registry; the main workspace is not touched.
   */
  prepareIntegration(workerIds: string[]): Promise<IntegrationCandidate> {
    return this.serialize(async () => {
      const entries = this.entries();
      const artifacts = workerIds.map((workerId) => {
        const entry = entries.find((e) => e.workerId === workerId);
        if (!entry?.diff) {
          throw new Error(
            `Worker ${workerId} has no collected diff to integrate`,
          );
        }
        if (
          entry.integration?.state === "accepted" ||
          entry.integration?.state === "disposed"
        ) {
          throw new Error(
            `Worker ${workerId} diff was already ${entry.integration.state}`,
          );
        }
        return entry.diff;
      });
      for (const old of this.candidates()) {
        if (
          old.state !== "accepted" &&
          old.workerIds.length === workerIds.length &&
          old.workerIds.every((id) => workerIds.includes(id))
        ) {
          await removeCandidateWorktree(this.root, old);
        }
      }
      const candidate = await prepareCandidate(
        this.root,
        this.dir,
        randomUUID(),
        artifacts,
      );
      this.saveCandidates([...this.candidates(), candidate]);
      this.save(
        this.entries().map((entry) => {
          if (!workerIds.includes(entry.workerId)) return entry;
          const conflicts = candidate.conflicts.filter(
            (c) => c.workerId === entry.workerId,
          );
          return {
            ...entry,
            integration: {
              state: conflicts.length ? "conflict" : "candidate",
              candidateId: candidate.candidateId,
              conflicts: conflicts.length ? conflicts : undefined,
              mainHead: candidate.mainHead,
            } as WorkerIntegration,
          };
        }),
      );
      return candidate;
    });
  }

  /**
   * Explicit human accept (#111): the only path that applies worker
   * changes to the main workspace. Rejected or disposed workers in the
   * candidate block acceptance, so a decision cannot be bypassed by
   * accepting a stale combined candidate.
   */
  acceptIntegration(candidateId: string): Promise<IntegrationCandidate> {
    return this.serialize(async () => {
      const candidate = this.candidates().find(
        (c) => c.candidateId === candidateId,
      );
      if (!candidate) throw new Error(`Unknown candidate ${candidateId}`);
      const entries = this.entries();
      for (const workerId of candidate.appliedWorkerIds) {
        const entry = entries.find((e) => e.workerId === workerId);
        if (!entry || entry.integration?.state === "rejected") {
          throw new Error(
            `Worker ${workerId} was rejected or disposed after this candidate was prepared; prepare a fresh candidate`,
          );
        }
      }
      const accepted = await acceptCandidate(this.root, candidate);
      this.saveCandidates(
        this.candidates().map((c) =>
          c.candidateId === candidateId ? accepted : c,
        ),
      );
      this.save(
        this.entries().map((entry) =>
          accepted.appliedWorkerIds.includes(entry.workerId)
            ? {
                ...entry,
                integration: {
                  state: "accepted",
                  candidateId,
                  decidedAt: accepted.acceptedAt,
                  mainHead: accepted.mainHead,
                } as WorkerIntegration,
              }
            : entry,
        ),
      );
      await removeCandidateWorktree(this.root, accepted);
      return accepted;
    });
  }

  /** Explicit human reject: artifact and worktree stay inspectable. */
  rejectIntegration(workerId: string): Promise<WorkerIntegration> {
    return this.serialize(async () => {
      const entry = this.entries().find((e) => e.workerId === workerId);
      if (!entry?.diff) {
        throw new Error(`Worker ${workerId} has no collected diff to reject`);
      }
      if (entry.integration?.state === "accepted") {
        throw new Error(`Worker ${workerId} diff was already accepted`);
      }
      const integration: WorkerIntegration = {
        state: "rejected",
        candidateId: entry.integration?.candidateId,
        conflicts: entry.integration?.conflicts,
        decidedAt: Date.now(),
      };
      this.save(
        this.entries().map((e) =>
          e.workerId === workerId ? { ...e, integration } : e,
        ),
      );
      return integration;
    });
  }

  /**
   * Explicit disposal, separate from reject: removes the worker
   * worktree, branch and diff artifacts. Nothing is disposed implicitly.
   */
  disposeIntegration(workerId: string): Promise<boolean> {
    return this.serialize(async () => {
      const entry = this.entries().find((e) => e.workerId === workerId);
      if (!entry) return false;
      const status = await this.inspect(entry, await this.worktrees());
      if (status.exists) {
        await this.git(["worktree", "remove", "--force", entry.path]);
      } else {
        await this.git(["worktree", "prune"]);
      }
      if (await this.branchExists(entry.branch)) {
        await this.git(["branch", "-D", entry.branch]);
      }
      const artifactsDir = path.join(this.dir, "artifacts");
      if (fs.existsSync(artifactsDir)) {
        for (const name of fs.readdirSync(artifactsDir)) {
          if (new RegExp(`^${workerId}-\\d+\\.(patch|json)$`).test(name)) {
            fs.rmSync(path.join(artifactsDir, name), { force: true });
          }
        }
      }
      this.save(this.entries().filter((e) => e.workerId !== workerId));
      return true;
    });
  }

  private saveCandidates(candidates: IntegrationCandidate[]): void {
    fs.mkdirSync(this.dir, { recursive: true });
    fs.writeFileSync(
      path.join(this.dir, "integrations.json"),
      JSON.stringify(candidates, null, 2),
    );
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

  private async isGitRepository(): Promise<boolean> {
    try {
      await this.git(["rev-parse", "--git-dir"]);
      return true;
    } catch (e) {
      const message = e instanceof Error ? e.message : `${e}`;
      if (message.includes("not a git repository")) {
        return false;
      }
      throw e;
    }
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
