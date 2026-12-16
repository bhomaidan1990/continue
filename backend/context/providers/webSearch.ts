import { execFile } from "child_process";

import { getDurableAuditLog } from "../../audit/durableAuditLog";
import { ContextItem, FetchFunction } from "../..";

/**
 * Web search providers.
 *
 * Exa (keyless MCP) remains the default, exactly as before. DDGS is
 * strictly opt-in: it is only used when the user explicitly selects it
 * via the @web context-provider params (`searchProvider: ddgs`) or the
 * `CONTINUE_WEB_SEARCH_PROVIDER=ddgs` environment variable (the
 * `search_web` tool has no config plumbing, so env is its opt-in).
 *
 * DDGS is NOT bundled and no Python is shipped: the adapter spawns a
 * user-installed `ddgs` CLI (`pip install -U ddgs`) and only ever runs
 * its `text` subcommand. The upstream `ddgs mcp` server is deliberately
 * not offered as a preset: it also exposes `search_books` (Anna's
 * Archive), images/news/videos and URL extraction, and this app has no
 * per-tool MCP allowlist to exclude them. Text-only spawning is the
 * enforcement mechanism for "no book search".
 *
 * Disclosure: queries leave the machine. Exa queries go to Exa's
 * keyless MCP endpoint; DDGS queries go directly from the user's
 * machine to each selected search engine (scraped HTML endpoints, so
 * engine terms/rate limits/CAPTCHAs apply). Every search is recorded
 * in the durable audit log (provider + engines + query length, never
 * the raw query) before dispatch; if the audit append fails the
 * search is blocked (fail closed).
 */

export type WebSearchProviderId = "exa" | "ddgs";

/** Text engines the ddgs CLI accepts, minus `all` (hammers every engine). */
export const DDGS_ENGINES = [
  "auto",
  "bing",
  "brave",
  "duckduckgo",
  "google",
  "grokipedia",
  "mojeek",
  "startpage",
  "wikipedia",
  "yahoo",
  "yandex",
] as const;
export type DdgsEngine = (typeof DDGS_ENGINES)[number];

export const WEB_SEARCH_DISCLOSURE: Record<WebSearchProviderId, string> = {
  exa: "Web search sends queries to Exa (keyless MCP, rate-limited).",
  ddgs: "Web search sends queries from this machine to the selected DDGS search engines via your installed ddgs CLI. Text search only; no book/image/news/video search.",
};

export const DEFAULT_WEB_SEARCH_TIMEOUT_MS = 10_000;
export const MAX_WEB_SEARCH_TIMEOUT_MS = 30_000;
export const MAX_WEB_SEARCH_RESULTS = 10;
export const MAX_DDGS_ENGINES = 4;
export const MAX_WEB_SEARCH_QUERY_CHARS = 500;
const MAX_DDGS_TITLE_CHARS = 300;
const MAX_DDGS_SNIPPET_CHARS = 2_000;
const MAX_DDGS_STDOUT_BYTES = 1024 * 1024;

export interface WebSearchAuditEntry {
  timestamp: number;
  toolName: string;
  risk: "network";
  mode: "smart";
  reason: "web-search";
  outcome: "auto-approved";
  argSummary: string;
}

export type DdgsRunner = (
  command: string,
  args: string[],
  opts: { timeoutMs: number; env: Record<string, string> },
) => Promise<{ stdout: string; stderr: string }>;

export interface WebSearchOptions {
  /** "exa" (default) or "ddgs" (opt-in). Invalid values throw. */
  searchProvider?: string;
  /** DDGS engines: array or comma-separated string. */
  engines?: string | string[];
  /** ddgs executable name or path. Default "ddgs" (user-installed). */
  command?: string;
  timeoutMs?: number | string;
  maxResults?: number | string;
  region?: string;
  safesearch?: string;
  /** Injectable for tests; defaults to the durable audit log. */
  auditSink?: (entry: WebSearchAuditEntry) => void;
  /** Injectable for tests; defaults to execFile without a shell. */
  runner?: DdgsRunner;
  /** Injectable for tests; defaults to process.env. */
  env?: Record<string, string | undefined>;
}

export interface ResolvedWebSearchConfig {
  provider: WebSearchProviderId;
  engines: DdgsEngine[];
  command: string;
  timeoutMs: number;
  maxResults: number;
  region?: string;
  safesearch: "on" | "moderate" | "off";
}

function clampInt(
  value: number | string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  const n = typeof value === "string" ? Number(value) : value;
  if (n === undefined || !Number.isFinite(n)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, Math.floor(n)));
}

