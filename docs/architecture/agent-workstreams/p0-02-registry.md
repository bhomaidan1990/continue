# Agent Workstream: p0-02-registry

Parent orchestration: [PR #57 — Capability Platform Modernization Plan](https://github.com/bhomaidan1990/continue/pull/57). Read the plan and use its separate checklist as the single progress ledger.

## Scope

Implement the smallest shared metadata/discovery foundation: stable identity, kind, source/provenance, scope, status, validation, collision handling, discovery/list/filter, and invalidation. Extend existing registries/loaders where possible; do not impose a universal execution abstraction or duplicate the tool registry.

## Plan mapping

Plan §3.1 and §5 Workstream 1; checklist P0.2

## Dependencies

Coordinate with P0.1 audit findings. Keep the contract minimal and compatible with existing subsystem types.

## Acceptance criteria

- [ ] Typed metadata contract with stable IDs, kinds, source, scope, provenance, and state.
- [ ] Deterministic collision/precedence behavior with actionable diagnostics.
- [ ] Discovery APIs and invalidation only where existing systems lack them.
- [ ] Focused unit/contract tests for valid, invalid, duplicate, scope, and invalidation cases.
- [ ] No new execution or authorization framework; no broad dependency changes.

## Required agent workflow

1. Read the full parent plan/checklist from PR #57 and re-audit current `devel` code before changes.
2. Post a short implementation plan, files, risks, compatibility assumptions, and exact tests in this PR before coding.
3. Work only within this scope; coordinate shared contracts with dependent agents.
4. Preserve backward compatibility and security. No speculative dependency upgrades, forced audit fixes, broad lockfile regeneration, unrelated formatting, or sweeping refactors.
5. Run relevant local checks before pushing; record exact commands/results and CI links. Never claim an unobserved check passed.
6. Update the mapped checklist items in parent PR #57 in the same implementation PR (or provide a precise checklist patch if branch topology prevents direct editing). Record PR, commit, files, tests/CI, and notes. Partial work remains IN PROGRESS.
7. This draft is a handoff shell, not implementation evidence. Do not mark checklist items complete because this PR exists.
8. Keep this PR draft until acceptance criteria and required CI pass.

## Implementation record

- Owner:
- Status: NOT STARTED
- Implementation commits:
- Files:
- Tests / CI:
- Open risks:
