# Agent Workstream: p0-07-tools-context

> **Parent / orchestration PR:** [#57 — Capability Platform Modernization Plan](https://github.com/bhomaidan1990/continue/pull/57)
>
> **Canonical plan and progress tracker:** `docs/architecture/capability-platform-checklist.md` on the parent PR branch.
>
> The parent checklist remains the single progress ledger; this file records P0.7 implementation decisions and evidence.

## Scope

Integrate tool discovery metadata, Skills, scoped rules, Recipe suggestions, context-provider metadata, and MCP discovery metadata into Continue's existing context-provider mechanism. Preserve model-facing tool names and authorization/security paths. Use progressive disclosure, tokenizer-backed budgets, provenance, and fresh discovery on each request. Do not build a second RAG/tool framework.

## Dependencies and coordination

- P0.2 (#59) is merged. Consume its `discoverSkills`, `discoverTools`, `discoverMcpServers`, adapters, and registry contract as-is.
- P0.5 (#62) is merged and publishes the `McpServerAdapter` / `mcpTransportKind` contract in `core/context/mcp/mcpAdapter.ts`. P0.7 consumes server status through the P0.2 discovery helper, which projects the stable adapter map.
- P0.6 (#63) is merged. P0.7 consumes the stable `McpServerAdapter` snapshot through `MCPManagerSingleton.getAdapters()`. The adapter owns paginated resource/resource-template discovery and refreshes its current arrays on `list_changed`; P0.7 reads those arrays on every discovery request.
- MCP tool identity comes from the existing canonical `decodeMCPToolUri` codec and is accepted only for connected servers. MCP resource identity is derived from the stable adapter server ID plus the resource URI/template; it is not inferred from mutable display names. Resource URIs remain local metadata and are redacted from model-visible summaries.
- No edits to P0.5/P0.6-owned MCP files, `callTool`, or authorization/trust enforcement. Existing `callTool`, permissions, terminal security, and workspace trust remain authoritative.

## Implementation decisions

- Adds an opt-in `@capabilities` submenu through the existing context-provider registry and default provider loader.
- Reuses P0.2 `discoverSkills`, `discoverTools`, `discoverMcpServers`, `CapabilityRegistry`, and existing Skill/Recipe/rule/context-provider sources.
- Projects runtime-configured tools, preserving model-facing names. MCP tool descriptors use stable server/tool identity and are included only while their server is connected.
- Projects connected MCP server status and existing resource/resource-template submenu metadata. MCP resource discovery reads only the existing cached submenu snapshot; it never calls `getContextItems`, reads resource content, starts a server, or makes a network request.
- Disabled, invalid, disconnected, and otherwise unavailable MCP servers are excluded along with their tools/resources. Invalid/disabled Skills and other invalid/disabled descriptors are also excluded.
- Discovery is metadata-only. It does not call `preprocessArgs`, `evaluateToolCallPolicy`, a tool, or a context provider's `getContextItems`.
- Registry ordering and precedence are retained. Unknown validation remains available only for legacy providers without validation metadata; connected MCP resource descriptors use valid server identity.
- Progressive disclosure exposes compact submenu metadata and adds only the selected descriptor summary to model context.
- Selected summaries are capped at 512 tokens with the active model tokenizer. Provenance, source, scope, identity, status, and collision outcome are retained; credential-like text is redacted; rule bodies, Skill content, Recipe prompts, tool arguments, permission grants, and MCP resource URIs are not included.
- No additional capability cache is retained. Each request re-discovers Skills, rules, Recipes, tools, config, and the current adapter resource/resource-template arrays. P0.6 list_changed updates are therefore visible on the next capability discovery request.

## Acceptance status

- [x] Integrate built-in/config-dependent and connected MCP tool/server discovery through the P0.2 and P0.5 public surfaces.
- [x] Separate discovery from invocation and preserve existing authorization/execution paths.
- [x] Preserve existing model-facing tool names and reuse Skills, rules, Recipe, context-provider, and MCP resource loaders.
- [x] Add progressive disclosure, tokenizer-backed per-item budgets, provenance, redaction, and fresh discovery.
- [x] Full MCP resource/resource-template discovery consumes the P0.6 paginated provider snapshot without duplicating protocol code.
- [x] Focused tests cover discovery, context projection, redaction/budgets, non-invocation, and the existing MCP invocation/name path.

## Implementation and validation record

- Owner: ChatGPT implementation session (claim comment [7761420240](https://github.com/bhomaidan1990/continue/pull/64#issuecomment-7761420240)).
- PR: [#64](https://github.com/bhomaidan1990/continue/pull/64), intentionally draft.
- Files: `core/context/capabilityContext.ts`, `core/context/capabilityContext.vitest.ts`, `core/context/providers/CapabilityContextProvider.ts`, `core/context/providers/CapabilityContextProvider.vitest.ts`, `core/context/providers/index.ts`, `core/config/loadContextProviders.ts`, `core/config/loadContextProviders.vitest.ts`, and `.github/workflows/pr-checks.yaml`.
- Tests: focused Vitest coverage for P0.2 discovery integration, Skills/rules/Recipe/context-provider aggregation, built-in/custom/MCP tools, connected/disconnected MCP server/resource filtering, stable MCP identity, no resource reads/tool invocation, deterministic ordering, provenance/redaction, tokenizer budgets, default provider registration, and re-discovery/invalidation.
- Local tests: not run; this session has no local repository checkout/runtime. Do not claim local validation.
- CI: previous full run [49738659589](https://github.com/bhomaidan1990/continue/actions/runs/49738659589) passed Core type-check, retrieval tests, focused capability context integration tests (including existing MCP call/name tests), formatting, and dependency audit on the pre-rebase tree. Re-run all required checks on the rebased final head before marking ready for review.
- No remaining P0.5/P0.6 dependency for P0.7's code path. P0.7 consumes the merged paginated MCP provider snapshot and does not edit P0.5/P0.6-owned files.
