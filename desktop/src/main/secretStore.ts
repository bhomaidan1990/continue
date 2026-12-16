import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";

/**
 * SecretStore (PR-1.3 / ADR-06): the only place provider secrets are
 * persisted, backed by Electron `safeStorage` (OS keychain / DPAPI /
 * libsecret). This module is deliberately Electron-free: main injects
 * `safeStorage`, which keeps the store and the message/migration
 * transforms unit-testable under plain Node.
 *
 * Invariants:
 * - No plaintext fallback. If encryption is unavailable, persistence is
 *   disabled: a secret is kept in main-process memory for this session
 *   only (and may be supplied via an environment variable of the same
 *   name on later runs). Nothing is written to config, `.env`, settings,
 *   or logs. Callers must surface that as a UI error/warning.
 * - Config only ever holds `${{ secrets.NAME }}` references.
 * - Renderer/UI payloads only ever carry `hasKey`, never a value.
 * - Secret values are never logged here; errors name the secret only.
 */

export interface SafeStorageLike {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

export class SecretStoreUnavailableError extends Error {
  constructor(secretName: string) {
    super(
      `No system keychain is available, so secret ${secretName} cannot be ` +
        `persisted. Persistence is disabled; the key is kept for this ` +
        `session only, or set the ${secretName} environment variable. ` +
        `No plaintext fallback was written.`,
    );
    this.name = "SecretStoreUnavailableError";
  }
}

const SECRET_NAME_RE = /^[A-Z][A-Z0-9_]{0,127}$/;
const SECRET_REF_RE = /^\$\{\{\s*secrets\.([A-Za-z0-9_./-]+)\s*\}\}$/;

export function assertSecretName(name: string): string {
  if (!SECRET_NAME_RE.test(name)) {
    throw new Error(`Invalid secret name: ${name}`);
  }
  return name;
}

export function secretRef(name: string): string {
  return `\${{ secrets.${assertSecretName(name)} }}`;
}

/** Name inside a `${{ secrets.NAME }}` reference, or undefined. */
export function parseSecretRef(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  return SECRET_REF_RE.exec(value.trim())?.[1];
}

export function isSecretRef(value: unknown): boolean {
  return parseSecretRef(value) !== undefined;
}

/** True for a non-empty value that is not already a secret reference. */
export function isPlaintextSecret(value: unknown): value is string {
  return (
    typeof value === "string" && value.trim() !== "" && !isSecretRef(value)
  );
}

function slugify(value: string): string {
  return value
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 40);
}

/** Deterministic non-cryptographic hash (naming only, never of a value). */
function shortHash(value: string): string {
  return createHash("sha256")
    .update(value)
    .digest("hex")
    .slice(0, 6)
    .toUpperCase();
}

/**
 * Custom-provider secret name. Must stay identical to PR-A's
 * `secretNameForProvider` in backend/config/customProvider.ts so existing
 * config references keep resolving after migration.
 */
