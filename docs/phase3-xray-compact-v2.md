# Phase 3 slice 3C — Context X-Ray + compaction v2 (mini-design)

Base: `devel` @ `b8babc1d4`. Branch: `feat/xray-compact-v2` (draft, no merge
without Belal). Compare:
https://github.com/bhomaidan1990/continue/compare/devel...feat/xray-compact-v2?expand=1

## Context (PR-C gate, REPORT-CH-GATE.md)

Engine protocol already PASS: exact token accounting (categories sum ==
totalTokens), old tool-output summarization (recent 4 verbatim, originals
untouched), manual `/compact` summary persisted with trigger/covered count,
originals preserved (reversible), chat continues from summary.
Unconfirmed: GUI X-Ray dialog, GUI auto-compact, GUI `/compact`. CDP root
cause: submit via `[data-testid="submit-input-button"]`, not Enter
(E2E-FUNCTIONAL-PLAN.md §3).

## Audit findings fixed in this slice

1. **Submit-button stale closure** — `InputToolbar` is `memo()`-wrapped with a
   comparator that ignored `onEnter`/`onAddContextItem`/`onImageFileSelected`/
   `onClick`. `createEditorConfig` recreates `onEnter` every render capturing
   fresh `props.onEnter`/`isInEdit`/`codeToEdit`, so the submit button could
   invoke a stale closure (Enter key path bypasses the toolbar, which fits the
   "button vs Enter" flake asymmetry). Comparator now compares callbacks too
   (`inputToolbarPropsEqual.ts`, unit-tested). Submit button also gets
   explicit `type="button"`.
2. **Threshold input untypable** — X-Ray threshold `<input type=number>` was
   controlled directly by the clamped setting: typing `5` (for 50) instantly
   rewrote the value to 50, next keystroke `500` → clamped 95. Now local text
   state, commit on blur/Enter, clamped 50–95, invalid input reverts
   (`parseAutoCompactThresholdInput`, unit-tested). Default stays 80.
3. **Silent compaction failure** — core `conversation/compact` swallowed
   errors and returned `undefined`; GUI `useCompactConversation` ignored the
   result and reloaded anyway, so `/compact`/Compact-now could silently do
   nothing. Core now rethrows (protocol surfaces `status:"error"`), GUI checks
   the result (`assertCompactRequestSucceeded`) before reloading, and
   `compactCurrentHistory` already did. Empty/whitespace model summary is now
   rejected in `compactConversation` instead of persisting a summary that
   `constructMessages` treats as absent while the card shows empty.
4. **Dialog/meter wiring** — Compact-now / Start-new-session were clickable
   `<span>`s with no testids and left the dialog open over the summary/loading
   state. Now real `<button type="button">`s with
   `data-testid="context-xray-compact-now"` / `context-xray-new-session`,
   dialog closes on click, disabled while a compaction is loading. Meter gets
   `data-testid="context-xray-button"`, `tabIndex=0`, Enter/Space opens the
   dialog. Warning colour now uses the configured auto-compact threshold
   (default 80) instead of hard-coded 80, and only when auto-compact enabled.
5. **Stale breakdown after revert** — `deleteCompaction` kept the old
   `contextPercentage`/`contextBreakdown`, so X-Ray/auto-compact decisions
   used pre-revert numbers. It now clears both (next send recompiles), same
   as deleteMessage/newSession already did.

## Preserved invariants (unit-tested, unchanged behaviour)

- Categories sum exactly to `totalTokens`; percentage = total/available.
- Auto-compact default enabled @ 80%, clamp 50–95, no re-compact without
  ≥4 messages since summary, previous-request percentage trigger.
- Tool-output summarization: only older outputs, recent 4 verbatim, request
  copy only, history originals untouched.
- Reversible summary: originals kept/dimmed, delete summary reverts.
- User-defined `/compact` prompt wins over built-in.

## Tests (light only)

Targeted unit tests only — no full builds/E2E/Ollama/Xvfb/ai-pc/npm ci:
core jest `contextAccounting`, `compactionPolicy`, `conversationCompaction`
(new); gui vitest `format`, `compactBeforeSend`, `inputToolbarPropsEqual`
(new). GUI click-through (dialog screenshot, auto-compact, /compact via
submit button) remains for the E2E gate per E2E-FUNCTIONAL-PLAN §3.
