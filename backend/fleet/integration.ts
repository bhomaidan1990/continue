import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

import { WorkerDiffArtifact } from "@continuedev/shared/fleet/diff";
import {
  IntegrationCandidate,
  IntegrationConflict,
} from "@continuedev/shared/fleet/integration";

const run = promisify(execFile);

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await run("git", args, {
    cwd,
    maxBuffer: 64 * 1024 * 1024,
    timeout: 60_000,
  });
  return stdout;
}

async function gitResult(
  cwd: string,
  args: string[],
): Promise<{ ok: boolean; output: string }> {
  try {
    return { ok: true, output: await git(cwd, args) };
  } catch (error) {
    const e = error as { stdout?: string; stderr?: string; message: string };
    return { ok: false, output: (e.stderr || e.stdout || e.message).trim() };
  }
}

/**
 * Reject a patch that references paths outside the workspace. Git apply
 * already refuses unsafe paths without --unsafe-paths; this explicit
 * check runs first so a crafted artifact patch is reported, not applied.
 */
export function validatePatchPaths(patch: string): void {
  const check = (raw: string) => {
    const file = raw.replace(/^[ab]\//, "").replace(/^"|"$/g, "");
    if (file === "/dev/null") return;
    const normalized = path.posix.normalize(file);
    if (
      path.isAbsolute(file) ||
      normalized === ".." ||
      normalized.startsWith("../") ||
      normalized === ".git" ||
      normalized.startsWith(".git/") ||
      normalized.includes("\0")
    ) {
      throw new Error(`Patch path escapes the workspace: ${raw}`);
    }
  };
  for (const line of patch.split("\n")) {
    if (line.startsWith("diff --git ")) {
      const parts = line.slice("diff --git ".length).split(" ");
      parts.forEach(check);
    } else if (line.startsWith("--- ") || line.startsWith("+++ ")) {
      check(line.slice(4).split("\t")[0]);
    } else if (
      line.startsWith("rename from ") ||
      line.startsWith("rename to ") ||
      line.startsWith("copy from ") ||
      line.startsWith("copy to ")
    ) {
      check(line.slice(line.indexOf(" ", 7) + 1));
    }
  }
}

/** Files changed in the main workspace since the artifact base revision. */
async function mainOverlap(
  root: string,
  artifact: WorkerDiffArtifact,
  mainHead: string,
): Promise<string[]> {
  const changed = (
    await git(root, [
      "diff",
      "--name-only",
      "-z",
      `${artifact.baseRevision}..${mainHead}`,
      "--",
    ]).catch(() => "")
  )
    .split("\0")
    .filter(Boolean);
  const mine = new Set(
    artifact.files.flatMap((file) =>
      file.previousPath ? [file.path, file.previousPath] : [file.path],
    ),
  );
  return changed.filter((file) => mine.has(file));
}

/**
 * Prepare a candidate integration in its own detached worktree at the
 * current main HEAD. The main workspace is not touched. Each worker
 * patch is validated and applied independently: patches that apply
 * cleanly are combined, patches that conflict are reported per worker
 * and left out, never silently applied or silently dropped.
 */
export async function prepareCandidate(
  root: string,
  dir: string,
  candidateId: string,
  artifacts: WorkerDiffArtifact[],
): Promise<IntegrationCandidate> {
  if (!artifacts.length) {
    throw new Error("No worker diffs selected for integration");
  }
  const mainHead = (await git(root, ["rev-parse", "HEAD"])).trim();
  const candidatePath = path.join(dir, "candidates", candidateId);
  fs.mkdirSync(path.dirname(candidatePath), { recursive: true });
  await git(root, ["worktree", "add", "--detach", candidatePath, mainHead]);
  const appliedWorkerIds: string[] = [];
  const conflicts: IntegrationConflict[] = [];
  for (const artifact of artifacts) {
    const conflict = async (reason: string) => {
      conflicts.push({
        workerId: artifact.workerId,
        ref: artifact.ref,
        files: await mainOverlap(root, artifact, mainHead).then((overlap) =>
          overlap.length ? overlap : artifact.files.map((f) => f.path),
        ),
        reason,
      });
    };
    if (!artifact.files.length) {
      await conflict("Worker diff has no changes to integrate");
      continue;
    }
    if (artifact.patchTruncated) {
      await conflict(
        "Stored patch is truncated; integrate from the retained worktree manually",
      );
      continue;
    }
    if (!artifact.patchPath || !fs.existsSync(artifact.patchPath)) {
      await conflict("Diff patch artifact is missing on disk");
      continue;
    }
    try {
      validatePatchPaths(fs.readFileSync(artifact.patchPath, "utf8"));
    } catch (error) {
      await conflict(error instanceof Error ? error.message : `${error}`);
      continue;
    }
    const applied = await gitResult(candidatePath, [
      "apply",
      "--binary",
      artifact.patchPath,
    ]);
    if (applied.ok) {
      appliedWorkerIds.push(artifact.workerId);
    } else {
      await conflict(
        `Patch does not apply cleanly against main HEAD ${mainHead.slice(0, 8)}: ${applied.output.split("\n").slice(0, 4).join("; ")}`,
      );
    }
  }
  await git(candidatePath, ["add", "-A"]);
  const patch = await git(candidatePath, [
    "diff",
    "--cached",
    "--binary",
    mainHead,
    "--",
  ]);
  const numstat = (
    await git(candidatePath, [
      "diff",
      "--cached",
      "--numstat",
      "-z",
      mainHead,
      "--",
    ])
  ).split("\0");
  const files: IntegrationCandidate["files"] = [];
  for (let i = 0; i < numstat.length; i++) {
    const match = numstat[i].match(/^(-|\d+)\t(-|\d+)\t(.*)$/s);
    if (!match) continue;
    // With -z, a rename or copy has an empty path here and the old and
    // new paths follow as separate NUL-terminated fields.
    const file = match[3] === "" ? numstat[++i] && numstat[++i] : match[3];
    if (!file) continue;
    files.push({
      path: file,
      additions: match[1] === "-" ? 0 : Number(match[1]),
      deletions: match[2] === "-" ? 0 : Number(match[2]),
    });
  }
  const artifactsDir = path.join(dir, "artifacts");
  fs.mkdirSync(artifactsDir, { recursive: true });
  const patchPath = path.join(artifactsDir, `candidate-${candidateId}.patch`);
  fs.writeFileSync(patchPath, patch);
  return {
    candidateId,
    workerIds: artifacts.map((a) => a.workerId),
    appliedWorkerIds,
    refs: artifacts.map((a) => a.ref),
    mainHead,
    preparedAt: Date.now(),
    state: conflicts.length ? "conflict" : "candidate",
    path: fs.realpathSync(candidatePath),
    patchPath,
    files,
    totals: {
      files: files.length,
      additions: files.reduce((sum, f) => sum + f.additions, 0),
      deletions: files.reduce((sum, f) => sum + f.deletions, 0),
    },
    conflicts,
  };
}

/**
 * Apply a prepared candidate to the main workspace working tree. This is
 * the only path that modifies the main workspace, and it runs only from
 * an explicit human accept action. It revalidates immediately before
 * applying: main HEAD must not have moved since preparation, no
 * candidate file may be dirty in the main workspace, and the patch must
 * still apply cleanly. Any failure leaves the main workspace untouched.
 */
export async function acceptCandidate(
  root: string,
  candidate: IntegrationCandidate,
): Promise<IntegrationCandidate> {
  if (candidate.state === "accepted") {
    throw new Error(`Candidate ${candidate.candidateId} was already accepted`);
  }
  if (!candidate.appliedWorkerIds.length) {
    throw new Error(
      "Candidate has no cleanly applied worker patches to accept; resolve the reported conflicts first",
    );
  }
  const mainHead = (await git(root, ["rev-parse", "HEAD"])).trim();
  if (mainHead !== candidate.mainHead) {
    throw new Error(
      `Main workspace moved since the candidate was prepared (${candidate.mainHead.slice(0, 8)} -> ${mainHead.slice(0, 8)}); prepare a fresh candidate`,
    );
  }
  const dirty = (await git(root, ["status", "--porcelain=v1", "-z"]))
    .split("\0")
    .filter(Boolean)
    .map((entry) => entry.slice(3));
  const overlap = candidate.files
    .map((file) => file.path)
    .filter((file) => dirty.includes(file));
  if (overlap.length) {
    throw new Error(
      `Main workspace has uncommitted changes in candidate files: ${overlap.join(", ")}; commit or stash them, then prepare a fresh candidate`,
    );
  }
  if (!fs.existsSync(candidate.patchPath)) {
    throw new Error(`Candidate patch is missing: ${candidate.patchPath}`);
  }
  validatePatchPaths(fs.readFileSync(candidate.patchPath, "utf8"));
  const check = await gitResult(root, [
    "apply",
    "--check",
    "--binary",
    candidate.patchPath,
  ]);
  if (!check.ok) {
    throw new Error(
      `Candidate no longer applies cleanly: ${check.output.split("\n").slice(0, 4).join("; ")}`,
    );
  }
  await git(root, ["apply", "--binary", candidate.patchPath]);
  return { ...candidate, state: "accepted", acceptedAt: Date.now() };
}

export async function removeCandidateWorktree(
  root: string,
  candidate: IntegrationCandidate,
): Promise<void> {
  if (fs.existsSync(candidate.path)) {
    await gitResult(root, ["worktree", "remove", "--force", candidate.path]);
  }
  await gitResult(root, ["worktree", "prune"]);
}