export function secretNameForCustomProvider(
  name: string,
  apiBase: string,
): string {
  const base = apiBase.trim().replace(/\/+$/, "");
  let host = "";
  try {
    host = new URL(base).hostname;
  } catch {
    host = "";
  }
  const slug = slugify(name) || slugify(host) || "PROVIDER";
  // PR-A hashes the normalized apiBase with FNV-1a; reproduce it exactly.
  let hash = 0x811c9dc5;
  for (let i = 0; i < base.length; i++) {
    hash ^= base.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  const suffix = hash.toString(16).toUpperCase().padStart(8, "0").slice(0, 6);
  return `CUSTOM_${slug}_${suffix}_API_KEY`;
}

export function secretNameForPreset(
  provider: string,
  model: string,
  apiBase?: string,
): string {
  const slug = slugify(provider) || "PROVIDER";
  return `${slug}_${shortHash(`${provider}\n${model}\n${apiBase ?? ""}`)}_API_KEY`;
}

export function secretNameForOnboarding(provider: string): string {
  return `${slugify(provider) || "PROVIDER"}_API_KEY`;
}

interface StoredSecret {
  /** base64 safeStorage ciphertext; never plaintext. */
  ciphertext: string;
  updatedAt: string;
}

interface StoreFile {
  version: 1;
  secrets: Record<string, StoredSecret>;
}

export interface SetSecretResult {
  name: string;
  secretRef: string;
  /** false = session-only because no keychain is available. */
  persisted: boolean;
  hasKey: true;
}

export class SecretStore {
  private readonly filePath: string;
  private readonly safeStorage: SafeStorageLike;
  private readonly env: Record<string, string | undefined>;
  private session = new Map<string, string>();
  private persisted = new Map<string, StoredSecret>();

  constructor(
    filePath: string,
    safeStorage: SafeStorageLike,
    env: Record<string, string | undefined> = process.env,
  ) {
    this.filePath = filePath;
    this.safeStorage = safeStorage;
    this.env = env;
    this.load();
  }

  /** Whether secrets can be persisted (OS keychain available). */
  get canPersist(): boolean {
    try {
      return this.safeStorage.isEncryptionAvailable();
    } catch {
      return false;
    }
  }

  private load(): void {
    try {
      if (!existsSync(this.filePath)) return;
      const parsed = JSON.parse(
        readFileSync(this.filePath, "utf8"),
      ) as StoreFile;
      for (const [name, entry] of Object.entries(parsed.secrets ?? {})) {
        if (
          SECRET_NAME_RE.test(name) &&
          typeof entry?.ciphertext === "string"
        ) {
          this.persisted.set(name, entry);
        }
      }
    } catch {
      // A corrupt store must not crash startup or leak contents; treat as
      // empty. Existing ciphertext is left on disk untouched.
      this.persisted.clear();
    }
  }

  private save(): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    const data: StoreFile = {
      version: 1,
      secrets: Object.fromEntries(this.persisted),
    };
    const tmp = `${this.filePath}.tmp`;
    writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
    renameSync(tmp, this.filePath);
    try {
      chmodSync(this.filePath, 0o600);
    } catch {
      // Windows: mode is best-effort; ciphertext is keychain-bound anyway.
    }
  }

  hasPersisted(name: string): boolean {
    return this.persisted.has(name);
  }

  hasSession(name: string): boolean {
    return this.session.has(name);
  }

  /** hasKey for UI payloads: persisted, session, or env-supplied. */
  hasKey(name: string): boolean {
    return (
      this.persisted.has(name) ||
      this.session.has(name) ||
      (this.env[name] !== undefined && this.env[name] !== "")
    );
  }

  names(): string[] {
    return [...new Set([...this.persisted.keys(), ...this.session.keys()])];
  }

  /**
   * Store a secret. With a keychain it is encrypted and persisted;
   * without one it is session-only (persisted: false) unless
   * `requirePersistence` is set, in which case it throws
   * SecretStoreUnavailableError and stores nothing. There is never a
   * plaintext write.
   */
  set(
    name: string,
    value: string,
    options: { requirePersistence?: boolean } = {},
  ): SetSecretResult {
    assertSecretName(name);
    const trimmed = value.trim();
    if (!trimmed || /[\r\n]/.test(trimmed)) {
      throw new Error(`Secret ${name} must be a single non-empty line`);
    }
    if (!this.canPersist) {
      if (options.requirePersistence) {
        throw new SecretStoreUnavailableError(name);
      }
      this.session.set(name, trimmed);
      return {
        name,
        secretRef: secretRef(name),
        persisted: false,
        hasKey: true,
      };
    }
    const ciphertext = this.safeStorage
      .encryptString(trimmed)
      .toString("base64");
    this.persisted.set(name, {
      ciphertext,
      updatedAt: new Date().toISOString(),
    });
    this.session.delete(name);
    this.save();
    return { name, secretRef: secretRef(name), persisted: true, hasKey: true };
  }

  /** Import an existing safeStorage ciphertext (legacy provider keys). */
  importCiphertext(name: string, ciphertextBase64: string): boolean {
    assertSecretName(name);
    if (this.persisted.has(name) || !ciphertextBase64) return false;
    this.persisted.set(name, {
      ciphertext: ciphertextBase64,
      updatedAt: new Date().toISOString(),
    });
    this.save();
    return true;
  }

  /**
   * Resolve a secret for engine-env injection. Session wins, then the
   * keychain entry; an externally supplied env var is left to the
   * engine's own env lookup. Returns undefined (never throws/logs the
   * value) when undecryptable, e.g. keychain now unavailable.
   */
  get(name: string): string | undefined {
    const session = this.session.get(name);
    if (session !== undefined) return session;
    const entry = this.persisted.get(name);
    if (!entry || !this.canPersist) return undefined;
    try {
      return this.safeStorage.decryptString(
        Buffer.from(entry.ciphertext, "base64"),
      );
    } catch {
      return undefined;
    }
  }

  delete(name: string): void {
    const had = this.persisted.delete(name);
    this.session.delete(name);
    if (had) this.save();
  }

  /** Decrypted/session secrets to inject into a spawned engine's env. */
  envForEngine(): Record<string, string> {
    const env: Record<string, string> = {};
    for (const name of this.names()) {
      const value = this.get(name);
      if (value !== undefined) env[name] = value;
    }
    return env;
  }
}

