import {
  MessagePart,
  RangeInFile,
  SlashCommandDescWithSource,
} from "@continuedev/shared";
import { stripImages } from "@continuedev/shared/util/messageContent";

import {
  buildRecipeLaunchPlan,
  parseRecipeArgString,
  slugifyRecipeName,
} from "@continuedev/shared/recipes/renderRecipe";
import type { RecipeLaunchPlan } from "@continuedev/shared/recipes/types";
import { IIdeMessenger } from "../../../../context/IdeMessenger";
import { renderMcpPrompt } from "./renderMcpPrompt";
import { getRenderedV1Prompt } from "./renderPromptv1";
import { getPromptV2ContextRequests } from "./renderPromptv2";
import { GetContextRequest } from "./types";

/*
Slash commands can come from many sources. Render based on the source.
*/
export async function renderSlashCommandPrompt(
  ideMessenger: IIdeMessenger,
  commandName: string | undefined,
  parts: MessagePart[],
  availableSlashCommands: SlashCommandDescWithSource[],
  selectedCode: RangeInFile[],
): Promise<{
  slashedParts: MessagePart[];
  legacyCommandWithInput?: {
    command: SlashCommandDescWithSource;
    input: string;
  };
  contextRequests: GetContextRequest[];
  recipePlan?: RecipeLaunchPlan;
}> {
  const NO_COMMAND = {
    slashedParts: parts,
    legacyCommandWithInput: undefined,
    contextRequests: [],
  };
  if (!commandName) {
    return NO_COMMAND;
  }
  const command = availableSlashCommands.find((c) => c.name === commandName);
  if (!command) {
    return NO_COMMAND;
  }

  const nonTextParts = parts.filter((part) => part.type !== "text");
  const textParts = parts.filter((part) => part.type === "text");
  const slashedParts: MessagePart[] = [...nonTextParts];

  const userInput = stripImages(textParts).trimStart();

  const legacyCommandWithInput = command.isLegacy
    ? {
        command,
        input: userInput,
      }
    : undefined;

  const contextRequests: GetContextRequest[] = [];
  let recipePlan: RecipeLaunchPlan | undefined;

  switch (command.source) {
    case "recipe": {
      // Explicit invocation only: listing/rendering happens here, never on
      // workspace open. Model/mode/MCP restrictions are applied by
      // resolveEditorContent from the returned plan before streaming.
      const { recipeName, params, rest } = parseRecipeArgString(userInput);
      if (!recipeName) {
        throw new Error(
          "Usage: /recipe <name> key=value ... — see Settings → Recipes for available recipes.",
        );
      }
      const result = await ideMessenger.request("recipes/list", undefined);
      if (result.status === "error") {
        throw new Error(`Could not load recipes: ${result.error}`);
      }
      const { recipes, errors } = result.content;
      const wanted = slugifyRecipeName(recipeName);
      const matches = recipes.filter(
        (r) => slugifyRecipeName(r.name) === wanted,
      );
      const recipe = matches.find((r) => r.source === "global") ?? matches[0];
      if (!recipe) {
        const available = recipes.map((r) => r.name).join(", ");
        const loadErrors = errors
          .map((e) => `${e.path}${e.line ? `:${e.line}` : ""}: ${e.message}`)
          .join("\n");
        throw new Error(
          `Recipe "${recipeName}" not found.` +
            (available ? ` Available: ${available}.` : "") +
            (loadErrors ? `\nRecipe errors:\n${loadErrors}` : ""),
        );
      }
      recipePlan = buildRecipeLaunchPlan(
        recipe,
        { ...params, input: rest },
        recipes,
      );
      for (const provider of recipePlan.contextProviders) {
        contextRequests.push({
          provider: provider.name,
          query: provider.query,
        });
      }
      slashedParts.push({ type: "text", text: recipePlan.prompt });
      break;
    }
    case "config-ts-slash-command":
      /**
       * For legacy slash commands, we simply insert the text "/{name}" in front of the message
       * And then parsing for this is done in core
       */
      slashedParts.push({
        type: "text",
        text: `/${command.name}${command.prompt ? " " + command.prompt : ""}${userInput ? " " + userInput : ""}`,
      });
      break;
    case "mcp-prompt":
      const renderedMcpPrompt = await renderMcpPrompt(
        command,
        ideMessenger,
        userInput,
      );
      slashedParts.push({
        type: "text",
        text: renderedMcpPrompt,
      });
      break;
    case "prompt-file-v1":
    case "prompt-file-v2":
    case "yaml-prompt-block":
    case "invokable-rule":
      if (!command.prompt) {
        console.warn(`Invalid/empty prompt from slash command ${command.name}`);
        break;
      }
      let renderedPrompt: string;
      if (
        command.source === "prompt-file-v1" ||
        command.prompt.includes("{{{ input }}}")
      ) {
        renderedPrompt = await getRenderedV1Prompt(
          ideMessenger,
          command,
          userInput,
          selectedCode,
        );
      } else {
        const promptFileCtxRequests = await getPromptV2ContextRequests(
          ideMessenger,
          command,
        );
        contextRequests.push(...promptFileCtxRequests);
        renderedPrompt = [command.prompt, userInput].join("\n\n").trim();
      }

      if (renderedPrompt) {
        slashedParts.push({
          type: "text",
          text: renderedPrompt, // Includes user input
        });
      } else {
        console.warn(
          `Invalid/empty prompt + input from slash command ${command.name}`,
        );
      }

      break;
    case "built-in":
    case "json-custom-command":
      if (!command.prompt) {
        console.warn(`Slash command ${command.name} is missing prompt`);
        break;
      }
      let rendered = command.prompt;
      if (userInput) {
        rendered += `\n\n${userInput}`;
      }
      if (rendered) {
        slashedParts.push({
          type: "text",
          text: rendered,
        });
      } else {
        console.warn(
          `Invalid/empty prompt + input from slash command ${command.name}`,
        );
      }
    default:
      break;
  }
  return {
    slashedParts,
    legacyCommandWithInput,
    contextRequests,
    recipePlan,
  };
}
