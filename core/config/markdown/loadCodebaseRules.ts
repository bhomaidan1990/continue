import { ConfigValidationError, markdownToRule } from "../yaml-schema";
import { IDE, RuleWithSource } from "../..";
import { walkDirs } from "../../indexing/walkDir";
import {
  RULES_MARKDOWN_FILENAME,
  SUPPORTED_AGENT_FILES,
} from "../../llm/rules/constants";
import { findUriInDirs, getUriPathBasename } from "../../util/uri";

const isAgentFile = (uri: string): boolean =>
  SUPPORTED_AGENT_FILES.includes(getUriPathBasename(uri));

/** Lower index wins within a directory: AGENTS.md > AGENT.md > CLAUDE.md. */
const agentFilePrecedence = (uri: string): number =>
  SUPPORTED_AGENT_FILES.indexOf(getUriPathBasename(uri));

const parentDirUri = (uri: string): string =>
  uri.substring(0, uri.lastIndexOf("/"));

export class CodebaseRulesCache {
  private static instance: CodebaseRulesCache | null = null;
  private constructor() {}

  public static getInstance(): CodebaseRulesCache {
    if (CodebaseRulesCache.instance === null) {
      CodebaseRulesCache.instance = new CodebaseRulesCache();
    }
    return CodebaseRulesCache.instance;
  }
  rules: RuleWithSource[] = [];
  errors: ConfigValidationError[] = [];
  async refresh(ide: IDE) {
    const { rules, errors } = await loadCodebaseRules(ide);
    this.rules = rules;
    this.errors = errors;
  }
  async update(ide: IDE, uri: string) {
    const content = await ide.readFile(uri);
    const workspaceDirs = await ide.getWorkspaceDirs();
    const { relativePathOrBasename, foundInDir } = findUriInDirs(
      uri,
      workspaceDirs,
    );
    if (!foundInDir) {
      console.warn(
        `Failed to load codebase rule ${uri}: URI not found in workspace`,
      );
    }
    const agent = isAgentFile(uri);
    if (agent) {
      // Root agent files are owned by loadMarkdownRules; nested ones are
      // scoped here. Respect per-directory filename precedence on update.
      const isRoot = !relativePathOrBasename.includes("/");
      if (isRoot || !foundInDir) {
        this.remove(uri);
        return;
      }
      const dir = parentDirUri(uri);
      const higherPrecedenceExists = this.rules.some(
        (r) =>
          r.source === "agentFile" &&
          r.sourceFile &&
          parentDirUri(r.sourceFile) === dir &&
          agentFilePrecedence(r.sourceFile) < agentFilePrecedence(uri),
      );
      if (higherPrecedenceExists) {
        this.remove(uri);
        return;
      }
      // This file supersedes lower-precedence agent files in its directory.
      this.rules = this.rules.filter(
        (r) =>
          !(
            r.source === "agentFile" &&
            r.sourceFile &&
            r.sourceFile !== uri &&
            parentDirUri(r.sourceFile) === dir
          ),
      );
    }
    const rule = markdownToRule(
      content,
      {
        uriType: "file",
        fileUri: uri,
      },
      relativePathOrBasename,
    );
    const ruleWithSource: RuleWithSource = agent
      ? {
          ...rule,
          source: "agentFile",
          sourceFile: uri,
          alwaysApply: false,
          scopeDirectory: parentDirUri(uri),
          scopeWorkspaceDirectory: foundInDir ?? undefined,
        }
      : {
          ...rule,
          source: "colocated-markdown",
          sourceFile: uri,
          // .continue/rules.md stays global; other colocated rules are
          // scoped to their directory subtree.
          ...(uri.includes("/.continue/")
            ? {}
            : {
                scopeDirectory: parentDirUri(uri),
                scopeWorkspaceDirectory: foundInDir ?? undefined,
              }),
        };
    const matchIdx = this.rules.findIndex((r) => r.sourceFile === uri);
    if (matchIdx === -1) {
      this.rules.push(ruleWithSource);
    } else {
      this.rules[matchIdx] = ruleWithSource;
    }
  }
  remove(uri: string) {
    this.rules = this.rules.filter((r) => r.sourceFile !== uri);
  }
}

