# Phase 3 slice 3F — Subagent parent-Stop cancellation + persisted cards (mini-design)

Base: `devel` @ `f96ce7084`. Branch: `feat/subagents-cancel-persist` (no merge
without Belal). Compare:
https://github.com/bhomaidan1990/continue/compare/devel...feat/subagents-cancel-persist?expand=1

Design adapted from aaif-goose/goose (Apache-2.0) subagents; clean-room TS,
no goose code/branding. Known gaps this slice closes (REPORT-CH-GATE.md):
"F no parent-Stop cancellation / cards not persisted".

## Audit findings (before)

1. **Stop never reached subagents.** GUI Stop (`cancelStream`) only aborted
   the parent LLM stream (`streamAborter`). An in-flight `tools/call` for
   `delegate` in core kept running: child model streams, pending approval
   prompts and inner tools (incl. terminal processes) all survived Stop.
2. **Cards were GUI-memory only.** `SubagentPanel` state vanished on
   restart/reload; a crash mid-run left no trace of what had run.
3. **Raw tool args in card lines.** The `awaiting_approval` event message
   was `JSON.stringify(args)` — file contents / commands landed verbatim
   in live card lines (and would have landed in any persisted card).

## Cancellation tree

- `delegateImpl` creates a per-tree `AbortController`, registers it in an
  in-process registry (`cancelSubagentTrees`, keyed by tree id +
  `parentToolCallId`), and links it to `extras.abortSignal` when the caller
  provides one. Unregistered in a `finally` — finished/cancelled trees
  leave nothing behind (unit-tested via `activeSubagentTreeCount()`).
- GUI Stop now also posts `subagent/cancel` (`cancelStream` thunk); core
  cancels every active tree (this core serves one user), or one tree by
  `parentToolCallId`. This is the only route that can reach an in-flight
  `tools/call`; `abortStream` cannot.
- Each child gets its own controller linked to the tree signal plus its
  timeout (`cancelReason` keeps `parent` vs `timeout` outcomes distinct:
  `cancelled` vs `error`).
- Propagation points, all fail-closed:
  - queued child (parallel cap): checked before model selection — never
    calls the model, never prompts;
  - model stream: signal passed to `streamChat` **and** iteration raced
    against abort, so a provider that ignores the signal or hangs cannot
    keep a stopped child alive (`iterator.return()` is fire-and-forget —
    awaiting it deadlocks behind a pending `next()`);
  - pending approval: raced against abort; Stop denies, and a late GUI
    "Approve" after Stop is discarded — the tool never executes (also
    re-checked after approval resolves). GUI panel resolves orphaned
    prompts denied on `cancelled`/`error` events so nothing hangs;
  - inner tool execution: raced against abort, result discarded, and a
    running terminal process for that tool-call id is killed
    (`killTerminalProcess`). Non-terminal tools that ignore abort may
    finish in the background; their output is dropped and no further
    step/tool starts. This is the honest limit without per-tool abort
    plumbing through `callTool`.
- Exactly one terminal event per child (`done` | `error` | `cancelled`),
  guarded in `runSubagent`; the parent report lists cancelled children as
  `cancelled` with tools used so far.

## Approval inheritance (unchanged, fail-closed)

GUI still evaluates the parent's exact mode/tool policy
(`evaluateToolPolicy`); core fallback still auto-approves only read-only
`allowedWithoutPermission` tools and denies everything else without a
channel. 3F adds: cancelled-before-asking never prompts; cancel during a
prompt denies; approval-channel errors deny (existing). Deny/cancel paths
are unit-tested (deny in Manual, no-channel deny, cancel-during-approval,
late-approval-discarded, cancel-during-tool, queued-never-starts).

## Persisted cards (2.1 patterns, file store)

`core/tools/implementations/subagentCardStore.ts` →
`~/.continue/subagent-cards.json` (never in the workspace), following
PR-2.1 edit-transaction patterns (ADR-03) and the memory-store file
pattern, adapted from SQLite to JSON because cards are display state, not
a settlement ledger (no exactly-once claim needed) and core — not only the
desktop engine — must read/write them where the native SQLite binding is
not reliably loadable:

