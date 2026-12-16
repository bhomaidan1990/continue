import { PlanDocument, PlanTask, PlanTaskStatus } from "@continuedev/shared";
import { JSONContent } from "@tiptap/react";
import { v4 as uuidv4 } from "uuid";
import { useAppDispatch, useAppSelector } from "../../redux/hooks";
import { clearPlan, setMode, setPlan } from "../../redux/slices/sessionSlice";
import { autosaveCurrentSession } from "../../redux/thunks/session";
import { streamResponseThunk } from "../../redux/thunks/streamResponse";

const TASK_STATUSES: PlanTaskStatus[] = [
  "pending",
  "in_progress",
  "completed",
  "blocked",
];

const fieldClass =
  "bg-vsc-input-background border-input text-foreground w-full rounded border px-2 py-1 text-xs outline-none focus:border-vsc-focusBorder";

function formatPlanForImplementation(plan: PlanDocument): string {
  const tasks = plan.tasks
    .map(
      (task, index) =>
        `${index + 1}. [${task.status}] ${task.title}\n   ${task.description}${
          task.files.length > 0 ? `\n   Files: ${task.files.join(", ")}` : ""
        }`,
    )
    .join("\n\n");
  const risks = plan.risks.map((risk) => `- ${risk}`).join("\n");
  const tests = plan.testStrategy.map((test) => `- ${test}`).join("\n");

  return [
    "Implement the following user-reviewed plan. Treat it as the approved scope.",
    "",
    `Plan: ${plan.title}`,
    `Objective: ${plan.objective}`,
    "",
    plan.summary,
    "",
    "Tasks (execute in order and use update_plan to track progress):",
    tasks,
    "",
    "Risks and constraints:",
    risks || "- None specified.",
    "",
    "Testing and validation:",
    tests || "- Derive an appropriate validation strategy from the repository.",
    "",
    "Inspect current files before editing, preserve existing behavior, run relevant tests, and report any deviations or incomplete tasks.",
  ].join("\n");
}

function updateTask(
  plan: PlanDocument,
  taskId: string,
  updates: Partial<PlanTask>,
  dispatch: ReturnType<typeof useAppDispatch>,
) {
  dispatch(
    setPlan({
      ...plan,
      tasks: plan.tasks.map((task) =>
        task.id === taskId ? { ...task, ...updates } : task,
      ),
      updatedAt: Date.now(),
    }),
  );
}

