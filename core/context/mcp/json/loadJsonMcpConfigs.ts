import {
  claudeCodeLikeConfigFileSchema,
  claudeDesktopLikeConfigFileSchema,
  ConfigValidationError,
  convertJsonMcpConfigToYamlMcpConfig,
  McpJsonConfig,
  mcpServersJsonSchema,
  RequestOptions,
} from "@continuedev/config-yaml";
import * as JSONC from "comment-json";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import ignore from "ignore";
import { IDE, InternalMcpOptions } from "../../..";
import { MCPManagerSingleton } from "../MCPManagerSingleton";
import { convertYamlMcpConfigToInternalMcpOptions } from "../../../config/yaml/yamlToContinueConfig";
import {
  DEFAULT_IGNORE_DIRS,
  DEFAULT_IGNORE_FILETYPES,
} from "../../../indexing/ignore";
import { walkDir } from "../../../indexing/walkDir";
import { deduplicateArray } from "../../../util";
import {
  getContinueGlobalPath,
  getGlobalFolderWithName,
} from "../../../util/paths";
import { localPathToUri } from "../../../util/pathToUri";
import { getUriPathBasename, joinPathsToUri } from "../../../util/uri";

const promptedServers = new Set<string>();

function trustStorePath() {
  return path.join(getContinueGlobalPath(), "trustedMcpServers.json");
}

function readTrustedServers(): string[] {
  try {
    return JSON.parse(fs.readFileSync(trustStorePath(), "utf8"));
  } catch {
    return [];
  }
}

function serverHash(server: InternalMcpOptions) {
  return createHash("sha256").update(JSON.stringify(server)).digest("hex");
}

function describeServer(server: InternalMcpOptions) {
  if ("command" in server) {
    const command = [server.command, ...(server.args ?? [])].join(" ");
    const envNames = Object.keys(server.env ?? {});
    return envNames.length
      ? `${command} (env: ${envNames.join(", ")})`
      : command;
  }
  return server.url;
}

async function askToTrust(ide: IDE, server: InternalMcpOptions, hash: string) {
  const choice = await ide.showToast(
    "warning",
    `${server.sourceFile} wants to start the MCP server "${server.name}": ${describeServer(server)}. Only allow it if you trust this workspace.`,
    "Allow",
    "Don't allow",
  );
  if (choice !== "Allow") {
    return;
  }
  fs.writeFileSync(
    trustStorePath(),
    JSON.stringify([...readTrustedServers(), hash], null, 2),
  );
  MCPManagerSingleton.getInstance().onConnectionsRefreshed?.();
}

function filterUntrustedWorkspaceServers(
  ide: IDE,
  servers: InternalMcpOptions[],
  workspaceDirs: string[],
  errors: ConfigValidationError[],
) {
  const trusted = readTrustedServers();
  return servers.filter((server) => {
    const fromWorkspace = workspaceDirs.some((dir) =>
      server.sourceFile?.startsWith(dir),
    );
    const hash = serverHash(server);
    if (!fromWorkspace || trusted.includes(hash)) {
      return true;
    }
    errors.push({
      fatal: false,
      message: `MCP server "${server.name}" from ${server.sourceFile} was not started because it is not trusted yet`,
      uri: server.sourceFile,
    });
    if (!promptedServers.has(hash)) {
      promptedServers.add(hash);
      void askToTrust(ide, server, hash);
    }
    return false;
  });
}

/**
 * Loads MCP configs from JSON files in ~/.continue/mcpServers and workspace .continue/mcpServers
 */
