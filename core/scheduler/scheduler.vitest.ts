import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { runSchedulerCli } from "./cli";
import { describeCron, isValidCron, nextCronRun, parseCron } from "./cron";
import { readRecipePrompt, resolvePrompt } from "./recipePrompt";
import { createMockExecutor } from "./runner";
import { Scheduler } from "./scheduler";
import { SchedulerStore } from "./store";

let tmpDir: string;
let store: SchedulerStore;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "continue-scheduler-"));
  store = new SchedulerStore(path.join(tmpDir, "scheduler.json"));
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("cron parser", () => {
  it("every minute fires at the next minute", () => {
    const next = nextCronRun("* * * * *", new Date(2026, 0, 5, 10, 30, 45));
    expect(next).toEqual(new Date(2026, 0, 5, 10, 31, 0));
  });

  it("steps, ranges, lists and names", () => {
    expect(
      nextCronRun("*/15 9-17 * * MON-FRI", new Date(2026, 0, 5, 9, 7)),
    ).toEqual(new Date(2026, 0, 5, 9, 15)); // 2026-01-05 is a Monday
    expect(nextCronRun("0 0 1 JAN *", new Date(2026, 5, 1))).toEqual(
      new Date(2027, 0, 1, 0, 0),
    );
    expect(nextCronRun("30 8 * * 0", new Date(2026, 0, 5))).toEqual(
      new Date(2026, 0, 11, 8, 30),
    ); // Sunday, 0 == 7
    expect(nextCronRun("30 8 * * 7", new Date(2026, 0, 5))).toEqual(
      new Date(2026, 0, 11, 8, 30),
    );
  });

  it("day-of-month / day-of-week OR semantics", () => {
    // 13th of month OR Friday: from Mon 2026-01-05, Friday 9th wins.
    expect(nextCronRun("0 0 13 * 5", new Date(2026, 0, 5))).toEqual(
      new Date(2026, 0, 9, 0, 0),
    );
  });

  it("leap day and impossible dates", () => {
    expect(nextCronRun("0 0 29 2 *", new Date(2027, 0, 1))).toEqual(
      new Date(2028, 1, 29, 0, 0),
    );
    expect(nextCronRun("0 0 30 2 *", new Date(2026, 0, 1))).toBeNull();
  });

  it("rejects invalid expressions", () => {
    for (const bad of [
      "",
      "* * * *",
      "61 * * * *",
      "* 24 * * *",
      "*/0 * * * *",
      "a b c d e",
      "5-1 * * * *",
      "* * * * FUNDAY",
    ]) {
      expect(isValidCron(bad), bad).toBe(false);
      expect(() => parseCron(bad)).toThrow();
    }
    expect(describeCron("* * * * *")).toBe("Every minute");
  });
});

describe("store defaults and persistence", () => {
  it("scheduler and new schedules are off by default", () => {
    expect(store.isEnabled()).toBe(false);
    const schedule = store.createSchedule({
      name: "hi",
      cron: "* * * * *",
      prompt: "hello",
    });
    expect(schedule.enabled).toBe(false);
    expect(schedule.nextRunAt).toBeUndefined();
    expect(schedule.missedRunPolicy).toBe("skip");
  });

  it("persists across instances and audit-logs mutations", () => {
    const schedule = store.createSchedule({
      name: "hi",
      cron: "0 9 * * *",
      prompt: "hello",
      enabled: true,
    });
    store.setEnabled(true);
    const reopened = new SchedulerStore(path.join(tmpDir, "scheduler.json"));
    expect(reopened.isEnabled()).toBe(true);
    expect(reopened.getSchedule(schedule.id)?.name).toBe("hi");
    const events = reopened.getState().audit.map((a) => a.event);
    expect(events).toContain("schedule-created");
    expect(events).toContain("scheduler-enabled");
  });

  it("requires exactly one of prompt / recipePath", () => {
    expect(() =>
      store.createSchedule({ name: "x", cron: "* * * * *" }),
    ).toThrow(/prompt or a recipe/);
    expect(() =>
      store.createSchedule({
        name: "x",
        cron: "* * * * *",
        prompt: "p",
        recipePath: "/tmp/r.yaml",
      }),
    ).toThrow(/not both/);
    expect(() =>
      store.createSchedule({ name: "x", cron: "nope", prompt: "p" }),
    ).toThrow();
  });
});

