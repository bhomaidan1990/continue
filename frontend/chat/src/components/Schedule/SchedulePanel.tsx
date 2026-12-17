import type { WebviewSingleMessage } from "@continuedev/shared/protocol/util";
import { buildRecipeLaunchPlan } from "@continuedev/shared/recipes/renderRecipe";
import type { LoadedRecipe } from "@continuedev/shared/recipes/types";
import {
  CRON_PRESETS,
  describeCron,
  isValidCron,
  nextCronRun,
} from "@continuedev/shared/scheduler/cron";
import type {
  Schedule,
  ScheduleRun,
  SchedulerState,
} from "@continuedev/shared/scheduler/types";
import { ClockIcon, PauseCircleIcon } from "@heroicons/react/24/outline";
import {
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";

import { IdeMessengerContext } from "../../context/IdeMessenger";
import { ConfigHeader } from "../../pages/config/components/ConfigHeader";
import { Button, Card } from "../ui";

const field =
  "mt-1 block box-border min-h-9 w-full min-w-0 rounded-lg border border-solid border-description bg-input px-2.5 py-1.5 text-sm font-normal text-input-foreground placeholder:text-description [&:not([type])]:!border-description";
const panel =
  "min-w-0 space-y-2 rounded-default border border-solid border-border bg-input p-4";

/**
 * Schedules list + create form + run history.
 *
 * Design adapted from aaif-goose/goose schedule GUI (Apache-2.0):
 * https://github.com/aaif-goose/goose/tree/main/ui/desktop/src/components/schedule
 * Reimplemented in Continue's component style; no goose code copied.
 *
 * The scheduler is off by default and only fires while the desktop
 * app/engine is running. Unattended runs are chat-only: no tools/MCP
 * approvals are bypassed (see shared/scheduler/types.ts).
 */
export function SchedulePanel() {
  const ideMessenger = useContext(IdeMessengerContext);
  const [state, setState] = useState<SchedulerState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string>();
  const requestId = useRef(0);
  const id = useId();
  const [name, setName] = useState("");
  const [cron, setCron] = useState("* * * * *");
  const [now, setNow] = useState(Date.now);
  const [source, setSource] = useState<"prompt" | "recipe">("prompt");
  const [prompt, setPrompt] = useState("");
  const [recipePath, setRecipePath] = useState("");
  const recipes = useScheduleRecipes(source === "recipe");
  const selected = recipes?.find((recipe) => recipe.path === recipePath);
  const recipeError = selected?.blockReason;
  const [missed, setMissed] = useState<"skip" | "run-once">("skip");
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    const current = ++requestId.current;
    try {
      const result = await ideMessenger.request("scheduler/list", undefined);
      if (current !== requestId.current) return;
      if (result.status === "error") throw new Error(result.error);
      setState(result.content);
      setLoadError(undefined);
    } catch (err) {
      if (current === requestId.current) {
        setLoadError(err instanceof Error ? err.message : String(err));
      }
    }
  }, [ideMessenger]);

  useEffect(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), 15_000);
    return () => clearInterval(timer);
  }, [refresh]);

  useEffect(() => {
    const timer = setTimeout(
      () => setNow(Date.now()),
      60_000 - (Date.now() % 60_000),
    );
    return () => clearTimeout(timer);
  }, [now]);

  const act = async (request: Promise<WebviewSingleMessage<unknown>>) => {
    setBusy(true);
    setError(null);
    try {
      const result = await request;
      if (result.status === "error") throw new Error(result.error);
      await refresh();
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const create = async () => {
    const created = await act(
      ideMessenger.request("scheduler/create", {
        name: name.trim() || "Untitled schedule",
        cron,
        prompt: source === "prompt" ? prompt : undefined,
        recipePath: source === "recipe" ? recipePath : undefined,
        missedRunPolicy: missed,
        enabled: false,
      }),
    );
    if (created) {
      setName("");
      setPrompt("");
      setRecipePath("");
    }
  };

  const valid = isValidCron(cron);
  const next = useMemo(
    () => (valid ? nextCronRun(cron, new Date(now)) : null),
    [valid, cron, now],
  );
  const canCreate =
    next &&
    (source === "prompt"
      ? prompt.trim()
      : recipes !== undefined && !recipeError && recipePath.trim());
  const disabled = busy || !state || !!loadError;
  const StatusIcon = state?.enabled ? ClockIcon : PauseCircleIcon;
  const runs = state?.runs.slice(-20).reverse();

  return (
    <div className="flex min-w-0 flex-col gap-5 text-sm leading-relaxed text-foreground [overflow-wrap:anywhere] [&_:focus-visible]:outline [&_:focus-visible]:outline-2 [&_:focus-visible]:outline-offset-2 [&_:focus-visible]:outline-border-focus [&_button]:my-0 [&_button]:min-h-8 [&_button]:px-3">
      <ConfigHeader title="Schedules" className="mb-0" />
      <Card className={panel}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div
            className="m-0 flex items-center gap-2 text-base font-semibold"
            role="status"
          >
            <StatusIcon
              aria-hidden="true"
              className="h-5 w-5 shrink-0 text-accent"
            />
            {loadError
              ? "Scheduler unavailable"
              : !state
                ? "Loading schedules..."
                : state.enabled
                  ? "Scheduler on"
                  : "Scheduler paused"}
          </div>
          <label className="flex min-h-8 cursor-pointer items-center gap-2 font-medium">
            <input
              type="checkbox"
              className="m-0 h-4 w-4 accent-primary"
              checked={state?.enabled ?? false}
              disabled={disabled}
              onChange={(e) =>
                void act(
                  ideMessenger.request("scheduler/setEnabled", {
                    enabled: e.target.checked,
                  }),
                )
              }
            />
            Enable scheduler
          </label>
        </div>
        <p className="mb-0 mt-2">
          Off by default. Automatic runs need the desktop app open and both the
          scheduler and the schedule enabled. Run now works even when paused.
        </p>
        <p className="mb-0 mt-1 text-description">
          Chat only. Runs never execute tools or bypass MCP trust and
          permissions.
        </p>
        {(loadError || error) && (
          <div
            role="alert"
            className="mt-2 border-0 border-l-4 border-solid border-error pl-2"
          >
            {loadError || error}
          </div>
        )}
        {busy && (
          <div role="status" className="mt-2">
            Updating schedules...
          </div>
        )}
      </Card>

      <section className="flex flex-col gap-2">
        <h3 className="m-0 text-base font-semibold">Saved schedules</h3>
        {state?.schedules.map((schedule) => (
          <ScheduleRow
            key={schedule.id}
            schedule={schedule}
            schedulerEnabled={loadError ? undefined : state.enabled}
            now={now}
            busy={disabled}
            onToggle={(enabled) =>
              void act(
                ideMessenger.request("scheduler/update", {
                  id: schedule.id,
                  patch: { enabled },
                }),
              )
            }
            onRunNow={() =>
              void act(
                ideMessenger.request("scheduler/runNow", {
                  id: schedule.id,
                }),
              )
            }
            onDelete={() =>
              void act(
                ideMessenger.request("scheduler/delete", {
                  id: schedule.id,
                }),
              )
            }
          />
        ))}
        {state && state.schedules.length === 0 && (
          <div className="text-description">No schedules yet.</div>
        )}
      </section>

      <Card className={panel}>
        <h3 className="m-0 text-base font-semibold">New schedule</h3>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!disabled && canCreate) void create();
          }}
        >
          <fieldset
            disabled={busy}
            className="m-0 mt-3 flex min-w-0 flex-col gap-3 border-0 p-0"
          >
            <label className="font-medium">
              Schedule name
              <input
                className={field}
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Untitled schedule"
              />
            </label>
            <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,13rem),1fr))] gap-3">
              <label className="font-medium">
                Frequency
                <select
                  className={field}
                  value={CRON_PRESETS.find((p) => p.cron === cron)?.cron ?? ""}
                  onChange={(e) => setCron(e.target.value)}
                >
                  {CRON_PRESETS.map((preset) => (
                    <option key={preset.cron} value={preset.cron}>
                      {preset.cron ? preset.label : "Custom"}
                    </option>
                  ))}
                </select>
              </label>
              <label className="font-medium">
                Cron expression
                <input
                  className={`${field} font-mono`}
                  value={cron}
                  onChange={(e) => setCron(e.target.value)}
                  aria-invalid={!next}
                  aria-describedby={id}
                />
              </label>
            </div>
            <div
              id={id}
              className={`rounded-md border-0 border-l-4 border-solid bg-editor px-3 py-2 ${next ? "border-accent" : "border-error"}`}
              role={next ? "status" : "alert"}
            >
              {next ? (
                <>
                  <strong>Next run if enabled:</strong> {next.toLocaleString()}{" "}
                  (local time)
                </>
              ) : valid ? (
                "This date never occurs. Choose another day or month."
              ) : (
                "Invalid cron expression. Enter five fields: minute, hour, day of month, month and day of week."
              )}
            </div>
            <div
              className="flex flex-wrap gap-x-5 gap-y-2"
              role="group"
              aria-label="Schedule source"
            >
              <label className="flex min-h-8 cursor-pointer items-center gap-2">
                <input
                  type="radio"
                  name="source"
                  className="m-0 h-4 w-4 accent-primary"
                  checked={source === "prompt"}
                  onChange={() => setSource("prompt")}
                />
                Prompt
              </label>
              <label className="flex min-h-8 cursor-pointer items-center gap-2">
                <input
                  type="radio"
                  name="source"
                  className="m-0 h-4 w-4 accent-primary"
                  checked={source === "recipe"}
                  onChange={() => setSource("recipe")}
                />
                Recipe file
              </label>
            </div>
            {source === "prompt" ? (
              <textarea
                className={`${field} resize-y`}
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
                placeholder="Enter the prompt to run"
                rows={3}
                aria-label="Prompt"
              />
            ) : (
              <>
                {recipes?.length ? (
                  <label className="font-medium">
                    Saved recipe
                    <select
                      className={field}
                      value={selected?.path ?? ""}
                      onChange={(e) => setRecipePath(e.target.value)}
                    >
                      <option value="">Enter a path below</option>
                      {recipes.map((recipe) => {
                        const reason = recipe.blockReason;
                        return (
                          <option
                            key={recipe.path}
                            value={recipe.path}
                            disabled={!!reason}
                          >
                            {recipe.name} ({recipe.source})
                            {reason && ` - ${reason}`}
                          </option>
                        );
                      })}
                    </select>
                  </label>
                ) : null}
                {recipes === undefined && (
                  <div role="status">Loading saved recipes...</div>
                )}
                {recipes === null && (
                  <div role="status">
                    Cannot load saved recipes. Enter a file path below.
                  </div>
                )}
                <label className="font-medium">
                  Recipe file path
                  <input
                    className={field}
                    value={recipePath}
                    onChange={(e) => setRecipePath(e.target.value)}
                    placeholder="/path/to/recipe.yaml"
                    aria-invalid={!!recipeError}
                    aria-describedby={recipeError ? `${id}-recipe` : undefined}
                  />
                </label>
                {recipeError && (
                  <div role="alert" id={`${id}-recipe`}>
                    Cannot schedule this recipe: {recipeError}.
                  </div>
                )}
              </>
            )}
            <label className="font-medium">
              If the app was closed
              <select
                className={field}
                value={missed}
                onChange={(e) =>
                  setMissed(e.target.value as "skip" | "run-once")
                }
              >
                <option value="skip">Skip missed run</option>
                <option value="run-once">Run once on next start</option>
              </select>
            </label>
            <div className="flex flex-wrap items-center gap-3">
              <Button
                type="submit"
                className="bg-primary-hover font-semibold hover:enabled:underline hover:enabled:brightness-100 disabled:bg-secondary disabled:text-description disabled:opacity-100"
                disabled={disabled || !canCreate}
              >
                Create schedule
              </Button>
              <span className="text-description">
                New schedules start disabled.
              </span>
            </div>
          </fieldset>
        </form>
      </Card>

      <section>
        <h3 className="m-0 text-base font-semibold">Run history</h3>
        {state && runs && runs.length < state.runs.length && (
          <div className="text-description">
            Showing the latest {runs.length} of {state.runs.length} runs.
          </div>
        )}
        <div className="mt-2 flex flex-col gap-2">
          {runs?.map((run) => (
            <RunRow key={run.id} run={run} />
          ))}
          {state && state.runs.length === 0 && (
            <div className="text-sm text-description">No runs yet.</div>
          )}
        </div>
      </section>
    </div>
  );
}

