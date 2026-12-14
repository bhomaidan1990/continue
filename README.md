# Continue for VS Code and Desktop

This fork contains the Continue Visual Studio Code extension and a standalone desktop app (`apps/desktop`).

## Download a release

Download the latest prebuilt Linux x64 VSIX from [GitHub Releases](https://github.com/bhomaidan1990/continue/releases/latest), then install it using **Extensions** → **…** → **Install from VSIX…**. Merged PRs are tagged and released from their Conventional Commit titles: `feat:` creates a minor release, `fix:`/`ci:`/`docs:` create a patch release, and `BREAKING CHANGE:` creates a major release.

## Build locally

Requirements: Node.js **24.24.0** (see `.nvmrc`), npm, and Git.

From the repository root:

```bash
# Build shared packages
node scripts/build-packages.js

# Install core dependencies
cd core && npm ci && cd ..

# Build the webview
cd gui && npm ci && npm run build && cd ..

# Prepare and package the VS Code extension
cd extensions/vscode
npm ci
npm run prepackage
npm run package
```

The VSIX is created in `extensions/vscode/build/`.

## Install in VS Code

In VS Code, open **Extensions** → **…** → **Install from VSIX…**, then select the generated `.vsix` file. Alternatively, from the repository root:

```bash
code --install-extension extensions/vscode/build/continue-*.vsix
```

Restart or reload VS Code after installation.

## Desktop app

![Continue Desktop](apps/desktop/media/workbench.png)

The standalone Electron app lives in `apps/desktop`. It runs with local or remote Ollama models (see [Use Ollama on another machine](apps/desktop/README.md#use-ollama-on-another-machine)) and your own API keys. See [apps/desktop/README.md](apps/desktop/README.md) for how to build, run and test it.

Desktop releases are separate from the extension: they are tagged `desktop-v*` and built from `devel`, while extension releases use `v*` tags from `main`. The VSIX is only built for pull requests into `main` and pushes to `main`. Each desktop release ships a Linux deb and a Windows installer (.exe).

## MCP servers

Besides the Continue config, MCP servers are loaded from `.mcp.json` and `.cursor/mcp.json` in the workspace. Servers from workspace files (`.mcp.json`, `.cursor/mcp.json`, `.continue/mcpServers` and workspace `.continue/configs` profiles) can run local commands, so they only start after you allow them. The prompt shows the source file, the command and the names of its environment variables. Allowed servers are remembered in `~/.continue/trustedMcpServers.json`. A server must be allowed again whenever its definition changes. If you decline, it stays off until you restart.

## Removed context providers and slash commands

These context providers were removed: `clipboard`, `discord`, `gitCommit`, `github-issues`, `gitlab-mr`, `google`, `greptile` and `postgres`. The legacy slash commands are removed as well. A config that still lists a removed provider keeps working, but shows the non-fatal error `Unknown context provider <name>`. Remove the entry to clear it.
