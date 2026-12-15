import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { describe, expect, it, vi } from "vitest";

import {
  classifyFetchError,
  classifyHttpStatus,
  modelsUrl,
  normalizeApiBase,
  parseModelsResponse,
  secretNameForProvider,
  secretRefForName,
  testCustomProviderConnection,
} from "./customProvider";

describe("secret ref generation", () => {
  it("is deterministic, env-safe, and host-disambiguated", () => {
    const a = secretNameForProvider("My Server!", "http://localhost:11434/v1");
    const b = secretNameForProvider("My Server!", "http://localhost:11434/v1/");
    const c = secretNameForProvider("My Server!", "https://example.com/v1");
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a).toMatch(/^CUSTOM_MY_SERVER_[0-9A-F]{6}_API_KEY$/);
    expect(secretRefForName(a)).toBe(`\${{ secrets.${a} }}`);
  });

  it("falls back to the host when the name has no usable characters", () => {
    expect(secretNameForProvider("!!!", "http://127.0.0.1:8080/v1")).toMatch(
      /^CUSTOM_127_0_0_1_[0-9A-F]{6}_API_KEY$/,
    );
  });
});

describe("apiBase normalization / models URL", () => {
  it("strips trailing slashes, credentials, query and fragment", () => {
    expect(normalizeApiBase(" https://user:pw@host.example/v1/?x=1#y ")).toBe(
      "https://host.example/v1",
    );
  });

  it("builds /v1/models with or without an existing /v1 suffix", () => {
    expect(modelsUrl("http://localhost:11434/v1")).toBe(
      "http://localhost:11434/v1/models",
    );
    expect(modelsUrl("http://localhost:11434")).toBe(
      "http://localhost:11434/v1/models",
    );
  });

  it("rejects non-http(s) and unparseable URLs", () => {
    expect(() => normalizeApiBase("ftp://host/v1")).toThrowError(
      expect.objectContaining({ kind: "invalid_url" }),
    );
    expect(() => normalizeApiBase("not a url")).toThrowError(
      expect.objectContaining({ kind: "invalid_url" }),
    );
  });
});

describe("error classification", () => {
  it("distinguishes 401/403 auth from 404 not_found from other HTTP", () => {
    expect(classifyHttpStatus(401).kind).toBe("auth");
    expect(classifyHttpStatus(403).kind).toBe("auth");
    expect(classifyHttpStatus(404).kind).toBe("not_found");
    expect(classifyHttpStatus(500)).toMatchObject({
      kind: "http",
      status: 500,
    });
  });

  it("distinguishes timeout from network failures", () => {
    expect(
      classifyFetchError(
        Object.assign(new Error("aborted"), { name: "AbortError" }),
      ).kind,
    ).toBe("timeout");
    const refused = Object.assign(new Error("fetch failed"), {
      cause: { code: "ECONNREFUSED" },
    });
    expect(classifyFetchError(refused)).toMatchObject({ kind: "network" });
    expect(classifyFetchError(refused).message).toContain("ECONNREFUSED");
  });
});

describe("models parsing", () => {
  it("parses OpenAI data[].id, dedupes and sorts", () => {
    expect(
      parseModelsResponse({
        data: [{ id: "b-model" }, { id: "a-model" }, { id: "b-model" }, {}],
      }),
    ).toEqual(["a-model", "b-model"]);
  });

  it("tolerates models[]/string entries and junk payloads", () => {
    expect(parseModelsResponse({ models: [{ name: "m1" }, "m2"] })).toEqual([
      "m1",
      "m2",
    ]);
    expect(parseModelsResponse(null)).toEqual([]);
    expect(parseModelsResponse({ data: "nope" })).toEqual([]);
  });
});

