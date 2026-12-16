# P0.1 — Capability Platform Architecture Audit

**Audit target:** devel at b9f455aaf80cc282a45ace06bfa7730c33675003 (2026-12-15)  
**Scope:** read-only source, configuration, test, GUI, CI, and security audit.  
**Status:** findings recorded; implementation decisions and regression tests are assigned to dependent workstreams.  
**Audit-only:** no runtime behavior, dependency, generated artifact, or lockfile is changed by this PR.

## 1. Executive summary

Continue already has substantial, specialized implementations for Skills, rules, Recipes, MCP, tools, permissions, and retrieval. The modernization should extend those implementations rather than introduce parallel loaders, registries, execution engines, authorization paths, or RAG systems.

The highest-impact gaps confirmed in the inspected baseline are:

1. **Agent Skills:** the existing loader supports Continue and Claude-style directories and progressive disclosure, but validates only name and description; supported optional metadata is discarded by the current Zod projection. The current discovery list does not include .agents/skills/. No dedicated Skills loader tests were found in the repository tree.
2. **AGENTS.md:** root-file loading is incomplete. The fallback loop exits after checking the first filename, and loading stops after the first workspace root that yields a file. Nested instruction files are not discovered by this loader. The current path-scope matcher for colocated rules.md files uses a directory-name substring heuristic rather than an ancestor-path check, which can match unrelated paths containing the same directory name.
3. **Recipes:** this is already a distinct, explicit workflow abstraction with YAML validation, bounded file loading, symlink rejection for workspace recipes, collision handling, and launch/trust checks. It should remain separate from Skills.
4. **MCP:** the repository has a substantial TypeScript SDK v1 integration, several transports, JSON/YAML config compatibility, trust/fingerprint/disabled-state persistence, OAuth, secret resolution, and tool permission enforcement. However, the current client declares no client capabilities and the connection loader only visibly enumerates tools, resources/resource templates, and prompts. Notification handling is still a TODO. The checked-in SDK is v1.32.2, whose maintenance line implements the 2025-11-25 protocol, whereas the current SDK v2 is the stable line for the 2026-07-28 specification. This is a compatibility decision for #62/#63, not a reason to perform an unscoped migration.
5. **Tools and context:** Continue already has a built-in tool catalog, MCP tool search, an existing callTool dispatch path, permission policy, and hybrid full-text/vector retrieval. Capability discovery should feed these existing paths; invocation and authorization must not be duplicated.
6. **Testing:** MCP, rule resolution, Recipes, tool permissions, and retrieval have meaningful test suites. A dedicated Skills-loader suite is absent. Existing CI runs selected core checks; workstream owners must add focused tests and ensure the relevant test files are actually included in applicable CI commands.

## 2. Scope and method

Inspected the current devel tree at the commit above, including:

- core/config/markdown/, core/config/loadLocalAssistants.ts, and core/config/getWorkspaceContinueRuleDotFiles.ts
- core/llm/rules/ and core/config/profile/doLoadConfig.ts
- core/recipes/ and recipe launch/scheduler code
- core/context/mcp/, MCP JSON/YAML loading, trust, fingerprint, disabled state, OAuth, and secret resolution
- core/tools/, tool discovery/dispatch, permission modes, and terminal security
- core/context/providers/ and core/context/retrieval/
- MCP GUI settings components and relevant tests/workflows

The audit is based on source inspection and repository-tree/test inventory. It is not a claim that the full test suite or packaged application was executed. No runtime tests were run for this documentation-only PR.

## 3. Current architecture and source map

### 3.1 Agent Skills

**Existing implementation**

- core/config/markdown/loadMarkdownSkills.ts
  - skillFrontmatterSchema currently requires only non-empty name and description.
  - Loads Continue-style skill folders through getAllDotContinueDefinitionFiles(..., "skills"), covering workspace .continue/skills and global ~/.continue/skills.
  - Also scans workspace .claude/skills and the global skills directory.
  - Selects files ending in SKILL.md, parses Markdown frontmatter, and lists supporting files from the skill directory.
- core/tools/definitions/readSkill.ts exposes skill names/descriptions in the model-facing tool definition.
- core/tools/implementations/readSkill.ts loads a selected skill's instructions on demand and returns supporting-file paths for later use through normal file-reading tools.
- core/tools/builtIn.ts and core/tools/callTool.ts register and dispatch read_skill.

**Confirmed gaps / risks**

