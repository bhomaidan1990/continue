/**
 * Optional MCP server presets offered in the MCP manager.
 *
 * A preset is only a pre-filled server definition: adding one writes the
 * same JSON file as the manual form, into the workspace scope, persisted
 * disabled. Nothing is downloaded, installed or started by adding a
 * preset, and enabling it still goes through workspace trust and tool
 * pinning like every other server. Presets must never be always-on:
 * large tool catalogs would otherwise bloat every session's context.
 *
 * This module must stay free of Node/fs imports: the GUI imports it too.
 */

import type { McpServerInput } from "./mcpServerInput";

export interface McpPreset {
  id: string;
  title: string;
  description: string;
  /** Honest setup requirements, shown before the user adds the preset. */
  setupNote: string;
  homepage: string;
  /** Presets are workspace-scoped so enabling is trust-gated. */
  scope: "workspace";
  /** Added persisted-disabled; the user enables it explicitly. */
  startDisabled: true;
  server: McpServerInput;
}

export const MCP_PRESETS: McpPreset[] = [
  {
    id: "rea",
    title: "REA — Reverse Engineer Anything",
    description:
      "Reverse-engineer native binaries, Electron/JavaScript apps, .NET assemblies, Android apps and websites, with evidence-backed results. REA exposes a very large tool catalog (288 tools when checked), so keep it disabled except for reverse-engineering sessions; tools are discovered on demand via search_mcp_tools.",
    setupNote:
      "Requires Node.js (npx fetches the pinned rea-agents@7.2.0 package on first start; nothing is installed by adding this preset). Native analysis needs a decompiler you provide and are licensed for (Hopper, Ghidra or IDA) — run `npx rea-agents setup` yourself to configure providers; this preset never auto-installs decompilers. ELF layout inspection additionally needs REA_PWNTOOLS_PYTHON set (in the server env) to a Python with pwntools/pyelftools/Unicorn; REA reports the exact versions if missing. Only analyze software you own or are authorized to examine.",
    homepage: "https://github.com/morluto/rea",
    scope: "workspace",
    startDisabled: true,
    server: {
      name: "rea",
      type: "stdio",
      command: "npx",
      args: ["-y", "rea-agents@7.2.0", "mcp"],
    },
  },
];

export function findMcpPreset(id: string): McpPreset | undefined {
  return MCP_PRESETS.find((preset) => preset.id === id);
}

/** True when a server matching this preset is already configured. */
export function isMcpPresetAdded(
  preset: McpPreset,
  servers: { name: string; command?: string; args?: string[] }[],
): boolean {
  return servers.some(
    (server) =>
      server.name === preset.server.name ||
      (server.command === preset.server.command &&
        JSON.stringify(server.args ?? []) ===
          JSON.stringify(preset.server.args ?? [])),
  );
}
