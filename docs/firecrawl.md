# Firecrawl for docs indexing and URL fetching (opt-in)

When `CONTINUE_FIRECRAWL_API_URL` is set, two features use a
[Firecrawl](https://github.com/firecrawl/firecrawl) server instead of the
built-in crawlers:

- **Docs indexing** (`docs:` entries and **Add documentation**) crawls the
  site with Firecrawl `/v2/crawl` and indexes the Markdown it returns.
  GitHub URLs still use the GitHub crawler. The built-in crawler chain,
  including the upstream crawl proxy that is used without
  `useLocalCrawling`, is skipped.
- **`@url` and the agent's `fetch_url_content`** read the page with
  Firecrawl `/v2/scrape`. Pages that need JavaScript, and PDFs or Office
  documents, come back as Markdown. The 20,000 character cap of
  `fetch_url_content` still applies.

Unset, nothing changes. Set, there is no fallback: if Firecrawl is
unreachable or refuses a request, the crawl or fetch fails with
Firecrawl's error, and the URL is not sent anywhere else.

## Local, on your own machine

[Firecrawl Local](https://github.com/firecrawl/firecrawl/tree/main/apps/local)
is one binary. It renders JavaScript with the Chrome or Chromium already
installed and needs no account or key. Building it needs Rust and a C
compiler.

```sh
cargo install firecrawl-local --locked
FIRECRAWL_CLOUD=off firecrawl-local serve
export CONTINUE_FIRECRAWL_API_URL=http://localhost:3002
```

Without `FIRECRAWL_CLOUD=off`, Firecrawl Local sends pages it cannot
load to Firecrawl Cloud. With it, every request stays on this machine.

Start the app from that environment, or put the variable in `.env` for
Docker Compose. Restart after changing it. `serve` refuses localhost and
private-network URLs unless you start it with `--allow-private`. If you
start it with `--token`, set `CONTINUE_FIRECRAWL_API_KEY` to that token.

## Firecrawl Cloud or a self-hosted server

```sh
export CONTINUE_FIRECRAWL_API_URL=https://api.firecrawl.dev
export CONTINUE_FIRECRAWL_API_KEY=fc-...
```

With Firecrawl Cloud, every URL you fetch or index, and the page content,
goes to Firecrawl and uses credits. The key is sent only to the origin
of `CONTINUE_FIRECRAWL_API_URL`; a pagination link to another origin
stops the crawl.

## Limits

- A docs crawl waits for the whole Firecrawl job before indexing starts,
  so progress stays at "Finding subpages" until the job ends. Cancelling
  indexing does not cancel the Firecrawl job.
- `maxDepth` is passed as Firecrawl's `maxDiscoveryDepth`, and the page
  limit is the crawler's usual 1,000 pages.
- Recipes started from the desktop app run with an environment
  allowlist, so they use the built-in crawlers. Running a recipe from
  the CLI inherits your shell's environment.
- Firecrawl respects `robots.txt` by default. Following each site's terms
  is up to you.
