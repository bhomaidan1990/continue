import { createHash } from "node:crypto";
import type { InternalMcpOptions } from "../..";

/**
 * Canonical MCP server fingerprint (ADR-05, PR-1.4).
 *
 * The fingerprint is SHA-256 over a canonical serialization of exactly
 * the security-relevant fields of a server definition:
 *
 *   command, args (ordered), cwd, url, env key *names* (never values),
 *   transport
 *
 * Everything else — name/id, source file, timeout, description/comment,
 * favicon, request options/headers, apiKey, and live status fields
 * (tools, errors, the circular MCP client graph) — is ignored, so
 * cosmetic edits, key reordering, and env-value rotation do not force
 * re-consent, while any change to what would actually be executed or
 * connected to does. Env values are never read beyond their key names,
 * so secrets cannot leak into the fingerprint, the trust store, or logs.
 *
 * The input format is versioned (`mcp-fp-v1`): changing canonicalization
 * in a way that alters any golden fixture
 * (mcpFingerprint.golden.json) is a breaking change that requires a new
 * version and a deliberate re-trust/migration path.
 */
export const MCP_FINGERPRINT_VERSION = "mcp-fp-v1";

export interface McpFingerprintFields {
  args: string[];
  command: string | null;
  cwd: string | null;
  /** Sorted env var names only; values are never included. */
  envKeys: string[];
  transport: string;
  url: string | null;
}

const KNOWN_TRANSPORTS = new Set([
  "stdio",
  "sse",
  "streamable-http",
  "websocket",
]);

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/**
 * Path separators are normalized so the same definition fingerprints
 * identically across platforms. Relative paths are kept relative (the
 * fingerprint has no workspace context to resolve them against) and
 * `args` are deliberately not normalized: an argument is opaque data,
 * not necessarily a path.
 */
function normalizePath(value: string | null): string | null {
  if (value === null) {
    return null;
  }
  const normalized = value.replace(/\\/g, "/");
  // Strip trailing separators, but keep a bare root ("/" or "C:/").
  if (/^([a-zA-Z]:)?\/$/.test(normalized)) {
    return normalized;
  }
  return normalized.replace(/\/+$/, "");
}

/**
 * Scheme/host casing and default ports are normalized by the URL parser;
 * the path and query keep their case (they are case-sensitive). Any
 * userinfo is replaced by a presence marker so credentials embedded in
 * a URL never enter the fingerprint (rotating them, like env values,
 * does not break trust). Fragments are dropped: they are never sent to
 * the server. Unparseable URLs fingerprint as their raw string, so
 * distinct invalid definitions still get distinct fingerprints.
 */
function normalizeUrl(value: string | null): string | null {
  if (value === null) {
    return null;
  }
  try {
    const url = new URL(value);
    if (url.username) {
      url.username = "present";
    }
    if (url.password) {
      url.password = "present";
    }
    url.hash = "";
    return url.toString();
  } catch {
    return value;
  }
}

/**
 * Extract exactly the security-relevant fields from a server definition.
 * Fields are picked explicitly (never spread), so extra properties on
 * live status objects — including circular ones — cannot affect or
 * break fingerprinting. Absent and empty `args`/`env`/`cwd` normalize
 * to the same value: they spawn/connect identically.
 */
export function mcpFingerprintFields(
  server: InternalMcpOptions,
): McpFingerprintFields {
  const raw = server as unknown as Record<string, unknown>;
  const command = normalizePath(stringOrNull(raw.command));
  const url = normalizeUrl(stringOrNull(raw.url));
  const env =
    raw.env && typeof raw.env === "object" && !Array.isArray(raw.env)
      ? (raw.env as Record<string, unknown>)
      : {};
  const explicitType =
    typeof raw.type === "string" && KNOWN_TRANSPORTS.has(raw.type)
      ? raw.type
      : undefined;
  // Key order here is the canonical order (alphabetical); do not reorder.
  return {
    // Non-string args cannot occur in a validated config; if one slips
    // through, fingerprint a marker instead of silently dropping it, so
    // distinct definitions cannot collide onto the empty-args hash.
    args: Array.isArray(raw.args)
      ? raw.args.map((arg) =>
          typeof arg === "string"
            ? arg
            : `\u0000non-string:${JSON.stringify(arg) ?? String(arg)}`,
        )
      : [],
    command,
    cwd: normalizePath(stringOrNull(raw.cwd)),
    // Code-unit sort, never localeCompare: fingerprints must not depend
    // on the host locale.
    envKeys: Object.keys(env).sort(),
    transport: explicitType ?? (command ? "stdio" : "streamable-http"),
    url,
  };
}

/**
 * Canonical input string: version line + compact JSON with fixed key
 * order and explicit nulls. Golden fixtures pin this byte-for-byte.
 */
export function canonicalMcpFingerprintInput(
  fields: McpFingerprintFields,
): string {
  // Rebuild in canonical key order so callers cannot smuggle in a
  // different property order via a hand-constructed fields object.
  const canonical: McpFingerprintFields = {
    args: [...fields.args],
    command: fields.command,
    cwd: fields.cwd,
    envKeys: [...fields.envKeys].sort(),
    transport: fields.transport,
    url: fields.url,
  };
  return `${MCP_FINGERPRINT_VERSION}\n${JSON.stringify(canonical)}`;
}

export function mcpFingerprintFromFields(fields: McpFingerprintFields): string {
  const hash = createHash("sha256")
    .update(canonicalMcpFingerprintInput(fields), "utf8")
    .digest("hex");
  return `${MCP_FINGERPRINT_VERSION}:${hash}`;
}

/** `mcp-fp-v1:<sha256 hex>` fingerprint of a server definition. */
export function mcpServerFingerprint(server: InternalMcpOptions): string {
  return mcpFingerprintFromFields(mcpFingerprintFields(server));
}

function formatFieldValue(value: string | string[] | null): string {
  return JSON.stringify(value);
}

/**
 * Field-level diff between the trusted fields and the current fields,
 * for the re-consent prompt. Env is diffed by key name only. Returns an
 * empty array when the security-relevant definition is unchanged.
 */
export function diffMcpFingerprintFields(
  trusted: McpFingerprintFields,
  current: McpFingerprintFields,
): string[] {
  const diff: string[] = [];
  const keys = [
    "transport",
    "command",
    "args",
    "cwd",
    "url",
    "envKeys",
  ] as const;
  for (const key of keys) {
    if (JSON.stringify(trusted[key]) !== JSON.stringify(current[key])) {
      diff.push(
        `${key}: ${formatFieldValue(trusted[key])} -> ${formatFieldValue(current[key])}`,
      );
    }
  }
  return diff;
}