- The Zod schema contains only name and description; parsing frontmatter through this schema does not preserve the full standard metadata object. Fields such as license, compatibility, metadata, and experimental allowed-tools need an explicit preservation strategy.
- The current schema does not enforce Agent Skills constraints for the name (syntax, length, and matching the containing directory) or description length.
- .agents/skills/ is not among the inspected discovery roots. Whether Continue should support it should be decided against the official standard's format and ecosystem conventions, without assuming the format itself mandates one discovery location.
- The loader enumerates supporting files but has no explicit Skills-specific canonical-path containment check in the inspected code. Verify walkDir symlink behavior and the normal file-read policy before claiming path traversal is fully prevented.
- No dedicated loadMarkdownSkills test file was found in the repository tree. Add fixtures for malformed frontmatter, optional/unknown metadata, duplicate names, multi-root discovery, nested resources, symlinks, and traversal attempts.

**Recommended owner:** #60 for Skills behavior. Consume #59's metadata contract only where appropriate; do not build a Skills registry or generic execution system.

### 3.2 AGENTS.md and rules

**Existing implementation**

- core/config/markdown/loadMarkdownRules.ts defines SUPPORTED_AGENT_FILES = ["AGENTS.md", "AGENT.md", "CLAUDE.md"], loads agent instruction files at workspace roots, and loads Markdown files under .continue/rules and .continue/prompts.
- core/config/markdown/loadCodebaseRules.ts walks workspace files looking for colocated rules.md and maintains a singleton CodebaseRulesCache with refresh/update/remove operations.
- core/config/getWorkspaceContinueRuleDotFiles.ts loads workspace-root .continuerules.
- core/config/profile/doLoadConfig.ts combines .continuerules, Markdown rules, and cached colocated rules into newConfig.rules.
- core/llm/rules/getSystemMessageWithRules.ts evaluates rule policies, globs, regex, and file applicability.
- core/context/providers/RulesContextProvider.ts exposes rules for explicit context selection.

**Confirmed gaps / risks**

- In loadMarkdownRules.ts, the break after the if (exists) block is inside the try and executes even when the candidate file does not exist. Therefore the current loop checks only the first candidate (AGENTS.md) rather than falling through to AGENT.md or CLAUDE.md.
- After finding an agent file, the outer loop breaks. Only the first workspace root with a matching file contributes an agent file; other roots are skipped.
- The agent-file loader checks workspace roots only. It does not discover nested AGENTS.md files for a target file.
- isFileInDirectory in getSystemMessageWithRules.ts normalizes separators but then tests whether the target path contains the basename of the rule directory followed by /. It does not establish a path-segment-aware ancestor relationship. Two unrelated directories with the same basename can therefore be treated as related. This is a concrete sibling/path-scope isolation risk requiring regression coverage.
- Existing tests include core/llm/rules/nestedDirectoryRules.vitest.ts, fileProtocolMatching.vitest.ts, getSystemMessageWithRules.vitest.ts, alwaysApplyRules.vitest.ts, and core/config/markdown/ruleCollocationApplication.vitest.ts. Expand these with same-basename sibling directories, multiple workspace roots, fallback filename behavior, nested instruction inheritance, and file deletion/rename invalidation.
- Preserve Continue-specific .continuerules, .continue/rules, prompt files, and colocated rules.md; do not replace them with a new rules subsystem.
- Rule instructions are context, not a runtime security boundary. Existing permission and terminal policies must remain authoritative.

**Recommended owner:** #61 for AGENTS.md/rule resolution. #61 should use the existing loaders/cache and coordinate shared metadata with #59.

### 3.3 Recipes

**Existing implementation**

- core/recipes/loadRecipes.ts loads global ~/.continue/recipes and workspace .continue/recipes YAML files.
- Per-directory limits are 200 recipes and 256 KiB per recipe.
- Workspace symlinked recipe files are skipped; non-regular files are ignored.
- Name collisions are explicitly marked, with global recipes winning name-based lookup rather than silently allowing a workspace recipe to shadow a user's global recipe.
- core/recipes/parseRecipe.ts validates the YAML schema, modes, parameters, subrecipes, and allowed top-level fields.
- Recipe parsing rejects embedded MCP server definitions; recipes can refer only to already-configured servers.
- Launch is explicit through the GUI or /recipe; loading is documented as inert.
- core/recipes/recipes.vitest.ts, core/scheduler/recipeApply.vitest.ts, and gui/src/components/Recipes/launchRecipe.test.ts provide existing coverage.

