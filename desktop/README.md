# Continue Desktop

A standalone Electron editor built on the Continue core and GUI. It works with local Ollama models and your own API keys, and does not need VS Code.

![Continue Desktop with a folder open, the file explorer, the chat with the model menu listing Ollama models, and the editor](media/workbench.png)

## Using the app

- **Start:** `continue-desktop` opens a welcome screen with Open Folder, your recent folders and the models on your Ollama server. `continue-desktop <path>` opens that folder directly.
- **Folders as tabs:** every open folder is a tab in the top bar, with its own chat, file tree and editor tabs. `+` opens another folder, the logo returns to the welcome screen.
- **Models:** Ollama is the default. Every chat model on the server shows up in the model menu under the chat box, embedding-only models are left out. The status pill in the top bar shows whether the server answers.
- **Model servers** (`Ctrl+,`, or click the status pill): the Ollama address with a Test button, and optional cloud providers (OpenAI, Anthropic, Gemini, OpenRouter, Mistral, DeepSeek, Groq or any OpenAI-compatible endpoint).
- **Command palette** (`Ctrl+Shift+P`): open or switch folders, new chat, history, panels and settings.

![Welcome screen with Open Folder, recent folders and the models on the Ollama server](media/welcome.png)

| Shortcut       | Action               |
| -------------- | -------------------- |
| `Ctrl+O`       | Open folder          |
| `Ctrl+Shift+P` | Command palette      |
| `Ctrl+,`       | Model servers        |
| `Ctrl+L`       | New chat             |
| `Ctrl+H`       | Chat history         |
| `Ctrl+B`       | Toggle file explorer |
| `Ctrl+E`       | Toggle editor        |
| `Ctrl+S`       | Save the open file   |

### Cloud providers and keys

![Model servers dialog with the Ollama address and the optional cloud providers](media/settings.png)

Cloud providers are off until you connect one. The app keeps the API key encrypted with the system keychain (Electron `safeStorage`) in its settings file and passes it to the engine as an environment variable. The generated `config.yaml` only references it as `${{ secrets.DESKTOP_<id>_API_KEY }}`, so no key is written in plain text.

The app manages `~/.continue/config.yaml` only when it created it: the file then starts with `name: Continue Desktop` and is rewritten when you change model servers. Documentation sources added in Settings are kept. If you keep your own `config.yaml`, the app leaves it alone, and the dialog offers to open it instead of adding providers.

## Architecture

