# Phase 3 slice 3A: provider edit/remove

Base: `devel` `b8babc1d4`. Branch: `feat/provider-edit-remove`.
Compare/PR: https://github.com/bhomaidan1990/continue/compare/devel...feat/provider-edit-remove?expand=1

## Problem

Phase 1.3 (ADR-06) made the SecretStore (Electron `safeStorage`, no
plaintext fallback) the only place provider keys persist, and PR-A
custom providers write only `${{ secrets.NAME }}` references to
config. But edit/remove was incomplete:

- GUI custom providers were add-only: no list, edit, rotate, or
  remove; `config/deleteModel` removed the config entry and orphaned
  the stored secret.
- Desktop workbench providers could be disconnected, and
  `settings:saveProvider` accepted an `id`, but the UI never sent one
  (no edit), there was no clear-key, and an unknown `id` silently
  created a new provider.

## Design

Two surfaces, one secret lifecycle. Keys are write-only everywhere:
UI payloads carry `hasKey` only — never a value, secretRef, or secret
name. Secrets are never logged (new message types added to the
engine log-scrub list; errors name providers, not keys).

### GUI custom providers (core + main + gui)

- `config/listCustomProviderModels` → entries with
  `{name, model, apiBase, contextLength?, hasKey, plaintextKey?}`.
  `plaintextKey` flags a legacy literal key for explicit migration in
  desktop Settings; the value is never returned and edit never
  silently migrates or drops it.
- `config/updateCustomProviderModel {original, name, apiBase, model,
contextLength?, apiKey?, clearKey?}`. Identity is the listed
  `{name, model, apiBase}`. Blank token keeps the current key
  (reference carried over byte-for-byte, so renames keep resolving);
  a new token is intercepted by desktop main into the SecretStore
  under the name derived from the edited provider and config gets
  only the reference (rotation); `clearKey` drops the config field.
- `config/removeCustomProviderModel {name, model, apiBase}` removes
  the entry (two-step confirm in the GUI).
- Core reports `removedSecretNames` when an edit/remove/clear (or
  `config/deleteModel`) orphans a secret — i.e. nothing else in the
  primary config references it; a secret shared with another entry
  is kept. Desktop main (`applyProviderSecretCleanup`) deletes those
  from the SecretStore and strips `apiKey`/`secretRef`/`secretName`/
  `removedSecretNames` from the result before any renderer sees it.
- Deny paths: plaintext token reaching core without a main-minted
  reference, `clearKey` + token, unknown identity, name/model clash,
  non-http(s) endpoint — all write nothing and name no secret for
  deletion. Renderer-forged `secretRef`/`secretName` on add/edit is
  stripped by main (only main mints references, from a token it just
  stored), so a renderer cannot attach another provider's key to an
  endpoint it controls. Tokens smuggled into list/remove/deleteModel
  payloads are dropped in main, never forwarded.

### Desktop workbench providers (main + workbench)

- Pure helpers in `apps/desktop/src/main/providerSettings.ts`
  (`saveProviderSettings`, `removeProviderSettings`, `toUiProviders`,
  `managedConfigYaml`); main keeps file IO and engine restarts.
- Edit keeps the provider `id`, hence its `DESKTOP_<ID>_API_KEY`
  secret name: blank key keeps, new key rotates in place, clear-key
  deletes. Remove deletes the secret. Unknown id/kind, empty models,
  `clearKey` + key, and non-http(s) endpoints are denied and change
  nothing (previously an unknown id silently added a provider).
- Settings JSON and managed `config.yaml` hold only secret
  references; `settings:get` is hasKey-only.
- Migration stays explicit and per-item (existing
  `secrets:listPlaintext` / `secrets:migratePlaintext`); nothing in
  this slice auto-migrates, and headless/scheduler paths never see
  plaintext.

### Known gaps / deliberate non-goals

- If core rejects an edit after main stored a rotation token under a
  new name (e.g. identity raced away), that ciphertext is orphaned in
  the keychain — never plaintext, invisible to UI/config. Same if the
  engine dies between a config remove and main's cleanup. A future
  SecretStore GC could sweep unreferenced `CUSTOM_*` entries.
- Orphan detection scans only the primary config file; a reference in
  a secondary/workspace config would not keep a secret alive.
- Env-supplied keys (`hasKey` via environment) are user-managed:
  clear/remove deletes the stored entry only, never the env var.
- No reveal/copy of stored keys, no rotation/expiry metadata
  (ADR-06 open question), no preset-provider edit form beyond
  deleteModel secret cleanup.

## Tests (light only)

- `apps/desktop`: `npm run test:secrets` (intercept rotate/deny,
  cleanup delete + hasKey-only scrub) and
  `npm run test:providers` (edit keep/rotate/clear/remove, deny
  paths, no plaintext in settings/YAML/UI, session-only warning).
- `core`: `customProvider.vitest.ts` list/update/remove incl.
  plaintext deny, clash, shared-secret retention, comment
  preservation, legacy-plaintext flagging.
- Not run: full builds, E2E, Ollama, Xvfb/GUI click-through, ai-pc.

## PR body

Phase 3 slice 3A: provider edit/remove via SecretStore.

- GUI custom providers: list (hasKey-only), edit (keep/rotate/clear
  key), remove; orphaned secrets deleted by main, shared secrets
  kept; `deleteModel` now cleans up its secret too.
- Workbench providers: Edit form (blank keeps, value rotates,
  clear-key deletes), remove deletes the stored secret, unknown-id
  and other deny paths change nothing.
- No plaintext in config/YAML/settings/logs/UI payloads; renderer
  cannot forge secret references; migration remains explicit.
- Design + gaps: `docs/provider-edit-remove.md`.