export function parseDdgsEngines(
  value: string | string[] | undefined,
): DdgsEngine[] {
  if (value === undefined) {
    return ["duckduckgo", "brave"];
  }
  const parts = (Array.isArray(value) ? value : value.split(","))
    .map((p) => String(p).trim().toLowerCase())
    .filter(Boolean);
  const engines: DdgsEngine[] = [];
  for (const part of parts) {
    if (!(DDGS_ENGINES as readonly string[]).includes(part)) {
      throw new Error(
        `Unknown DDGS engine "${part}". Allowed text engines: ${DDGS_ENGINES.join(", ")}. ` +
          `Book/image/news/video search is not available.`,
      );
    }
    if (!engines.includes(part as DdgsEngine)) {
      engines.push(part as DdgsEngine);
    }
  }
  if (engines.length === 0) {
    throw new Error("DDGS web search needs at least one engine.");
  }
  if (engines.length > MAX_DDGS_ENGINES) {
    throw new Error(
      `DDGS web search allows at most ${MAX_DDGS_ENGINES} engines per search (got ${engines.length}).`,
    );
  }
  return engines;
}

export function resolveWebSearchConfig(
  requestedResults: number,
  options: WebSearchOptions = {},
): ResolvedWebSearchConfig {
  const env = options.env ?? process.env;
  const rawProvider = (
    options.searchProvider ??
    env.CONTINUE_WEB_SEARCH_PROVIDER ??
    "exa"
  )
    .trim()
    .toLowerCase();
  if (rawProvider !== "exa" && rawProvider !== "ddgs") {
    throw new Error(
      `Unknown web search provider "${rawProvider}". Use "exa" (default) or "ddgs" (opt-in, user-installed CLI).`,
    );
  }
  const command = (
    options.command ??
    env.CONTINUE_DDGS_COMMAND ??
    "ddgs"
  ).trim();
  if (!command || /\s/.test(command)) {
    throw new Error(
      `Invalid DDGS command "${command}": expected a single executable name or path, no arguments.`,
    );
  }
  const safesearch = (
    options.safesearch ?? "moderate"
  ).toLowerCase() as ResolvedWebSearchConfig["safesearch"];
  if (!["on", "moderate", "off"].includes(safesearch)) {
    throw new Error(
      `Invalid DDGS safesearch "${options.safesearch}": use on, moderate, or off.`,
    );
  }
  const region = options.region?.trim();
  if (region && !/^[a-z]{2}-[a-z]{2}$/i.test(region)) {
    throw new Error(
      `Invalid DDGS region "${region}": expected e.g. "us-en" or "de-de".`,
    );
  }
  return {
    provider: rawProvider,
    engines: parseDdgsEngines(options.engines ?? env.CONTINUE_DDGS_ENGINES),
    command,
    timeoutMs: clampInt(
      options.timeoutMs ?? env.CONTINUE_WEB_SEARCH_TIMEOUT_MS,
      DEFAULT_WEB_SEARCH_TIMEOUT_MS,
      1_000,
      MAX_WEB_SEARCH_TIMEOUT_MS,
    ),
    maxResults: clampInt(
      options.maxResults ?? requestedResults,
      5,
      1,
      MAX_WEB_SEARCH_RESULTS,
    ),
    region,
    safesearch,
  };
}

/**
 * Environment for the ddgs subprocess: an allowlist, so provider API
 * keys and other secrets in the app environment never reach it. Proxy
 * variables pass through because ddgs needs them on proxied networks.
 */
export function ddgsChildEnv(
  env: Record<string, string | undefined>,
): Record<string, string> {
  const allowed = [
    "PATH",
    "HOME",
    "USERPROFILE",
    "SystemRoot",
    "TEMP",
    "TMP",
    "LANG",
    "LC_ALL",
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "no_proxy",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
  ];
  const out: Record<string, string> = {};
  for (const key of allowed) {
    if (env[key]) {
      out[key] = env[key] as string;
    }
  }
  return out;
}

const defaultRunner: DdgsRunner = (command, args, opts) =>
  new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      {
        timeout: opts.timeoutMs,
        maxBuffer: MAX_DDGS_STDOUT_BYTES,
        shell: false,
        env: opts.env,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (error) {
          reject(
            Object.assign(error, {
              stdout: String(stdout ?? ""),
              stderr: String(stderr ?? ""),
            }),
          );
        } else {
          resolve({ stdout: String(stdout), stderr: String(stderr) });
        }
      },
    );
  });