- **Main process** (`src/main/main.ts`): owns the window, the open folders, the settings (`settings.json` in the app's user data folder) and the managed `config.yaml`, and routes messages.
- **Engine** (`out/engine.cjs`): the Continue core bundled with esbuild, one process per open folder. Main spawns it with `ELECTRON_RUN_AS_NODE=1`. They exchange JSON lines terminated by `\r\n` over stdio. The engine answers the GUI's IDE requests (`ReverseMessageIde`) and handles `applyToFile`, `acceptDiff` and `rejectDiff`.
- **Workbench** (`frontend/editor`): the main window with the folder tabs, the welcome screen, the explorer, the Monaco editor, the diff review bar, the model servers dialog and the command palette. File icons come from `icons.ts`. Preload: `workbench-preload.cjs`.
- **Chat GUI** (`frontend/chat/dist`, copied to `out/gui`): one `WebContentsView` per open folder, placed over the workbench's chat slot. Only the active folder's view is visible, and it is hidden while a dialog is open. Preload: `preload.cjs`. The dark theme CSS from `src/main/theme.ts` is injected on load.

All views use `contextIsolation` and the Chromium sandbox. The preloads only use `electron` APIs.

## IPC channels

| Channel                          | Direction         | Purpose                                                                                |
| -------------------------------- | ----------------- | -------------------------------------------------------------------------------------- |
| `host-info`                      | GUI to main       | Window and workspace details for the GUI                                               |
| `to-host` / `to-gui`             | GUI and main      | Continue protocol messages, forwarded to the engine                                    |
| `layout`                         | workbench to main | Position of the chat slot                                                              |
| `workspace:info`                 | workbench to main | Active folder path and git branch                                                      |
| `projects:*`, `recent:*`         | workbench to main | Open, switch, close and list folders                                                   |
| `projects`, `command`            | main to workbench | Folder tab state, and menu shortcuts                                                   |
| `ollama:status`                  | workbench to main | Models on the configured or a given Ollama address                                     |
| `settings:*`                     | workbench to main | Ollama address and cloud providers; keys never go back to the workbench                |
| `chat:visible`, `gui:send`       | workbench to main | Hide the chat view under dialogs, send `newSession` or `navigateTo` to the chat        |
| `fs:list`, `fs:read`, `fs:write` | workbench to main | File access inside the workspace (see below)                                           |
| `diff:settle`                    | workbench to main | Accept or reject a diff (`acceptDiff` / `rejectDiff`)                                  |
| `open-file`                      | main to workbench | Open a file in the editor (`showFile`)                                                 |
| `apply-state`                    | main to workbench | Apply progress from the engine (`updateApplyState`)                                    |
| `showToast`                      | engine to main    | Prompts with buttons, such as the workspace MCP trust prompt, shown as a native dialog |

The `fs:*` handlers resolve symlinks on both the workspace and the target. They reject paths outside the workspace and anything inside `.git` or `node_modules`. `openUrl` only opens `http:`, `https:` and `mailto:` links.

## Build and run

Requires Node.js 24.24.0 (see `.nvmrc`). The order matters: the chat build needs the root workspace dependencies, and the desktop build needs `frontend/chat/dist`. From the repository root:

```bash
# Single ordered build: stamp version from git tag -> root workspace
# install -> desktop install (native installs run
# one at a time under a machine-wide lock; parallel `npm ci` corrupts the
# shared ~/.cache/node-gyp header cache) -> backend and chat -> desktop.
# Add -- --skip-install to reuse node_modules, or -- --dry-run to print the plan.
npm run build:desktop
cd desktop
npm start -- /path/to/workspace
```

Without a folder argument, the welcome screen opens. On Linux, Open Folder uses the GTK picker rather than the xdg-desktop-portal one, because some desktops cancel portal requests at once.

## Use Ollama on another machine

Open **Model servers** (`Ctrl+,`), enter the server address, press Test, then Save. The app remembers it and restarts the open folders' engines. On first start the address defaults to `OLLAMA_HOST`, or `http://localhost:11434`. A value without a scheme, such as `gpu-box:11434`, gets `http://`.

![Continue Desktop reaching Ollama on a GPU machine through an SSH tunnel](media/remote-ollama.svg)

To reach a GPU machine over SSH, forward a free local port. If Ollama also runs on your laptop, port 11434 is taken: the tunnel then binds only `[::1]:11434`, and the app keeps talking to the local Ollama on `127.0.0.1:11434`.

```bash
ssh -N -L 11435:127.0.0.1:11434 user@gpu-box
```

Then set `http://localhost:11435` as the Ollama address in Model servers.

If you keep your own `config.yaml`, list the server's models with `provider: ollama` and `model: AUTODETECT`, and add `apiBase: http://localhost:11435` to the model.

## Package

```bash
npm run build:desktop -- --dist
# or, with dependencies already installed:
cd desktop && npm run dist
```

This writes the installer for the current OS to `dist/`: a deb on Linux and an .exe on Windows (no AppImage or macOS release). The version is stamped from git tags by `desktop/scripts/desktop-version.mjs` (or `DESKTOP_VERSION` in the release workflow) and floored at major 2: the historical `desktop-v0.10.0` tag stamps `2.10.0`, and builds ahead of a tag stamp a `-dev.<count>` prerelease of the next patch. There is no `0.0.1` placeholder artifact. The app ships with `asar: true`; native modules, models, wasm and worker files are `asarUnpack`ed so they remain real files.

## Tests

```bash
npm run test:engine
xvfb-run -a npm run test:shell
```

`test:shell` uses a deterministic fake provider (`provider: mock`) by default and needs no Ollama; it submits chat via the submit button rather than a synthetic Enter key. Set `TEST_OLLAMA=1` to run it against the first chat model on `OLLAMA_HOST`, or pin one with `TEST_CHAT_MODEL`. `test:engine` still needs a running Ollama with a chat and an embedding model (`ollama pull nomic-embed-text`) and skips otherwise; set `TEST_CHAT_MODEL` and `TEST_EMBED_MODEL` to pin small, fast models, for example `TEST_CHAT_MODEL=qwen2.5-coder:1.5b`.

Codebase indexing in the app needs a model with the `embed` role in `config.yaml`: either an Ollama embedding model or `provider: transformers.js`, which uses the bundled all-MiniLM-L6-v2 and needs no download.

`test:shell` drives the app over the Chrome DevTools Protocol. Set `DESKTOP_EXECUTABLE` to test a packaged build.

## Dependency notes

- In the root workspace, `dompurify` is overridden to `^3.5.1`. `monaco-editor` 0.58 pins `3.4.17`, which `npm audit` reports as vulnerable.
- `node-domexception` is replaced by the local shim in `backend/vendor/node-domexception`, which re-exports the native `DOMException`.