function recipeBlockReason(recipe: LoadedRecipe) {
  if (recipe.mode === "agent") return "agent mode requires approval";
  if (recipe.mcpServers?.length) return "MCP tools require approval";
  if (recipe.contextProviders?.length)
    return "context providers are unavailable unattended";
  try {
    buildRecipeLaunchPlan(recipe, {}, []);
  } catch {
    if (recipe.subrecipes?.some((step) => step.recipe))
      return "named subrecipes cannot run unattended; use inline steps";
    return "check parameter defaults and prompt placeholders";
  }
}

function useScheduleRecipes(enabled: boolean) {
  const ideMessenger = useContext(IdeMessengerContext);
  const [recipes, setRecipes] = useState<LoadedRecipe[] | null>();
  useEffect(() => {
    if (!enabled) return;
    let active = true;
    void ideMessenger
      .request("recipes/list", undefined)
      .then((result) => {
        if (!active) return;
        if (result.status === "error") {
          setRecipes(null);
          return;
        }
        setRecipes(
          result.content.recipes.flatMap((recipe) => {
            if (recipe.source === "global") return [recipe];
            if (!recipe.path.startsWith("file:///")) return [];
            const localPath = decodeURIComponent(
              new URL(recipe.path).pathname,
            ).replace(/^\/([A-Za-z]:\/)/, "$1");
            return [{ ...recipe, path: localPath }];
          }),
        );
      })
      .catch(() => {
        if (active) setRecipes(null);
      });
    return () => {
      active = false;
      setRecipes(undefined);
    };
  }, [ideMessenger, enabled]);
  return useMemo(
    () =>
      recipes &&
      recipes.map((recipe) => ({
        ...recipe,
        blockReason: recipeBlockReason(recipe),
      })),
    [recipes],
  );
}

