import { slugifyRecipeName } from "./renderRecipe";
import { Recipe, RecipeMode } from "./types";

/**
 * Convert a chat session into a recipe: the first user message becomes the
 * prompt, later user messages become sequential subrecipe steps. Assistant
 * and tool messages are intentionally not baked in — a recipe is a reusable
 * instruction, not a transcript replay.
 * Design adapted from aaif-goose/goose (Apache-2.0) session-to-recipe.
 */

export interface SessionLike {
  title?: string;
  mode?: string;
  chatModelTitle?: string | null;
  history: Array<{
    message: { role: string; content: unknown };
  }>;
}

function textOf(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content)) {
    return content
      .filter(
        (part): part is { type: string; text: string } =>
          !!part &&
          typeof part === "object" &&
          (part as any).type === "text" &&
          typeof (part as any).text === "string",
      )
      .map((part) => part.text)
      .join("\n");
  }
  return "";
}

export function sessionToRecipe(
  session: SessionLike,
  nameOverride?: string,
): Recipe {
  const userMessages = session.history
    .filter((item) => item.message.role === "user")
    .map((item) => textOf(item.message.content).trim())
    .filter(Boolean);
  if (userMessages.length === 0) {
    throw new Error(
      "Cannot save this session as a recipe: it has no user messages yet.",
    );
  }
  const name =
    slugifyRecipeName(nameOverride ?? "") ||
    slugifyRecipeName(session.title ?? "") ||
    "saved-session";
  const mode: RecipeMode | undefined =
    session.mode === "chat" ||
    session.mode === "agent" ||
    session.mode === "plan"
      ? session.mode
      : undefined;
  return {
    version: 1,
    name,
    description: session.title
      ? `Saved from session "${session.title}"`
      : "Saved from a chat session",
    prompt: userMessages[0],
    params: [],
    model: session.chatModelTitle ?? undefined,
    mode,
    subrecipes:
      userMessages.length > 1
        ? userMessages.slice(1).map((prompt, i) => ({
            name: `Follow-up ${i + 1}`,
            prompt,
          }))
        : undefined,
  };
}