export function PlanPanel() {
  const dispatch = useAppDispatch();
  const plan = useAppSelector((state) => state.session.plan);
  const isStreaming = useAppSelector((state) => state.session.isStreaming);

  if (!plan) {
    return null;
  }

  const completedTasks = plan.tasks.filter(
    (task) => task.status === "completed",
  ).length;

  const startImplementation = async () => {
    const approvedPlan: PlanDocument = {
      ...plan,
      status: "approved",
      approvedAt: Date.now(),
      updatedAt: Date.now(),
    };
    dispatch(setPlan(approvedPlan));
    dispatch(setMode("agent"));

    const prompt = formatPlanForImplementation(approvedPlan);
    const editorState: JSONContent = {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [{ type: "text", text: prompt }],
        },
      ],
    };

    try {
      // Persist approval and the complete reviewed plan before the first
      // implementation request is sent.
      await dispatch(autosaveCurrentSession()).unwrap();
      await dispatch(
        streamResponseThunk({
          editorState,
          modifiers: { useCodebase: true, noContext: false },
        }),
      ).unwrap();
    } catch (error) {
      console.error(
        "Failed to persist the approved plan or start implementation",
        error,
      );
    }
  };

  const addTask = () => {
    const task: PlanTask = {
      id: uuidv4(),
      title: "New task",
      description: "",
      files: [],
      status: "pending",
    };
    dispatch(
      setPlan({
        ...plan,
        tasks: [...plan.tasks, task],
        updatedAt: Date.now(),
      }),
    );
  };

  const removeTask = (taskId: string) => {
    dispatch(
      setPlan({
        ...plan,
        tasks: plan.tasks.filter((task) => task.id !== taskId),
        updatedAt: Date.now(),
      }),
    );
  };

  const moveTask = (taskId: string, direction: -1 | 1) => {
    const index = plan.tasks.findIndex((task) => task.id === taskId);
    const targetIndex = index + direction;
    if (index < 0 || targetIndex < 0 || targetIndex >= plan.tasks.length) {
      return;
    }
    const tasks = [...plan.tasks];
    [tasks[index], tasks[targetIndex]] = [tasks[targetIndex], tasks[index]];
    dispatch(setPlan({ ...plan, tasks, updatedAt: Date.now() }));
  };

  const canStartImplementation =
    !isStreaming &&
    plan.tasks.length > 0 &&
    !!plan.title.trim() &&
    !!plan.objective.trim() &&
    !!plan.summary.trim() &&
    plan.tasks.every((task) => task.title.trim() && task.description.trim());

  return (
    <section
      className="mx-1.5 mb-2 rounded-md border border-border bg-vsc-input-background"
      aria-label="Implementation plan"
      data-testid="plan-panel"
    >
      <div className="flex items-center justify-between gap-2 px-3 py-2">
        <div className="min-w-0 flex-1">
          <div className="truncate text-sm font-semibold text-foreground">
            Implementation plan
          </div>
          <div className="text-2xs text-description">
            {completedTasks}/{plan.tasks.length} tasks completed · {plan.status}
          </div>
        </div>
        <button
          type="button"
          className="border-none bg-transparent px-1 text-xs text-description hover:text-foreground"
          onClick={() => dispatch(clearPlan())}
          disabled={isStreaming}
        >
          Clear
        </button>
      </div>

      <div className="flex flex-col gap-2 border-t border-solid border-border px-3 py-2">
        <label className="flex flex-col gap-1 text-2xs text-description">
          Plan title
          <input
            className={fieldClass}
            value={plan.title}
            onChange={(event) =>
              dispatch(
                setPlan({
                  ...plan,
                  title: event.target.value,
                  updatedAt: Date.now(),
                }),
              )
            }
            disabled={isStreaming}
          />
        </label>
        <label className="flex flex-col gap-1 text-2xs text-description">
          Objective
          <textarea
            className={fieldClass}
            rows={2}
            value={plan.objective}
            onChange={(event) =>
              dispatch(
                setPlan({
                  ...plan,
                  objective: event.target.value,
                  updatedAt: Date.now(),
                }),
              )
            }
            disabled={isStreaming}
          />
        </label>
        <label className="flex flex-col gap-1 text-2xs text-description">
          Approach and decisions
          <textarea
            className={fieldClass}
            rows={3}
            value={plan.summary}
            onChange={(event) =>
              dispatch(
                setPlan({
                  ...plan,
                  summary: event.target.value,
                  updatedAt: Date.now(),
                }),
              )
            }
            disabled={isStreaming}
          />
        </label>

        <div className="flex items-center justify-between">
          <span className="text-xs font-semibold text-foreground">Tasks</span>
          <button
            type="button"
            className="border-none bg-transparent text-xs text-description hover:text-foreground"
            onClick={addTask}
            disabled={isStreaming}
          >
            + Add task
          </button>
        </div>

        {plan.tasks.map((task, index) => (
          <div
            key={task.id}
            className="flex flex-col gap-1.5 rounded border border-border p-2"
          >
            <div className="flex items-center gap-2">
              <span className="text-2xs text-description">{index + 1}.</span>
              <input
                className={fieldClass}
                aria-label={`Task ${index + 1} title`}
                value={task.title}
                onChange={(event) =>
                  updateTask(
                    plan,
                    task.id,
                    { title: event.target.value },
                    dispatch,
                  )
                }
                disabled={isStreaming}
              />
              <div className="flex flex-shrink-0 items-center gap-1">
                <button
                  type="button"
                  className="border-none bg-transparent px-1 text-xs text-description hover:text-foreground disabled:opacity-30"
                  aria-label={`Move task ${index + 1} up`}
                  onClick={() => moveTask(task.id, -1)}
                  disabled={isStreaming || index === 0}
                >
                  ↑
                </button>
                <button
                  type="button"
                  className="border-none bg-transparent px-1 text-xs text-description hover:text-foreground disabled:opacity-30"
                  aria-label={`Move task ${index + 1} down`}
                  onClick={() => moveTask(task.id, 1)}
                  disabled={isStreaming || index === plan.tasks.length - 1}
                >
                  ↓
                </button>
                <button
                  type="button"
                  className="border-none bg-transparent px-1 text-xs text-description hover:text-error"
                  aria-label={`Remove task ${index + 1}`}
                  onClick={() => removeTask(task.id)}
                  disabled={isStreaming}
                >
                  Remove
                </button>
              </div>
              <select
                className={fieldClass}
                aria-label={`Task ${index + 1} status`}
                value={task.status}
                onChange={(event) =>
                  updateTask(
                    plan,
                    task.id,
                    { status: event.target.value as PlanTaskStatus },
                    dispatch,
                  )
                }
                disabled={isStreaming}
              >
                {TASK_STATUSES.map((status) => (
                  <option key={status} value={status}>
                    {status.replace("_", " ")}
                  </option>
                ))}
              </select>
            </div>
            <textarea
              className={fieldClass}
              rows={2}
              aria-label={`Task ${index + 1} description`}
              value={task.description}
              onChange={(event) =>
                updateTask(
                  plan,
                  task.id,
                  { description: event.target.value },
                  dispatch,
                )
              }
              disabled={isStreaming}
            />
            <input
              className={fieldClass}
              aria-label={`Task ${index + 1} files`}
              value={task.files.join(", ")}
              placeholder="Relevant files, separated by commas"
              onChange={(event) =>
                updateTask(
                  plan,
                  task.id,
                  {
                    files: event.target.value
                      .split(",")
                      .map((file) => file.trim())
                      .filter(Boolean),
                  },
                  dispatch,
                )
              }
              disabled={isStreaming}
            />
          </div>
        ))}

        <label className="flex flex-col gap-1 text-2xs text-description">
          Risks and constraints (one per line)
          <textarea
            className={fieldClass}
            rows={2}
            value={plan.risks.join("\n")}
            onChange={(event) =>
              dispatch(
                setPlan({
                  ...plan,
                  risks: event.target.value.split("\n").filter(Boolean),
                  updatedAt: Date.now(),
                }),
              )
            }
            disabled={isStreaming}
          />
        </label>
        <label className="flex flex-col gap-1 text-2xs text-description">
          Test strategy (one per line)
          <textarea
            className={fieldClass}
            rows={2}
            value={plan.testStrategy.join("\n")}
            onChange={(event) =>
              dispatch(
                setPlan({
                  ...plan,
                  testStrategy: event.target.value.split("\n").filter(Boolean),
                  updatedAt: Date.now(),
                }),
              )
            }
            disabled={isStreaming}
          />
        </label>

        <button
          type="button"
          className="bg-vsc-button-background text-vsc-button-foreground hover:bg-vsc-button-hoverBackground rounded px-3 py-2 text-xs font-semibold disabled:opacity-50"
          onClick={startImplementation}
          disabled={!canStartImplementation}
          data-testid="start-plan-implementation"
        >
          Start Implementation
        </button>
      </div>
    </section>
  );
}
