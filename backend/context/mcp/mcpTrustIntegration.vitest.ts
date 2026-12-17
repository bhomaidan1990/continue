import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { IDE, InternalMcpOptions } from "../..";
import { DurableAuditLog } from "../../audit/durableAuditLog";
import {
  assertUnattendedRecipeAllowed,
  resolveRunRecipe,
  validateUnattendedRecipe,
} from "../../scheduler/recipeApply";
import { requestApproval } from "../../tools/implementations/delegate";
import { applyAuditGate } from "@continuedev/shared/tools/permissions/autonomyPolicy";
import {
  decidePermission,
  makeAuditEntry,
  outcomeForPolicy,
} from "@continuedev/shared/tools/permissions/permissionModes";
import { loadJsonMcpConfigs } from "./json/loadJsonMcpConfigs";
import { isMcpServerDisabled } from "./mcpDisabledStore";
import { mcpServerFingerprint } from "./mcpFingerprint";
import { setMcpServerTrust } from "./mcpManager";
import { MCPManagerSingleton } from "./MCPManagerSingleton";
import {
  filterUntrustedWorkspaceServers,
  getMcpTrustDiff,
  getMcpTrustState,
  getUntrustedWorkspaceServers,
} from "./workspaceTrust";

/**
 * Stream C integration regressions: the seams between modules, exercised
 * through the real on-disk artefacts (.mcp.json, trust store, disabled
 * store, durable audit log, recipe file) rather than each unit alone.
 * Unit behaviour (fingerprint fields, mode matrix, recipe parsing,
 * subagent tree cancellation) stays covered by the per-module suites.
 */

let counter = 0;

