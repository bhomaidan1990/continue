# Capability Platform Modernization Plan

> Scope: **P0 capability platform**. See the [delivery checklist](./capability-platform-checklist.md) for verified results and [Using capabilities](../capabilities.md) for migration and examples.
>
> This document is the implementation plan for bringing interoperable agent capabilities to Continue. It is intentionally not an implementation specification for a new runtime or a mandate to replace working subsystems. The companion [implementation checklist](./capability-platform-checklist.md) is the machine-maintainable progress record.

## 1. Objective

Make Continue's existing capabilities easier for AI agents and users to discover, understand, compose, and use through established ecosystem conventions - without replacing the existing runtime, RAG pipeline, Recipes, tool authorization, or MCP security model.

The target is a **lightweight capability platform**: consistent metadata, discovery, provenance, validation, and invalidation around specialized existing systems. Skills, rules, Recipes, MCP servers, context providers, and tools retain their distinct execution semantics.

### Outcomes

- Compatible discovery and loading of Agent Skills and AGENTS.md instructions.
- Predictable, scoped rule resolution for workspace files.
- Incremental MCP compatibility and feature improvements while preserving trust and authentication safeguards.
- Coherent discovery of built-in and MCP tools, with one existing authorization path.
- Better context assembly using existing retrieval and context-provider infrastructure.
- A documented, testable migration path with small, independently reviewable PRs.

### Non-goals

- Replacing the model/provider/runtime architecture.
- Replacing Recipes with Skills or forcing both into one abstraction.
- Rebuilding RAG or introducing a second retrieval system.
- Rewriting MCP trust, fingerprinting, OAuth, or secret handling.
- Creating a second tool permission/authorization system.
- Shipping a large plugin framework, marketplace, or remote registry as a prerequisite.
- Implementing external A2A interoperability in the P0 scope.
- Broad repository reorganization or unrelated dependency upgrades.

## 2. Current-state assumptions to validate

The repository already has substantial implementations. Treat these as audit findings to verify against the target branch before changing code; do not assume the plan's observations remain exact after intervening changes.

| Area         | Existing foundation                                                                                                                                 | Primary gap to investigate                                                                                                 |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Agent Skills | Markdown Skills loader, frontmatter validation, resource loading, and a `readSkill` tool                                                            | Compatibility coverage, discovery locations, metadata preservation, validation, and safe resource resolution               |
| Rules        | Markdown rule loading and support for agent instruction files including AGENTS.md/CLAUDE.md and Continue rule formats                               | Nested directory discovery, multi-root workspaces, deterministic inheritance/precedence, and correct per-file scoping      |
| Recipes      | YAML-based workflow abstraction with parameters, execution modes, MCP/context references, subrecipes, and launch/trust checks                       | Preserve and document its distinct workflow semantics; improve interoperability only where useful                          |
| MCP          | TypeScript SDK v1-based client implementation and existing fingerprint, workspace trust, disabled-server persistence, OAuth, and lifecycle handling | Adapter boundary, protocol feature coverage, compatibility tests, and carefully staged SDK migration                       |
| Tools        | Existing built-in tool registry/invocation, MCP tool support, permission checks, and terminal security                                              | Unified discovery metadata and consistent context/model-facing presentation without duplicating execution or authorization |
| Context/RAG  | Existing hybrid retrieval and context-provider infrastructure                                                                                       | Integrate capability metadata and scoped instructions into current context assembly, budgets, caching, and provenance      |
| Plugins      | No comprehensive Continue-owned plugin lifecycle contract identified in the inspected baseline                                                      | Optional local/Git declarative extension model; must not block P0                                                          |
| Agents       | Internal sub-agent/delegation capabilities exist                                                                                                    | External A2A interoperability is a later optional adapter                                                                  |

Relevant inspected areas include `core/config/markdown/`, `core/config/getWorkspaceContinueRuleDotFiles.ts`, `core/recipes/`, `core/context/mcp/`, `core/tools/`, and existing CI scripts/workflows. Re-audit actual paths and behavior before implementation.

## 3. Architectural direction

### 3.1 Lightweight capability metadata and discovery

Introduce only the smallest shared contract that solves cross-cutting needs:

