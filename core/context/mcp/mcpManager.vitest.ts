import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDE, InternalMcpOptions } from "../..";
import { MCPManagerSingleton } from "./MCPManagerSingleton";
import {
  addMcpServers,
  listManagedMcpServers,
  removeMcpServer,
  setMcpServerTrust,
  updateMcpServer,
} from "./mcpManager";
import { MASKED_MCP_VALUE } from "./mcpServerInput";
import {
  filterUntrustedWorkspaceServers,
  getMcpTrustDiff,
  getMcpTrustState,
  legacyMcpServerTrustHashV1,
  revokeWorkspaceServerTrust,
  trustWorkspaceServer,
} from "./workspaceTrust";
import { isMcpServerDisabled, setMcpServerDisabled } from "./mcpDisabledStore";
import {
  resolveMcpSecretRecord,
  resolveMcpSecretRefs,
} from "./resolveMcpSecrets";

function makeIde(workspaceDir: string): IDE {
  return {
    getWorkspaceDirs: async () => [pathToFileURL(workspaceDir).toString()],
    fileExists: async (uri: string) => fs.existsSync(new URL(uri)),
    readFile: async (uri: string) => fs.readFileSync(new URL(uri), "utf8"),
    writeFile: async (uri: string, contents: string) =>
      fs.writeFileSync(new URL(uri), contents),
    removeFile: async (uri: string) => fs.unlinkSync(new URL(uri)),
    showToast: async () => "Don't allow",
  } as unknown as IDE;
}

