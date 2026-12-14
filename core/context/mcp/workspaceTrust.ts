import { ConfigValidationError } from "@continuedev/config-yaml";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { IDE, InternalMcpOptions, McpTrustState } from "../..";
import { getContinueGlobalPath } from "../../util/paths";
import { localPathToUri } from "../../util/pathToUri";
import { MCPManagerSingleton } from "./MCPManagerSingleton";
import {
  diffMcpFingerprintFields,
  McpFingerprintFields,
  mcpFingerprintFields,
  mcpFingerprintFromFields,
  mcpServerFingerprint,
} from "./mcpFingerprint";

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

/**
 * Trust store formats:
 * - v1 (legacy): a bare JSON array of unprefixed SHA-256 hashes over a
 *   field-picked definition that included env *values*, apiKey, name,
 *   timeout, source file and request options.
 * - v2 (current): `{ version: 2, entries: [...], legacyHashes?: [...] }`
 *   where each entry binds a `mcp-fp-v1` fingerprint (security fields
 *   only, env key names only — see mcpFingerprint.ts) to a server
 *   identity (id + source file) and keeps the trusted security-field
 *   snapshot so a later change can be shown as a diff at re-consent.
 *   Not-yet-migrated v1 hashes are preserved verbatim in `legacyHashes`
 *   so writing the store for one server never drops another server's
 *   trust.
 *
 * Migration: a server whose current definition still matches a v1 hash
 * is trusted without re-prompting and its entry is rewritten as v2 on
 * first sight (comment/cosmetic-only edits never changed the v1 hash
 * either, so they do not cause a re-trust storm). A definition that
 * changed in a way the v1 hash covered no longer matches and fails
 * closed to re-consent, with a diff once a v2 snapshot exists.
 * Corrupt/unreadable stores fail closed (nothing trusted), never crash.
 */
export interface TrustedMcpServerEntry {
  fingerprint: string;
  serverId: string;
  sourceFile: string;
  fields: McpFingerprintFields;
}

interface TrustStore {
  entries: TrustedMcpServerEntry[];
  legacyHashes: string[];
}

function isValidFields(value: unknown): value is McpFingerprintFields {
  if (!value || typeof value !== "object") {
    return false;
  }
  const fields = value as Record<string, unknown>;
  const stringOrNull = (v: unknown) => v === null || typeof v === "string";
  const stringArray = (v: unknown) =>
    Array.isArray(v) && v.every((item) => typeof item === "string");
  return (
    stringArray(fields.args) &&
    stringOrNull(fields.command) &&
    stringOrNull(fields.cwd) &&
    stringArray(fields.envKeys) &&
    typeof fields.transport === "string" &&
    stringOrNull(fields.url)
  );
}

function parseEntry(value: unknown): TrustedMcpServerEntry | undefined {
  if (!value || typeof value !== "object") {
    return undefined;
  }
  const entry = value as Record<string, unknown>;
  if (
    typeof entry.fingerprint !== "string" ||
    typeof entry.serverId !== "string" ||
    typeof entry.sourceFile !== "string" ||
    !isValidFields(entry.fields)
  ) {
    return undefined;
  }
  // Integrity: an entry whose snapshot does not hash to its fingerprint
  // is dropped (fail closed) rather than trusted or diffed against.
  if (mcpFingerprintFromFields(entry.fields) !== entry.fingerprint) {
    return undefined;
  }
  return {
    fingerprint: entry.fingerprint,
    serverId: entry.serverId,
    sourceFile: entry.sourceFile,
    fields: entry.fields,
  };
}