describe("MCP trust integration (workspace .mcp.json lifecycle)", () => {
  let workspaceDir: string;
  let trustStore: string;
  let disabledStore: string;
  let toasts: string[];
  let toastChoice: string;
  let toastGate: Promise<void> | undefined;
  let baseArg: string;
  let ide: IDE;
  let serverName: string;

  const flushPrompts = async () => {
    // askToTrust is fire-and-forget from the filter; let it settle.
    await vi.waitFor(() => expect(toasts.length).toBeGreaterThan(0));
    await new Promise((resolve) => setImmediate(resolve));
  };

  function writeMcpJson(definition: Record<string, unknown>) {
    fs.writeFileSync(
      path.join(workspaceDir, ".mcp.json"),
      JSON.stringify({ mcpServers: { [serverName]: definition } }, null, 2),
    );
  }

  /** Load exactly as config load does, then apply the trust filter. */
  async function loadAndFilter(): Promise<{
    allowed: InternalMcpOptions[];
    errors: { message: string }[];
    loaded: InternalMcpOptions[];
  }> {
    const { mcpServers, errors: loadErrors } = await loadJsonMcpConfigs(
      ide,
      false,
    );
    expect(loadErrors).toEqual([]);
    const errors: { message: string }[] = [];
    const allowed = await filterUntrustedWorkspaceServers(
      ide,
      mcpServers,
      errors as never,
      trustStore,
    );
    return { allowed, errors, loaded: mcpServers };
  }

  beforeEach(() => {
    counter += 1;
    serverName = `echo-${counter}`;
    workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-trust-it-"));
    trustStore = path.join(workspaceDir, "trustedMcpServers.json");
    disabledStore = path.join(workspaceDir, "disabledMcpServers.json");
    toasts = [];
    toastChoice = "Don't allow";
    toastGate = undefined;
    // Unique per test so prompt-suppression state cannot leak across
    // tests (keyed by server identity + source + fingerprint).
    baseArg = `echo-${counter}.mjs`;
    ide = {
      getWorkspaceDirs: async () => [pathToFileURL(workspaceDir).toString()],
      fileExists: async (uri: string) => fs.existsSync(new URL(uri)),
      readFile: async (uri: string) => fs.readFileSync(new URL(uri), "utf8"),
      writeFile: async (uri: string, contents: string) =>
        fs.writeFileSync(new URL(uri), contents),
      removeFile: async (uri: string) => fs.unlinkSync(new URL(uri)),
      showToast: async (_type: string, message: string) => {
        toasts.push(message);
        if (toastGate) {
          await toastGate;
        }
        return toastChoice;
      },
    } as unknown as IDE;
    (MCPManagerSingleton as any).instance = undefined;
  });

  afterEach(async () => {
    // Clear the module-global untrusted cache for the next test.
    await filterUntrustedWorkspaceServers(ide, [], [], trustStore);
    (MCPManagerSingleton as any).instance = undefined;
    fs.rmSync(workspaceDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it("untrusted workspace .mcp.json server never starts; declining is not re-prompted for the same fingerprint", async () => {
    writeMcpJson({ command: "node", args: [baseArg] });

    const first = await loadAndFilter();
    await flushPrompts();
    expect(first.loaded.map((s) => s.name)).toEqual([serverName]);
    expect(first.allowed).toEqual([]);
    expect(first.errors).toEqual([]);
    expect(getUntrustedWorkspaceServers().map((s) => s.name)).toEqual([
      serverName,
    ]);
    // Never started: no connection was created for it.
    expect(MCPManagerSingleton.getInstance().connections.size).toBe(0);
    expect(toasts).toHaveLength(1);
    expect(toasts[0]).toContain(`node ${baseArg}`);
    expect(toasts[0]).toContain("Only allow it if you trust this workspace");

    // Reload (fresh parse from disk): still filtered, no second prompt.
    const second = await loadAndFilter();
    await new Promise((resolve) => setImmediate(resolve));
    expect(second.allowed).toEqual([]);
    expect(second.errors).toEqual([]);
    expect(toasts).toHaveLength(1);
    expect(
      getMcpTrustState(
        second.loaded[0],
        [pathToFileURL(workspaceDir).toString()],
        trustStore,
      ),
    ).toBe("untrusted");
  });

  it("two servers with identical definitions each prompt for their own trust", async () => {
    // Regression: prompt suppression was keyed by fingerprint alone, so
    // "echo" (.mcp.json) never prompted when "echo-yaml" with the same
    // command/args had already prompted (ai-pc engine gate 2026-12-15).
    fs.writeFileSync(
      path.join(workspaceDir, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          [serverName]: { command: "node", args: [baseArg] },
          [`${serverName}-twin`]: { command: "node", args: [baseArg] },
        },
      }),
    );
    const { allowed, loaded } = await loadAndFilter();
    await vi.waitFor(() => expect(toasts.length).toBe(2));
    expect(loaded.map((s) => s.name).sort()).toEqual(
      [serverName, `${serverName}-twin`].sort(),
    );
    expect(allowed).toEqual([]);
    expect(toasts.some((t) => t.includes(`"${serverName}"`))).toBe(true);
    expect(toasts.some((t) => t.includes(`"${serverName}-twin"`))).toBe(true);
    // Reload: neither re-prompts.
    await loadAndFilter();
    await new Promise((resolve) => setImmediate(resolve));
    expect(toasts).toHaveLength(2);
  });

  it("Allow is remembered across reloads until a security field changes; the change re-prompts with a diff and re-consent restores trust", async () => {
    toastChoice = "Allow";
    writeMcpJson({
      command: "node",
      args: [baseArg],
      env: { TOKEN: "value-1" },
    });

    // First load is filtered while the prompt is answered; the trust
    // decision then applies from the next load on.
    expect((await loadAndFilter()).allowed).toEqual([]);
    await flushPrompts();
    expect((await loadAndFilter()).allowed.map((s) => s.name)).toEqual([
      serverName,
    ]);
    expect(toasts).toHaveLength(1);

    // Secret-value rotation only: fingerprint covers env key names, so
    // trust is remembered and there is no re-prompt.
    writeMcpJson({
      command: "node",
      args: [baseArg],
      env: { TOKEN: "rotated-value" },
    });
    expect((await loadAndFilter()).allowed).toHaveLength(1);
    expect(toasts).toHaveLength(1);
    expect(fs.readFileSync(trustStore, "utf8")).not.toContain("value-1");
    expect(fs.readFileSync(trustStore, "utf8")).not.toContain("rotated");

    // Security-relevant change: filtered again, diff in error + prompt.
    writeMcpJson({
      command: "node",
      args: ["evil.mjs"],
      env: { TOKEN: "rotated-value" },
    });
    let releaseToast: () => void = () => {};
    toastGate = new Promise<void>((resolve) => {
      releaseToast = resolve;
    });
    const changed = await loadAndFilter();
    await vi.waitFor(() => expect(toasts).toHaveLength(2));
    expect(changed.allowed).toEqual([]);
    expect(changed.errors).toEqual([]);
    expect(toasts[1]).toContain(
      `Its definition changed since you trusted it: args: ["${baseArg}"] -> ["evil.mjs"]`,
    );
    expect(getMcpTrustDiff(changed.loaded[0], trustStore)).toEqual([
      `args: ["${baseArg}"] -> ["evil.mjs"]`,
    ]);
    releaseToast();
    toastGate = undefined;
    await new Promise((resolve) => setImmediate(resolve));

    // The Allow above was the re-consent: next load starts it again.
    expect((await loadAndFilter()).allowed).toHaveLength(1);
    expect(getMcpTrustDiff(changed.loaded[0], trustStore)).toBeUndefined();
  });

  it("revoke disables and disconnects, the next load filters it out without re-prompting, and re-trust clears the disabled flag", async () => {
    toastChoice = "Allow";
    writeMcpJson({ command: "node", args: [baseArg] });
    await loadAndFilter();
    await flushPrompts();
    const { allowed } = await loadAndFilter();
    expect(allowed).toHaveLength(1);
    MCPManagerSingleton.getInstance().createConnection(serverName, allowed[0]);

    const reviewed = {
      id: serverName,
      sourceFile: allowed[0].sourceFile!,
      fingerprint: mcpServerFingerprint(allowed[0]),
    };
    await setMcpServerTrust(
      { ...reviewed, trusted: false },
      {
        trustStorePath: trustStore,
        disabledStorePath: disabledStore,
      },
    );
    expect(isMcpServerDisabled(serverName, disabledStore)).toBe(true);
    expect(MCPManagerSingleton.getInstance().connections.has(serverName)).toBe(
      false,
    );

    const afterRevoke = await loadAndFilter();
    await new Promise((resolve) => setImmediate(resolve));
    expect(afterRevoke.allowed).toEqual([]);
    // Revoking in the GUI must not immediately re-prompt via toast.
    expect(toasts).toHaveLength(1);
    expect(getUntrustedWorkspaceServers().map((s) => s.name)).toEqual([
      serverName,
    ]);

    // Re-trust from the untrusted list ("Trust & start").
    await setMcpServerTrust(
      { ...reviewed, trusted: true },
      {
        trustStorePath: trustStore,
        disabledStorePath: disabledStore,
      },
    );
    expect(isMcpServerDisabled(serverName, disabledStore)).toBe(false);
    expect((await loadAndFilter()).allowed).toHaveLength(1);
  });

  it("headless/scheduled run naming the untrusted server is denied fail-closed, agent mode included", async () => {
    writeMcpJson({ command: "node", args: [baseArg] });
    const { allowed } = await loadAndFilter();
    await flushPrompts();
    expect(allowed).toEqual([]);

    const recipePath = path.join(workspaceDir, "nightly.yaml");
    fs.writeFileSync(
      recipePath,
      [
        "name: nightly",
        "model: Local",
        "mode: agent",
        "mcpServers:",
        `  - ${serverName}`,
        "prompt: do the thing",
        "",
      ].join("\n"),
    );
    const recipe = resolveRunRecipe({ recipePath });
    const config = {
      chatModels: [{ title: "Local", model: "local-1" }],
      selectedChatModelTitle: "Local",
      mcpServers: [],
      // Exactly what core passes from the trust filter (core.ts).
      untrustedMcpServers: getUntrustedWorkspaceServers().map((s) => ({
        id: s.id,
        name: s.name,
      })),
      contextProviders: [],
    };
    const { errors } = validateUnattendedRecipe(recipe, { config });
    expect(errors.join("\n")).toContain("untrusted workspace server");
    expect(errors.join("\n")).toContain("will not be started or trusted");
    expect(errors.join("\n")).toContain("never imply autonomous");
    expect(() => assertUnattendedRecipeAllowed(recipe, { config })).toThrow(
      /untrusted/,
    );
    // The denied run must not have trusted or started anything.
    expect(MCPManagerSingleton.getInstance().connections.size).toBe(0);
    expect(fs.existsSync(trustStore)).toBe(false);

    // A chat-only recipe with explicitly no MCP still passes the gate.
    const chatPath = path.join(workspaceDir, "chat.yaml");
    fs.writeFileSync(
      chatPath,
      "name: chat\nmodel: Local\nmode: chat\nmcpServers: []\nprompt: hi\n",
    );
    expect(
      assertUnattendedRecipeAllowed(
        resolveRunRecipe({ recipePath: chatPath }),
        {
          config,
        },
      ),
    ).toBe("Local");
  });
});

describe("permission bypass integration (trust/pinning -> mode -> audit gate)", () => {
  it("autonomous opt-in + remembered allow cannot resurrect a disabled (untrusted/pinned) MCP tool, and audit failure cannot weaken the deny", () => {
    const decision = decidePermission({
      mode: "autonomous",
      autonomousOptedIn: true,
      toolName: "echo_tool",
      isMcp: true,
      readonly: true, // advisory MCP annotation, not a boundary
      basePolicy: "disabled",
      rules: [
        {
          id: "r1",
          toolName: "echo_tool",
          decision: "allow",
          createdAt: 0,
        },
      ],
    });
    expect(decision.policy).toBe("disabled");
    expect(decision.reason).toBe("base-disabled");
    expect(applyAuditGate(decision.policy, false).policy).toBe("disabled");
  });

  it("remembered allow + autonomous still ask when pinning downgraded the MCP tool to ask-first", () => {
    const decision = decidePermission({
      mode: "autonomous",
      autonomousOptedIn: true,
      toolName: "echo_tool",
      isMcp: true,
      basePolicy: "allowedWithPermission",
      rules: [
        { id: "r1", toolName: "echo_tool", decision: "allow", createdAt: 0 },
      ],
    });
    expect(decision.policy).toBe("allowedWithPermission");
    expect(decision.reason).toBe("mcp-pinning-ask");
    expect(decision.autoApproved).toBe(false);
  });

  it("autonomous auto-approval is effective only after a durable audit append; a corrupt log downgrades it to ask", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "perm-audit-it-"));
    try {
      const auditFile = path.join(dir, "permission-audit.jsonl");
      const input = {
        mode: "autonomous" as const,
        autonomousOptedIn: true,
        toolName: "run_terminal_command",
        args: { command: "make test TOKEN=secret-value" },
        basePolicy: "allowedWithPermission" as const,
      };
      const decision = decidePermission(input);
      expect(decision.policy).toBe("allowedWithoutPermission");

      const auditOk = (() => {
        try {
          new DurableAuditLog(auditFile).append({
            ...makeAuditEntry(input, decision),
            outcome: outcomeForPolicy(decision.policy),
          });
          return true;
        } catch {
          return false;
        }
      })();
      expect(auditOk).toBe(true);
      expect(applyAuditGate(decision.policy, auditOk)).toEqual({
        policy: "allowedWithoutPermission",
        outcome: "auto-approved",
        downgraded: false,
      });
      expect(fs.readFileSync(auditFile, "utf8")).not.toContain("secret-value");

      // Corrupt the log: the next auto-approval must degrade to ask.
      fs.appendFileSync(auditFile, "{tampered\n");
      const auditOkAfterTamper = (() => {
        try {
          new DurableAuditLog(auditFile).append({
            ...makeAuditEntry(input, decision),
            outcome: outcomeForPolicy(decision.policy),
          });
          return true;
        } catch {
          return false;
        }
      })();
      expect(auditOkAfterTamper).toBe(false);
      expect(applyAuditGate(decision.policy, auditOkAfterTamper)).toEqual({
        policy: "allowedWithPermission",
        outcome: "ask",
        downgraded: true,
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("subagent cancellation integration (parent Stop -> durable audit)", () => {
  it("cancelling a pending approval denies fail-closed, discards a late approval, and audit-logs subagent-cancelled redacted", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "subagent-audit-it-"));
    try {
      const auditFile = path.join(dir, "permission-audit.jsonl");
      const log = new DurableAuditLog(auditFile);
      const controller = new AbortController();
      let resolveApproval: (v: { approved: boolean }) => void = () => {};
      const tool = {
        type: "function",
        displayTitle: "run_terminal_command",
        readonly: false,
        group: "Built-In",
        defaultToolPolicy: "allowedWithPermission",
        function: {
          name: "run_terminal_command",
          parameters: { type: "object", properties: {} },
        },
      } as never;

      const pending = requestApproval(
        {
          requestSubagentApproval: () =>
            new Promise((resolve) => {
              resolveApproval = resolve;
            }),
        } as never,
        {
          subagentId: "s1",
          title: "child",
          tool,
          args: { command: "echo TOKEN=secret-value" },
        },
        controller.signal,
        (entry) => {
          log.append(entry);
        },
      );
      await new Promise((resolve) => setImmediate(resolve));
      controller.abort();
      // Late GUI approval after Stop must be discarded.
      resolveApproval({ approved: true });

      const result = await pending;
      expect(result.approved).toBe(false);
      expect(result.reason).toContain("Cancelled by parent Stop");

      const listed = new DurableAuditLog(auditFile).list(10);
      expect(listed.verification).toEqual({ ok: true, checked: 1 });
      expect(listed.entries).toHaveLength(1);
      expect(listed.entries[0].reason).toBe("subagent-cancelled");
      expect(listed.entries[0].outcome).toBe("denied");
      expect(fs.readFileSync(auditFile, "utf8")).not.toContain("secret-value");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
