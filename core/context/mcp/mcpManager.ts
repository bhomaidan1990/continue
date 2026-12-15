import * as JSONC from "comment-json";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  IDE,
  InternalMcpOptions,
  ManagedMcpServer,
  MCPServerStatus,
} from "../..";
import { walkDirCache } from "../../indexing/walkDir";
import { getContinueGlobalPath } from "../../util/paths";
import { localPathToUri } from "../../util/pathToUri";
import { joinPathsToUri } from "../../util/uri";
import { MCPManagerSingleton } from "./MCPManagerSingleton";
import {
  readDisabledMcpServers,
  setMcpServerDisabled,
} from "./mcpDisabledStore";
import { mcpServerFingerprint } from "./mcpFingerprint";
import {
  classifyMcpServerOrigin,
  maskMcpRecord,
  mcpServerFileSlug,
  mcpServerInputToJsonConfig,
  McpServerInput,
  normalizeMcpServerInput,
  unmaskMcpRecord,
} from "./mcpServerInput";
import {
  getMcpTrustDiff,
  getMcpTrustState,
  getUntrustedWorkspaceServers,
  revokeWorkspaceServerTrust,
  trustWorkspaceServer,
} from "./workspaceTrust";

/**
 * Backend for the MCP server manager GUI.
 *
 * Design adapted from aaif-goose/goose (Apache-2.0) extension manager
 * (ui/desktop/src/components/settings/extensions), reimplemented against
 * Continue's existing MCP loading, workspace trust (#24) and tool
 * pinning (#25). Adding/editing writes the same JSON files the loader
 * already reads; nothing here starts a server directly, so trust and
 * pinning are never bypassed.
 */

export type McpServerScope = "global" | "workspace";

function transportOf(
  options: InternalMcpOptions,
): ManagedMcpServer["transport"] {
  if ("command" in options) {
    return "stdio";
  }
  return options.type ?? "streamable-http";
}

function toManaged(
  options: InternalMcpOptions,
  status: ManagedMcpServer["status"],
  workspaceDirs: string[],
  globalDirUri: string,
  disabled: Set<string>,
  extra?: Partial<ManagedMcpServer>,
): ManagedMcpServer {
  const origin = classifyMcpServerOrigin(
    options.sourceFile,
    globalDirUri,
    workspaceDirs,
  );
  const trust = getMcpTrustState(options, workspaceDirs);
  return {
    id: options.id,
    name: options.name,
    origin,
    sourceFile: options.sourceFile,
    status,
    trust,
    fingerprint: mcpServerFingerprint(options),
    // Only an untrusted-by-change server has a re-consent diff to show.
    trustDiff: trust === "untrusted" ? getMcpTrustDiff(options) : undefined,
    enabled: status !== "disabled" && !disabled.has(options.id),
    editable: !!options.sourceFile?.endsWith(".json"),
    transport: transportOf(options),
    command: "command" in options ? options.command : undefined,
    args: "command" in options ? options.args : undefined,
    cwd: "command" in options ? options.cwd : undefined,
    url: "url" in options ? options.url : undefined,
    env: maskMcpRecord("command" in options ? options.env : undefined),
    headers: maskMcpRecord(
      "url" in options ? options.requestOptions?.headers : undefined,
    ),
    tools: [],
    prompts: [],
    resources: [],
    errors: [],
    infos: [],
    isProtectedResource: false,
    ...extra,
  };
}

/**
 * Every known server: connected/disabled/errored ones from the manager,
 * plus workspace servers the trust filter refused to start.
 */
export async function listManagedMcpServers(
  ide: IDE,
): Promise<ManagedMcpServer[]> {
  const workspaceDirs = await ide.getWorkspaceDirs();
  const globalDirUri = localPathToUri(getContinueGlobalPath());
  const disabled = new Set(readDisabledMcpServers());
  const manager = MCPManagerSingleton.getInstance();

  const managed = manager.getStatuses().map((server: MCPServerStatus) =>
    toManaged(server, server.status, workspaceDirs, globalDirUri, disabled, {
      tools: server.tools,
      prompts: server.prompts,
      resources: server.resources,
      errors: server.errors,
      infos: server.infos,
      lastStderr: server.lastStderr,
      isProtectedResource: server.isProtectedResource,
    }),
  );

  const known = new Set(managed.map((server) => server.id));
  for (const server of getUntrustedWorkspaceServers()) {
    if (!known.has(server.id)) {
      managed.push(
        toManaged(server, "untrusted", workspaceDirs, globalDirUri, disabled, {
          errors: [
            `Not started: this workspace server is not trusted yet. Review the command/URL, then choose Trust to allow it.`,
          ],
        }),
      );
    }
  }

  return managed.sort((a, b) => a.name.localeCompare(b.name));
}

