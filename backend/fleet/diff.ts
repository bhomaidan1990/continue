import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

import {
  WorkerDiffArtifact,
  WorkerDiffFile,
  WorkerDiffValidation,
} from "@continuedev/shared/fleet/diff";
import { WorkerWorkspace } from "@continuedev/shared/fleet/types";

const run = promisify(execFile);

/** Stored patch cap. The worktree itself remains the full record. */
export const MAX_PATCH_CHARS = 1_000_000;
/** Untracked files larger than this are counted without reading them. */
const MAX_COUNT_BYTES = 5_000_000;

export interface DiffOwner extends WorkerWorkspace {
  runId: string;
  workerId: string;
}

export interface CollectedDiff {
  artifact: WorkerDiffArtifact;
  patch: string;
}

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await run("git", args, {
    cwd,
    maxBuffer: 64 * 1024 * 1024,
    timeout: 30_000,
  });
  return stdout;
}

async function gitOk(cwd: string, args: string[]): Promise<boolean> {
  try {
    await git(cwd, args);
    return true;
  } catch {
    return false;
  }
}

const STATUS: Record<string, WorkerDiffFile["status"]> = {
  A: "added",
  M: "modified",
  D: "deleted",
  R: "renamed",
  C: "copied",
  T: "typechange",
};

/**
 * Reject any Git-reported path that is not a plain relative path inside
 * the worktree. Git normally guarantees this; a crafted index or a path
 * escaping through ".." must never become a trusted artifact reference.
 */
function assertInsideRelative(file: string): void {
  const normalized = path.posix.normalize(file);
  if (
    path.isAbsolute(file) ||
    normalized === ".." ||
    normalized.startsWith("../") ||
    normalized.includes("\0")
  ) {
    throw new Error(`Changed path escapes the assigned worktree: ${file}`);
  }
}

function parseNameStatus(output: string): WorkerDiffFile[] {
  const fields = output.split("\0").filter((field) => field.length > 0);
  const files: WorkerDiffFile[] = [];
  for (let i = 0; i < fields.length;) {
    const code = fields[i++];
    const status = STATUS[code[0]];
    if (!status) {
      throw new Error(`Unknown git diff status: ${code}`);
    }
    if (status === "renamed" || status === "copied") {
      const previousPath = fields[i++];
      const file = fields[i++];
      assertInsideRelative(previousPath);
      assertInsideRelative(file);
      files.push({
        path: file,
        previousPath,
        status,
        additions: 0,
        deletions: 0,
        binary: false,
      });
    } else {
      const file = fields[i++];
      assertInsideRelative(file);
      files.push({
        path: file,
        status,
        additions: 0,
        deletions: 0,
        binary: false,
      });
    }
  }
  return files;
}

function applyNumstat(output: string, files: WorkerDiffFile[]): void {
  const byPath = new Map(files.map((file) => [file.path, file]));
  const fields = output.split("\0");
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i];
    if (!field) continue;
    const match = field.match(/^(-|\d+)\t(-|\d+)\t(.*)$/s);
    if (!match) continue;
    const [, additions, deletions, rest] = match;
    // With -z, a rename or copy has an empty path here and the old and
    // new paths follow as separate NUL-terminated fields.
    const file = rest === "" ? fields[++i] && fields[++i] : rest;
    const entry = file ? byPath.get(file) : undefined;
    if (!entry) continue;
    entry.binary = additions === "-" || deletions === "-";
    entry.additions = entry.binary ? 0 : Number(additions);
    entry.deletions = entry.binary ? 0 : Number(deletions);
  }
}

function untrackedFile(root: string, file: string): WorkerDiffFile {
  assertInsideRelative(file);
  const full = path.join(root, file);
  const stat = fs.lstatSync(full);
  if (stat.isSymbolicLink()) {
    // Never follow a symlink out of the worktree; the link itself is the
    // change, counted as one added line like git counts it.
    return {
      path: file,
      status: "untracked",
      additions: 1,
      deletions: 0,
      binary: false,
    };
  }
  if (!stat.isFile() || stat.size > MAX_COUNT_BYTES) {
    return {
      path: file,
      status: "untracked",
      additions: 0,
      deletions: 0,
      binary: false,
      truncated: true,
    };
  }
  const content = fs.readFileSync(full);
  const binary = content.includes(0);
  const additions = binary
    ? 0
    : content.toString("utf8").split("\n").length -
      (content.length && content[content.length - 1] === 10 ? 1 : 0);
  return {
    path: file,
    status: "untracked",
    additions: content.length === 0 ? 0 : additions,
    deletions: 0,
    binary,
  };
}

/**
 * Validate worker-reported modified files against the Git-derived set.
 * Absolute paths inside the worktree are relativized; anything escaping
 * the worktree, including through a symlink, is rejected as unverified.
 */
