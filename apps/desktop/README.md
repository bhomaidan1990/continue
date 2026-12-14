# Continue Desktop

A standalone Electron editor built on the Continue core and GUI. It works with local Ollama models and your own API keys, and does not need VS Code.

## Architecture

- **Main process** (`src/main/main.ts`): opens the workspace, owns the windows and routes messages.
- **Engine** (`out/engine.cjs`): the Continue core bundled with esbuild. Main spawns it with `ELECTRON_RUN_AS_NODE=1`. They exchange JSON lines terminated by `\r\n` over stdio. The engine answers the GUI's IDE requests (`ReverseMessageIde`) and handles `applyToFile`, `acceptDiff` and `rejectDiff`.
- **Workbench** (`src/workbench`): the main window with the explorer, the Monaco editor and the diff review bar. Preload: `workbench-preload.cjs`.
- **Chat GUI** (`gui/dist`, copied to `out/gui`): a `WebContentsView` placed over the workbench's chat slot. Preload: `preload.cjs`. The dark theme CSS from `src/main/theme.ts` is injected on load.

Both windows use `contextIsolation` and the Chromium sandbox. The preloads only use `electron` APIs.

## IPC channels

| Channel                          | Direction         | Purpose                                               |
| -------------------------------- | ----------------- | ----------------------------------------------------- |
| `host-info`                      | GUI to main       | Window and workspace details for the GUI              |
| `to-host` / `to-gui`             | GUI and main      | Continue protocol messages, forwarded to the engine   |
| `layout`                         | workbench to main | Position of the chat slot                             |
| `workspace:info`                 | workbench to main | Workspace path, git branch, Ollama model count        |
| `fs:list`, `fs:read`, `fs:write` | workbench to main | File access inside the workspace (see below)          |
| `diff:settle`                    | workbench to main | Accept or reject a diff (`acceptDiff` / `rejectDiff`) |
| `open-file`                      | main to workbench | Open a file in the editor (`showFile`)                |
| `apply-state`                    | main to workbench | Apply progress from the engine (`updateApplyState`)   |

The `fs:*` handlers resolve symlinks on both the workspace and the target. They reject paths outside the workspace and anything inside `.git` or `node_modules`. `openUrl` only opens `http:`, `https:` and `mailto:` links.

## Build and run

Requires Node.js 24.24.0 (see `.nvmrc`). From the repository root, build the shared packages, core and gui first (see the root `README.md`), then:

```bash
cd apps/desktop
npm ci
npm run build
npm start -- /path/to/workspace
```

Without a workspace argument, a folder picker opens.

## Package

```bash
npm run dist
```

This writes an AppImage and a deb to `dist/`. Local builds carry the version in `package.json` (`0.0.1`). The release workflow stamps the computed `desktop-v*` version with `npm version` before packaging.

## Tests

```bash
npm run test:engine
xvfb-run -a npm run test:shell
```

`test:shell` drives the app over the Chrome DevTools Protocol. Set `DESKTOP_EXECUTABLE` to test a packaged build.

## Dependency notes

- `dompurify` is overridden to `^3.5.1`. `monaco-editor` 0.58 pins `3.4.17`, which `npm audit` reports as vulnerable.
- `node-domexception` is replaced by the local shim in `packages/node-domexception-shim`.
