# Agent Workstream: p0-03-skills

Parent orchestration: [PR #57 — Capability Platform Modernization Plan](https://github.com/bhomaidan1990/continue/pull/57). Read the plan and use its separate checklist as the single progress ledger.

## Scope

Extend the existing Skills loader to the verified Agent Skills standard. Audit discovery locations; validate required/supported optional metadata while preserving unknown fields; support progressive disclosure and safe in-directory resource resolution. Never auto-execute scripts or infer permissions from Skill content. Keep Recipes separate.

## Plan mapping

Plan §5 Workstream 2; checklist P0.3

## Dependencies

Coordinate with P0.2 metadata contract; isolate/document assumptions if it is not merged yet.

## Acceptance criteria

- [ ] Existing Continue Skills behavior remains compatible; no parallel loader.
- [ ] Supported project/user discovery locations are tested and documented.
- [ ] Frontmatter validation and unknown metadata preservation are tested.
- [ ] Progressive disclosure and resource traversal protections are tested.
- [ ] No implicit script execution or permission grants; Recipe flows unchanged.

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

- Owner: P0.3 sole owner (claim 7750544244; P0.2 released 7750539838)
- Status: IN PROGRESS (implementation pushed to draft PR #60; not merged, CI pending at push time)
- Implementation commits: see PR #60 head
- Files: `core/config/markdown/loadMarkdownSkills.ts` (+ `.vitest.ts`), `core/index.d.ts` (`Skill`), `core/tools/definitions/readSkill.ts`, `core/tools/implementations/readSkill.ts`
- Tests / CI: focused vitest `config/markdown/loadMarkdownSkills.vitest.ts` 33/33; `config/markdown/` + `recipes/` 58/58; `tsc --project core/tsconfig.json --noEmit` PASS; Prettier check on changed files PASS. Full core suite / GUI / packaged build NOT RUN.
- Behavior: discovery workspace `.continue/skills` > `.agents/skills` > `.claude/skills`, then user `~/.continue/skills` > `~/.agents/skills` > `~/.claude/skills`; first name wins, duplicates reported. Spec frontmatter validation (name pattern/length/dir match, description <=1024, compatibility <=500, license/metadata/allowed-tools typed); unknown frontmatter preserved in `Skill.frontmatter`. Progressive disclosure via `includeContent:false` (readSkill definition advertises metadata only); readSkill lists skill-relative resources and reads one on demand via optional `resourcePath` through `readSkillResource` (no absolute URIs, no read-file bypass). Resources listed recursively (nested SKILL.md is a resource), symlinks never followed/listed; `resolveSkillResourceUri`/`readSkillResource` reject traversal/absolute/scheme paths. `allowed-tools` is declarative only, grants nothing; scripts never executed; Recipes untouched/separate.
- Open risks / adapter note: P0.2 contract (#59) was not available at implementation time (brief only), so no registry types were invented; #59 should adapt `Skill` values from this loader. Checklist patch for parent #57: mark P0.3 items IN PROGRESS with this evidence; COMPLETE only after CI green + merge.
- Compatibility note: skills whose `name` is not spec-valid (uppercase/spaces) or does not match their directory name are now rejected with an actionable error instead of loading.
