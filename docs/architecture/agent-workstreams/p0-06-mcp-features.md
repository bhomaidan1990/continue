# Agent Workstream: p0-06-mcp-features

> **Parent / orchestration PR:** [#57 — Capability Platform Modernization Plan](https://github.com/bhomaidan1990/continue/pull/57)
>
> **Canonical plan:** `docs/architecture/capability-platform-plan.md` on the parent PR branch.
>
> **Canonical progress tracker:** `docs/architecture/capability-platform-checklist.md` on the parent PR branch.
>
> This file is a scoped handoff brief. The parent PR is the entry point and the checklist in the parent PR is the single progress ledger. Do not create a competing checklist.

## Scope

Based on the existing MCP client/adapter, add only applicable and correctly negotiated protocol primitives/transports. Improve capability negotiation, trust invalidation, redaction, lifecycle and security tests. Do not advertise unsupported features; all tool invocations continue through Continue's current permission path.

## Plan mapping

Plan §5 Workstream 4 (feature portion); checklist P0.6

## Dependencies and coordination

Depends on P0.5 adapter/audit decisions. Start with test inventory and independent test scaffolding; land behavior changes after the adapter contract is agreed/merged.

## Acceptance criteria

- [ ] Capabilities advertised only when implemented and negotiated.
- [ ] Each added protocol primitive/transport has focused protocol/integration tests.
- [ ] Changed server definitions invalidate trust/approval as intended.
- [ ] Secrets/tokens are not logged; existing OAuth and lifecycle behavior remains intact.
- [ ] MCP tool calls cannot bypass Continue's existing authorization path.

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

- Agent / owner: Muse (takeover authorized by Belal after P0.5 merged;
  sole writer of `MCPConnection.ts` feature changes)
- Current status: IN PROGRESS (implementation complete locally; CI +
  review gate pending)
- Implementation PR/commits: PR #63, rebased onto `devel@136f14f60`
- Files changed: `core/context/mcp/{MCPConnection,MCPOauth,mcpAdapter,
mcpPagination}.ts`, `FEATURES.md`, `ADAPTER.md`, tests
  (`mcpFeatures`, `MCPOauth`, `mcpAdapter`,
  `workspaceTrust.security`), `core/index.d.ts`,
  `core/util/GlobalContext.ts`
- Tests and CI: MCP vitest suite + core `tsc` + prettier locally;
  see PR comments for exact results and CI links
- Open risks / decisions: roots/sampling/elicitation stay
  unadvertised (no secure handler/consent path); `logging/setLevel`
  deferred; GUI wiring for progress/cancel/server-info is follow-up.
  See `core/context/mcp/FEATURES.md`.