describe("testCustomProviderConnection", () => {
  const jsonResponse = (status: number, body: unknown) =>
    ({
      ok: status >= 200 && status < 300,
      status,
      json: async () => body,
      text: async () => JSON.stringify(body),
    }) as Response;

  it("sends the bearer token and returns model ids", async () => {
    let seenAuth: string | undefined;
    let seenUrl = "";
    const result = await testCustomProviderConnection(
      { apiBase: "http://localhost:11434/v1", apiKey: "dummy-token" },
      (async (url: any, init: any) => {
        seenUrl = String(url);
        seenAuth = init.headers.Authorization;
        return jsonResponse(200, { data: [{ id: "llama" }] });
      }) as typeof fetch,
    );
    expect(seenUrl).toBe("http://localhost:11434/v1/models");
    expect(seenAuth).toBe("Bearer dummy-token");
    expect(result).toEqual({ ok: true, models: ["llama"] });
  });

  it("surfaces 401 as auth and never echoes the token", async () => {
    const result = await testCustomProviderConnection(
      { apiBase: "https://example.com/v1", apiKey: "dummy-token" },
      (async () =>
        jsonResponse(401, { error: "bad key dummy-token" })) as typeof fetch,
    );
    expect(result.ok).toBe(false);
    expect(result.error?.kind).toBe("auth");
    expect(result.error?.message).not.toContain("dummy-token");
  });

  it("surfaces 404 and network failures distinctly", async () => {
    const notFound = await testCustomProviderConnection(
      { apiBase: "https://example.com/wrong" },
      (async () => jsonResponse(404, {})) as typeof fetch,
    );
    expect(notFound.error?.kind).toBe("not_found");

    const network = await testCustomProviderConnection(
      { apiBase: "http://localhost:9/v1" },
      (async () => {
        throw Object.assign(new Error("fetch failed"), {
          cause: { code: "ECONNREFUSED" },
        });
      }) as typeof fetch,
    );
    expect(network.error?.kind).toBe("network");
  });
});

describe("addCustomProviderModel (config.yaml write)", () => {
  it("preserves comments, writes only the secretRef, dedupes", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "continue-custom-"));
    const prev = process.env.CONTINUE_GLOBAL_DIR;
    process.env.CONTINUE_GLOBAL_DIR = dir;
    try {
      fs.writeFileSync(
        path.join(dir, "config.yaml"),
        "# my config\nname: test\nmodels: []\n",
      );
      vi.resetModules();
      const mod = await import("./customProvider");
      // Desktop main stored the token in SecretStore and forwards only
      // the reference (PR-A secret-ref behavior, kept in PR-1.3).
      const secretName = mod.secretNameForProvider(
        "Local Box",
        "http://localhost:11434/v1",
      );
      const result = mod.addCustomProviderModel({
        name: "Local Box",
        apiBase: "http://localhost:11434/v1/",
        secretName,
        secretRef: mod.secretRefForName(secretName),
        model: "llama-test",
        contextLength: 32768,
      });
      expect(result.added).toBe(true);
      const yaml = fs.readFileSync(path.join(dir, "config.yaml"), "utf8");
      expect(yaml).toContain("# my config");
      expect(yaml).toContain("llama-test");
      expect(yaml).toContain(result.secretRef!);
      expect(fs.existsSync(path.join(dir, ".env"))).toBe(false);

      const again = mod.addCustomProviderModel({
        name: "Local Box",
        apiBase: "http://localhost:11434/v1",
        secretName,
        secretRef: mod.secretRefForName(secretName),
        model: "llama-test",
      });
      expect(again.added).toBe(false);
    } finally {
      if (prev === undefined) delete process.env.CONTINUE_GLOBAL_DIR;
      else process.env.CONTINUE_GLOBAL_DIR = prev;
      vi.resetModules();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("denies a plaintext token: no .env fallback, no config write", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "continue-custom-"));
    const prev = process.env.CONTINUE_GLOBAL_DIR;
    process.env.CONTINUE_GLOBAL_DIR = dir;
    try {
      fs.writeFileSync(
        path.join(dir, "config.yaml"),
        "name: test\nmodels: []\n",
      );
      vi.resetModules();
      const mod = await import("./customProvider");
      const result = mod.addCustomProviderModel({
        name: "Local Box",
        apiBase: "http://localhost:11434/v1",
        apiKey: "dummy-token",
        model: "llama-test",
      });
      expect(result.added).toBe(false);
      expect(result.error).toContain("plaintext");
      expect(fs.existsSync(path.join(dir, ".env"))).toBe(false);
      const yaml = fs.readFileSync(path.join(dir, "config.yaml"), "utf8");
      expect(yaml).not.toContain("dummy-token");
      expect(yaml).not.toContain("llama-test");
    } finally {
      if (prev === undefined) delete process.env.CONTINUE_GLOBAL_DIR;
      else process.env.CONTINUE_GLOBAL_DIR = prev;
      vi.resetModules();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
