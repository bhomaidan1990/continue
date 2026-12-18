import { execFileSync } from "node:child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { describe, expect, it, vi } from "vitest";

import type { ChatMessage, SubagentEvent } from "../..";
import {
  activeSubagentTreeCount,
  cancelSubagentTrees,
  delegateImpl as startDelegation,
  getActiveSubagentIds,
  mergeToolCallDeltas,
  parseSubagentTasks,
  requestApproval,
  runWithParallelCap,
  selectSubagentTools,
  worktreeIde,
} from "./delegate";
import { workerResultSchema } from "@continuedev/shared/fleet/result";
import { fleetService } from "../../fleet/fleetService";
import { delegateStatusImpl } from "./delegateStatus";
import { SubagentCardStore } from "./subagentCardStore";

const delegateImpl = (args: any, extras: any) =>
  startDelegation({ ...args, wait: true }, extras);

function fakeTool(name: string, readonly: boolean, policy: string) {
  return {
    type: "function",
    displayTitle: name,
    readonly,
    group: "Built-In",
    defaultToolPolicy: policy,
    function: { name, parameters: { type: "object", properties: {} } },
  } as any;
}

const configTools = [
  fakeTool("read_file", true, "allowedWithoutPermission"),
  fakeTool("create_new_file", false, "allowedWithPermission"),
  fakeTool("run_terminal_command", false, "allowedWithPermission"),
  fakeTool("delegate", false, "allowedWithPermission"),
  fakeTool("edit_existing_file", false, "allowedWithPermission"),
  fakeTool("call_mcp_tool", false, "allowedWithoutPermission"),
];

/**
 * Mock model: on first turn it emits the tool call named in the prompt
 * (`tool:<name>`), after seeing a tool result it reports it. Tracks peak
 * concurrency so parallel-cap behaviour is observable.
 */
function mockLlm(title = "mock-model") {
  const state = { active: 0, peak: 0, calls: 0 };
  const llm = {
    title,
    model: title,
    uniqueId: title,
    async *streamChat(messages: any[]) {
      state.calls++;
      state.active++;
      state.peak = Math.max(state.peak, state.active);
      await new Promise((r) => setTimeout(r, 20));
      state.active--;
      if (messages[0].content.includes("reviewer")) {
        yield { role: "assistant", content: "PASS" };
        return;
      }
      if (messages[0].content.includes("Convert the reviewed report")) {
        const { task, report } = JSON.parse(messages[1].content);
        const repairs = messages.filter((m) => m.role === "assistant").length;
        const invalid =
          task.includes("neverjson") || (task.includes("badjson") && !repairs);
        yield {
          role: "assistant",
          content: invalid
            ? '{"status":"completed"'
            : JSON.stringify({
                status: task.includes("blocked") ? "blocked" : "completed",
                summary: report,
                findings: [
                  { claim: report, evidence: ["README.md", "invented.ts"] },
                ],
                blockers: task.includes("blocked") ? ["Need access"] : [],
                requiredActions: [],
                confidence: 0.8,
              }) + (task.includes("eot") ? "<|eot|>" : ""),
        };
        return;
      }
      const toolResult = messages.find((m) => m.role === "tool");
      if (toolResult) {
        yield {
          role: "assistant",
          content: `report based on: ${toolResult.content}`,
        };
        return;
      }
      const prompt = messages[messages.length - 1].content as string;
      const match = prompt.match(/tool:(\w+)/);
      if (match) {
        const name = match[1];
        yield {
          role: "assistant",
          content: "",
          toolCalls: [
            {
              id: `call-${name}-${Math.random()}`,
              type: "function",
              function: {
                name,
                arguments:
                  name === "create_new_file"
                    ? JSON.stringify({
                        filepath: "subagent-out.txt",
                        contents: "hello",
                      })
                    : JSON.stringify({ filepath: "README.md" }),
              },
            },
          ],
        };
        return;
      }
      yield { role: "assistant", content: `done: ${prompt}` };
    },
  };
  return { llm: llm as any, state };
}

function makeExtras(overrides: any = {}) {
  const { llm, state } = mockLlm();
  const ide = {
    getWorkspaceDirs: vi.fn(async () => ["file:///workspace"]),
    fileExists: vi.fn(async () => false),
    writeFile: vi.fn(async () => {}),
    openFile: vi.fn(async () => {}),
    saveFile: vi.fn(async () => {}),
    readFile: vi.fn(async () => "file contents"),
  };
  const extras = {
    ide,
    llm,
    fetch: vi.fn(),
    tool: fakeTool("delegate", false, "allowedWithPermission"),
    toolCallId: "parent-1",
    subagentDepth: 0,
    // Fake inner-tool executor (Core injects the real callTool; using it
    // here would pull the native sqlite binding into this unit test).
    subagentToolExecutor: async (tool: any, call: any, innerExtras: any) => {
      const args = JSON.parse(call.function.arguments || "{}");
      if (tool.function.name === "create_new_file") {
        await innerExtras.ide.writeFile(
          `file:///workspace/${args.filepath}`,
          args.contents,
        );
        return {
          contextItems: [
            {
              name: args.filepath,
              description: "",
              content: "File created successfuly",
            },
          ],
        };
      }
      return {
        contextItems: [
          { name: "x", description: "", content: "file contents" },
        ],
      };
    },
    config: {
      tools: configTools,
      experimental: { enableSubagents: true, subagentMaxParallel: 3 },
      modelsByRole: { chat: [llm] },
      selectedModelByRole: { chat: llm },
    },
    ...overrides,
  };
  return { extras: extras as any, ide, state, llm };
}

