# Intensive test report — Continue 2.2.0 (2026-12-13, Alienware)

Installed `continue.continue@2.2.0` (only version present, no stale folders),
full VS Code quit/reopen, Continue activated, GUI rendered cleanly, no Continue
errors in the fresh-session log. Model: LFM-3 Coder F16 via Ollama, loaded in
VRAM with context 32768.

| Area                            | Result                                                                                                                                                                                                                                                                                  |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Plan mode                       | Pass: listed/read files via tools with approval, created no file, produced final plan (needed a follow-up; first turn ended on tool calls)                                                                                                                                              |
| Agent mode                      | Pass: created file with exact content via tool after Accept, verified on disk                                                                                                                                                                                                           |
| Bash (`run_terminal_command`)   | Pass: `pwd; ls; git branch; git log -1` exact output; `mkdir` + write `app.py` + `cd` + run printed `smoke-dir-ok`; `tree -L 2` summarized correctly                                                                                                                                    |
| Git                             | Pass via terminal tool (branch, log, status). No dedicated git tool; `@diff`/`@commit` providers configured                                                                                                                                                                             |
| Internet                        | Pass: `fetch_url_content` fetched GitHub API latest release (tag + date correct). `search_web` tool and `@web`/`@url` providers also configured                                                                                                                                         |
| Folder tree / context providers | 18 providers configured (`tree`, `folder` recursive retrieval, `codebase`, `repo-map`, `search`, `diff`, `commit`, `terminal`, `web`, `url`, …). Tree is **not** injected by default; it is an `@`-mention provider. Agent gets structure on demand via `ls`/`view_subdirectory`/`tree` |
| RAG (`codebase` tool)           | Mixed: embeddings populated (2,470 LanceDB rows, 4,289 chunks), but exact-symbol query returned an irrelevant chunk; model recovered via `grep_search` and cited exact definition/usage paths. Semantic retrieval works, exact-symbol retrieval is weak                                 |
| Vision                          | Pass: `lfm3-vl` (image_input) read a test image exactly ("VISION OK 42") via Ollama. GUI paste-attach not verified (renderer hung under load)                                                                                                                                           |
| Indexing/embeddings             | Pass: LanceDB rows and chunks actually populating                                                                                                                                                                                                                                       |

## Issues found and fixed in this PR

- Terminal tool output leaked ANSI color codes (e.g. from `tree`) into model
  context and GUI. Fixed: strip ANSI escapes in `runTerminalCommand`
  (+ unit tests, passing).
- Sidebar webview could clip horizontally, pushing Enter/Accept off-screen.
  Fixed: `max-width: 100vw; overflow-x: hidden` on html/body/#root.
- `read_file` on a wrong absolute path returns an empty tool result in the
  session instead of a visible error (model recovered with relative paths).
  Noted, not fixed here.
- VS Code renderer hung twice under heavy parallel load (load avg ~8);
  recovered via Reopen. Not attributed to Continue alone.

## Versioning

Version is 2.2.0: major raised to 2, minor/patch preserved (never 0.x,
never reset to 2.0.0). CI floors the calculated major at 2 the same way
(v0.2.1 → v2.2.1), so releases stay above Marketplace 2.1.0 and auto-update
cannot replace the fork. Note: the last published release still carries the
old v0.2.0 tag; the next release will use the new logic.
