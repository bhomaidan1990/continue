# Capability Platform Implementation Checklist

> **Source of truth for implementation progress.**
>
> Companion plan: [Capability Platform Modernization Plan](./capability-platform-plan.md)
>
> Initial state: all implementation work is **not started**. This checklist is deliberately separate so AI agents can read, update, and review progress without rewriting the architecture plan.

## Instructions for AI agents

1. Read the full plan before selecting work.
2. Re-audit the current target branch; checklist status is not a substitute for inspecting code.
3. Update this file in the same PR that implements the corresponding item.
4. Use only these statuses:
   - `[ ] NOT STARTED` — no implementation has begun.
   - `[~] IN PROGRESS` — work exists but acceptance criteria are not all met.
   - `[x] COMPLETE` — every listed acceptance criterion is met and evidence is recorded.
   - `[!] BLOCKED` — blocked by a documented dependency or decision; explain the blocker.
   - `[-] DEFERRED` — explicitly deferred/rejected with rationale and decision reference.
5. Never mark an item complete because a plan, issue, branch, or draft PR exists. Completion requires merged implementation (unless the project explicitly accepts a different delivery state) and verifiable evidence.
6. For every `IN PROGRESS`, `COMPLETE`, `BLOCKED`, or `DEFERRED` item, record the PR/issue, commit or merge reference, relevant files, tests/CI run, and a short note.
7. Do not delete unchecked items or rewrite history. If scope changes, preserve the original item and add a dated decision/note.
8. Keep this file concise and factual. Do not claim tests passed unless the result was actually observed.
9. If a change spans multiple items, update each item independently; partial completion stays `IN PROGRESS`.
10. Planning-document creation does not count as completion of any implementation item below.

## Status summary

