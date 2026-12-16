import { PlanDocument, PlanTask, PlanTaskStatus } from "@continuedev/shared";
import { v4 as uuidv4 } from "uuid";
import { setPlan } from "../../redux/slices/sessionSlice";
import type { ClientToolImpl, ClientToolOutput } from "./callClientTool";

const TASK_STATUSES = new Set<PlanTaskStatus>([
  "pending",
  "in_progress",
  "completed",
  "blocked",
]);

function stringValue(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`The plan field "${field}" must be a non-empty string.`);
  }
  return value.trim();
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value
        .filter((item): item is string => typeof item === "string")
        .map((item) => item.trim())
        .filter(Boolean)
    : [];
}

export function buildPlanDocument(args: any, now = Date.now()): PlanDocument {
  const tasksInput = Array.isArray(args.tasks) ? args.tasks : [];
  if (tasksInput.length === 0) {
    throw new Error("A plan must contain at least one task.");
  }

  const tasks: PlanTask[] = tasksInput.map((task: any, index: number) => ({
    id: uuidv4(),
    title: stringValue(task?.title, `tasks[${index}].title`),
    description: stringValue(task?.description, `tasks[${index}].description`),
    files: stringArray(task?.files),
    status: "pending",
  }));

  return {
    id: uuidv4(),
    title: stringValue(args.title, "title"),
    objective: stringValue(args.objective, "objective"),
    summary: stringValue(args.summary, "summary"),
    tasks,
    risks: stringArray(args.risks),
    testStrategy: stringArray(args.test_strategy),
    status: "draft",
    createdAt: now,
    updatedAt: now,
  };
}

export const createPlanImpl: ClientToolImpl = async (
  args,
  _toolCallId,
  extras,
): Promise<ClientToolOutput> => {
  const plan = buildPlanDocument(args);
  extras.dispatch(setPlan(plan));
  return {
    respondImmediately: true,
    output: [
      {
        name: "Implementation plan created",
        description: plan.title,
        content: JSON.stringify(
          {
            plan_id: plan.id,
            tasks: plan.tasks.map(({ id, title, status }) => ({
              task_id: id,
              title,
              status,
            })),
          },
          null,
          2,
        ),
        hidden: false,
      },
    ],
  };
};

export const updatePlanImpl: ClientToolImpl = async (
  args,
  _toolCallId,
  extras,
): Promise<ClientToolOutput> => {
  const currentPlan = extras.getState().session.plan;
  if (!currentPlan) {
    throw new Error(
      "There is no implementation plan in this conversation yet.",
    );
  }

  const updates = Array.isArray(args.task_updates) ? args.task_updates : [];
  const updatedIds: string[] = [];
  const tasks = currentPlan.tasks.map((task) => {
    const update = updates.find(
      (candidate: any) => candidate?.task_id === task.id,
    );
    if (!update) {
      return task;
    }
    if (!TASK_STATUSES.has(update.status)) {
      throw new Error(`Invalid status for plan task "${task.id}".`);
    }
    updatedIds.push(task.id);
    return { ...task, status: update.status as PlanTaskStatus };
  });

  const requestedStatus = args.plan_status;
  if (
    requestedStatus !== undefined &&
    requestedStatus !== "in_progress" &&
    requestedStatus !== "completed"
  ) {
    throw new Error("Invalid overall plan status.");
  }

  const unknownTaskIds = updates
    .map((update: any) => update?.task_id)
    .filter(
      (taskId: unknown) =>
        typeof taskId !== "string" ||
        !currentPlan.tasks.some((task) => task.id === taskId),
    );
  if (unknownTaskIds.length > 0) {
    throw new Error(
      `Unknown plan task ID(s): ${unknownTaskIds.map(String).join(", ")}`,
    );
  }
  if (
    new Set(updates.map((update: any) => update.task_id)).size !==
    updates.length
  ) {
    throw new Error("A plan task may only be updated once per request.");
  }

  const allCompleted =
    tasks.length > 0 && tasks.every((task) => task.status === "completed");
  const status = allCompleted
    ? "completed"
    : requestedStatus === "completed"
      ? "in_progress"
      : requestedStatus === "in_progress" || updates.length > 0
        ? "in_progress"
        : currentPlan.status;

  const plan: PlanDocument = {
    ...currentPlan,
    tasks,
    status,
    updatedAt: Date.now(),
  };
  extras.dispatch(setPlan(plan));

  return {
    respondImmediately: true,
    output: [
      {
        name: "Implementation plan updated",
        description: plan.title,
        content: `Updated ${updatedIds.length} task(s). Overall status: ${plan.status}.`,
        hidden: false,
      },
    ],
  };
};
