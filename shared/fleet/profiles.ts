import {
  ExternalResource,
  WorkerCapability,
  WorkerConfig,
  WorkerProfileId,
} from "./types";
import { BuiltInToolNames } from "../tools/builtIn";

/**
 * Worker capability profile definitions (#109). Pure data and validation,
 * shared by the GUI, the fleet service and the delegate tool. Runtime
 * enforcement (filesystem confinement, shell policy) lives in
 * backend/fleet/profiles.ts.
 */

export type ShellPolicy = "none" | "tests" | "restricted";

export interface WorkerProfile {
  id: WorkerProfileId;
  label: string;
  capabilities: readonly WorkerCapability[];
  /** Built-in tools the profile may ever use, before requested subsets. */
  tools: readonly string[];
  shell: ShellPolicy;
  /** True when the profile must run inside an assigned git worktree. */
  requiresWorktree: boolean;
}

const READ_TOOLS: readonly string[] = [
  BuiltInToolNames.ReadFile,
  BuiltInToolNames.ReadFileRange,
  BuiltInToolNames.LSTool,
  BuiltInToolNames.GrepSearch,
  BuiltInToolNames.FileGlobSearch,
  BuiltInToolNames.ViewSubdirectory,
  BuiltInToolNames.ReadSkill,
];

/** Tools that reach the network; only with an explicit "network" grant. */
export const NETWORK_TOOLS: readonly string[] = [
  BuiltInToolNames.SearchWeb,
  BuiltInToolNames.FetchUrlContent,
];

/** Tools that write to the filesystem through the tool boundary. */
export const WRITE_TOOLS: readonly string[] = [
  BuiltInToolNames.CreateNewFile,
  BuiltInToolNames.RenameFile,
];

export const WORKER_PROFILES: Record<WorkerProfileId, WorkerProfile> = {
  researcher: {
    id: "researcher",
    label: "Researcher",
    capabilities: ["read", "search"],
    tools: READ_TOOLS,
    shell: "none",
    requiresWorktree: false,
  },
  reviewer: {
    id: "reviewer",
    label: "Reviewer",
    capabilities: ["read", "search", "inspectDiff", "runTests"],
    tools: [
      ...READ_TOOLS,
      BuiltInToolNames.ViewDiff,
      BuiltInToolNames.RunTerminalCommand,
    ],
    shell: "tests",
    requiresWorktree: false,
  },
  implementer: {
    id: "implementer",
    label: "Implementer",
    capabilities: [
      "read",
      "search",
      "write",
      "shell",
      "inspectDiff",
      "runTests",
    ],
    tools: [
      ...READ_TOOLS,
      BuiltInToolNames.ViewDiff,
      BuiltInToolNames.CreateNewFile,
      BuiltInToolNames.RenameFile,
      BuiltInToolNames.RunTerminalCommand,
    ],
    shell: "restricted",
    requiresWorktree: true,
  },
  tester: {
    id: "tester",
    label: "Tester",
    capabilities: ["read", "search", "inspectDiff", "runTests"],
    tools: [
      ...READ_TOOLS,
      BuiltInToolNames.ViewDiff,
      BuiltInToolNames.RunTerminalCommand,
    ],
    shell: "tests",
    requiresWorktree: true,
  },
  integrator: {
    id: "integrator",
    label: "Integrator",
    capabilities: ["read", "search", "write", "inspectDiff"],
    tools: [
      ...READ_TOOLS,
      BuiltInToolNames.ViewDiff,
      BuiltInToolNames.CreateNewFile,
      BuiltInToolNames.RenameFile,
    ],
    shell: "none",
    requiresWorktree: true,
  },
};

export const WORKER_PROFILE_IDS = Object.keys(
  WORKER_PROFILES,
) as WorkerProfileId[];

export const EXTERNAL_RESOURCES: readonly ExternalResource[] = [
  "docker",
  "database",
  "hardware",
  "shared-service",
  "network",
];

const CAPABILITIES: readonly WorkerCapability[] = [
  "read",
  "search",
  "write",
  "shell",
  "inspectDiff",
  "runTests",
];

/**
 * Resolve and validate the profile for a worker config. Unknown profiles,
 * unknown capabilities, unknown external resources and capabilities the
 * profile does not grant are all rejected: a config must never silently
 * widen a profile. Legacy configs that only set capabilities (#108) map
 * to the narrowest profile that covers them, except a bare "shell"
 * capability, which has no safe profile and is rejected.
 */
export function resolveProfile(
  config: Pick<WorkerConfig, "profile" | "capabilities" | "externalResources">,
): WorkerProfile {
  for (const resource of config.externalResources ?? []) {
    if (!EXTERNAL_RESOURCES.includes(resource)) {
      throw new Error(
        `Unknown external resource "${resource}". Valid: ${EXTERNAL_RESOURCES.join(", ")}`,
      );
    }
  }
  for (const capability of config.capabilities ?? []) {
    if (!CAPABILITIES.includes(capability)) {
      throw new Error(`Unknown worker capability "${capability}"`);
    }
  }
  let profile: WorkerProfile;
  if (config.profile !== undefined) {
    profile = WORKER_PROFILES[config.profile];
    if (!profile) {
      throw new Error(
        `Unknown worker profile "${config.profile}". Valid: ${WORKER_PROFILE_IDS.join(", ")}`,
      );
    }
  } else if (config.capabilities?.includes("write")) {
    profile = WORKER_PROFILES.implementer;
  } else if (config.capabilities?.includes("shell")) {
    throw new Error(
      'Capability "shell" needs an explicit worker profile (implementer for a restricted shell)',
    );
  } else if (config.capabilities?.includes("runTests")) {
    profile = WORKER_PROFILES.tester;
  } else if (config.capabilities?.includes("inspectDiff")) {
    profile = WORKER_PROFILES.reviewer;
  } else {
    profile = WORKER_PROFILES.researcher;
  }
  const excess = (config.capabilities ?? []).filter(
    (capability) => !profile.capabilities.includes(capability),
  );
  if (excess.length) {
    throw new Error(
      `Profile "${profile.id}" does not grant capabilities: ${excess.join(", ")}`,
    );
  }
  return profile;
}

export function validateWorkerConfig(config: WorkerConfig): WorkerProfile {
  return resolveProfile(config);
}

/** Tool names a worker may use: profile tools plus granted network tools. */
export function profileToolNames(
  profile: WorkerProfile,
  externalResources: readonly ExternalResource[] = [],
): string[] {
  return [
    ...profile.tools,
    ...(externalResources.includes("network") ? NETWORK_TOOLS : []),
  ];
}
