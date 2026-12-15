# Phase 3 slice 3E — Shell UI + recipe launch (mini-design)

Base: `devel` @ `f96ce7084`. Branch: `feat/shell-ui-recipe-launch`
(draft, no merge without Belal). Compare:
https://github.com/bhomaidan1990/continue/compare/devel...feat/shell-ui-recipe-launch?expand=1

## Context

`processExecution` (ADR-02 / PR-1.2, `apps/desktop/src/security/processExecution.ts`)
is the sole desktop entry point for agent-initiated processes: argv with
`shell: false`, raw shell as a separate never-auto-approved permission
class, env allowlist, timeout/output caps, workspace-confined cwd,
process-tree kill, metadata-only audit. Until now it had no user-facing
surface: the workbench had no terminal panel, and recipe launch existed
only as a GUI prompt flow (`gui/src/components/Recipes/launchRecipe.ts`)
plus the headless `run --recipe` CLI (`core/scheduler/cli.ts`), neither
reachable from the desktop shell. Known gap carried in: scheduler/recipe
runs did not apply recipe model/MCP/mode through a bounded process path.

## What this slice adds

1. **`ShellRunManager`** (`apps/desktop/src/main/shellService.ts`,
   Electron-free, unit-tested). The only caller-facing service for the
   panel and recipe launch; every spawn goes through
   `executeArgv`/`executeRawShell`. Main injects the native confirmation
   dialog, the headless-engine launch command, and audit logging.
2. **Terminal panel** in the workbench (bottom row, Ctrl+`, palette,
   View menu, topbar button; `data-testid="shell-panel"` etc.) with
   three modes: argv (default), raw shell, recipe. Run/Cancel, status
   line (exit/killed, duration, truncation), capped output rendered as
   text. IPC: `shell:runArgv`, `shell:runRawShell`,
   `shell:launchRecipe`, `shell:cancel`, `shell:started` (runId for
   Cancel). Only the workbench preload exposes these.
3. **Recipe launch** as argv execution of the headless engine:
   `engine.cjs run --recipe <path> --workspace <root> --json
   [--model m] [--param k=v ...]`, same caps/cancel/audit as the panel.

## Trust rules (deny-tested)

- **Argv default.** Panel input is split by a quote-aware tokenizer
  (`shellPanelInput.ts`) that is not a shell: no expansion, globbing,
  pipes or substitution; `; | && $(...) *` are literal argument text,
  spawned with `shell: false`.
- **Raw shell only on explicit grant, never auto-approved.** The
  renderer cannot supply a grant: any request carrying
  `permission`/`grant`/`grantedBy`/`autoApprove`/`remember`/`env`/
  `envGrantNames`/`shell`/`allowWorkspaceExecutable` is denied
  (`FORBIDDEN_FIELD`), not ignored. The sole `RawShellPermission` is
  minted inside `ShellRunManager` after main's native dialog — exact
  command + cwd shown, Cancel is the default — approves that one run.
  Grants are never cached: an identical second command re-confirms.
  No confirmation channel, a decline, or a dialog error all deny
  (`RAW_SHELL_NOT_GRANTED`). This matches the service rule that
  remembered rules/autonomous mode can never satisfy raw shell.
- **Recipe path confinement.** The recipe must realpath-resolve to a
  `.yaml`/`.yml` file inside `<workspace>/.continue/recipes/` or the
  global recipes dir (`$CONTINUE_GLOBAL_DIR/recipes` or
  `~/.continue/recipes`); workspace-root files, `../` escapes and
  symlinks pointing outside are denied (`RECIPE_PATH_NOT_ALLOWED`).
  Param names are `[A-Za-z0-9_-]+`; params/model travel as argv
  entries, never string-interpolated. No configured recipe command =
  denied, never a shell fallback.
- **Bounds.** Panel caps are tighter than the service ceilings:
  timeout default 60 s / max 300 s, output default 256 KiB / max
  1 MiB per stream (truncation flagged in result + UI), ≤64 args,
  ≤4 concurrent runs. CWD is confined to the active workspace
  (relative resolved, absolute/symlink escapes denied by the service).
  Workspace-local executables stay denied by the service
  (`allowWorkspaceExecutable` is never set). Child env is the service
  allowlist — provider secrets are never inherited; the recipe child
  additionally gets only main-injected `ELECTRON_RUN_AS_NODE` and
  `OLLAMA_HOST` (names audited, values never).
- **Cancel.** Each run gets an id (`shell:started`); Cancel aborts via
  `AbortSignal` into the service's process-tree kill. Unknown/finished
  ids are no-ops. Window close cancels all panel runs.

## Tests (light only)

`apps/desktop/test/shellService.test.ts` (`npm run test:shell-service`,
node type-stripping, no build/Electron/Ollama): argv metacharacters
inert + cwd escape denied; forbidden grant/env fields denied in both
modes; raw shell denied with no channel / decline / dialog throw, and
grant not remembered across identical runs; caps clamped + truncation
reported; cancel kills, unknown id no-op; concurrency cap; recipe argv
shape (params inert), global dir allowed; recipe escapes denied
(outside, workspace root, `../`, missing, wrong extension, symlink,
bad param name, unconfigured); tokenizer/params parsing.

NOT RUN (per slice constraints): full builds, E2E, Ollama, Xvfb,
ai-pc, native `npm ci`, GUI click-through of the panel/dialog, a real
recipe run against a model, Windows raw-shell (`cmd.exe`) path.

## Gaps / follow-ups

- Recipe child receives no provider secrets by design, so cloud-model
  recipes launched from the panel fail auth until a secret-grant path
  (explicit, audited by name, from SecretStore) is designed. Local/
  Ollama recipes are unaffected. Recipe model is passed through;
  MCP/mode application remains the headless runner's existing
  behaviour, unchanged here.
- Panel is run-to-completion, not a PTY: no stdin, no streaming
  output, no interactive programs. Streaming would need a chunked
  variant of the service result; caps/cancel semantics should carry
  over unchanged.
- No recipe picker yet: the panel takes a path (relative to workspace
  or absolute global). Listing via the existing `recipes/list`
  protocol is a follow-up.
- Audit events go to main-process stderr (`[shell] {...}`), same as
  other desktop diagnostics; no durable audit store in this slice.
