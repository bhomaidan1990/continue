import type { Skill, Tool } from "../..";
import { BUILT_IN_GROUP_NAME, BuiltInToolNames } from "../builtIn";

/**
 * Context budgets for the skill catalog, which is injected into the tool
 * description on every turn. Without a cap, adding skill packs (gstack,
 * ECC, ...) grows every request and can exhaust small local-model
 * contexts (e.g. 32k) before the user prompt. See issue #84.
 */
export const MAX_SKILL_CATALOG_CHARS = 4000;
export const MAX_SKILL_DESCRIPTION_CHARS = 200;
/** Cap for a single read_skill result (~3k tokens). */
export const MAX_SKILL_CONTENT_CHARS = 12000;

export function formatSkillCatalog(
  skills: Pick<Skill, "name" | "description">[],
): string {
  const lines: string[] = [];
  let used = 0;
  let omitted = 0;
  for (const skill of skills) {
    const description =
      skill.description.length > MAX_SKILL_DESCRIPTION_CHARS
        ? `${skill.description.slice(0, MAX_SKILL_DESCRIPTION_CHARS - 1)}…`
        : skill.description;
    const line = `\nname: ${skill.name}\ndescription: ${description}\n`;
    if (used + line.length > MAX_SKILL_CATALOG_CHARS) {
      omitted += 1;
      continue;
    }
    lines.push(line);
    used += line.length;
  }
  if (omitted > 0) {
    lines.push(
      `\n(${omitted} more skill(s) omitted to stay within the context budget; ask the user to disable unused skills or name the skill explicitly.)\n`,
    );
  }
  return lines.join("");
}

export function truncateSkillContent(content: string): string {
  if (content.length <= MAX_SKILL_CONTENT_CHARS) {
    return content;
  }
  return `${content.slice(0, MAX_SKILL_CONTENT_CHARS)}\n\n[Skill content truncated at ${MAX_SKILL_CONTENT_CHARS} characters to stay within the context budget. Read supporting files on demand with resourcePath instead of loading everything at once.]`;
}

export function readSkillTool(
  skills: Pick<Skill, "name" | "description">[],
): Tool {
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
      description: `
Use this tool to read the content of a skill by its name. Skills contain detailed instructions for specific tasks. The skill name should match one of the available skills listed below: \n${formatSkillCatalog(skills)}`,
      parameters: {
        type: "object",
        required: ["skillName"],
        properties: {
          skillName: {
            type: "string",
            description:
              "The name of the skill to read. This should match the name from the available skills.",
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
