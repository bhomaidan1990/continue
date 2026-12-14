import { ConfigValidationError } from "@continuedev/config-yaml";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { IDE, InternalMcpOptions } from "../..";
import { getContinueGlobalPath } from "../../util/paths";
import { localPathToUri } from "../../util/pathToUri";
import { MCPManagerSingleton } from "./MCPManagerSingleton";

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

export async function filterUntrustedWorkspaceServers(
  ide: IDE,
  servers: InternalMcpOptions[],
  errors: ConfigValidationError[],
) {
  const workspaceDirs = await ide.getWorkspaceDirs();
  const globalDir = localPathToUri(getContinueGlobalPath());
  const trusted = readTrustedServers();
  return servers.filter((server) => {
    const fromWorkspace =
      !server.sourceFile?.startsWith(globalDir) &&
      workspaceDirs.some((dir) => server.sourceFile?.startsWith(dir));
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
