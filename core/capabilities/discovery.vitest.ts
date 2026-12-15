import { describe, expect, it } from "vitest";

import type { IDE } from "..";
import { discoverMcpServers, discoverSkills, discoverTools } from "./discovery";

describe("discoverMcpServers (Grok contribution, adapted)", () => {
  it("maps connection status without granting trust", () => {
    const servers = discoverMcpServers(
      new Map([
        ["ok", { status: "connected" }],
        ["bad", { status: "error" }],
        ["off", { status: "disabled" }],
        ["idle", { status: "not-connected" }],
      ]),
    );
    expect(servers.map((s) => [s.name, s.status, s.validation.state])).toEqual([
      ["ok", "enabled", "valid"],
      ["bad", "enabled", "invalid"],
      ["off", "disabled", "unknown"],
      ["idle", "enabled", "unknown"],
    ]);
    expect(servers[0].id).toBe("mcp-server:mcp-server:ok");
  });
});

describe("discoverSkills / discoverTools", () => {
  const ide = {
    getWorkspaceDirs: async () => ["file:///ws"],
    fileExists: async () => false,
    readFile: async () => "",
    listDir: async () => [],
  } as unknown as IDE;

  it("returns no skills when no skill dirs exist", async () => {
    await expect(discoverSkills(ide)).resolves.toEqual([]);
  });

  it("projects base + config-dependent tools without executing them", async () => {
    const tools = await discoverTools({
      ide,
      rules: [],
      enableExperimentalTools: false,
      isRemote: false,
      modelName: undefined,
    });
    expect(tools.length).toBeGreaterThan(5);
    expect(tools.every((t) => t.kind === "tool")).toBe(true);
    expect(tools.some((t) => t.name === "read_skill")).toBe(true);
    expect(new Set(tools.map((t) => t.id)).size).toBe(tools.length);
  });
});
