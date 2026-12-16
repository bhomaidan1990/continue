# Agent Workstream: p0-08-integration

Parent orchestration: [PR #57: Capability Platform Modernization Plan](https://github.com/bhomaidan1990/continue/pull/57). See the [implementation checklist](../capability-platform-checklist.md) for final merge and CI evidence.

## Scope

Integration and release-gate workstream. Coordinate and validate Skills, rules, Recipes, MCP, tools, and context/RAG as their focused implementation PRs land. Add end-to-end compatibility/security tests, user documentation, distributable/GUI validation where affected, and verify clean CI/change scope. Do not duplicate implementation already owned by focused PRs.

## Plan mapping

Plan §6 PR sequence and §8; checklist P0.8 plus cross-cutting release gates.

## Dependencies

Reviewed the audit and discovery foundation in [#58](https://github.com/bhomaidan1990/continue/pull/58) and [#59](https://github.com/bhomaidan1990/continue/pull/59). Integrated [Skills](https://github.com/bhomaidan1990/continue/pull/60), [rules](https://github.com/bhomaidan1990/continue/pull/61), [MCP adapter](https://github.com/bhomaidan1990/continue/pull/62), [MCP features](https://github.com/bhomaidan1990/continue/pull/63) and [tool/context discovery](https://github.com/bhomaidan1990/continue/pull/64) through `devel@601dd0ec4`.

## Acceptance criteria

- Load a real workspace, select bounded metadata, read a Skill explicitly and remove a stale entry.
- Verify GUI prompt construction for both native and system tool continuations, then exercise the bundled engine over IPC.
- Confirm [formats, precedence and migration](../../capabilities.md) match the loaders. Keep Recipes explicit, Skill resources read-only and MCP approval separate from invocation.
- Require core, formatting, dependency audit and both desktop package checks before merging. No dependency or lockfile changes in this stream.

## Required agent workflow

1. Read the parent plan and checklist from PR #57 and re-audit current `devel` code.
2. Post an integration/test strategy and list exact prerequisite PRs before implementation.
3. Coordinate with each focused workstream owner; avoid duplicating their changes.
4. Preserve backward compatibility and security invariants. No speculative dependency upgrades, forced audit fixes, broad lockfile regeneration, or unrelated refactoring.
5. Run relevant local checks before pushing; record exact commands/results and CI links. Never claim an unobserved check passed.
6. Update P0.8 and release-gate checklist items in parent PR #57 with verifiable evidence. Partial work remains IN PROGRESS.
7. Keep this PR draft until dependencies, acceptance criteria, and required CI are complete.

## Implementation record

- `core/context/capabilityPlatform.vitest.ts` uses real config, loaders, tools and tokenizer with a controlled MCP snapshot. `core/context/mcp/mcpFeatures.vitest.ts` separately exercises the SDK over an in-memory transport, including same-count list changes, cancellation and output validation across pages.
- `core/config/markdown/agentInstructionDiscovery.vitest.ts` and `gui/src/redux/util/constructMessages.test.ts` exercise actual scoped rules, fallback after deletion, multi-root isolation and file targets across tool turns.
- `apps/desktop/test/engine.test.mjs` checks user Skill discovery and live nested instruction updates against `out/engine.cjs`. Desktop uses a separate read-only view for user Skills; normal file operations retain their existing workspace policy.
- Local runs use a mock chat model and controlled MCP servers. Live embedding indexing requires an installed Ollama embedding model. The desktop workflow packages both platforms and runs the Linux executable against its packaged `resources/app.asar` engine.
