// Design adapted from aaif-goose/goose (Apache-2.0) subagents; see
// implementations/delegate.ts for the clean-room reimplementation note.
import type { Tool } from "../..";
import { BUILT_IN_GROUP_NAME, BuiltInToolNames } from "../builtIn";

export const MAX_DELEGATE_TASKS = 10;

export const delegateTool: Tool = {
  type: "function",
  displayTitle: "Delegate to Subagents",
  wouldLikeTo: "delegate task(s) to subagent(s)",
  isCurrently: "running subagent(s)",
  hasAlready: "ran subagent(s)",
  group: BUILT_IN_GROUP_NAME,
  readonly: false,
  function: {
    name: BuiltInToolNames.Delegate,
    description:
      "Delegate self-contained tasks to workers that run in the background under a capability profile (default researcher: read-only). Returns a runId and worker ids at once; call delegate_status with the runId to collect reports. Profiles: researcher (read/search), reviewer (read, inspect diffs, approved test commands), implementer (write inside an assigned git worktree, restricted shell), tester (approved test commands in an assigned worktree, inspect artifacts), integrator (prepare changes inside an assigned worktree, no shell). Write/test profiles fail closed without an isolated worktree and can never write the main workspace. Docker, databases, hardware, shared services and network need an explicit externalResources grant. Assign all affected files. Overlapping files run serially. A task with dependsOn starts after the named tasks finish and receives their reports. Each result receives independent read-only review, one owner revision if needed and a recheck. As lead, synthesize reviewed results, escalate unresolved findings and present proposed edits or worktree changes for human Review. Workers cannot delegate.",
    parameters: {
      type: "object",
      properties: {
        tasks: {
          type: "array",
          minItems: 1,
          maxItems: MAX_DELEGATE_TASKS,
          description: "Tasks to run (in parallel up to the configured cap).",
          items: {
            type: "object",
            required: ["prompt"],
            properties: {
              title: { type: "string", description: "Short card title" },
              prompt: {
                type: "string",
                description: "Self-contained task instructions",
              },
              files: {
                type: "array",
                items: { type: "string" },
                description:
                  'Workspace-relative files owned by this task. Use ["."] for the workspace root or ["folder/"] for a read-only directory listing, not edit ownership. Use exact names from ls.',
              },
              dependsOn: {
                type: "array",
                items: { type: "string" },
                description:
                  "Titles of tasks in this call that must finish first. Cycles are rejected.",
              },
              onDependencyFailure: {
                type: "string",
                enum: ["cancel", "run"],
                description:
                  "If a prerequisite does not complete: cancel this task (default) or run it anyway.",
              },
              profile: {
                type: "string",
                enum: [
                  "researcher",
                  "reviewer",
                  "implementer",
                  "tester",
                  "integrator",
                ],
                description:
                  "Capability profile enforced by the runtime. Omit for researcher (read-only). Implementer/integrator/tester require an isolated git worktree and fail closed without one.",
              },
              externalResources: {
                type: "array",
                items: {
                  type: "string",
                  enum: [
                    "docker",
                    "database",
                    "hardware",
                    "shared-service",
                    "network",
                  ],
                },
                description:
                  "Explicit grants for resources outside the assigned root. Omit to deny all of them.",
              },
              model: {
                type: "string",
                description:
                  "Optional configured chat model title/id. Omit or use default for the configured subagent model or parent model.",
              },
              tools: {
                type: "array",
                items: { type: "string" },
                description:
                  "Optional subset of the profile's built-in tools. Requesting a tool outside the profile never grants it. Use [] for text-only tasks.",
              },
              budget: {
                type: "object",
                description:
                  "Optional hard limits for this worker; exceeding one stops it",
                properties: {
                  maxSteps: { type: "number" },
                  maxToolCalls: { type: "number" },
                  maxInputTokens: { type: "number" },
                  maxOutputTokens: { type: "number" },
                  maxDurationSeconds: { type: "number" },
                },
              },
            },
          },
        },
        prompt: {
          type: "string",
          description:
            "Shorthand for a single research task instead of `tasks`",
        },
        budget: {
          type: "object",
          description:
            "Optional hard limits for the whole run, summed over all workers (duration is wall time); exceeding one stops every worker",
          properties: {
            maxSteps: { type: "number" },
            maxToolCalls: { type: "number" },
            maxInputTokens: { type: "number" },
            maxOutputTokens: { type: "number" },
            maxDurationSeconds: { type: "number" },
          },
        },
        maxSteps: {
          type: "number",
          description: "Max model/tool steps per subagent (default 12, max 25)",
        },
      },
    },
  },
  // Spawning subagents is itself an action the user approves in Manual mode.
  defaultToolPolicy: "allowedWithPermission",
  systemMessageDescription: {
    prefix: `To delegate independent tasks to parallel subagents, use the ${BuiltInToolNames.Delegate} tool. For example:`,
    exampleArgs: [
      [
        "tasks",
        '[{"title":"Explore A","prompt":"Summarize the supplied listing","files":["A/"],"tools":["ls"]},{"title":"Explore B","prompt":"Summarize the supplied listing","files":["B/"],"tools":["ls"]}]',
      ],
    ],
  },
  toolCallIcon: "UserGroupIcon",
};