- Stable identifier and capability kind.
- Human-readable name/description and optional tags.
- Source/provenance (built-in, workspace, user, Git, MCP server, or other supported source).
- Scope (global, workspace, directory, project, or server as applicable).
- Enabled/disabled and validation state.
- Origin/location and version or fingerprint where relevant.
- Discovery and invalidation metadata.

The registry should support listing, filtering, validation, collision reporting, provenance, and cache invalidation. It should **not** impose one universal execution interface on capabilities with different semantics. Prefer adapting existing registries/loaders over maintaining duplicate sources of truth. Do not duplicate the existing tool registry if it already meets the requirement.

### 3.2 Capability boundaries

| Capability        | Responsibility                                              | Execution model                                                                           |
| ----------------- | ----------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| Skills            | Reusable procedural knowledge and supporting resources      | Loaded progressively and made available to the model; scripts are not implicitly executed |
| Rules / AGENTS.md | Persistent instructions scoped to workspace or paths        | Resolved and injected as instructions for applicable context                              |
| Recipes           | Parameterized, explicit workflows                           | Existing Recipe execution and launch/trust flow                                           |
| MCP servers       | External protocol servers exposing supported MCP primitives | Existing MCP client/connection and security path                                          |
| Tools             | Callable model-facing operations                            | Existing tool invocation and permission/security enforcement                              |
| Context providers | Retrieval and contextual data sources                       | Existing context-provider/RAG mechanisms                                                  |
| Plugins (later)   | Declarative packaging and distribution of contributions     | Explicitly installed/enabled contributions resolved through existing subsystems           |

### 3.3 Source precedence and conflicts

Define deterministic precedence per capability rather than a single global precedence rule. At minimum:

- Workspace-specific configuration must not silently overwrite user/global settings.
- A more specific path-scoped rule may augment or explicitly override a broader rule according to documented semantics.
- Duplicate identifiers from different sources must be reported and resolved deterministically; never silently select an arbitrary item.
- Untrusted workspace content must not acquire additional execution privileges by being represented as a Skill, rule, Recipe, or plugin.
- Instructions are model context, not a security boundary. Runtime permissions and tool policies remain authoritative.

## 4. Priorities

### P0 - standards compatibility and coherent discovery

1. Architecture audit and specification.
2. Lightweight capability metadata/discovery contracts.
3. Extend existing loader for Agent Skills compatibility.
4. Correct AGENTS.md discovery and rule resolution.
5. MCP compatibility audit and incremental adapter modernization.
6. MCP feature completeness and security regression coverage.
7. Unified tool discovery and context integration using existing systems.
8. End-to-end compatibility, documentation, and regression testing.

### P1 - optional extension ecosystem

- Local/Git declarative plugin manifest and loader.
- Plugin enablement, permissions, isolation boundaries, lifecycle, uninstall, and rollback.
- Plugin management UI only after the underlying contract is stable.
- Evaluate MCP Skills extension support as a separately scoped compatibility item.

### P2 - external ecosystem expansion

- External A2A adapter, building on existing internal sub-agent delegation.
- Remote plugin registry/marketplace only after local/Git packaging is proven.
- Broader distributed observability only if existing diagnostics are insufficient.

P1/P2 work must not delay or expand P0.

## 5. Workstreams and implementation requirements

### Workstream 0 - audit and specification (first PR; audit-only)

Inspect actual code, configuration, tests, and user-facing flows for Skills, Recipes, Rules, MCP, tools, context/RAG, GUI, and security. Record:

- Current behavior and exact source paths.
- Supported formats, locations, and compatibility gaps.
- Existing abstractions to extend versus genuinely missing abstractions.
- Trust/permission boundaries and data flow.
- Test coverage and missing regression cases.
- Migration order, backward compatibility, and explicit non-goals.

Deliverables:

- This architecture plan.
- The companion implementation checklist.
- A compatibility matrix and migration notes may be added if useful, but avoid duplicating this plan.

**No runtime implementation belongs in the audit-only PR.**

### Workstream 1 - metadata/discovery foundation

