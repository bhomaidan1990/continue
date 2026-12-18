# Continue Desktop

A standalone, local-first AI coding workbench. It runs any model you choose, indexes your code on your own machine and acts on it through tools.

![Continue Desktop](desktop/media/workbench.png)

## Why it stands out

|                           |                                                                                                                                                                                    |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Any model, no lock-in** | 70+ providers (OpenAI, Anthropic, Gemini, Mistral, Bedrock, Azure, Ollama, LM Studio, llama.cpp, vLLM, ...). Mix models per role: chat, edit, autocomplete, embeddings, reranking. |
| **Private by default**    | Embeddings run locally (`all-MiniLM-L6-v2` via transformers.js). The index lives on disk in SQLite and LanceDB. Nothing leaves the machine unless your chosen model is remote.     |
| **Hybrid RAG**            | Full-text search, vector search, tree-sitter symbols and a repo map, combined and ranked by a reranker or an LLM.                                                                  |
| **Agent with real tools** | Reads, searches, edits, runs commands, browses the web, calls MCP servers and runs sub-agents in parallel.                                                                         |
| **Automation**            | Cron schedules, YAML recipes and a headless CLI run the agent without the UI.                                                                                                      |
| **Guarded**               | Workspace file policy, MCP trust prompts, terminal command checks and a durable audit log.                                                                                         |

## Architecture

```mermaid
flowchart LR
  UI["GUI<br/>React (frontend/chat/)"] <-->|IPC| Shell["Desktop shell<br/>Electron (desktop)"]
  Editor["Monaco (frontend/editor/)"] <-->|IPC| Shell
  Shell <-->|IPC| Core["Engine<br/>backend/"]
  Core --> LLM["LLM layer<br/>70+ providers, tokenizers"]
  Core --> Ctx["Context and RAG<br/>indexing, retrieval"]
  Core --> Tools["Tools<br/>files, shell, web, MCP"]
  Core --> Auto["Scheduler, recipes,<br/>memory, audit"]
  Ctx --> DB[("SQLite FTS5<br/>LanceDB vectors")]
```

| Part          | Path               | Role                                                                           |
| ------------- | ------------------ | ------------------------------------------------------------------------------ |
| GUI           | `frontend/chat/`   | Chat, settings, history, schedules                                             |
| Editor        | `frontend/editor/` | Workspace tabs, Monaco, file explorer and diff review                          |
| Shared        | `shared/`          | IPC contracts, configuration schemas and portable helpers                      |
| Desktop shell | `desktop/`         | Window, secret store, sandboxed file system, engine process                    |
| Engine        | `backend/`         | LLM calls, context, tools, indexing, automation, model metadata, config schema |

## How retrieval works

```mermaid
flowchart LR
  Files[Workspace files] --> Chunk["Chunker<br/>tree-sitter aware"]
  Chunk --> Emb["Embeddings<br/>local or remote"] --> Vec[(LanceDB)]
  Files --> FTS[(SQLite FTS5)]
  Files --> Sym["Code snippets<br/>tree-sitter symbols"]
  Q[Question] --> Vec & FTS & Sym
  Vec & FTS & Sym --> Rank["Reranker<br/>or LLM listwise select"]
  Rank --> Prompt["Prompt<br/>fitted to token budget"]
```

- **Incremental indexing.** Files are content-hashed and tagged per branch, so switching branches re-indexes only what changed.
- **Tokenizers.** tiktoken and the Llama tokenizer run in worker pools to count tokens and fit context to each model's window.
- **Docs indexing.** A crawler (Cheerio, headless Chromium, GitHub or an opt-in [Firecrawl](docs/firecrawl.md) server) scrapes documentation sites into the same index.

## Tools

| Area          | Tools                                                                   |
| ------------- | ----------------------------------------------------------------------- |
| Code search   | codebase RAG, grep, glob, repo map, directory view                      |
| Files         | read, read range, create, edit, multi-edit, find-and-replace, diff view |
| Internet      | web search, fetch URL content, docs crawler, HTTP context provider      |
| Execution     | terminal commands (checked by `backend/tools/terminalSecurity`)         |
| Extensibility | MCP servers (with tool search), skills, rules, custom context providers |
| Agentic       | plans, persistent memory, parallel sub-agents (`delegate`)              |
| Integrations  | Jira issues, problems, terminal output, debug locals                    |

<p align="center">
  <img src="desktop/media/settings.png" width="48%" alt="Settings">
  <img src="desktop/media/welcome.png" width="48%" alt="Welcome">
</p>

## Download

Desktop releases are tagged `desktop-v*` and built from `devel`, with a Linux deb and a Windows installer. See [GitHub Releases](https://github.com/bhomaidan1990/continue/releases).

## Build locally

Requires Node.js **24.24.0** (see `.nvmrc`), npm and Git.

`backend`, `shared`, `frontend/chat` and `frontend/editor` form one npm workspace with a single lockfile at the root. `desktop` keeps its own lockfile because it packages Electron.

```bash
.github/scripts/ci-local.sh
npm run check:boundaries
npm run tsc:check --workspaces
npm run build -w frontend/chat
cd desktop
npm run typecheck
npm run build
```

Install with `.github/scripts/ci-local.sh`, not a parallel `npm ci`: the native modules in the root workspace and `desktop` race on the shared node-gyp cache.

See [desktop/README.md](desktop/README.md) to run, package and test the app, including Ollama on another machine.

## Docker (headless engine)

The image runs the engine without a window: the scheduler, plus one-off runs from the command line. Config, schedules and the index live in `./.continue-docker`, which is mounted at `/continue`.

```bash
docker compose up -d --build
docker compose run --rm continue run --prompt "Summarize the changelog"
docker compose run --rm continue schedule list
```

| Variable                        | Default              | Purpose                         |
| ------------------------------- | -------------------- | ------------------------------- |
| `WORKSPACE_DIR`                 | `.`                  | Project mounted at `/workspace` |
| `CONTINUE_HOME`                 | `./.continue-docker` | `config.yaml`, schedules, index |
| `CONTINUE_UID` / `CONTINUE_GID` | `1000`               | User the engine runs as         |

Put provider API keys in `.env`. To use Ollama on the host, set `apiBase: http://host.docker.internal:11434` in `config.yaml`.

## MCP servers

MCP servers load from the Continue config, `.mcp.json` and `.cursor/mcp.json`. Servers defined in workspace files can run local commands, so they start only after you allow them. The prompt shows the source file, the command and its environment variable names. Allowed servers are stored in `~/.continue/trustedMcpServers.json` and must be allowed again when their definition changes.

## Testing

Run `npm test -w frontend/chat` and `npm run vitest -w backend` from the repository root. After building the desktop app, run `npm run test:engine --prefix desktop` or `npm run test:shell --prefix desktop`. Set `TEST_CHAT_MODEL` to select an installed Ollama model.

| Agent tools                                       | MCP servers                                 |
| ------------------------------------------------- | ------------------------------------------- |
| ![Agent tool use](docs/assets/agent-tool-use.png) | ![MCP servers](docs/assets/mcp-servers.png) |

## Removed features

Context providers `clipboard`, `discord`, `gitCommit`, `github-issues`, `gitlab-mr`, `google`, `greptile` and `postgres`, and the legacy slash commands, are removed. A config that still lists one shows the non-fatal error `Unknown context provider <name>`.
