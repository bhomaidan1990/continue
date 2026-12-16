# Filesystem policy coverage and residual TOCTOU risk

Status: audited on `devel` a2a532cd3 (PR-1.1 workspaceFsPolicy merged;
PR-1.6 sensitive-path alignment reverted in b87d39d05 — the 1.1 denylist,
including the permission-audit log, is the sole sensitive-path rule and
hard-denies every actor).

**The app is not fully sandboxed.** This document records what is and is
not covered so that claim is never made on the basis of the policy alone.

## Covered: workspace access via workspaceFsPolicy + safeFs

`desktop/src/security/workspaceFsPolicy.ts` is the sole allow/deny
entry point for workspace paths. Callers:

- Engine `NodeIde` (`desktop/src/engine/NodeIde.ts`): read, write,
  delete, list, exists, stats, read-range. The `~/.continue` root is
  registered read-only there; sensitive paths inside it stay denied.
- Main-process workbench IPC `fs:list` / `fs:read` / `fs:write`
  (`desktop/src/main/main.ts`): workspace-only, `node_modules`
  denied.

Both now perform the actual I/O through
`desktop/src/security/safeFs.ts`, which mitigates the
authorize-then-open TOCTOU window: `O_NOFOLLOW` open of the canonical
path, re-authorization plus dev+inode comparison against a fresh lstat,
reads from the pinned fd, atomic temp-sibling writes (`O_EXCL|O_NOFOLLOW`)
with parent-inode re-verification immediately before rename, and
re-verification around list/delete.

### Residual TOCTOU (mitigated, not eliminated)

Node/Electron expose no portable openat2/dirfd-relative open, so
intermediate components are still resolved by name at open/rename/unlink
time. A concurrent local writer who can already write to the workspace
could still win a swap in the final instant before rename/unlink, or
replace an intermediate directory with another in-workspace directory
that passes re-authorization. On Windows `O_NOFOLLOW` is unavailable and
junction/reparse-point behavior is unverified (NOT RUN on Windows
hardware). Treat this as defense-in-depth against a concurrent local
actor, not as a closed race.

## Partially covered: core direct fs under the `~/.continue` allowlist root

Core cannot import the desktop policy. Core sites that construct fixed
names under the global Continue dir (`$CONTINUE_GLOBAL_DIR` or
`~/.continue`, via `backend/util/paths.ts`) are allowlist-by-construction:
config (`config/load.ts`, `config/util.ts`, `config/customProvider.ts`),
session history (`util/history.ts`, `util/sessionIndex.ts`), global
context, memory, scheduler store, subagent cards, MCP trust/disabled
stores, audit log, data log, index folder. These resolve by name with no
fd pinning; a symlinked component inside `~/.continue` is followed.

One input-derived name in this group is now runtime-checked:
`getSessionFilePath()` rejects traversal session ids and verifies
containment in the sessions folder (`backend/util/globalPathGuard.ts`), so a
hostile/corrupted session id cannot become an arbitrary-file
read/write/unlink through `history.ts`.

Desktop main-process direct fs is likewise fixed-name under Electron
`userData` (settings, secret store, installation id, edit-transaction DB)
or the global dir (managed `config.yaml`, plaintext-secret migration of
`.env`/`config.yaml`/`config.json` at the user's explicit request).
These are trusted-app paths, not model-reachable, and are not routed
through workspaceFsPolicy — routing them there would deny the app its
own `.env` migration. They are not fd-pinned either.

## Not covered

- Indexing internals that open files by path outside `ide.readFile`
  (e.g. `backend/indexing/CodebaseIndexer.ts` sqlite file handling,
  `continueignore.ts`, docs crawlers, tree-sitter WASM loading,
  `util/generateRepoMap.ts` stream, `data/devdataSqlite.ts`). Indexing
  reads of workspace file _contents_ go through `ide.readFile` and are
  therefore policy-checked; the index/database files themselves live
  under `~/.continue` and are name-resolved.
- Config/recipe/MCP loading of workspace- or user-specified paths
  (`backend/config/profile/*`, `backend/recipes/loadRecipes.ts` global-dir
  branch, `backend/context/mcp/*`): paths come from the user's own config
  and are read directly. Workspace recipe files go through
  `ide.readFile`/`ide.writeFile`; global recipe files do not.
- Anything a spawned process does (terminal tool, MCP servers, git,
  ripgrep): governed by the process-execution/permission layers, not by
  this fs policy. Ripgrep search results in particular can surface file
  _names_ the fs policy would deny reading; contents still require a
  policy-checked read.
- The inherited `backend/util/filesystem.ts` FileSystemIde base class:
  unchecked by itself; the desktop `NodeIde` overrides every fs method.
  Any future IDE implementation must do the same or route through the
  policy.