/* ------------------------------------------------------------------ */
/* Renderer -> engine message interception                              */
/* ------------------------------------------------------------------ */

export interface InterceptedSecret {
  name: string;
  value: string;
  persisted: boolean;
}

export type InterceptResult =
  | {
      action: "forward";
      message: { messageType: string; messageId: string; data: any };
      stored: InterceptedSecret[];
      /** Session-only warnings the UI must show (persistence disabled). */
      warnings: string[];
    }
  | {
      action: "drop";
      reason: string;
      stored: InterceptedSecret[];
      warnings: string[];
    };

const SECRET_FIELD_RE =
  /^(apiKey|api_key|accessToken|authToken|token|secret|password|clientSecret)$/i;
const SECRET_HEADER_RE = /^(authorization|x-api-key|api-key)$/i;

/**
 * Strip plaintext secrets out of a provider-form message before it
 * reaches the engine, storing them in the SecretStore and leaving only
 * `${{ secrets.NAME }}` references. Transient test/fetch messages are
 * forwarded unchanged (the key is used once, never persisted); the
 * engine must not log them. Renderer-originated `secrets/*` messages
 * are denied outright: only main may inject secrets into an engine.
 */
export function interceptSecretMessage(
  store: SecretStore,
  message: { messageType: string; messageId: string; data: any },
): InterceptResult {
  const stored: InterceptedSecret[] = [];
  const warnings: string[] = [];
  const put = (name: string, value: string): string => {
    const result = store.set(name, value);
    stored.push({ name, value: value.trim(), persisted: result.persisted });
    if (!result.persisted) {
      warnings.push(new SecretStoreUnavailableError(name).message);
    }
    return result.secretRef;
  };
  const forward = (data: any): InterceptResult => ({
    action: "forward",
    message: { ...message, data },
    stored,
    warnings,
  });

  const { messageType, data } = message;

  if (messageType.startsWith("secrets/")) {
    return {
      action: "drop",
      reason: "Renderer may not inject secrets into the engine",
      stored,
      warnings,
    };
  }

  const scrubModel = (model: any): any => {
    if (!model || typeof model !== "object") return model;
    const next = { ...model };
    for (const key of Object.keys(next)) {
      if (SECRET_FIELD_RE.test(key) && isPlaintextSecret(next[key])) {
        const name =
          key.toLowerCase() === "apikey"
            ? secretNameForPreset(
                String(next.provider ?? "provider"),
                String(next.model ?? next.title ?? ""),
                typeof next.apiBase === "string" ? next.apiBase : undefined,
              )
            : `${slugify(String(next.provider ?? "provider")) || "PROVIDER"}_${slugify(key)}_${shortHash(`${next.provider}\n${next.model ?? ""}\n${key}`)}`;
        next[key] = put(name, next[key]);
      }
    }
    const headers = next.requestOptions?.headers;
    if (headers && typeof headers === "object") {
      const nextHeaders = { ...headers };
      for (const key of Object.keys(nextHeaders)) {
        if (SECRET_HEADER_RE.test(key) && isPlaintextSecret(nextHeaders[key])) {
          const name = `${slugify(String(next.provider ?? "provider")) || "PROVIDER"}_HEADER_${shortHash(`${next.provider}\n${next.model ?? ""}\n${key}`)}`;
          nextHeaders[key] = put(name, nextHeaders[key]);
        }
      }
      next.requestOptions = { ...next.requestOptions, headers: nextHeaders };
    }
    return next;
  };

  switch (messageType) {
    case "config/addModel":
    case "addAutocompleteModel":
      return forward({ ...data, model: scrubModel(data?.model) });
    case "onboarding/complete": {
      if (isPlaintextSecret(data?.apiKey)) {
        const name = secretNameForOnboarding(
          String(data.provider ?? "provider"),
        );
        return forward({ ...data, apiKey: put(name, data.apiKey) });
      }
      return forward(data);
    }
    case "config/addCustomProviderModel":
    case "config/updateCustomProviderModel": {
      // Edit (3A) rotates exactly like add: a new token is stored under
      // the name derived from the (possibly renamed) provider, config
      // gets only the reference, and core reports the old secret name
      // for deletion if the edit orphaned it. Omitting the token keeps
      // the current key; clearKey drops it (handled by core + cleanup).
      if (data?.clearKey && isPlaintextSecret(data?.apiKey)) {
        return {
          action: "drop",
          reason: "clearKey cannot be combined with a new API token",
          stored,
          warnings,
        };
      }
      if (isPlaintextSecret(data?.apiKey)) {
        const name = secretNameForCustomProvider(
          String(data.name ?? data.model ?? ""),
          String(data.apiBase ?? ""),
        );
        const ref = put(name, data.apiKey);
        const { apiKey: _stripped, ...rest } = data;
        return forward({ ...rest, secretName: name, secretRef: ref });
      }
      // A renderer-supplied secretRef is not trusted on edit/add: only
      // main mints references, from a token it just stored.
      if (data && typeof data === "object" && "secretRef" in data) {
        const { secretRef: _ref, secretName: _name, ...rest } = data;
        return forward(rest);
      }
      return forward(data);
    }
    case "config/removeCustomProviderModel":
    case "config/listCustomProviderModels":
    case "config/deleteModel": {
      // These never need a token. Deny (do not forward) any plaintext
      // secret smuggled in the payload, so it cannot reach the engine,
      // config, or logs.
      if (
        data &&
        typeof data === "object" &&
        Object.entries(data).some(
          ([key, value]) =>
            SECRET_FIELD_RE.test(key) && isPlaintextSecret(value),
        )
      ) {
        return {
          action: "drop",
          reason: `${messageType} must not carry an API token`,
          stored,
          warnings,
        };
      }
      return forward(data);
    }
    case "config/addOpenAiKey": {
      // Dead protocol entry with no engine handler: store the key and
      // drop the message rather than forwarding plaintext anywhere.
      if (isPlaintextSecret(data)) {
        put("OPENAI_API_KEY", data);
      }
      return {
        action: "drop",
        reason: "config/addOpenAiKey handled by SecretStore in main",
        stored,
        warnings,
      };
    }
    default:
      return forward(data);
  }
}

