# Agent Workstream: p0-05-mcp-adapter

> **Parent / orchestration PR:** [#57 — Capability Platform Modernization Plan](https://github.com/bhomaidan1990/continue/pull/57)
>
> **Canonical plan:** `docs/architecture/capability-platform-plan.md` on the parent PR branch.
>
> **Canonical progress tracker:** `docs/architecture/capability-platform-checklist.md` on the parent PR branch.
>
> This file is a scoped handoff brief. The parent PR is the entry point and the checklist in the parent PR is the single progress ledger. Do not create a competing checklist.

## Scope

Audit and introduce/clarify a narrow adapter around the existing MCP client. Preserve fingerprinting, workspace trust, disabled-server persistence, OAuth/token refresh, secret resolution, supported config formats, and lifecycle. Evaluate SDK migration separately; no wholesale rewrite or speculative dependency upgrade.

## Plan mapping

Plan §5 Workstream 4 (adapter/audit portion); checklist P0.5

## Dependencies and coordination

Coordinate with P0.2 metadata discovery contract where relevant. Keep adapter change independent from feature expansion.

## Acceptance criteria

- [ ] Document supported protocol primitives, transports, negotiation, config formats, and SDK constraints.
- [ ] Existing MCP implementation remains behind a narrow adapter; behavior remains compatible.
- [ ] Trust, fingerprint, disabled state, OAuth, secret resolution, and lifecycle regressions are covered.
- [ ] SDK v2 migration has an evidence-backed decision and is not bundled speculatively.
- [ ] No secrets in logs; no weakening of existing trust/authorization.

## Required agent workflow

1. Read the parent plan and checklist from PR #57 before coding. Re-read the current `devel` branch and inspect existing implementation; this handoff is not proof of current behavior.
2. Work only on this workstream. Do not silently expand scope into another child PR.
3. Before implementation, post a short plan in this PR: files/subsystems to change, risks, compatibility assumptions, and exact tests to run.
4. Preserve existing behavior and security invariants. No speculative dependency upgrades, forced audit fixes, broad lockfile regeneration, unrelated formatting, or sweeping refactors.
5. Keep commits focused. Run relevant local checks before pushing; report exact commands/results and link CI runs. Never claim an unobserved check passed.
6. Update the parent checklist in the same implementation PR (or provide a precise patch for the parent orchestrator if branch topology prevents a clean edit). Update only the mapped item(s), use the documented status vocabulary, and include PR, commit, files, tests/CI, and notes. Partial work stays IN PROGRESS; do not mark COMPLETE until all acceptance criteria and required CI are satisfied.
7. Do not mark the checklist complete merely because this draft exists. This PR starts as an unimplemented handoff.
8. Coordinate shared contract changes with dependent agents in PR comments. Avoid editing another workstream's owned files unless agreed.
9. Keep this PR in draft until implementation and required checks are complete; do not merge it yourself unless explicitly authorized.

## Ownership boundary

- This PR owns only the scope described above.
- Shared architecture decisions belong in the parent plan/PR discussion.
- Progress status belongs in the parent checklist.
- If the repository contradicts the plan, document the discrepancy and propose a decision before broadening scope.

## Implementation record

- Agent / owner: sole P0.5 owner (claim 7749650953)
- Current status: IN PROGRESS — implementation in this PR, awaiting
  review/CI; checklist P0.5 stays IN PROGRESS until merged.
- Implementation PR/commits: #62 (this PR)
- Files changed: `core/context/mcp/mcpAdapter.ts` (new contract),
  `core/context/mcp/mcpAdapter.vitest.ts` (contract tests),
  `core/context/mcp/ADAPTER.md` (audit + SDK v2 decision),
  `MCPConnection.ts` (implements adapter, SDK client private),
  `MCPManagerSingleton.ts` (adapter-typed access, client-free
  statuses), `core/tools/callTool.ts`,
  `core/commands/slash/mcpSlashCommand.ts`,
  `core/config/profile/doLoadConfig.ts`, and test-mock updates in
  `MCPConnection.vitest.ts`, `MCPManagerSingleton.vitest.ts`,
  `mcpEcho.vitest.ts`, `core/tools/callTool.mcp.vitest.ts`.
- Tests and CI: see PR description for exact commands/results.
- Open risks / decisions: SDK v2 migration deferred to a dedicated
  PR (decision + evidence in `core/context/mcp/ADAPTER.md`);
  pagination/notifications/OAuth-refresh gaps handed to #63.
  Checklist patch for the #57 orchestrator: mark every P0.5 item
  `[~] IN PROGRESS` with PR #62 and this record as evidence; do not
  mark COMPLETE before merge + green required CI.
