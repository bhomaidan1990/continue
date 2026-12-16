import { JSONContent } from "@tiptap/core";
import {
  BrowserSerializedContinueConfig,
  ModelDescription,
} from "@continuedev/shared";
import type { RecipeLaunchPlan } from "@continuedev/shared/recipes/types";
import { updateConfig } from "../../redux/slices/configSlice";
import { selectSelectedProfile } from "../../redux/slices/profilesSlice";
import { setMode } from "../../redux/slices/sessionSlice";
import { setActiveRecipeMcpServers } from "../../redux/slices/uiSlice";
import type { RootState } from "../../redux/store";
import { updateSelectedModelByRole } from "../../redux/thunks/updateSelectedModelByRole";

/**
 * Explicit recipe launch in the GUI.
 *
 * Validation is fail-closed: if the recipe names a model, MCP server or
 * context provider that is not configured (or an MCP server that is not
 * connected), launch is refused with a visible error instead of silently
 * running with the wrong model/tools. Recipes can only name existing MCP
 * servers, so this never starts or trusts a server on a recipe's say-so.
 */

export function findRecipeModel(
  config: BrowserSerializedContinueConfig,
  model: string,
): ModelDescription | undefined {
  const chatModels = config.modelsByRole.chat ?? [];
  return (
    chatModels.find((m) => m.title === model) ??
    chatModels.find((m) => m.model === model) ??
    chatModels.find((m) => m.title?.toLowerCase() === model.toLowerCase())
  );
}

export function validateRecipeLaunch(
  plan: RecipeLaunchPlan,
  config: BrowserSerializedContinueConfig,
): string[] {
  const errors: string[] = [];
  if (plan.model && !findRecipeModel(config, plan.model)) {
    const available = (config.modelsByRole.chat ?? [])
      .map((m) => m.title)
      .filter(Boolean)
      .join(", ");
    errors.push(
      `Recipe "${plan.recipeName}" requests model "${plan.model}", which is ` +
        `not a configured chat model${available ? ` (available: ${available})` : ""}.`,
    );
  }
  for (const serverName of plan.mcpServers ?? []) {
    const server = config.mcpServerStatuses.find(
      (s) => s.name === serverName || s.id === serverName,
    );
    if (!server) {
      errors.push(
        `Recipe "${plan.recipeName}" requests MCP server "${serverName}", ` +
          "which is not configured. Configure and trust it in Tools " +
          "settings first; recipes cannot define MCP servers.",
      );
    } else if (server.status !== "connected") {
      errors.push(
        `Recipe "${plan.recipeName}" requests MCP server "${serverName}", ` +
          `which is not connected (status: ${server.status}).`,
      );
    }
  }
  for (const provider of plan.contextProviders) {
    const exists = config.contextProviders.some(
      (p) => p.title === provider.name || p.displayTitle === provider.name,
    );
    if (!exists) {
      errors.push(
        `Recipe "${plan.recipeName}" requests context provider ` +
          `"${provider.name}", which is not configured.`,
      );
    }
  }
  return errors;
}

/** Canonical context-provider title for a recipe reference. */
export function resolveContextProviderTitle(
  config: BrowserSerializedContinueConfig,
  name: string,
): string {
  const provider = config.contextProviders.find(
    (p) => p.title === name || p.displayTitle === name,
  );
  return provider?.title ?? name;
}

/**
 * Apply model/mode/MCP restrictions to GUI state before streaming, so the
 * normal agent path (with normal tool approvals) runs with the recipe's
 * model and tools. Throws with all validation errors if anything is off.
 */
export function applyRecipeLaunch(
  dispatch: (action: any) => any,
  getState: () => RootState,
  plan: RecipeLaunchPlan,
): void {
  const state = getState();
  const config = state.config.config;
  const errors = validateRecipeLaunch(plan, config);
  if (errors.length > 0) {
    throw new Error(errors.join("\n"));
  }

  if (plan.mode) {
    dispatch(setMode(plan.mode));
  }
  // undefined = inherit current MCP access; a list (possibly empty)
  // restricts MCP tool groups for this session until cleared/replaced.
  dispatch(
    setActiveRecipeMcpServers(
      plan.mcpServers
        ? plan.mcpServers.map((name) => {
            const server = config.mcpServerStatuses.find(
              (s) => s.name === name || s.id === name,
            );
            return server?.name ?? name;
          })
        : null,
    ),
  );

  if (plan.model) {
    const model = findRecipeModel(config, plan.model)!;
    const selectedProfile = selectSelectedProfile(state);
    if (selectedProfile && model.title) {
      void dispatch(
        updateSelectedModelByRole({
          role: "chat",
          modelTitle: model.title,
          selectedProfile,
        }),
      );
    } else {
      dispatch(
        updateConfig({
          ...config,
          selectedModelByRole: {
            ...config.selectedModelByRole,
            chat: model,
          },
        }),
      );
    }
  }
}

/**
 * Editor content for a GUI launch: context-provider mentions (resolved by
 * the normal editor pipeline) followed by the rendered recipe prompt.
 */
export function buildRecipeEditorState(
  plan: RecipeLaunchPlan,
  config: BrowserSerializedContinueConfig,
): JSONContent {
  const content: JSONContent[] = [];
  if (plan.contextProviders.length > 0) {
    content.push({
      type: "paragraph",
      content: plan.contextProviders.flatMap((provider, i) => {
        const title = resolveContextProviderTitle(config, provider.name);
        const mention: JSONContent = {
          type: "mention",
          attrs: {
            id: title,
            label: `@${title}`,
            itemType: "contextProvider",
            query: provider.query,
          },
        };
        return i === 0 ? [mention] : [{ type: "text", text: " " }, mention];
      }),
    });
  }
  for (const line of plan.prompt.split("\n")) {
    content.push({
      type: "paragraph",
      content: line ? [{ type: "text", text: line }] : undefined,
    });
  }
  return { type: "doc", content };
}
