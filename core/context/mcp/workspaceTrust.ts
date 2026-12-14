import { ConfigValidationError } from "@continuedev/config-yaml";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { IDE, InternalMcpOptions, McpTrustState } from "../..";
import { getContinueGlobalPath } from "../../util/paths";
import { localPathToUri } from "../../util/pathToUri";
import { MCPManagerSingleton } from "./MCPManagerSingleton";

const promptedServers = new Set<string>();

/**
 * Workspace servers dropped by the trust filter on the last config load.
 * The MCP manager GUI lists these as "untrusted" instead of hiding them;
 * they are never started until the user explicitly trusts them.
 */
const untrustedServers = new Map<string, InternalMcpOptions>();

export function getUntrustedWorkspaceServers(): InternalMcpOptions[] {
  return Array.from(untrustedServers.values());
}

function trustStorePath() {
  return path.join(getContinueGlobalPath(), "trustedMcpServers.json");
}

export function readTrustedServers(
  storePath: string = trustStorePath(),
): string[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(storePath, "utf8"));
    return Array.isArray(parsed)
      ? parsed.filter((entry) => typeof entry === "string")
      : [];
  } catch {
    return [];
  }
}

function writeTrustedServers(hashes: string[], storePath: string) {
  fs.mkdirSync(path.dirname(storePath), { recursive: true });
  fs.writeFileSync(storePath, JSON.stringify(hashes, null, 2), {
    mode: 0o600,
  });
}

/**
 * Trust is pinned to the exact server definition: editing a workspace
 * server (command, args, env, url, headers, source file) changes the
 * hash and requires trusting it again.
 */
export function mcpServerTrustHash(server: InternalMcpOptions) {
  // Hash only the definition fields. Callers also pass live status
  // objects (tools, errors, the MCP client), which are neither part of
  // the trusted definition nor JSON-serializable (the client graph is
  // circular) and must not change the hash once a server connects.
  const definition = {
    id: server.id,
    name: server.name,
    type: server.type,
    timeout: server.timeout,
    sourceFile: server.sourceFile,
    requestOptions: server.requestOptions,
    command: "command" in server ? server.command : undefined,
    args: "command" in server ? server.args : undefined,
    env: "command" in server ? server.env : undefined,
    cwd: "command" in server ? server.cwd : undefined,
    url: "url" in server ? server.url : undefined,
    apiKey: "apiKey" in server ? server.apiKey : undefined,
  };
  return createHash("sha256").update(JSON.stringify(definition)).digest("hex");
}

export function isWorkspaceMcpServer(
  server: InternalMcpOptions,
  workspaceDirs: string[],
  globalDirUri: string = localPathToUri(getContinueGlobalPath()),
): boolean {
  return (
    !!server.sourceFile &&
    !server.sourceFile.startsWith(globalDirUri) &&
    workspaceDirs.some((dir) => server.sourceFile!.startsWith(dir))
  );
}

export function getMcpTrustState(
  server: InternalMcpOptions,
  workspaceDirs: string[],
  storePath: string = trustStorePath(),
): McpTrustState {
  if (!isWorkspaceMcpServer(server, workspaceDirs)) {
    return "not-required";
  }
  return readTrustedServers(storePath).includes(mcpServerTrustHash(server))
    ? "trusted"
    : "untrusted";
}

/** Explicit user action from the MCP manager GUI (or the trust toast). */
export function trustWorkspaceServer(
  server: InternalMcpOptions,
  storePath: string = trustStorePath(),
) {
  const hash = mcpServerTrustHash(server);
  const trusted = readTrustedServers(storePath);
  if (!trusted.includes(hash)) {
    writeTrustedServers([...trusted, hash], storePath);
  }
  untrustedServers.delete(server.id);
}

export function revokeWorkspaceServerTrust(
  server: InternalMcpOptions,
  storePath: string = trustStorePath(),
) {
  const hash = mcpServerTrustHash(server);
  writeTrustedServers(
    readTrustedServers(storePath).filter((entry) => entry !== hash),
    storePath,
  );
  // It was already prompted for once; revoking in the GUI should not
  // immediately re-prompt with a toast on the next config load.
  promptedServers.add(hash);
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
  trustWorkspaceServer(server);
  MCPManagerSingleton.getInstance().onConnectionsRefreshed?.();
}

export async function filterUntrustedWorkspaceServers(
  ide: IDE,
  servers: InternalMcpOptions[],
  errors: ConfigValidationError[],
) {
  const workspaceDirs = await ide.getWorkspaceDirs();
  const trusted = readTrustedServers();
  const seenUntrusted = new Set<string>();
  const allowed = servers.filter((server) => {
    const hash = mcpServerTrustHash(server);
    if (
      !isWorkspaceMcpServer(server, workspaceDirs) ||
      trusted.includes(hash)
    ) {
      untrustedServers.delete(server.id);
      return true;
    }
    seenUntrusted.add(server.id);
    untrustedServers.set(server.id, server);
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
  // Forget servers that disappeared from config entirely.
  for (const id of Array.from(untrustedServers.keys())) {
    if (!seenUntrusted.has(id) && !servers.some((server) => server.id === id)) {
      untrustedServers.delete(id);
    }
  }
  return allowed;
}
