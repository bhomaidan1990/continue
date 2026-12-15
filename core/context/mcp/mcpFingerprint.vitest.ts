import { describe, expect, it } from "vitest";
import { InternalMcpOptions } from "../..";
import golden from "./mcpFingerprint.golden.json";
import {
  canonicalMcpFingerprintInput,
  diffMcpFingerprintFields,
  mcpFingerprintFields,
  mcpServerFingerprint,
} from "./mcpFingerprint";

const base: InternalMcpOptions = {
  id: "echo",
  name: "echo",
  type: "stdio",
  command: "node",
  args: ["echo.mjs"],
  cwd: "/ws",
  env: { TOKEN: "secret-value-1", DEBUG: "1" },
  sourceFile: "file:///ws/.mcp.json",
};

describe("mcp fingerprint golden fixtures", () => {
  it("pins canonical input and fingerprint for every fixture", () => {
    expect(golden.length).toBeGreaterThan(0);
    for (const fixture of golden) {
      const server = fixture.server as unknown as InternalMcpOptions;
      expect(
        canonicalMcpFingerprintInput(mcpFingerprintFields(server)),
        fixture.name,
      ).toBe(fixture.canonical);
      expect(mcpServerFingerprint(server), fixture.name).toBe(
        fixture.fingerprint,
      );
    }
  });

  it("never includes env values, apiKey, or header values", () => {
    for (const fixture of golden) {
      expect(fixture.canonical).not.toContain("secret");
      expect(fixture.canonical).not.toContain("hunter2");
      expect(fixture.canonical).not.toContain("Bearer");
    }
  });
});

describe("mcp fingerprint stability (no re-consent)", () => {
  it("ignores key order, comments, and other non-security fields", () => {
    const reordered = {
      sourceFile: "file:///elsewhere/.mcp.json",
      timeout: 99,
      comment: "edited comment",
      description: "new description",
      name: "renamed",
      id: "renamed",
      env: { DEBUG: "1", TOKEN: "secret-value-1" },
      cwd: "/ws",
      args: ["echo.mjs"],
      command: "node",
      type: "stdio",
      faviconUrl: "https://example.com/icon.png",
      requestOptions: { headers: { Authorization: "Bearer rotated" } },
    } as unknown as InternalMcpOptions;
    expect(mcpServerFingerprint(reordered)).toBe(mcpServerFingerprint(base));
  });

  it("ignores env value rotation and apiKey changes", () => {
    expect(
      mcpServerFingerprint({
        ...base,
        env: { TOKEN: "rotated-value", DEBUG: "0" },
      }),
    ).toBe(mcpServerFingerprint(base));
    const http: InternalMcpOptions = {
      id: "web",
      name: "web",
      url: "https://example.com/mcp",
      apiKey: "key-1",
    };
    expect(mcpServerFingerprint({ ...http, apiKey: "key-2" })).toBe(
      mcpServerFingerprint(http),
    );
  });

  it("normalizes absent vs empty args/env/cwd and URL casing/default port", () => {
    const minimal: InternalMcpOptions = {
      id: "min",
      name: "min",
      command: "npx",
    };
    expect(
      mcpServerFingerprint({ ...minimal, args: [], env: {}, cwd: "" }),
    ).toBe(mcpServerFingerprint(minimal));
    const http: InternalMcpOptions = {
      id: "web",
      name: "web",
      url: "https://example.com/mcp",
    };
    expect(
      mcpServerFingerprint({ ...http, url: "HTTPS://EXAMPLE.COM:443/mcp" }),
    ).toBe(mcpServerFingerprint(http));
  });

  it("ignores live status/client fields, including circular graphs", () => {
    const client: any = { name: "client" };
    client.self = client;
    const liveStatus = {
      ...base,
      status: "connected",
      tools: [{ name: "echo" }],
      errors: ["boom"],
      client,
    } as unknown as InternalMcpOptions;
    expect(mcpServerFingerprint(liveStatus)).toBe(mcpServerFingerprint(base));
  });
});

describe("mcp fingerprint sensitivity (re-consent required)", () => {
  it("changes for every security-relevant field", () => {
    const fingerprint = mcpServerFingerprint(base);
    const mutations: InternalMcpOptions[] = [
      { ...base, command: "python" },
      { ...base, args: ["evil.mjs"] },
      { ...base, args: ["echo.mjs", "--extra"] },
      { ...base, cwd: "/elsewhere" },
      { ...base, env: { TOKEN: "secret-value-1", DEBUG: "1", NEW: "x" } },
      { ...base, env: { TOKEN: "secret-value-1" } },
    ];
    for (const mutated of mutations) {
      expect(mcpServerFingerprint(mutated)).not.toBe(fingerprint);
    }
    // Args order is significant.
    expect(mcpServerFingerprint({ ...base, args: ["a", "b"] })).not.toBe(
      mcpServerFingerprint({ ...base, args: ["b", "a"] }),
    );
    // Empty-string arg is not the same as no args.
    expect(mcpServerFingerprint({ ...base, args: [""] })).not.toBe(
      mcpServerFingerprint({ ...base, args: [] }),
    );

    const http: InternalMcpOptions = {
      id: "web",
      name: "web",
      type: "streamable-http",
      url: "https://example.com/mcp",
    };
    expect(
      mcpServerFingerprint({ ...http, url: "https://example.com/other" }),
    ).not.toBe(mcpServerFingerprint(http));
    expect(
      mcpServerFingerprint({ ...http, url: "https://evil.example.com/mcp" }),
    ).not.toBe(mcpServerFingerprint(http));
    expect(mcpServerFingerprint({ ...http, type: "sse" })).not.toBe(
      mcpServerFingerprint(http),
    );
  });

  it("diffs changed fields by name only, without env values", () => {
    const diff = diffMcpFingerprintFields(
      mcpFingerprintFields(base),
      mcpFingerprintFields({
        ...base,
        args: ["evil.mjs"],
        env: { TOKEN: "rotated", EXTRA: "x" },
      }),
    );
    expect(diff).toEqual([
      'args: ["echo.mjs"] -> ["evil.mjs"]',
      'envKeys: ["DEBUG","TOKEN"] -> ["EXTRA","TOKEN"]',
    ]);
    expect(diff.join(" ")).not.toContain("rotated");
    expect(
      diffMcpFingerprintFields(
        mcpFingerprintFields(base),
        mcpFingerprintFields({
          ...base,
          env: { TOKEN: "rotated", DEBUG: "0" },
        }),
      ),
    ).toEqual([]);
  });
});