/* ------------------------------------------------------------------ */
/* Explicit per-item migration of legacy plaintext                      */
/* ------------------------------------------------------------------ */

export type PlaintextSource = "dotEnv" | "configYaml" | "configJson";

/** UI-safe description of one plaintext secret: hasKey only, no value. */
export interface PlaintextSecretItem {
  id: string;
  source: PlaintextSource;
  /** Human label, e.g. the .env name or "OpenAI (gpt-4.1) apiKey". */
  label: string;
  secretName: string;
  secretRef: string;
  hasKey: true;
  /** Migrating would replace an existing SecretStore entry. */
  replacesExisting: boolean;
}

export interface ScannedPlaintextSecret extends PlaintextSecretItem {
  /** Main-process only; never send to a renderer. */
  value: string;
  /** Occurrence index within its source file, for rewrite. */
  occurrence: number;
}

export interface PlaintextContents {
  dotEnv?: string;
  configYaml?: string;
  configJson?: string;
}

const PLACEHOLDER_RE =
  /^(your[_-]|xxx+|<.*>|\$\{|change[_-]?me|placeholder|example|test[-_]?key$)/i;

function isMigratableValue(value: string): boolean {
  const v = value.trim();
  return v !== "" && !isSecretRef(v) && !PLACEHOLDER_RE.test(v);
}

function itemId(
  source: string,
  secretName: string,
  label: string,
  occurrence: number,
): string {
  return createHash("sha256")
    .update(`${source}\n${secretName}\n${label}\n${occurrence}`)
    .digest("hex")
    .slice(0, 16);
}

function unquote(value: string): string {
  const v = value.trim();
  if (
    (v.startsWith('"') && v.endsWith('"')) ||
    (v.startsWith("'") && v.endsWith("'"))
  ) {
    try {
      return v.startsWith('"') ? JSON.parse(v) : v.slice(1, -1);
    } catch {
      return v.slice(1, -1);
    }
  }
  return v;
}

/**
 * Scan legacy plaintext locations. Only `~/.continue/.env` entries that
 * look like provider secrets (PR-A `CUSTOM_*_API_KEY`, other
 * `*_API_KEY`/`*_TOKEN`/`*_SECRET`) or are referenced from config, plus
 * literal `apiKey:` values in config.yaml/config.json. Scanning never
 * modifies anything and never returns values to the UI layer (strip
 * `value`/`occurrence` before sending items to a renderer).
 */
export function scanPlaintextSecrets(
  contents: PlaintextContents,
  store?: SecretStore,
): ScannedPlaintextSecret[] {
  const items: ScannedPlaintextSecret[] = [];
  const referenced = new Set<string>();
  for (const text of [contents.configYaml, contents.configJson]) {
    for (const match of (text ?? "").matchAll(/secrets\.([A-Z][A-Z0-9_]*)/g)) {
      referenced.add(match[1]);
    }
  }
  const push = (
    source: PlaintextSource,
    label: string,
    secretName: string,
    value: string,
    occurrence: number,
  ) => {
    items.push({
      id: itemId(source, secretName, label, occurrence),
      source,
      label,
      secretName,
      secretRef: secretRef(secretName),
      hasKey: true,
      replacesExisting: store?.hasKey(secretName) ?? false,
      value,
      occurrence,
    });
  };

  if (contents.dotEnv !== undefined) {
    let occurrence = 0;
    for (const line of contents.dotEnv.split(/\r?\n/)) {
      const match = /^\s*(?:export\s+)?([A-Z][A-Z0-9_]*)\s*=(.*)$/.exec(line);
      if (!match) continue;
      const [, name, raw] = match;
      const value = unquote(raw.replace(/\s+#.*$/, ""));
      const looksLikeProviderSecret =
        /(_API_KEY|_TOKEN|_SECRET)$/.test(name) || referenced.has(name);
      if (looksLikeProviderSecret && isMigratableValue(value)) {
        push("dotEnv", `.env ${name}`, name, value, occurrence);
      }
      occurrence++;
    }
  }

  const scanConfig = (
    source: "configYaml" | "configJson",
    text: string | undefined,
    pattern: RegExp,
  ) => {
    if (text === undefined) return;
    const lines = text.split(/\r?\n/);
    let occurrence = 0;
    lines.forEach((line, index) => {
      const match = pattern.exec(line);
      if (!match) return;
      const value = unquote(match[1].replace(/,\s*$/, ""));
      if (isMigratableValue(value)) {
        const context = lines
          .slice(Math.max(0, index - 8), index + 1)
          .join("\n");
        const provider =
          /(?:provider|\"provider\")\s*[:=]\s*"?([\w.-]+)/.exec(context)?.[1] ??
          "provider";
        const model =
          /(?:model|\"model\")\s*[:=]\s*"?([\w./:-]+)/.exec(context)?.[1] ?? "";
        const name =
          /(?:name|title|\"name\"|\"title\")\s*[:=]\s*"?([^"\n]+)/
            .exec(context)?.[1]
            ?.trim() ?? provider;
        const secretName = secretNameForPreset(provider, model || name);
        push(
          source,
          `${source === "configYaml" ? "config.yaml" : "config.json"} ${name} apiKey`,
          secretName,
          value,
          occurrence,
        );
      }
      occurrence++;
    });
  };

  scanConfig("configYaml", contents.configYaml, /^\s*apiKey:\s*(.+?)\s*$/);
  scanConfig(
    "configJson",
    contents.configJson,
    /"apiKey"\s*:\s*("(?:[^"\\]|\\.)*")/,
  );

  return items;
}

/** Strip main-only fields before sending migration items to a renderer. */
export function toUiPlaintextItems(
  items: ScannedPlaintextSecret[],
): PlaintextSecretItem[] {
  return items.map(
    ({ value: _value, occurrence: _occurrence, ...rest }) => rest,
  );
}

/**
 * Rewrite one source file after its secret has been stored: remove the
 * `.env` line, or replace the literal config `apiKey` with its secret
 * reference. Pure content transform; the caller writes the file (0600).
 * Throws if the item no longer matches, leaving content untouched.
 */
export function applyPlaintextMigration(
  item: ScannedPlaintextSecret,
  content: string,
): string {
  const lines = content.split("\n");
  if (item.source === "dotEnv") {
    let occurrence = 0;
    const kept = lines.filter((line) => {
      const match = /^\s*(?:export\s+)?([A-Z][A-Z0-9_]*)\s*=/.exec(line);
      if (!match) return true;
      const isTarget =
        occurrence === item.occurrence && match[1] === item.secretName;
      occurrence++;
      return !isTarget;
    });
    if (kept.length === lines.length) {
      throw new Error(
        `Plaintext secret ${item.secretName} no longer found in .env`,
      );
    }
    return kept.join("\n");
  }

  const pattern =
    item.source === "configYaml"
      ? /^(\s*apiKey:\s*)(.+?)(\s*)$/
      : /^(\s*"apiKey"\s*:\s*)("(?:[^"\\]|\\.)*")(\s*,?\s*)$/;
  let occurrence = 0;
  let replaced = false;
  const next = lines.map((line) => {
    const match = pattern.exec(line.replace(/\r$/, ""));
    if (!match) return line;
    const isTarget = occurrence === item.occurrence;
    occurrence++;
    if (!isTarget) return line;
    replaced = true;
    const rendered =
      item.source === "configYaml"
        ? item.secretRef
        : JSON.stringify(item.secretRef);
    return `${match[1]}${rendered}${match[3]}`;
  });
  if (!replaced) {
    throw new Error(
      `Plaintext apiKey for ${item.label} no longer found; nothing changed`,
    );
  }
  return next.join("\n");
}

/* ------------------------------------------------------------------ */
/* Phase 3 slice 3A: engine -> renderer provider-result cleanup        */
/* ------------------------------------------------------------------ */

const PROVIDER_RESULT_TYPES = new Set([
  "config/addCustomProviderModel",
  "config/listCustomProviderModels",
  "config/updateCustomProviderModel",
  "config/removeCustomProviderModel",
  "config/deleteModel",
]);

function scrubProviderResult(value: any): any {
  if (Array.isArray(value)) return value.map(scrubProviderResult);
  if (!value || typeof value !== "object") return value;
  const next: Record<string, any> = {};
  for (const [key, entry] of Object.entries(value)) {
    // hasKey only in UI payloads: no values, refs, or secret names.
    if (
      key === "apiKey" ||
      key === "secretRef" ||
      key === "secretName" ||
      key === "removedSecretNames"
    ) {
      continue;
    }
    next[key] = scrubProviderResult(entry);
  }
  return next;
}

/**
 * Apply secret lifecycle effects of a provider edit/remove result
 * before it reaches a renderer: delete secrets core reported as
 * orphaned (remove, clearKey, rotation away from an old name), then
 * strip every secret name/reference/value field so the UI payload is
 * hasKey-only. Non-provider messages pass through untouched. Secret
 * values are never present here and never logged.
 */
export function applyProviderSecretCleanup(
  store: SecretStore,
  message: { messageType: string; messageId: string; data: any },
): { messageType: string; messageId: string; data: any } {
  if (!PROVIDER_RESULT_TYPES.has(message.messageType)) return message;
  const content = message.data?.content;
  if (!content || typeof content !== "object") return message;
  const removed = Array.isArray(content.removedSecretNames)
    ? content.removedSecretNames
    : [];
  for (const name of removed) {
    if (typeof name === "string" && SECRET_NAME_RE.test(name)) {
      store.delete(name);
    }
  }
  return {
    ...message,
    data: { ...message.data, content: scrubProviderResult(content) },
  };
}
