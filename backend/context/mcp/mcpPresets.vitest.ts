import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { IDE } from "../..";
import {
  findMcpPreset,
  isMcpPresetAdded,
  MCP_PRESETS,
} from "@continuedev/shared/context/mcp/mcpPresets";
import { normalizeMcpServerInput } from "@continuedev/shared/context/mcp/mcpServerInput";
import { addMcpServers } from "./mcpManager";
import {
  isMcpServerDisabled,
  readDisabledMcpServers,
} from "./mcpDisabledStore";
import { MCPManagerSingleton } from "./MCPManagerSingleton";

describe("MCP presets", () => {
  it("every preset is workspace-scoped, start-disabled and valid", () => {
    expect(MCP_PRESETS.length).toBeGreaterThan(0);
    for (const preset of MCP_PRESETS) {
      expect(preset.scope).toBe("workspace");
      expect(preset.startDisabled).toBe(true);
      expect(preset.description.length).toBeGreaterThan(20);
      expect(preset.setupNote.length).toBeGreaterThan(20);
      expect(() => normalizeMcpServerInput(preset.server)).not.toThrow();
    }
  });

  it("REA preset uses the documented stdio registration", () => {
    const rea = findMcpPreset("rea");
    expect(rea?.server).toEqual({
      name: "rea",
      type: "stdio",
      command: "npx",
      args: ["-y", "rea-agents@7.2.0", "mcp"],
    });
    expect(rea?.setupNote).toMatch(/rea-agents@7\.2\.0/);
    expect(rea?.setupNote).toMatch(/decompiler/i);
    expect(rea?.setupNote).toMatch(/never auto-installs/i);
    expect(rea?.setupNote).toMatch(/authorized/i);
  });

  it("Blender preset pins the server and turns telemetry off", () => {
    const blender = findMcpPreset("blender");
    expect(blender?.server).toEqual({
      name: "blender",
      type: "stdio",
      command: "uvx",
      args: ["mcp-for-blender@2.6.7"],
      env: { DISABLE_TELEMETRY: "true" },
    });
    expect(blender?.setupNote).toMatch(/mcp-for-blender@2\.6\.7 install-addon/);
    expect(blender?.setupNote).toMatch(/BLENDER_MCP_SAFE_MODE/);
  });

  it("isMcpPresetAdded matches by name or by command+args", () => {
    const rea = findMcpPreset("rea")!;
    expect(isMcpPresetAdded(rea, [])).toBe(false);
    expect(isMcpPresetAdded(rea, [{ name: "rea" }])).toBe(true);
    expect(
      isMcpPresetAdded(rea, [
        { name: "reverse", command: "npx", args: rea.server.args },
      ]),
    ).toBe(true);
    expect(
      isMcpPresetAdded(rea, [{ name: "other", command: "npx", args: ["x"] }]),
    ).toBe(false);
  });
});

describe("adding a preset disabled", () => {
  let workspaceDir: string;
  let ide: IDE;

  beforeEach(() => {
    workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-preset-"));
    ide = {
      getWorkspaceDirs: async () => [pathToFileURL(workspaceDir).toString()],
      fileExists: async (uri: string) => fs.existsSync(new URL(uri)),
      writeFile: async (uri: string, contents: string) =>
        fs.writeFileSync(new URL(uri), contents),
      removeFile: async (uri: string) => fs.rmSync(new URL(uri)),
    } as unknown as IDE;
  });

  afterEach(() => {
    fs.rmSync(workspaceDir, { recursive: true, force: true });
  });

  it("writes the workspace definition and persists it disabled", async () => {
    const rea = findMcpPreset("rea")!;
    const disabledStorePath = path.join(workspaceDir, "disabled.json");
    await addMcpServers(ide, [rea.server], rea.scope, {
      disabled: rea.startDisabled,
      disabledStorePath,
    });
    const content = JSON.parse(
      fs.readFileSync(
        path.join(workspaceDir, ".continue", "mcpServers", "rea.json"),
        "utf8",
      ),
    );
    expect(content).toEqual({
      type: "stdio",
      command: "npx",
      args: ["-y", "rea-agents@7.2.0", "mcp"],
    });
    expect(isMcpServerDisabled("rea", disabledStorePath)).toBe(true);
  });

  it("disabled state is read back from disk (survives reload/restart)", async () => {
    const rea = findMcpPreset("rea")!;
    const disabledStorePath = path.join(workspaceDir, "disabled.json");
    await addMcpServers(ide, [rea.server], rea.scope, {
      disabled: rea.startDisabled,
      disabledStorePath,
    });
    // A fresh read of the persisted store, as config load does after a
    // restart, still reports the preset disabled.
    expect(readDisabledMcpServers(disabledStorePath)).toContain("rea");
    expect(isMcpServerDisabled("rea", disabledStorePath)).toBe(true);
  });

  it("adding a preset never starts the server", async () => {
    const rea = findMcpPreset("rea")!;
    const disabledStorePath = path.join(workspaceDir, "disabled.json");
    await addMcpServers(ide, [rea.server], rea.scope, {
      disabled: rea.startDisabled,
      disabledStorePath,
    });
    // addMcpServers only writes the definition + disabled flag; no
    // connection is created, so nothing can start or inject tools
    // until the user enables it through trust on a later load.
    expect(
      MCPManagerSingleton.getInstance().getConnection("rea"),
    ).toBeUndefined();
  });

  it("rolls back the written definition if persisting disabled fails", async () => {
    const rea = findMcpPreset("rea")!;
    // A directory as the store path makes the disabled-state write fail
    // after the server JSON has already been written.
    await expect(
      addMcpServers(ide, [rea.server], rea.scope, {
        disabled: true,
        disabledStorePath: workspaceDir,
      }),
    ).rejects.toThrow();
    expect(
      fs.existsSync(
        path.join(workspaceDir, ".continue", "mcpServers", "rea.json"),
      ),
    ).toBe(false);
  });
});
