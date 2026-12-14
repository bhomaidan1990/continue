import * as fs from "fs";
import * as path from "path";
import * as YAML from "yaml";

import {
  editConfigFile,
  getConfigYamlPath,
  getContinueGlobalPath,
  setConfigFilePermissions,
} from "../util/paths";

/**
 * Custom OpenAI-compatible provider support for the Settings GUI.
 *
 * Design adapted from aaif-goose/goose (Apache-2.0), specifically the
 * declarative/custom provider configuration GUI idea in
 * `ui/desktop/src/components/settings/providers/` (CustomProviderForm).
 * This is a clean-room TypeScript reimplementation in Continue's own
 * config/secrets model; no goose code or branding is used.
 *
 * Security invariant: a token entered in the GUI is written only to
 * `~/.continue/.env` (mode 0600 where supported). `config.yaml` receives
 * a `${{ secrets.NAME }}` reference, never the plaintext token, so the
 * existing LocalPlatformClient secret resolution picks it up on load.
 */

export type CustomProviderErrorKind =
  | "auth"
  | "not_found"
  | "timeout"
  | "network"
  | "http"
  | "invalid_url"
  | "invalid_response";

export interface CustomProviderError {
  kind: CustomProviderErrorKind;
  message: string;
  status?: number;
}

export interface CustomProviderTestResult {
  ok: boolean;
  /** Model ids returned by GET <apiBase>/v1/models (may be empty). */
  models: string[];
  error?: CustomProviderError;
}

export interface AddCustomProviderModelInput {
  /** Display name for the model entry in config.yaml. */
  name: string;
  apiBase: string;
  /** Plaintext token from the GUI; stored in ~/.continue/.env only. */
  apiKey?: string;
  model: string;
  contextLength?: number;
}

export interface AddCustomProviderModelResult {
  added: boolean;
  /** Final (possibly de-duplicated) display name in config. */
  name: string;
  /** Name of the secret in ~/.continue/.env, if a token was stored. */
  secretName?: string;
  /** `${{ secrets.NAME }}` reference written to config, if any. */
  secretRef?: string;
  error?: string;
}

const DEFAULT_TIMEOUT_MS = 10_000;

/** Normalize and validate an apiBase. Throws CustomProviderError-shaped. */
export function normalizeApiBase(apiBase: string): string {
  const trimmed = (apiBase ?? "").trim().replace(/\/+$/, "");
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw invalidUrlError(apiBase);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw invalidUrlError(apiBase);
  }
  // Strip credentials/query/fragment: they must never land in config.yaml.
  url.username = "";
  url.password = "";
  url.search = "";
  url.hash = "";
  return url.toString().replace(/\/+$/, "");
}

function invalidUrlError(apiBase: string): CustomProviderError {
  return {
    kind: "invalid_url",
    message: `Invalid API base URL: "${apiBase}". Expected an http(s) URL such as http://localhost:11434/v1`,
  };
}

/** GET endpoint for the OpenAI-compatible model list. */
export function modelsUrl(apiBase: string): string {
  const base = normalizeApiBase(apiBase);
  return base.endsWith("/v1") ? `${base}/models` : `${base}/v1/models`;
}

function slugify(value: string): string {
  return value
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 40);
}

/** Small deterministic hash so same-named providers on different hosts
 * do not overwrite each other's secret. Not a security primitive. */
function shortHash(value: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).toUpperCase().padStart(8, "0").slice(0, 6);
}

/**
 * Deterministic secret (env var) name for a custom provider, e.g.
 * CUSTOM_MY_SERVER_A1B2C3_API_KEY. Derived from display name (falling
 * back to host) plus a hash of the normalized apiBase.
 */
export function secretNameForProvider(name: string, apiBase: string): string {
  const base = normalizeApiBase(apiBase);
  const slug = slugify(name) || slugify(new URL(base).hostname) || "PROVIDER";
  return `CUSTOM_${slug}_${shortHash(base)}_API_KEY`;
}

export function secretRefForName(secretName: string): string {
  return `\${{ secrets.${secretName} }}`;
}