export async function loadJsonMcpConfigs(
  ide: IDE,
  includeGlobal: boolean,
  globalRequestOptions: RequestOptions | undefined = undefined,
): Promise<{
  mcpServers: InternalMcpOptions[];
  errors: ConfigValidationError[];
}> {
  const errors: ConfigValidationError[] = [];

  // Get dirs
  const workspaceDirs = await ide.getWorkspaceDirs();
  const mcpDirs = workspaceDirs.map((dir) =>
    joinPathsToUri(dir, ".continue", "mcpServers"),
  );
  if (includeGlobal) {
    mcpDirs.push(localPathToUri(getGlobalFolderWithName("mcpServers")));
  }

  // Get json files and their contents
  const overrideDefaultIgnores = ignore()
    .add(
      DEFAULT_IGNORE_FILETYPES.filter(
        (val) => !["config.json", "settings.json"].includes(val),
      ),
    )
    .add(DEFAULT_IGNORE_DIRS);

  const jsonFiles: { uri: string; content: string }[] = [];

  await Promise.all(
    mcpDirs.map(async (dir) => {
      const exists = await ide.fileExists(dir);
      if (!exists) {
        return;
      }
      try {
        const uris = await walkDir(dir, ide, {
          overrideDefaultIgnores,
          source: "get mcp json files",
        });
        const jsonUris = uris.filter((uri) => uri.endsWith(".json"));
        await Promise.all(
          jsonUris.map(async (uri) => {
            try {
              const content = await ide.readFile(uri);
              jsonFiles.push({ uri, content });
            } catch (e) {
              errors.push({
                fatal: false,
                message: `Failed to read MCP server JSON file at ${uri}: ${e instanceof Error ? e.message : String(e)}`,
              });
            }
          }),
        );
      } catch (e) {
        errors.push({
          fatal: false,
          message: `Failed to check for MCP JSON files in ${dir}: ${e instanceof Error ? e.message : String(e)}`,
        });
      }
    }),
  );

  const standardMcpFiles = workspaceDirs.flatMap((dir) => [
    joinPathsToUri(dir, ".mcp.json"),
    joinPathsToUri(dir, ".cursor", "mcp.json"),
  ]);
  for (const uri of standardMcpFiles) {
    if (await ide.fileExists(uri)) {
      jsonFiles.push({ uri, content: await ide.readFile(uri) });
    }
  }

  const validJsonConfigs: {
    name: string;
    mcpJson: McpJsonConfig;
    uri: string;
  }[] = [];
  for (const { content, uri } of jsonFiles) {
    try {
      const json = JSONC.parse(content);
      // Try parsing as a file with mcpServers and multiple servers (claude code/desktop-esque format)
      const claudeCodeFileParsed =
        claudeCodeLikeConfigFileSchema.safeParse(json);
      if (claudeCodeFileParsed.success) {
        if (claudeCodeFileParsed.data.mcpServers) {
          validJsonConfigs.push(
            ...Object.entries(claudeCodeFileParsed.data.mcpServers).map(
              ([name, mcpJson]) => ({
                name,
                mcpJson,
                uri,
              }),
            ),
          );
        }
        const projectServers = Object.values(
          claudeCodeFileParsed.data.projects as Record<
            string,
            { mcpServers?: Record<string, McpJsonConfig> }
          >,
        ).map((v) => v.mcpServers);
        for (const mcpServers of projectServers) {
          if (mcpServers) {
            validJsonConfigs.push(
              ...Object.entries(mcpServers).map(([name, mcpJson]) => ({
                name,
                mcpJson,
                uri,
              })),
            );
          }
        }
      } else {
        const claudeDesktopFileParsed =
          claudeDesktopLikeConfigFileSchema.safeParse(json);
        if (claudeDesktopFileParsed.success) {
          validJsonConfigs.push(
            ...Object.entries(claudeDesktopFileParsed.data.mcpServers).map(
              ([name, mcpJson]) => ({
                name,
                mcpJson,
                uri,
              }),
            ),
          );
        } else {
          // Try parsing as single JSON file
          const singleConfigParsed = mcpServersJsonSchema.safeParse(json);
          if (singleConfigParsed.success) {
            validJsonConfigs.push({
              mcpJson: singleConfigParsed.data,
              name: getUriPathBasename(uri).replace(".json", ""),
              uri,
            });
          } else {
            errors.push({
              fatal: false,
              message: `MCP JSON file at ${uri} doesn't match a supported MCP JSON configuration format`,
            });
          }
        }
      }
    } catch (e) {
      errors.push({
        fatal: false,
        message: `Error parsing MCP JSON file at ${uri}: ${e instanceof Error ? e.message : String(e)}`,
      });
    }
  }

  // De-duplicate
  const deduplicatedJsonConfigs = deduplicateArray(
    validJsonConfigs,
    (a, b) => a.name === b.name,
  );

  // Two levels of conversion for now.
  const yamlConfigs = deduplicatedJsonConfigs.map((c) => {
    const { warnings, yamlConfig } = convertJsonMcpConfigToYamlMcpConfig(
      c.name,
      c.mcpJson,
    );
    return {
      warnings,
      yamlConfig: {
        ...yamlConfig,
        sourceFile: c.uri,
      },
    };
  });

  const mcpServers = yamlConfigs.map((c) => {
    errors.push(
      ...c.warnings.map((warning) => ({
        fatal: false,
        message: warning,
        uri: c.yamlConfig.sourceFile,
      })),
    );
    return convertYamlMcpConfigToInternalMcpOptions(
      c.yamlConfig,
      globalRequestOptions,
    );
  });
  // Parse and convert files
  return {
    mcpServers: filterUntrustedWorkspaceServers(
      ide,
      mcpServers,
      workspaceDirs,
      errors,
    ),
    errors,
  };
}
