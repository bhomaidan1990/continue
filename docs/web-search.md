# Web search: Exa (default) and opt-in DDGS

Queries leave this machine. Which service sees them depends on the
provider you selected:

- **Exa (default, unchanged):** queries go to Exa's keyless MCP endpoint
  (`https://mcp.exa.ai/mcp`), rate-limited, no account or API key.
  Keyless mode needs a direct IPv4 connection; proxied/IPv6-only
  connections get an actionable 403 error, and hitting the free limit
  gives an actionable 429 error instead of silent empty results.
- **DDGS (opt-in only):** queries go directly from this machine to each
  selected search engine, via a `ddgs` CLI **you install yourself**
  (`pip install -U ddgs`). No Python and no DDGS code is bundled with
  this app, and nothing is downloaded at runtime.

## Opting in to DDGS

For the `@web` context provider, in your config:

```yaml
context:
  - provider: web
    params:
      searchProvider: ddgs # omit or "exa" for the default
      engines: [duckduckgo, brave] # optional, max 4
      # command: /path/to/ddgs   # optional, default "ddgs" on PATH
      # timeoutMs: 10000         # optional, 1000..30000
      # maxResults: 6            # optional, 1..10
      # region: de-de            # optional
      # safesearch: moderate     # on | moderate | off
```

For the agent's `search_web` tool (which has no config plumbing),
environment variables are the opt-in:

```sh
CONTINUE_WEB_SEARCH_PROVIDER=ddgs
CONTINUE_DDGS_ENGINES=duckduckgo,brave   # optional
CONTINUE_DDGS_COMMAND=/path/to/ddgs      # optional
CONTINUE_WEB_SEARCH_TIMEOUT_MS=10000     # optional, applies to Exa too
```

Unknown provider/engine/command values fail closed with an error;
there is no silent fallback to another provider.

Set `CONTINUE_DDGS_FALLBACK=exa` only if you want to send the query
to Exa when every selected DDGS engine reports no results. This applies
to both `@web` and `search_web`. The extra request is audited separately
and the response includes a warning. Partial results, timeouts, and
installation errors do not trigger fallback. Leave it unset for DDGS only.

## Engines and scope

Text search only. Allowed DDGS text engines: `auto`, `bing`, `brave`,
`duckduckgo`, `google`, `grokipedia`, `mojeek`, `startpage`,
`wikipedia`, `yahoo`, `yandex` (default `duckduckgo,brave`; `all` is
rejected so one search cannot hammer every engine). Engine
availability varies by ddgs version — some engines are disabled
upstream in some releases, and ddgs may internally fall back to `auto`
for a disabled engine; that is upstream behavior, surfaced in its
stderr, not something this adapter hides or controls.

**Book search is excluded by construction.** The adapter only ever
runs `ddgs text ... -o <temporary-directory>/results.json` (no shell,
argument array). Each engine gets a private temporary directory that is
removed after its call. It never runs
the `books`, `images`, `news`, `videos`, or `extract` subcommands.
For the same reason there is deliberately **no `ddgs mcp` preset**:
the upstream MCP server also exposes `search_books` (Anna's Archive)
plus image/news/video/extract tools, and this app has no per-tool MCP
allowlist to exclude them. Adding such a preset before a tool
allowlist exists would silently widen scope.

## Limits, timeout, audit

- Result cap: at most 10 results (default 5 for `search_web`, 6 for
  `@web`), deduplicated by URL; DDGS snippets capped at 2000 chars,
  titles at 300; query capped at 500 chars.
- Timeout: 10s by default (1s..30s). Exa requests are aborted; DDGS
  subprocesses are killed. A failed DDGS engine yields a warning item
  alongside other engines' results; all engines failing is an error.
- Audit: every search appends a durable-audit entry
  (`toolName=search_web`, `reason=web-search`) recording provider,
  engines, result cap, and query **length** — never the raw query —
  before dispatch. If the audit append fails, the search is blocked.
  Known limitation: the entry's permission `mode` is recorded as
  `smart` because the real mode lives in the GUI, whose own permission
  audit entry carries it.
- The DDGS subprocess environment is an allowlist (PATH/HOME/locale
  and proxy variables only), so provider API keys in the app
  environment never reach it.

## Caveats

DDGS scrapes search-engine HTML endpoints. Engine terms of service,
rate limits, and CAPTCHA/block pages apply, and results can break
when an engine changes its markup. That is the trade for no API key
and no single vendor. Exa remains available and stays the default.

## Benchmark status

A live DDGS-vs-Exa benchmark was **not run** for the change that
introduced this: in the sandbox used, DDGS could not resolve DNS
(direct egress blocked, and it ignores the sandbox proxy) and the Exa
keyless endpoint timed out at 20s. Re-run on a normal network before
changing any default: same 10 queries, both providers, record
latency, result count, and obvious relevance misses. Mocked tests
cover parsing/caps/timeout/audit; they say nothing about live quality.