async function findServerOptions(
  id: string,
): Promise<InternalMcpOptions | undefined> {
  const connection = MCPManagerSingleton.getInstance().getConnection(id);
  if (connection) {
    return connection.options;
  }
  return getUntrustedWorkspaceServers().find((server) => server.id === id);
}

function ensureParentDir(fileUri: string) {
  if (fileUri.startsWith("file://")) {
    try {
      fs.mkdirSync(path.dirname(fileURLToPath(fileUri)), {
        recursive: true,
      });
    } catch {
      // Remote/virtual workspaces: let ide.writeFile surface the error.
    }
  }
}

/**
 * Add servers as one JSON file per server in ~/.continue/mcpServers
 * (global, trusted by definition) or <workspace>/.continue/mcpServers
 * (workspace: still trust-gated on the next config load, by design).
 */
export async function addMcpServers(
  ide: IDE,
  inputs: McpServerInput[],
  scope: McpServerScope,
): Promise<string[]> {
  if (inputs.length === 0) {
    throw new Error("No MCP servers to add");
  }
  const normalized = inputs.map(normalizeMcpServerInput);
  const names = new Set<string>();
  for (const input of normalized) {
    if (names.has(input.name)) {
      throw new Error(`Duplicate MCP server name "${input.name}"`);
    }
    names.add(input.name);
    if (await findServerOptions(input.name)) {
      throw new Error(
        `An MCP server named "${input.name}" already exists; edit it instead of adding a duplicate`,
      );
    }
  }

  let dirUri: string;
  if (scope === "global") {
    dirUri = localPathToUri(path.join(getContinueGlobalPath(), "mcpServers"));
  } else {
    const workspaceDirs = await ide.getWorkspaceDirs();
    if (workspaceDirs.length === 0) {
      throw new Error("No workspace folder is open");
    }
    dirUri = joinPathsToUri(workspaceDirs[0], ".continue", "mcpServers");
  }

  const written: string[] = [];
  for (const input of normalized) {
    const fileUri = joinPathsToUri(
      dirUri,
      `${mcpServerFileSlug(input.name)}.json`,
    );
    if (await ide.fileExists(fileUri)) {
      throw new Error(
        `${fileUri} already exists; refusing to overwrite it. Rename the server or edit that file.`,
      );
    }
    ensureParentDir(fileUri);
    await ide.writeFile(
      fileUri,
      JSON.stringify(mcpServerInputToJsonConfig(input), null, 2) + "\n",
    );
    written.push(fileUri);
  }
  // loadJsonMcpConfigs walks the mcpServers dirs through a 30s directory
  // cache; without this a just-added server is invisible on reload.
  walkDirCache.invalidate();
  return written;
}

interface JsonFileEntry {
  root: Record<string, unknown>;
  /** Entry object for this server inside root (mutated in place). */
  entry: Record<string, unknown>;
  /** Replace the entry wholesale (single-server file vs mcpServers record). */
  replace: (next: Record<string, unknown>) => void;
  remove: () => void;
}