- **Write-ahead:** `queued` card committed before any child runs; every
  transition recorded via `extras.subagentCardSink` (core injects the
  store; absent in tests/headless = no persistence). Store failures warn,
  never kill the tree.
- **State machine:** explicit transitions; terminal states immutable —
  late events after `done`/`error`/`cancelled` are dropped.
- **Restore reconciliation:** on `subagent/cards`, cards left
  non-terminal by a previous process become `cancelled`
  ("interrupted by restart (not resumed)") — approval/execution never
  resumes across restart, same rule as 2.1 `approved` → re-review. Cards
  owned by a live tree in this process are untouched.
- **Bounds:** 7-day TTL, max 50 cards, max 50 lines/card, 500 chars/line,
  atomic tmp+rename, mode 0600, corrupt file quarantined aside.
- **Redaction:** `awaiting_approval` event message is now
  `redactArgSummary(...)` (arg names only / redacted shell command); the
  approval prompt itself still receives full args. The store additionally
  strips secret-looking tokens from every persisted line.
- GUI: panel restores cards on mount (live events merge over restored),
  `cancelled` label, dismiss clears persisted cards
  (`subagent/cards/clear`). `tools/call` now carries `sessionId` so cards
  are stamped with their chat session.

## 3D audit dependency (explicit)

Slice 3D (`feat/durable-audit-autonomy`, in flight in parallel) owns the
durable permission/audit log. 3F deliberately does **not** invent a second
audit trail:

- 3F reuses 3D-adjacent `redactArgSummary` from
  `core/tools/permissions/permissionModes.ts` for card/event summaries, so
  card lines and audit entries redact identically.
- Subagent approval decisions (approve/deny/cancel) are **not** yet written
  to the durable audit log — that wiring belongs with 3D's audit sink once
  it lands (the decision points are `requestApproval` in `delegate.ts` and
  the panel's `evaluateToolPolicy` path). Until then, persisted cards are
  the only durable record of a subagent run, and they are display state,
  not an audit ledger: do not treat them as tamper-evident.
- If 3D changes `redactArgSummary`'s signature or moves it, 3F's import in
  `delegate.ts` is the single touchpoint. Merge order: either order works;
  rebase whichever lands second.

## Tests (light only, per slice instructions)

- `delegate.vitest.ts` (16) + `subagentCardStore.vitest.ts` (7): PASS.
  New: parent-signal cancel of hanging stream, registry cleanup,
  cancel-during-approval + late-approval discarded, queued-never-starts,
  cancel-during-tool discards result, redacted awaiting line vs full
  approval args, write-ahead + cancelled card survives restart; store:
  restart persistence, restore→cancelled, live-card untouched, terminal
  immutable, corrupt quarantine, TTL/cap, redaction, 0600.
- Core `tsc --noEmit`: only 2 pre-existing errors in
  `config/yaml/loadYaml.ts` (`experimental` on unrolled assistant) from
  stale sibling `node_modules` packages; none in touched files.
- GUI `tsc`: NOT RUN clean — sibling `gui/node_modules/core` symlinks to a
  stale core checkout, so new core APIs (`cancelled`, `subagent/*`,
  `sessionId`) error as unknown alongside pre-existing stale-core errors.
  Needs a real install / ai-pc gate.
- NOT RUN: full builds, E2E, Ollama, Xvfb GUI click-through (Stop button,
  approval prompt, restored cards), ai-pc, native CI.

## Remaining gaps

- Non-terminal inner tools that ignore abort finish in background (output
  discarded); per-tool abort plumbing through `callTool` is future work.
- Approval decisions are written to the 3D durable audit log at merge time
  (`subagent-approved`/`subagent-denied`/`subagent-cancelled`); an approval
  whose audit append fails is downgraded to a fail-closed denial.
- Restored cards show for all sessions (session-stamped, panel requests
  unfiltered); per-session filtering is available in the protocol.
- `subagent/cancel` with no filter cancels all trees in the core —
  correct for single-user Stop, but a future multi-session core should
  scope by session.
