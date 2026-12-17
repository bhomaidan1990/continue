import {
  buildRecipeLaunchPlan,
  slugifyRecipeName,
} from "@continuedev/shared/recipes/renderRecipe";
import type {
  LoadedRecipe,
  Recipe,
  RecipeListResult,
  RecipeMode,
  RecipeSource,
} from "@continuedev/shared/recipes/types";
import { useCallback, useContext, useEffect, useState } from "react";
import { useStore } from "react-redux";
import { useNavigate } from "react-router-dom";
import { IdeMessengerContext } from "../../context/IdeMessenger";
import { useAppDispatch, useAppSelector } from "../../redux/hooks";
import { selectSelectedChatModel } from "../../redux/slices/configSlice";
import type { RootState } from "../../redux/store";
import { streamResponseThunk } from "../../redux/thunks/streamResponse";
import { Button, Card, EmptyState } from "../ui";
import { applyRecipeLaunch, buildRecipeEditorState } from "./launchRecipe";

/**
 * Recipes GUI: list (global + workspace), launch with a parameter form,
 * create, and save-session-as-recipe.
 *
 * Trust: listing only reads YAML. Workspace recipes are badged and are
 * never auto-executed; launch is an explicit button click (or explicit
 * /recipe slash command), and MCP servers named by a recipe must already
 * be configured/trusted/connected or launch is refused.
 * Design adapted from aaif-goose/goose (Apache-2.0) recipes GUI.
 */

const inputClass =
  "bg-input border-command-border text-foreground w-full rounded border px-2 py-1.5 text-sm";
const labelClass = "text-description mb-1 block text-xs font-medium";

function splitList(value: string): string[] {
  return value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

/** Param lines: `name! | description` (required) or `name=default | description`. */
function parseParamLines(text: string): Recipe["params"] {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [spec, ...rest] = line.split("|");
      const description = rest.join("|").trim() || undefined;
      const trimmed = spec.trim();
      if (trimmed.endsWith("!")) {
        return {
          name: trimmed.slice(0, -1).trim(),
          description,
          type: "string" as const,
          required: true,
        };
      }
      const eq = trimmed.indexOf("=");
      if (eq !== -1) {
        return {
          name: trimmed.slice(0, eq).trim(),
          description,
          type: "string" as const,
          required: false,
          default: trimmed.slice(eq + 1).trim(),
        };
      }
      return {
        name: trimmed,
        description,
        type: "string" as const,
        required: false,
      };
    });
}

