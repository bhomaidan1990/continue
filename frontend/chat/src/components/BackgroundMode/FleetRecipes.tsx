import type {
  FleetRecipeListResult,
  LoadedFleetRecipe,
} from "@continuedev/shared/fleet/recipe";
import { useCallback, useContext, useEffect, useState } from "react";
import { IdeMessengerContext } from "../../context/IdeMessenger";

/**
 * Fleet recipes (#116): discovered recipe files with inspect and a
 * human-only launch. Launching always goes through the confirmation
 * below, which shows every task profile, external resource grant and
 * budget before anything is queued. Workspace recipes are untrusted
 * content and are never auto-run; there is no model tool for launch.
 */

function budgetText(budget?: Record<string, number | undefined>) {
  if (!budget) return undefined;
  const parts = Object.entries(budget)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => `${key} ${value}`);
  return parts.length ? parts.join(", ") : undefined;
}

function RecipeCard({
  loaded,
  sessionId,
}: {
  loaded: LoadedFleetRecipe;
  sessionId?: string;
}) {
  const ideMessenger = useContext(IdeMessengerContext);
  const { recipe, provenance } = loaded;
  const [inspecting, setInspecting] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [inputs, setInputs] = useState<Record<string, string>>({});
  const [status, setStatus] = useState<string>();
  const [launching, setLaunching] = useState(false);
  const profiles = [
    ...new Set(recipe.tasks.map((task) => task.profile ?? "researcher")),
  ];
  const grants = [
    ...new Set(recipe.tasks.flatMap((task) => task.externalResources ?? [])),
  ];
  const missingRequired = (recipe.inputs ?? []).filter(
    (input) =>
      input.required && !(inputs[input.name] ?? input.default ?? "").trim(),
  );

  const launch = async () => {
    setLaunching(true);
    setStatus(undefined);
    try {
      const result = await ideMessenger.request("fleet/launchRecipe", {
        name: recipe.name,
        source: provenance.source,
        inputs,
        sessionId,
      });
      if (result.status === "success") {
        setStatus(
          `Launched run ${result.content.runId.slice(0, 8)} with ${result.content.workerIds.length} worker(s).`,
        );
        setConfirming(false);
      } else {
        setStatus(`Launch failed: ${result.error ?? "unknown error"}`);
      }
    } catch (error) {
      setStatus(
        `Launch failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      setLaunching(false);
    }
  };

  return (
    <li
      className="border-0 border-t border-solid border-vsc-input-border py-1.5"
      data-testid="fleet-recipe"
      data-recipe={recipe.name}
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="font-bold">{recipe.name}</span>
        <span className="text-xs text-description">
          v{recipe.version} | {provenance.source} | {recipe.tasks.length}{" "}
          task(s) | profiles {profiles.join(", ")}
          {grants.length > 0 && ` | grants ${grants.join(", ")}`}
        </span>
        <span className="ml-auto flex gap-2">
          <button
            type="button"
            onClick={() => setInspecting((value) => !value)}
            aria-label={`Inspect fleet recipe ${recipe.name}`}
            className="cursor-pointer border-0 bg-transparent p-0 text-xs text-description underline hover:text-foreground"
          >
            {inspecting ? "Hide" : "Inspect"}
          </button>
          <button
            type="button"
            onClick={() => setConfirming(true)}
            aria-label={`Launch fleet recipe ${recipe.name}`}
            className="cursor-pointer rounded border border-solid border-vsc-input-border bg-transparent px-2 py-0.5 text-xs text-foreground hover:underline"
          >
            Launch
          </button>
        </span>
      </div>
      {recipe.description && (
        <div className="text-xs text-description">{recipe.description}</div>
      )}
      {inspecting && (
        <div className="py-1 text-xs" data-testid="fleet-recipe-inspect">
          {provenance.path && (
            <div className="font-mono text-description">{provenance.path}</div>
          )}
          {budgetText(recipe.budget) && (
            <div>Run budget: {budgetText(recipe.budget)}</div>
          )}
          <ul className="m-0 list-none p-0">
            {recipe.tasks.map((task) => (
              <li key={task.id} className="py-0.5">
                <span className="font-bold">{task.title ?? task.id}</span>{" "}
                <span className="text-description">
                  ({task.id}
                  {task.recipe
                    ? `, sub-recipe ${task.recipe}`
                    : `, ${task.profile ?? "researcher"}`}
                  {task.model && `, model ${task.model}`}
                  {task.provider && `, provider ${task.provider}`}
                  {task.resourceKind && `, ${task.resourceKind}`}
                  {task.dependsOn?.length
                    ? `, after ${task.dependsOn.join(", ")}`
                    : ""}
                  {task.externalResources?.length
                    ? `, grants ${task.externalResources.join(", ")}`
                    : ""}
                  {budgetText(task.budget)
                    ? `, budget ${budgetText(task.budget)}`
                    : ""}
                  {task.expectedResult
                    ? `, expects ${task.expectedResult}`
                    : ""}
                  )
                </span>
                {task.prompt && (
                  <div className="whitespace-pre-wrap text-description">
                    {task.prompt}
                  </div>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
      {confirming && (
        <div
          className="my-1 rounded border border-solid border-vsc-input-border px-2 py-1.5 text-xs"
          data-testid="fleet-recipe-confirm"
          role="group"
          aria-label={`Confirm launching fleet recipe ${recipe.name}`}
        >
          <div>
            Launch <strong>{recipe.name}</strong> v{recipe.version} from{" "}
            {provenance.source}? It queues {recipe.tasks.length} worker(s) with
            profiles {profiles.join(", ")}
            {grants.length > 0
              ? ` and external resource grants ${grants.join(", ")}`
              : " and no external resource grants"}
            . Budgets and profile permissions stay enforced per worker, and
            write or shell actions still need approval.
          </div>
          {(recipe.inputs ?? []).map((input) => (
            <label key={input.name} className="block py-1">
              {input.name}
              {input.required ? " (required)" : ""}
              {input.description ? `: ${input.description}` : ""}
              <input
                aria-label={`Fleet recipe input ${input.name}`}
                className="mt-0.5 block w-full rounded border border-solid border-vsc-input-border bg-vsc-input-background px-2 py-1 text-foreground"
                value={inputs[input.name] ?? ""}
                placeholder={input.default}
                onChange={(event) =>
                  setInputs((prev) => ({
                    ...prev,
                    [input.name]: event.target.value,
                  }))
                }
              />
            </label>
          ))}
          <div className="flex gap-2 py-1">
            <button
              type="button"
              disabled={launching || missingRequired.length > 0}
              onClick={() => void launch()}
              aria-label={`Confirm launch of fleet recipe ${recipe.name}`}
              className="cursor-pointer rounded bg-vsc-input-background px-3 py-1 text-foreground hover:underline disabled:cursor-not-allowed disabled:opacity-50"
            >
              {launching ? "Launching" : "Confirm launch"}
            </button>
            <button
              type="button"
              onClick={() => setConfirming(false)}
              className="cursor-pointer rounded border border-solid border-vsc-input-border px-3 py-1 text-foreground hover:underline"
            >
              Cancel
            </button>
          </div>
          {missingRequired.length > 0 && (
            <div className="text-description">
              Missing required input:{" "}
              {missingRequired.map((input) => input.name).join(", ")}
            </div>
          )}
        </div>
      )}
      {status && (
        <div className="text-xs" data-testid="fleet-recipe-status">
          {status}
        </div>
      )}
    </li>
  );
}

export function FleetRecipes({ sessionId }: { sessionId?: string }) {
  const ideMessenger = useContext(IdeMessengerContext);
  const [result, setResult] = useState<FleetRecipeListResult>();
  const load = useCallback(async () => {
    const response = await ideMessenger
      .request("fleet/listRecipes", undefined)
      .catch(() => undefined);
    if (response?.status === "success") setResult(response.content);
  }, [ideMessenger]);
  useEffect(() => {
    void load();
  }, [load]);
  if (!result) return null;
  return (
    <div
      className="my-2 rounded border border-solid border-vsc-input-border px-3 py-2 text-sm"
      data-testid="fleet-recipes"
    >
      <div className="flex items-center gap-2">
        <span className="font-bold">Fleet recipes</span>
        <span className="text-xs text-description">
          Human launch only, never auto-run
        </span>
        <button
          type="button"
          onClick={() => void load()}
          aria-label="Refresh fleet recipes"
          className="ml-auto cursor-pointer border-0 bg-transparent p-0 text-xs text-description underline hover:text-foreground"
        >
          Refresh
        </button>
      </div>
      <ul className="m-0 list-none p-0">
        {result.recipes.map((loaded) => (
          <RecipeCard
            key={`${loaded.provenance.source}:${loaded.recipe.name}`}
            loaded={loaded}
            sessionId={sessionId}
          />
        ))}
      </ul>
      {result.errors.map((error) => (
        <div
          key={`${error.source}:${error.path ?? ""}:${error.message}`}
          className="text-xs text-description"
          data-testid="fleet-recipe-error"
        >
          {error.source} recipe error
          {error.path ? ` in ${error.path}` : ""}: {error.message}
        </div>
      ))}
    </div>
  );
}
