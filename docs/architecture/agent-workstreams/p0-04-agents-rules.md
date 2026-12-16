# Agent Workstream: p0-04-rules

> **Parent / orchestration PR:** [#57 — Capability Platform Modernization Plan](https://github.com/bhomaidan1990/continue/pull/57)
>
> **Canonical plan:** `docs/architecture/capability-platform-plan.md` on the parent PR branch.
>
> **Canonical progress tracker:** `docs/architecture/capability-platform-checklist.md` on the parent PR branch.
>
> This file is a scoped handoff brief. The parent PR is the entry point and the checklist in the parent PR is the single progress ledger. Do not create a competing checklist.

## Scope

Extend the existing rule loader to resolve root and nested AGENTS.md/recognized instruction files for the active target file. Support multi-root workspaces, deterministic ancestor-to-descendant scope, sibling isolation, existing Continue formats, and correct cache/watch invalidation. Runtime security remains authoritative.

## Plan mapping

Plan §5 Workstream 3; checklist P0.4

## Dependencies and coordination

Coordinate with P0.2 metadata contract; avoid depending on unrelated Skills implementation.

## Acceptance criteria

- [ ] Root and nested instructions are discovered for a target file.
- [ ] Only applicable ancestor instructions apply; sibling/unrelated rules never leak.
- [ ] Multi-root workspaces remain isolated and precedence is deterministic/documented.
- [ ] Existing Continue rule formats remain compatible.
- [ ] Rename/delete/change invalidation and security-boundary tests pass.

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

- Agent / owner: Muse session 9a4d9ead (takeover after external orchestrator clone blocker; claim 7751684293)
- Current status: IN PROGRESS — implemented, pending CI/review/merge
- Implementation PR/commits: PR #61 (this branch)
- Files changed: core/config/markdown/loadMarkdownRules.ts, loadCodebaseRules.ts, core/config/loadLocalAssistants.ts, core/llm/rules/getSystemMessageWithRules.ts, constants.ts, core/index.d.ts, focused vitest files
- Tests and CI: see PR #61 comments for exact commands/results and CI links
- Open risks / decisions: bare relative target paths carry no workspace-root information; scoped rules resolve them against their known workspace root, legacy unscoped rules match only on the directory's own leading segment. Instruction files are advisory context only: rule policy "off" wins, scoped rules never apply outside their subtree, and tool/file/terminal permission enforcement remains authoritative and unchanged.
