import type { Tool } from "../..";
import { BUILT_IN_GROUP_NAME, BuiltInToolNames } from "../builtIn";

export function readSkillTool(): Tool {
  return {
    type: "function",
    displayTitle: "Read Skill",
    wouldLikeTo: "read skill {{{ skillName }}}",
    isCurrently: "reading skill {{{ skillName }}}",
    hasAlready: "read skill {{{ skillName }}}",
    readonly: true,
    isInstant: true,
    group: BUILT_IN_GROUP_NAME,
    function: {
      name: BuiltInToolNames.ReadSkill,
      description:
        "Read one enabled skill by its exact name. Call search_skills first to discover relevant skills. Only the selected skill is read; supporting files are loaded only when explicitly requested.",
      parameters: {
        type: "object",
        required: ["skillName"],
        properties: {
          skillName: {
            type: "string",
            description:
              "Exact name of one enabled skill returned by search_skills.",
          },
          resourcePath: {
            type: "string",
            description:
              "Optional skill-relative supporting file path (as listed when reading the skill without it). Read as text only; scripts are never executed.",
          },
        },
      },
    },
  };
}