function readTrustStore(storePath: string): TrustStore {
  try {
    const parsed = JSON.parse(fs.readFileSync(storePath, "utf8"));
    if (Array.isArray(parsed)) {
      // v1 store, or a mixed array: strings are legacy hashes.
      return {
        entries: parsed
          .map(parseEntry)
          .filter((entry): entry is TrustedMcpServerEntry => !!entry),
        legacyHashes: parsed.filter(
          (entry): entry is string => typeof entry === "string",
        ),
      };
    }
    if (parsed && typeof parsed === "object" && parsed.version === 2) {
      return {
        entries: Array.isArray(parsed.entries)
          ? parsed.entries
              .map(parseEntry)
              .filter((entry): entry is TrustedMcpServerEntry => !!entry)
          : [],
        legacyHashes: Array.isArray(parsed.legacyHashes)
          ? parsed.legacyHashes.filter(
              (entry: unknown): entry is string => typeof entry === "string",
            )
          : [],
      };
    }
    return { entries: [], legacyHashes: [] };
  } catch {
    return { entries: [], legacyHashes: [] };
  }
}

function writeTrustStore(store: TrustStore, storePath: string) {
  fs.mkdirSync(path.dirname(storePath), { recursive: true });
  const serialized: Record<string, unknown> = {
    version: 2,
    entries: store.entries,
  };
  if (store.legacyHashes.length > 0) {
    serialized.legacyHashes = store.legacyHashes;
  }
  fs.writeFileSync(storePath, JSON.stringify(serialized, null, 2), {
    mode: 0o600,
  });
}

/**
 * All trusted fingerprints/hashes in the store (v2 fingerprints plus
 * not-yet-migrated v1 hashes). Kept for callers that only need the set.
 */
export function readTrustedServers(
  storePath: string = trustStorePath(),
): string[] {
  const store = readTrustStore(storePath);
  return [
    ...store.legacyHashes,
    ...store.entries.map((entry) => entry.fingerprint),
  ];
}

/**
 * Trust is pinned to the canonical fingerprint of the security-relevant
 * definition (command, args, cwd, url, env key names, transport).
 * Editing any of those changes the fingerprint and requires trusting
 * the server again; cosmetic edits and env-value rotation do not.
 * Field-picking inside the fingerprint also keeps live status objects
 * (tools, errors, the circular MCP client graph) out of the hash, so a
 * connected server keeps the fingerprint it was trusted with.
 */
export function mcpServerTrustHash(server: InternalMcpOptions) {
  return mcpServerFingerprint(server);
}

/**
 * The pre-1.4 (store v1) trust hash, reproduced exactly and used only
 * to recognize and migrate existing trust entries. Never write new
 * trust decisions with it: it covers env values and the apiKey.
 */
