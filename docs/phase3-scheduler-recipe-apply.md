# Phase 3 slice 3G — Scheduler applies recipe model/MCP/mode (mini-design)

Base: `devel` @ `f96ce7084`. Branch: `feat/scheduler-recipe-apply`
(no merge without Belal).

## Problem

Scheduled/headless runs read a recipe file for its prompt only. Recipe
`model:` / `mode:` / `mcpServers:` / `contextProviders:` were silently
ignored, so a recipe that named a specific model ran on whatever model
happened to be selected, and a recipe expecting MCP tools ran chat-only
with no signal. Silent non-application is the bug; the fix must not
trade it for silent privilege escalation.

## Design

`core/scheduler/recipeApply.ts` resolves a run into a
`ResolvedRunRecipe` (prompt, recipe name, recipe model, mode, MCP list,
context providers) using the real recipe parser
(`core/recipes/parseRecipe.ts` + `buildRecipeLaunchPlan`, so params,
defaults, required checks and inline subrecipe steps behave as in the
GUI) and validates it for unattended execution before any model call.
Both executors validate: the mock executor checks the mode/MCP/context
ceilings (so `--mock` cannot smoke-test a run that would be denied),
the config executor additionally checks against live config.

### Applied

- **Model**: schedule/CLI `--model` > recipe `model:` > selected chat
  model. Matching by title, model id, or case-insensitive title (same
  as GUI recipe launch).
- **Mode `chat`**: chat-only, as before.
- **Mode `plan`**: chat-only plus a read-only planning instruction.
- **`mcpServers: []`**: explicitly no MCP, honoured.
- Legacy prompt-only YAML (`instructions:`/`description:`, no recipe
  metadata) and plain `.md`/`.txt` recipes keep working. JSON recipes
  gain `model`/`mode`/`mcpServers`/`contextProviders` with the same
  validation.

### Denied (fail-closed, distinct errors, run recorded `failed`)

- Named model not configured → fail, **no silent fallback** to the
  selected model. No model named and none selected → fail, no guessing.
- `mode: agent` → denied. Tool use needs approvals; an unattended run
  has no approver and **autonomous permission is never implicit** —
  not from a recipe, not from a schedule. `mode: autonomous` and
  JSON `permissionMode`/`autonomous`/`tools` fields are rejected.
- Non-empty `mcpServers:` → denied for tool execution unattended, after
  per-server checks that distinguish: **untrusted workspace server**
  (never started or trusted on a recipe's say-so; the trust filter's
  refused list is injected into the config executor), unconfigured,
  and disconnected. Recipes naming a server definition
  (`command:`/`url:`) are rejected by the recipe parser.
- Named `contextProviders:` → denied rather than silently dropped
  (unknown providers are reported as unconfigured first).
- Invalid recipe with metadata, missing required param, unresolvable
  named subrecipe → fail closed.

### Audit / visibility

`ScheduleRun` gains `recipeName`, `mode`, `mcpServers`, `recipeDenied`.
The store audit-logs `recipe-applied` (model/mode/MCP) on success and
`recipe-denied` (with reason) on denial. GUI run history shows
recipe/mode/denied. CLI `--json` includes the new fields.

## Deliberately not done

- No unattended tool/MCP execution. That needs a separate security
  decision: an explicit per-schedule opt-in plus a permission policy
  (MCP `readOnlyHint` is advisory, not a boundary). Until then
  agent/MCP recipes must be launched interactively.
- Named subrecipes are not resolved by the scheduler (no catalogue
  lookup); inline steps render, named ones fail closed.
- Context providers are validated but not resolved unattended.

## Tests

`core/scheduler/recipeApply.vitest.ts` (15 tests): model/plan applied +
audit, override precedence, legacy YAML, `mcpServers: []`, and deny
cases — missing model/no fallback, agent, autonomous, untrusted MCP,
unconfigured vs disconnected MCP, connected-but-not-executed MCP,
MCP definition in recipe, context providers, JSON permission fields,
missing required param, no selected model. Existing scheduler suite
unchanged (19 tests).