**Decision**

Keep Recipes distinct from Skills. Skills are progressive procedural knowledge/resources; Recipes are parameterized, explicit workflows with their own validation, launch, trust, and scheduler semantics. Skills may recommend a Recipe but must not trigger one implicitly.

### 3.4 MCP adapter, configuration, and security

**Existing implementation**

- SDK client and transports: core/context/mcp/MCPConnection.ts and MCPManagerSingleton.ts.
- OAuth: core/context/mcp/MCPOauth.ts.
- Secret resolution: core/context/mcp/resolveMcpSecrets.ts.
- Fingerprinting: core/context/mcp/mcpFingerprint.ts.
- Workspace trust and re-consent: core/context/mcp/workspaceTrust.ts.
- Disabled-server persistence and manager/UI operations: mcpDisabledStore.ts, mcpManager.ts, gui/src/pages/config/sections/McpSection.tsx, and mcpPinning.ts.
- JSON config: core/context/mcp/json/loadJsonMcpConfigs.ts.
- JSON loader supports workspace .mcp.json, .cursor/mcp.json, workspace/global .continue/mcpServers, Claude Code-like and Claude Desktop-like formats, and single-server JSON files.
- Continue YAML configuration is converted through existing YAML config parsing and normalization.
- Workspace server definitions are filtered through filterUntrustedWorkspaceServers; trust records bind server identity/source and a security-relevant fingerprint. Changed definitions produce a field-level diff and require re-consent.
- Disabled state is persisted; disabled connections stop advertising tools/prompts/resources.
- OAuth token acquisition/refresh and secret references are handled by existing dedicated modules.
- MCP tools are discovered by searchMcpToolsImpl; callTool checks the configured target, connected server, and current tool existence before dispatch.
- permissionModes.ts classifies MCP tools as unknown risk; MCP annotations are advisory, not a security boundary. Existing MCP pinning/base policy remains authoritative.

**Confirmed gaps / questions for #62/#63**

- The checked-in lockfile pins @modelcontextprotocol/sdk to 1.32.2. The official SDK documentation identifies v1.x as the maintenance line for the 2025-11-25 spec and v2 as the stable line for the 2026-07-28 spec, split into @modelcontextprotocol/client and @modelcontextprotocol/server. This is a real compatibility decision, but it does not justify a wholesale migration without a feature/compatibility matrix and a scoped test plan.
- MCPConnection constructs the client with capabilities: {}. No client-side elicitation/task capability is declared in the inspected constructor. Do not advertise or accept server-initiated features unless their handler, UI/consent model, and tests exist.
- After initialization, the connection loads server tools, resources/resource templates, and prompts. The code contains a TODO for registering notification handlers. Confirm list-changed notifications, progress, cancellation, logging, completions, and pagination behavior against the SDK version actually used. The call sites shown do not implement explicit cursor loops; verify whether the SDK method itself paginates before treating it as supported.
- The 2026-07-28 MCP specification changes the feature landscape: roots, sampling, and logging are deprecated (not simply removed); tasks moved to an official extension; the base protocol includes multi-round-trip requests. Avoid implementing stale protocol checklists without checking the selected protocol version and SDK API.
- Continue currently supports stdio, Streamable HTTP, legacy SSE, and a WebSocket transport path. WebSocket is not one of the two standard transports emphasized by the current MCP specification; preserve it as an existing compatibility path unless the adapter owner makes a documented decision.
- Add contract tests for server/client capability negotiation, current and previous protocol versions, pagination, list-changed notifications, timeout/cancellation, transport fallback, OAuth refresh, changed fingerprint/re-consent, disabled persistence, secret redaction, and tool authorization.
- Review stdio stderr exposure in diagnostics/status and ensure no credentials or tokens can be leaked.

**Security invariants to preserve**

- Workspace trust is a start gate, not a blanket grant of unrestricted tool permissions.
- Fingerprint changes to execution/connection/authentication-relevant fields require re-consent.
- Disabled state survives reload and removes server capabilities from model-facing discovery.
- Secret resolution remains centralized; secrets must not be copied into fingerprints, logs, or diagnostics.
- MCP tool invocation must remain behind existing pinning, permission, and terminal/file security checks.

**Recommended owners:** #62 owns the adapter boundary and compatibility decision. #63 owns protocol feature work and security regression tests, consuming #62's agreed adapter. #64 must use the existing tool dispatch/permission path.

### 3.5 Tools, context providers, and RAG

**Existing implementation**