export function legacyMcpServerTrustHashV1(server: InternalMcpOptions) {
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

function entryFor(
  store: TrustStore,
  server: InternalMcpOptions,
): TrustedMcpServerEntry | undefined {
  return store.entries.find(
    (entry) =>
      entry.serverId === server.id &&
      entry.sourceFile === (server.sourceFile ?? ""),
  );
}

function upsertEntry(
  store: TrustStore,
  server: InternalMcpOptions,
): TrustStore {
  const fields = mcpFingerprintFields(server);
  const entry: TrustedMcpServerEntry = {
    fingerprint: mcpFingerprintFromFields(fields),
    serverId: server.id,
    sourceFile: server.sourceFile ?? "",
    fields,
  };
  return {
    entries: [
      ...store.entries.filter(
        (existing) =>
          existing.serverId !== entry.serverId ||
          existing.sourceFile !== entry.sourceFile,
      ),
      entry,
    ],
    legacyHashes: store.legacyHashes.filter(
      (hash) => hash !== legacyMcpServerTrustHashV1(server),
    ),
  };
}

/**
 * Is this exact definition trusted? A matching v1 hash migrates to a v2
 * entry in place (no re-prompt); a failed migration write still counts
 * as trusted for this load and is retried on the next one.
 */
function isTrustedAndMigrate(
  server: InternalMcpOptions,
  storePath: string,
): boolean {
  const store = readTrustStore(storePath);
  const entry = entryFor(store, server);
  if (entry && entry.fingerprint === mcpServerFingerprint(server)) {
    return true;
  }
  if (store.legacyHashes.includes(legacyMcpServerTrustHashV1(server))) {
    try {
      writeTrustStore(upsertEntry(store, server), storePath);
    } catch {
      // Read-only store: keep honoring the v1 trust decision.
    }
    return true;
  }
  return false;
}

export function getMcpTrustState(
  server: InternalMcpOptions,
  workspaceDirs: string[],
  storePath: string = trustStorePath(),
): McpTrustState {
  if (!isWorkspaceMcpServer(server, workspaceDirs)) {
    return "not-required";
  }
  return isTrustedAndMigrate(server, storePath) ? "trusted" : "untrusted";
}

/**
 * When a previously trusted server's security-relevant definition has
 * changed, the field-level diff to show at re-consent. Undefined when
 * the server was never trusted (or is still trusted).
 */
export function getMcpTrustDiff(
  server: InternalMcpOptions,
  storePath: string = trustStorePath(),
): string[] | undefined {
  const entry = entryFor(readTrustStore(storePath), server);
  if (!entry) {
    return undefined;
  }
  const diff = diffMcpFingerprintFields(
    entry.fields,
    mcpFingerprintFields(server),
  );
  return diff.length > 0 ? diff : undefined;
}

/** Explicit user action from the MCP manager GUI (or the trust toast). */
export function trustWorkspaceServer(
  server: InternalMcpOptions,
  storePath: string = trustStorePath(),
) {
  writeTrustStore(upsertEntry(readTrustStore(storePath), server), storePath);
  untrustedServers.delete(server.id);
}

export function revokeWorkspaceServerTrust(
  server: InternalMcpOptions,
  storePath: string = trustStorePath(),
) {
  const store = readTrustStore(storePath);
  writeTrustStore(
    {
      // Remove every entry for this identity, not just the current
      // fingerprint, so reverting to an older definition cannot
      // silently resurrect revoked trust. The legacy hash for the
      // current definition goes too, for the same reason.
      entries: store.entries.filter(
        (entry) =>
          entry.serverId !== server.id ||
          entry.sourceFile !== (server.sourceFile ?? ""),
      ),
      legacyHashes: store.legacyHashes.filter(
        (hash) => hash !== legacyMcpServerTrustHashV1(server),
      ),
    },
    storePath,
  );
  // It was already prompted for once; revoking in the GUI should not
  // immediately re-prompt with a toast on the next config load.
  promptedServers.add(mcpServerFingerprint(server));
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

async function askToTrust(ide: IDE, server: InternalMcpOptions) {
  const diff = getMcpTrustDiff(server);
  const change = diff
    ? ` Its definition changed since you trusted it: ${diff.join("; ")}.`
    : "";
  const choice = await ide.showToast(
    "warning",
    `${server.sourceFile} wants to start the MCP server "${server.name}": ${describeServer(server)}.${change} Only allow it if you trust this workspace.`,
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
  const seenUntrusted = new Set<string>();
  const allowed = servers.filter((server) => {
    if (
      !isWorkspaceMcpServer(server, workspaceDirs) ||
      isTrustedAndMigrate(server, trustStorePath())
    ) {
      untrustedServers.delete(server.id);
      return true;
    }
    seenUntrusted.add(server.id);
    untrustedServers.set(server.id, server);
    const diff = getMcpTrustDiff(server);
    errors.push({
      fatal: false,
      message: diff
        ? `MCP server "${server.name}" from ${server.sourceFile} was not started because its definition changed since it was trusted (${diff
            .map((line) => line.split(":")[0])
            .join(", ")}); review the change and trust it again to start it`
        : `MCP server "${server.name}" from ${server.sourceFile} was not started because it is not trusted yet`,
      uri: server.sourceFile,
    });
    const fingerprint = mcpServerFingerprint(server);
    if (!promptedServers.has(fingerprint)) {
      promptedServers.add(fingerprint);
      void askToTrust(ide, server);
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
