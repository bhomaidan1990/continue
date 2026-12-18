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
      "Delegate self-contained tasks to read-only workers that run in the background. Returns a runId and worker ids at once; call delegate_status with the runId to collect reports. Assign all affected files for edit proposals. Overlapping files run serially. A task with dependsOn starts after the named tasks finish and receives their reports. Each proposal receives independent read-only review, one owner revision if needed and a recheck. As lead, synthesize reviewed results, escalate unresolved findings and present proposed edits for human Review. Workers cannot write, run shell commands or delegate.",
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
              model: {
                type: "string",
                description:
                  "Optional configured chat model title/id. Omit or use default for the configured subagent model or parent model.",
              },
              tools: {
                type: "array",
                items: { type: "string" },
                description:
                  "Optional subset of read-only built-ins. Use [] for text-only tasks.",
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