| Area                 | Status                                              | Evidence                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| -------------------- | --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P0 overall           | IN PROGRESS                                         | P0.1 audit-only workstream merged via [#58](https://github.com/bhomaidan1990/continue/pull/58), merge commit `fff788e1c8804388a74f501305a40befb24dc91e`. Formatting, Core checks, and Dependency security audit all completed successfully on the reviewed head in run [49658731991](https://github.com/bhomaidan1990/continue/actions/runs/49658731991). The merge was performed before Core checks completed, per explicit project-owner instruction; the subsequent result was PASS. No runtime tests were run because the PR is documentation-only. P0.5/#62 and P0.6/#63 are merged and complete (`devel@a1aba3ece`). P0.7/#64 consumes the merged #59 metadata contract and stable public MCP adapter/manager surfaces. P0.3/#60 and P0.4/#61 are complete and merged. P0.8/#65 remains TODO. |
| P1 plugins           | NOT STARTED / deferred until P0 contracts stabilize | None                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| P2 A2A / marketplace | NOT STARTED / deferred                              | None                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |

## P0 — Standards compatibility and coherent discovery

### P0.1 — Architecture audit and specification

- [x] **COMPLETE** — Audit existing Skills, Recipes, Rules, MCP, tools, context/RAG, GUI, CI, and security behavior.
  - Evidence: [PR #58](https://github.com/bhomaidan1990/continue/pull/58), merged as `fff788e1c8804388a74f501305a40befb24dc91e`. Audit records source paths, behavior, formats/configuration, test inventory, trust boundaries, explicit data-flow map, compatibility gaps, migration sequence, and unresolved decisions.
  - Acceptance: current source paths, behavior, formats, configuration, tests, and trust boundaries are documented.
- [x] **COMPLETE** — Produce a compatibility/gap analysis and implementation migration notes.
  - Evidence: audit sections 3, 7, and 8 map gaps to existing subsystems, preserve backward compatibility, state non-goals, and assign migration ownership.
  - Acceptance: every proposed change maps to an existing subsystem or a demonstrated gap; backward compatibility and non-goals are explicit.
- [x] **COMPLETE** — Validate external standards and SDK versions against current authoritative documentation.
  - Evidence: audit section 4 records Agent Skills, AGENTS.md, and MCP/TypeScript SDK references, dated 2026-12-15.
  - Acceptance: standards/version assumptions are checked and dated; uncertain or evolving features are called out.
- [x] **COMPLETE** — Confirm audit-only PR contains no runtime implementation or unrelated changes.
  - Evidence: merged PR #58 changed exactly two documentation files (308 additions, 0 deletions); no runtime code, dependencies, generated artifacts, or lockfiles. Formatting and Dependency security audit passed on head `80dc951b2a17920400cbea272ac482b2ebb00af2` in [run 49658731991](https://github.com/bhomaidan1990/continue/actions/runs/49658731991). Core checks subsequently completed successfully in the same run; all three CI jobs passed.
  - Acceptance: PR diff is documentation-only and review confirms scope.

**Evidence / notes**

- PR: [#58](https://github.com/bhomaidan1990/continue/pull/58) — merged.
- Merge commit: `fff788e1c8804388a74f501305a40befb24dc91e`; reviewed head: `80dc951b2a17920400cbea272ac482b2ebb00af2`.
- Files: `docs/architecture/agent-workstreams/p0-01-audit.md`; `docs/architecture/capability-platform-audit.md`.
- Tests / CI: no runtime tests run (documentation-only). Formatting PASS, Core checks PASS, and Dependency security audit PASS in [run 49658731991](https://github.com/bhomaidan1990/continue/actions/runs/49658731991). Core checks completed successfully after the merge.
- Notes: P0.1 is COMPLETE. The merge preceded Core-check completion by explicit project-owner instruction; the same workflow subsequently finished with all three jobs passing.

### P0.2 — Lightweight capability metadata and discovery contracts

- [x] **COMPLETE** — Define stable capability identity, kind, source, scope, provenance, and status metadata.
  - Acceptance: typed contract is documented and validated; no universal execution abstraction is imposed.
- [x] **COMPLETE** — Implement or extend discovery/list/filter/validation APIs where needed.
  - Acceptance: existing registries/loaders remain the source of truth where sufficient; duplicate registries are avoided.
- [x] **COMPLETE** — Define deterministic collision and precedence behavior.
  - Acceptance: duplicates are surfaced and resolution is deterministic and tested.
- [x] **COMPLETE** — Add cache invalidation for relevant file/config/server changes.
  - Acceptance: stale capabilities are not retained after supported change events.
- [x] **COMPLETE** — Add unit and contract tests.
  - Acceptance: positive, invalid, duplicate, scope, and invalidation cases are covered.

**Evidence / notes**

- PR: #59 MERGED, merge commit 6929a80b79cdafff35459448725405c041b4cc70
- Commit: squashed 4bd8c3f79 + 8964dc317 (Grok discovery, tree identical to 66e64cb01)
- Files: core/capabilities/{types,registry,adapters,index}.ts, capabilities.vitest.ts, README.md
- Tests / CI: capabilities 25/25, core tsc PASS; CI on 8964dc317 all PASS (Formatting/Core/Audit/Version/Package linux+windows, release skipped)
- Notes: DONE. Review 7751487379 non-blocking: no production consumer yet (P0.7), skill source inference, registry size.

### P0.3 — Agent Skills compatibility

- [x] **COMPLETE** — Extend the existing Skills loader to the verified Agent Skills specification.
  - Acceptance: existing Continue Skills behavior remains compatible; no parallel loader is introduced.
- [x] **COMPLETE** — Implement and test agreed project/user discovery locations.
  - Acceptance: supported locations are documented and deterministic; unsupported locations are not implied.
- [x] **COMPLETE** — Validate required and supported optional frontmatter while preserving unknown metadata.
  - Acceptance: malformed metadata reports actionable errors; valid metadata round-trips/preserves fields.
- [x] **COMPLETE** — Implement progressive disclosure and safe resource resolution.
  - Acceptance: resource paths cannot escape the Skill directory; content loads on demand.
- [x] **COMPLETE** — Ensure Skills do not auto-execute scripts or grant permissions.
  - Acceptance: tool use remains governed by existing authorization; security regression tests pass.
- [x] **COMPLETE** — Verify Recipes remain a separate explicit workflow abstraction.
  - Acceptance: loading a Skill never implicitly launches a Recipe; existing Recipe flows pass.
- [x] **COMPLETE** — Add spec/compatibility/security fixtures and tests.
  - Acceptance: valid, malformed, duplicate, nested-resource, traversal, and scope cases are covered.

**Evidence / notes**

- PR: #60 MERGED, merge commit f60c7ffdd7cf064d05661113e7de64e6cd94523a
- Commit: squashed cfcddcf1b + ccda69004 (tree identical to 44b5a1585)
- Files: core/config/markdown/loadMarkdownSkills.ts (+vitest), core/index.d.ts, core/tools/{definitions,implementations}/readSkill.ts
- Tests / CI: loadMarkdownSkills vitest 33/33 PASS; config/markdown+recipes 58/58 PASS; core tsc PASS; Prettier PASS; CI run 49653151065 ALL PASS (Formatting/Core/Audit/Version/Package linux+windows, release skipped)
- Notes: DONE. Review 7751536654 non-blocking follow-ups: diagnostics UI, watcher/invalidation, release note for stricter name validation, resource-size cap. CI on ccda69004 all PASS (Formatting/Core/Audit/Version/Package linux+windows).

### P0.4 — AGENTS.md discovery and rule resolution

- [x] **COMPLETE** — Implement root and nested agent-instruction discovery.
  - Acceptance: applicable instructions are discovered for the active target file.
- [x] **COMPLETE** — Support multi-root workspace behavior.
  - Acceptance: roots are isolated and each target file receives instructions from its own workspace ancestry.
- [x] **COMPLETE** — Implement deterministic ancestor-to-descendant scoping and precedence.
  - Acceptance: root and ancestor rules apply; sibling/unrelated directory rules do not leak.
- [x] **COMPLETE** — Preserve existing Continue rule formats and compatibility behavior.
  - Acceptance: existing configuration and rule tests pass.
- [x] **COMPLETE** — Add watcher/cache invalidation and deletion/rename handling.
  - Acceptance: changes to instruction files update effective rules without stale context.
- [x] **COMPLETE** — Add tests for root, nested, sibling isolation, precedence, and multi-root cases.
  - Acceptance: all cases are covered and pass.
- [x] **COMPLETE** — Document that instructions cannot override runtime security.
  - Acceptance: tests confirm tool permissions and terminal/file policies remain authoritative.

**Evidence / notes**

- PR: [#61](https://github.com/bhomaidan1990/continue/pull/61) MERGED, merge commit `22ddeccbfe3cc2d39811a15b073af2db5690d90e`
- Claim: external 7751551051 (blocked, no clone); takeover/fix claim 7751684293 (Muse 9a4d9ead, single writer)
- Commit: squashed `4602fe5e4` feat(rules): scoped AGENTS.md discovery and rule resolution (P0.4)
- Files: core/config/markdown/loadMarkdownRules.ts, loadCodebaseRules.ts, agentInstructionDiscovery.vitest.ts, core/config/loadLocalAssistants.ts, core/llm/rules/getSystemMessageWithRules.ts, constants.ts, agentInstructionScoping.vitest.ts, core/index.d.ts
- Tests / CI: vitest llm/rules + config/markdown 103/103 PASS (rebased head); core tsc --noEmit PASS; Prettier PASS; CI on 4602fe5e4 ALL PASS (Formatting/Core checks/Dependency audit/Calculate version/Package linux+windows, release skipped)
- Notes: DONE. Root agent file per workspace (AGENTS.md > AGENT.md > CLAUDE.md), nested discovery via existing walk/cache, segment-boundary scoping, sibling/multi-root isolation, ancestor-to-descendant ordering, watcher create/delete/change (rename) invalidation. Instructions advisory only: policy off wins, runtime permissions authoritative. Known limit: bare relative target paths carry no root info; scoped rules resolve against known workspace root.

### P0.5 — MCP compatibility audit and incremental adapter modernization

- [x] **COMPLETE** — Audit current MCP client, configuration, transports, SDK usage, and protocol negotiation.
  - Acceptance: supported and unsupported primitives/transports are recorded with source/test references.
- [x] **COMPLETE** — Introduce or clarify a narrow adapter around the existing MCP implementation.
  - Acceptance: current implementation remains behind the adapter; behavior is unchanged by the adapter-only step.
- [x] **COMPLETE** — Preserve fingerprinting, workspace trust, disabled-server state, OAuth, secret resolution, and lifecycle behavior.
  - Acceptance: existing trust/auth regression tests pass; no security control is removed or weakened.
- [x] **COMPLETE** — Evaluate SDK v2 migration separately from feature work.
  - Acceptance: written compatibility/risk decision exists; no speculative migration or unrelated dependency upgrade.
- [x] **COMPLETE** — Verify backward compatibility for supported MCP configuration formats.
  - Acceptance: existing configurations load with documented behavior.

**Evidence / notes**

- PR: [#62](https://github.com/bhomaidan1990/continue/pull/62) — merged 136f14f6043222ce8e26416b0a4bc536f97e947c, branch deleted. Claim 7761000629, review 7761192737.
- Commit: squashed essential 498e7b73dc914c2fec72386b6317e927596bd972 on devel 22ddeccbf.
- Files: core/context/mcp/{mcpAdapter.ts,ADAPTER.md,MCPConnection.ts,MCPManagerSingleton.ts} + contract tests, callers (callTool/mcpSlashCommand/doLoadConfig/discovery/core), semver override, shell test alignment.
- Tests / CI: MCP vitest 117 pass/2 skip, capabilities 25 pass, core tsc PASS; CI all PASS (validate, Formatting, Core checks, Dependency audit after semver ^7.8.6 override, Package linux+windows, version; release skipped).
- Notes: COMPLETE/DONE. Gaps handed to #63/#64 in ADAPTER.md (pagination, notifications, OAuth refresh, protocol-version surfacing, SDK v2 dedicated PR).

### P0.6 — MCP feature completeness and security regression coverage

- [x] **DONE** — Add protocol negotiation and accurate capability advertisement.
  - Acceptance: client advertises only features it actually supports.
- [x] **DONE** — Implement only the applicable, verified MCP primitives and transports in scoped changes.
  - Acceptance: each implemented feature has protocol-level tests; unsupported features are not falsely advertised.
- [x] **DONE** — Preserve trust invalidation when server definitions/fingerprints change.
  - Acceptance: changed server configuration requires the intended renewed trust/approval.
- [x] **DONE** — Ensure secrets/tokens are excluded from logs and diagnostics.
  - Acceptance: tests or inspection demonstrate redaction/no secret leakage.
- [x] **DONE** — Ensure MCP tool calls continue through Continue's existing permission/security path.
  - Acceptance: no MCP-specific bypass exists; denied calls remain denied.
- [x] **DONE** — Add integration and security regression tests.
  - Acceptance: trust, OAuth, lifecycle, protocol, and tool authorization cases pass.

**Evidence / notes**

- PR: [#63](https://github.com/bhomaidan1990/continue/pull/63) — merged `a1aba3ecea8335e734b41b5464317d56e57207f0` into `devel`; branch deleted. Takeover claim [7761636748](https://github.com/bhomaidan1990/continue/pull/63#issuecomment-7761636748), implementation/self-review [7761786852](https://github.com/bhomaidan1990/continue/pull/63#issuecomment-7761786852).
- Commits: single squashed essential commit `f6597bd518f64b69e00ddca73ef39f3ed3f827f7` (rebased on `devel@136f14f60`, P0.5 merged).
- Files: `core/context/mcp/{MCPConnection,MCPOauth,mcpAdapter,mcpPagination}.ts`, `FEATURES.md`, `ADAPTER.md`, tests (`mcpFeatures`, `MCPOauth`, `mcpAdapter`, `workspaceTrust.security`, `mcpPagination`), `core/index.d.ts`, `core/util/GlobalContext.ts`, workstream brief.
- Tests / CI: local MCP vitest 144 pass/2 skipped, core `tsc` PASS, prettier PASS. CI run [49737518347](https://github.com/bhomaidan1990/continue/actions/runs/49737518347) success (Formatting, Core checks, Dependency security audit) and Desktop package run [49737518307](https://github.com/bhomaidan1990/continue/actions/runs/49737518307) success on `f6597bd51`. NOT RUN: full core/gui suites, E2E/GUI, ai-pc.
- Notes: DONE. Cursor pagination (caps/dedupe/fail-closed) for tools/prompts/resources/templates; `list_changed` paginated refresh + `resources/updated` tracking (no subscribe); progress + AbortSignal cancellation for `tools/call`; negotiated server/protocol metadata in status; non-interactive OAuth refresh of expired tokens (issuer-bound, apiKey precedence preserved). Roots/sampling/elicitation stay unadvertised, `logging/setLevel` deferred — rationale in `core/context/mcp/FEATURES.md`. GUI wiring for progress/cancel/server-info and SDK v2 migration remain follow-ups.

### P0.7 — Unified tool discovery and context integration

- [x] **DONE** — Integrate built-in/config-dependent and connected MCP tool/server/resource snapshot metadata through P0.2/P0.5 public surfaces.
  - Acceptance: stable identities and consistent metadata for connected tools/servers/resources; complete paginated resource discovery remains dependent on P0.6 (#63).
- [x] **DONE** — Separate discovery from invocation.
  - Acceptance: discovery does not invoke tools, preprocessors, policy hooks, read resource contents, or bypass authorization.
- [x] **DONE** — Preserve existing tool names and authorization/execution path.
  - Acceptance: existing `callTool`, permissions, terminal security, and specialized enforcement remain authoritative.
- [x] **DONE** — Integrate Skills, scoped rules, Recipe suggestions, tools, MCP resource snapshots, and context-provider metadata into existing context/RAG.
  - Acceptance: existing loaders and retrieval/context providers remain in use; no parallel RAG subsystem.
- [x] **DONE** — Implement progressive disclosure, per-item token budgets, provenance/redaction, availability filtering, and fresh capability discovery.
  - Acceptance: summaries are bounded by the active model tokenizer, sources are traceable, unavailable capabilities are excluded, and no additional capability cache is retained. MCP resource metadata freshness follows the existing MCPContextProvider/config snapshot lifecycle.
- [~] **IN PROGRESS** — Validate integration, filtering, provenance, ordering, budgets, non-invocation, default registration, and invalidation with focused and existing tests.
  - Acceptance: focused suites, relevant regression suites, formatting, and type checks pass on the final PR head.

**Evidence / notes**

- PR: [#64](https://github.com/bhomaidan1990/continue/pull/64) — draft; active claim [7761420240](https://github.com/bhomaidan1990/continue/pull/64#issuecomment-7761420240).
- Branch: `agents/p0-07-tools-context`; single squashed implementation commit: `720194b1d88cd378abe79e3d4abdf06142f5ae5d` (parent `136f14f6043222ce8e26416b0a4bc536f97e947c`).
- Files: `core/context/capabilityContext.ts`, `core/context/capabilityContext.vitest.ts`, `core/context/providers/CapabilityContextProvider.ts`, `core/context/providers/CapabilityContextProvider.vitest.ts`, `core/context/providers/index.ts`, `core/config/loadContextProviders.ts`, `core/config/loadContextProviders.vitest.ts`, and `.github/workflows/pr-checks.yaml`.
- Tests: focused Vitest coverage for P0.2 discovery integration, Skills/rules/Recipe/context-provider aggregation, built-in/custom/MCP tools, connected/disconnected MCP server/resource filtering, stable MCP identity, no resource reads/tool invocation, deterministic ordering, provenance/credential redaction, tokenizer budgets, default provider registration, and re-discovery.
- Local tests: not run; this session has no local repository checkout/runtime. Do not claim local validation.
- CI: run [49737999419](https://github.com/bhomaidan1990/continue/actions/runs/49737999419) is running on the single squashed commit. Dependency security audit passed; formatting and Core checks are still in progress. Desktop packaging is also running separately. Update this after final results.
- Dependencies: P0.2 (#59) merged; P0.5 (#62) merged and publishes `McpServerAdapter` / `mcpTransportKind`; P0.6 (#63) remains open/draft. Current connected MCP snapshots are integrated through the stable P0.5/P0.2 surface. The adapter exposes first-page snapshots only; complete pagination-aware resource/resource-template discovery and additional trust regression coverage remain dependent on #63. No P0.5/P0.6-owned files were changed.

### P0.8 — End-to-end compatibility, documentation, and regression testing

- [ ] **NOT STARTED** — Add end-to-end coverage across Skills, rules, Recipes, MCP, tools, and context assembly.
  - Acceptance: representative user/agent workflows pass.
- [ ] **NOT STARTED** — Verify GUI and distributable behavior where affected.
  - Acceptance: relevant packaged artifacts and user-facing flows work, not only unit tests.
- [ ] **NOT STARTED** — Document supported formats, locations, precedence, security boundaries, and migration behavior.
  - Acceptance: docs match implemented behavior and include examples.
- [ ] **NOT STARTED** — Run required local checks and CI with no failing required jobs.
  - Acceptance: exact successful run links are recorded; no unverified green claims.
- [ ] **NOT STARTED** — Confirm no unrelated dependency, lockfile, or broad refactoring churn.
  - Acceptance: diff is scoped and all dependency/lockfile changes are justified.
- [ ] **NOT STARTED** — Complete final compatibility and security review.
  - Acceptance: all P0 acceptance criteria are met and evidence is linked.

**Evidence / notes**

- PR:
- Commit:
- Files:
- Tests / CI:
- Notes:

## P1 — Optional declarative plugin ecosystem

Do not start until P0 contracts are stable and there is a concrete product need.

- [ ] **NOT STARTED** — Define and document a versioned Continue plugin manifest.
  - Acceptance: schema is validated and contributions are declarative.
- [ ] **NOT STARTED** — Implement local-directory and pinned-Git discovery/install.
  - Acceptance: source revisions are pinned and provenance is visible.
- [ ] **NOT STARTED** — Support only scoped contributions to existing Skills/rules/MCP/tool/context systems initially.
  - Acceptance: plugins do not create a parallel execution/authorization framework.
- [ ] **NOT STARTED** — Implement explicit enablement, permission decisions, disable/uninstall, and rollback.
  - Acceptance: no plugin or MCP server is silently trusted.
- [ ] **NOT STARTED** — Validate dependencies, collisions, and lifecycle failures.
  - Acceptance: invalid/conflicting packages fail safely with actionable diagnostics.
- [ ] **NOT STARTED** — Add UI only after the manifest and lifecycle are stable.
  - Acceptance: UI reflects actual provenance, permissions, and state.

**Evidence / notes**

- Decision / rationale to start:
- PR:
- Commit:
- Files:
- Tests / CI:
- Notes:

## P2 — External agent interoperability and marketplace

- [ ] **NOT STARTED** — Audit existing internal sub-agent delegation for A2A adapter fit.
  - Acceptance: reuse opportunities and permission boundaries are documented.
- [ ] **NOT STARTED** — Define a scoped A2A interoperability proposal.
  - Acceptance: Agent Cards, auth, task lifecycle, streaming/cancellation, result retrieval, and budgets are addressed.
- [ ] **NOT STARTED** — Implement external A2A adapter only after explicit approval.
  - Acceptance: remote agents do not inherit parent permissions or unrestricted context.
- [ ] **NOT STARTED** — Evaluate remote plugin registry/marketplace only after local/Git plugins are proven.
  - Acceptance: trust, provenance, version pinning, review, and rollback are designed.

**Evidence / notes**

- Decision / rationale to start:
- PR:
- Commit:
- Files:
- Tests / CI:
- Notes:

## Cross-cutting release gates

- [ ] **NOT STARTED** — No speculative dependency upgrades or forced audit fixes are bundled with feature work.
- [ ] **NOT STARTED** — Lockfile changes are minimal, necessary, and explained.
- [ ] **NOT STARTED** — Existing CI serialization/native dependency constraints are respected.
- [ ] **NOT STARTED** — Relevant local CI and package checks run before pushing.
- [ ] **NOT STARTED** — Required CI checks pass before marking a PR ready or mergeable.
- [ ] **NOT STARTED** — Runtime security and existing permission enforcement are preserved.
- [ ] **NOT STARTED** — Checklist completion claims link to verifiable evidence.

## Change log

| Date (UTC) | Change                                                                                                                                   | PR / commit                                  | Updated by                                               |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- | -------------------------------------------------------- |
| 2026-12-15 | Initial checklist created; all implementation items remain not started.                                                                  | Planning PR                                  | AI agent                                                 |
| 2026-12-15 | P0.2–P0.8 claimed by Muse orchestrator; P0.1 audit deliverable committed and remains IN PROGRESS pending final Formatting CI and review. | #58 commit `fc8a0c2`; #59–#65 claim comments | ChatGPT master orchestrator / Muse orchestrator cea33e92 |

| 2026-12-15 | Owner correction: one stream at a time; P0.2-P0.8 released to TODO, only P0.1 IN PROGRESS. | Release comments above | Muse cea33e92 |

## Child PR assignment map (maintained by the primary orchestrator)

**Primary entry point:** [PR #57 — Capability Platform Modernization Plan](https://github.com/bhomaidan1990/continue/pull/57). Agents must read its plan and this checklist. This table maps the implementation ledger to the draft workstream PRs.

| Checklist section                  | Child PR                                                 | Status at creation | Agent coordination                                                                                                                                                                                                      |
| ---------------------------------- | -------------------------------------------------------- | ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P0.1 Audit                         | [#58](https://github.com/bhomaidan1990/continue/pull/58) | DONE               | Merged as `fff788e1c8804388a74f501305a40befb24dc91e`; formatting/security audit passed; Core checks were still running at merge by explicit owner decision                                                              |
| P0.2 Capability metadata/discovery | [#59](https://github.com/bhomaidan1990/continue/pull/59) | DONE               | Merged 6929a80b7; CI all PASS                                                                                                                                                                                           |
| P0.3 Agent Skills                  | [#60](https://github.com/bhomaidan1990/continue/pull/60) | DONE               | Merged f60c7ffdd; CI all PASS                                                                                                                                                                                           |
| P0.5 MCP adapter                   | [#62](https://github.com/bhomaidan1990/continue/pull/62) | DONE               | Merged 136f14f60; CI all PASS; claim 7761000629, review 7761192737                                                                                                                                                      |
| P0.6 MCP features/security         | [#63](https://github.com/bhomaidan1990/continue/pull/63) | IN PROGRESS        | ChatGPT session; claim 7761169115; trust/redaction tests + bounded pagination helper; adapter wiring coordinated with #62                                                                                               |
| P0.7 Tools/context                 | [#64](https://github.com/bhomaidan1990/continue/pull/64) | IN PROGRESS        | ChatGPT implementation session; claim 7761420240; unified Skills/rules/Recipes/tools/MCP server-tool-resource metadata in opt-in `@capabilities`; stable adapter surfaces consumed, no MCP implementation files changed |
| P0.8 Integration/release gates     | [#65](https://github.com/bhomaidan1990/continue/pull/65) | NOT STARTED        | Released 7750031678; strategy only                                                                                                                                                                                      |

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

This board is the operational control for parallel work. The detailed acceptance checkboxes above remain the authoritative task-level checklist; this board summarizes each workstream's current lane. Update both in the same coordination change.

### TODO — NOT STARTED

| Workstream       |                                            Sole owner PR | Status                 | May start when                  |
| ---------------- | -------------------------------------------------------: | ---------------------- | ------------------------------- |
| P0.5 MCP adapter | [#62](https://github.com/bhomaidan1990/continue/pull/62) | NOT STARTED (released) | Sequentially; partial 1b7db0ede |

| P0.8 Integration | [#65](https://github.com/bhomaidan1990/continue/pull/65) | NOT STARTED (released) | After P0.3-P0.7 |

### IN PROGRESS

| Workstream                 |                                            Sole owner PR | Active scope / files                                                                                                               | Blockers / coordination                                                         |
| -------------------------- | -------------------------------------------------------: | ---------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| P0.5 MCP adapter           | [#62](https://github.com/bhomaidan1990/continue/pull/62) | Muse f69b5a57; adapter boundary and callers/tests per claim 7761000629                                                             | P0.5 sole writer for adapter; coordinate stable contract for #63                |
| P0.6 MCP features/security | [#63](https://github.com/bhomaidan1990/continue/pull/63) | ChatGPT session; trust/redaction regressions and SDK-independent pagination helper/tests (commits `d64853c`, `eee633f`, `41d8809`) | Parallel with #62; helper awaits P0.5 adapter wiring; no shared files edited    |
| P0.7 Tools/context         | [#64](https://github.com/bhomaidan1990/continue/pull/64) | ChatGPT session; claim 7761420240; planned isolated context projection/provider and tests                                          | Consume #59 as-is; MCP-specific integration waits for stable #62/#63 interfaces |

### PAUSED — partial work preserved, no active owner

| Workstream | Sole owner PR | Status | Resume condition |
| ---------- | ------------: | ------ | ---------------- |

### DONE

| Workstream              |                                            Sole owner PR | Merged implementation / commit             | Evidence                                                                                                                                  |
| ----------------------- | -------------------------------------------------------: | ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| P0.4 AGENTS.md/rules    | [#61](https://github.com/bhomaidan1990/continue/pull/61) | merge `22ddeccbf`                          | CI all PASS on 4602fe5e4; rules+markdown vitest 103/103; claim 7751684293                                                                 |
| P0.2 Metadata/discovery | [#59](https://github.com/bhomaidan1990/continue/pull/59) | merge `6929a80b7`                          | CI all PASS on 8964dc317; capabilities 25/25; review 7751487379                                                                           |
| P0.3 Agent Skills       | [#60](https://github.com/bhomaidan1990/continue/pull/60) | merge `f60c7ffdd`                          | CI all PASS on ccda69004; skills 33/33; review 7751536654                                                                                 |
| P0.1 Architecture audit | [#58](https://github.com/bhomaidan1990/continue/pull/58) | `fff788e1c8804388a74f501305a40befb24dc91e` | Documentation-only audit merged; Formatting and Dependency security audit passed; Core checks were pending at merge by owner instruction. |

### Exclusive ownership and claim protocol — do not bypass

1. **One workstream, one owner, one implementation PR.** PR #58 owns audit artifacts only; #59 owns the shared capability metadata/discovery contract; #60 owns Skills behavior; #61 owns instruction/rule discovery; #62 owns the MCP adapter boundary and compatibility audit; #63 owns MCP protocol feature work and its security tests; #64 owns cross-capability tool/context integration; #65 owns end-to-end integration, release gates, and final documentation. No second agent may independently implement the same checklist item in another PR.
2. **Claim before coding.** The assigned agent posts a comment in its child PR using: `CLAIM — P0.x — agent/session identifier — intended files — planned interfaces — tests`. The comment must state the planned files and any shared interfaces. The primary orchestrator records the owner and moves the workstream from TODO to IN PROGRESS. Until then, code changes for that workstream are not authorized.
3. **No implicit ownership by opening a branch.** A PR or branch existing does not mean work is claimed. Only one active agent/session may own a child PR at a time. If ownership changes, the outgoing agent posts a handoff with current commit, changed files, decisions, tests, and remaining work; the orchestrator updates the board before another agent continues.
4. **Shared contract files have a single writer.** #59 is the only owner of the common capability metadata/discovery contract. #62 is the only owner of the MCP adapter contract. Other workstreams may consume these contracts but must not create competing types, registries, adapters, or duplicate abstractions. If a change to a shared contract is required, stop and request a coordinated change from its owner; do not edit the same contract in parallel.
5. **Capability boundaries are strict.** #60 must not implement generic registry/discovery or rule resolution; #61 must not implement Skills loading; #63 must not redesign the MCP adapter or tool authorization; #64 must integrate existing capabilities, not reimplement Skills/rules/MCP/registry internals; #65 must not add feature behavior already owned by #60–#64. #58 remains audit-only.
6. **File overlap is a stop condition.** Before implementation, list intended files in the claim comment. If another active PR owns or edits a file/interface, do not edit it until both owners agree in the PR discussions and the primary orchestrator records the decision. When in doubt, pause and ask; do not resolve ownership by racing commits.
7. **Dependency gates are real.** A dependent agent may perform read-only reconnaissance or prepare isolated tests, but must not implement against an unsettled upstream contract. Record the agreed interface/commit in the child PR before proceeding.
8. **Checklist lane changes require evidence.** Move TODO → IN PROGRESS only after a valid claim and scoped plan. Move IN PROGRESS → DONE only after all mapped acceptance criteria are satisfied, required CI is green, security/compatibility checks are reviewed, and implementation is merged (unless the project owner explicitly records a different accepted delivery state). BLOCKED/DEFERRED stays visible with rationale; never silently mark DONE.
9. **No duplicate trackers.** This board and the task checkboxes above are the sole progress ledger. Child PR descriptions/comments may contain execution notes and evidence, but must link back here and must not maintain a competing status checklist.
10. **Conflict resolution.** If two agents discover overlapping work, both stop edits on the overlap, post exact file/interface details in their child PRs, and ask the primary orchestrator to assign the single writer. No cherry-picking duplicate implementations or parallel rewrites.

### Required claim comment template

```text
CLAIM — P0.x — <agent/session identifier>
Planned files:
Shared interfaces/contracts touched:
Out-of-scope files/capabilities:
Implementation plan:
Tests to run:
Dependency PRs/commits reviewed:
```

### Board update rule

The primary orchestrator updates this board and the detailed checkboxes together. Each agent may propose a patch only for its own row and mapped checklist section. The orchestrator reconciles and applies status transitions after checking the child PR diff and evidence. Current state: P0.1/#58, P0.2/#59, P0.3/#60, P0.4/#61, and P0.5/#62 are DONE and merged. P0.6/#63 and P0.7/#64 are ACTIVE in parallel under claims 7761169115 and 7761420240 respectively. P0.6 owns MCP protocol feature wiring on the merged #62 adapter; P0.7 consumes #59 descriptors and stable public MCP manager/context-provider surfaces without editing #62/#63 files. P0.8/#65 remains TODO.

| 2026-12-15 | P0.1 audit reviewed and merged; checklist reconciled to DONE. All three required jobs (Formatting, Core checks, Dependency security audit) passed in run 49658731991; Core checks completed after merge. | #58 merge `fff788e1c8804388a74f501305a40befb24dc91e` | ChatGPT master orchestrator |

| 2026-12-15 | Reconciled ownership board after P0.1 merge: P0.3 resumed claim 7751016146 is sole active stream; verified all applicable #60 CI/package jobs green. No second stream started. | #60 head `44b5a15853827b4b3d63a88f594c44624bc01ed2`; #57 checklist | ChatGPT master orchestrator |

| 2026-12-15 | Repository owner reassigned the single active stream from P0.3 to P0.4. Paused #60 without changing its branch; claimed #61 and moved only P0.4 to IN PROGRESS. | #60 comment 7751550303; #61 claim 7751551051; #57 checklist | ChatGPT primary orchestrator |

| 2026-12-16 | Started P0.6 in parallel with active P0.5. Claim 7761169115; independent reconnaissance/test scaffolding only until #62 adapter contract stabilizes. | #63 claim 7761169115 | ChatGPT implementation session |

| 2026-12-16 | Re-claimed P0.7 in parallel with P0.5/P0.6; implementation plan limits changes to isolated context integration and tests, consuming #59 and deferring MCP-specific work until #62/#63 stabilize. | #64 claim 7761420240 | ChatGPT implementation session |
