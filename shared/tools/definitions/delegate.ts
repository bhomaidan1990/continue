// Design adapted from aaif-goose/goose (Apache-2.0) subagents; see
// implementations/delegate.ts for the clean-room reimplementation note.
import type { Tool } from "../..";
import { BUILT_IN_GROUP_NAME, BuiltInToolNames } from "../builtIn";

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
      "Delegate one or more independent tasks to isolated subagents that run in parallel (bounded by the user's parallel cap, default 3) and return reports. Each subagent has its own fresh context, may use a different configured chat model, and gets a restricted tool subset (no further delegation). Subagent tool calls inherit the parent's approval policy and are never more permissive: writes/shell still ask in Manual mode. Use for parallelizable research or independent subtasks; write self-contained prompts because subagents do not see this conversation.",
    parameters: {
      type: "object",
      properties: {
        tasks: {
          type: "array",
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
              model: {
                type: "string",
                description:
                  "Optional configured chat model title/id for this subagent; defaults to the parent model",
              },
              tools: {
                type: "array",
                items: { type: "string" },
                description:
                  "Optional tool-name subset (intersected with subagent-eligible tools; delegate/client-edit/MCP tools are always excluded)",
              },
            },
          },
        },
        prompt: {
          type: "string",
          description: "Shorthand for a single task instead of `tasks`",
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
        '[{"title":"Explore A","prompt":"..."},{"title":"Explore B","prompt":"..."}]',
      ],
    ],
  },
  toolCallIcon: "UserGroupIcon",
};