export function RecipesSection() {
  const ideMessenger = useContext(IdeMessengerContext);
  const dispatch = useAppDispatch();
  const reduxStore = useStore<RootState>();
  const navigate = useNavigate();
  const config = useAppSelector((state) => state.config.config);
  const session = useAppSelector((state) => state.session);
  const selectedModel = useAppSelector(selectSelectedChatModel);

  const [result, setResult] = useState<RecipeListResult>({
    recipes: [],
    errors: [],
  });
  const [loading, setLoading] = useState(true);
  const [notice, setNotice] = useState<string | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [selectedPath, setSelectedPath] = useState<string | undefined>();
  const [copy, setCopy] = useState<{ name: string; description: string }>();
  const [prompt, setPrompt] = useState("");
  const [confirmDelete, setConfirmDelete] = useState<string>();
  const [paramValues, setParamValues] = useState<Record<string, string>>({});
  const [extraInput, setExtraInput] = useState("");
  const [showCreate, setShowCreate] = useState(false);
  const [createScope, setCreateScope] = useState<RecipeSource>("global");
  const [form, setForm] = useState({
    name: "",
    description: "",
    prompt: "",
    model: "",
    mode: "agent" as RecipeMode,
    mcpServers: "",
    contextProviders: "",
    params: "",
  });

  const refresh = useCallback(async () => {
    setLoading(true);
    setSelectedPath(undefined);
    setConfirmDelete(undefined);
    const response = await ideMessenger.request("recipes/list", undefined);
    setLoading(false);
    if (response.status === "error") {
      setError(`Could not load recipes: ${response.error}`);
      return;
    }
    setResult(response.content);
  }, [ideMessenger]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  function selectRecipe(recipe: LoadedRecipe, duplicate = false) {
    setSelectedPath(recipe.path);
    setConfirmDelete(undefined);
    setError(undefined);
    setNotice(undefined);
    setCopy(
      duplicate
        ? {
            name: `Copy of ${recipe.name}`,
            description: recipe.description ?? "",
          }
        : undefined,
    );
    if (selectedPath === recipe.path) return;
    setPrompt(recipe.prompt ?? "");
    setExtraInput("");
    setParamValues(
      Object.fromEntries(
        recipe.params.map((param) => [param.name, param.default ?? ""]),
      ),
    );
  }

  async function launch(recipe: LoadedRecipe) {
    setError(undefined);
    setNotice(undefined);
    try {
      const plan = buildRecipeLaunchPlan(
        { ...recipe, prompt },
        { ...paramValues, input: extraInput },
        result.recipes,
      );
      // Fail-closed validation + model/mode/MCP application.
      applyRecipeLaunch(dispatch, () => reduxStore.getState(), plan);
      if (plan.warnings.length > 0) {
        setNotice(plan.warnings.join("\n"));
      }
      navigate("/");
      await dispatch(
        streamResponseThunk({
          editorState: buildRecipeEditorState(plan, config),
          modifiers: { useCodebase: false, noContext: false },
        }),
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function removeRecipe(revision: string) {
    setConfirmDelete(undefined);
    setError(undefined);
    setNotice(undefined);
    const response = await ideMessenger.request("recipes/delete", { revision });
    if (response.status === "error") {
      setError(response.error);
      return;
    }
    setNotice("Recipe deleted.");
    await refresh();
  }

  function createRecipe() {
    const recipe: Recipe = {
      version: 1,
      name: form.name.trim(),
      description: form.description.trim() || undefined,
      prompt: form.prompt,
      params: parseParamLines(form.params),
      model: form.model.trim() || undefined,
      mode: form.mode,
      mcpServers: splitList(form.mcpServers).length
        ? splitList(form.mcpServers)
        : undefined,
      contextProviders: splitList(form.contextProviders).map((name) => ({
        name,
      })),
    };
    return saveRecipe(recipe, createScope);
  }

  function saveCopy(original: LoadedRecipe) {
    if (!copy) return;
    return saveRecipe(
      {
        version: 1,
        name: copy.name.trim(),
        description: copy.description.trim() || undefined,
        prompt,
        params: original.params.map((param) => ({
          ...param,
          default: paramValues[param.name] || undefined,
        })),
        model: original.model,
        mode: original.mode,
        mcpServers: original.mcpServers,
        contextProviders: original.contextProviders,
        subrecipes: original.subrecipes,
      },
      "global",
    );
  }

  async function saveRecipe(recipe: Recipe, scope: RecipeSource) {
    setError(undefined);
    setNotice(undefined);
    const response = await ideMessenger.request("recipes/save", {
      recipe,
      scope,
    });
    if (response.status === "error") {
      setError(response.error);
      return;
    }
    setNotice(`Recipe saved to ${response.content.path}`);
    setShowCreate(false);
    await refresh();
  }

  async function saveSessionAsRecipe() {
    setError(undefined);
    setNotice(undefined);
    const response = await ideMessenger.request("recipes/saveSession", {
      session: {
        title: session.title,
        mode: session.mode,
        chatModelTitle: selectedModel?.title ?? null,
        history: session.history.map((item) => ({
          message: {
            role: item.message.role,
            content: item.message.content,
          },
        })),
      },
      scope: "global",
    });
    if (response.status === "error") {
      setError(response.error);
      return;
    }
    setNotice(
      `Session saved as recipe "${response.content.recipe.name}" (${response.content.path})`,
    );
    await refresh();
  }

  return (
    <div className="flex flex-col gap-4">
      <div>
        <h2 className="my-0 text-xl font-semibold">Recipes</h2>
        <p className="mt-1 text-sm text-description">
          YAML workflows from ~/.continue/recipes and workspace
          .continue/recipes. Recipes never run on their own — launch one here or
          with /recipe &lt;name&gt; key=value. A recipe can only use MCP servers
          that are already configured and trusted.
        </p>
      </div>

      <div className="flex flex-wrap gap-2">
        <Button variant="secondary" onClick={() => void refresh()}>
          Refresh
        </Button>
        <Button
          variant="secondary"
          onClick={() => setShowCreate((value) => !value)}
        >
          New recipe
        </Button>
        <Button variant="secondary" onClick={() => void saveSessionAsRecipe()}>
          Save current session as recipe
        </Button>
      </div>

      {notice && (
        <div
          role="status"
          className="whitespace-pre-wrap break-words rounded border border-solid border-green-600 px-3 py-2 text-sm"
        >
          {notice}
        </div>
      )}
      {error && (
        <div
          role="alert"
          className="whitespace-pre-wrap break-words rounded border border-solid border-red-600 px-3 py-2 text-sm"
        >
          {error}
        </div>
      )}

      {result.errors.length > 0 && (
        <Card>
          <h3 className="my-0 text-sm font-semibold">Recipe errors</h3>
          <ul className="mb-0 mt-2 list-none space-y-1 p-0 text-sm">
            {result.errors.map((loadError, i) => (
              <li key={i} className="whitespace-pre-wrap">
                <span className="font-mono text-xs">
                  {loadError.path}
                  {loadError.line ? `:${loadError.line}` : ""}
                  {loadError.column ? `:${loadError.column}` : ""}
                </span>{" "}
                — {loadError.message}
              </li>
            ))}
          </ul>
        </Card>
      )}

      {showCreate && (
        <Card>
          <h3 className="my-0 text-sm font-semibold">Create recipe</h3>
          <div className="mt-3 grid grid-cols-1 gap-3 md:grid-cols-2">
            <div>
              <label className={labelClass}>Name</label>
              <input
                className={inputClass}
                value={form.name}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
                placeholder="review-change"
              />
            </div>
            <div>
              <label className={labelClass}>Save to</label>
              <select
                className={inputClass}
                value={createScope}
                onChange={(e) => setCreateScope(e.target.value as RecipeSource)}
              >
                <option value="global">Global (~/.continue/recipes)</option>
                <option value="workspace">Workspace (.continue/recipes)</option>
              </select>
            </div>
            <div>
              <label className={labelClass}>Description</label>
              <input
                className={inputClass}
                value={form.description}
                onChange={(e) =>
                  setForm({ ...form, description: e.target.value })
                }
              />
            </div>
            <div>
              <label className={labelClass}>
                Model (configured chat model title/id, optional)
              </label>
              <input
                className={inputClass}
                value={form.model}
                onChange={(e) => setForm({ ...form, model: e.target.value })}
                list="recipe-model-options"
              />
              <datalist id="recipe-model-options">
                {(config.modelsByRole.chat ?? []).map((model) => (
                  <option key={model.title} value={model.title} />
                ))}
              </datalist>
            </div>
            <div>
              <label className={labelClass}>Mode</label>
              <select
                className={inputClass}
                value={form.mode}
                onChange={(e) =>
                  setForm({ ...form, mode: e.target.value as RecipeMode })
                }
              >
                <option value="agent">Agent</option>
                <option value="plan">Plan</option>
                <option value="chat">Chat</option>
              </select>
            </div>
            <div>
              <label className={labelClass}>
                MCP servers (comma-separated, already configured)
              </label>
              <input
                className={inputClass}
                value={form.mcpServers}
                onChange={(e) =>
                  setForm({ ...form, mcpServers: e.target.value })
                }
                placeholder="github"
              />
            </div>
            <div>
              <label className={labelClass}>
                Context providers (comma-separated)
              </label>
              <input
                className={inputClass}
                value={form.contextProviders}
                onChange={(e) =>
                  setForm({ ...form, contextProviders: e.target.value })
                }
                placeholder="codebase"
              />
            </div>
            <div>
              <label className={labelClass}>
                Parameters, one per line: name! | description, or name=default |
                description
              </label>
              <textarea
                className={inputClass}
                rows={3}
                value={form.params}
                onChange={(e) => setForm({ ...form, params: e.target.value })}
                placeholder={"target! | Branch or PR to review"}
              />
            </div>
          </div>
          <div className="mt-3">
            <label className={labelClass}>
              Prompt (use {"{{param}}"} placeholders)
            </label>
            <textarea
              className={inputClass}
              rows={6}
              value={form.prompt}
              onChange={(e) => setForm({ ...form, prompt: e.target.value })}
              placeholder="Review {{target}} for correctness and missing tests."
            />
          </div>
          <Button onClick={() => void createRecipe()}>Save recipe</Button>
        </Card>
      )}

      {loading ? (
        <p className="text-sm text-description">Loading recipes…</p>
      ) : result.recipes.length === 0 ? (
        <EmptyState message="No recipes yet. Create one above, or add YAML files to ~/.continue/recipes or workspace .continue/recipes." />
      ) : (
        <div className="flex flex-col gap-2">
          {result.recipes.map((recipe) => (
            <Card key={recipe.path}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium">{recipe.name}</span>
                    <span className="rounded border border-solid px-1 text-xs text-description">
                      {recipe.source}
                    </span>
                    {recipe.shadowed && (
                      <span className="rounded border border-solid border-yellow-600 px-1 text-xs">
                        shadowed by global recipe of same name
                      </span>
                    )}
                    {recipe.mode && (
                      <span className="text-xs text-description">
                        mode: {recipe.mode}
                      </span>
                    )}
                    {recipe.model && (
                      <span className="text-xs text-description">
                        model: {recipe.model}
                      </span>
                    )}
                  </div>
                  {recipe.description && (
                    <p className="mb-0 mt-1 text-sm text-description">
                      {recipe.description}
                    </p>
                  )}
                  <p className="mb-0 mt-1 break-all font-mono text-xs text-description">
                    {recipe.path}
                  </p>
                  {!recipe.shadowed && (
                    <code className="break-all">
                      /recipe {slugifyRecipeName(recipe.name)}
                    </code>
                  )}
                  {(recipe.mcpServers?.length ||
                    recipe.contextProviders?.length ||
                    recipe.subrecipes?.length) && (
                    <p className="mb-0 mt-1 text-xs text-description">
                      {recipe.mcpServers?.length
                        ? `MCP: ${recipe.mcpServers.join(", ")}  `
                        : ""}
                      {recipe.contextProviders?.length
                        ? `Context: ${recipe.contextProviders.map((p) => p.name).join(", ")}  `
                        : ""}
                      {recipe.subrecipes?.length
                        ? `${recipe.subrecipes.length} sequential step(s)`
                        : ""}
                    </p>
                  )}
                </div>
                <div className="flex flex-wrap gap-2">
                  <Button
                    variant="secondary"
                    onClick={() => selectRecipe(recipe)}
                  >
                    Launch...
                  </Button>
                  <Button
                    variant="secondary"
                    onClick={() => selectRecipe(recipe, true)}
                  >
                    Duplicate as custom
                  </Button>
                  {recipe.source === "global" && recipe.revision && (
                    <Button
                      variant="outline"
                      onClick={() => {
                        setSelectedPath(undefined);
                        setConfirmDelete(recipe.revision);
                      }}
                    >
                      Delete
                    </Button>
                  )}
                </div>
              </div>

              {confirmDelete && confirmDelete === recipe.revision && (
                <div
                  role="group"
                  aria-label="Confirm recipe deletion"
                  className="mt-2 flex flex-wrap items-center gap-2"
                >
                  <span>
                    Permanently delete "{recipe.name}"? Schedules using this
                    file will stop working.
                  </span>
                  <Button
                    variant="secondary"
                    onClick={() => setConfirmDelete(undefined)}
                  >
                    Cancel
                  </Button>
                  <Button onClick={() => void removeRecipe(confirmDelete)}>
                    Confirm delete
                  </Button>
                </div>
              )}
              {selectedPath === recipe.path && (
                <div className="mt-3 flex flex-col gap-3">
                  {recipe.source === "workspace" && (
                    <div className="rounded border border-solid border-yellow-600 px-3 py-2 text-sm">
                      This recipe comes from the workspace. Launching runs its
                      prompt in {recipe.mode ?? "the current"} mode with the
                      model/tools shown above; tool approvals still apply.
                      Review it first if you did not write it.
                    </div>
                  )}
                  {copy && (
                    <div>
                      <label htmlFor="recipe-copy-name" className={labelClass}>
                        Custom recipe name (global)
                      </label>
                      <input
                        id="recipe-copy-name"
                        className={inputClass}
                        value={copy.name}
                        onChange={(e) =>
                          setCopy({ ...copy, name: e.target.value })
                        }
                      />
                      <label
                        htmlFor="recipe-copy-description"
                        className={labelClass}
                      >
                        Description
                      </label>
                      <input
                        id="recipe-copy-description"
                        className={inputClass}
                        value={copy.description}
                        onChange={(e) =>
                          setCopy({ ...copy, description: e.target.value })
                        }
                      />
                      <p className="text-sm text-description">
                        Parameter values below become the defaults. The original
                        file will not change.
                      </p>
                    </div>
                  )}
                  <div>
                    <label htmlFor="recipe-prompt" className={labelClass}>
                      Prompt
                    </label>
                    <textarea
                      id="recipe-prompt"
                      className={inputClass}
                      rows={4}
                      value={prompt}
                      onChange={(e) => setPrompt(e.target.value)}
                    />
                  </div>
                  {recipe.params.map((param) => (
                    <div key={param.name}>
                      <label
                        htmlFor={`recipe-param-${param.name}`}
                        className={labelClass}
                      >
                        {param.name}
                        {param.required ? " (required)" : ""}
                        {param.description ? ` — ${param.description}` : ""}
                      </label>
                      {param.type === "select" && param.options ? (
                        <select
                          id={`recipe-param-${param.name}`}
                          className={inputClass}
                          value={paramValues[param.name] ?? ""}
                          onChange={(e) =>
                            setParamValues({
                              ...paramValues,
                              [param.name]: e.target.value,
                            })
                          }
                        >
                          <option value="" />
                          {param.options.map((option) => (
                            <option key={option} value={option}>
                              {option}
                            </option>
                          ))}
                        </select>
                      ) : param.type === "boolean" ? (
                        <select
                          id={`recipe-param-${param.name}`}
                          className={inputClass}
                          value={paramValues[param.name] ?? ""}
                          onChange={(e) =>
                            setParamValues({
                              ...paramValues,
                              [param.name]: e.target.value,
                            })
                          }
                        >
                          <option value="" />
                          <option value="true">true</option>
                          <option value="false">false</option>
                        </select>
                      ) : param.type === "string" ? (
                        <textarea
                          id={`recipe-param-${param.name}`}
                          className={inputClass}
                          rows={3}
                          value={paramValues[param.name] ?? ""}
                          onChange={(e) =>
                            setParamValues({
                              ...paramValues,
                              [param.name]: e.target.value,
                            })
                          }
                        />
                      ) : (
                        <input
                          id={`recipe-param-${param.name}`}
                          className={inputClass}
                          type="number"
                          value={paramValues[param.name] ?? ""}
                          onChange={(e) =>
                            setParamValues({
                              ...paramValues,
                              [param.name]: e.target.value,
                            })
                          }
                        />
                      )}
                    </div>
                  ))}
                  {!copy && (
                    <div>
                      <label htmlFor="recipe-extra" className={labelClass}>
                        Additional input ({"{{input}}"}, optional)
                      </label>
                      <input
                        id="recipe-extra"
                        className={inputClass}
                        value={extraInput}
                        onChange={(e) => setExtraInput(e.target.value)}
                      />
                    </div>
                  )}
                  <div className="flex flex-wrap gap-2">
                    {copy ? (
                      <Button onClick={() => void saveCopy(recipe)}>
                        Save recipe
                      </Button>
                    ) : (
                      <Button
                        disabled={session.isStreaming}
                        onClick={() => void launch(recipe)}
                      >
                        Launch recipe
                      </Button>
                    )}
                    <Button
                      variant="secondary"
                      onClick={() => setSelectedPath(undefined)}
                    >
                      Cancel
                    </Button>
                  </div>
                </div>
              )}
            </Card>
          ))}
        </div>
      )}
    </div>
  );
}
