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
  description at 200, omitted skills are counted in a visible note.
  A single `read_skill` result is capped at 12000 characters
  (~3k tokens) with a truncation notice. This is the shared prerequisite
  for ECC (#85) too: both packs would otherwise grow the same uncapped
  catalog.

## A/B and kill criteria

Pilot task: review one real plan (issue #84 itself or the next feature
plan) with a local Ollama model at 32k context, once with the skill and
once without, same prompt.

- PASS: skill run names at least one concrete gap the baseline missed,
  stops at the approval gate instead of implementing, and context stays
  under 85% with no truncation of the skill body.
- FAIL / kill: no added gap found, gate ignored, or context exceeded.
  On FAIL, remove the skill and keep only the catalog budget; do not
  add more gstack skills.
- SKIPPED / NOT RUN are reported as such, never as PASS.

## Explicitly not in the pilot

office-hours, qa, ship, careful, freeze; upstream sync/pinning;
slash-command or GUI skill picker; per-workspace enable/disable UI;
trigger/hook frontmatter (loader ignores it); `allowed-tools` grants
(declarative only). Each needs its own decision after the pilot.
