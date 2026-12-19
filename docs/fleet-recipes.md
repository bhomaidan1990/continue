# Fleet recipes

Fleet recipes are reusable worker configurations for common engineering
workflows. A recipe is a YAML file; launching it creates a normal fleet
run, so dependency ordering, resource pools, budgets, capability
profiles, typed results, events, journal, checkpoints and recovery all
behave exactly as they do for delegate. There is no second execution
runtime and no workflow language.

This is separate from chat recipes (`~/.continue/recipes`), which drive
a single chat session. Fleet recipes drive a fleet of workers.

## Locations

- Built-in: `code-review` (architecture, security and test reviewers in
  parallel, then synthesis), inspectable and launchable in the GUI.
- Global: `~/.continue/fleet-recipes/*.yaml`
- Workspace: `<workspace>/.continue/fleet-recipes/*.yaml`

Discovery only reads files. Workspace recipes are untrusted content:
they launch only from the explicit Launch confirmation in the Fleet
panel, which shows every task profile, external resource grant and
budget first. Nothing auto-runs, and no model tool can launch a recipe.

## Example

```yaml
version: 1
name: code-review
description: Parallel review plus synthesis
inputs:
  - name: target
    required: true
    description: What to review
budget:
  maxSteps: 40
tasks:
  - id: architecture
    title: Architecture review
    profile: reviewer
    prompt: Review the architecture of {{target}} with file evidence.
    budget: { maxSteps: 12 }
    expectedResult: completed
  - id: security
    title: Security review
    profile: reviewer
    prompt: Review {{target}} for security problems with file evidence.
    expectedResult: completed
  - id: synthesis
    title: Synthesis
    profile: researcher
    dependsOn: [architecture, security]
    prompt: Combine the prerequisite reports for {{target}}.
```

## Fields

- `version`: must be `1`. Recipes are versioned files; keep them in git.
- `name`: lowercase identifier, unique per source. Workspace recipes
  shadow global ones, which shadow built-ins, for sub-recipe lookup.
- `inputs`: named parameters with optional `default` and `required`.
  `{{name}}` placeholders in task prompts are substituted at launch;
  missing required inputs are rejected before anything is queued.
- `budget`: run-level execution budget (`maxSteps`, `maxToolCalls`,
  `maxInputTokens`, `maxOutputTokens`, `maxDurationMs`), enforced
  across all workers. Cost budgets are rejected because no provider
  reports cost.
- `tasks`: up to 32 after sub-recipe expansion. Each task has an `id`
  and either a `prompt` template or a `recipe` reference to another
  fleet recipe (expanded in place with namespaced ids, cycle-checked,
  depth-capped at 3; `inputs` passes values into the sub-recipe).
- Task options: `profile` (researcher, reviewer, implementer, tester,
  integrator), `capabilities` (must fit the profile, escalation is
  rejected), `model` or `provider` preference, `tools`, `files`,
  `directories`, `externalResources` (explicit grants only),
  `dependsOn`, `onDependencyFailure` (`cancel` by default, or `run`),
  `priority`, `resourceKind` (`local-gpu`, `remote-gpu`, `cloud`,
  `cpu`; a mismatch with the resolved model pool fails closed),
  per-task `budget`, and `expectedResult` (`completed`, `blocked` or
  `failed`; a different typed result status fails the worker).

Dependent tasks receive the prerequisite workers' reports in their
prompt. A failed prerequisite cancels dependents unless the task sets
`onDependencyFailure: run`.

Every run records its recipe name, version, source, path and file hash
for provenance, including after an app restart.
