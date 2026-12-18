import type { SshConnection } from "@continuedev/shared/editor";
import { stringify as stringifyYaml } from "yaml";
import { loopbackPort, validateSsh } from "./ollamaSsh.ts";
import { SecretStore, secretRef } from "./secretStore.ts";

/**
 * Workbench (desktop settings) provider edit/remove, Phase 3 slice 3A.
 * Pure helpers over the settings provider list + SecretStore so the
 * deny paths are unit-testable without Electron; main.ts owns file IO
 * and engine restarts.
 *
 * Invariants (ADR-06): settings/config hold only `${{ secrets.NAME }}`
 * references, UI payloads carry `hasKey` only, removing a provider or
 * clearing its key deletes the SecretStore entry, and editing with a
 * new key rotates it in place (same id-derived secret name). An
 * externally supplied env var of the same name is the user's to manage
 * and is never deleted or read here.
 */

export interface ProviderSettingsEntry {
  id: string;
  provider: string;
  title: string;
  models: string[];
  apiBase?: string;
  ssh?: SshConnection;
  /** Only a `${{ secrets.NAME }}` reference; value lives in SecretStore. */
  secretRef?: string;
  /** Legacy pre-SecretStore ciphertext; imported then stripped by main. */
  key?: string;
}

export interface SaveProviderInput {
  id?: string;
  provider: string;
  title: string;
  models: string[];
  apiBase?: string;
  ssh?: SshConnection;
  connect?: boolean;
  /** New/rotated key. Omit or blank on edit to keep the current key. */
  apiKey?: string;
  /** Delete the stored key. Cannot be combined with apiKey. */
  clearKey?: boolean;
}

export interface SaveProviderResult {
  providers: ProviderSettingsEntry[];
  provider: ProviderSettingsEntry;
  hasKey: boolean;
  persisted: boolean;
  warning?: string;
}

export const providerKinds = new Set([
  "openai",
  "anthropic",
  "gemini",
  "openrouter",
  "mistral",
  "deepseek",
  "groq",
  "ollama",
]);

export function providerSecretName(provider: { id: string }): string {
  return `DESKTOP_${provider.id.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_API_KEY`;
}

function normalizeApiBase(apiBase: string): string {
  const trimmed = apiBase.trim().replace(/\/+$/, "");
  if (
    /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) &&
    !/^https?:\/\//i.test(trimmed)
  ) {
    throw new Error("Provider endpoint must be an http(s) URL");
  }
  const withScheme = /^https?:\/\//i.test(trimmed)
    ? trimmed
    : `http://${trimmed}`;
  const url = new URL(withScheme);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Provider endpoint must be an http(s) URL");
  }
  if (url.username || url.password) {
    throw new Error("Provider endpoint must not contain credentials");
  }
  const host = url.hostname;
  const local =
    ["localhost", "127.0.0.1", "::1", "[::1]"].includes(host) ||
    host.endsWith(".local") ||
    host.endsWith(".ts.net") ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host);
  if (url.protocol === "http:" && !local) {
    throw new Error(
      "Remote provider endpoints must use https (keys would travel in plaintext)",
    );
  }
  url.search = "";
  url.hash = "";
  return url.toString().replace(/\/+$/, "");
}

/**
 * Add a provider, or edit the one named by `input.id`. Editing keeps
 * the id (and therefore the secret name): a supplied apiKey rotates
 * the stored secret, a blank one keeps it, clearKey deletes it.
 * Unknown id / kind, empty models, and clearKey+apiKey are denied and
 * change nothing.
 */
