import * as fs from "node:fs";
import * as path from "node:path";

/**
 * Resolve the prompt for a headless/scheduled run from either an inline
 * prompt or a recipe file path.
 *
 * This intentionally does NOT depend on a recipes feature being merged
 * (PR-E may land before or after this). If a recipe file exists we extract
 * its prompt with a small, dependency-free reader:
 * - .yaml/.yml: top-level `prompt:`, `instructions:` or `description:`
 *   scalar, including `|` / `>` block scalars (the goose recipe shape).
 * - .json: `prompt` or `instructions` string field.
 * - .md/.txt/anything else: the whole file is the prompt.
 * `{{param}}` placeholders are substituted from `params`; unknown
 * placeholders are left untouched so mistakes stay visible in output.
 */

export function substituteParams(
  text: string,
  params?: Record<string, string>,
): string {
  if (!params) return text;
  return text.replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (match, key: string) =>
    key in params ? params[key] : match,
  );
}

function extractYamlPrompt(content: string): string | null {
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const match = lines[i].match(
      /^(prompt|instructions|description)\s*:\s*(.*)$/,
    );
    if (!match) continue;
    const inline = match[2].trim();
    if (
      inline === "|" ||
      inline === ">" ||
      inline === "|-" ||
      inline === ">-"
    ) {
      const block: string[] = [];
      for (let j = i + 1; j < lines.length; j++) {
        const line = lines[j];
        if (line.trim() === "") {
          block.push("");
          continue;
        }
        if (!/^\s/.test(line)) break;
        block.push(line.replace(/^\s{1,4}/, ""));
      }
      const joined = inline.startsWith(">")
        ? block.join(" ").replace(/\s+/g, " ").trim()
        : block.join("\n").trim();
      if (joined) return joined;
      continue;
    }
    if (inline) {
      return inline.replace(/^["']|["']$/g, "");
    }
  }
  return null;
}

export function readRecipePrompt(recipePath: string): string {
  const resolved = path.resolve(recipePath);
  let content: string;
  try {
    content = fs.readFileSync(resolved, "utf8");
  } catch (err) {
    throw new Error(
      `Recipe file not readable: ${resolved} (${err instanceof Error ? err.message : String(err)})`,
    );
  }
  const ext = path.extname(resolved).toLowerCase();
  if (ext === ".yaml" || ext === ".yml") {
    const prompt = extractYamlPrompt(content);
    if (!prompt) {
      throw new Error(
        `Recipe file ${resolved} has no top-level prompt/instructions field`,
      );
    }
    return prompt;
  }
  if (ext === ".json") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(content);
    } catch {
      throw new Error(`Recipe file ${resolved} is not valid JSON`);
    }
    const obj = parsed as Record<string, unknown>;
    const prompt = obj.prompt ?? obj.instructions;
    if (typeof prompt !== "string" || !prompt.trim()) {
      throw new Error(
        `Recipe file ${resolved} has no prompt/instructions string field`,
      );
    }
    return prompt;
  }
  if (!content.trim()) {
    throw new Error(`Recipe file ${resolved} is empty`);
  }
  return content.trim();
}

export function resolvePrompt(input: {
  prompt?: string;
  recipePath?: string;
  params?: Record<string, string>;
}): string {
  const hasPrompt = !!input.prompt?.trim();
  const hasRecipe = !!input.recipePath?.trim();
  if (hasPrompt === hasRecipe) {
    throw new Error("Provide exactly one of prompt or recipe file path");
  }
  const raw = hasPrompt
    ? (input.prompt as string)
    : readRecipePrompt(input.recipePath as string);
  return substituteParams(raw, input.params);
}
