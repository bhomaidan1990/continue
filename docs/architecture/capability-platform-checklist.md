# Capability Platform Implementation Checklist

> **Source of truth for implementation progress.**
>
> Companion plan: [Capability Platform Modernization Plan](./capability-platform-plan.md)
>
> This is the delivery record. Original handoff briefs and PR descriptions are historical. See [Using capabilities](../capabilities.md) for migration examples.

## Instructions for AI agents

1. Read the full plan before selecting work.
2. Re-audit the current target branch; checklist status is not a substitute for inspecting code.
3. Update this file in the same PR that implements the corresponding item.
4. Use only these statuses:
   - `[ ] NOT STARTED` - no implementation has begun.
   - `[~] IN PROGRESS` - work exists but acceptance criteria are not all met.
   - `[x] COMPLETE` - every listed acceptance criterion is met and evidence is recorded.
   - `[!] BLOCKED` - blocked by a documented dependency or decision; explain the blocker.
   - `[-] DEFERRED` - explicitly deferred/rejected with rationale and decision reference.
5. Never mark an item complete because a plan, issue, branch, or draft PR exists. Completion requires merged implementation (unless the project explicitly accepts a different delivery state) and verifiable evidence.
6. For every `IN PROGRESS`, `COMPLETE`, `BLOCKED`, or `DEFERRED` item, record the PR/issue, commit or merge reference, relevant files, tests/CI run, and a short note.
7. Do not delete unchecked items or rewrite history. If scope changes, preserve the original item and add a dated decision/note.
8. Keep this file concise and factual. Do not claim tests passed unless the result was actually observed.
9. If a change spans multiple items, update each item independently; partial completion stays `IN PROGRESS`.
10. Planning-document creation does not count as completion of any implementation item below.

## Status summary

| Area                 | Status                                              | Evidence                                                               |
| -------------------- | --------------------------------------------------- | ---------------------------------------------------------------------- |
| P0 overall           | COMPLETE                                            | See the child PR assignment map for reviewed revisions, merges and CI. |
| P1 plugins           | NOT STARTED / deferred until P0 contracts stabilize | None                                                                   |
| P2 A2A / marketplace | NOT STARTED / deferred                              | None                                                                   |

## P0 - Standards compatibility and coherent discovery

### P0.1 - Architecture audit and specification

