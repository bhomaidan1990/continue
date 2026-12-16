# Agent Workstream: p0-03-skills

> **Parent / orchestration PR:** [#57 — Capability Platform Modernization Plan](https://github.com/bhomaidan1990/continue/pull/57)
>
> **Canonical plan:** `docs/architecture/capability-platform-plan.md` on the parent PR branch.
>
> **Canonical progress tracker:** `docs/architecture/capability-platform-checklist.md` on the parent PR branch.
>
> This file is a scoped handoff brief. The parent PR is the entry point and the checklist in the parent PR is the single progress ledger. Do not create a competing checklist.

## Scope

Extend the existing Skills loader to the verified Agent Skills standard. Audit discovery locations; validate required and supported optional metadata while preserving unknown fields; support progressive disclosure and safe in-directory resource resolution. Never auto-execute scripts or infer permissions from Skill content. Keep Recipes separate.

## Plan mapping

Plan §5 Workstream 2; checklist P0.3

## Dependencies and coordination

Coordinate with P0.2 metadata contract; do not block on unrelated work. If the contract is not merged, isolate any adapter assumptions and document them.

## Acceptance criteria

- [ ] Existing Continue Skills behavior remains compatible; no parallel loader.
- [ ] Supported project/user discovery locations are tested and documented.
- [ ] Frontmatter validation and unknown metadata preservation are tested.
- [ ] Progressive disclosure and resource path traversal protections are tested.
- [ ] No implicit script execution or permission grants; existing Recipe flows remain unchanged.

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

- Agent / owner:
- Current status: NOT STARTED
- Implementation PR/commits:
- Files changed:
- Tests and CI:
- Open risks / decisions:
