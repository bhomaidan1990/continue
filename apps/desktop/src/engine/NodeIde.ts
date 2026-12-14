import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { hostname, userInfo } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";

import { rgPath } from "@vscode/ripgrep";
import type { IdeInfo, Range } from "core";
import { defaultIgnoresGlob } from "core/indexing/ignore";
import FileSystemIde from "core/util/filesystem";

const NO_MATCHES =
  "No matches found. Build, secrets, etc. dirs and files are not included.";

function run(
  command: string,
  args: string[],
  cwd: string,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (data) => (stdout += data.toString()));
    child.stderr.on("data", (data) => (stderr += data.toString()));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

function splitDiff(diff: string): string[] {
  return diff.split(/(?=diff --git a\/.* b\/.*)/).filter((d) => d.trim());
}

export class NodeIde extends FileSystemIde {
  constructor(private readonly workspaceUri: string) {
    super(workspaceUri);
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

  getUniqueId(): Promise<string> {
    return Promise.resolve(
      createHash("sha256")
        .update(`${hostname()}:${userInfo().username}`)
        .digest("hex"),
    );
  }

  async readRangeInFile(fileUri: string, range: Range): Promise<string> {
    const lines = (await readFile(fileURLToPath(fileUri), "utf8")).split("\n");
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
    const { code, stdout } = await run(
      "git",
      ["rev-parse", "--abbrev-ref", "HEAD"],
      fileURLToPath(dir),
    );
    return code === 0 ? stdout.trim() : "NONE";
  }

  async getGitRootPath(dir: string): Promise<string | undefined> {
    const { code, stdout } = await run(
      "git",
      ["rev-parse", "--show-toplevel"],
      fileURLToPath(dir),
    );
    return code === 0 ? pathToFileURL(stdout.trim()).href : undefined;
  }

  async getRepoName(dir: string): Promise<string | undefined> {
    const { code, stdout } = await run(
      "git",
      ["remote", "get-url", "origin"],
      fileURLToPath(dir),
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
      "--glob",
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
      "--glob",
      defaultIgnoresGlob,
    ]);
    if (output === NO_MATCHES) {
      return [];
    }
    const files = output.split("\n").filter(Boolean);
    return maxResults ? files.slice(0, maxResults) : files;
  }

  async subprocess(command: string, cwd?: string): Promise<[string, string]> {
    const { code, stdout, stderr } = await run(
      "sh",
      ["-c", command],
      cwd ?? fileURLToPath(this.workspaceUri),
    );
    if (code !== 0) {
      throw new Error(stderr);
    }
    return [stdout, stderr];
  }
}