describe("delegate subagents", () => {
  it("shares only the approved directory listing with each worker and reviewer", async () => {
    const approve = vi.fn(async ({ args }) => ({
      approved: args.dirPath !== "private/",
    }));
    const execute = vi.fn(async (_tool, call) => ({
      contextItems: [
        { content: `${JSON.parse(call.function.arguments).dirPath}index.ts` },
      ],
    }));
    const { extras, llm } = makeExtras({
      requestSubagentApproval: approve,
      subagentToolExecutor: execute,
    });
    extras.config.tools = [
      ...configTools,
      fakeTool("ls", true, "allowedWithPermission"),
    ];
    const stream = vi.spyOn(llm, "streamChat");
    const tasks = ["backend/", ".claude/", "private/"].map((directory) => ({
      title: directory,
      prompt: "Investigate",
      files: [directory],
      tools: ["ls"],
    }));
    const [item] = await delegateImpl({ tasks: JSON.stringify(tasks) }, extras);
    expect(approve).toHaveBeenCalledTimes(3);
    expect(execute).toHaveBeenCalledTimes(2);
    expect(stream).toHaveBeenCalledTimes(4);
    for (const directory of ["backend/", ".claude/"]) {
      expect(approve).toHaveBeenCalledWith(
        expect.objectContaining({
          toolName: "ls",
          args: { dirPath: directory, recursive: false },
        }),
      );
      expect(
        stream.mock.calls.filter(([messages]) =>
          JSON.stringify(messages).includes(`${directory}index.ts`),
        ),
      ).toHaveLength(2);
    }
    expect(item.content).toContain("2/3 folder reports");
    expect(item.content).toContain("denied ls");
    expect(item.content).not.toContain("private/index.ts");
    expect(parseSubagentTasks({ tasks: ["check"] })[0].prompt).toBe("check");
    expect(
      parseSubagentTasks({ prompt: "x", files: ["src/", "src/a.ts"] })[0],
    ).toMatchObject({
      files: ["src/a.ts"],
      directories: ["src/"],
    });
    for (const path of [
      "../",
      "nested/../",
      "/etc/",
      "C:\\outside\\",
      "a/../../outside/",
      "~/",
    ]) {
      expect(() => parseSubagentTasks({ prompt: "x", files: [path] })).toThrow(
        /workspace-relative/,
      );
    }
  });

  it("treats the workspace root as read-only context and default as the configured subagent model", async () => {
    const { extras, state } = makeExtras();
    const configured = mockLlm("configured");
    extras.config.modelsByRole.chat.push(configured.llm);
    extras.config.experimental.subagentModelTitle = configured.llm.title;
    extras.config.tools = [
      ...configTools,
      fakeTool("ls", true, "allowedWithoutPermission"),
    ];
    const execute = vi.fn(async (_tool, call) => ({
      contextItems: [
        {
          content:
            call.function.name === "ls"
              ? "package.json\nsrc/"
              : '{"scripts":{"test":"vitest run"}}',
        },
      ],
    }));
    const stream = vi.spyOn(configured.llm, "streamChat");
    extras.subagentToolExecutor = execute;
    const [item] = await delegateImpl(
      {
        tasks: [
          {
            prompt: "Summarize the project structure",
            files: ["."],
            model: "read-only",
          },
          {
            prompt: "Identify how to run the tests",
            files: ["./"],
            model: "default",
          },
        ],
      },
      extras,
    );
    expect(execute).toHaveBeenCalledTimes(3);
    expect(
      stream.mock.calls.filter(([messages]) =>
        JSON.stringify(messages).includes("vitest run"),
      ),
    ).toHaveLength(2);
    expect(execute.mock.calls[2][1].function).toEqual({
      name: "read_file",
      arguments: JSON.stringify({ filepath: "package.json" }),
    });
    expect(item.content).toContain("2/2");
    expect(item.content).toContain("package.json");
    expect(item.content).toContain("vitest run");
    expect(configured.state.peak).toBe(2);
  });

  it("returns findings to the owner and rechecks the revised draft in isolation", async () => {
    const events: SubagentEvent[] = [];
    const turns: any[][] = [];
    const { extras } = makeExtras({
      sessionId: "s1",
      onSubagentEvent: (event: any) => events.push(event),
    });
    extras.llm.streamChat = async function* (messages: any[]) {
      turns.push([...messages]);
      const content = [
        "The answer is 5",
        "REVISE: Recalculate the sum",
        "The answer is 4",
        "PASS",
      ][turns.length - 1];
      yield { role: "assistant", content };
    };
    const [item] = await delegateImpl({ prompt: "Compute 2+2" }, extras);
    expect(turns).toHaveLength(4);
    expect(turns[1][0].content).toContain("reviewer");
    expect(turns[1][1].content).toContain("The answer is 5");
    expect(turns[2].slice(0, 2)).toEqual(turns[0]);
    expect(turns[2][2].content).toBe("The answer is 5");
    expect(turns[2][3].content).toContain("Recalculate the sum");
    expect(turns[3][1].content).toContain("The answer is 4");
    expect(JSON.stringify(turns[3])).not.toContain("The answer is 5");
    const owner = events.find((e) => e.role === "worker")!;
    const finding = events.find((e) => e.phase === "findings")!;
    expect(finding).toMatchObject({
      role: "reviewer",
      ownerId: owner.subagentId,
      message: expect.stringContaining("Recalculate the sum"),
    });
    expect(finding.subagentId).not.toBe(owner.subagentId);
    expect(events.find((e) => e.phase === "revision")).toMatchObject({
      subagentId: owner.subagentId,
      revision: 1,
    });
    expect(events.every((e) => e.sessionId === "s1")).toBe(true);
    expect(events.at(-1)).toMatchObject({
      role: "lead",
      phase: "synthesis",
      status: "done",
    });
    expect(item.content).toContain("The answer is 4");
    expect(item.content).not.toContain("The answer is 5");
    expect(item.content).toContain("human Review");
  });

  it("keeps overlapping owners serialized through recheck while independent work starts", async () => {
    const events: SubagentEvent[] = [];
    const { extras } = makeExtras({
      onSubagentEvent: (event: SubagentEvent) => events.push(event),
    });
    extras.config.experimental.subagentMaxParallel = 2;
    const gate = Promise.withResolvers<void>();
    const started: string[] = [];
    extras.llm.streamChat = async function* (messages: any[]) {
      const prompt = messages[1].content;
      if (messages[0].content.includes("reviewer")) {
        const { draft } = JSON.parse(prompt);
        yield {
          role: "assistant",
          content: draft === "2+2=5" ? "REVISE: Check arithmetic" : "PASS",
        };
      } else if (messages.length > 2) {
        yield { role: "assistant", content: "2+2=4" };
      } else {
        started.push(prompt.split("\n")[0]);
        await gate.promise;
        yield {
          role: "assistant",
          content: prompt.startsWith("first") ? "2+2=5" : "ok",
        };
      }
    };
    const pending = delegateImpl(
      {
        tasks: [
          { title: "A", prompt: "first", files: ["lib/../src/a.ts"] },
          { title: "B", prompt: "second", files: [".\\src\\a.ts"] },
          { title: "C", prompt: "third", files: ["src/b.ts"] },
        ],
      },
      extras,
    );
    await vi.waitFor(() => expect(started).toEqual(["first", "third"]));
    gate.resolve();
    const [item] = await pending;
    const rechecked = events.findIndex(
      (e) => e.title === "Review: A" && e.status === "done" && e.revision === 1,
    );
    expect(rechecked).toBeGreaterThan(0);
    expect(
      events.findIndex((e) => e.title === "B" && e.status === "running"),
    ).toBeGreaterThan(rechecked);
    expect(
      events
        .filter((e) => e.phase === "revision")
        .every((e) => e.title === "A"),
    ).toBe(true);
    expect(item.content).toContain("3/3");
    expect(item.content).toContain("2+2=4");
    expect(item.content).not.toContain("2+2=5");
    expect(() =>
      parseSubagentTasks({ prompt: "x", files: ["../outside"] }),
    ).toThrow(/workspace-relative/);
  });

  it("escalates unresolved findings after one revision without returning the rejected draft", async () => {
    const events: SubagentEvent[] = [];
    const { extras } = makeExtras({
      onSubagentEvent: (event: SubagentEvent) => events.push(event),
    });
    let calls = 0;
    extras.llm.streamChat = async function* (messages: any[]) {
      calls++;
      yield {
        role: "assistant",
        content: messages[0].content.includes("reviewer")
          ? "REVISE: missing proof"
          : "rejected draft",
      };
    };
    const [item] = await delegateImpl({ prompt: "calculate" }, extras);
    expect(calls).toBe(4);
    expect(item.content).toContain("Unresolved after revision: missing proof");
    expect(item.content).not.toContain("rejected draft");
    expect(events.at(-1)).toMatchObject({
      role: "lead",
      phase: "escalation",
      status: "error",
    });
    expect(events.some((e) => e.status === "done")).toBe(false);
  });

  it("rejects ambiguous verdicts and ignores hidden reasoning", async () => {
    const { extras } = makeExtras();
    extras.llm.streamChat = async function* (messages: any[]) {
      yield { role: "thinking", content: "PASS" };
      yield {
        role: "assistant",
        content: messages[0].content.includes("reviewer")
          ? "PASS with caveats"
          : "draft",
      };
    };
    const [item] = await delegateImpl({ prompt: "check" }, extras);
    expect(item.content).toContain("Invalid review verdict");
    expect(item.content).not.toContain("draft");
  });

  it("restricts reviewer tools independently and cannot execute a fabricated shell call", async () => {
    const { extras } = makeExtras({ subagentToolExecutor: vi.fn() });
    extras.config.tools = [
      ...configTools,
      fakeTool("search_web", true, "allowedWithPermission"),
      fakeTool("fetch_url_content", true, "allowedWithPermission"),
      fakeTool("codebase", true, "allowedWithoutPermission"),
    ];
    const offered: string[][] = [];
    extras.llm.streamChat = async function* (
      messages: any[],
      signal: AbortSignal,
      options: any,
    ) {
      offered.push(options.tools.map((tool: any) => tool.function.name));
      if (messages[0].content.includes("reviewer")) {
        yield {
          role: "assistant",
          content: "PASS",
          toolCalls: [
            {
              id: "bad",
              function: { name: "run_terminal_command", arguments: "{}" },
            },
          ],
        };
      } else {
        yield { role: "assistant", content: "draft" };
      }
    };
    const [item] = await delegateImpl(
      {
        prompt: "check",
        tools: ["read_file", "search_web", "fetch_url_content", "codebase"],
      },
      extras,
    );
    expect(offered).toEqual([["read_file"], ["read_file"]]);
    expect(item.content).toContain(
      'not available to reviewers with profile "reviewer"',
    );
    expect(extras.subagentToolExecutor).not.toHaveBeenCalled();
  });

  it("fails unsupported tool models and exhausted steps before review", async () => {
    const { extras, state } = makeExtras();
    extras.llm.capabilities = { tools: false };
    const [unsupported] = await delegateImpl({ prompt: "x" }, extras);
    expect(unsupported.content).toContain("does not support tools");
    expect(state.calls).toBe(0);
    extras.llm.capabilities.tools = true;
    const [exhausted] = await delegateImpl(
      { prompt: "tool:read_file", maxSteps: 1 },
      extras,
    );
    expect(exhausted.content).toContain("exhausted the step limit (1)");
    expect(state.calls).toBe(1);
  });

  it("fails closed when the parent's approval channel fails", async () => {
    const { extras } = makeExtras({
      requestSubagentApproval: vi
        .fn()
        .mockRejectedValue(new Error("disconnected")),
      subagentToolExecutor: vi.fn(),
    });
    const [item] = await delegateImpl({ prompt: "tool:read_file" }, extras);
    expect(item.content).toContain("denied fail-closed");
    expect(extras.subagentToolExecutor).not.toHaveBeenCalled();
  });

  it("checks fresh reviewer evidence through the parent's approval policy", async () => {
    const events: SubagentEvent[] = [];
    const approve = vi.fn(async () => ({ approved: true }));
    const { extras } = makeExtras({
      onSubagentEvent: (event: SubagentEvent) => events.push(event),
      requestSubagentApproval: approve,
    });
    extras.llm.streamChat = async function* (messages: any[]) {
      if (!messages[0].content.includes("reviewer")) {
        yield { role: "assistant", content: "file contents" };
      } else if (messages.at(-1).role === "tool") {
        yield {
          role: "assistant",
          content:
            messages.at(-1).content === "file contents"
              ? "PASS"
              : "REVISE: wrong contents",
        };
      } else {
        yield {
          role: "assistant",
          content: "",
          toolCalls: [
            {
              id: "check",
              function: {
                name: "read_file",
                arguments: '{"filepath":"README.md"}',
              },
            },
          ],
        };
      }
    };
    const [item] = await delegateImpl({ prompt: "quote README" }, extras);
    const reviewer = events.find((e) => e.role === "reviewer")!;
    expect(approve).toHaveBeenCalledWith(
      expect.objectContaining({
        subagentId: reviewer.subagentId,
        toolName: "read_file",
      }),
    );
    expect(
      events.filter((e) => e.role === "reviewer").map((e) => e.status),
    ).toEqual(["queued", "running", "awaiting_approval", "tool_call", "done"]);
    expect(item.content).toContain("1/1");
  });

  it("is disabled by default (manual enable required)", async () => {
    const { extras } = makeExtras();
    extras.config.experimental = {};
    await expect(delegateImpl({ prompt: "hi" }, extras)).rejects.toThrow(
      /disabled/,
    );
  });

  it("enforces depth limit 1", async () => {
    const { extras } = makeExtras({ subagentDepth: 1 });
    await expect(delegateImpl({ prompt: "hi" }, extras)).rejects.toThrow(
      /depth limit/,
    );
  });

  it("runs 2 subagents in parallel and returns both reports", async () => {
    const events: any[] = [];
    const { extras, state } = makeExtras({
      onSubagentEvent: (e: any) => events.push(e),
    });
    const [item] = await delegateImpl(
      {
        tasks: [
          { title: "A", prompt: "investigate alpha" },
          { title: "B", prompt: "investigate beta" },
        ],
      },
      extras,
    );
    expect(item.content).toContain("## A");
    expect(item.content).toContain("done: investigate alpha");
    expect(item.content).toContain("done: investigate beta");
    expect(state.peak).toBe(2);
    expect(events.filter((e) => e.status === "done")).toHaveLength(5);
    expect(events.filter((e) => e.status === "queued")).toHaveLength(4);
  });

  it("respects the parallel cap", async () => {
    let active = 0;
    let peak = 0;
    const results = await runWithParallelCap(
      Array(5).fill({ prompt: "hi" }),
      2,
      async (i) => {
        active++;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 10));
        active--;
        return i;
      },
    );
    expect(results).toEqual([0, 1, 2, 3, 4]);
    expect(peak).toBe(2);
  });

  it("escalates denied reads without invoking the tool", async () => {
    const approvals: any[] = [];
    const { extras } = makeExtras({
      sessionId: "s1",
      subagentToolExecutor: vi.fn(),
      requestSubagentApproval: async (req: any) => {
        approvals.push(req);
        return { approved: false, reason: "user rejected" };
      },
    });
    const [item] = await delegateImpl(
      { prompt: "tool:read_file please" },
      extras,
    );
    expect(approvals).toHaveLength(1);
    expect(approvals[0]).toMatchObject({
      toolName: "read_file",
      sessionId: "s1",
    });
    expect(extras.subagentToolExecutor).not.toHaveBeenCalled();
    expect(item.content).toContain("denied read_file");
    expect(item.content).toContain("Escalate");
  });

  it("blocks writes and shell even with an approving parent", async () => {
    const { extras, ide } = makeExtras({
      requestSubagentApproval: vi.fn(async () => ({ approved: true })),
      subagentToolExecutor: vi.fn(),
    });
    const [item] = await delegateImpl(
      {
        tasks: ["create_new_file", "run_terminal_command"].map((name) => ({
          prompt: `tool:${name}`,
          tools: [name],
        })),
      },
      extras,
    );
    expect(extras.requestSubagentApproval).not.toHaveBeenCalled();
    expect(extras.subagentToolExecutor).not.toHaveBeenCalled();
    expect(ide.writeFile).not.toHaveBeenCalled();
    expect(item.content).toContain("0/2");
    expect(item.content).toContain(
      'not available to workers with profile "researcher"',
    );
  });

  it("fails closed for writes when no approval channel exists", async () => {
    const { extras, ide } = makeExtras();
    const [item] = await delegateImpl(
      { prompt: "tool:create_new_file please" },
      extras,
    );
    expect(ide.writeFile).not.toHaveBeenCalled();
    expect(item.content).toContain("not available");
  });

  it("tool subset never includes delegate/client-edit/MCP tools", () => {
    const names = selectSubagentTools(configTools, [
      "read_file",
      "delegate",
      "edit_existing_file",
      "call_mcp_tool",
    ]).map((t) => t.function.name);
    expect(names).toEqual(["read_file"]);
    const defaults = selectSubagentTools(configTools).map(
      (t) => t.function.name,
    );
    expect(defaults).not.toContain("delegate");
    expect(defaults).toEqual(["read_file"]);
    expect(
      selectSubagentTools(
        [
          { ...configTools[0], uri: "https://example.invalid/" },
          fakeTool("run_terminal_command", true, "allowedWithoutPermission"),
        ],
        ["read_file", "run_terminal_command"],
      ),
    ).toEqual([]);
  });

  it("selects a per-task model and errors on unknown models per-task", async () => {
    const { extras } = makeExtras();
    const other = mockLlm("other-model").llm;
    extras.config.modelsByRole.chat.push(other);
    const [item] = await delegateImpl(
      {
        tasks: [
          { title: "ok", prompt: "hello", model: "other-model" },
          { title: "bad", prompt: "hello", model: "nope" },
        ],
      },
      extras,
    );
    expect(item.content).toContain("## ok (other-model, done");
    expect(item.content).toContain("## bad (nope, error");
    expect(item.content).toContain("not a configured chat model");
  });

  it("parses tasks and merges streamed tool-call deltas", () => {
    expect(parseSubagentTasks({ prompt: "x" })).toHaveLength(1);
    expect(() => parseSubagentTasks({})).toThrow(/requires/);
    const calls = mergeToolCallDeltas([], [
      {
        id: "1",
        type: "function",
        function: { name: "read_", arguments: '{"file' },
      },
      { function: { name: "file", arguments: 'path":"a"}' } },
    ] as any);
    expect(calls[0].function.name).toBe("read_file");
    expect(JSON.parse(calls[0].function.arguments)).toEqual({
      filepath: "a",
    });
  });
});