/**
 * Loads colocated rules.md files and nested agent instruction files
 * (AGENTS.md / AGENT.md / CLAUDE.md below a workspace root). Root agent
 * files are owned by loadMarkdownRules. Per directory only the
 * highest-precedence agent file is kept. Results are sorted
 * ancestor-to-descendant for deterministic precedence.
 */
export async function loadCodebaseRules(ide: IDE): Promise<{
  rules: RuleWithSource[];
  errors: ConfigValidationError[];
}> {
  const errors: ConfigValidationError[] = [];
  const rules: RuleWithSource[] = [];

  try {
    const workspaceDirs = await ide.getWorkspaceDirs();
    const allFiles = await walkDirs(ide);

    const candidateFiles = allFiles.filter((file) => {
      const filename = getUriPathBasename(file);
      return (
        filename === RULES_MARKDOWN_FILENAME ||
        (SUPPORTED_AGENT_FILES.includes(filename) &&
          !file.includes("/.continue/"))
      );
    });

    // Per-directory agent-file precedence, deterministic order.
    const bestAgentByDir = new Map<string, string>();
    for (const file of candidateFiles) {
      if (!isAgentFile(file)) {
        continue;
      }
      const dir = parentDirUri(file);
      const current = bestAgentByDir.get(dir);
      if (
        !current ||
        agentFilePrecedence(file) < agentFilePrecedence(current)
      ) {
        bestAgentByDir.set(dir, file);
      }
    }
    const filesToLoad = candidateFiles
      .filter(
        (file) =>
          !isAgentFile(file) || bestAgentByDir.get(parentDirUri(file)) === file,
      )
      .sort((a, b) => a.localeCompare(b));

    for (const filePath of filesToLoad) {
      try {
        const { relativePathOrBasename, foundInDir, uri } = findUriInDirs(
          filePath,
          workspaceDirs,
        );
        if (!foundInDir) {
          console.warn(
            `Failed to load codebase rule ${uri}: URI not found in workspace dirs`,
          );
          continue;
        }
        const agent = isAgentFile(filePath);
        const isRoot = !relativePathOrBasename.includes("/");
        if (agent && isRoot) {
          continue; // Root agent file: loadMarkdownRules owns it.
        }
        const content = await ide.readFile(filePath);
        const lastSlashIndex = relativePathOrBasename.lastIndexOf("/");
        const parentDir =
          lastSlashIndex === -1
            ? ""
            : relativePathOrBasename.substring(0, lastSlashIndex);
        const rule = markdownToRule(
          content,
          {
            uriType: "file",
            fileUri: uri,
          },
          parentDir,
        );

        rules.push(
          agent
            ? {
                ...rule,
                source: "agentFile",
                sourceFile: filePath,
                alwaysApply: false,
                scopeDirectory: parentDirUri(filePath),
                scopeWorkspaceDirectory: foundInDir,
              }
            : {
                ...rule,
                source: "colocated-markdown",
                sourceFile: filePath,
                ...(filePath.includes("/.continue/")
                  ? {}
                  : {
                      scopeDirectory: parentDirUri(filePath),
                      scopeWorkspaceDirectory: foundInDir,
                    }),
              },
        );
      } catch (e) {
        errors.push({
          fatal: false,
          message: `Failed to parse colocated rule file ${filePath}: ${e instanceof Error ? e.message : e}`,
        });
      }
    }
  } catch (e) {
    errors.push({
      fatal: false,
      message: `Error loading colocated rule files: ${e instanceof Error ? e.message : e}`,
    });
  }

  rules.sort((a, b) => (a.sourceFile ?? "").localeCompare(b.sourceFile ?? ""));
  return { rules, errors };
}