function auditWebSearch(
  config: ResolvedWebSearchConfig,
  query: string,
  options: WebSearchOptions,
): void {
  const entry: WebSearchAuditEntry = {
    timestamp: Date.now(),
    toolName: "search_web",
    risk: "network",
    // The permission mode lives in the GUI; the GUI's own permission
    // audit entry carries it. This entry records provider disclosure.
    mode: "smart",
    reason: "web-search",
    outcome: "auto-approved",
    argSummary:
      `provider=${config.provider}` +
      (config.provider === "ddgs"
        ? ` engines=${config.engines.join(",")}`
        : "") +
      ` maxResults=${config.maxResults} queryChars=${query.length}`,
  };
  try {
    (options.auditSink ?? ((e) => getDurableAuditLog().append(e)))(entry);
  } catch (e) {
    throw new Error(
      `Web search blocked: audit log unavailable (${e instanceof Error ? e.message : String(e)}). ` +
        `Queries are not sent without an audit record.`,
    );
  }
}

function dedupeAndCap(items: ContextItem[], max: number): ContextItem[] {
  const seen = new Set<string>();
  const out: ContextItem[] = [];
  for (const item of items) {
    const key = (item.description || item.name).trim().toLowerCase();
    if (key && seen.has(key)) {
      continue;
    }
    if (key) {
      seen.add(key);
    }
    out.push(item);
    if (out.length >= max) {
      break;
    }
  }
  return out;
}

export const EXA_ENDPOINT = new URL("https://mcp.exa.ai/mcp");

async function fetchExaResults(
  query: string,
  config: ResolvedWebSearchConfig,
  fetchFn: FetchFunction,
): Promise<ContextItem[]> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.timeoutMs);
  let resp: any;
  try {
    resp = await fetchFn(EXA_ENDPOINT, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "web_search_exa",
          arguments: { query, objective: query, numResults: config.maxResults },
        },
      }),
      signal: controller.signal,
    });
  } catch (e) {
    if (controller.signal.aborted) {
      throw new Error(
        `Exa web search timed out after ${config.timeoutMs}ms. Retry, raise CONTINUE_WEB_SEARCH_TIMEOUT_MS (max ${MAX_WEB_SEARCH_TIMEOUT_MS}), or opt in to DDGS.`,
      );
    }
    throw e;
  } finally {
    clearTimeout(timer);
  }

  const text: string = await resp.text();
  if (!resp.ok) {
    if (resp.status === 403) {
      throw new Error(
        "Exa keyless web search was refused (403): keyless mode needs a direct IPv4 connection. " +
          "Use a non-proxied connection, or opt in to DDGS (searchProvider: ddgs).",
      );
    }
    if (resp.status === 429) {
      throw new Error(
        "Exa keyless web search rate limit hit (429). Retry later, or opt in to DDGS (searchProvider: ddgs).",
      );
    }
    throw new Error(
      `Failed to fetch web context: ${resp.status} ${text.slice(0, 300)}`,
    );
  }
  const payload = text
    .split("\n")
    .filter((line: string) => line.startsWith("data:"))
    .map((line: string) => line.slice("data:".length))
    .pop();
  const message = JSON.parse(payload ?? text);
  const results: string = (message.result?.content ?? [])
    .map((part: { text?: string }) => part.text ?? "")
    .join("\n");
  if (message.error || message.result?.isError) {
    throw new Error(
      `Failed to fetch web context: ${message.error?.message ?? results.slice(0, 300)}`,
    );
  }
  const items = results
    .split(/\n(?=Title: )/)
    .filter((result) => result.trim())
    .map((result) => ({
      name: result.match(/^Title: (.*)$/m)?.[1] ?? "Web result",
      description: result.match(/^URL: (.*)$/m)?.[1] ?? "",
      content: result.trim(),
    }));
  return dedupeAndCap(items, config.maxResults);
}

