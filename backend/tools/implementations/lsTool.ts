import ignore from "ignore";

import { ToolImpl } from ".";
import { walkDir } from "../../indexing/walkDir";
import { findUriInDirs } from "@continuedev/shared/util/uri";

import { resolveInputPath } from "../../util/pathResolver";
import {
  buildMissingDirectoryError,
  clearMissingPathRecord,
} from "./missingFileRecovery";

export function resolveLsToolDirPath(dirPath: string | undefined) {
  if (!dirPath || dirPath === ".") {
    return ".";
  }
  return dirPath.replace(/\\/g, "/");
}

const MAX_LS_TOOL_LINES = 200;

export const lsToolImpl: ToolImpl = async (args, extras) => {
  const dirPath = resolveLsToolDirPath(args?.dirPath);
  const resolvedPath = await resolveInputPath(extras.ide, dirPath);
  if (!resolvedPath) {
    // Missing relative directory: answer with did-you-mean
    // suggestions, the bounded workspace root listing, and guidance
    // instead of a generic dead-end (issue #141).
    throw await buildMissingDirectoryError(
      extras.ide,
      dirPath,
      extras.sessionId,
    );
  }

  // Absolute, tilde, and file:// paths resolve without an existence
  // check, so a guessed absolute directory inside the workspace would
  // otherwise surface as a generic walk failure. Outside the
  // workspace, fileExists cannot distinguish denied from missing and
  // listDir owns the read-approval flow, so do not pre-empt it here.
  let relativeToWorkspace: string | undefined;
  try {
    const workspaceDirs = await extras.ide.getWorkspaceDirs();
    const { foundInDir, relativePathOrBasename } = findUriInDirs(
      resolvedPath.uri,
      workspaceDirs,
    );
    if (foundInDir) {
      relativeToWorkspace = relativePathOrBasename;
    }
  } catch {
    relativeToWorkspace = resolvedPath.isWithinWorkspace ? dirPath : undefined;
  }
  if (
    relativeToWorkspace !== undefined &&
    !(await extras.ide.fileExists(resolvedPath.uri))
  ) {
    throw await buildMissingDirectoryError(
      extras.ide,
      relativeToWorkspace,
      extras.sessionId,
    );
  }
  clearMissingPathRecord(extras.sessionId, dirPath, "directory");
  if (relativeToWorkspace && relativeToWorkspace !== dirPath) {
    clearMissingPathRecord(extras.sessionId, relativeToWorkspace, "directory");
  }

  const directoriesOnly = args?.directoriesOnly === true;
  const entries = await walkDir(resolvedPath.uri, extras.ide, {
    returnRelativeUrisPaths: true,
    include: directoriesOnly ? "dirs" : "both",
    recursive: args?.recursive ?? false,
    overrideDefaultIgnores: ignore(), // Show all directories including dist/, build/, etc.
  });

  const lines = entries
    .slice(0, MAX_LS_TOOL_LINES)
    .map((entry) => (directoriesOnly ? `${entry}/` : entry));

  let content =
    lines.length > 0
      ? lines.join("\n")
      : `No files/folders found in ${resolvedPath.displayPath}`;

  const contextItems = [
    {
      name: "File/folder list",
      description: `Files/folders in ${resolvedPath.displayPath}`,
      content,
    },
  ];

  if (entries.length > MAX_LS_TOOL_LINES) {
    let warningContent = `${entries.length - MAX_LS_TOOL_LINES} ls entries were truncated`;
    if (args?.recursive) {
      warningContent += ". Try using a non-recursive search";
    }
    contextItems.push({
      name: "Truncation warning",
      description: "",
      content: warningContent,
    });
  }

  return contextItems;
};