describe("recipe prompt resolution (no PR-E dependency)", () => {
  it("reads yaml block prompt, json, and markdown files", () => {
    const yaml = path.join(tmpDir, "r.yaml");
    fs.writeFileSync(
      yaml,
      "name: demo\nprompt: |\n  Summarize {{topic}}\n  briefly.\n",
    );
    expect(readRecipePrompt(yaml)).toBe("Summarize {{topic}}\nbriefly.");
    expect(
      resolvePrompt({ recipePath: yaml, params: { topic: "git log" } }),
    ).toBe("Summarize git log\nbriefly.");

    const json = path.join(tmpDir, "r.json");
    fs.writeFileSync(json, JSON.stringify({ instructions: "Do it" }));
    expect(readRecipePrompt(json)).toBe("Do it");

    const md = path.join(tmpDir, "r.md");
    fs.writeFileSync(md, "  Plain prompt  \n");
    expect(readRecipePrompt(md)).toBe("Plain prompt");
  });

  it("missing recipe file is a clear error, not a silent no-op", () => {
    expect(() =>
      resolvePrompt({ recipePath: path.join(tmpDir, "missing.yaml") }),
    ).toThrow(/not readable/);
  });
});

describe("scheduler firing", () => {
  it("every-minute schedule runs and records history + output", async () => {
    store.setEnabled(true);
    const schedule = store.createSchedule({
      name: "minutely",
      cron: "* * * * *",
      prompt: "ping",
      enabled: true,
    });
    const scheduler = new Scheduler(store, createMockExecutor());
    const due = new Date(schedule.nextRunAt as string);
    const fired = await scheduler.tick(due);
    expect(fired).toHaveLength(1);
    expect(fired[0].status).toBe("succeeded");
    expect(fired[0].output).toBe("MOCK: ping");
    expect(fired[0].exitCode).toBe(0);
    const history = store.listRuns(10, schedule.id);
    expect(history[0].output).toBe("MOCK: ping");
    // Next slot advanced exactly one minute.
    expect(store.getSchedule(schedule.id)?.nextRunAt).toBe(
      new Date(due.getTime() + 60_000).toISOString(),
    );
  });

  it("does not fire while globally off or schedule disabled", async () => {
    const schedule = store.createSchedule({
      name: "off",
      cron: "* * * * *",
      prompt: "ping",
      enabled: true,
    });
    const scheduler = new Scheduler(store, createMockExecutor());
    expect(await scheduler.tick(new Date())).toEqual([]);
    store.setEnabled(true);
    store.updateSchedule(schedule.id, { enabled: false });
    expect(
      await scheduler.tick(new Date(Date.now() + 3_600_000)),
    ).toEqual([]);
    expect(store.listRuns()).toEqual([]);
  });

  it("missed-run skip policy audit-logs and advances without running", async () => {
    store.setEnabled(true);
    const schedule = store.createSchedule({
      name: "missed",
      cron: "0 9 * * *",
      prompt: "ping",
      enabled: true,
      missedRunPolicy: "skip",
    });
    // Simulate downtime: next run is in the past.
    const raw = JSON.parse(
      fs.readFileSync(path.join(tmpDir, "scheduler.json"), "utf8"),
    );
    raw.schedules[0].nextRunAt = new Date(Date.now() - 3_600_000).toISOString();
    fs.writeFileSync(path.join(tmpDir, "scheduler.json"), JSON.stringify(raw));
    store.reload();

    const scheduler = new Scheduler(store, createMockExecutor());
    await scheduler.start(new Date());
    scheduler.stop();
    expect(store.listRuns(10, schedule.id)).toEqual([]);
    expect(
      store.getState().audit.some((a) => a.event === "missed-run-skipped"),
    ).toBe(true);
    expect(
      new Date(store.getSchedule(schedule.id)?.nextRunAt as string).getTime(),
    ).toBeGreaterThan(Date.now());
  });

  it("missed-run run-once policy executes exactly once on start", async () => {
    store.setEnabled(true);
    const schedule = store.createSchedule({
      name: "catch-up",
      cron: "0 9 * * *",
      prompt: "ping",
      enabled: true,
      missedRunPolicy: "run-once",
    });
    const raw = JSON.parse(
      fs.readFileSync(path.join(tmpDir, "scheduler.json"), "utf8"),
    );
    raw.schedules[0].nextRunAt = new Date(Date.now() - 86_400_000).toISOString();
    fs.writeFileSync(path.join(tmpDir, "scheduler.json"), JSON.stringify(raw));
    store.reload();

    const scheduler = new Scheduler(store, createMockExecutor());
    await scheduler.start(new Date());
    scheduler.stop();
    const runs = store.listRuns(10, schedule.id);
    expect(runs).toHaveLength(1);
    expect(runs[0].trigger).toBe("missed");
    expect(runs[0].status).toBe("succeeded");
  });

  it("recipe-file schedule runs the recipe prompt", async () => {
    const recipe = path.join(tmpDir, "recipe.yaml");
    fs.writeFileSync(recipe, "prompt: From recipe {{x}}\n");
    store.setEnabled(true);
    store.createSchedule({
      name: "recipe",
      cron: "* * * * *",
      recipePath: recipe,
      params: { x: "42" },
      enabled: true,
    });
    const scheduler = new Scheduler(store, createMockExecutor());
    const fired = await scheduler.tick(new Date(Date.now() + 120_000));
    expect(fired[0].output).toBe("MOCK: From recipe 42");
  });
});

