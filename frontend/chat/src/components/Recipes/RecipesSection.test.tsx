import type { LoadedRecipe } from "@continuedev/shared/recipes/types";
import { serializeTool } from "@continuedev/shared/tools";
import { grepSearchTool } from "@continuedev/shared/tools/definitions";
import { screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { MockIdeMessenger } from "../../context/MockIdeMessenger";
import { selectActiveTools } from "../../redux/selectors/selectActiveTools";
import { EMPTY_CONFIG, updateConfig } from "../../redux/slices/configSlice";
import { setMode } from "../../redux/slices/sessionSlice";
import { setupStore } from "../../redux/store";
import { streamResponseThunk } from "../../redux/thunks/streamResponse";
import { renderWithProviders } from "../../util/test/render";
import { RecipesSection } from "./RecipesSection";

const example: LoadedRecipe = {
  version: 1,
  name: "Summarize notes",
  mode: "chat",
  prompt: "Summarize {{notes}}",
  params: [
    { name: "notes", type: "string", required: true, default: "Sample" },
  ],
  mcpServers: [],
  source: "global",
  path: "/recipes/summarize-notes.yaml",
  revision: "example-revision",
};

it("edits a copy without changing the source and confirms global deletion", async () => {
  const mockIdeMessenger = new MockIdeMessenger();
  const workspace: LoadedRecipe = {
    ...example,
    path: "file:///workspace/notes.yaml",
    source: "workspace",
    revision: undefined,
  };
  mockIdeMessenger.responses["recipes/list"] = {
    recipes: [example, workspace],
    errors: [],
  };
  const save = vi.fn(async () => ({ path: "/recipes/custom.yaml" }));
  mockIdeMessenger.responseHandlers["recipes/save"] = save;
  const remove = vi.fn(async () => {
    mockIdeMessenger.responses["recipes/list"] = {
      recipes: [workspace],
      errors: [],
    };
  });
  mockIdeMessenger.responseHandlers["recipes/delete"] = remove;
  const { user } = await renderWithProviders(<RecipesSection />, {
    mockIdeMessenger,
  });
  await user.click(screen.getAllByText("Duplicate as custom")[0]);
  const name = screen.getByLabelText(/Custom recipe name/);
  await user.clear(name);
  await user.type(name, "Custom");
  await user.type(screen.getByLabelText("Prompt"), " briefly");
  await user.type(screen.getByLabelText(/notes \(required\)/), " notes");
  await user.click(screen.getByText("Save recipe"));
  expect(save).toHaveBeenCalledWith({
    scope: "global",
    recipe: expect.objectContaining({
      name: "Custom",
      mode: "chat",
      prompt: "Summarize {{notes}} briefly",
      params: [expect.objectContaining({ default: "Sample notes" })],
      mcpServers: [],
    }),
  });
  expect(example.params[0].default).toBe("Sample");
  await user.click(screen.getByText("Delete"));
  await user.click(screen.getByText("Cancel"));
  expect(remove).not.toHaveBeenCalled();
  await user.click(screen.getByText("Delete"));
  await user.click(screen.getByText("Confirm delete"));
  expect(remove).toHaveBeenCalledWith({ revision: example.revision });
  expect(screen.queryByText("Delete")).not.toBeInTheDocument();
});

it.each(["GUI", "slash command"])(
  "switches Agent to tool-free Chat before streaming from %s",
  async (source) => {
    const mockIdeMessenger = new MockIdeMessenger();
    mockIdeMessenger.responses["recipes/list"] = {
      recipes: [example],
      errors: [],
    };
    mockIdeMessenger.responseHandlers["llm/compileChat"] = async ({
      messages,
    }) => ({
      compiledChatMessages: messages,
      contextPercentage: 0,
      didPrune: false,
    });
    mockIdeMessenger.setChatResponseText("Summary");
    const stream = vi.spyOn(mockIdeMessenger, "llmStreamChat");
    const store = setupStore({ ideMessenger: mockIdeMessenger });
    store.dispatch(
      updateConfig({
        ...EMPTY_CONFIG,
        selectedModelByRole: {
          ...EMPTY_CONFIG.selectedModelByRole,
          chat: {
            title: "Test",
            provider: "ollama",
            underlyingProviderName: "ollama",
            model: "test",
          },
        },
        tools: [serializeTool(grepSearchTool)],
        slashCommands: [
          {
            name: "recipe",
            description: "Recipe",
            prompt: "",
            source: "recipe",
            isLegacy: false,
          },
        ],
      }),
    );
    store.dispatch(setMode("agent"));
    expect(selectActiveTools(store.getState())).toHaveLength(1);
    if (source === "GUI") {
      mockIdeMessenger.responses["config/getSerializedProfileInfo"] = {
        profileId: "local",
        profiles: [],
        result: {
          config: store.getState().config.config,
          errors: [],
          configLoadInterrupted: false,
        },
      };
      const { user } = await renderWithProviders(<RecipesSection />, {
        store,
        mockIdeMessenger,
      });
      await user.click(screen.getByText("Launch..."));
      await user.type(screen.getByLabelText(/notes \(required\)/), " notes");
      await user.click(screen.getByText("Launch recipe"));
    } else {
      await store.dispatch(
        streamResponseThunk({
          editorState: {
            type: "doc",
            content: [
              { type: "prompt-block", attrs: { item: { name: "recipe" } } },
              {
                type: "paragraph",
                content: [
                  {
                    type: "text",
                    text: 'summarize-notes notes="Sample notes"',
                  },
                ],
              },
            ],
          },
          modifiers: { useCodebase: false, noContext: true },
        }),
      );
    }
    await waitFor(() => expect(stream).toHaveBeenCalledOnce());
    const request = stream.mock.calls[0][0];
    expect(JSON.stringify(request.messages)).toContain(
      "Summarize Sample notes",
    );
    expect(request.completionOptions?.tools).toBeUndefined();
    expect(store.getState().session.mode).toBe("chat");
    expect(selectActiveTools(store.getState())).toEqual([]);
  },
);