- core/tools/builtIn.ts is the canonical built-in tool-name catalog.
- core/tools/index.ts builds base and config-dependent tool definitions, including read_skill, search_mcp_tools, and call_mcp_tool.
- core/tools/implementations/searchMcpTools.ts searches connected server tools and returns a bounded shortlist (maximum eight results) with server/tool identity and input schema.
- core/tools/callTool.ts dispatches built-in and MCP calls. For MCP calls it verifies the server ID/tool name are still configured, the connection is live, and the tool still exists.
- Permission and audit policy live under core/tools/permissions/; terminal/file enforcement remains in existing specialized implementations.
- RulesContextProvider.ts supports explicit rule context; MCPContextProvider.ts exposes MCP resources and resource templates.
- core/context/retrieval/retrieval.ts orchestrates the current retrieval pipeline. BaseRetrievalPipeline.ts uses existing full-text search and LanceDB/vector indexing, with reranking when configured.
- Retrieval has existing benchmark and unit coverage under core/context/retrieval/.

**Gaps**

- There is no single cross-capability metadata/discovery contract in the inspected code. Existing types and loaders are specialized and scattered. #59 should define only the minimal shared descriptive metadata needed to index/list/filter capabilities; it must not replace specialized execution semantics.
- Skill discovery currently occurs through the Skills tool definition and full instructions are loaded by read_skill; there is no evidence in the inspected context provider path that Skills are integrated into RAG or progressive capability summaries beyond that tool definition.
- MCP tool search is bounded but uses simple token matching and connected-server state; preserve it as the existing discovery mechanism while adding metadata/contract integration.
- Context assembly should add bounded summaries/provenance and load full details on demand. Do not inject all Skill bodies, all MCP tools/resources, or all rules into every prompt.
- Cache invalidation must account for file changes, config reloads, server connect/disconnect/disable/trust changes, and multi-root workspace changes.

**Recommended owner:** #64 for cross-capability integration, after #59/#62 interfaces are recorded. Do not create another RAG, tool registry, invocation path, or permission framework.

### 3.6 Data-flow and trust-boundary map

The following summarizes the inspected paths from persisted inputs to model-visible context or execution. It is an architectural map, not a claim that every path has identical runtime sequencing in every configuration.

| Capability                   | Input and loading path                                                                                                                                        | Model/context exposure                                                                                                                                                         | Execution or enforcement boundary                                                                                                                                    |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Skills                       | Workspace/global `.continue/skills` and workspace/global `.claude/skills` files → `loadMarkdownSkills.ts` parses frontmatter and enumerates supporting files. | `read_skill` definition exposes names/descriptions; `readSkill.ts` loads the selected instructions on demand.                                                                  | Supporting files are returned for later use through normal file-reading tools. Skill text and metadata do not grant permissions or execute scripts.                  |
| Agent instructions and rules | Workspace-root agent files and Continue rule locations → `loadMarkdownRules.ts`, `loadCodebaseRules.ts`, and config assembly.                                 | Rules are assembled into config and selected for the target file by `getSystemMessageWithRules.ts`; explicit rule context is also available through `RulesContextProvider.ts`. | Instructions influence model context only. Tool permissions, terminal policy, and file-access enforcement remain separate runtime controls.                          |
| Recipes                      | Global/workspace recipe YAML → `loadRecipes.ts` and `parseRecipe.ts`; schema and file constraints are applied during loading.                                 | Recipe metadata is surfaced to the GUI and explicit recipe-selection flows.                                                                                                    | Launch is explicit through the GUI or `/recipe`; parsing/loading alone is inert. Scheduler/launch trust checks remain authoritative.                                 |
| MCP                          | JSON/YAML server configuration → config normalization and trust filtering; server identity/fingerprint and workspace trust are checked before connection.     | `MCPConnection` loads server-advertised tools/resources/prompts; MCP search and context providers expose bounded tool/resource information.                                    | MCP tool calls flow through the existing tool dispatch and permission/security policy. Server annotations or instruction text do not replace Continue authorization. |
| Built-in and MCP tools       | Built-in catalog and connected MCP server metadata → tool-definition/discovery code.                                                                          | Tool definitions and MCP search expose callable names and schemas.                                                                                                             | Invocation is separate from discovery: `callTool` resolves the selected target and delegates through existing tool implementations and permission enforcement.       |
| Context and retrieval        | Existing context providers and retrieval pipeline consume workspace/configuration data and indexed content.                                                   | Context assembly and retrieval select bounded content for the model.                                                                                                           | Retrieval supplies context; it does not itself authorize tools or execute external actions.                                                                          |

