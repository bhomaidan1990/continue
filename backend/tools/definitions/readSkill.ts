import { readSkillTool as buildReadSkillTool } from "@continuedev/shared/tools/definitions/readSkill";
import type { GetTool } from "../..";
import { loadMarkdownSkills } from "../../config/markdown/loadMarkdownSkills";

export const readSkillTool: GetTool = async (params) => {
  // Progressive disclosure: advertise name/description only; full
  // instructions and resources load on demand in readSkillImpl.
  const { skills, errors } = await loadMarkdownSkills(params.ide, {
    includeContent: false,
  });
  params.configErrors?.push(...errors);
  return buildReadSkillTool(skills);
};
