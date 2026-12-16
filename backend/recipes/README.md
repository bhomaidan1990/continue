# Recipes

YAML-packaged agent workflows, launched explicitly from Settings → Recipes
or with `/recipe <name> key=value ...`. Design adapted from
aaif-goose/goose (Apache-2.0) recipes; reimplemented in TypeScript, no
goose code or branding copied.

## Locations

- Global (user-owned): `~/.continue/recipes/*.yaml`
- Workspace (repo-supplied): `<workspace>/.continue/recipes/*.yaml`

Listing/parsing a recipe never executes it. Workspace recipes are badged in
the GUI, symlinked workspace recipe files are skipped, and a workspace
recipe cannot shadow a global recipe of the same name for `/recipe` lookup
(explicit GUI launch by path still works).

## Schema

```yaml
version: 1
name: review-change
description: Review a branch or PR
model: LFM-3 Coder # configured chat model title or model id (optional)
mode: agent # chat | agent | plan (optional)
mcpServers: [github] # names/ids of already-configured servers only
contextProviders: [codebase] # or [{ name: file, query: src/index.ts }]
params:
  - name: target
    required: true
    description: Branch or PR to review
  - name: depth
    type: select # string | number | boolean | select
    options: [quick, deep]
    default: quick
prompt: |
  Review {{target}} at {{depth}} depth. Extra context: {{input}}
subrecipes: # v1: sequential steps in one session, in order
  - recipe: summarize # another recipe by name
    params: { topic: "{{target}}" }
  - name: Wrap up
    prompt: Report findings for {{target}}.
```

Goose-style aliases `parameters:` and `activities:` (inline step prompts)
are accepted. Unknown top-level fields are an error, and invalid YAML is
reported in the GUI with file and line.

## Trust rules

- A recipe may only _name_ MCP servers and context providers that are
  already configured. Defining a server (`command:`/`url:`) inside a recipe
  is rejected, so recipes cannot bypass MCP workspace trust or tool
  pinning, and launching never starts/trusts a server on a recipe's say-so.
- Launch validation is fail-closed: an unconfigured model, a missing or
  disconnected MCP server, or an unknown context provider refuses the
  launch with a visible error instead of silently using other tools.
- `mcpServers: []` removes MCP discovery/invocation for the session;
  omitting the field inherits current MCP access.
- Normal tool approval policies still apply to everything the agent does.

## Known v1 limits

- Subrecipes run as sequential steps in a single session on the top-level
  recipe's model/mode (a differing subrecipe model is reported as a
  warning, not switched mid-run).
- MCP restriction is enforced in the GUI tool list; core `search_mcp_tools`
  discovery still searches all connected servers, so the prompt-level
  restriction plus tool-group policy is not yet a hard core-side filter.