describe("headless CLI", () => {
  const deps = () => ({ store, executor: createMockExecutor() });

  it("run --prompt --json returns exit 0 and JSON output", async () => {
    const result = await runSchedulerCli(
      ["run", "--prompt", "hello", "--json"],
      deps(),
    );
    expect(result.exitCode).toBe(0);
    const parsed = JSON.parse(result.stdout);
    expect(parsed.status).toBe("succeeded");
    expect(parsed.output).toBe("MOCK: hello");
    expect(store.listRuns()[0].trigger).toBe("cli");
  });

  it("run --recipe works; missing recipe exits 1", async () => {
    const recipe = path.join(tmpDir, "r.md");
    fs.writeFileSync(recipe, "Recipe prompt");
    const okResult = await runSchedulerCli(
      ["run", "--recipe", recipe],
      deps(),
    );
    expect(okResult.exitCode).toBe(0);
    expect(okResult.stdout).toBe("MOCK: Recipe prompt");

    const bad = await runSchedulerCli(
      ["run", "--recipe", path.join(tmpDir, "nope.yaml"), "--json"],
      deps(),
    );
    expect(bad.exitCode).toBe(1);
    expect(JSON.parse(bad.stdout).status).toBe("failed");
  });

  it("usage errors exit 2", async () => {
    expect((await runSchedulerCli(["run"], deps())).exitCode).toBe(2);
    expect(
      (
        await runSchedulerCli(
          ["run", "--prompt", "a", "--recipe", "b"],
          deps(),
        )
      ).exitCode,
    ).toBe(2);
    expect((await runSchedulerCli(["bogus"], deps())).exitCode).toBe(2);
  });

  it("schedule add/list/on/history round-trip", async () => {
    const add = await runSchedulerCli(
      [
        "schedule",
        "add",
        "--name",
        "minutely",
        "--cron",
        "* * * * *",
        "--prompt",
        "ping",
        "--enable",
        "--json",
      ],
      deps(),
    );
    expect(add.exitCode).toBe(0);
    const schedule = JSON.parse(add.stdout);
    expect(schedule.enabled).toBe(true);

    const list = await runSchedulerCli(["schedule", "list"], deps());
    expect(list.stdout).toContain("OFF (default)");
    expect(list.stdout).toContain("Every minute");

    expect(
      (await runSchedulerCli(["schedule", "on"], deps())).exitCode,
    ).toBe(0);
    const runNow = await runSchedulerCli(
      ["schedule", "run-now", schedule.id, "--json"],
      deps(),
    );
    expect(JSON.parse(runNow.stdout).output).toBe("MOCK: ping");

    const history = await runSchedulerCli(
      ["schedule", "history", "--json"],
      deps(),
    );
    expect(JSON.parse(history.stdout)).toHaveLength(1);
  });
});
