import { describe, expect, it, vi } from "vitest";

import {
  clampMaxParallel,
  delegateImpl,
  mergeToolCallDeltas,
  parseSubagentTasks,
  runWithParallelCap,
  selectSubagentTools,
} from "./delegate";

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
    expect(events.filter((e) => e.status === "done")).toHaveLength(2);
    expect(events.filter((e) => e.status === "queued")).toHaveLength(2);
  });

  it("respects the parallel cap", async () => {
    let active = 0;
    let peak = 0;
    const results = await runWithParallelCap([1, 2, 3, 4, 5], 2, async (i) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 10));
      active--;
      return i;
    });
    expect(results).toEqual([0, 1, 2, 3, 4]);
    expect(peak).toBe(2);
    expect(clampMaxParallel(undefined)).toBe(3);
    expect(clampMaxParallel(99)).toBe(8);
    expect(clampMaxParallel(0)).toBe(1);
  });

  it("subagent write asks approval and is denied in Manual mode without approval", async () => {
    const approvals: any[] = [];
    const { extras, ide } = makeExtras({
      requestSubagentApproval: async (req: any) => {
        approvals.push(req);
        return { approved: false, reason: "user rejected" };
      },
    });
    const [item] = await delegateImpl(
      { prompt: "tool:create_new_file please" },
      extras,
    );
    expect(approvals).toHaveLength(1);
    expect(approvals[0].toolName).toBe("create_new_file");
    expect(ide.writeFile).not.toHaveBeenCalled();
    expect(item.content).toContain("denied create_new_file");
  });

  it("subagent write proceeds after approval", async () => {
    const { extras, ide } = makeExtras({
      requestSubagentApproval: async () => ({ approved: true }),
    });
    const [item] = await delegateImpl(
      { prompt: "tool:create_new_file please" },
      extras,
    );
    expect(ide.writeFile).toHaveBeenCalled();
    expect(item.content).toContain("File created");
  });

  it("fails closed for writes when no approval channel exists", async () => {
    const { extras, ide } = makeExtras();
    const [item] = await delegateImpl(
      { prompt: "tool:create_new_file please" },
      extras,
    );
    expect(ide.writeFile).not.toHaveBeenCalled();
    expect(item.content).toContain("denied");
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
    expect(defaults).toContain("create_new_file");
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