describe("delegate cancellation (parent Stop)", () => {
  it("rejects non-Agent calls and registers Stop before loading config", async () => {
    const { Core } = await import("../../core");
    const { extras, state } = makeExtras();
    const loading = Promise.withResolvers<{ config: typeof extras.config }>();
    const loadConfig = vi.fn(() => loading.promise);
    const core = Object.assign(Object.create(Core.prototype), {
      configHandler: { loadConfig },
      messenger: { send: vi.fn() },
    });
    const call = {
      id: "pending",
      type: "function",
      function: { name: "delegate", arguments: '{"prompt":"late"}' },
    };
    for (const mode of ["chat", "plan", "background", undefined]) {
      await expect(core.handleToolCall(call, "s1", mode)).rejects.toThrow(
        /Agent mode/,
      );
    }
    await expect(core.handleToolCall(call, undefined, "agent")).rejects.toThrow(
      /Agent mode/,
    );
    expect(loadConfig).not.toHaveBeenCalled();
    const pending = core.handleToolCall(call, "s1", "agent");
    expect(loadConfig).toHaveBeenCalledOnce();
    expect(cancelSubagentTrees({ sessionId: "other" })).toBe(0);
    expect(cancelSubagentTrees({ sessionId: "s1" })).toBe(1);
    await expect(pending).rejects.toThrow(/cancelled/);
    loading.resolve({ config: extras.config });
    await loading.promise;
    expect(state.calls).toBe(0);
    expect(core.messenger.send).not.toHaveBeenCalled();
    expect(activeSubagentTreeCount()).toBe(0);
  }, 30000);

  it("shares the cap and file ownership across calls and scopes queued Stop to its session", async () => {
    const { extras } = makeExtras();
    extras.config.experimental.subagentMaxParallel = 1;
    const gate = Promise.withResolvers<void>();
    const started: string[] = [];
    extras.llm.streamChat = async function* (messages: any[]) {
      if (messages[0].content.includes("reviewer")) {
        started.push("review");
        await gate.promise;
        yield { role: "assistant", content: "PASS" };
      } else {
        started.push(messages[1].content.split("\n")[0]);
        yield { role: "assistant", content: "answer" };
      }
    };
    const run = (sessionId: string, file: string) =>
      delegateImpl(
        { prompt: sessionId, files: [file] },
        { ...extras, sessionId },
      );
    const first = run("first", "src/a.ts");
    const skipped = run("skipped", "src/b.ts");
    const last = run("last", "./src/a.ts");
    await vi.waitFor(() => expect(started).toEqual(["first", "review"]));
    expect(
      cancelSubagentTrees({
        sessionId: "skipped",
        parentToolCallId: "parent-1",
      }),
    ).toBe(1);
    expect((await skipped)[0].content).toContain("cancelled");
    expect(started).toEqual(["first", "review"]);
    gate.resolve();
    const results = await Promise.all([first, last]);
    expect(results.every(([item]) => item.content.includes("1/1"))).toBe(true);
    expect(started).toEqual(["first", "review", "last", "review"]);
    expect(activeSubagentTreeCount()).toBe(0);
  });

  it("cancels a hanging reviewer and restores interrupted review as inert history", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "review-cards-"));
    const filepath = path.join(dir, "cards.json");
    const store = new SubagentCardStore(filepath);
    const { extras } = makeExtras({ subagentCardSink: store, sessionId: "s1" });
    const entered = Promise.withResolvers<void>();
    extras.llm.streamChat = async function* (messages: any[]) {
      if (messages[0].content.includes("reviewer")) {
        entered.resolve();
        await new Promise(() => {});
      }
      yield { role: "assistant", content: "unverified draft" };
    };
    const pending = delegateImpl({ prompt: "check" }, extras);
    try {
      await entered.promise;
      const live = store.restore({ liveIds: getActiveSubagentIds() });
      const worker = live.find((c) => c.role === "worker")!;
      expect(live.find((c) => c.role === "reviewer")).toMatchObject({
        ownerId: worker.id,
        phase: "review",
        status: "running",
        sessionId: "s1",
      });
      const restored = new SubagentCardStore(filepath).restore();
      expect(restored.every((c) => c.status === "cancelled")).toBe(true);
      expect(cancelSubagentTrees({ parentToolCallId: "parent-1" })).toBe(1);
      const [item] = await pending;
      expect(item.content).toContain("cancelled");
      expect(item.content).not.toContain("unverified draft");
      expect(activeSubagentTreeCount()).toBe(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("times out across draft, review and revision without resetting the deadline", async () => {
    vi.useFakeTimers();
    try {
      const events: SubagentEvent[] = [];
      const { extras } = makeExtras({
        onSubagentEvent: (e: SubagentEvent) => events.push(e),
      });
      extras.llm.streamChat = async function* (messages: any[]) {
        await new Promise((resolve) => setTimeout(resolve, 12000));
        yield {
          role: "assistant",
          content: messages[0].content.includes("reviewer")
            ? "REVISE: recalculate"
            : "wrong",
        };
      };
      const pending = delegateImpl(
        { prompt: "check", timeoutSeconds: 30 },
        extras,
      );
      await vi.advanceTimersByTimeAsync(30000);
      const [item] = await pending;
      expect(item.content).toContain("timed out after 30s");
      expect(events.some((e) => e.phase === "revision")).toBe(true);
      expect(events.filter((e) => e.status === "error")).toHaveLength(3);
      expect(activeSubagentTreeCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  /** Model whose stream hangs forever and ignores the abort signal. */
  function hangingExtras(overrides: any = {}) {
    const { extras } = makeExtras(overrides);
    const seen: string[] = [];
    extras.llm = {
      title: "hanging",
      model: "hanging",
      uniqueId: "hanging",
      async *streamChat(messages: any[]) {
        seen.push(messages[messages.length - 1].content);
        await new Promise(() => {}); // never yields, ignores signal
        yield { role: "assistant", content: "unreachable" };
      },
    };
    extras.config.modelsByRole.chat = [extras.llm];
    return { extras, seen };
  }

  it("parent abortSignal cancels a hanging child stream and cleans the tree", async () => {
    const events: any[] = [];
    const controller = new AbortController();
    const { extras } = hangingExtras({
      abortSignal: controller.signal,
      onSubagentEvent: (e: any) => events.push(e),
    });
    const pending = delegateImpl({ prompt: "hang please" }, extras);
    await new Promise((r) => setTimeout(r, 30));
    expect(activeSubagentTreeCount()).toBe(1);
    controller.abort();
    const [item] = await pending;
    expect(item.content).toContain("cancelled");
    expect(item.content).toContain("cancelled by parent Stop");
    expect(events.filter((e) => e.status === "cancelled")).toHaveLength(2);
    expect(events.some((e) => e.status === "done")).toBe(false);
    expect(activeSubagentTreeCount()).toBe(0);
  });

  it("cancelSubagentTrees during a pending approval denies fail-closed; late approval never executes", async () => {
    const events: any[] = [];
    let resolveApproval: (v: any) => void = () => {};
    const { extras } = makeExtras({
      onSubagentEvent: (e: any) => events.push(e),
      subagentToolExecutor: vi.fn(),
      requestSubagentApproval: () =>
        new Promise((resolve) => {
          resolveApproval = resolve;
        }),
    });
    const pending = delegateImpl({ prompt: "tool:read_file please" }, extras);
    await new Promise((r) => setTimeout(r, 60));
    expect(events.some((e) => e.status === "awaiting_approval")).toBe(true);
    expect(cancelSubagentTrees()).toBe(1);
    // User clicks Approve after Stop: must be discarded.
    resolveApproval({ approved: true });
    const [item] = await pending;
    expect(extras.subagentToolExecutor).not.toHaveBeenCalled();
    expect(item.content).toContain("cancelled");
    expect(activeSubagentTreeCount()).toBe(0);
    // Cancelling again is a no-op, not an error.
    expect(cancelSubagentTrees()).toBe(0);
  });

  it("queued children never start after Stop (parallel cap 1)", async () => {
    const { extras, seen } = hangingExtras();
    extras.config.experimental.subagentMaxParallel = 1;
    const pending = delegateImpl(
      {
        tasks: [
          { title: "first", prompt: "first task" },
          { title: "second", prompt: "second task" },
        ],
      },
      extras,
    );
    await new Promise((r) => setTimeout(r, 30));
    cancelSubagentTrees({ parentToolCallId: "parent-1" });
    const [item] = await pending;
    expect(seen).toEqual(["first task"]); // second model never called
    expect(item.content).toContain("## first (hanging, cancelled");
    expect(item.content).toContain("## second (unknown, cancelled");
    expect(activeSubagentTreeCount()).toBe(0);
  });

  it("cancel during inner tool execution discards the result", async () => {
    let releaseTool: () => void = () => {};
    const { extras } = makeExtras({
      requestSubagentApproval: async () => ({ approved: true }),
      subagentToolExecutor: () =>
        new Promise((resolve) => {
          releaseTool = () =>
            resolve({
              contextItems: [{ name: "x", description: "", content: "late" }],
            });
        }),
    });
    const pending = delegateImpl({ prompt: "tool:read_file please" }, extras);
    await new Promise((r) => setTimeout(r, 60));
    cancelSubagentTrees();
    releaseTool();
    const [item] = await pending;
    expect(item.content).toContain("cancelled");
    expect(item.content).not.toContain("report based on: late");
  });

  it("awaiting_approval event carries a redacted summary, approval request keeps full args", async () => {
    const events: any[] = [];
    const approvals: any[] = [];
    const { extras } = makeExtras({
      onSubagentEvent: (e: any) => events.push(e),
      requestSubagentApproval: async (req: any) => {
        approvals.push(req);
        return { approved: false, reason: "user rejected" };
      },
    });
    await delegateImpl({ prompt: "tool:read_file please" }, extras);
    const awaiting = events.find((e) => e.status === "awaiting_approval");
    expect(awaiting.message).not.toContain("README.md");
    expect(awaiting.message).toContain("args:");
    expect(approvals[0].args.filepath).toBe("README.md");
  });

  it("persists cards through the sink; cancelled card survives a restart", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "delegate-cards-"));
    try {
      const filepath = path.join(dir, "cards.json");
      const controller = new AbortController();
      const { extras } = hangingExtras({
        abortSignal: controller.signal,
        sessionId: "session-9",
        subagentCardSink: new SubagentCardStore(filepath),
      });
      const pending = delegateImpl(
        { tasks: [{ title: "Persisted", prompt: "hang" }] },
        extras,
      );
      await new Promise((r) => setTimeout(r, 30));
      // Write-ahead: queued/running card is already on disk mid-run.
      const midRun = new SubagentCardStore(filepath).list();
      expect(midRun).toHaveLength(2);
      expect(midRun[0].status).toBe("running");
      controller.abort();
      await pending;
      const restored = new SubagentCardStore(filepath).restore();
      expect(restored.find((card) => card.role === "worker")).toMatchObject({
        title: "Persisted",
        status: "cancelled",
        sessionId: "session-9",
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

it.runIf(process.env.CONTINUE_DELEGATE_OLLAMA_MODEL)(
  "reviews an injected arithmetic error and revises it with local Ollama",
  async () => {
    const { default: Ollama } = await import("../../llm/llms/Ollama");
    const model = process.env.CONTINUE_DELEGATE_OLLAMA_MODEL!;
    const local = new Ollama({
      model,
      apiBase: "http://127.0.0.1:11434/",
      completionOptions: { model, temperature: 0, reasoning: false },
    });
    const events: SubagentEvent[] = [];
    const { extras } = makeExtras({
      onSubagentEvent: (e: SubagentEvent) => events.push(e),
    });
    const sum = "What is 2+2? Reply only with the correct digit.";
    extras.llm = {
      model,
      async *streamChat(messages: ChatMessage[], signal: AbortSignal) {
        const inject = messages.length === 2 && messages[1].content === sum;
        for await (const chunk of local.streamChat(messages, signal, {})) {
          if (!inject) yield chunk;
        }
        if (inject) yield { role: "assistant", content: "5" };
      },
    };
    const [item] = await delegateImpl(
      {
        tasks: [
          { title: "Sum", prompt: sum, tools: [] },
          {
            title: "Product",
            prompt: "What is 3 times 3? Reply only with the correct digit.",
            tools: [],
          },
        ],
      },
      extras,
    );
    expect(item.content).toContain("2/2");
    expect(item.content).toMatch(/Owner 1\s+4\b/);
    expect(item.content).toMatch(/Owner 2\s+9\b/);
    expect(
      events.some((e) => e.title === "Review: Sum" && e.phase === "findings"),
    ).toBe(true);
    expect(
      events.some(
        (e) => e.title === "Sum" && e.revision === 1 && e.status === "done",
      ),
    ).toBe(true);
  },
  90000,
);

describe("subagent approval durable audit (3F->3D)", () => {
  const tool = fakeTool("run_terminal_command", false, "allowedWithPermission");
  const req = {
    subagentId: "s1",
    title: "t",
    tool,
    args: { command: "echo secret-token-value" },
  };
  it("audits approved and denied decisions, redacted", async () => {
    const entries: any[] = [];
    const sink = (e: any) => entries.push(e);
    const ok = await requestApproval(
      { requestSubagentApproval: async () => ({ approved: true }) } as any,
      req,
      undefined,
      sink,
    );
    expect(ok.approved).toBe(true);
    const no = await requestApproval(
      { requestSubagentApproval: async () => ({ approved: false }) } as any,
      req,
      undefined,
      sink,
    );
    expect(no.approved).toBe(false);
    expect(entries.map((e) => [e.reason, e.outcome])).toEqual([
      ["subagent-approved", "approved"],
      ["subagent-denied", "denied"],
    ]);
    expect(JSON.stringify(entries)).not.toContain("secret-token-value");
  });
  it("audit failure downgrades approval to fail-closed denial", async () => {
    const res = await requestApproval(
      { requestSubagentApproval: async () => ({ approved: true }) } as any,
      req,
      undefined,
      () => {
        throw new Error("disk full");
      },
    );
    expect(res.approved).toBe(false);
    expect(res.reason).toContain("audit unavailable");
  });
});

describe("background delegation", () => {
  it("returns run and worker ids before the workers finish", async () => {
    const { extras } = makeExtras({ sessionId: "s1" });
    const [started] = await startDelegation(
      { tasks: [{ prompt: "one" }, { prompt: "two" }] },
      extras,
    );
    const runId = started.content.match(/Started run (\S+) /)![1];
    expect(started.content.match(/^- \S+: Subagent \d$/gm)).toHaveLength(2);
    const [pending] = await delegateStatusImpl({ runId }, extras);
    expect(pending.content).toContain("0/2 finished");
    const [done] = await delegateStatusImpl({ runId, waitSeconds: 5 }, extras);
    expect(done.content).toContain("2/2 finished (completed 2)");
    expect(done.content).toContain("done: one");
    expect(done.content).toContain("done: two");
    expect(activeSubagentTreeCount()).toBe(0);
  });

  it("keeps runs private to their session", async () => {
    const { extras } = makeExtras({ sessionId: "s1" });
    const [started] = await startDelegation({ prompt: "one" }, extras);
    const runId = started.content.match(/Started run (\S+) /)![1];
    await expect(
      delegateStatusImpl({ runId }, { ...extras, sessionId: "s2" }),
    ).rejects.toThrow(`No delegated run ${runId} in this session`);
    await delegateStatusImpl({ runId, waitSeconds: 5 }, extras);
  });

  it("stops sending tool output once the call has returned", async () => {
    const onPartialOutput = vi.fn();
    const { extras } = makeExtras({ onPartialOutput });
    const [started] = await startDelegation({ prompt: "one" }, extras);
    const runId = started.content.match(/Started run (\S+) /)![1];
    const before = onPartialOutput.mock.calls.length;
    await delegateStatusImpl({ runId, waitSeconds: 5 }, extras);
    expect(onPartialOutput.mock.calls.length).toBe(before);
  });

  it("cancels and retries one delegated worker by id", async () => {
    const { extras } = makeExtras({ sessionId: "s1" });
    const [started] = await startDelegation(
      { tasks: [{ prompt: "one" }, { prompt: "two" }] },
      extras,
    );
    const runId = started.content.match(/Started run (\S+) /)![1];
    const [first] = started.content.match(/^- (\S+):/m)!.slice(1);
    expect(fleetService.cancelWorker(first, "Not needed")).toBe(true);
    const [after] = await delegateStatusImpl({ runId, waitSeconds: 5 }, extras);
    expect(after.content).toContain("2/2 finished (cancelled 1, completed 1)");
    expect(after.content).toContain("Not needed");
    expect(fleetService.retryWorker(first).number).toBe(2);
    const [retried] = await delegateStatusImpl(
      { runId, waitSeconds: 5 },
      extras,
    );
    expect(retried.content).toContain("2/2 finished (completed 2)");
    expect(retried.content).toContain("done: one");
  });

  it("reports provider usage and tool calls in delegate_status", async () => {
    const { extras, llm } = makeExtras({ sessionId: "s1" });
    llm.providerName = "ollama";
    llm.contextLength = 1000;
    const stream = llm.streamChat;
    llm.streamChat = async function* (messages: any[], ...rest: any[]) {
      yield* stream.call(llm, messages, ...rest);
      return { usage: { promptTokens: 40, completionTokens: 5 } };
    };
    const [started] = await startDelegation(
      { prompt: "tool:read_file please" },
      extras,
    );
    const runId = started.content.match(/Started run (\S+) /)![1];
    const [done] = await delegateStatusImpl({ runId, waitSeconds: 5 }, extras);
    const [worker] = fleetService.getRunWorkers(runId);
    expect(worker.attempts[0].usage).toMatchObject({
      source: "provider",
      modelCalls: 4,
      toolCalls: 1,
      inputTokens: 160,
      outputTokens: 20,
      contextWindow: 1000,
      provider: "ollama",
    });
    expect(done.content).toContain("tokens 160/20 provider");
    expect(done.content).toContain("context 4%");
    expect(done.content).toContain("tools 1");
    const events = fleetService.getEvents(runId);
    expect(events.map((event) => event.seq)).toEqual(
      events.map((_, i) => i + 1),
    );
    expect(
      events
        .filter((event) => event.type !== "worker.progress")
        .map((event) =>
          [event.type, event.phase ?? event.status ?? event.role ?? ""].join(
            ":",
          ),
        ),
    ).toEqual([
      "run.created:",
      "worker.queued:",
      "worker.started:",
      "worker.phase:researching",
      "worker.message:parent",
      "worker.usage:",
      "worker.approval:requested",
      "worker.approval:approved",
      "worker.tool:started",
      "worker.tool:completed",
      "worker.usage:",
      "worker.message:worker",
      "worker.phase:reviewing",
      "worker.usage:",
      "worker.message:reviewer",
      "worker.usage:",
      "worker.message:result",
      "worker.result:",
      "worker.completed:",
    ]);
    expect(events.at(-2)?.result?.status).toBe("completed");
    const text = (type: string, key: string) =>
      events.find(
        (event) => event.type === type && (event.role ?? event.status) === key,
      )?.message;
    expect(text("worker.message", "parent")).toContain("tool:read_file please");
    expect(text("worker.tool", "completed")).toBe("file contents");
    expect(text("worker.message", "worker")).toBe(
      "report based on: file contents",
    );
    expect(text("worker.message", "reviewer")).toBe("PASS");
    expect(
      events.every(
        (event) =>
          event.type === "run.created" || event.workerId === worker.workerId,
      ),
    ).toBe(true);
    expect(fleetService.getEvents(runId, events.length - 1)).toEqual([
      events.at(-1),
    ]);
  });

  it("estimates tokens when the provider reports none", async () => {
    const { extras } = makeExtras({ sessionId: "s1" });
    const [started] = await startDelegation({ prompt: "one" }, extras);
    const runId = started.content.match(/Started run (\S+) /)![1];
    const [done] = await delegateStatusImpl({ runId, waitSeconds: 5 }, extras);
    expect(done.content).toMatch(/tokens \d+\/\d+ estimated/);
  });

  it("returns a typed result with verified evidence only", async () => {
    const { extras } = makeExtras({ sessionId: "s1" });
    const [started] = await startDelegation(
      { tasks: [{ prompt: "tool:read_file please" }] },
      extras,
    );
    const runId = started.content.match(/Started run (\S+) /)![1];
    const [done] = await delegateStatusImpl({ runId, waitSeconds: 5 }, extras);
    const line = JSON.parse(done.content.split("\n")[1]);
    expect(line.result).toEqual({
      status: "completed",
      summary: "report based on: file contents",
      findings: [
        {
          claim: "report based on: file contents",
          evidence: ["README.md"],
        },
      ],
      evidence: ["README.md"],
      confidence: 0.8,
    });
    const [stored] = fleetService.getRunWorkers(runId);
    expect(workerResultSchema.parse(stored.outcome?.result)).toMatchObject({
      version: 1,
      filesChanged: [],
      artifacts: [{ kind: "report", ref: line.workerId }],
    });
    const [full] = await delegateStatusImpl(
      { runId, workerId: line.workerId },
      extras,
    );
    expect(full.content).toBe("report based on: file contents");
    await expect(
      delegateStatusImpl({ runId, workerId: "other" }, extras),
    ).rejects.toThrow(`No worker other in run ${runId}`);
  });

  it("repairs one invalid result and reports a protocol error after that", async () => {
    const { extras } = makeExtras({ sessionId: "s1" });
    const [started] = await startDelegation(
      {
        tasks: [
          { prompt: "badjson" },
          { prompt: "neverjson" },
          { prompt: "blocked" },
          { prompt: "eot" },
        ],
      },
      extras,
    );
    const runId = started.content.match(/Started run (\S+) /)![1];
    const [done] = await delegateStatusImpl({ runId, waitSeconds: 5 }, extras);
    const [, repaired, broken, blocked, trailing] = done.content
      .split("\n")
      .map((line) => (line.startsWith("{") ? JSON.parse(line) : line));
    expect(repaired.result.status).toBe("completed");
    expect(broken.state).toBe("failed");
    expect(broken.result).toMatchObject({
      status: "failed",
      error: { code: "protocol" },
    });
    expect(broken.result.error.message).toContain(
      "Invalid worker result after one repair",
    );
    expect(blocked.state).toBe("blocked");
    expect(blocked.result).toMatchObject({
      status: "blocked",
      blockers: ["Need access"],
    });
    expect(trailing.result.status).toBe("completed");
    expect(
      fleetService
        .getEvents(runId)
        .filter(
          (event) =>
            event.workerId === trailing.workerId && event.role === "result",
        ),
    ).toHaveLength(1);
    expect(done.content).toContain("4/4 finished");
    expect(fleetService.cancelWorker(blocked.workerId, "Drop it")).toBe(true);
    expect(fleetService.getWorker(blocked.workerId)?.state).toBe("cancelled");
  });

  it("keeps the blocking wait output as prose without a result turn", async () => {
    const { extras, llm } = makeExtras();
    const stream = vi.spyOn(llm, "streamChat");
    const [item] = await delegateImpl({ prompt: "one" }, extras);
    expect(stream).toHaveBeenCalledTimes(2);
    expect(item.content).toContain("done: one");
  });

  it("does not count assigned but unread files as evidence", async () => {
    const { extras } = makeExtras({ sessionId: "s1" });
    const [started] = await startDelegation(
      { tasks: [{ prompt: "one", files: ["src/math.ts"], tools: [] }] },
      extras,
    );
    const runId = started.content.match(/Started run (\S+) /)![1];
    await delegateStatusImpl({ runId, waitSeconds: 5 }, extras);
    const [worker] = fleetService.getRunWorkers(runId);
    expect(worker.outcome?.result).toMatchObject({
      status: "completed",
      evidence: [],
      findings: [{ evidence: [] }],
    });
  });

  it("enforces worker budgets from the delegate arguments", async () => {
    const { extras } = makeExtras({ sessionId: "s1" });
    const [started] = await startDelegation(
      {
        tasks: [{ prompt: "tool:read_file please", budget: { maxSteps: 1 } }],
        budget: { maxToolCalls: 5 },
      },
      extras,
    );
    const runId = started.content.match(/Started run (\S+) /)![1];
    const [done] = await delegateStatusImpl({ runId, waitSeconds: 5 }, extras);
    const line = JSON.parse(done.content.split("\n")[1]);
    expect(line.state).toBe("failed");
    expect(line.budget).toBe("steps 2/1");
    expect(line.result).toEqual({
      status: "failed",
      error: { code: "budget", message: "Worker budget exceeded: steps 2 > 1" },
    });
    expect(done.content).toContain("Run budget: toolCalls 1/5.");
  });

  it("rejects a cost budget before starting anything", async () => {
    const { extras } = makeExtras({ sessionId: "s1" });
    await expect(
      startDelegation({ prompt: "one", budget: { maxCostUsd: 2 } }, extras),
    ).rejects.toThrow("maxCostUsd cannot be enforced");
    expect(activeSubagentTreeCount()).toBe(0);
  });
});

describe("task dependencies", () => {
  it("runs dependents after their prerequisite, in parallel, with its report", async () => {
    const { extras, state } = makeExtras({ sessionId: "s1" });
    const [item] = await delegateImpl(
      {
        tasks: [
          { title: "Impl", prompt: "build alpha", dependsOn: ["Design"] },
          { title: "Docs", prompt: "document alpha", dependsOn: ["Design"] },
          { title: "Design", prompt: "plan alpha" },
        ],
      },
      extras,
    );
    expect(item.content).toContain("3/3");
    expect(item.content).toContain(
      "done: build alpha\n\nReports from prerequisite tasks:\n## Design (completed)\ndone: plan alpha",
    );
    expect(item.content).toContain(
      "done: document alpha\n\nReports from prerequisite tasks:\n## Design (completed)",
    );
    expect(state.peak).toBe(2);
  });

  it("does not let a waiting dependent hold a file its prerequisite needs", async () => {
    const { extras } = makeExtras({ sessionId: "s1" });
    const [item] = await delegateImpl(
      {
        tasks: [
          {
            title: "Impl",
            prompt: "edit readme",
            files: ["README.md"],
            dependsOn: ["Design"],
          },
          { title: "Design", prompt: "plan readme", files: ["README.md"] },
        ],
      },
      extras,
    );
    expect(item.content).toContain("2/2");
  });

  it("cancels dependents of a blocked prerequisite and rejects cycles up front", async () => {
    const { extras } = makeExtras({ sessionId: "s1" });
    const [started] = await startDelegation(
      {
        tasks: [
          { title: "Design", prompt: "plan blocked" },
          { title: "Impl", prompt: "build alpha", dependsOn: ["Design"] },
        ],
      },
      extras,
    );
    const runId = started.content.match(/Started run (\S+) /)![1];
    await fleetService.waitForRun(runId, 5000);
    const [design, impl] = fleetService.getRunWorkers(runId);
    expect(design.state).toBe("blocked");
    expect(impl.state).toBe("cancelled");
    expect(impl.attempts[0].termination?.reason).toBe(
      'Prerequisite not completed: "Design" blocked',
    );
    const runs = fleetService.listRuns().length;
    await expect(
      delegateImpl(
        {
          tasks: [
            { title: "A", prompt: "a", dependsOn: ["B"] },
            { title: "B", prompt: "b", dependsOn: ["A"] },
          ],
        },
        extras,
      ),
    ).rejects.toThrow("Dependency cycle: A -> B -> A");
    expect(fleetService.listRuns()).toHaveLength(runs);
  });
});

describe("steering and follow-up", () => {
  it("delivers steering after the running tool finishes, not during it", async () => {
    const { extras, llm } = makeExtras({ sessionId: "s1" });
    const tool = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const execute = extras.subagentToolExecutor;
    extras.subagentToolExecutor = async (...args: any[]) => {
      entered.resolve();
      await tool.promise;
      return execute(...args);
    };
    const stream = vi.spyOn(llm, "streamChat");
    const [started] = await startDelegation(
      { prompt: "tool:read_file please" },
      extras,
    );
    const runId = started.content.match(/Started run (\S+) /)![1];
    const [workerId] = fleetService.getRun(runId)!.workerIds;
    await entered.promise;
    const steer = fleetService.steerWorker(workerId, "focus on the README");
    expect(steer.deliveredAt).toBeUndefined();
    const sent = () =>
      stream.mock.calls.filter(([messages]) =>
        JSON.stringify(messages).includes("focus on the README"),
      );
    expect(sent()).toHaveLength(0);
    tool.resolve();
    await fleetService.waitForRun(runId, 5000);
    expect(sent().length).toBeGreaterThan(0);
    const worker = fleetService.getWorker(workerId)!;
    expect(worker.state).toBe("completed");
    expect(worker.steering![0].deliveredAt).toBeGreaterThanOrEqual(
      steer.requestedAt,
    );
    const trace = fleetService
      .getEvents(runId)
      .filter((e) => e.type === "worker.steer" || e.type === "worker.tool")
      .map((e) => `${e.type}:${e.status}`);
    expect(trace).toEqual([
      "worker.tool:started",
      "worker.steer:requested",
      "worker.tool:completed",
      "worker.steer:delivered",
    ]);
    expect(() => fleetService.steerWorker(workerId, "too late")).toThrow(
      "can be steered only while queued or running",
    );
  });

  it("delivers steering sent during the final turn before finishing", async () => {
    const { extras, llm } = makeExtras({ sessionId: "s1" });
    const seen: ChatMessage[][] = [];
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const original = llm.streamChat;
    llm.streamChat = async function* (messages: ChatMessage[], ...rest: any[]) {
      seen.push([...messages]);
      if (seen.length === 1) {
        entered.resolve();
        await gate.promise;
      }
      return yield* original.call(llm, messages, ...rest);
    } as typeof llm.streamChat;
    const [started] = await startDelegation({ prompt: "one" }, extras);
    const runId = started.content.match(/Started run (\S+) /)![1];
    const [workerId] = fleetService.getRun(runId)!.workerIds;
    await entered.promise;
    fleetService.steerWorker(workerId, "add a title");
    gate.resolve();
    await fleetService.waitForRun(runId, 5000);
    const worker = fleetService.getWorker(workerId)!;
    expect(worker.state).toBe("completed");
    expect(worker.steering![0].deliveredAt).toBeDefined();
    expect(seen[1].map((m) => m.role)).toEqual([
      "system",
      "user",
      "assistant",
      "user",
    ]);
    expect(seen[1][3].content).toContain("add a title");
  });

  it("continues a completed worker's conversation as a follow-up attempt", async () => {
    const { extras, llm } = makeExtras({ sessionId: "s1" });
    const seen: ChatMessage[][] = [];
    const original = llm.streamChat;
    llm.streamChat = function (messages: ChatMessage[], ...rest: any[]) {
      seen.push([...messages]);
      return original.call(this, messages, ...rest);
    };
    const [started] = await startDelegation({ prompt: "one" }, extras);
    const runId = started.content.match(/Started run (\S+) /)![1];
    const [workerId] = fleetService.getRun(runId)!.workerIds;
    await fleetService.waitForRun(runId, 5000);
    expect(() => fleetService.retryWorker(workerId)).toThrow();
    const attempt = fleetService.followUpWorker(workerId, "now in reverse");
    expect(attempt).toMatchObject({ number: 2, reason: "followUp" });
    await fleetService.waitForRun(runId, 5000);
    const worker = fleetService.getWorker(workerId)!;
    expect(worker.state).toBe("completed");
    expect(worker.outcome?.report).toBe("done: now in reverse");
    expect(worker.attempts[0].outcome?.report).toBe("done: one");
    expect(worker.attempts[0].outcome?.result?.status).toBe("completed");
    expect(worker.attempts[1].instruction).toBe("now in reverse");
    const followUpTurn = seen.find(
      (messages) => messages.at(-1)?.content === "now in reverse",
    )!;
    expect(followUpTurn.map((m) => m.role)).toEqual([
      "system",
      "user",
      "assistant",
      "user",
    ]);
    expect(followUpTurn[2].content).toBe("done: one");
    expect(
      fleetService
        .getEvents(runId)
        .filter((e) => e.type === "worker.queued")
        .map((e) => e.attempt),
    ).toEqual([1, 2]);
  });
});

describe("worker capability profiles (#109)", () => {
  function gitRepo() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "delegate-profile-"));
    const git = (args: string[]) =>
      execFileSync("git", args, { cwd: root, stdio: "pipe" });
    git(["init", "-q"]);
    git(["config", "user.email", "fleet@example.test"]);
    git(["config", "user.name", "Fleet Test"]);
    fs.writeFileSync(path.join(root, "README.md"), "main\n");
    git(["add", "."]);
    git(["commit", "-qm", "init"]);
    return fs.realpathSync(root);
  }

  function writeLlm(filepath: string) {
    return {
      title: "writer-model",
      model: "writer-model",
      uniqueId: "writer-model",
      async *streamChat(messages: any[]) {
        if (messages[0].content.includes("reviewer")) {
          yield { role: "assistant", content: "PASS" };
          return;
        }
        const toolResult = messages.find((m) => m.role === "tool");
        if (toolResult) {
          yield {
            role: "assistant",
            content: `report based on: ${toolResult.content}`,
          };
          return;
        }
        yield {
          role: "assistant",
          content: "",
          toolCalls: [
            {
              id: "call-write",
              type: "function",
              function: {
                name: "create_new_file",
                arguments: JSON.stringify({ filepath, contents: "hello\n" }),
              },
            },
          ],
        };
      },
    } as any;
  }

  function profileExtras(root: string, filepath: string, execute: any) {
    const { extras } = makeExtras({
      requestSubagentApproval: vi.fn(async () => ({ approved: true })),
      subagentToolExecutor: execute,
    });
    extras.llm = writeLlm(filepath);
    extras.config.modelsByRole.chat = [extras.llm];
    extras.ide.getWorkspaceDirs = vi.fn(async () => [`file://${root}`]);
    return extras;
  }

  it("rejects unknown profiles and external resources at parse time", () => {
    expect(() => parseSubagentTasks({ prompt: "x", profile: "root" })).toThrow(
      /Unknown worker profile/,
    );
    expect(() =>
      parseSubagentTasks({
        tasks: [{ prompt: "x", externalResources: ["gpu"] }],
      }),
    ).toThrow(/Unknown external resource/);
    expect(
      parseSubagentTasks({ prompt: "x", profile: "implementer" })[0],
    ).toMatchObject({ profile: "implementer" });
  });

  it("grants write and shell tools only to profiles that allow them", async () => {
    const { WORKER_PROFILES } = await import("../../fleet/profiles");
    const names = (profile: any) =>
      selectSubagentTools(configTools, undefined, profile).map(
        (t) => t.function.name,
      );
    expect(names(WORKER_PROFILES.researcher)).toEqual(["read_file"]);
    expect(names(WORKER_PROFILES.implementer)).toEqual([
      "read_file",
      "create_new_file",
      "run_terminal_command",
    ]);
    expect(names(WORKER_PROFILES.integrator)).toEqual([
      "read_file",
      "create_new_file",
    ]);
    expect(names(WORKER_PROFILES.tester)).toEqual([
      "read_file",
      "run_terminal_command",
    ]);
  });

  it("runs an implementer write inside its worktree, not the main tree", async () => {
    const root = gitRepo();
    const execute = vi.fn(async (tool: any, call: any, inner: any) => {
      const args = JSON.parse(call.function.arguments);
      const [dir] = await inner.ide.getWorkspaceDirs();
      const target = path.join(new URL(dir).pathname, args.filepath);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, args.contents);
      return { contextItems: [{ content: "File created successfuly" }] };
    });
    const extras = profileExtras(root, "notes/out.txt", execute);
    const [item] = await delegateImpl(
      {
        tasks: [{ title: "impl", prompt: "write it", profile: "implementer" }],
      },
      extras,
    );
    expect(execute).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(path.join(root, "notes/out.txt"))).toBe(false);
    const worktrees = path.join(root, ".continue", "worktrees");
    const entries = fs
      .readdirSync(worktrees)
      .filter(
        (name) => !["registry.json", ".gitignore", "artifacts"].includes(name),
      );
    expect(entries).toHaveLength(1);
    expect(
      fs.readFileSync(
        path.join(worktrees, entries[0], "notes/out.txt"),
        "utf8",
      ),
    ).toBe("hello\n");
    expect(item.content).toContain("main workspace was not modified");
    // #110: the diff artifact is collected from git state and persisted.
    const patches = fs
      .readdirSync(path.join(worktrees, "artifacts"))
      .filter((name) => name.endsWith(".patch"));
    expect(patches).toHaveLength(1);
    expect(
      fs.readFileSync(path.join(worktrees, "artifacts", patches[0]), "utf8"),
    ).toContain("notes/out.txt");
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("denies an implementer write that escapes into the main tree", async () => {
    const root = gitRepo();
    const execute = vi.fn(async () => ({
      contextItems: [{ content: "should not run" }],
    }));
    const extras = profileExtras(root, "../evil.txt", execute);
    const [item] = await delegateImpl(
      {
        tasks: [{ title: "impl", prompt: "write it", profile: "implementer" }],
      },
      extras,
    );
    expect(execute).not.toHaveBeenCalled();
    expect(extras.requestSubagentApproval).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(root, "evil.txt"))).toBe(false);
    expect(item.content).toContain("Denied by worker profile policy");
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("fails an implementer closed when the workspace is not a git repo", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "delegate-nogit-"));
    const execute = vi.fn(async () => ({
      contextItems: [{ content: "should not run" }],
    }));
    const extras = profileExtras(fs.realpathSync(root), "out.txt", execute);
    const [item] = await delegateImpl(
      {
        tasks: [{ title: "impl", prompt: "write it", profile: "implementer" }],
      },
      extras,
    );
    expect(execute).not.toHaveBeenCalled();
    expect(item.content).toContain("0/1");
    expect(fs.existsSync(path.join(root, "out.txt"))).toBe(false);
    fs.rmSync(root, { recursive: true, force: true });
  });
});

describe("worktree IDE confinement (#109)", () => {
  it("searches and globs only inside the assigned worktree", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "worktree-ide-"));
    const worktree = path.join(root, "wt");
    fs.mkdirSync(path.join(worktree, "src"), { recursive: true });
    fs.writeFileSync(path.join(root, "main-only.txt"), "needle in main\n");
    fs.writeFileSync(
      path.join(worktree, "src", "a.ts"),
      "needle in worktree\n",
    );
    const ide = worktreeIde({} as any, worktree);
    expect(await ide.getWorkspaceDirs()).toEqual([`file://${worktree}`]);
    expect(await ide.getFileResults("**/*.ts")).toEqual(["src/a.ts"]);
    const search = await ide.getSearchResults("needle");
    expect(search).toContain("needle in worktree");
    expect(search).not.toContain("needle in main");
    fs.rmSync(root, { recursive: true, force: true });
  });
});

describe("worker tool errors (#109)", () => {
  it("returns a tool failure to the model instead of killing the worker", async () => {
    const execute = vi.fn(async () => ({
      contextItems: [],
      errorMessage: "File hello.txt already exists",
    }));
    const { extras } = makeExtras({ subagentToolExecutor: execute });
    const [item] = await delegateImpl({ prompt: "tool:read_file" }, extras);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(item.content).toContain("1/1");
    expect(item.content).toContain("already exists");
  });
});
