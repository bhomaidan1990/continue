import ignore from "ignore";

import { fileURLToPath } from "url";
import {
  INDEX_ONLY_DIR_GLOBS,
  INDEX_ONLY_FILE_GLOBS,
  SENSITIVE_INDEX_DIR_GLOBS,
  SENSITIVE_INDEX_FILE_GLOBS,
  SENSITIVE_INDEX_NEGATIONS,
  SENSITIVE_PATH_EXPLANATION,
  isIndexOnlyExcluded,
  sensitivePathMatch,
} from "../security/sensitivePaths";
import { ContinueError, ContinueErrorReason } from "../util/errors";

// Security-focused ignore patterns, derived from the single sensitive-path
// source in core/security/sensitivePaths.ts (PR-1.6): tier 1 (model hard
// deny) + tier 2 (index/search-exclude only). Do not add patterns here;
// add them to the appropriate tier there so explorer/tools/index agree.
export const DEFAULT_SECURITY_IGNORE_FILETYPES = [
  ...SENSITIVE_INDEX_FILE_GLOBS,
  ...INDEX_ONLY_FILE_GLOBS,
];

export const DEFAULT_SECURITY_IGNORE_DIRS = [
  ...SENSITIVE_INDEX_DIR_GLOBS,
  ...INDEX_ONLY_DIR_GLOBS,
];

// Additional non-security patterns for general indexing exclusion
export const ADDITIONAL_INDEXING_IGNORE_FILETYPES = [
  "*.DS_Store",
  "*-lock.json",
  "*.lock",
  "*.log",
  "*.ttf",
  "*.png",
  "*.jpg",
  "*.jpeg",
  "*.gif",
  "*.mp4",
  "*.svg",
  "*.ico",
  "*.pdf",
  "*.zip",
  "*.gz",
  "*.tar",
  "*.dmg",
  "*.tgz",
  "*.rar",
  "*.7z",
  "*.exe",
  "*.dll",
  "*.obj",
  "*.o",
  "*.o.d",
  "*.a",
  "*.lib",
  "*.so",
  "*.dylib",
  "*.ncb",
  "*.sdf",
  "*.woff",
  "*.woff2",
  "*.eot",
  "*.cur",
  "*.avi",
  "*.mpg",
  "*.mpeg",
  "*.mov",
  "*.mp3",
  "*.mkv",
  "*.webm",
  "*.jar",
  "*.onnx",
  "*.parquet",
  "*.pqt",
  "*.wav",
  "*.webp",
  "*.wasm",
  "*.plist",
  "*.profraw",
  "*.gcda",
  "*.gcno",
  "go.sum",
  "*.gitignore",
  "*.gitkeep",
  "*.continueignore",
  "*.csv",
  "*.uasset",
  "*.pdb",
  "*.bin",
  "*.pag",
  "*.swp",
  "*.jsonl",
  // "*.prompt", // can be incredibly confusing for the LLM to have another set of instructions injected into the prompt
  // Application specific
  ".continue/",
];

export const ADDITIONAL_INDEXING_IGNORE_DIRS = [
  ".git/",
  ".svn/",
  "node_modules/",
  "dist/",
  "build/",
  "Build/",
  "target/",
  "out/",
  "bin/",
  ".pytest_cache/",
  ".vscode-test/",
  "__pycache__/",
  "site-packages/",
  ".gradle/",
  ".mvn/",
  ".cache/",
  "gems/",
  "vendor/",

  ".venv/",
  "venv/",

  ".vscode/",
  ".idea/",
  ".vs/",
];

// Combined patterns: security + additional
export const DEFAULT_IGNORE_FILETYPES = [
  ...DEFAULT_SECURITY_IGNORE_FILETYPES,
  ...ADDITIONAL_INDEXING_IGNORE_FILETYPES,
];

export const DEFAULT_IGNORE_DIRS = [
  ...DEFAULT_SECURITY_IGNORE_DIRS,
  ...ADDITIONAL_INDEXING_IGNORE_DIRS,
];

export const DEFAULT_IGNORES = [
  ...DEFAULT_IGNORE_FILETYPES,
  ...DEFAULT_IGNORE_DIRS,
];

export const defaultIgnoresGlob = `!{${DEFAULT_IGNORES.join(",")}}`;

// Create ignore instances
export const defaultSecurityIgnoreFile = ignore()
  .add(DEFAULT_SECURITY_IGNORE_FILETYPES)
  .add([...SENSITIVE_INDEX_NEGATIONS]);
export const defaultSecurityIgnoreDir = ignore().add(
  DEFAULT_SECURITY_IGNORE_DIRS,
);
export const defaultIgnoreFile = ignore()
  .add(DEFAULT_IGNORE_FILETYPES)
  .add([...SENSITIVE_INDEX_NEGATIONS]);
export const defaultIgnoreDir = ignore().add(DEFAULT_IGNORE_DIRS);

// String representations
export const DEFAULT_SECURITY_IGNORE =
  DEFAULT_SECURITY_IGNORE_FILETYPES.join("\n") +
  "\n" +
  DEFAULT_SECURITY_IGNORE_DIRS.join("\n");

export const DEFAULT_IGNORE =
  DEFAULT_IGNORE_FILETYPES.join("\n") + "\n" + DEFAULT_IGNORE_DIRS.join("\n");

// Combined ignore instances
export const defaultFileAndFolderSecurityIgnores = ignore()
  .add(defaultSecurityIgnoreFile)
  .add(defaultSecurityIgnoreDir);

export const defaultIgnoreFileAndDir = ignore()
  .add(defaultIgnoreFile)
  .add(defaultIgnoreDir);

/**
 * Model-facing security check (tools, context providers, autocomplete).
 * True for tier-1 sensitive paths and the tier-2 index-only list, matched
 * over every path segment, case-insensitively (PR-1.6 hardening: the old
 * parent-dir/basename reduction missed e.g. `a/b/.aws/credentials`
 * spellings and `ID_RSA`). Symlinks are not resolved here; the desktop
 * fs policy canonicalizes before its own check, and indexing rejects
 * direct symlinks in walkDir/shouldIgnore.
 */
export function isSecurityConcern(filePathOrUri: string) {
  if (!filePathOrUri) {
    return false;
  }
  let filepath = filePathOrUri;
  try {
    filepath = fileURLToPath(filePathOrUri);
  } catch {}
  if (!filepath || filepath === "/") {
    return false;
  }
  // Windows spellings reach here on any host via tool arguments.
  const platform =
    /^[a-zA-Z]:[\\/]/.test(filepath) || filepath.includes("\\")
      ? "win32"
      : undefined;
  return (
    sensitivePathMatch(filepath, platform) !== null ||
    isIndexOnlyExcluded(filepath, platform)
  );
}

export function throwIfFileIsSecurityConcern(filepath: string) {
  if (isSecurityConcern(filepath)) {
    throw new ContinueError(
      ContinueErrorReason.FileIsSecurityConcern,
      `Reading or Editing ${filepath} is not allowed. ${SENSITIVE_PATH_EXPLANATION} Do not attempt to read or edit this file in any way.`,
    );
  }
}

export function gitIgArrayFromFile(file: string) {
  return file
    .split(/\r?\n/) // Split on new line
    .map((l) => l.trim()) // Remove whitespace
    .filter((l) => !/^#|^$/.test(l)); // Remove empty lines
}