export function saveProviderSettings(
  providers: ProviderSettingsEntry[],
  input: SaveProviderInput,
  store: SecretStore,
  makeId: () => string,
): SaveProviderResult {
  if (!providerKinds.has(input.provider)) {
    throw new Error(`Unknown provider: ${input.provider}`);
  }
  if (!Array.isArray(input.models)) {
    throw new Error("Add at least one model");
  }
  const models = input.models
    .map((m) => (typeof m === "string" ? m.trim() : ""))
    .filter(Boolean);
  const isOllama = input.provider === "ollama";
  if (!models.length && !isOllama) {
    throw new Error("Add at least one model");
  }
  const ssh = input.ssh && validateSsh(input.ssh);
  if (isOllama && !ssh && !input.apiBase?.trim()) {
    throw new Error("Enter the Ollama server address");
  }
  if (input.clearKey && input.apiKey?.trim()) {
    throw new Error("clearKey cannot be combined with a new API key");
  }
  const existing = input.id
    ? providers.find((p) => p.id === input.id)
    : undefined;
  if (input.id && !existing) {
    throw new Error("That provider no longer exists; nothing changed");
  }
  if (ssh && (!isOllama || input.apiKey || existing?.secretRef)) {
    throw new Error(
      "SSH connections use Ollama and system SSH authentication only.",
    );
  }
  if (
    ssh &&
    (!input.title?.trim() ||
      providers.some(
        (p) => p !== existing && p.ssh && p.title === input.title.trim(),
      ))
  ) {
    throw new Error("Choose a unique SSH connection name.");
  }
  const apiBase =
    !ssh && input.apiBase?.trim() ? normalizeApiBase(input.apiBase) : undefined;
  const localPort = ssh?.localPort ?? loopbackPort(apiBase);
  if (
    localPort &&
    providers.some(
      (p) =>
        p !== existing &&
        (ssh || p.ssh) &&
        (p.ssh?.localPort ?? loopbackPort(p.apiBase)) === localPort,
    )
  ) {
    throw new Error(`Port ${localPort} is already assigned to another server.`);
  }
  const provider: ProviderSettingsEntry = {
    id: existing?.id ?? makeId(),
    provider: input.provider,
    title:
      (typeof input.title === "string" ? input.title.trim() : "") ||
      input.provider,
    models,
    apiBase,
    ...(ssh ? { ssh } : {}),
    secretRef: existing?.secretRef,
  };
  const name = providerSecretName(provider);
  let warning: string | undefined;
  if (input.clearKey) {
    store.delete(name);
    provider.secretRef = undefined;
  } else if (input.apiKey?.trim()) {
    // No plaintext fallback: keychain, or session-only with a
    // user-visible warning (persistence disabled).
    const result = store.set(name, input.apiKey.trim());
    provider.secretRef = result.secretRef;
    if (!result.persisted) {
      warning =
        "No system keychain is available, so persistence is disabled: " +
        "this key is kept for this session only (or set the " +
        `${name} environment variable). No plaintext fallback was written.`;
    }
  } else if (store.hasKey(name)) {
    provider.secretRef = secretRef(name);
  } else {
    provider.secretRef = undefined;
  }
  return {
    providers: existing
      ? providers.map((p) => (p === existing ? provider : p))
      : [...providers, provider],
    provider,
    hasKey: store.hasKey(name),
    persisted: store.hasPersisted(name),
    ...(warning ? { warning } : {}),
  };
}

/** Remove a provider and delete its stored secret. Unknown id: no-op. */
export function removeProviderSettings(
  providers: ProviderSettingsEntry[],
  id: string,
  store: SecretStore,
): { providers: ProviderSettingsEntry[]; removed: boolean; hasKey: false } {
  const removed = providers.find((p) => p.id === id);
  if (!removed) {
    return { providers, removed: false, hasKey: false };
  }
  store.delete(providerSecretName(removed));
  return {
    providers: providers.filter((p) => p.id !== id),
    removed: true,
    hasKey: false,
  };
}

/** UI payload: hasKey only, no key, no secretRef. */
export function toUiProviders(
  providers: ProviderSettingsEntry[],
  store: SecretStore,
) {
  return providers.map((provider) => {
    const { key: _key, secretRef: _ref, ...rest } = provider;
    return { ...rest, hasKey: store.hasKey(providerSecretName(provider)) };
  });
}

/**
 * Managed config.yaml body. Only secret references are written, and
 * only for providers that currently have a key.
 */
export function managedConfigYaml(
  providers: ProviderSettingsEntry[],
  store: SecretStore,
  managedConfigName: string,
  ollamaUrl?: string,
  docs?: unknown[],
): string {
  const normalize = (url?: string) =>
    url?.trim().replace(/\/+$/, "").toLowerCase();
  // An added Ollama server pointing at the default address replaces the
  // default AUTODETECT entry instead of duplicating every model.
  const hasDefaultOllama = providers.some(
    (provider) =>
      provider.provider === "ollama" &&
      !provider.ssh &&
      normalize(provider.apiBase) === normalize(ollamaUrl),
  );
  const lines = [
    `name: ${managedConfigName}`,
    "version: 1.0.0",
    "schema: v1",
    "models:",
    ...(hasDefaultOllama
      ? []
      : ["  - name: Ollama", "    provider: ollama", "    model: AUTODETECT"]),
  ];
  for (const provider of providers) {
    if (provider.ssh && !provider.apiBase) continue;
    const label = provider.ssh ? `SSH: ${provider.title}` : provider.title;
    if (provider.provider === "ollama" && !provider.models.length) {
      lines.push(
        `  - name: ${JSON.stringify(provider.ssh ? label : `${label} (${new URL(provider.apiBase!).host})`)}`,
        "    provider: ollama",
        "    model: AUTODETECT",
        `    apiBase: ${JSON.stringify(provider.apiBase)}`,
      );
      if (store.hasKey(providerSecretName(provider))) {
        lines.push(`    apiKey: ${secretRef(providerSecretName(provider))}`);
      }
      continue;
    }
    for (const model of provider.models) {
      lines.push(
        `  - name: ${JSON.stringify(`${model} (${label})`)}`,
        `    provider: ${provider.provider}`,
        `    model: ${JSON.stringify(model)}`,
      );
      if (provider.apiBase) {
        lines.push(`    apiBase: ${JSON.stringify(provider.apiBase)}`);
      }
      if (store.hasKey(providerSecretName(provider))) {
        lines.push(`    apiKey: ${secretRef(providerSecretName(provider))}`);
      }
    }
  }
  lines.push(
    "context:",
    "  - provider: folder",
    "  - provider: tree",
    "  - provider: web",
    "  - provider: docs",
  );
  if (docs?.length) {
    lines.push(stringifyYaml({ docs }).trimEnd());
  }
  return lines.join("\n") + "\n";
}
