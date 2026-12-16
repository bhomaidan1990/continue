# Testing

How the desktop app is verified, and the evidence from the intensive
ai-pc QA pass of 16 December 2026 (Linux x64, Node 24.24.0, Electron
under Xvfb, local Ollama `muse-glimmer:latest` +
`nomic-embed-text:latest`). Raw per-run reports and screenshots are not
kept in the repository; this page is the distilled record. It is
evidence for the paths exercised, not a certification of every
configuration or platform.

## Repeatable verification

Install with `.github/scripts/ci-local.sh` (native modules in the root
workspace and `desktop` race on the shared node-gyp cache under a
parallel `npm ci`). Build the chat bundle **before** the desktop app:
the latter copies `frontend/chat/dist` into `desktop/out/gui`.

```sh
npm run build -w backend
npm run build -w frontend/chat
npm --prefix desktop run build
npm run check:boundaries
npm run tsc:check --workspaces
npm --prefix desktop run typecheck
npm test -w frontend/chat -- --run
npm test -w frontend/editor
(cd desktop && node --test --test-concurrency=3 test/*.test.ts \
  test/{modelSelection,providerSettings,secretStore}.test.mjs \
  scripts/build-desktop.test.mjs)
TEST_CHAT_MODEL=muse-glimmer:latest TEST_EMBED_MODEL=nomic-embed-text:latest \
  npm --prefix desktop run test:engine
TEST_CHAT_MODEL=muse-glimmer:latest xvfb-run -a \
  npm --prefix desktop run test:shell
```

Pin the models for the engine/shell suites and check the runner prints
the pin with zero skips; without a pin they can silently fall back to a
mock or a different model. See [desktop/README.md](../desktop/README.md)
for packaging and running Ollama on another machine.

## Results (16 December 2026)

| Suite                                        | Result                                  |
| -------------------------------------------- | --------------------------------------- |
| Backend Jest + Vitest                        | 3,699 pass, 118 skipped, 1 todo         |
| Frontend chat Vitest                         | 460/460                                 |
| Frontend editor                              | 1/1                                     |
| Desktop unit + build-script tests            | 154/154                                 |
| Live engine (Ollama chat, tools, MCP trust)  | 9/9                                     |
| Live shell GUI (Xvfb)                        | 10/10                                   |
| Workbench QA driver (menus, files, settings) | 78/78 checkpoints, two independent runs |
| Typecheck, boundaries, Prettier, npm audit   | pass, 0 vulnerabilities                 |

The backend counts are per-run totals from isolated runs (private
`HOME`/`TMPDIR`, no inherited API keys, non-loopback sockets blocked);
focused reruns overlap them, so do not add the counts together.

## What was exercised live

Real Electron windows with disposable profiles/workspaces, driven
through Playwright/CDP, against the local Ollama model:

- **Agent tools** — `ls`/`read_file` returned exact synthetic values
  from nested files; edit accept/reject, terminal, and sub-agents ran
  through the real tool path.

  ![Agent tool use](assets/agent-tool-use.png)

- **Context providers** — `@Files`, `@Current File`, `@Terminal`,
  `@Problems`, `@Open Files`, `@Git Diff`, `@Rules`, `@Folder`,
  `@Tree`, `@Web`, `@URL` and `@Capabilities` attached the expected
  content; the model answered from attached context without tools in
  Chat mode.

  ![Capabilities context](assets/capabilities.png)
  ![Git diff context](assets/diff-context.png)

- **Vision** — screen capture requires approval under Ask First; after
  Allow once the image reached the model and was read correctly. Use
  file context for precise paths.
- **Web search / URL fetch** — `search_web` (Exa's keyless hosted
  search at mcp.exa.ai, rate-limited without a key) and URL retrieval returned usable
  content; denying a search cancels it. These are not offline features.
- **Indexing and reranking** — cold-profile indexing with Nomic
  embeddings, codebase retrieval, and a real cross-encoder reranker
  (TEI adapter) ranked the correct document first. A fresh index still
  needs a configured embedding model.
- **MCP** — workspace servers prompt for trust, connect, list tools,
  disable/enable/restart from the GUI, and answer real
  `search_mcp_tools`/`call_mcp_tool` calls.

  ![MCP servers](assets/mcp-servers.png)

- **Models and modes** — every detected Ollama chat model selectable
  in the MODELS sidebar (embedding-only models excluded), Agent/Plan/
  Chat mode tool visibility, Think toggle, Context X-Ray against the
  real Ollama context size, stop/reload history restore.
- **Workbench** — explorer/Monaco, dirty-tab confirmation, undo across
  the save boundary, multi-workspace isolation, terminal, settings
  search, provider forms, YAML edit protection, native menus, logs.

## Fixes that came out of the pass

Screen-capture consent under Ask First; URL title retention; web
search provider and bounds; indexer provider-ordering (`chunks` table);
context-menu placement above the composer; startup history-restore
race; Ollama picker key errors; Plan-mode tool visibility; X-Ray
context size; dirty-tab/undo/discarded-project handling; settings
search scoping; Home model controls; recipe parameter validation;
empty-profile logs page; retrieval ordering, folder-boundary filtering
and reranker quotas; and `build:desktop` no longer dirties the
version-stamped `desktop/package.json`/lockfile on every local build.

## Not verified

Cloud providers and authenticated integrations (none configured on the
test machine), remote SSH/MCP transports, a full docs crawl, real
clock-triggered schedules, production-size indexing, packaged deb
install, Wayland, Windows and macOS. Results depend on configured
roles, tool permissions and model accuracy.
