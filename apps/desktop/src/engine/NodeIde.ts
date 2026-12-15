import { randomUUID } from "node:crypto";
import {
  access,
  chmod,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  stat,
  unlink,
} from "node:fs/promises";
import { dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { rgPath } from "@vscode/ripgrep";
import type { FileStatsMap, FileType, IdeInfo, Range } from "core";
import {
  defaultIgnoresGlob,
  isSecurityConcern,
} from "core/indexing/ignore";
import { SENSITIVE_PATH_EXPLANATION } from "core/security/sensitivePaths";
import FileSystemIde from "core/util/filesystem";

import { getOrCreateInstallationId } from "../security/installationId";

import {
  executeArgv,
  executeRawShell,
  PROCESS_EXECUTION_LIMITS,
} from "../security/processExecution";
import {
  createWorkspaceFsPolicy,
  defaultContinueReadRoots,
  type WorkspaceFsPolicy,
} from "../security/workspaceFsPolicy";

const NO_MATCHES =
  "No matches found. Build/dependency dirs and sensitive paths are not " +
  `included. ${SENSITIVE_PATH_EXPLANATION}`;

/**
 * Fixed internal commands only (git, bundled ripgrep): argv form through
 * the sole spawn service (ADR-02), so they inherit the env allowlist (no
 * provider keys), timeout, output cap, and tree-kill. The executable is
 * never model-chosen, hence `allowWorkspaceExecutable` (the bundled rg
 * binary can live inside the workspace when developing Continue itself).
 * CWD confinement for the git helpers is PR-1.1's fs policy; the
 * model-reachable `subprocess` below confines cwd itself.
 */
async function run(
  command: string,
  args: string[],
  cwd: string,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const result = await executeArgv({
    executable: command,
    args,
    cwd,
    allowWorkspaceExecutable: true,
    maxOutputBytesPerStream:
      PROCESS_EXECUTION_LIMITS.maxOutputBytesPerStream,
    context: { permissionMode: "argv", approver: "internal" },
  });
  return {
    code: result.exitCode,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

function splitDiff(diff: string): string[] {
  return diff.split(/(?=diff --git a\/.* b\/.*)/).filter((d) => d.trim());
}

export class NodeIde extends FileSystemIde {
  /**
   * Sole path allow/deny entry point (ADR-01 / PR-1.1): every filesystem
   * path this IDE touches is authorized here first. The workspace root is
   * read/write; the global `~/.continue` root is read-only (config, rules,
   * skills) with the sensitive denylist still applied inside it. The
   * inherited FileSystemIde fs methods are all overridden below so no
   * unchecked path remains reachable through this class.
   */
  private readonly fsPolicy: WorkspaceFsPolicy;

  constructor(private readonly workspaceUri: string) {
    super(workspaceUri);
    this.fsPolicy = createWorkspaceFsPolicy({
      workspaceRoot: workspaceUri,
      // Model-initiated surface (PR-1.6): sensitive paths hard-denied and
      // hidden from listings, unlike the user-actor workbench explorer.
      actor: "model",
      readOnlyRoots: defaultContinueReadRoots(),
    });
  }

  async readFile(fileUri: string): Promise<string> {
    return readFile(this.fsPolicy.authorize(fileUri, "read"), "utf8");
  }

  /**
   * Throw if this URI may not be written by the model actor. Edit
   * transactions (PR-2.1) call this before persisting a proposal so a
   * denied path's content never reaches the transaction DB.
   */
  assertWritable(fileUri: string): void {
    this.fsPolicy.authorize(fileUri, "write");
  }

  async writeFile(fileUri: string, contents: string): Promise<void> {
    const path = this.fsPolicy.authorize(fileUri, "write");
    // Atomic per-file write (ADR-03): temp sibling + fsync + rename,
    // so a crash mid-write leaves either the old or the new content,
    // never a torn file. The temp name is ours, in the authorized
    // directory; existing permissions are carried over.
    await mkdir(dirname(path), { recursive: true });
    const tmp = `${path}.continue-tmp-${randomUUID()}`;
    try {
      const handle = await open(tmp, "w", 0o600);
      try {
        await handle.writeFile(contents, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      const existing = await stat(path).catch(() => undefined);
      await chmod(tmp, existing ? existing.mode & 0o777 : 0o644);
      await rename(tmp, path);
    } catch (error) {
      await unlink(tmp).catch(() => undefined);
      throw error;
    }
  }

  async removeFile(fileUri: string): Promise<void> {
    await unlink(this.fsPolicy.authorize(fileUri, "delete"));
  }

  async listDir(dir: string): Promise<[string, FileType][]> {
    const entries = await readdir(this.fsPolicy.authorize(dir, "list"), {
      withFileTypes: true,
    });
    return entries
      .filter((entry) => !this.fsPolicy.isHiddenEntryName(entry.name))
      .map(
        (entry): [string, FileType] => [
          entry.name,
          entry.isDirectory()
            ? (2 as FileType.Directory)
            : entry.isSymbolicLink()
              ? (64 as FileType.SymbolicLink)
              : (1 as FileType.File),
        ],
      );
  }

  async fileExists(fileUri: string): Promise<boolean> {
    try {
      await access(this.fsPolicy.authorize(fileUri, "read"));
      return true;
    } catch {
      // Denied and missing are indistinguishable to callers on purpose.
      return false;
    }
  }

  async getFileStats(fileUris: string[]): Promise<FileStatsMap> {
    const result: FileStatsMap = {};
    for (const uri of fileUris) {
      try {
        const stats = await stat(this.fsPolicy.authorize(uri, "read"));
        result[uri] = { lastModified: stats.mtimeMs, size: stats.size };
      } catch {
        // Denied/missing files are omitted, matching prior behavior.
      }
    }
    return result;
  }

  getIdeInfo(): Promise<IdeInfo> {
    return Promise.resolve({
      ideType: "vscode",
      name: "Continue Desktop",
      version: process.versions.node,
      remoteName: "local",
      extensionVersion: "0.0.1",
      isPrerelease: true,
    });
  }

  async getUniqueId(): Promise<string> {
    const userDataDir = process.env.CONTINUE_USER_DATA_DIR;
    if (!userDataDir) {
      throw new Error(
        "CONTINUE_USER_DATA_DIR is required for installation identity",
      );
    }
    return getOrCreateInstallationId(userDataDir);
  }

  async readRangeInFile(fileUri: string, range: Range): Promise<string> {
    const lines = (
      await readFile(this.fsPolicy.authorize(fileUri, "read"), "utf8")
    ).split("\n");
    const selected = lines.slice(range.start.line, range.end.line + 1);
    if (selected.length === 0) {
      return "";
    }
    selected[selected.length - 1] = selected[selected.length - 1].slice(
      0,
      range.end.character,
    );
    selected[0] = selected[0].slice(range.start.character);
    return selected.join("\n");
  }

  async getDiff(includeUnstaged: boolean): Promise<string[]> {
    const cwd = fileURLToPath(this.workspaceUri);
    const diffs = [(await run("git", ["diff", "--cached"], cwd)).stdout];
    if (includeUnstaged) {
      diffs.push((await run("git", ["diff"], cwd)).stdout);
    }
    return diffs.flatMap(splitDiff);
  }

  async getBranch(dir: string): Promise<string> {
    let cwd: string;
    try {
      cwd = this.fsPolicy.authorize(dir, "list");
    } catch {
      return "NONE";
    }
    const { code, stdout } = await run(
      "git",
      ["rev-parse", "--abbrev-ref", "HEAD"],
      cwd,
    );
    if (code !== 0) {
      return "NONE";
    }
    const branch = stdout.trim();
    if (branch !== "HEAD") {
      return branch;
    }
    // Detached HEAD: the literal "HEAD" would collapse every detached
    // state into one index tag. Tag by commit instead so retrieval only
    // matches content indexed at this commit. (Old "HEAD" tags are
    // orphaned and reindexed on the next refresh.)
    const head = await run("git", ["rev-parse", "--short", "HEAD"], cwd);
    const sha = head.code === 0 ? head.stdout.trim() : "";
    return sha ? `detached:${sha}` : "HEAD";
  }

  async getGitRootPath(dir: string): Promise<string | undefined> {
    let cwd: string;
    try {
      cwd = this.fsPolicy.authorize(dir, "list");
    } catch {
      return undefined;
    }
    const { code, stdout } = await run(
      "git",
      ["rev-parse", "--show-toplevel"],
      cwd,
    );
    return code === 0 ? pathToFileURL(stdout.trim()).href : undefined;
  }

  async getRepoName(dir: string): Promise<string | undefined> {
    let cwd: string;
    try {
      cwd = this.fsPolicy.authorize(dir, "list");
    } catch {
      return undefined;
    }
    const { code, stdout } = await run(
      "git",
      ["remote", "get-url", "origin"],
      cwd,
    );
    if (code !== 0) {
      return undefined;
    }
    return stdout
      .trim()
      .replace(/\.git$/, "")
      .split(/[/:]/)
      .slice(-2)
      .join("/");
  }

  private async ripgrep(args: string[]): Promise<string> {
    const { code, stdout, stderr } = await run(
      rgPath,
      args,
      fileURLToPath(this.workspaceUri),
    );
    if (code === 0) {
      return stdout;
    }
    if (code === 1) {
      return NO_MATCHES;
    }
    throw new Error(`ripgrep exited with code ${code}: ${stderr}`);
  }

  getSearchResults(query: string, maxResults?: number): Promise<string> {
    return this.ripgrep([
      "-i",
      "--ignore-file",
      ".continueignore",
      "--ignore-file",
      ".gitignore",
      "-C",
      "2",
      "--heading",
      // --iglob (case-insensitive) so ID_RSA/.ENV cannot slip past search
      // on a case-insensitive filesystem; same glob source as indexing.
      "--iglob",
      defaultIgnoresGlob,
      ...(maxResults ? ["-m", String(maxResults)] : []),
      "-e",
      query,
      ".",
    ]);
  }

  async getFileResults(
    pattern: string,
    maxResults?: number,
  ): Promise<string[]> {
    const output = await this.ripgrep([
      "--files",
      "--iglob",
      pattern,
      "--ignore-file",
      ".continueignore",
      "--ignore-file",
      ".gitignore",
      "--iglob",
      defaultIgnoresGlob,
    ]);
    if (output === NO_MATCHES) {
      return [];
    }
    // Belt-and-braces over the rg glob: same shared check as tools/index.
    const files = output
      .split("\n")
      .filter(Boolean)
      .filter((file) => !isSecurityConcern(file));
    return maxResults ? files.slice(0, maxResults) : files;
  }

  /**
   * Legacy string-command protocol (`IDE.subprocess`). A string command is
   * raw shell, which ADR-02 makes a separate permission class: never
   * implied by argv approval, never auto-approved, and only runnable with
   * an explicit per-run user grant for the exact command. This IDE has no
   * approval channel, so it cannot obtain that grant and the call is
   * denied (previously it ran unconstrained `sh -c` with the full engine
   * environment, provider keys included). Model-facing shell goes through
   * the permission-classified terminal tool; programmatic callers should
   * use argv execution (`executeArgv`). No in-core callers of this method
   * exist on devel (protocol plumbing only), so the deny is intentional
   * and breaking only for unknown external protocol senders.
   */
  async subprocess(command: string, cwd?: string): Promise<[string, string]> {
    const workspaceRoot = fileURLToPath(this.workspaceUri);
    const result = await executeRawShell({
      command,
      cwd: (this.fsPolicy.authorize(cwd ?? this.workspaceUri, "list"), cwd)
        ? cwd.startsWith("file:")
          ? fileURLToPath(cwd)
          : cwd
        : workspaceRoot,
      workspaceRoots: [workspaceRoot],
      context: { permissionMode: "raw-shell", approver: "none" },
      // No permission grant: denied by design, see above.
    });
    if (result.exitCode !== 0) {
      throw new Error(result.stderr);
    }
    return [result.stdout, result.stderr];
  }
}