export function classifyHttpStatus(status: number): CustomProviderError {
  if (status === 401 || status === 403) {
    return {
      kind: "auth",
      status,
      message: `Authentication failed (HTTP ${status}). Check the API token for this provider.`,
    };
  }
  if (status === 404) {
    return {
      kind: "not_found",
      status,
      message:
        "Model list endpoint not found (HTTP 404). Check the API base URL — it should point at an OpenAI-compatible API (usually ending in /v1).",
    };
  }
  return {
    kind: "http",
    status,
    message: `Provider returned HTTP ${status} when listing models.`,
  };
}

export function classifyFetchError(error: unknown): CustomProviderError {
  const err = error as { name?: string; message?: string; cause?: any };
  const causeCode = err?.cause?.code as string | undefined;
  if (
    err?.name === "AbortError" ||
    err?.name === "TimeoutError" ||
    causeCode === "UND_ERR_CONNECT_TIMEOUT" ||
    causeCode === "ETIMEDOUT"
  ) {
    return {
      kind: "timeout",
      message:
        "Connection timed out. Check that the provider is running and the API base URL is reachable.",
    };
  }
  return {
    kind: "network",
    message: `Could not reach the provider${causeCode ? ` (${causeCode})` : ""}. Check the API base URL and that the server is running.`,
  };
}

/** Parse an OpenAI-compatible GET /v1/models payload into model ids. */
export function parseModelsResponse(payload: unknown): string[] {
  const list = (payload as any)?.data ?? (payload as any)?.models ?? payload;
  if (!Array.isArray(list)) {
    return [];
  }
  const ids = list
    .map((entry: any) =>
      typeof entry === "string" ? entry : (entry?.id ?? entry?.name),
    )
    .filter((id: unknown): id is string => typeof id === "string" && !!id);
  return [...new Set(ids)].sort((a, b) => a.localeCompare(b));
}

function redact(text: string, secret?: string): string {
  if (!secret) return text;
  return text.split(secret).join("[redacted]");
}

