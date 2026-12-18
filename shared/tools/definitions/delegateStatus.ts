import type { Tool } from "../..";
import { BUILT_IN_GROUP_NAME, BuiltInToolNames } from "../builtIn";

export const delegateStatusTool: Tool = {
  type: "function",
  displayTitle: "Check Subagents",
  wouldLikeTo: "check delegated run {{{ runId }}}",
  isCurrently: "checking delegated run {{{ runId }}}",
  hasAlready: "checked delegated run {{{ runId }}}",
  readonly: true,
  group: BUILT_IN_GROUP_NAME,
  function: {
    name: BuiltInToolNames.DelegateStatus,
    description:
      "Read the state of a background run started by delegate: one JSON line per worker with its state, telemetry and, once finished, its validated result (summary, findings with verified evidence paths, confidence, or blockers). Set waitSeconds to wait until every worker has finished.",
    parameters: {
      type: "object",
      required: ["runId"],
      properties: {
        runId: {
          type: "string",
          description: "runId returned by delegate",
        },
        workerId: {
          type: "string",
          description:
            "Optional worker id: return that worker's full reviewed report instead of the run summary",
        },
        waitSeconds: {
          type: "number",
          description:
            "Seconds to wait for the run to finish before answering (0-300, default 0)",
        },
      },
    },
  },
  defaultToolPolicy: "allowedWithoutPermission",
  toolCallIcon: "UserGroupIcon",
};