function locateJsonEntry(
  content: string,
  serverName: string,
  sourceFile: string,
): JsonFileEntry {
  let parsed: unknown;
  try {
    parsed = JSONC.parse(content);
  } catch (e) {
    throw new Error(
      `Cannot edit ${sourceFile}: invalid JSON (${e instanceof Error ? e.message : String(e)})`,
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Cannot edit ${sourceFile}: expected a JSON object`);
  }
  const root = parsed as Record<string, unknown>;
  const record = root.mcpServers;
  if (record && typeof record === "object" && !Array.isArray(record)) {
    const servers = record as Record<string, unknown>;
    const entry = servers[serverName];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error(
        `Cannot edit ${sourceFile}: no "mcpServers" entry named "${serverName}"`,
      );
    }
    return {
      root,
      entry: entry as Record<string, unknown>,
      replace: (next) => {
        servers[serverName] = next;
      },
      remove: () => {
        delete servers[serverName];
      },
    };
  }
  if ("projects" in root) {
    throw new Error(
      `Cannot edit ${sourceFile} from the MCP manager: per-project "projects" configuration must be edited by hand`,
    );
  }
  // Single-server file: the root object is the entry.
  return {
    root,
    entry: root,
    replace: (next) => {
      for (const key of Object.keys(root)) {
        delete root[key];
      }
      Object.assign(root, next);
    },
    remove: () => {
      throw new Error("single-server file");
    },
  };
}

/**
 * Edit a JSON-defined server in place, preserving unknown fields and
 * other servers in the same file. Name is immutable here (it is the
 * connection id and the tool-policy key). Editing a workspace server's
 * security-relevant fields (command/args/cwd/url/env names/transport)
 * changes its fingerprint, so it will ask for trust again, with a diff,
 * before starting; cosmetic or env-value edits do not.
 */
export async function updateMcpServer(
  ide: IDE,
  id: string,
  input: McpServerInput,
): Promise<void> {
  const options = await findServerOptions(id);
  if (!options) {
    throw new Error(`MCP server "${id}" not found`);
  }
  if (!options.sourceFile?.endsWith(".json")) {
    throw new Error(
      `MCP server "${options.name}" is defined in ${options.sourceFile ?? "config"} and cannot be edited here; edit that file instead`,
    );
  }
  const normalized = normalizeMcpServerInput({ ...input, name: options.name });
  const content = await ide.readFile(options.sourceFile);
  const located = locateJsonEntry(content, options.name, options.sourceFile);

  // Restore masked placeholders from what is on disk right now.
  const previousEnv =
    located.entry.env && typeof located.entry.env === "object"
      ? (located.entry.env as Record<string, string>)
      : undefined;
  const previousHeaders =
    located.entry.headers && typeof located.entry.headers === "object"
      ? (located.entry.headers as Record<string, string>)
      : undefined;
  const withSecrets: McpServerInput = {
    ...normalized,
    env: unmaskMcpRecord(normalized.env, previousEnv),
    headers: unmaskMcpRecord(normalized.headers, previousHeaders),
  };

  const nextEntry: Record<string, unknown> = {
    ...located.entry,
    ...mcpServerInputToJsonConfig(withSecrets),
  };
  // Drop fields that no longer apply after a transport switch / clearing.
  if (withSecrets.command) {
    delete nextEntry.url;
    delete nextEntry.headers;
    if (!withSecrets.args?.length) delete nextEntry.args;
    if (!withSecrets.cwd) delete nextEntry.cwd;
    if (!withSecrets.env) delete nextEntry.env;
  } else {
    delete nextEntry.command;
    delete nextEntry.args;
    delete nextEntry.cwd;
    delete nextEntry.env;
    delete nextEntry.envFile;
    if (!withSecrets.headers) delete nextEntry.headers;
  }
  located.replace(nextEntry);
  await ide.writeFile(
    options.sourceFile,
    JSONC.stringify(located.root, null, 2) + "\n",
  );
  walkDirCache.invalidate();
}

/** Remove a JSON-defined server. YAML/config servers are left alone. */
export async function removeMcpServer(ide: IDE, id: string): Promise<void> {
  const options = await findServerOptions(id);
  if (!options) {
    throw new Error(`MCP server "${id}" not found`);
  }
  if (!options.sourceFile?.endsWith(".json")) {
    throw new Error(
      `MCP server "${options.name}" is defined in ${options.sourceFile ?? "config"} and cannot be removed here; edit that file instead`,
    );
  }
  const content = await ide.readFile(options.sourceFile);
  const located = locateJsonEntry(content, options.name, options.sourceFile);
  if (located.entry === located.root) {
    await ide.removeFile(options.sourceFile);
  } else {
    located.remove();
    await ide.writeFile(
      options.sourceFile,
      JSONC.stringify(located.root, null, 2) + "\n",
    );
  }
  walkDirCache.invalidate();
  const connection = MCPManagerSingleton.getInstance().getConnection(id);
  if (connection) {
    await connection.disconnect().catch(() => undefined);
    MCPManagerSingleton.getInstance().connections.delete(id);
  }
}

/**
 * Trust or revoke trust for a workspace server. This only records the
 * user's explicit decision; the server starts on the config reload that
 * follows, through the same filter as every other load.
 *
 * Revoking also disables the server (persisted) and disconnects any live
 * connection, so it cannot keep running or restart on the next reload.
 * Trusting clears that disabled flag again ("Trust & start").
 */
export async function setMcpServerTrust(
  id: string,
  trusted: boolean,
  stores?: { trustStorePath?: string; disabledStorePath?: string },
): Promise<void> {
  const options = await findServerOptions(id);
  if (!options) {
    throw new Error(`MCP server "${id}" not found`);
  }
  if (trusted) {
    trustWorkspaceServer(options, stores?.trustStorePath);
    setMcpServerDisabled(id, false, stores?.disabledStorePath);
  } else {
    revokeWorkspaceServerTrust(options, stores?.trustStorePath);
    setMcpServerDisabled(id, true, stores?.disabledStorePath);
    const connection = MCPManagerSingleton.getInstance().getConnection(id);
    if (connection) {
      await connection.disconnect().catch(() => undefined);
      MCPManagerSingleton.getInstance().connections.delete(id);
    }
  }
}