export async function testCustomProviderConnection(
  input: { apiBase: string; apiKey?: string; timeoutMs?: number },
  fetchFn: typeof fetch = fetch,
): Promise<CustomProviderTestResult> {
  let url: string;
  try {
    url = modelsUrl(input.apiBase);
  } catch (error) {
    return { ok: false, models: [], error: error as CustomProviderError };
  }

  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    input.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  );
  try {
    const response = await fetchFn(url, {
      method: "GET",
      headers: {
        Accept: "application/json",
        ...(input.apiKey ? { Authorization: `Bearer ${input.apiKey}` } : {}),
      },
      signal: controller.signal,
    });
    if (!response.ok) {
      const error = classifyHttpStatus(response.status);
      // Best-effort body snippet for diagnosis, token redacted.
      try {
        const body = redact(
          (await response.text()).slice(0, 200),
          input.apiKey,
        );
        if (body.trim()) {
          error.message = `${error.message} Server said: ${body.trim()}`;
        }
      } catch {
        // ignore body read failures
      }
      return { ok: false, models: [], error };
    }
    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      return {
        ok: false,
        models: [],
        error: {
          kind: "invalid_response",
          message:
            "Provider responded but did not return JSON. Is this an OpenAI-compatible API base?",
        },
      };
    }
    return { ok: true, models: parseModelsResponse(payload) };
  } catch (error) {
    return { ok: false, models: [], error: classifyFetchError(error) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Insert or replace KEY=value in .env file content, preserving other
 * lines (including comments and unrelated secrets).
 */
export function upsertDotEnvContent(
  content: string,
  key: string,
  value: string,
): string {
  if (/[\r\n]/.test(value)) {
    throw new Error("Secret value must not contain newlines");
  }
  // Quote when needed so dotenv parses the exact value back.
  const rendered = /^[A-Za-z0-9_\-./:=+@]+$/.test(value)
    ? value
    : `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  const line = `${key}=${rendered}`;
  const pattern = new RegExp(`^\\s*(?:export\\s+)?${key}\\s*=.*$`, "m");
  if (pattern.test(content)) {
    return content.replace(pattern, line);
  }
  const prefix =
    content === "" || content.endsWith("\n") ? content : `${content}\n`;
  return `${prefix}${line}\n`;
}

/** Write a secret to ~/.continue/.env with owner-only permissions. */
export function writeSecretToDotEnv(
  secretName: string,
  value: string,
  globalDir: string = getContinueGlobalPath(),
): void {
  const envPath = path.join(globalDir, ".env");
  const existing = fs.existsSync(envPath)
    ? fs.readFileSync(envPath, "utf8")
    : "";
  fs.writeFileSync(envPath, upsertDotEnvContent(existing, secretName, value), {
    mode: 0o600,
  });
  setConfigFilePermissions(envPath);
}

function uniqueName(base: string, taken: Set<string>): string {
  if (!taken.has(base)) return base;
  let i = 1;
  while (taken.has(`${base} (${i})`)) i++;
  return `${base} (${i})`;
}

/**
 * Add a custom OpenAI-compatible model to config.yaml (preferred,
 * comments/order preserved via the YAML document API) or config.json.
 * The token, if given, goes to ~/.continue/.env; config only ever
 * receives the `${{ secrets.NAME }}` reference.
 */
export function addCustomProviderModel(
  input: AddCustomProviderModelInput,
): AddCustomProviderModelResult {
  const requestedName = input.name.trim() || input.model.trim();
  let apiBase: string;
  try {
    apiBase = normalizeApiBase(input.apiBase);
  } catch (error) {
    return {
      added: false,
      name: requestedName,
      error: (error as CustomProviderError).message,
    };
  }
  if (!input.model.trim()) {
    return { added: false, name: requestedName, error: "Model id is required" };
  }

  let secretName: string | undefined;
  let secretRef: string | undefined;
  if (input.apiKey) {
    secretName = secretNameForProvider(requestedName, apiBase);
    secretRef = secretRefForName(secretName);
    // Store the secret first: config must never reference a missing
    // secret because the .env write failed afterwards.
    writeSecretToDotEnv(secretName, input.apiKey);
  }

  const modelEntry: Record<string, unknown> = {
    name: requestedName,
    provider: "openai",
    model: input.model.trim(),
    apiBase,
    ...(secretRef ? { apiKey: secretRef } : {}),
    ...(input.contextLength && input.contextLength > 0
      ? { contextLength: Math.floor(input.contextLength) }
      : {}),
    roles: ["chat", "edit", "apply"],
  };

  // getConfigYamlPath() creates a default config.yaml when neither
  // config file exists, so this also covers first-run.
  const yamlPath = getConfigYamlPath();
  if (fs.existsSync(yamlPath)) {
    const doc = YAML.parseDocument(fs.readFileSync(yamlPath, "utf8"));
    const existing: any[] = doc.toJSON()?.models ?? [];
    const duplicate = existing.find(
      (m) =>
        m?.provider === "openai" &&
        m?.model === modelEntry.model &&
        m?.apiBase === apiBase,
    );
    if (duplicate) {
      return {
        added: false,
        name: duplicate.name ?? requestedName,
        secretName,
        secretRef,
        error:
          "This model from this API base is already in config.yaml" +
          (secretName ? "; the stored token was updated." : "."),
      };
    }
    modelEntry.name = uniqueName(
      requestedName,
      new Set(existing.map((m) => m?.name).filter(Boolean)),
    );
    if (!doc.has("models")) {
      doc.set("models", []);
    }
    doc.addIn(["models"], modelEntry);
    fs.writeFileSync(yamlPath, doc.toString());
    setConfigFilePermissions(yamlPath);
    return {
      added: true,
      name: modelEntry.name as string,
      secretName,
      secretRef,
    };
  }

  // Legacy config.json: same secret-ref rule (never plaintext), even
  // though secret templating is a config.yaml feature.
  let finalName = requestedName;
  let added = false;
  editConfigFile(
    (config) => {
      const models = config.models ?? [];
      if (
        models.some(
          (m: any) =>
            m.provider === "openai" &&
            m.model === modelEntry.model &&
            m.apiBase === apiBase,
        )
      ) {
        return config;
      }
      finalName = uniqueName(
        requestedName,
        new Set(models.map((m: any) => m.title).filter(Boolean)),
      );
      added = true;
      return {
        ...config,
        models: [
          ...models,
          {
            title: finalName,
            provider: "openai",
            model: modelEntry.model as string,
            apiBase,
            ...(secretRef ? { apiKey: secretRef } : {}),
            ...(modelEntry.contextLength
              ? { contextLength: modelEntry.contextLength as number }
              : {}),
          } as any,
        ],
      };
    },
    (config) => config,
  );
  return {
    added,
    name: finalName,
    secretName,
    secretRef,
    ...(added
      ? {}
      : { error: "This model from this API base is already in config." }),
  };
}
