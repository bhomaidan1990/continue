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

## Choose a default

Open **User Settings > Web Search** (desktop: **Settings > Appearance**).
Choose **Exa**, **DDGS: DuckDuckGo + Brave + Wikipedia**, or
**DDGS: request DuckDuckGo only**. The last option requests a single
DDGS engine, not a separate MCP server. If that engine is unavailable,
some DDGS versions may send the query to other engines before reporting
the switch. The app discards results when it detects that warning.
This preference is shared across profiles and survives managed config
regeneration. It does not edit your YAML.

Both `@web` and the agent's `search_web` resolve each option in order:

1. Explicit `params` on the active profile's first `web` provider.
2. Environment variables inherited by the app.
3. The saved preference (`sharedConfig.webSearchPreset` in
   `~/.continue/index/globalContext.json`).
4. Built-in defaults: Exa, or DuckDuckGo and Brave for DDGS.

The app adds Wikipedia automatically only for the multi-engine Settings
preset with no provider or engine override. Setting `searchProvider: ddgs`
or `CONTINUE_WEB_SEARCH_PROVIDER=ddgs` alone keeps the existing two-engine
default. Explicit engine lists are never extended. The agent can search
without a `web` context entry.

## Set up DDGS

Install `ddgs` in a trusted environment, then check `ddgs version` and
`ddgs text --help`. The app needs the executable on its own PATH. If a
desktop launcher cannot see your shell's PATH, run `command -v ddgs`
in the activated environment and set `CONTINUE_DDGS_COMMAND` to that
absolute path before starting the app. Restart after environment changes.
Use a trusted launch directory and PATH. Neither YAML `params.command`
nor tool arguments can set the executable. Move old YAML command paths
to the launch environment.

For example, to request only DuckDuckGo in a hand-edited profile:

```yaml
context:
  - provider: web
    params:
      searchProvider: ddgs
      engines: [duckduckgo]
```

Other optional params: `timeoutMs`, `maxResults` (or `n`), `region`
(for example `de-de`), and `safesearch` (`"on"`, `moderate`, `"off"`).
For a multi-engine search using the environment instead:

```sh
export CONTINUE_WEB_SEARCH_PROVIDER=ddgs
export CONTINUE_DDGS_ENGINES=duckduckgo,brave
export CONTINUE_WEB_SEARCH_TIMEOUT_MS=10000
unset CONTINUE_DDGS_FALLBACK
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
rejected). Select at most four engines. `auto` lets DDGS choose engines.
Check your installed version before relying on a particular engine.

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
  requested engines, result cap and query **length**, not the raw query,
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

## Verify a search

Leave fallback unset and compare the same public query in `@web` and
`search_web`. Check the `Source:` line and URL on each result. The audit
entry records the request, not proof of success. A Brave, Wikipedia or Exa result
does not verify DuckDuckGo. To isolate a problem, compare with
`ddgs text -q "Python documentation" -b duckduckgo -m 5 -nc`.

- CLI not found: check the app's PATH and `CONTINUE_DDGS_COMMAND`.
- Unparseable output: verify that `ddgs text` supports `-o results.json`.
- No results: the CLI returned an empty list or a no-results exception.
  Some upstream blocks look identical to a genuine empty response.
- Explicit block or rate limit: retry later. A timeout can come from
  DDGS itself or the app's time limit. Neither triggers Exa fallback.
