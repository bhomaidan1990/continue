import { describe, expect, it, vi } from "vitest";
import { buildPlanDocument, updatePlanImpl } from "./planImpl";

describe("buildPlanDocument", () => {
  it("creates a draft plan with task IDs and normalized file lists", () => {
    const plan = buildPlanDocument(
      {
        title: "Add plan workflow",
        objective: "Create a structured Plan → Review → Implement flow.",
        summary: "Persist a reviewable task list.",
        tasks: [
          {
            title: "Add types",
            description: "Define session plan data.",
            files: ["shared/index.ts", "backend/util/history.ts"],
          },
        ],
        risks: ["Preserve old session compatibility"],
        test_strategy: ["Run unit tests"],
      },
      123,
    );

    expect(plan).toMatchObject({
      title: "Add plan workflow",
      status: "draft",
      createdAt: 123,
      updatedAt: 123,
      tasks: [
        {
          title: "Add types",
          status: "pending",
          files: ["shared/index.ts", "backend/util/history.ts"],
        },
      ],
      risks: ["Preserve old session compatibility"],
      testStrategy: ["Run unit tests"],
    });
    expect(plan.id).toBeTruthy();
    expect(plan.tasks[0].id).toBeTruthy();
  });

  it("trims and removes blank values from optional string arrays", () => {
    const plan = buildPlanDocument({
      title: "Plan",
      objective: "Objective",
      summary: "Summary",
      tasks: [
        {
          title: "Task",
          description: "Description",
          files: ["  src/a.ts  ", "", " src/b.ts "],
        },
      ],
      risks: [" risk one ", " "],
      test_strategy: [" run tests ", ""],
    });

    expect(plan.tasks[0].files).toEqual(["src/a.ts", "src/b.ts"]);
    expect(plan.risks).toEqual(["risk one"]);
    expect(plan.testStrategy).toEqual(["run tests"]);
  });

  it("rejects plans without actionable tasks", () => {
    expect(() =>
      buildPlanDocument({
        title: "Plan",
        objective: "Objective",
        summary: "Summary",
        tasks: [],
      }),
    ).toThrow("at least one task");
  });

  it("rejects incomplete task entries", () => {
    expect(() =>
      buildPlanDocument({
        title: "Plan",
        objective: "Objective",
        summary: "Summary",
        tasks: [{ title: "Missing description" }],
      }),
    ).toThrow("tasks[0].description");
  });
});

const existingPlan = {
  id: "plan-1",
  title: "Test plan",
  objective: "Test objective",
  summary: "Test summary",
  tasks: [
    {
      id: "task-1",
      title: "First task",
      description: "Do the first task",
      files: ["src/one.ts"],
      status: "pending" as const,
    },
    {
      id: "task-2",
      title: "Second task",
      description: "Do the second task",
      files: ["src/two.ts"],
      status: "pending" as const,
    },
  ],
  risks: [],
  testStrategy: [],
  status: "approved" as const,
  createdAt: 1,
  updatedAt: 1,
};

describe("updatePlanImpl", () => {
  it("moves an approved plan into progress when a task starts or completes", async () => {
    const dispatch = vi.fn();
    const result = await updatePlanImpl(
      { task_updates: [{ task_id: "task-1", status: "completed" }] },
      "tool-call",
      {
        getState: () => ({ session: { plan: existingPlan } }),
        dispatch,
      } as any,
    );

    const updatedPlan = dispatch.mock.calls[0][0].payload;
    expect(updatedPlan.status).toBe("in_progress");
    expect(updatedPlan.tasks[0].status).toBe("completed");
    expect(updatedPlan.tasks[1].status).toBe("pending");
    expect(result.output?.[0]?.content).toContain("Updated 1 task");
  });

  it("rejects unknown task IDs instead of silently reporting success", async () => {
    await expect(
      updatePlanImpl(
        { task_updates: [{ task_id: "missing", status: "completed" }] },
        "tool-call",
        {
          getState: () => ({ session: { plan: existingPlan } }),
          dispatch: vi.fn(),
        } as any,
      ),
    ).rejects.toThrow("Unknown plan task ID");
  });

  it("rejects duplicate task updates in one request", async () => {
    await expect(
      updatePlanImpl(
        {
          task_updates: [
            { task_id: "task-1", status: "completed" },
            { task_id: "task-1", status: "blocked" },
          ],
        },
        "tool-call",
        {
          getState: () => ({ session: { plan: existingPlan } }),
          dispatch: vi.fn(),
        } as any,
      ),
    ).rejects.toThrow("only be updated once");
  });
});
