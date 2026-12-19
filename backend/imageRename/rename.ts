import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { findUriInDirs } from "@continuedev/shared/util/uri";

import type { IDE } from "..";
import { throwIfFileIsSecurityConcern } from "../indexing/ignore";

/**
 * Workspace-confined, no-overwrite rename (#151), shared by the
 * rename_file tool and the batch image rename workflow. The actual
 * filesystem operation goes through the IDE boundary, where the
 * desktop implementation authorizes both paths with the workspace
 * filesystem policy. This module never touches raw fs and never
 * composes a shell command.
 */

export interface WorkspacePath {
  uri: string;
  /** Workspace-relative path with forward slashes. */
  relative: string;
}

function extensionOf(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? name;
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot).toLowerCase() : "";
}

function toUri(fsPath: string): string {
  return pathToFileURL(fsPath).href;
}

/**
 * Resolve a model or workflow supplied path inside the workspace.
 * Tilde paths, parent escapes, and absolute paths outside every
 * workspace root are rejected: rename is workspace-only by design,
 * there is no external approval flow for moving files.
 */
export async function resolveWorkspacePath(
  ide: IDE,
  input: string,
  label: string,
): Promise<WorkspacePath> {
  const trimmed = input.trim().replace(/^(\.\/)+/, "");
  if (!trimmed || trimmed.includes("\0")) {
    throw new Error(`${label} must not be empty.`);
  }
  if (trimmed.startsWith("~")) {
    throw new Error(
      `${label} "${input}" uses a tilde prefix. Rename only works inside the workspace; copy the exact relative name from a listing.`,
    );
  }
  const workspaceDirs = await ide.getWorkspaceDirs();
  if (workspaceDirs.length === 0) {
    throw new Error("No workspace folder is open, so nothing can be renamed.");
  }
  let fsPath: string;
  if (trimmed.startsWith("file://")) {
    fsPath = fileURLToPath(trimmed);
  } else if (path.isAbsolute(trimmed)) {
    fsPath = path.normalize(trimmed);
  } else {
    if (trimmed.split(/[\\/]/).includes("..")) {
      throw new Error(
        `${label} "${input}" escapes the workspace with "..". Rename only works inside the workspace.`,
      );
    }
    const root = fileURLToPath(workspaceDirs[0]);
    fsPath = path.resolve(root, trimmed);
  }
  const uri = toUri(fsPath);
  const { foundInDir, relativePathOrBasename } = findUriInDirs(
    uri,
    workspaceDirs,
  );
  if (!foundInDir) {
    throw new Error(
      `${label} "${input}" is outside the workspace. Rename only works inside the workspace; copy the exact relative name from a listing.`,
    );
  }
  throwIfFileIsSecurityConcern(fsPath);
  return { uri, relative: relativePathOrBasename };
}

export interface RenameResult {
  oldRelative: string;
  newRelative: string;
  newUri: string;
  /** Set when the requested extension was corrected to the original. */
  extensionCorrectedFrom?: string;
}

/**
 * Rename one file inside the workspace. No-overwrite, extension
 * preserved, verified after the move. A bare new filename (no path
 * separator) lands beside the old file; a new path with separators
 * is workspace-relative.
 */
export async function renameWorkspaceFile(
  ide: IDE,
  oldPath: string,
  newPath: string,
): Promise<RenameResult> {
  if (!ide.renameFile) {
    throw new Error("Renaming files is not available in this app.");
  }
  const oldResolved = await resolveWorkspacePath(ide, oldPath, "oldPath");
  let newInput = newPath.trim().replace(/^(\.\/)+/, "");
  if (
    newInput &&
    !newInput.includes("/") &&
    !newInput.includes("\\") &&
    !path.isAbsolute(newInput) &&
    !newInput.startsWith("file://") &&
    !newInput.startsWith("~")
  ) {
    const dir = path.posix.dirname(oldResolved.relative);
    if (dir && dir !== ".") {
      newInput = `${dir}/${newInput}`;
    }
  }
  let newResolved = await resolveWorkspacePath(ide, newInput, "newPath");

  const oldExt = extensionOf(oldResolved.relative);
  const newExt = extensionOf(newResolved.relative);
  let extensionCorrectedFrom: string | undefined;
  if (oldExt !== newExt) {
    // Models routinely invent a generic extension (.png for a .jpeg
    // photo). Failing the whole rename wastes a turn and derails a
    // small model; the stem is the intent, so keep the original
    // extension and report the correction.
    extensionCorrectedFrom = newExt || "(none)";
    const corrected = newExt
      ? newResolved.relative.slice(0, -newExt.length) + oldExt
      : newResolved.relative + oldExt;
    newResolved = await resolveWorkspacePath(ide, corrected, "newPath");
  }
  if (oldResolved.uri === newResolved.uri) {
    throw new Error(
      `"${oldResolved.relative}" already has that name; nothing to rename.`,
    );
  }
  if (!(await ide.fileExists(oldResolved.uri))) {
    throw new Error(
      `File "${oldResolved.relative}" does not exist. List the folder with ls and copy the exact filename, character for character; never invent a folder prefix.`,
    );
  }
  if (await ide.fileExists(newResolved.uri)) {
    throw new Error(
      `Destination "${newResolved.relative}" already exists. Rename never overwrites; pick a different name, for example with a _2 suffix.`,
    );
  }
  await ide.renameFile(oldResolved.uri, newResolved.uri);
  if (await ide.fileExists(oldResolved.uri)) {
    throw new Error(
      `Rename did not complete: "${oldResolved.relative}" still exists after the move.`,
    );
  }
  if (!(await ide.fileExists(newResolved.uri))) {
    throw new Error(
      `Rename did not complete: "${newResolved.relative}" is missing after the move.`,
    );
  }
  return {
    oldRelative: oldResolved.relative,
    newRelative: newResolved.relative,
    newUri: newResolved.uri,
    extensionCorrectedFrom,
  };
}
