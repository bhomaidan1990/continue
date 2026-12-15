# Phase 3 slice 3H — Indexed session search + memory injection (mini-design)

Base: `devel` @ `f96ce7084`. Branch: `feat/indexed-session-search` (draft, no
merge without Belal). Compare:
https://github.com/bhomaidan1990/continue/compare/devel...feat/indexed-session-search?expand=1

Design adapted from aaif-goose/goose (Apache-2.0), session search
(`crates/goose/src/session/chat_history_search.rs`) and memory extension
(`crates/goose-mcp/src/memory`). Reimplemented in TypeScript; no goose
branding.

## Context (PR-H gaps)

PR-H shipped session search/export/auto-name + memory store/GUI/tools, with
two known gaps: search loaded **every** session file per query
(`searchSessions` in `sessionSearchExport.ts`), and memory facts were never
injected into a request (only recallable via tool/GUI). This slice closes
both.

## 1. Incremental indexed search (`core/util/sessionIndex.ts`)

- Persisted inverted index at `~/.continue/sessions/search-index.json`
  (atomic write, `0600`; same sensitivity as sessions — it holds term
  counts plus a capped 8k-char head excerpt per session for snippets).
  `clearAll` removes it with the sessions folder.
- `HistoryManager.search` = `index.sync(...)` + `index.search(...)`.
  Sync loads a session file **only** if it is new, explicitly invalidated
  (in-process `save()` invalidates exactly that session — cheap, no
  tokenizing on the autosave path), or its fingerprint (`size:mtimeMs`)
  changed. Unchanged sessions are not read; a repeat query reads zero
  session files (perf-sanity test asserts loader counts over 203 sessions,
  not wall-clock alone). Deleted/missing sessions are pruned.
- Query touches only vocabulary/postings. AND semantics, case-insensitive,
  title matches weigh 10×, body count capped at 20/term (same scoring as
  before). A query term matches indexed tokens it is a **prefix** of
  (`token` → `tokenizer`, preserving the old substring behaviour for word
  starts); infix matches (`kenizer`) no longer match — deliberate,
  documented change. Unicode tokenization (`\p{L}\p{N}_`).
- Caps: 200k indexed chars/session, 20k distinct terms/session, 16 query
  terms, 100 results. Text beyond the char cap is not searchable; snippets
  come from the head excerpt, so a match beyond 8k chars still ranks but
  its snippet may not show the term.
- Corrupt or version-mismatched index is discarded and rebuilt; session
  files are never touched by index recovery. Legacy load-all
  `searchSessions` remains exported for compatibility, marked do-not-use;
  `HistoryManager` no longer calls it. `search_sessions` tool and
  `history/search` protocol/GUI are unchanged (same result shape).
- Known limit: an external edit preserving both size and mtime is not
  detected until the session is saved in-process or the index is deleted.

## 2. Memory injection via one context-assembly API

- `core/memory/contextAssembly.ts` is the single assembly point:
  `assembleContextWithMemory(messages, facts)` (pure) /
  `assembleChatContext(messages)` (core entry, reads `MemoryStore`,
  degrades to no injection on read failure — memory must never break chat).
- Wired into both interactive chat paths: `llm/compileChat` (before
  pruning/accounting, so Context X-Ray counts the block as system tokens)
  and `llm/streamChat`. Injection is idempotent via the block heading, so
  the GUI flow (compile → stream precompiled) injects exactly once, while
  direct `streamChat` callers still get memory.
- Deliberately **not** injected: subagent `delegate` (isolation is the
  point) and scheduler/headless runs (unattended; recipe prompt only), and
  the legacy slash-command path. Memory is interactive-chat context.
- Caps: ≤50 facts, ≤4,000 chars total, ≤500 chars/fact (truncated),
  most-recently-updated wins. Block is framed as background facts, not
  instructions. Facts are single-line sanitized so a fact cannot forge the
  block heading or extra prompt structure.
- Secret refusal, two layers: `MemoryStore.add/update` already refused
  secret-looking facts (patterns extended: Google API key, GitLab/npm
  tokens, ASIA keys, URL credentials, `client_secret`/`refresh_token`
  assignments); assembly re-screens every fact with `detectSecret`, so a
  hand-edited `memory.json` cannot smuggle a secret into a request.
  Refused fact ids are reported in the assembly result; the secret text
  never enters the messages. Facts remain visible/deletable in the GUI.

## Tests (light only)

Targeted vitest only — no full builds/E2E/Ollama/Xvfb/ai-pc/native CI:
`sessionIndex` (semantics/prefix, perf-sanity loader counts, restart
persistence + `0600`, prune, corrupt-index rebuild, caps),
`contextAssembly` (injection, idempotency, secret deny, heading-forgery
deny, caps/newest-wins), `memoryStore` (extended secret deny list),
`sessionSearchExport` (unchanged legacy behaviour). 25/25 pass.
`core` `tsc --noEmit`: no errors in touched files; 2 pre-existing errors in
untouched `config/yaml/loadYaml.ts` under the symlinked sibling
`node_modules`. `history.test.ts` not run (writes to the real
`~/.continue`). GUI click-through (search UI, memory visible in a real
chat/X-Ray) remains for the E2E gate.