**Trust-boundary summary:** workspace files and server-provided descriptions are inputs, not authority. Workspace MCP trust gates connection establishment; fingerprint changes can require renewed consent. Tool invocation remains subject to Continue's existing authorization and specialized execution controls. Skill/agent instructions and Recipe content cannot elevate those permissions. Secrets are resolved through the existing MCP secret-resolution path and must not be copied into fingerprints, logs, or diagnostics.

## 4. Compatibility references checked

### Agent Skills

The official [Agent Skills specification](https://agentskills.io/specification) defines a directory containing SKILL.md with YAML frontmatter. Required fields are name and description; optional fields include license, compatibility, metadata, and experimental allowed-tools. The name has format/length constraints and must match the parent directory name. Supporting files such as scripts/, references/, and assets/ are permitted. The format does not imply that scripts should execute automatically or that metadata grants runtime permissions.

### AGENTS.md

The official [AGENTS.md site](https://agents.md/) describes a plain Markdown instruction-file convention with no required fields or schema and documents nested instruction files for large repositories. It is not a protocol with a normative machine-readable resolver specification. Continue should implement and document its own deterministic scoping/precedence semantics while remaining compatible with the plain-text convention. The site describes nearest-file precedence; the implementation should not silently concatenate unrelated sibling instruction files.

### Model Context Protocol

The [current MCP specification](https://modelcontextprotocol.io/specification/2026-07-28) is version 2026-07-28. Its [overview](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/main/docs/specification/2026-07-28/basic/index.mdx) distinguishes required base protocol/versioning/message patterns from optional features. The [official TypeScript SDK repository](https://github.com/modelcontextprotocol/typescript-sdk) identifies v2 as the stable release line for this spec and v1.x as the maintenance line for 2025-11-25. The [v1 SDK docs](https://ts.sdk.modelcontextprotocol.io/) describe the older supported protocol line. The [2026-07-28 changelog](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/main/docs/specification/2026-07-28/changelog.mdx) records the changes relevant to tasks and multi-round-trip requests.

## 5. Existing test inventory

| Area              | Existing tests / evidence                                                                                                                                                                          | Audit gap                                                                                              |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Skills            | No dedicated Skills loader test found in the repository tree                                                                                                                                       | Add loader, metadata, discovery, resource safety, duplicate and progressive-disclosure fixtures        |
| Rules             | loadCodebaseRules.vitest.ts, ruleCollocationApplication.vitest.ts, nestedDirectoryRules.vitest.ts, fileProtocolMatching.vitest.ts, getSystemMessageWithRules.vitest.ts, alwaysApplyRules.vitest.ts | Add same-basename sibling isolation, multi-root AGENTS, nested AGENTS, filename fallback, invalidation |
| Recipes           | recipes.vitest.ts, scheduler/recipeApply.vitest.ts, gui/.../launchRecipe.test.ts                                                                                                                   | Preserve existing launch/trust behavior; extend only if implementation changes                         |
| MCP               | MCPConnection.vitest.ts, MCPManagerSingleton.vitest.ts, MCPOauth.vitest.ts, mcpFingerprint.vitest.ts, mcpManager.vitest.ts, mcpTrustIntegration.vitest.ts, JSON schema tests                       | Add negotiated-feature, pagination, notification, cancellation, and current-spec fixtures              |
| Tools/security    | callTool.mcp.vitest.ts, searchMcpTools.vitest.ts, mcpToolName.vitest.ts, permissions/autonomyPolicy.vitest.ts, permissions/permissionModes.vitest.ts, terminal security tests                      | Assert every new MCP/tool path retains existing permission and audit checks                            |
| Retrieval/context | context/retrieval/llmSelectChunks.vitest.ts, utils.vitest.ts, benchmark/evaluate.vitest.ts, plus context-provider code                                                                             | Add capability summary budget/provenance/invalidation integration tests                                |
| GUI               | MCP section, pinning, OAuth, and Recipe launch tests                                                                                                                                               | Verify packaged settings and workflows when affected                                                   |

## 6. CI and validation observations

- Root package.json is an npm workspace for core and gui; the root has format:check and desktop build/test scripts.
- .github/workflows/pr-checks.yaml runs dependency security audit, Prettier formatting, core type-check, retrieval tests, config schema tests, OpenAI adapter tests, and terminal security tests.
- The inspected core CI workflow does not explicitly list the Skills loader tests (none were found) or the complete MCP/rules/Recipes suites. Owners must confirm the relevant suites are run by another workflow or add focused CI coverage.
- This audit PR did not run code tests because it changes documentation only. The PR's formatting check is the applicable validation once the commit is pushed and CI reports.

## 7. Recommended implementation sequence and decisions

1. **#58 audit (this PR):** record source map, compatibility findings, concrete gaps, and test inventory. No runtime changes.
2. **#59 metadata/discovery:** define minimal typed descriptive metadata, stable identity/provenance/scope/status, deterministic collision reporting, and invalidation hooks. Do not introduce execution/authorization abstractions.
3. **#60 Skills:** extend loadMarkdownSkills; preserve optional/unknown metadata; validate spec fields; decide supported discovery roots; add path/symlink safety and a dedicated test suite.
4. **#61 Rules:** fix filename fallback and multi-root behavior; implement nested ancestor-scoped resolution with exact path-segment containment; define precedence and sibling isolation; preserve Continue rules and cache invalidation.
5. **#62 MCP adapter:** publish narrow adapter contract and protocol-version strategy. Decide whether v1 is sufficient for the required compatibility set or whether v2 migration is needed. Keep trust/OAuth/secrets/config behavior intact.
6. **#63 MCP features/security:** implement only verified negotiated features supported by the selected adapter/spec; add security regressions. Do not redesign #62's adapter or permission system.
7. **#64 tools/context:** consume #59/#62/#63 outputs; integrate metadata into existing search, context providers, and RAG with budgets and invalidation; preserve callTool and authorization.
8. **#65 integration:** end-to-end workflows, GUI/packaged behavior, full relevant test suites, CI evidence, docs, and final checklist reconciliation.

### Decisions requiring explicit coordination

- **D1 — Metadata identity:** how a capability ID is namespaced across workspace roots, global sources, and MCP server/tool identities; how collisions are reported without changing existing model-facing names.
- **D2 — Skill discovery roots:** support for .agents/skills/ and any additional standard ecosystem paths, plus precedence across global/workspace/Continue/Claude roots.
- **D3 — AGENTS semantics:** exact root/nested discovery, filename compatibility, multi-root isolation, ancestor concatenation order, and conflict behavior. The AGENTS.md convention does not prescribe a machine-readable schema.
- **D4 — MCP protocol target:** whether P0 targets 2025-11-25 compatibility on SDK v1, adopts SDK v2/2026-07-28, or uses a deliberately staged adapter supporting both. Record supported capabilities/transports explicitly.
- **D5 — MCP optional features:** whether elicitation/tasks are in P0; roots/sampling/logging are deprecated in the current spec and should not be prioritized as new work without a concrete compatibility requirement.
- **D6 — Invalidation:** identify existing file watcher/config reload/server lifecycle events to reuse; avoid a second watcher/cache service.
- **D7 — Context budget:** define a small metadata summary budget and activation threshold before exposing Skills/tool/resource detail to the model.

## 8. Non-goals and security guardrails

- No new universal capability executor.
- No duplicate Skills loader, rules loader, MCP client, tool registry, permission framework, or RAG subsystem.
- No automatic script execution from Skills.
- No permissions inferred from Skill metadata or instruction text.
- No sibling-directory instruction leakage or cross-workspace mixing.
- No MCP trust bypass, trust fingerprint downgrade, OAuth/secret bypass, or permission bypass.
- No arbitrary plugin code, marketplace, or external A2A implementation in P0.
- No speculative SDK/dependency upgrade, broad lockfile regeneration, or unrelated refactoring.

## 9. Audit acceptance status

| Acceptance criterion                                                                           | Result                                                                |
| ---------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| Actual behavior, paths, formats, tests, and trust boundaries documented                        | Recorded in sections 3 and 5                                          |
| Agent Skills, AGENTS.md, MCP protocol/SDK assumptions checked against authoritative references | Recorded in section 4                                                 |
| Existing abstractions vs. gaps and unresolved decisions identified                             | Recorded in sections 3 and 7                                          |
| Diff remains documentation-only                                                                | Yes; documentation files only in #58                                  |
| Runtime tests / full CI                                                                        | Not run by this documentation-only audit; formatting CI is applicable |

**Important:** this audit does not mark any implementation workstream DONE. The primary orchestrator must verify this document and update the canonical checklist with the audit commit and CI evidence.
