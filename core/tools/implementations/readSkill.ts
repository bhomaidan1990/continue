import { ToolImpl } from ".";
import {
  loadMarkdownSkills,
  readSkillResource,
  skillResourceRelativePaths,
} from "../../config/markdown/loadMarkdownSkills";
import { ContinueError, ContinueErrorReason } from "../../util/errors";
import { getOptionalStringArg, getStringArg } from "../parseArgs";

export const readSkillImpl: ToolImpl = async (args, extras) => {
  const skillName = getStringArg(args, "skillName");

  const { skills } = await loadMarkdownSkills(extras.ide);

  const skill = skills.find((s) => s.name === skillName);

  if (!skill) {
    const availableSkills = skills.map((s) => s.name).join(", ");
    throw new ContinueError(
      ContinueErrorReason.SkillNotFound,
      `Skill "${skillName}" not found. Available skills: ${availableSkills || "none"}`,
    );
  }

  const resourcePath = getOptionalStringArg(args, "resourcePath");
  if (resourcePath) {
    // On-demand progressive disclosure through the safe resolver only:
    // traversal/absolute/symlink paths are rejected, content is read
    // (never executed, even for scripts/), and no permission is granted.
    const resourceContent = await readSkillResource(
      extras.ide,
      skill,
      resourcePath,
    );
    return [
      {
        name: `Skill: ${skill.name} / ${resourcePath}`,
        description: skill.description,
        content: resourceContent,
        uri: { type: "file", value: skill.path },
      },
    ];
  }

  let content = skill.content;

  if (skill.allowedTools) {
    // Declarative Agent Skills metadata only: it grants no permissions and
    // every tool call remains subject to existing authorization.
    content += `\n\nDeclared allowed-tools (informational only, not a permission grant): ${skill.allowedTools}`;
  }

  const resources = skillResourceRelativePaths(skill);
  if (resources.length > 0) {
    content += `

## Supporting files
${resources.join("\n")}

Read one on demand by calling this tool again with skillName and resourcePath set to a path above. Scripts are read as text only and are never executed.`;
  }

  return [
    {
      name: `Skill: ${skill.name}`,
      description: skill.description,
      content,
      uri: {
        type: "file",
        value: skill.path,
      },
    },
  ];
};