- Define a small typed metadata contract with stable IDs, kinds, sources, scopes, status, and provenance.
- Add discovery/list/filter/validation APIs only where existing systems lack them.
- Define duplicate/collision behavior and deterministic resolution.
- Establish cache invalidation on file/config/server changes.
- Preserve specialized loaders and executors.
- Add focused unit and contract tests.

### Workstream 2 - Agent Skills compatibility

Use the official Agent Skills specification as the compatibility target: https://agentskills.io/specification

- Extend the existing loader; do not create a parallel Skills subsystem.
- Audit support for project and user discovery locations, including `.agents/skills/`, `.claude/skills/`, Continue-specific locations, and configured directories. Implement only locations justified by compatibility requirements and repository conventions.
- Validate required `name` and `description` fields and supported optional metadata such as `license`, `compatibility`, `metadata`, and `allowed-tools` where applicable. Treat evolving/experimental fields conservatively.
- Preserve unknown metadata rather than destructively rewriting it.
- Support progressive disclosure: metadata first, full instructions/resources on demand.
- Resolve referenced files safely within the Skill directory; reject traversal and unintended external paths.
- Do not automatically execute scripts or grant permissions because a Skill mentions a tool.
- Test malformed frontmatter, duplicate names, path traversal, nested resources, scope, and compatibility fixtures.

**Keep Recipes separate.** A Skill may explain when to invoke a Recipe, but loading a Skill must not silently launch a Recipe.

### Workstream 3 - AGENTS.md and rule resolution

Use https://agents.md/ as the interoperability reference.

- Extend the existing rule loader rather than replacing it.
- Discover root and nested AGENTS.md/recognized agent instruction files for the active workspace and target file.
- Support multi-root workspaces and deterministic ancestor-to-descendant resolution.
- For a target file, apply only root and ancestor directory instructions relevant to that path; prevent unrelated sibling or directory rules from leaking into context.
- Document recognized filenames/formats, precedence, inheritance, duplicate handling, and conflict behavior.
- Preserve Continue-specific rule formats and existing user workflows.
- Make it explicit that instruction files cannot override runtime security policies.
- Add tests for root-only, nested, sibling isolation, multi-root, precedence, deletion/rename, and file watcher/cache invalidation.

### Workstream 4 - MCP compatibility and modernization

Use the official protocol specification: https://modelcontextprotocol.io/specification and the TypeScript SDK: https://github.com/modelcontextprotocol/typescript-sdk

- First add or clarify a narrow adapter around the existing MCP implementation; keep the current implementation behind it.
- Evaluate SDK v2 package split (for example `@modelcontextprotocol/client` and `@modelcontextprotocol/server`) against actual repository needs. Do not assume a wholesale migration is required or bundle it with unrelated feature work.
- Separate SDK migration from protocol feature additions.
- Preserve existing server fingerprinting, workspace trust, disabled-server persistence, OAuth/token refresh, secret resolution, configuration compatibility, and connection lifecycle.
- Maintain support for existing configuration sources (including repository-supported `.mcp.json`, `.cursor/mcp.json`, and Continue configuration forms) after verifying current behavior.
- Audit support and add only correctly negotiated/implemented MCP primitives and transports: tools, resources, prompts, pagination, progress, cancellation, logging, roots, sampling, elicitation, tasks, stdio, Streamable HTTP, and OAuth as applicable.
- Do not advertise capabilities the client cannot actually handle.
- Consider MCP Skills extension compatibility separately: https://github.com/modelcontextprotocol/ext-skills
- Ensure changed server definitions invalidate trust/approval as intended; never log secrets or tokens; trust is not a blanket grant of unrestricted tool permissions; every tool call continues through Continue's existing authorization and security path.

### Workstream 5 - unified tool discovery and context integration

- Extend `core/tools/` and existing MCP tool discovery rather than introducing a second tool framework.
- Normalize discoverable metadata: stable name/ID, description, JSON input schema, source/server identity, provenance, and relevant permission metadata.
- Keep discovery separate from execution.
- Preserve existing model-facing names where possible to avoid breaking prompts/configuration.
- Dynamic discovery/search should extend existing MCP tool search mechanisms.
- Route all invocation through existing `callTool`, permission checks, terminal security, and other specialized enforcement.
- Add timeout/cancellation behavior only where it can be consistently supported.
- Integrate capability summaries and applicable instructions into existing context assembly and retrieval.
- Use progressive disclosure and token budgets; do not dump all Skills, tools, resources, or workspace content into every prompt.
- Preserve source provenance and make cache invalidation respond to workspace, configuration, and server changes.

