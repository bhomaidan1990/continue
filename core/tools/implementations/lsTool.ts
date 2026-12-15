import { ToolImpl } from ".";
import {
  defaultFileAndFolderSecurityIgnores,
  isSecurityConcern,
} from "../../indexing/ignore";
import { walkDir } from "../../indexing/walkDir";
import { SENSITIVE_PATH_EXPLANATION } from "../../security/sensitivePaths";
import { ContinueError, ContinueErrorReason } from "../../util/errors";
import { resolveInputPath } from "../../util/pathResolver";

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
    throw new ContinueError(
      ContinueErrorReason.DirectoryNotFound,
      `Directory ${args.dirPath} not found or is not accessible. You can use absolute paths, relative paths, or paths starting with ~`,
    );
  }

  // Model-initiated listing (PR-1.6): a sensitive directory itself is
  // denied with the same explanation as readFile/search/explorer marking.
  // The workspace root ("." / displayPath of the root) is never sensitive
  // merely for being the root.
  if (
    dirPath !== "." &&
    (isSecurityConcern(resolvedPath.displayPath) || isSecurityConcern(dirPath))
  ) {
    throw new ContinueError(
      ContinueErrorReason.FileIsSecurityConcern,
      `Listing ${resolvedPath.displayPath} is not allowed. ${SENSITIVE_PATH_EXPLANATION}`,
    );
  }

  const walked = await walkDir(resolvedPath.uri, extras.ide, {
    returnRelativeUrisPaths: true,
    include: "both",
    recursive: args?.recursive ?? false,
    // Show build/dist/etc. (non-security indexing ignores overridden),
    // but never sensitive/index-only-security entries: the security tier
    // from core/security/sensitivePaths.ts always applies to the model.
    overrideDefaultIgnores: defaultFileAndFolderSecurityIgnores,
  });

  // Belt-and-braces over the ignore globs (case variants like ID_RSA,
  // nested credential dirs) using the same shared check as other tools.
  const entries = walked.filter((entry) => !isSecurityConcern(entry));
  const omittedSensitive = walked.length - entries.length;

  const lines = entries.slice(0, MAX_LS_TOOL_LINES);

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

  if (omittedSensitive > 0) {
    contextItems.push({
      name: "Sensitive paths omitted",
      description: "",
      content: `${omittedSensitive} sensitive entr${
        omittedSensitive === 1 ? "y was" : "ies were"
      } omitted. ${SENSITIVE_PATH_EXPLANATION}`,
    });
  }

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