function ScheduleRow({
  schedule,
  schedulerEnabled,
  now,
  busy,
  onToggle,
  onRunNow,
  onDelete,
}: {
  schedule: Schedule;
  schedulerEnabled?: boolean;
  now: number;
  busy: boolean;
  onToggle: (enabled: boolean) => void;
  onRunNow: () => void;
  onDelete: () => void;
}) {
  let nextRun = "No next run";
  if (schedulerEnabled === undefined) nextRun = "Next run unavailable";
  else if (!schedule.enabled) nextRun = "Disabled";
  else if (!schedulerEnabled) nextRun = "Paused: scheduler off";
  else if (schedule.nextRunAt) {
    const next = new Date(schedule.nextRunAt);
    nextRun =
      next.getTime() <= now ? "Due now" : `Next run: ${next.toLocaleString()}`;
  }

  return (
    <Card className={panel}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <label className="flex min-h-8 cursor-pointer items-center gap-2 font-semibold">
          <input
            type="checkbox"
            className="m-0 h-4 w-4 shrink-0 accent-primary"
            checked={schedule.enabled}
            disabled={busy}
            onChange={(e) => onToggle(e.target.checked)}
            aria-label={`Enable ${schedule.name}`}
          />
          {schedule.name}
        </label>
        <div className="flex flex-wrap gap-2">
          <Button
            variant="outline"
            disabled={busy}
            onClick={onRunNow}
            aria-label={`Run now: ${schedule.name}`}
          >
            Run now
          </Button>
          <Button
            variant="outline"
            disabled={busy}
            onClick={onDelete}
            aria-label={`Delete ${schedule.name}`}
          >
            Delete
          </Button>
        </div>
      </div>
      <div className="font-medium">{nextRun}</div>
      <div className="text-description">
        {describeCron(schedule.cron)} ·{" "}
        {schedule.recipePath ? `Recipe: ${schedule.recipePath}` : "Prompt"}
        <div>
          {schedule.missedRunPolicy === "skip"
            ? "Skip missed runs"
            : "Run once on next start"}
          {schedule.lastRunAt &&
            ` · Last run: ${new Date(schedule.lastRunAt).toLocaleString()}`}
        </div>
      </div>
    </Card>
  );
}

function RunRow({ run }: { run: ScheduleRun }) {
  return (
    <details className={panel}>
      <summary className="cursor-pointer marker:text-accent">
        <span className="mr-2 rounded bg-badge px-2 py-1 font-medium capitalize text-badge-foreground">
          {run.status}
        </span>
        <strong>{run.scheduleName}</strong>
        <span className="mt-1 block text-description">
          {new Date(run.startedAt).toLocaleString()} · {run.trigger}
          {run.exitCode !== undefined ? ` · exit ${run.exitCode}` : ""}
          {run.modelTitle ? ` · ${run.modelTitle}` : ""}
          {run.recipeName ? ` · recipe ${run.recipeName}` : ""}
          {run.mode ? ` · ${run.mode}` : ""}
          {run.recipeDenied ? " · denied" : ""}
        </span>
      </summary>
      <pre
        tabIndex={0}
        className="thin-scrollbar mb-0 mt-2 max-h-48 overflow-auto whitespace-pre-wrap rounded-md bg-editor p-3 text-sm"
      >
        {run.error ?? run.output ?? "(no output)"}
      </pre>
    </details>
  );
}