- [x] **COMPLETE** - Audit existing Skills, Recipes, Rules, MCP, tools, context/RAG, GUI, CI, and security behavior.
  - Evidence: [PR #58](https://github.com/bhomaidan1990/continue/pull/58), merged as `fff788e1c8804388a74f501305a40befb24dc91e`. Audit records source paths, behavior, formats/configuration, test inventory, trust boundaries, explicit data-flow map, compatibility gaps, migration sequence, and unresolved decisions.
  - Acceptance: current source paths, behavior, formats, configuration, tests, and trust boundaries are documented.
- [x] **COMPLETE** - Produce a compatibility/gap analysis and implementation migration notes.
  - Evidence: audit sections 3, 7, and 8 map gaps to existing subsystems, preserve backward compatibility, state non-goals, and assign migration ownership.
  - Acceptance: every proposed change maps to an existing subsystem or a demonstrated gap; backward compatibility and non-goals are explicit.
- [x] **COMPLETE** - Validate external standards and SDK versions against current authoritative documentation.
  - Evidence: audit section 4 records Agent Skills, AGENTS.md, and MCP/TypeScript SDK references, dated 2026-12-15.
  - Acceptance: standards/version assumptions are checked and dated; uncertain or evolving features are called out.
- [x] **COMPLETE** - Confirm audit-only PR contains no runtime implementation or unrelated changes.
  - Evidence: merged PR #58 changed exactly two documentation files (308 additions, 0 deletions); no runtime code, dependencies, generated artifacts, or lockfiles. Formatting and Dependency security audit passed on head `80dc951b2a17920400cbea272ac482b2ebb00af2` in [run 49658731991](https://github.com/bhomaidan1990/continue/actions/runs/49658731991). Core checks subsequently completed successfully in the same run; all three CI jobs passed.
  - Acceptance: PR diff is documentation-only and review confirms scope.

**Evidence / notes**

- PR: [#58](https://github.com/bhomaidan1990/continue/pull/58) - merged.
- GitHub records `fff788e1c8804388a74f501305a40befb24dc91e` as the delivery commit. The subsequent Git merge `0a916bbc4` includes reviewed head `80dc951b2a17920400cbea272ac482b2ebb00af2` with an identical resulting tree.
- Files: `docs/architecture/agent-workstreams/p0-01-audit.md`; `docs/architecture/capability-platform-audit.md`.
- Tests / CI: no runtime tests run (documentation-only). Formatting PASS, Core checks PASS, and Dependency security audit PASS in [run 49658731991](https://github.com/bhomaidan1990/continue/actions/runs/49658731991). Core checks completed successfully after the merge.
- Notes: P0.1 is COMPLETE. The merge preceded Core-check completion by explicit project-owner instruction; the same workflow subsequently finished with all three jobs passing.

### P0.2 - Lightweight capability metadata and discovery contracts

- [x] **COMPLETE** - Define stable capability identity, kind, source, scope, provenance, and status metadata.
  - Acceptance: typed contract is documented and validated; no universal execution abstraction is imposed.
- [x] **COMPLETE** - Implement or extend discovery/list/filter/validation APIs where needed.
  - Acceptance: existing registries/loaders remain the source of truth where sufficient; duplicate registries are avoided.
- [x] **COMPLETE** - Define deterministic collision and precedence behavior.
  - Acceptance: duplicates are surfaced and resolution is deterministic and tested.
- [x] **COMPLETE** - Add cache invalidation for relevant file/config/server changes.
  - Acceptance: stale capabilities are not retained after supported change events.
- [x] **COMPLETE** - Add unit and contract tests.
  - Acceptance: positive, invalid, duplicate, scope, and invalidation cases are covered.

**Evidence / notes**

- PR: #59 MERGED, merge commit 6929a80b79cdafff35459448725405c041b4cc70
- Commit: squashed 4bd8c3f79 + 8964dc317 (tree identical to 66e64cb01)
- Files: core/capabilities/{types,registry,adapters,index}.ts, capabilities.vitest.ts, README.md
- Tests / CI: capabilities 25/25, core tsc PASS; CI on 8964dc317 all PASS (Formatting/Core/Audit/Version/Package linux+windows, release skipped)
- Follow-up: `5636fc367` connected the P0.7 consumer, corrected Skill provenance, separated inline and scoped identities, preserved tool schemas and fixed effective-only invalidation. Both discovery suites run in CI.

### P0.3 - Agent Skills compatibility

- [x] **COMPLETE** - Extend the existing Skills loader to the verified Agent Skills specification.
  - Acceptance: existing Continue Skills behavior remains compatible; no parallel loader is introduced.
- [x] **COMPLETE** - Implement and test agreed project/user discovery locations.
  - Acceptance: supported locations are documented and deterministic; unsupported locations are not implied.
- [x] **COMPLETE** - Validate required and supported optional frontmatter while preserving unknown metadata.
  - Acceptance: malformed metadata reports actionable errors; valid metadata round-trips/preserves fields.
- [x] **COMPLETE** - Implement progressive disclosure and safe resource resolution.
  - Acceptance: resource paths cannot escape the Skill directory; content loads on demand.
- [x] **COMPLETE** - Ensure Skills do not auto-execute scripts or grant permissions.
  - Acceptance: tool use remains governed by existing authorization; security regression tests pass.
- [x] **COMPLETE** - Verify Recipes remain a separate explicit workflow abstraction.
  - Acceptance: loading a Skill never implicitly launches a Recipe; existing Recipe flows pass.
- [x] **COMPLETE** - Add spec/compatibility/security fixtures and tests.
  - Acceptance: valid, malformed, duplicate, nested-resource, traversal, and scope cases are covered.

**Evidence / notes**

- PR: #60 MERGED, merge commit f60c7ffdd7cf064d05661113e7de64e6cd94523a
- Commit: squashed cfcddcf1b + ccda69004 (tree identical to 44b5a1585)
- Files: core/config/markdown/loadMarkdownSkills.ts (+vitest), core/index.d.ts, core/tools/{definitions,implementations}/readSkill.ts
- Tests / CI: loadMarkdownSkills vitest 33/33 PASS; config/markdown+recipes 58/58 PASS; core tsc PASS; Prettier PASS; final CI and packaging passed on `ccda69004` (see assignment map).
- Follow-up: `6f61b96cd` and `0dd295473` add selected-only resource enumeration, exact file URIs, nonfatal config diagnostics, workspace refresh and loader-only access to user Skill roots. See [migration notes](../capabilities.md).

### P0.4 - AGENTS.md discovery and rule resolution

- [x] **COMPLETE** - Implement root and nested agent-instruction discovery.
  - Acceptance: applicable instructions are discovered for the active target file.
- [x] **COMPLETE** - Support multi-root workspace behavior.
  - Acceptance: roots are isolated and each target file receives instructions from its own workspace ancestry.
- [x] **COMPLETE** - Implement deterministic ancestor-to-descendant scoping and precedence.
  - Acceptance: root and ancestor rules apply; sibling/unrelated directory rules do not leak.
- [x] **COMPLETE** - Preserve existing Continue rule formats and compatibility behavior.
  - Acceptance: existing configuration and rule tests pass.
- [x] **COMPLETE** - Add watcher/cache invalidation and deletion/rename handling.
  - Acceptance: changes to instruction files update effective rules without stale context.
- [x] **COMPLETE** - Add tests for root, nested, sibling isolation, precedence, and multi-root cases.
  - Acceptance: all cases are covered and pass.
- [x] **COMPLETE** - Document that instructions cannot override runtime security.
  - Acceptance: tests confirm tool permissions and terminal/file policies remain authoritative.

**Evidence / notes**

- PR: [#61](https://github.com/bhomaidan1990/continue/pull/61) MERGED, merge commit `22ddeccbfe3cc2d39811a15b073af2db5690d90e`
- Claim: external 7751551051 (blocked, no clone); takeover/fix claim 7751684293 (single writer)
- Commit: squashed `4602fe5e4` feat(rules): scoped AGENTS.md discovery and rule resolution (P0.4)
- Files: core/config/markdown/loadMarkdownRules.ts, loadCodebaseRules.ts, agentInstructionDiscovery.vitest.ts, core/config/loadLocalAssistants.ts, core/llm/rules/getSystemMessageWithRules.ts, constants.ts, agentInstructionScoping.vitest.ts, core/index.d.ts
- Tests / CI: vitest llm/rules + config/markdown 103/103 PASS (rebased head); core tsc --noEmit PASS; Prettier PASS; CI on 4602fe5e4 ALL PASS (Formatting/Core checks/Dependency audit/Calculate version/Package linux+windows, release skipped)
- Follow-up: `0dd295473` and `2c74a02e8` cover absolute targets, GUI tool continuations, per-file switches, incremental updates, deletion fallback and ambiguous targets when only one of several workspaces has rules. Instructions are advisory; runtime permissions remain authoritative.

### P0.5 - MCP compatibility audit and incremental adapter modernization

- [x] **COMPLETE** - Audit current MCP client, configuration, transports, SDK usage, and protocol negotiation.
  - Acceptance: supported and unsupported primitives/transports are recorded with source/test references.
- [x] **COMPLETE** - Introduce or clarify a narrow adapter around the existing MCP implementation.
  - Acceptance: current implementation remains behind the adapter; behavior is unchanged by the adapter-only step.
- [x] **COMPLETE** - Preserve fingerprinting, workspace trust, disabled-server state, OAuth, secret resolution, and lifecycle behavior.
  - Acceptance: existing trust/auth regression tests pass; no security control is removed or weakened.
- [x] **COMPLETE** - Evaluate SDK v2 migration separately from feature work.
  - Acceptance: written compatibility/risk decision exists; no speculative migration or unrelated dependency upgrade.
- [x] **COMPLETE** - Verify backward compatibility for supported MCP configuration formats.
  - Acceptance: existing configurations load with documented behavior.

**Evidence / notes**

- PR: [#62](https://github.com/bhomaidan1990/continue/pull/62) - merged 136f14f6043222ce8e26416b0a4bc536f97e947c, branch deleted. Claim 7761000629, review 7761192737.
- Commit: squashed essential 498e7b73dc914c2fec72386b6317e927596bd972 on devel 22ddeccbf.
- Files: core/context/mcp/{mcpAdapter.ts,ADAPTER.md,MCPConnection.ts,MCPManagerSingleton.ts} + contract tests, callers (callTool/mcpSlashCommand/doLoadConfig/discovery/core), semver override, shell test alignment.
- Tests / CI: MCP vitest 117 pass/2 skip, capabilities 25 pass, core tsc PASS; CI all PASS (validate, Formatting, Core checks, Dependency audit after semver ^7.8.6 override, Package linux+windows, version; release skipped).
- Notes: `ADAPTER.md` identified pagination, notifications, OAuth refresh and protocol-version reporting for P0.6. SDK v2 migration remains separate.

### P0.6 - MCP feature completeness and security regression coverage

- [x] **COMPLETE** - Add protocol negotiation and accurate capability advertisement.
  - Acceptance: client advertises only features it actually supports.
- [x] **COMPLETE** - Implement only the applicable, verified MCP primitives and transports in scoped changes.
  - Acceptance: each implemented feature has protocol-level tests; unsupported features are not falsely advertised.
- [x] **COMPLETE** - Preserve trust invalidation when server definitions/fingerprints change.
  - Acceptance: changed server configuration requires the intended renewed trust/approval.
- [x] **COMPLETE** - Ensure secrets/tokens are excluded from logs and diagnostics.
  - Acceptance: tests or inspection demonstrate redaction/no secret leakage.
- [x] **COMPLETE** - Ensure MCP tool calls continue through Continue's existing permission/security path.
  - Acceptance: no MCP-specific bypass exists; denied calls remain denied.
- [x] **COMPLETE** - Add integration and security regression tests.
  - Acceptance: trust, OAuth, lifecycle, protocol, and tool authorization cases pass.

**Evidence / notes**

- PR: [#63](https://github.com/bhomaidan1990/continue/pull/63) - merged `a1aba3ecea8335e734b41b5464317d56e57207f0` into `devel`; branch deleted. Takeover claim [7761636748](https://github.com/bhomaidan1990/continue/pull/63#issuecomment-7761636748), implementation/self-review [7761786852](https://github.com/bhomaidan1990/continue/pull/63#issuecomment-7761786852).
- Commits: single squashed essential commit `f6597bd518f64b69e00ddca73ef39f3ed3f827f7` (rebased on `devel@136f14f60`, P0.5 merged).
- Files: `core/context/mcp/{MCPConnection,MCPOauth,mcpAdapter,mcpPagination}.ts`, `FEATURES.md`, `ADAPTER.md`, tests (`mcpFeatures`, `MCPOauth`, `mcpAdapter`, `workspaceTrust.security`, `mcpPagination`), `core/index.d.ts`, `core/util/GlobalContext.ts`, workstream brief.
- Tests / CI: local MCP vitest 144 pass/2 skipped, core `tsc` PASS, prettier PASS. CI run [49737518347](https://github.com/bhomaidan1990/continue/actions/runs/49737518347) success (Formatting, Core checks, Dependency security audit) and Desktop package run [49737518307](https://github.com/bhomaidan1990/continue/actions/runs/49737518307) success on `f6597bd51`. NOT RUN: full core/gui suites, E2E/GUI, ai-pc.
- Notes: Cursor pagination (caps/dedupe/fail-closed) for tools/prompts/resources/templates; `list_changed` paginated refresh + `resources/updated` tracking (no subscribe); progress + AbortSignal cancellation for `tools/call`; negotiated server/protocol metadata in status; non-interactive OAuth refresh of expired tokens (issuer-bound, apiKey precedence preserved). Roots/sampling/elicitation stay unadvertised, `logging/setLevel` deferred - rationale in `core/context/mcp/FEATURES.md`. GUI wiring for progress/cancel/server-info and SDK v2 migration remain follow-ups.
- Follow-up: `4c6140177` propagates list changes to the active configuration, handles cancellation and retains output validation for tools across pages. `2c74a02e8` removes stale menu entries when a provider disappears.

### P0.7 - Unified tool discovery and context integration

- [x] **COMPLETE** - Integrate built-in/config-dependent and connected MCP tool/server/resource/resource-template metadata through P0.2/P0.5/P0.6 public surfaces.
  - Acceptance: stable identities and consistent metadata for connected tools/servers/resources, including paginated adapter snapshots.
- [x] **COMPLETE** - Separate discovery from invocation.
  - Acceptance: discovery does not invoke tools, preprocessors, policy hooks, read resource contents, or bypass authorization.
- [x] **COMPLETE** - Preserve existing tool names and authorization/execution path.
  - Acceptance: existing `callTool`, permissions, terminal security, and specialized enforcement remain authoritative.
- [x] **COMPLETE** - Integrate Skills, scoped rules, Recipe suggestions, tools, MCP resource/resource-template snapshots, and context-provider metadata into existing context/RAG.
  - Acceptance: existing loaders and retrieval/context providers remain in use; no parallel RAG subsystem.
- [x] **COMPLETE** - Implement progressive disclosure, per-item token budgets, provenance/redaction, availability filtering, and fresh discovery/invalidation.
  - Acceptance: summaries are bounded by the active model tokenizer, sources/scope/identity are traceable, unavailable capabilities are excluded, and P0.6 `list_changed` snapshot updates are visible on the next discovery request.
- [x] **COMPLETE** - Validate integration, filtering, provenance, ordering, budgets, non-invocation, default registration, and invalidation with focused and existing tests.
  - Acceptance: focused suites, relevant regression suites, formatting, and type checks pass on the final PR head.

**Evidence / notes**

- PR: [#64](https://github.com/bhomaidan1990/continue/pull/64), merged as `601dd0ec4`. Original [claim](https://github.com/bhomaidan1990/continue/pull/64#issuecomment-7761420240).
- Branch: `agents/p0-07-tools-context`; initial implementation `c6188cb20`, reviewed head `5636fc367`. Removed the temporary write-enabled formatter job. Corrected identity tests to assert model-visible content, not a nonexistent `ContextItem.id`.
- Files: `core/context/capabilityContext.ts`, `core/context/capabilityContext.vitest.ts`, `core/context/providers/CapabilityContextProvider.ts`, `core/context/providers/CapabilityContextProvider.vitest.ts`, `core/context/providers/index.ts`, `core/config/loadContextProviders.ts`, `core/config/loadContextProviders.vitest.ts`, `.github/workflows/pr-checks.yaml`, and `docs/architecture/agent-workstreams/p0-07-tools-context.md`.
- Tests: focused Vitest coverage for P0.2 discovery integration, Skills/rules/Recipe/context-provider aggregation, built-in/custom/MCP tools, connected/disconnected/disabled/invalid MCP filtering, paginated resources and templates, stable opaque resource identity, live adapter-snapshot invalidation, no resource reads/tool invocation, deterministic ordering, provenance/scope/credential redaction, tokenizer budgets, default provider registration, and re-discovery.
- Local: core type check and changed-file Prettier passed. `npm run vitest -w core -- --pool=threads capabilities/ context/capabilityContext.vitest.ts context/providers/CapabilityContextProvider.vitest.ts config/loadContextProviders.vitest.ts tools/callTool.mcp.vitest.ts tools/mcpToolName.vitest.ts context/retrieval` passed 93 tests.
- CI: [checks](https://github.com/bhomaidan1990/continue/actions/runs/49748258761) and [Linux and Windows packaging](https://github.com/bhomaidan1990/continue/actions/runs/49748258846) passed before merge.
- Dependencies: P0.2 (#59), P0.5 (#62), and P0.6 (#63) are all merged. P0.7 consumes the stable `McpServerAdapter` map and current paginated resource/resource-template snapshots; P0.6 `list_changed` refresh is observed on each discovery request. No remaining implementation dependency. No P0.5/P0.6-owned files were changed.

### P0.8 - End-to-end compatibility, documentation, and regression testing

- [x] **COMPLETE** - Add end-to-end coverage across Skills, rules, Recipes, MCP, tools, and context assembly.
  - Acceptance: representative user/agent workflows pass.
- [x] **COMPLETE** - Verify GUI and distributable behavior where affected.
  - Acceptance: relevant packaged artifacts and user-facing flows work, not only unit tests.
- [x] **COMPLETE** - Document supported formats, locations, precedence, security boundaries, and migration behavior.
  - Acceptance: docs match implemented behavior and include examples.
- [x] **COMPLETE** - Run required local checks and CI with no failing required jobs.
  - Acceptance: exact successful run links are recorded; no unverified green claims.
- [x] **COMPLETE** - Confirm no unrelated dependency, lockfile, or broad refactoring churn.
  - Acceptance: diff is scoped and all dependency/lockfile changes are justified.
- [x] **COMPLETE** - Complete final compatibility and security review.
  - Acceptance: all P0 acceptance criteria are met and evidence is linked.

**Evidence / notes**

- PR: [#65](https://github.com/bhomaidan1990/continue/pull/65), reviewed head `2c74a02e8` based on `601dd0ec4`, merged as `488d86806` with the same tree.
- Commits: `4c6140177` MCP list propagation, cancellation and multi-page output validation; `6f61b96cd` Skill resources; `0dd295473` rule and menu refresh; `70b243a6d` integration and user documentation; `2c74a02e8` multi-root and removed-provider review fixes.
- Files: [cross-stream fixture](../../backend/context/capabilityPlatform.vitest.ts), [protocol fixtures](../../backend/context/mcp/mcpFeatures.vitest.ts), [rule discovery](../../backend/config/markdown/agentInstructionDiscovery.vitest.ts), [GUI cache](../../frontend/chat/src/context/SubmenuContextProviders.test.tsx), [chat](../../frontend/chat/src/redux/util/constructMessages.test.ts), [Desktop engine](../../desktop/test/engine.test.mjs), [guide](../capabilities.md).
- CI passed before merge: [core, GUI, formatting and dependency audit](https://github.com/bhomaidan1990/continue/actions/runs/49751939338); [desktop packages and Linux packaged engine](https://github.com/bhomaidan1990/continue/actions/runs/49751939340).
- The [Linux smoke test](https://github.com/bhomaidan1990/continue/actions/runs/49751939340/job/153265614624) launched the packaged executable against `resources/app.asar`, discovered two user Skills and verified nested instruction creation and editing through the engine menu (1 passed, 0 skipped).
- Compatibility review: loading and discovery do not run a Recipe, read MCP resource content or invoke a tool. Tool calls retain their existing authorization path. Workspace trust, changed definitions, token refresh, Skill resource confinement and terminal policies have regression coverage. Task-required tools are excluded; supported MCP primitives and deferrals are documented in [FEATURES.md](../../backend/context/mcp/FEATURES.md).

Local verification (repository root, installed dependencies):

- `npm run vitest -w core -- --pool=forks --maxWorkers=4 capabilities/ config/markdown llm/rules recipes/ context/capability context/providers/CapabilityContextProvider.vitest.ts config/loadContextProviders.vitest.ts context/mcp tools/callTool.mcp.vitest.ts tools/mcpToolName.vitest.ts context/retrieval tools/terminalSecurity llm/openai-adapters`: 835 passed, 7 skipped. Use process isolation; a combined threaded run crashed during native module teardown.
- `npm test -w core -- --runInBand config/yaml-schema`: 288 passed, 1 skipped. `npm test -w gui -- --pool=threads constructMessages toolPolicies SubmenuContextProviders`: 30 passed.
- `npm run tsc:check -w core`, `npm run tsc:check -w gui`, `npm --prefix apps/desktop run typecheck`, core and GUI builds, `npm --prefix apps/desktop run build` and `npm --prefix apps/desktop run test:packaging` passed (8 packaging tests).
- `OLLAMA_HOST=http://127.0.0.1:1 npm --prefix apps/desktop run test:engine`: 8 passed with the mock model, 1 live embedding index test skipped. GUI checks use React and Redux, not an interactive desktop session. Windows validation covers packaging, not an installer launch.

## P1 - Optional declarative plugin ecosystem

Do not start until P0 contracts are stable and there is a concrete product need.

- [ ] **NOT STARTED** - Define and document a versioned Continue plugin manifest.
  - Acceptance: schema is validated and contributions are declarative.
- [ ] **NOT STARTED** - Implement local-directory and pinned-Git discovery/install.
  - Acceptance: source revisions are pinned and provenance is visible.
- [ ] **NOT STARTED** - Support only scoped contributions to existing Skills/rules/MCP/tool/context systems initially.
  - Acceptance: plugins do not create a parallel execution/authorization framework.
- [ ] **NOT STARTED** - Implement explicit enablement, permission decisions, disable/uninstall, and rollback.
  - Acceptance: no plugin or MCP server is silently trusted.
- [ ] **NOT STARTED** - Validate dependencies, collisions, and lifecycle failures.
  - Acceptance: invalid/conflicting packages fail safely with actionable diagnostics.
- [ ] **NOT STARTED** - Add UI only after the manifest and lifecycle are stable.
  - Acceptance: UI reflects actual provenance, permissions, and state.

**Evidence / notes**

- Decision / rationale to start:
- PR:
- Commit:
- Files:
- Tests / CI:
- Notes:

## P2 - External agent interoperability and marketplace

- [ ] **NOT STARTED** - Audit existing internal sub-agent delegation for A2A adapter fit.
  - Acceptance: reuse opportunities and permission boundaries are documented.
- [ ] **NOT STARTED** - Define a scoped A2A interoperability proposal.
  - Acceptance: Agent Cards, auth, task lifecycle, streaming/cancellation, result retrieval, and budgets are addressed.
- [ ] **NOT STARTED** - Implement external A2A adapter only after explicit approval.
  - Acceptance: remote agents do not inherit parent permissions or unrestricted context.
- [ ] **NOT STARTED** - Evaluate remote plugin registry/marketplace only after local/Git plugins are proven.
  - Acceptance: trust, provenance, version pinning, review, and rollback are designed.

**Evidence / notes**

- Decision / rationale to start:
- PR:
- Commit:
- Files:
- Tests / CI:
- Notes:

## Cross-cutting release gates

The only P0 dependency change was the [#62](https://github.com/bhomaidan1990/continue/pull/62) Desktop `semver` override (`^7.8.6`) for the dependency audit. Its lockfile removed six nested copies. No root lockfile or MCP SDK change was needed. Desktop packaging still uses `scripts/build-desktop.mjs --ci --dist` with serialized native installs. Local checks reused installed dependencies; `bash scripts/ci-local.sh --dry-run` checked the install sequence only. CI performed clean installs.

The historical audit-only merge exception is recorded under P0.1. The checks and package links in the assignment map cover the final head of each stream. Release publication runs on pushes to `devel`, not PR events.

- [x] **COMPLETE** - No speculative dependency upgrades or forced audit fixes are bundled with feature work.
- [x] **COMPLETE** - Lockfile changes are minimal, necessary, and explained.
- [x] **COMPLETE** - Existing CI serialization/native dependency constraints are respected.
- [x] **COMPLETE** - Relevant local CI and package checks run before pushing.
- [x] **COMPLETE** - Required CI checks pass before marking a PR ready or mergeable.
- [x] **COMPLETE** - Runtime security and existing permission enforcement are preserved.
- [x] **COMPLETE** - Checklist completion claims link to verifiable evidence.

## Change log

- 2026-12-15: Created the checklist. After the initial claims and audit `fc8a0c2`, P0.2-P0.8 were released to TODO while P0.1 finished. The owner approved merging the audit before Core checks completed; those checks subsequently passed.
- 2026-12-15: P0.3 resumed at `44b5a1585` (claim 7751016146), then paused (7751550303) for P0.4 (7751551051).
- 2026-12-16: P0.6 (7761169115) and P0.7 (7761420240) resumed in parallel with P0.5. The adapter landed first. P0.7 then consumed the public adapter and metadata APIs.
- 2026-12-16: Final integration review covered all prerequisite diffs. Corrections to already merged streams were grouped by subsystem in the remaining child branches. The owner requested finalization and merge; no new public claim comments were posted.

## Child PR assignment map (maintained by the primary orchestrator)

**Primary entry point:** [PR #57: Capability Platform Modernization Plan](https://github.com/bhomaidan1990/continue/pull/57). This map also serves as the execution board. CI links refer to the reviewed heads, not historical draft runs.

| Stream             | Child                                                    | Status   | Merged      | Checks                                                                   | Packages                                                                      |
| ------------------ | -------------------------------------------------------- | -------- | ----------- | ------------------------------------------------------------------------ | ----------------------------------------------------------------------------- |
| P0.1 Audit         | [#58](https://github.com/bhomaidan1990/continue/pull/58) | COMPLETE | `fff788e1c` | [CI](https://github.com/bhomaidan1990/continue/actions/runs/49658731991) | Docs only                                                                     |
| P0.2 Discovery     | [#59](https://github.com/bhomaidan1990/continue/pull/59) | COMPLETE | `6929a80b7` | [CI](https://github.com/bhomaidan1990/continue/actions/runs/49659518196) | [Desktop](https://github.com/bhomaidan1990/continue/actions/runs/49659518246) |
| P0.3 Skills        | [#60](https://github.com/bhomaidan1990/continue/pull/60) | COMPLETE | `f60c7ffdd` | [CI](https://github.com/bhomaidan1990/continue/actions/runs/49660323325) | [Desktop](https://github.com/bhomaidan1990/continue/actions/runs/49660323338) |
| P0.4 Rules         | [#61](https://github.com/bhomaidan1990/continue/pull/61) | COMPLETE | `22ddeccbf` | [CI](https://github.com/bhomaidan1990/continue/actions/runs/49662498272) | [Desktop](https://github.com/bhomaidan1990/continue/actions/runs/49662498290) |
| P0.5 MCP adapter   | [#62](https://github.com/bhomaidan1990/continue/pull/62) | COMPLETE | `136f14f60` | [CI](https://github.com/bhomaidan1990/continue/actions/runs/49734205800) | [Desktop](https://github.com/bhomaidan1990/continue/actions/runs/49734205786) |
| P0.6 MCP features  | [#63](https://github.com/bhomaidan1990/continue/pull/63) | COMPLETE | `a1aba3ece` | [CI](https://github.com/bhomaidan1990/continue/actions/runs/49737518347) | [Desktop](https://github.com/bhomaidan1990/continue/actions/runs/49737518307) |
| P0.7 Tools/context | [#64](https://github.com/bhomaidan1990/continue/pull/64) | COMPLETE | `601dd0ec4` | [CI](https://github.com/bhomaidan1990/continue/actions/runs/49748258761) | [Desktop](https://github.com/bhomaidan1990/continue/actions/runs/49748258846) |
| P0.8 Integration   | [#65](https://github.com/bhomaidan1990/continue/pull/65) | COMPLETE | `488d86806` | [CI](https://github.com/bhomaidan1990/continue/actions/runs/49751939338) | [Desktop](https://github.com/bhomaidan1990/continue/actions/runs/49751939340) |

### Multi-agent checklist rules

- This file is the **only canonical progress checklist**. Child PR handoff files and PR descriptions are task instructions, not alternate status ledgers.
- The existence of a child draft PR or its handoff document does not change any implementation checkbox from NOT STARTED.
- Each child agent must update only its mapped section, using the status vocabulary defined above, and provide evidence: PR, commit/merge reference, files, exact test commands/results, CI links, and concise notes.
- If the agent cannot edit the primary PR branch, it must include a precise checklist patch in its child PR; the primary orchestrator applies it after verifying the evidence.
- Partial work remains IN PROGRESS. COMPLETE requires every mapped acceptance criterion and required CI/security review to be satisfied. Record BLOCKED/DEFERRED decisions with rationale; never silently drop items.
- Cross-cutting release gates may be checked only by an agent/reviewer who has directly verified the evidence. The P0.8 integration owner coordinates final reconciliation.
- One agent owns each child PR. Shared interfaces and overlapping files must be coordinated in child PR discussions before implementation to prevent conflicting edits.
- The primary orchestrator keeps the child PR map synchronized with actual PR state and updates this checklist in the same change that records progress.

## Multi-agent execution board and exclusive ownership (mandatory)

Use the child PR assignment map above for current lanes. Update its rows and the detailed acceptance checkboxes in the same coordination change. DONE means COMPLETE.

### Exclusive ownership and claim protocol - do not bypass

1. **One workstream, one owner, one implementation PR.** PR #58 owns audit artifacts only; #59 owns the shared capability metadata/discovery contract; #60 owns Skills behavior; #61 owns instruction/rule discovery; #62 owns the MCP adapter boundary and compatibility audit; #63 owns MCP protocol feature work and its security tests; #64 owns cross-capability tool/context integration; #65 owns end-to-end integration, release gates, and final documentation. No second agent may independently implement the same checklist item in another PR.
2. **Claim before coding.** The assigned agent posts a comment in its child PR using: `CLAIM - P0.x - agent/session identifier - intended files - planned interfaces - tests`. The comment must state the planned files and any shared interfaces. The primary orchestrator records the owner and moves the workstream from TODO to IN PROGRESS. Until then, code changes for that workstream are not authorized.
3. **No implicit ownership by opening a branch.** A PR or branch existing does not mean work is claimed. Only one active agent/session may own a child PR at a time. If ownership changes, the outgoing agent posts a handoff with current commit, changed files, decisions, tests, and remaining work; the orchestrator updates the board before another agent continues.
4. **Shared contract files have a single writer.** #59 is the only owner of the common capability metadata/discovery contract. #62 is the only owner of the MCP adapter contract. Other workstreams may consume these contracts but must not create competing types, registries, adapters, or duplicate abstractions. If a change to a shared contract is required, stop and request a coordinated change from its owner; do not edit the same contract in parallel.
5. **Capability boundaries are strict.** #60 must not implement generic registry/discovery or rule resolution; #61 must not implement Skills loading; #63 must not redesign the MCP adapter or tool authorization; #64 must integrate existing capabilities, not reimplement Skills/rules/MCP/registry internals; #65 must not add feature behavior already owned by #60-#64. #58 remains audit-only.
6. **File overlap is a stop condition.** Before implementation, list intended files in the claim comment. If another active PR owns or edits a file/interface, do not edit it until both owners agree in the PR discussions and the primary orchestrator records the decision. When in doubt, pause and ask; do not resolve ownership by racing commits.
7. **Dependency gates are real.** A dependent agent may perform read-only reconnaissance or prepare isolated tests, but must not implement against an unsettled upstream contract. Record the agreed interface/commit in the child PR before proceeding.
8. **Checklist lane changes require evidence.** Move TODO → IN PROGRESS only after a valid claim and scoped plan. Move IN PROGRESS → DONE only after all mapped acceptance criteria are satisfied, required CI is green, security/compatibility checks are reviewed, and implementation is merged (unless the project owner explicitly records a different accepted delivery state). BLOCKED/DEFERRED stays visible with rationale; never silently mark DONE.
9. **No duplicate trackers.** This board and the task checkboxes above are the sole progress ledger. Child PR descriptions/comments may contain execution notes and evidence, but must link back here and must not maintain a competing status checklist.
10. **Conflict resolution.** If two agents discover overlapping work, both stop edits on the overlap, post exact file/interface details in their child PRs, and ask the primary orchestrator to assign the single writer. No cherry-picking duplicate implementations or parallel rewrites.

### Required claim comment template

```text
CLAIM - P0.x - <agent/session identifier>
Planned files:
Shared interfaces/contracts touched:
Out-of-scope files/capabilities:
Implementation plan:
Tests to run:
Dependency PRs/commits reviewed:
```

### Board update rule

The primary orchestrator updates this board and the detailed checkboxes together. Each agent may propose a patch only for its own row and mapped checklist section. The orchestrator reconciles and applies status transitions after checking the child PR diff and evidence.