export function validateReportedFiles(
  root: string,
  reportedFiles: string[],
  gitFiles: WorkerDiffFile[],
): WorkerDiffValidation {
  const known = new Set<string>();
  for (const file of gitFiles) {
    known.add(file.path);
    if (file.previousPath) known.add(file.previousPath);
  }
  const verifiedFiles: string[] = [];
  const unverifiedFiles: string[] = [];
  const reported = new Set<string>();
  for (const raw of reportedFiles) {
    const relative = path.isAbsolute(raw)
      ? path.relative(root, raw).split(path.sep).join("/")
      : path.posix.normalize(raw.replace(/^\.\//, ""));
    reported.add(relative);
    let escapes =
      relative === ".." ||
      relative.startsWith("../") ||
      path.isAbsolute(relative);
    if (!escapes) {
      const full = path.join(root, relative);
      if (fs.existsSync(full)) {
        const real = fs.realpathSync(full);
        escapes = real !== root && !real.startsWith(root + path.sep);
      }
    }
    if (escapes || !known.has(relative)) {
      unverifiedFiles.push(raw);
    } else if (!verifiedFiles.includes(relative)) {
      verifiedFiles.push(relative);
    }
  }
  return {
    reportedFiles: [...reportedFiles],
    verifiedFiles,
    unverifiedFiles,
    unreportedFiles: gitFiles
      .map((file) => file.path)
      .filter((file) => !reported.has(file)),
    verified: unverifiedFiles.length === 0,
  };
}

/**
 * Collect a worker diff independently from Git state in its assigned
 * worktree, against the recorded base revision. Includes committed,
 * staged, unstaged and untracked changes. Throws when the references do
 * not belong to the assigned worktree: missing path, wrong top level,
 * wrong branch, unknown base revision, or a base that is not an ancestor
 * of the worktree HEAD.
 */
export async function collectWorkerDiff(
  owner: DiffOwner,
  attempt: number,
  reportedFiles: string[] = [],
): Promise<CollectedDiff> {
  if (!fs.existsSync(owner.path)) {
    throw new Error(
      `Worker ${owner.workerId} worktree is missing: ${owner.path}`,
    );
  }
  const root = fs.realpathSync(owner.path);
  const topLevel = (await git(root, ["rev-parse", "--show-toplevel"])).trim();
  if (fs.realpathSync(topLevel) !== root) {
    throw new Error(
      `Path ${owner.path} is not the top level of its git worktree`,
    );
  }
  const branch = (
    await git(root, ["symbolic-ref", "--short", "-q", "HEAD"]).catch(() => "")
  ).trim();
  if (branch !== owner.branch) {
    throw new Error(
      `Worktree ${root} is on branch "${branch || "detached HEAD"}", not the assigned "${owner.branch}"`,
    );
  }
  const base = (
    await git(root, [
      "rev-parse",
      "--verify",
      `${owner.baseRevision}^{commit}`,
    ]).catch(() => "")
  ).trim();
  if (!base || base !== owner.baseRevision) {
    throw new Error(
      `Base revision ${owner.baseRevision} is not a known commit for worker ${owner.workerId}`,
    );
  }
  if (!(await gitOk(root, ["merge-base", "--is-ancestor", base, "HEAD"]))) {
    throw new Error(
      `Base revision ${base} is not an ancestor of the worktree HEAD`,
    );
  }
  const headRevision = (await git(root, ["rev-parse", "HEAD"])).trim();
  const commits = Number(
    (await git(root, ["rev-list", "--count", `${base}..HEAD`])).trim(),
  );
  const status = await git(root, ["status", "--porcelain=v1", "-z"]);
  const files = parseNameStatus(
    await git(root, ["diff", "--name-status", "-z", "-M", base, "--"]),
  );
  applyNumstat(
    await git(root, ["diff", "--numstat", "-z", "-M", base, "--"]),
    files,
  );
  const untracked = (
    await git(root, ["ls-files", "--others", "--exclude-standard", "-z"])
  )
    .split("\0")
    .filter(Boolean)
    .map((file) => untrackedFile(root, file));
  const all = [...files, ...untracked].sort((a, b) =>
    a.path.localeCompare(b.path),
  );

  let patch = await git(root, ["diff", "--binary", "-M", base, "--"]);
  let skippedUntrackedPatch = false;
  for (const file of untracked) {
    if (patch.length >= MAX_PATCH_CHARS) break;
    if (file.truncated) {
      // Oversized or non-regular untracked file: counted in the
      // inventory, but never read into the stored patch.
      skippedUntrackedPatch = true;
      continue;
    }
    const part = await git(root, [
      "diff",
      "--no-index",
      "--binary",
      "--",
      "/dev/null",
      file.path,
    ]).catch((error: { stdout?: string }) => error.stdout ?? "");
    patch += part;
  }
  const patchTruncated =
    skippedUntrackedPatch || patch.length > MAX_PATCH_CHARS;
  if (patchTruncated) patch = patch.slice(0, MAX_PATCH_CHARS);

  const artifact: WorkerDiffArtifact = {
    ref: `diff:${owner.workerId}:${attempt}`,
    runId: owner.runId,
    workerId: owner.workerId,
    attempt,
    baseRevision: base,
    headRevision,
    branch: owner.branch,
    worktreePath: root,
    collectedAt: Date.now(),
    files: all,
    totals: {
      files: all.length,
      additions: all.reduce((sum, file) => sum + file.additions, 0),
      deletions: all.reduce((sum, file) => sum + file.deletions, 0),
    },
    uncommitted: status.length > 0,
    commits,
    patchTruncated: patchTruncated || undefined,
    validation: validateReportedFiles(root, reportedFiles, all),
  };
  return { artifact, patch };
}