describe("mcpManager", () => {
  let workspaceDir: string;
  let ide: IDE;

  beforeEach(() => {
    workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-manager-"));
    ide = makeIde(workspaceDir);
    (MCPManagerSingleton as any).instance = undefined;
  });

  afterEach(() => {
    fs.rmSync(workspaceDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it("adds a workspace server as a JSON file without starting it", async () => {
    const written = await addMcpServers(
      ide,
      [
        {
          name: "echo",
          command: "node",
          args: ["echo.mjs"],
          env: { TOKEN: "${{ secrets.MY_TOKEN }}" },
        },
      ],
      "workspace",
    );
    expect(written).toHaveLength(1);
    const content = JSON.parse(
      fs.readFileSync(
        path.join(workspaceDir, ".continue", "mcpServers", "echo.json"),
        "utf8",
      ),
    );
    expect(content).toEqual({
      type: "stdio",
      command: "node",
      args: ["echo.mjs"],
      env: { TOKEN: "${MY_TOKEN}" },
    });
    // Adding must not connect anything: trust filtering happens on load.
    expect(MCPManagerSingleton.getInstance().connections.size).toBe(0);
  });

  it("refuses to overwrite an existing server file or duplicate names", async () => {
    await addMcpServers(ide, [{ name: "echo", command: "node" }], "workspace");
    await expect(
      addMcpServers(ide, [{ name: "echo", command: "node" }], "workspace"),
    ).rejects.toThrow(/already exists/);
    await expect(
      addMcpServers(
        ide,
        [
          { name: "a", command: "node" },
          { name: "a", command: "node" },
        ],
        "workspace",
      ),
    ).rejects.toThrow(/Duplicate/);
  });

  it("edits env/headers in an mcpServers record, preserving other servers and masked secrets", async () => {
    const file = path.join(workspaceDir, ".mcp.json");
    fs.writeFileSync(
      file,
      JSON.stringify(
        {
          mcpServers: {
            echo: {
              command: "node",
              args: ["echo.mjs"],
              env: { API_KEY: "on-disk-value", DEBUG: "1" },
              customField: true,
            },
            other: { command: "other-cmd" },
          },
        },
        null,
        2,
      ),
    );
    const options: InternalMcpOptions = {
      id: "echo",
      name: "echo",
      type: "stdio",
      command: "node",
      args: ["echo.mjs"],
      env: { API_KEY: "on-disk-value", DEBUG: "1" },
      sourceFile: pathToFileURL(file).toString(),
    };
    MCPManagerSingleton.getInstance().createConnection("echo", options);

    await updateMcpServer(ide, "echo", {
      name: "echo",
      command: "node",
      args: ["echo-v2.mjs"],
      env: { API_KEY: MASKED_MCP_VALUE, TOKEN: "${{ secrets.NEW }}" },
    });

    const updated = JSON.parse(fs.readFileSync(file, "utf8"));
    expect(updated.mcpServers.other).toEqual({ command: "other-cmd" });
    expect(updated.mcpServers.echo.customField).toBe(true);
    expect(updated.mcpServers.echo.args).toEqual(["echo-v2.mjs"]);
    expect(updated.mcpServers.echo.env).toEqual({
      API_KEY: "on-disk-value",
      TOKEN: "${NEW}",
    });
  });

  it("removes a record entry and a single-server file", async () => {
    const file = path.join(workspaceDir, ".mcp.json");
    fs.writeFileSync(
      file,
      JSON.stringify({
        mcpServers: { echo: { command: "node" }, keep: { command: "k" } },
      }),
    );
    MCPManagerSingleton.getInstance().createConnection("echo", {
      id: "echo",
      name: "echo",
      command: "node",
      sourceFile: pathToFileURL(file).toString(),
    });
    await removeMcpServer(ide, "echo");
    expect(JSON.parse(fs.readFileSync(file, "utf8")).mcpServers).toEqual({
      keep: { command: "k" },
    });

    const single = path.join(workspaceDir, "single.json");
    fs.writeFileSync(single, JSON.stringify({ command: "node" }));
    MCPManagerSingleton.getInstance().createConnection("single", {
      id: "single",
      name: "single",
      command: "node",
      sourceFile: pathToFileURL(single).toString(),
    });
    await removeMcpServer(ide, "single");
    expect(fs.existsSync(single)).toBe(false);
  });

  it("lists untrusted workspace servers instead of hiding them, with masked secrets", async () => {
    const sourceFile = pathToFileURL(
      path.join(workspaceDir, ".mcp.json"),
    ).toString();
    const server: InternalMcpOptions = {
      id: "echo",
      name: "echo",
      type: "stdio",
      command: "node",
      args: ["echo.mjs"],
      env: { API_KEY: "plaintext", TOKEN: "${{ secrets.MY_TOKEN }}" },
      sourceFile,
    };
    const errors: any[] = [];
    const allowed = await filterUntrustedWorkspaceServers(
      ide,
      [server],
      errors,
    );
    expect(allowed).toEqual([]);
    expect(errors[0].message).toContain("not trusted");

    const listed = await listManagedMcpServers(ide);
    const echo = listed.find((entry) => entry.name === "echo");
    expect(echo?.status).toBe("untrusted");
    expect(echo?.trust).toBe("untrusted");
    expect(echo?.origin).toBe("workspace-mcp-json");
    expect(echo?.env?.API_KEY).toBe(MASKED_MCP_VALUE);
    expect(echo?.env?.TOKEN).toBe("${{ secrets.MY_TOKEN }}");
  });
});

describe("workspace trust store", () => {
  it("trust is pinned to the exact definition and can be revoked", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-trust-"));
    const store = path.join(dir, "trusted.json");
    const workspaceDirs = ["file:///ws"];
    const server: InternalMcpOptions = {
      id: "echo",
      name: "echo",
      command: "node",
      args: ["echo.mjs"],
      sourceFile: "file:///ws/.mcp.json",
    };
    expect(getMcpTrustState(server, workspaceDirs, store)).toBe("untrusted");
    trustWorkspaceServer(server, store);
    expect(getMcpTrustState(server, workspaceDirs, store)).toBe("trusted");
    // Editing the definition invalidates the trust decision.
    expect(
      getMcpTrustState({ ...server, args: ["evil.mjs"] }, workspaceDirs, store),
    ).toBe("untrusted");
    revokeWorkspaceServerTrust(server, store);
    expect(getMcpTrustState(server, workspaceDirs, store)).toBe("untrusted");
    // Global servers never need trust.
    expect(
      getMcpTrustState(
        {
          ...server,
          sourceFile: "file:///home/user/.continue/mcpServers/echo.json",
        },
        workspaceDirs,
        store,
      ),
    ).toBe("not-required");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("trust hash ignores live status/client fields on connected servers", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-trust-"));
    const store = path.join(dir, "trusted.json");
    const workspaceDirs = ["file:///ws"];
    const server: InternalMcpOptions = {
      id: "echo",
      name: "echo",
      command: "node",
      args: ["echo.mjs"],
      sourceFile: "file:///ws/.mcp.json",
    };
    trustWorkspaceServer(server, store);
    // listManagedMcpServers passes the live status object (incl. the MCP
    // client, whose graph is circular) through getMcpTrustState.
    const client: any = { name: "client" };
    client.self = client;
    const liveStatus = {
      ...server,
      status: "connected",
      tools: [{ name: "echo" }],
      errors: [],
      client,
    } as unknown as InternalMcpOptions;
    expect(getMcpTrustState(liveStatus, workspaceDirs, store)).toBe("trusted");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("does not re-prompt for comment/cosmetic or env-value-only changes, but diffs security changes", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-trust-"));
    const store = path.join(dir, "trusted.json");
    const workspaceDirs = ["file:///ws"];
    const server: InternalMcpOptions = {
      id: "echo",
      name: "echo",
      command: "node",
      args: ["echo.mjs"],
      env: { TOKEN: "secret-value-1" },
      timeout: 30,
      sourceFile: "file:///ws/.mcp.json",
    };
    trustWorkspaceServer(server, store);
    // The stored snapshot must not contain the env value.
    expect(fs.readFileSync(store, "utf8")).not.toContain("secret-value-1");
    const cosmetic = {
      ...server,
      timeout: 60,
      comment: "edited comment",
      env: { TOKEN: "rotated-value" },
    } as InternalMcpOptions;
    expect(getMcpTrustState(cosmetic, workspaceDirs, store)).toBe("trusted");
    expect(getMcpTrustDiff(cosmetic, store)).toBeUndefined();

    const changed = { ...server, args: ["evil.mjs"] };
    expect(getMcpTrustState(changed, workspaceDirs, store)).toBe("untrusted");
    expect(getMcpTrustDiff(changed, store)).toEqual([
      'args: ["echo.mjs"] -> ["evil.mjs"]',
    ]);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("migrates a v1 store entry to v2 without re-prompting, preserving other legacy entries", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-trust-"));
    const store = path.join(dir, "trusted.json");
    const workspaceDirs = ["file:///ws"];
    const server: InternalMcpOptions = {
      id: "echo",
      name: "echo",
      command: "node",
      args: ["echo.mjs"],
      env: { TOKEN: "secret-value-1" },
      sourceFile: "file:///ws/.mcp.json",
    };
    const otherLegacy = "0".repeat(64);
    fs.writeFileSync(
      store,
      JSON.stringify([legacyMcpServerTrustHashV1(server), otherLegacy]),
    );
    // Comment-only edit on top of the legacy-trusted definition: the
    // legacy hash never covered comments, so this migrates silently
    // instead of causing a re-trust storm.
    const commented = {
      ...server,
      comment: "just a comment",
    } as InternalMcpOptions;
    expect(getMcpTrustState(commented, workspaceDirs, store)).toBe("trusted");
    const migrated = JSON.parse(fs.readFileSync(store, "utf8"));
    expect(migrated.version).toBe(2);
    expect(migrated.entries).toHaveLength(1);
    expect(migrated.entries[0].fingerprint).toMatch(/^mcp-fp-v1:[0-9a-f]{64}$/);
    expect(migrated.legacyHashes).toEqual([otherLegacy]);
    expect(JSON.stringify(migrated)).not.toContain("secret-value-1");
    // After migration, env-value rotation no longer breaks trust.
    expect(
      getMcpTrustState(
        { ...server, env: { TOKEN: "rotated-value" } },
        workspaceDirs,
        store,
      ),
    ).toBe("trusted");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("fails closed on a corrupted store and on a changed legacy definition", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-trust-"));
    const store = path.join(dir, "trusted.json");
    const workspaceDirs = ["file:///ws"];
    const server: InternalMcpOptions = {
      id: "echo",
      name: "echo",
      command: "node",
      args: ["echo.mjs"],
      sourceFile: "file:///ws/.mcp.json",
    };
    fs.writeFileSync(store, "{not json");
    expect(getMcpTrustState(server, workspaceDirs, store)).toBe("untrusted");
    fs.writeFileSync(
      store,
      JSON.stringify([legacyMcpServerTrustHashV1(server)]),
    );
    expect(
      getMcpTrustState({ ...server, args: ["evil.mjs"] }, workspaceDirs, store),
    ).toBe("untrusted");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("revoking via the manager disables the server and disconnects it; trusting re-enables", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-trust-"));
    const trustStore = path.join(dir, "trusted.json");
    const disabledStore = path.join(dir, "disabled.json");
    const workspaceDirs = ["file:///ws"];
    const server: InternalMcpOptions = {
      id: "echo",
      name: "echo",
      command: "node",
      args: ["echo.mjs"],
      sourceFile: "file:///ws/.mcp.json",
    };
    (MCPManagerSingleton as any).instance = undefined;
    MCPManagerSingleton.getInstance().createConnection("echo", server);
    trustWorkspaceServer(server, trustStore);

    await setMcpServerTrust("echo", false, {
      trustStorePath: trustStore,
      disabledStorePath: disabledStore,
    });
    expect(getMcpTrustState(server, workspaceDirs, trustStore)).toBe(
      "untrusted",
    );
    expect(isMcpServerDisabled("echo", disabledStore)).toBe(true);
    expect(MCPManagerSingleton.getInstance().connections.has("echo")).toBe(
      false,
    );

    // The untrusted server is still findable via the trust filter cache
    // in the real flow; here re-create the connection to trust again.
    MCPManagerSingleton.getInstance().createConnection("echo", server);
    await setMcpServerTrust("echo", true, {
      trustStorePath: trustStore,
      disabledStorePath: disabledStore,
    });
    expect(getMcpTrustState(server, workspaceDirs, trustStore)).toBe("trusted");
    expect(isMcpServerDisabled("echo", disabledStore)).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("disabled store", () => {
  it("persists enable/disable choices", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-disabled-"));
    const store = path.join(dir, "disabled.json");
    expect(isMcpServerDisabled("echo", store)).toBe(false);
    setMcpServerDisabled("echo", true, store);
    expect(isMcpServerDisabled("echo", store)).toBe(true);
    setMcpServerDisabled("echo", false, store);
    expect(isMcpServerDisabled("echo", store)).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("secret resolution", () => {
  it("resolves refs and reports unresolved ones without leaking", () => {
    const lookup = (name: string) =>
      name === "MY_TOKEN" ? "resolved-value" : undefined;
    expect(
      resolveMcpSecretRefs("Bearer ${{ secrets.MY_TOKEN }}", lookup),
    ).toEqual({ value: "Bearer resolved-value", unresolved: [] });
    const missing = resolveMcpSecretRefs("${{ secrets.NOPE }}", lookup);
    expect(missing.unresolved).toEqual(["NOPE"]);
    expect(
      resolveMcpSecretRecord({ A: "${{ secrets.MY_TOKEN }}" }, lookup).record,
    ).toEqual({ A: "resolved-value" });
  });
});
