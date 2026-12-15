# Continue Desktop

This fork is the standalone Continue desktop app (`apps/desktop`), built on the Continue core (`core`) and GUI (`gui`). The VS Code extension was dropped from `devel`; it remains on `main`.

![Continue Desktop](apps/desktop/media/workbench.png)

## Download a release

Desktop releases are tagged `desktop-v*` and built from `devel`. Each release ships a Linux deb and a Windows installer (.exe) — see [GitHub Releases](https://github.com/bhomaidan1990/continue/releases).

## Build locally

Requirements: Node.js **24.24.0** (see `.nvmrc`), npm, and Git.

```bash
# Build shared packages (parallel)
node scripts/build-packages.js

# Install dependencies. Use the script, not parallel `npm ci`: core and
# apps/desktop install native modules and race on the shared
# ~/.cache/node-gyp cache if installed concurrently (including from
# another worktree/gate on the same machine). The script serializes the
# native trees under a machine-wide flock; gui installs in parallel.
scripts/ci-local.sh

# Build the GUI, then typecheck/build the desktop app
(cd gui && npm run build)
cd apps/desktop
npm run typecheck
npm run build
```

See [apps/desktop/README.md](apps/desktop/README.md) for how to run, package and test the app, including using Ollama on another machine.

## MCP servers

Besides the Continue config, MCP servers are loaded from `.mcp.json` and `.cursor/mcp.json` in the workspace. Servers from workspace files (`.mcp.json`, `.cursor/mcp.json`, `.continue/mcpServers` and workspace `.continue/configs` profiles) can run local commands, so they only start after you allow them. The prompt shows the source file, the command and the names of its environment variables. Allowed servers are remembered in `~/.continue/trustedMcpServers.json`. A server must be allowed again whenever its definition changes. If you decline, it stays off until you restart.

## Removed context providers and slash commands

These context providers were removed: `clipboard`, `discord`, `gitCommit`, `github-issues`, `gitlab-mr`, `google`, `greptile` and `postgres`. The legacy slash commands are removed as well. A config that still lists a removed provider keeps working, but shows the non-fatal error `Unknown context provider <name>`. Remove the entry to clear it.
