# Agent Workstream: p0-02-registry

> **Parent / orchestration PR:** [#57 — Capability Platform Modernization Plan](https://github.com/bhomaidan1990/continue/pull/57)
>
> **Canonical plan:** `docs/architecture/capability-platform-plan.md` on the parent PR branch.
>
> **Canonical progress tracker:** `docs/architecture/capability-platform-checklist.md` on the parent PR branch.
>
> This file is a scoped handoff brief. The parent PR is the entry point and the checklist in the parent PR is the single progress ledger. Do not create a competing checklist.

## Scope

Implement the smallest shared metadata/discovery foundation needed across existing capabilities: stable identity, kind, source/provenance, scope, status, validation, collision handling, discovery/list/filter, and invalidation. Extend existing registries/loaders where possible; do not impose a universal execution abstraction or duplicate the tool registry.

## Plan mapping

Plan §3.1 and §5 Workstream 1; checklist P0.2

## Dependencies and coordination

Coordinate with P0.1 audit findings. Keep the contract minimal and compatible with existing subsystem types.

## Acceptance criteria

- [ ] Typed metadata contract with stable IDs, kinds, source, scope, provenance, and state.
- [ ] Deterministic collision/precedence behavior with actionable diagnostics.
- [ ] Discovery APIs and invalidation implemented only where existing systems lack them.
- [ ] Focused unit/contract tests for valid, invalid, duplicate, scope, and invalidation cases.
- [ ] No new execution framework, authorization framework, or broad dependency changes.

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

- Agent / owner: Muse session 03b2881f (sole stream claimed; claim comment 7750136791)
- Current status: IN PROGRESS — implementation complete in draft, pending CI/review/merge (not DONE until merged)
- Implementation PR/commits: #59, 7955d1c85 + this record commit
- Files changed: core/capabilities/{types,registry,adapters,index}.ts, capabilities.vitest.ts, README.md
- Tests and CI: vitest capabilities 22/22 PASS; core tsc --noEmit PASS; CI pending on push
- Open risks / decisions: consumers (P0.3-P0.7) must wire loaders/watchers to invalidate/replace; contract is metadata-only, grants no trust/permission