### Workstream 6 - optional declarative plugins (P1)

Do not block P0 on plugins. If pursued:

- Start with local directories and pinned Git sources.
- Define a Continue-owned, versioned manifest with schema validation.
- Initially allow declarative contributions: Skills, rules, MCP server references, and references to existing tool/context interfaces.
- Avoid arbitrary JavaScript execution inside the core process.
- Require explicit install/enable and permission decisions.
- Pin Git revisions, validate dependencies, detect conflicts, and provide disable/uninstall/rollback.
- Never auto-trust an MCP server introduced by a plugin.
- Add UI only after manifest, provenance, and lifecycle behavior are stable.
- Defer npm-based arbitrary plugin loading and public marketplaces.

### Workstream 7 - external A2A (P2)

If pursued, adapt existing internal delegation rather than replacing it. Evaluate Agent Cards, authentication, task lifecycle, streaming, cancellation, result retrieval, resource budgets, and scoped context. An external agent must not inherit the parent agent's permissions automatically. Reference: https://a2a-protocol.org/latest/specification/

### Workstream 8 - diagnostics and observability

Improve existing diagnostics first: capability source, validation errors, resolution decisions, trust state, and actionable remediation. Add broader tracing (potentially OpenTelemetry: https://opentelemetry.io/docs/) only when a concrete gap justifies it. Never expose credentials or sensitive prompt content in logs.

## 6. PR sequence and dependency graph

Keep PRs small, independently reviewable, and focused. The sequence below is the intended roadmap, not a requirement to create every PR immediately.

| PR    | Scope                                                   | Depends on                 |
| ----- | ------------------------------------------------------- | -------------------------- |
| 1     | Audit and specification only                            | None                       |
| 2     | Lightweight capability metadata/discovery contracts     | PR 1                       |
| 3     | Agent Skills standard compatibility                     | PR 2                       |
| 4     | AGENTS.md discovery and rule resolution                 | PR 2                       |
| 5     | MCP compatibility audit and incremental adapter         | PR 2                       |
| 6     | MCP feature completeness and security regression tests  | PR 5                       |
| 7     | Unified tool discovery and context integration          | PR 2; coordinate with PR 6 |
| 8     | End-to-end compatibility, docs, and regression coverage | PRs 3-7                    |
| 9+    | Local/Git plugin packaging and lifecycle (P1)           | Stable P0 contracts        |
| Later | External A2A adapter (P2)                               | Existing delegation audit  |

PRs 3, 4, and 5 can proceed independently after PR 2. Avoid combining all workstreams into one large PR. Each implementation PR must update the companion checklist with evidence.

## 7. CI, dependency, and change-management rules

These constraints are mandatory:

- No speculative dependency upgrades in feature PRs.
- No `npm audit fix --force` or broad lockfile regeneration as a shortcut.
- Do not mix unrelated vulnerability cleanup, formatting, refactoring, or build-system changes into a standards feature PR.
- Change only the dependency manifests/lockfiles required by the scoped change; explain why each changed lockfile is necessary.
- Respect existing package-manager and native dependency serialization constraints in CI.
- Run the repository's relevant local CI script and exact affected package checks before pushing.
- Validate actual distributable artifacts and extension/runtime behavior where relevant, not just TypeScript compilation.
- Do not mark a PR ready or mergeable while required CI checks fail or have not completed.
- Fix the root cause in the original scoped commit/branch; avoid chains of speculative corrective commits.
- Record any unavoidable CI limitation explicitly rather than claiming success.

## 8. Testing and acceptance criteria

Every implementation PR must include tests appropriate to its scope and update the checklist only when evidence exists.

### Compatibility

- Valid and invalid Skills fixtures, metadata handling, resource loading, and safe path resolution.
- Root/nested/multi-root AGENTS.md resolution with sibling isolation and deterministic precedence.
- Existing Recipe workflows remain unchanged.
- Existing MCP configuration, trust, fingerprint, OAuth, and connection behavior remain compatible.
- MCP capability negotiation and supported operations are tested against protocol fixtures or a controlled test server.
- Built-in and MCP tools remain discoverable and invokable through the existing security path.
- Existing context providers/RAG continue to work; context budgets and invalidation are tested.

### Security

- No trust bypass via Skill metadata, instruction files, plugin manifests, or MCP discovery.
- No path traversal or unintended resource access.
- No secret/token leakage in logs or diagnostics.
- No new execution privileges inferred from descriptive metadata.
- All tool calls remain subject to existing permissions and terminal/file security.
- Workspace trust and changed-server fingerprint behavior have regression tests.

### Quality and delivery

- Unit, integration, contract, and end-to-end tests are added where appropriate.
- Existing tests remain green.
- Type checks, lint, packaging/build, and relevant CI workflows pass.
- User-facing configuration and migration behavior is documented.
- No unrelated dependency or lockfile churn.
- The checklist links to concrete tests, commits, files, or CI runs for completed items.

## 9. Agent operating instructions

Any AI agent implementing this plan must:

1. Read this plan and the companion checklist before making changes.
2. Re-audit the current target branch; this plan is guidance, not proof that code remains unchanged.
3. Select one scoped PR/workstream and state its acceptance criteria before implementation.
4. Inspect existing implementations and extend them; do not create parallel subsystems without a documented reason.
5. Preserve backward compatibility and all security invariants.
6. Keep unrelated dependency, lockfile, formatting, and refactoring changes out of scope.
7. Run focused tests and relevant CI before pushing; never report unverified checks as passing.
8. Update the checklist in the same PR as implementation, with evidence and commit/PR references.
9. Mark an item complete only when its acceptance criteria are met and evidence is linked. A merged planning document or a partial implementation is not completion.
10. If the code contradicts this plan, stop and document the discrepancy in the PR/checklist rather than silently broadening scope.

## 10. Reference standards

- Agent Skills: https://agentskills.io/specification
- AGENTS.md: https://agents.md/
- Model Context Protocol: https://modelcontextprotocol.io/specification
- MCP TypeScript SDK: https://github.com/modelcontextprotocol/typescript-sdk
- MCP Skills extension: https://github.com/modelcontextprotocol/ext-skills
- Agent2Agent (A2A): https://a2a-protocol.org/latest/specification/
- OpenTelemetry: https://opentelemetry.io/docs/

Re-check the current versions and compatibility status of external specifications during the audit PR. Do not pin implementation decisions to stale assumptions.

## 11. Multi-agent orchestration and child PR map

**This PR (#57) is the primary entry point and orchestration hub.** Agents must start here, read the plan, and use the companion checklist as the single source of implementation progress. The child PRs are deliberately small workstream handoffs so separate agents can work concurrently without turning the project into one oversized PR.

### Child PR map

| Child PR                                                 | Workstream                                          | Plan mapping                      | Checklist mapping                  | Dependency / coordination                                 |
| -------------------------------------------------------- | --------------------------------------------------- | --------------------------------- | ---------------------------------- | --------------------------------------------------------- |
| [#58](https://github.com/bhomaidan1990/continue/pull/58) | P0.1 architecture audit (audit-only)                | §5 Workstream 0                   | P0.1                               | First; no runtime implementation                          |
| [#59](https://github.com/bhomaidan1990/continue/pull/59) | P0.2 capability metadata/discovery foundation       | §3.1, §5 Workstream 1             | P0.2                               | Use audit findings from #58                               |
| [#60](https://github.com/bhomaidan1990/continue/pull/60) | P0.3 Agent Skills compatibility                     | §5 Workstream 2                   | P0.3                               | Coordinate with #59; avoid parallel registry abstractions |
| [#61](https://github.com/bhomaidan1990/continue/pull/61) | P0.4 AGENTS.md and scoped rule resolution           | §5 Workstream 3                   | P0.4                               | Coordinate with #59; independent of Skills implementation |
| [#62](https://github.com/bhomaidan1990/continue/pull/62) | P0.5 MCP audit and adapter boundary                 | §5 Workstream 4 (adapter/audit)   | P0.5                               | Coordinate with #59; preserve current trust/auth          |
| [#63](https://github.com/bhomaidan1990/continue/pull/63) | P0.6 MCP features and security regression coverage  | §5 Workstream 4 (feature portion) | P0.6                               | Depends on #62 adapter decisions/contract                 |
| [#64](https://github.com/bhomaidan1990/continue/pull/64) | P0.7 unified tool discovery and context integration | §5 Workstream 5                   | P0.7                               | Coordinate with #59, #62, and #63                         |
| [#65](https://github.com/bhomaidan1990/continue/pull/65) | P0.8 end-to-end integration and release gates       | §6 and §8                         | P0.8 + cross-cutting release gates | Integrate after #60-#64 are available/merged              |

All child PRs targeted `devel` and began as draft handoffs under `docs/architecture/agent-workstreams/`. The checklist records the reviewed heads, merge commits and release evidence. The briefs describe the original assignments, not current status.

### Recommended parallel execution

1. Start #58 first for a fast evidence-backed audit. #59 can begin contract design after reviewing its findings.
2. #60, #61, and #62 can run as separate focused agents once the shared metadata/API direction from #59 is clear. Agents may do independent code/test reconnaissance earlier, but should not invent incompatible shared abstractions.
3. #63 can prepare test inventory in parallel, but protocol feature changes should follow #62's adapter decisions.
4. #64 can inspect existing tool/context integration in parallel; coordinate shared metadata and MCP interfaces with #59/#62/#63.
5. #65 is the integration/release gate. It may prepare a test strategy early, but final integration depends on the focused workstreams.

### Required coordination protocol

- **Primary entry point:** PR #57. Every agent must read its plan, this orchestration map, and the checklist before changing code.
- **Single progress ledger:** `docs/architecture/capability-platform-checklist.md` in the primary PR branch. Do not create per-agent competing progress trackers.
- **Checklist ownership:** each child agent updates only its mapped checklist section and the cross-cutting gates it can substantiate. Include child PR link, implementation commit(s), changed files, exact tests/CI links, and notes. If agents cannot safely push to the primary branch, they must submit a precise checklist patch in their child PR for the primary orchestrator to apply.
- **Status discipline:** child PR existence means NOT STARTED. Use IN PROGRESS for partial work; COMPLETE only after every mapped acceptance criterion is met and evidence is verifiable. Keep blockers/deferred decisions explicit.
- **Conflict avoidance:** assign one owner per child PR; coordinate shared types and interfaces in PR comments before editing overlapping files. Avoid cherry-picking the same implementation into multiple children.
- **Dependency discipline:** do not merge dependent work ahead of prerequisites. Prefer focused PRs targeting `devel`; if a true code dependency requires stacking, document the base-branch change and keep the diff reviewable.
- **Review/merge gate:** child PRs remain draft until their scope is implemented, tests and required CI pass, security invariants are reviewed, and checklist evidence is added. Only the repository owner/reviewer decides when to mark ready or merge.
- **No false progress:** draft creation, planning, an agent's assertion, or a passing unrelated CI run is not implementation evidence.

### Agent assignment handoff

The PR description and each child handoff file identify scope, plan/checklist mapping, dependencies, acceptance criteria, and mandatory agent workflow. Assign one agent to each child PR. Agents should communicate blockers and shared-interface decisions in the child PR discussion, while architectural decisions affecting multiple workstreams are escalated to PR #57.

Child handoff briefs:

- `docs/architecture/agent-workstreams/p0-01-audit.md`
- `docs/architecture/agent-workstreams/p0-02-registry.md`
- `docs/architecture/agent-workstreams/p0-03-skills.md`
- `docs/architecture/agent-workstreams/p0-04-rules.md`
- `docs/architecture/agent-workstreams/p0-05-mcp-adapter.md`
- `docs/architecture/agent-workstreams/p0-06-mcp-features.md`
- `docs/architecture/agent-workstreams/p0-07-tools-context.md`
- `docs/architecture/agent-workstreams/p0-08-integration.md`

P1 plugin work and P2 A2A/marketplace work remain intentionally unspawned until P0 contracts stabilize and there is an explicit decision to start them.
