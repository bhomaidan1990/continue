# Using capabilities in Continue

Type `@capabilities` in chat, search by name and select an entry. For example, select `skill: review` to see what the Skill is for, or `recipe: Release` to check where a workflow came from. Each selection adds at most 512 tokens of descriptive, untrusted metadata using the active model's tokenizer. It does not insert the Skill body, run a Recipe, read an MCP resource or call a tool. Use the existing file, codebase and MCP providers to retrieve content.

## Add a Skill

Create `.agents/skills/review/SKILL.md`:

```markdown
---
name: review
description: Review a proposed change and its tests.
---

Check the changed behavior against the tests. Read references/checks.md if needed.
```

Ask the agent to use `review`. The `read_skill` tool takes `skillName: review` and returns the instructions and a list of supporting files. To read a listed file, request the same Skill with `resourcePath: references/checks.md`. Paths must stay inside the Skill. Symlinks are skipped and scripts are never executed by the loader.

Discovery checks `.continue/skills`, `.agents/skills`, then `.claude/skills` in workspace order for each location. User locations follow: `~/.continue/skills`, `~/.agents/skills`, `~/.claude/skills`. `CONTINUE_GLOBAL_DIR` replaces `~/.continue`. The first valid definition wins; duplicates and malformed definitions appear in configuration diagnostics.

To migrate older Skills, put each `SKILL.md` inside its own directory. Match `name` to that directory using 1-64 lowercase ASCII letters, digits or single internal hyphens. Supply a nonempty `description` of at most 1024 characters. Optional fields include `license`, `compatibility` (up to 500 characters), `metadata` and `allowed-tools`. Unknown frontmatter is preserved. `allowed-tools` grants no permissions. A second `SKILL.md` inside a Skill is a resource, not another Skill.

## Scope instructions to files

Place plain Markdown at the workspace root or in a subdirectory. In each directory the first existing file wins: `AGENTS.md`, `AGENT.md`, then `CLAUDE.md`. For `src/api/index.ts`, instructions apply from the root, then `src`, then `src/api`. A sibling such as `src/web` does not apply. Use the more specific file to refine broader instructions. Continue keeps the applicable text in order; it does not rewrite conflicting instructions.

The root file applies without an attachment in a single-root workspace. With multiple roots, attach the target file so its URI identifies the workspace. Continue does not apply every root to an ambiguous relative path. The Rules settings can disable individual scoped files. Existing `.continuerules`, `.continue/rules`, colocated `rules.md` and Markdown frontmatter filters remain supported. Instructions cannot override runtime permissions.

Desktop watches workspace capability files. After editing user-level files, moving an entire folder or missing a file event, refresh the configuration profiles to rescan.

## Recipes, tools and MCP

Recipes remain explicit workflows. Keep `.yaml` or `.yml` files in `.continue/recipes` in the project or user directory. For example, save `release.yaml` with:

```yaml
name: Release
prompt: Draft the release notes.
```

Launch it through Recipes or `/recipe release`. User Recipes take precedence in name-based lookup. Selecting a Skill or a Recipe summary does not start a workflow.

Keep existing Continue MCP configuration, `.mcp.json` or `.cursor/mcp.json`. Workspace servers still require approval, including renewed approval when their trusted definition changes. A server connection is not permission to run its tools. Only connected servers contribute live tool and resource metadata. Use the existing MCP tool search and invocation flow for tool schemas and calls. Tool, file and terminal policies still apply.

Tools, resources, templates and prompts support pagination and negotiated list updates. The adapter supports progress and cancellation; cancellation cannot undo work already performed. Tools requiring task execution are unavailable. See [MCP support and limitations](../backend/context/mcp/FEATURES.md) for transport, authentication and unsupported client features. Avoid putting credentials in names or descriptions: these fields can be shown to a model.
