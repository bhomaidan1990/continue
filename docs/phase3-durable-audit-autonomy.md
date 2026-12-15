# Phase 3 slice 3D — Durable audit + autonomy policy (mini-design)

Base: `devel` @ `f96ce7084`. Branch: `feat/durable-audit-autonomy` (draft,
no merge without Belal). Compare:
https://github.com/bhomaidan1990/continue/compare/devel...feat/durable-audit-autonomy?expand=1

## Problem

The permission audit log (PR-D) lived only in redux-persist/localStorage:
capped at 200, auto-approvals only (no asks/denies), clearable from the
GUI, tamperable by anything with webview storage access, and not tied to
the decision it recorded — an auto-approval executed whether or not its
audit entry survived. Subagent approvals also evaluated without the
parent's permission settings, despite the panel claiming inheritance.

## Design

- **Durable store** (`core/audit/durableAuditLog.ts`): append-only JSONL
  at `~/.continue/audit/permission-audit.jsonl`, dir `0700`, file `0600`,
  symlinked path refused. Each append is one `O_APPEND` write + `fsync`
  before success is reported. Entries carry `seq` + `prevHash` + sha256
  `hash` (hash chain); `verify()` detects edits, deletions, and reordering
  inside the retained window. Capped at 5,000 entries / 5 MiB; compaction
  keeps the newest entries via tmp-file + atomic rename + dir fsync, and
  the first retained `prevHash` anchors verification. No clear/delete API
  in core, protocol, or GUI.
- **No secrets**: appends are allowlist-validated (mode/risk/reason/
  outcome enums, tool-name shape, finite timestamp); unknown fields are
  dropped; `argSummary` is re-redacted in core (auth schemes incl. Basic,
  known token formats, credential assignments, long opaque blobs) even
  though the GUI already redacted it. Non-shell tools record argument
  names only. Session ids persist only as a truncated sha256 fingerprint.
  `permission-audit.jsonl` is on the sensitive-path denylist (PR-1.1
  `workspaceFsPolicy` + core index ignores; originally the PR-1.6 tier-1
  list, carried over when PR-1.6 was reverted), so model-initiated tools
  cannot read/rewrite the log as a workspace file.
- **Autonomy gate** (`core/tools/permissions/autonomyPolicy.ts`, pure):
  every decision outcome (auto-approved, ask, denied) is appended via
  `audit/append` before `evaluateToolPolicy` returns. An auto-approval
  (`allowedWithoutPermission` — Smart read, remembered allow, explicit
  per-tool auto, Autonomous, edit-diff review) is effective only after
  the durable append succeeds; on failure it degrades to ask-first with
  reason `audit-unavailable`. Denies and asks never depend on the audit
  store: audit failure cannot weaken a deny. Plan-mode, unknown-tool,
  MCP, base-disabled, remembered-deny, and dynamic-policy outcomes are
  all audited with their final outcome.
- **Fail-closed defaults**: a caller that passes no permission settings
  gets Manual + no Autonomous opt-in (previously tool defaults applied).
  Present-but-invalid persisted mode degrades to Manual (missing stays
  Smart, the fresh-install default); unknown mode in `decidePermission`
  asks (`invalid-mode-ask`) instead of behaving like Smart; invalid base
  policy denies. Autonomous still requires per-session opt-in and never
  bypasses MCP pinning, disabled base policy, or remembered deny.
- **Subagents** now pass the parent's mode/rules/opt-in/session to
  `evaluateToolPolicy`, so inheritance is real and audited.
- **GUI**: Permissions section reads `audit/list` (latest 50, total,
  chain verification status, failure warning); Clear button removed.
  Redux `permissionAuditLog` is a session-only cache and is no longer
  persisted to localStorage.

## Honest limits

- Hash chain is tamper-evidence, not tamper-proofing: a local attacker
  with write access to `~/.continue` can rewrite the file and recompute
  the chain. No remote/append-only sink, no signing key.
- A corrupt/tampered log refuses further appends (auto-approvals ask
  first) until the user manually moves the file aside — deliberate.
- The gate covers GUI/subagent tool evaluation. Headless/scheduler runs
  that execute tools outside `evaluateToolPolicy` are not yet gated or
  audited by this slice.
- Edit tools still bypass dynamic policy evaluation in Smart/Autonomous
  (pre-existing diff-review behavior); they are now audit-gated, but a
  dynamic file-access deny is not consulted on that path.
- Audit append adds an IPC round-trip + fsync per tool call; tail state
  is cached and re-read only when the file size changes externally.

## Tests (light only)

Targeted unit tests only — no full builds/E2E/Ollama/Xvfb/ai-pc/npm ci:
core vitest `durableAuditLog` (chain, tamper/delete/corrupt detection,
forged-append redaction, caps/compaction, symlink refusal, interleaved
instances), `autonomyPolicy` (gate deny paths), `permissionModes`
(invalid mode/policy, sanitize, Basic/token redaction), `sensitivePaths`;
gui vitest `evaluateToolPolicies` (audit-failure downgrade for Smart and
Autonomous, remembered-deny audited + stays denied, plan/unknown deny
audited, missing settings fail closed, asks audited) plus existing
`streamResponse`/`streamResponse_toolCalls` suites updated for
ask-auditing. GUI click-through of the Permissions audit view remains for
the E2E gate.
