# Agent Workstream: p0-04-rules

Parent orchestration: [PR #57 — Capability Platform Modernization Plan](https://github.com/bhomaidan1990/continue/pull/57). Read the plan and use its separate checklist as the single progress ledger.

## Scope

Extend the existing rule loader to resolve root and nested AGENTS.md/recognized instruction files for the active target file. Support multi-root workspaces, deterministic ancestor-to-descendant scope, sibling isolation, existing Continue formats, and correct cache/watch invalidation. Runtime security remains authoritative.

## Plan mapping

Plan §5 Workstream 3; checklist P0.4

## Dependencies

Coordinate with P0.2 metadata contract; independent of Skills implementation.

## Acceptance criteria

- [ ] Root and nested instructions are discovered for a target file.
- [ ] Only applicable ancestor instructions apply; sibling/unrelated rules never leak.
- [ ] Multi-root workspaces remain isolated and precedence is deterministic/documented.
- [ ] Existing Continue rule formats remain compatible.
- [ ] Rename/delete/change invalidation and security-boundary tests pass.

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

- Owner: Muse session 9a4d9ead (claim 7751684293)
- Status: IN PROGRESS — implemented, pending CI/review/merge
- Implementation commits: PR #61 (this branch)
- Files: loadMarkdownRules.ts, loadCodebaseRules.ts, loadLocalAssistants.ts, getSystemMessageWithRules.ts, constants.ts, index.d.ts, focused tests
- Tests / CI: see PR #61 comments
- Open risks: bare relative paths have no root info (see p0-04-agents-rules.md); instructions cannot override runtime security — policy/permissions remain authoritative.