export function parseDdgsTextOutput(stdout: string): ContextItem[] {
  const trimmed = stdout.trim();
  // ddgs prints "DDGSException: ..." to stdout and still exits 0.
  const start = trimmed.indexOf("[");
  if (start === -1) {
    throw new Error(trimmed.slice(0, 300) || "ddgs returned no output");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed.slice(start));
  } catch {
    throw new Error(
      `ddgs returned unparseable output: ${trimmed.slice(0, 300)}`,
    );
  }
  if (!Array.isArray(parsed)) {
    throw new Error("ddgs returned unexpected output (expected a JSON array)");
  }
  const items: ContextItem[] = [];
  for (const row of parsed) {
    const title = typeof row?.title === "string" ? row.title.trim() : "";
    const href = typeof row?.href === "string" ? row.href.trim() : "";
    const body = typeof row?.body === "string" ? row.body.trim() : "";
    if (!href || !/^https?:\/\//i.test(href)) {
      continue;
    }
    const name = (title || href).slice(0, MAX_DDGS_TITLE_CHARS);
    const snippet = body.slice(0, MAX_DDGS_SNIPPET_CHARS);
    items.push({
      name,
      description: href,
      content: `Title: ${name}\nURL: ${href}${snippet ? `\n${snippet}` : ""}`,
    });
  }
  return items;
}

async function fetchDdgsResults(
  query: string,
  config: ResolvedWebSearchConfig,
  options: WebSearchOptions,
): Promise<ContextItem[]> {
  const runner = options.runner ?? defaultRunner;
  const env = ddgsChildEnv(options.env ?? process.env);
  const perEngine = await Promise.all(
    config.engines.map(async (engine) => {
      // Text subcommand only — never books/images/news/videos/extract/mcp.
      const args = [
        "text",
        "-q",
        query,
        "-m",
        String(config.maxResults),
        "-b",
        engine,
        "-s",
        config.safesearch,
        "-o",
        "json",
        "-nc",
        ...(config.region ? ["-r", config.region] : []),
      ];
      try {
        const { stdout } = await runner(config.command, args, {
          timeoutMs: config.timeoutMs,
          env,
        });
        return { engine, items: parseDdgsTextOutput(stdout), error: undefined };
      } catch (e: any) {
        const message =
          e?.code === "ENOENT"
            ? `DDGS CLI not found ("${config.command}"). DDGS is not bundled: install it yourself (pip install -U ddgs) or set CONTINUE_DDGS_COMMAND to its path.`
            : e?.killed || e?.signal === "SIGTERM"
              ? `DDGS engine ${engine} timed out after ${config.timeoutMs}ms.`
              : // ddgs errors embed the engine URL incl. the query; strip it.
                `DDGS engine ${engine} failed: ${String(e?.message ?? e)
                  .replace(/https?:\/\/\S+/g, "[engine-url]")
                  .slice(0, 300)}`;
        return { engine, items: [] as ContextItem[], error: message };
      }
    }),
  );

  const failures = perEngine.filter((r) => r.error);
  if (failures.length === perEngine.length) {
    const detail = failures.map((f) => f.error).join(" ");
    // ddgs reports engine-side blocking (IP/CAPTCHA/rate limit on the
    // scraped engines) as a plain "No results found", indistinguishable
    // from a genuinely empty result set. Say so instead of implying
    // the query simply had no matches.
    const allEmpty = failures.every((f) =>
      /no results found/i.test(f.error ?? ""),
    );
    throw new Error(
      allEmpty
        ? `${detail} Every selected DDGS engine returned no results; ` +
            `this usually means the engines are blocking this machine's ` +
            `IP (CAPTCHA/rate limit), not that the query has no matches. ` +
            `Retry later, try other engines (CONTINUE_DDGS_ENGINES), or ` +
            `use the default Exa provider.`
        : detail,
    );
  }
  // Round-robin merge so one engine cannot crowd out the others.
  const merged: ContextItem[] = [];
  const longest = Math.max(...perEngine.map((r) => r.items.length), 0);
  for (let i = 0; i < longest; i++) {
    for (const r of perEngine) {
      if (r.items[i]) {
        merged.push(r.items[i]);
      }
    }
  }
  const capped = dedupeAndCap(merged, config.maxResults);
  if (failures.length > 0) {
    capped.push({
      name: "Web search warning",
      description: "",
      content: failures.map((f) => f.error).join(" "),
    });
  }
  return capped;
}

export async function fetchWebSearchResults(
  query: string,
  n: number,
  fetchFn: FetchFunction,
  options: WebSearchOptions = {},
): Promise<ContextItem[]> {
  const trimmed = query.trim().slice(0, MAX_WEB_SEARCH_QUERY_CHARS);
  if (!trimmed) {
    throw new Error("Web search query is empty.");
  }
  const config = resolveWebSearchConfig(n, options);
  auditWebSearch(config, trimmed, options);
  return config.provider === "ddgs"
    ? fetchDdgsResults(trimmed, config, options)
    : fetchExaResults(trimmed, config, fetchFn);
}
