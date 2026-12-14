# Continue Desktop

A standalone Electron editor built on the Continue core and GUI. It works with local Ollama models and your own API keys, and does not need VS Code.

![Continue Desktop with the workbench, the chat and the model picker listing models from a remote Ollama](media/workbench.png)

## Architecture

- **Main process** (`src/main/main.ts`): opens the workspace, owns the windows and routes messages.
- **Engine** (`out/engine.cjs`): the Continue core bundled with esbuild. Main spawns it with `ELECTRON_RUN_AS_NODE=1`. They exchange JSON lines terminated by `\r\n` over stdio. The engine answers the GUI's IDE requests (`ReverseMessageIde`) and handles `applyToFile`, `acceptDiff` and `rejectDiff`.
- **Workbench** (`src/workbench`): the main window with the explorer, the Monaco editor and the diff review bar. Preload: `workbench-preload.cjs`.
- **Chat GUI** (`gui/dist`, copied to `out/gui`): a `WebContentsView` placed over the workbench's chat slot. Preload: `preload.cjs`. The dark theme CSS from `src/main/theme.ts` is injected on load.

Both windows use `contextIsolation` and the Chromium sandbox. The preloads only use `electron` APIs.

## IPC channels

| Channel                          | Direction         | Purpose                                                                                |
| -------------------------------- | ----------------- | -------------------------------------------------------------------------------------- |
| `host-info`                      | GUI to main       | Window and workspace details for the GUI                                               |
| `to-host` / `to-gui`             | GUI and main      | Continue protocol messages, forwarded to the engine                                    |
| `layout`                         | workbench to main | Position of the chat slot                                                              |
| `workspace:info`                 | workbench to main | Workspace path, git branch, Ollama model count                                         |
| `fs:list`, `fs:read`, `fs:write` | workbench to main | File access inside the workspace (see below)                                           |
| `diff:settle`                    | workbench to main | Accept or reject a diff (`acceptDiff` / `rejectDiff`)                                  |
| `open-file`                      | main to workbench | Open a file in the editor (`showFile`)                                                 |
| `apply-state`                    | main to workbench | Apply progress from the engine (`updateApplyState`)                                    |
| `showToast`                      | engine to main    | Prompts with buttons, such as the workspace MCP trust prompt, shown as a native dialog |

The `fs:*` handlers resolve symlinks on both the workspace and the target. They reject paths outside the workspace and anything inside `.git` or `node_modules`. `openUrl` only opens `http:`, `https:` and `mailto:` links.

## Build and run

Requires Node.js 24.24.0 (see `.nvmrc`). The order matters: the gui build needs core's dependencies, and the desktop build needs `gui/dist`. From the repository root:

```bash
node scripts/build-packages.js
(cd core && npm ci)
(cd gui && npm ci && npm run build)
cd apps/desktop
npm ci
npm run build
npm start -- /path/to/workspace
```

Without a workspace argument, a folder picker opens. On Linux the app uses the GTK picker rather than the xdg-desktop-portal one, because some desktops cancel portal requests at once and the app would quit.

## Use Ollama on another machine

The app talks to `http://localhost:11434` by default. Set `OLLAMA_HOST` to use another server. The status chip and every `provider: ollama` model without an `apiBase` follow it. A value without a scheme, such as `gpu-box:11434`, gets `http://`.

![Continue Desktop reaching Ollama on a GPU machine through an SSH tunnel](media/remote-ollama.svg)

To reach a GPU machine over SSH, forward a free local port. If Ollama also runs on your laptop, port 11434 is taken: the tunnel then binds only `[::1]:11434`, and the app keeps talking to the local Ollama on `127.0.0.1:11434`.

```bash
ssh -N -L 11435:127.0.0.1:11434 user@gpu-box
OLLAMA_HOST=http://localhost:11435 continue-desktop ~/my-project
```

A minimal `~/.continue/config.yaml` that lists every model on that server:

```yaml
name: Local
version: 1.0.0
schema: v1
models:
  - name: Autodetect
    provider: ollama
    model: AUTODETECT
```

To pin the server in the config instead of the environment, add `apiBase: http://localhost:11435` to the model.

## Package

```bash
npm run dist
```

This writes the installer for the current OS to `dist/`: a deb on Linux, an .exe on Windows, a .dmg on macOS. Local builds carry the placeholder version in `package.json` (`0.0.1`); only release builds carry the real version. The release workflow stamps the computed `desktop-v*` version with `npm version` before packaging.

## Tests

```bash
npm run test:engine
xvfb-run -a npm run test:shell
```

Both suites need a running Ollama and skip otherwise. `test:engine` also needs an embedding model (`ollama pull nomic-embed-text`); without one it skips every test. They pick the first chat and embedding models from `ollama list`. Set `TEST_CHAT_MODEL` and `TEST_EMBED_MODEL` to pin small, fast models, for example `TEST_CHAT_MODEL=qwen2.5-coder:1.5b`.

Codebase indexing in the app needs a model with the `embed` role in `config.yaml`: either an Ollama embedding model or `provider: transformers.js`, which uses the bundled all-MiniLM-L6-v2 and needs no download.

`test:shell` drives the app over the Chrome DevTools Protocol. Set `DESKTOP_EXECUTABLE` to test a packaged build.

## Dependency notes

- `dompurify` is overridden to `^3.5.1`. `monaco-editor` 0.58 pins `3.4.17`, which `npm audit` reports as vulnerable.
- `node-domexception` is replaced by the local shim in `packages/node-domexception-shim`.
