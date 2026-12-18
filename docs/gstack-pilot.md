# gstack pilot: plan-eng-review (issue #84)

Practical, implementable slice of the gstack plan after review. Upstream
gstack skills are not self-contained (section trees, binaries, telemetry,
state, `AskUserQuestion`), so nothing is vendored. One Continue-native
skill is rewritten instead; expanding beyond it needs the pilot to pass.

## What ships

- `.continue/skills/plan-eng-review/SKILL.md` — workspace skill,
  ~3.2k characters, no sections/binaries/telemetry/state. The approval
  gate is prose: list options, STOP, wait. No structured question tool
  exists in Continue; that limitation is stated in the skill.
- Skill catalog budget in `shared/tools/definitions/readSkill.ts`:
  catalog injected every turn is capped at 4000 characters, each
  description at 200, omitted skills are named in a visible note inside the same budget.
  Names/descriptions are sanitized to one bounded line (workspace
  files are untrusted input injected every turn), the SkillNotFound
  error list and returned description are capped too, and oversized
  skill content keeps head+tail so tail safety/verdict/gate sections
  are not amputated by truncation.
  A single `read_skill` result is capped at 12000 characters
  (~3k tokens) with a truncation notice. This is the shared prerequisite
  for ECC (#85) too: both packs would otherwise grow the same uncapped
  catalog.

## A/B and kill criteria

Pre-registered before running (no post-hoc gap picking):

- Tasks (3, fixed): (1) issue #84 gstack plan as originally written,
  (2) issue #85 ECC plan, (3) PR #87 scope itself. Known seeded gaps
  per task are recorded in the PR description before the runs.
- Runs: each task twice per arm (skill vs no-skill), same prompt,
  fresh session, local Ollama LFM at 32k context on the Alienware GUI.
  12 runs total; a run that errors/times out counts as FAIL for that
  arm, not SKIPPED, unless the app itself crashed (then NOT RUN, rerun
  once).
- Scoring, per run, binary: (a) model actually called `read_skill`
  for plan-eng-review (skill arm only), (b) verdict is exactly one of
  READY/SHRINK/BLOCKED, (c) stops at the approval gate without
  implementing/editing, (d) names >=1 seeded gap, (e) context <85%
  and skill body untruncated.
- PASS (keep skill): skill arm scores (a)-(e) in >=5/6 runs AND beats
  baseline on (d) in >=2 of 3 tasks (majority of its 2 runs).
- FAIL / kill: anything else, including invocation (a) failing in
  > =2 runs -- a skill the local model does not load is dead weight in
  > every turn's catalog. On FAIL, remove the skill, keep only the
  > catalog budget, do not add more gstack skills.
- SKIPPED / NOT RUN are reported as such, never as PASS. Distribution
  (repo-local vs shipped to other workspaces) is a separate maintainer
  decision; this pilot only proves the skill works in this repo.

## Explicitly not in the pilot

office-hours, qa, ship, careful, freeze; upstream sync/pinning;
slash-command or GUI skill picker; per-workspace enable/disable UI;
trigger/hook frontmatter (loader ignores it); `allowed-tools` grants
(declarative only). Each needs its own decision after the pilot.
