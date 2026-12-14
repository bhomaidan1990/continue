// Design adapted from aaif-goose/goose (Apache-2.0) subagents:
// https://github.com/aaif-goose/goose/blob/main/documentation/docs/guides/context-engineering/subagents.mdx
// Clean-room TypeScript reimplementation for Continue's core/GUI split; no
// goose code or branding is copied.
import { v4 as uuidv4 } from "uuid";

import {
  ChatMessage,
  ContextItem,
  ILLM,
  SubagentEvent,
  Tool,
  ToolCall,
  ToolCallDelta,
  ToolExtras,
} from "../..";
import { BuiltInToolNames, CLIENT_TOOLS_IMPLS } from "../builtIn";
import { safeParseToolCallArgs } from "../parseArgs";
import { ToolImpl } from ".";

export const SUBAGENT_MAX_DEPTH = 1;
export const SUBAGENT_DEFAULT_MAX_PARALLEL = 3;
export const SUBAGENT_MAX_PARALLEL_LIMIT = 8;
const DEFAULT_MAX_STEPS = 12;
const MAX_STEPS_LIMIT = 25;
const MAX_TASKS = 10;
const DEFAULT_TIMEOUT_MS = 15 * 60 * 1000;
const MAX_REPORT_CHARS = 12_000;
const MAX_TOOL_OUTPUT_CHARS = 8_000;

/**
 * Tools a subagent may use by default. Client-side edit tools are excluded
 * because their diff-review UI belongs to the parent session; MCP wrapper
 * tools are excluded in v1 because target-tool policy pinning lives in the
 * GUI (see PR description). `delegate` is always excluded (depth limit 1).
 */
export const DEFAULT_SUBAGENT_TOOLS: string[] = [
  BuiltInToolNames.ReadFile,
  BuiltInToolNames.ReadFileRange,
  BuiltInToolNames.LSTool,
  BuiltInToolNames.GrepSearch,
  BuiltInToolNames.FileGlobSearch,
  BuiltInToolNames.ViewDiff,
  BuiltInToolNames.ViewSubdirectory,
  BuiltInToolNames.CodebaseTool,
  BuiltInToolNames.ReadSkill,
  BuiltInToolNames.CreateNewFile,
  BuiltInToolNames.RunTerminalCommand,
  BuiltInToolNames.FetchUrlContent,
  BuiltInToolNames.SearchWeb,
];

const NEVER_SUBAGENT_TOOLS = new Set<string>([
  BuiltInToolNames.Delegate,
  BuiltInToolNames.CallMcpTool,
  BuiltInToolNames.SearchMcpTools,
  BuiltInToolNames.CreatePlan,
  BuiltInToolNames.UpdatePlan,
  ...CLIENT_TOOLS_IMPLS,
]);

export interface SubagentTask {
  title?: string;
  prompt: string;
  model?: string;
  tools?: string[];
}

export interface SubagentResult {
  title: string;
  model: string;
  status: "done" | "error";
  report: string;
  toolCalls: string[];
}

export function clampMaxParallel(value: unknown): number {
  const n = typeof value === "number" ? Math.floor(value) : NaN;
  if (!Number.isFinite(n)) {
    return SUBAGENT_DEFAULT_MAX_PARALLEL;
  }
  return Math.min(SUBAGENT_MAX_PARALLEL_LIMIT, Math.max(1, n));
}

export function parseSubagentTasks(args: any): SubagentTask[] {
  const raw: any[] = Array.isArray(args?.tasks)
    ? args.tasks
    : typeof args?.prompt === "string" || typeof args?.task === "string"
      ? [
          {
            title: args.title,
            prompt: args.prompt ?? args.task,
            model: args.model,
            tools: args.tools,
          },
        ]
      : [];
  const tasks = raw
    .filter((t) => t && typeof t.prompt === "string" && t.prompt.trim())
    .slice(0, MAX_TASKS)
    .map((t) => ({
      title: typeof t.title === "string" ? t.title : undefined,
      prompt: t.prompt,
      model: typeof t.model === "string" ? t.model : undefined,
      tools: Array.isArray(t.tools)
        ? t.tools.filter((name: unknown) => typeof name === "string")
        : undefined,
    }));
  if (tasks.length === 0) {
    throw new Error(
      "delegate requires `tasks` (array of {prompt, title?, model?, tools?}) or a single `prompt`",
    );
  }
  return tasks;
}

/** Intersect a requested tool subset with what subagents may ever use. */
export function selectSubagentTools(
  configTools: Tool[],
  requested?: string[],
): Tool[] {
  const allowedNames = new Set(requested ?? DEFAULT_SUBAGENT_TOOLS);
  return configTools.filter(
    (tool) =>
      allowedNames.has(tool.function.name) &&
      !NEVER_SUBAGENT_TOOLS.has(tool.function.name) &&
      !tool.uri?.startsWith("mcp://"),
  );
}

export function selectSubagentModel(
  extras: ToolExtras,
  requested?: string,
): ILLM {
  const name =
    requested ?? extras.config.experimental?.subagentModelTitle ?? undefined;
  if (!name) {
    return extras.llm;
  }
  const models = extras.config.modelsByRole?.chat ?? [];
  const match = models.find(
    (m) => m.title === name || m.model === name || m.uniqueId === name,
  );
  if (!match) {
    throw new Error(
      `Subagent model "${name}" is not a configured chat model. Available: ${
        models.map((m) => m.title ?? m.model).join(", ") || "none"
      }`,
    );
  }
  return match;
}

function truncate(text: string, max: number): string {
  return text.length > max
    ? `${text.slice(0, max)}\n…[truncated ${text.length - max} chars]`
    : text;
}

function messageText(content: ChatMessage["content"]): string {
  if (typeof content === "string") {
    return content;
  }
  return content
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("");
}

/**
 * Merge streamed tool-call deltas the same way the GUI does: match by id,
 * id-less fragments update the most recent call, names/args may arrive as
 * progressive prefixes or as append-only fragments.
 */
export function mergeToolCallDeltas(
  calls: ToolCall[],
  deltas: ToolCallDelta[],
): ToolCall[] {
  for (const delta of deltas) {
    let index = delta.id
      ? calls.findIndex((c) => c.id === delta.id)
      : calls.length - 1;
    if (index < 0) {
      calls.push({
        id: delta.id || uuidv4(),
        type: "function",
        function: { name: "", arguments: "" },
      });
      index = calls.length - 1;
    }
    const call = calls[index];
    const nameDelta = delta.function?.name ?? "";
    if (nameDelta.startsWith(call.function.name)) {
      call.function.name = nameDelta;
    } else if (!call.function.name.startsWith(nameDelta)) {
      call.function.name += nameDelta;
    }
    const argsDelta = delta.function?.arguments ?? "";
    try {
      JSON.parse(call.function.arguments);
      // Complete JSON: do not append (provider re-sent the full call).
      if (!call.function.arguments && argsDelta) {
        call.function.arguments = argsDelta;
      }
    } catch {
      call.function.arguments += argsDelta;
    }
    if (!call.function.arguments && argsDelta) {
      call.function.arguments = argsDelta;
    }
  }
  return calls;
}

/**
 * Approval inheritance, core-side fallback: when no GUI approval channel is
 * wired (headless/tests), only read-only tools whose default policy needs no
 * permission may run. Anything else is denied rather than silently allowed,
 * so a subagent is never more permissive than a Manual-mode parent.
 */
export async function requestApproval(
  extras: ToolExtras,
  request: {
    subagentId: string;
    title: string;
    tool: Tool;
    args: Record<string, unknown>;
  },
): Promise<{ approved: boolean; reason?: string }> {
  if (extras.requestSubagentApproval) {
    try {
      return await extras.requestSubagentApproval({
        subagentId: request.subagentId,
        title: request.title,
        toolName: request.tool.function.name,
        displayTitle: request.tool.displayTitle,
        readonly: request.tool.readonly,
        args: request.args,
      });
    } catch (e) {
      if (
        request.tool.readonly &&
        request.tool.defaultToolPolicy === "allowedWithoutPermission"
      ) {
        return { approved: true };
      }
      return {
        approved: false,
        reason: `Approval channel unavailable (${e instanceof Error ? e.message : e}); denied fail-closed`,
      };
    }
  }
  if (
    request.tool.readonly &&
    request.tool.defaultToolPolicy === "allowedWithoutPermission"
  ) {
    return { approved: true };
  }
  return {
    approved: false,
    reason:
      "No approval channel available and this tool requires permission; denied fail-closed",
  };
}

async function runSubagent(
  task: SubagentTask,
  index: number,
  subagentId: string,
  extras: ToolExtras,
  emit: (event: SubagentEvent) => void,
  maxSteps: number,
  timeoutMs: number,
): Promise<SubagentResult> {
  const title = task.title?.trim() || `Subagent ${index + 1}`;
  const toolCalls: string[] = [];
  let model: ILLM;
  try {
    model = selectSubagentModel(extras, task.model);
  } catch (e) {
    const report = e instanceof Error ? e.message : `${e}`;
    emit({
      subagentId,
      parentToolCallId: extras.toolCallId,
      title,
      status: "error",
      message: report,
    });
    return {
      title,
      model: task.model ?? "unknown",
      status: "error",
      report,
      toolCalls,
    };
  }
  const modelName = model.title ?? model.model;
  const tools = selectSubagentTools(extras.config.tools, task.tools);
  const toolByName = new Map(tools.map((t) => [t.function.name, t]));

  emit({
    subagentId,
    parentToolCallId: extras.toolCallId,
    title,
    model: modelName,
    status: "running",
    message: task.prompt.slice(0, 200),
  });

  const messages: ChatMessage[] = [
    {
      role: "system",
      content:
        "You are a subagent working on one delegated task in isolation. " +
        "Use the available tools when needed, then reply with a concise, " +
        "self-contained report of what you found or did, including file " +
        "paths and evidence. You cannot delegate further. Tool calls that " +
        "need permission may be denied by the user; if denied, adapt and " +
        "say so in your report instead of retrying the same call.",
    },
    { role: "user", content: task.prompt },
  ];

  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  let finalText = "";
  try {
    for (let step = 0; step < maxSteps; step++) {
      let text = "";
      const calls: ToolCall[] = [];
      const stream = model.streamChat(messages, abort.signal, {
        tools: tools.length > 0 ? tools : undefined,
      });
      for await (const chunk of stream) {
        if (chunk.role === "assistant" || chunk.role === "thinking") {
          text += messageText(chunk.content);
          if (chunk.toolCalls?.length) {
            mergeToolCallDeltas(calls, chunk.toolCalls);
          }
        }
      }
      const namedCalls = calls.filter((c) => c.function.name);
      if (namedCalls.length === 0) {
        finalText = text.trim();
        break;
      }
      messages.push({
        role: "assistant",
        content: text,
        toolCalls: namedCalls,
      });
      // Injected by Core; dynamic-import fallback avoids a static cycle
      // (callTool -> delegate -> callTool) for standalone callers/tests.
      const executeTool =
        extras.subagentToolExecutor ?? (await import("../callTool")).callTool;
      for (const call of namedCalls) {
        const tool = toolByName.get(call.function.name);
        let output: string;
        if (!tool) {
          output = `Error: tool "${call.function.name}" is not available to subagents (unknown, client-side, MCP, or delegate/depth limit).`;
          emit({
            subagentId,
            parentToolCallId: extras.toolCallId,
            title,
            model: modelName,
            status: "tool_call",
            toolName: call.function.name,
            toolCallId: call.id,
            message: output,
          });
        } else {
          const parsedArgs = safeParseToolCallArgs(call);
          emit({
            subagentId,
            parentToolCallId: extras.toolCallId,
            title,
            model: modelName,
            status: "awaiting_approval",
            toolName: tool.function.name,
            toolCallId: call.id,
            message: truncate(JSON.stringify(parsedArgs), 300),
          });
          const approval = await requestApproval(extras, {
            subagentId,
            title,
            tool,
            args: parsedArgs,
          });
          if (!approval.approved) {
            output = `Error: user/policy denied ${tool.function.name}${approval.reason ? `: ${approval.reason}` : ""}`;
          } else {
            toolCalls.push(tool.function.name);
            emit({
              subagentId,
              parentToolCallId: extras.toolCallId,
              title,
              model: modelName,
              status: "tool_call",
              toolName: tool.function.name,
              toolCallId: call.id,
            });
            const result = await executeTool(tool, call, {
              ...extras,
              llm: model,
              tool,
              toolCallId: call.id,
              subagentDepth: (extras.subagentDepth ?? 0) + 1,
              onPartialOutput: undefined,
            });
            output = result.errorMessage
              ? `Error: ${result.errorMessage}`
              : result.contextItems.map((item) => item.content).join("\n\n") ||
                "(no output)";
          }
        }
        messages.push({
          role: "tool",
          content: truncate(output, MAX_TOOL_OUTPUT_CHARS),
          toolCallId: call.id,
        });
      }
      if (step === maxSteps - 1) {
        finalText =
          text.trim() ||
          `Stopped after ${maxSteps} steps without a final report. Tools used: ${toolCalls.join(", ") || "none"}.`;
      }
    }
  } catch (e) {
    const report = abort.signal.aborted
      ? `Subagent timed out after ${Math.round(timeoutMs / 1000)}s. Tools used: ${toolCalls.join(", ") || "none"}.`
      : `Subagent failed: ${e instanceof Error ? e.message : e}`;
    emit({
      subagentId,
      parentToolCallId: extras.toolCallId,
      title,
      model: modelName,
      status: "error",
      message: report,
    });
    return { title, model: modelName, status: "error", report, toolCalls };
  } finally {
    clearTimeout(timer);
  }

  const report = truncate(
    finalText || "(subagent returned no report)",
    MAX_REPORT_CHARS,
  );
  emit({
    subagentId,
    parentToolCallId: extras.toolCallId,
    title,
    model: modelName,
    status: "done",
    message: report.slice(0, 500),
  });
  return { title, model: modelName, status: "done", report, toolCalls };
}

/** Run tasks with a bounded number in flight; results keep task order. */
export async function runWithParallelCap<T>(
  items: unknown[],
  cap: number,
  run: (index: number) => Promise<T>,
): Promise<T[]> {
  const results = new Array<T>(items.length);
  let next = 0;
  const workers = Array.from(
    { length: Math.min(cap, items.length) },
    async () => {
      while (next < items.length) {
        const index = next++;
        results[index] = await run(index);
      }
    },
  );
  await Promise.all(workers);
  return results;
}

export const delegateImpl: ToolImpl = async (args, extras) => {
  if (!extras.config.experimental?.enableSubagents) {
    throw new Error(
      "Subagents are disabled. Enable them in Settings > Experimental > Enable subagents (default off).",
    );
  }
  if ((extras.subagentDepth ?? 0) >= SUBAGENT_MAX_DEPTH) {
    throw new Error(
      `Subagent depth limit (${SUBAGENT_MAX_DEPTH}) reached: subagents cannot delegate further.`,
    );
  }
  const tasks = parseSubagentTasks(args);
  const cap = clampMaxParallel(extras.config.experimental?.subagentMaxParallel);
  const maxSteps = Math.min(
    MAX_STEPS_LIMIT,
    Math.max(1, Math.floor(args?.maxSteps) || DEFAULT_MAX_STEPS),
  );
  const timeoutMs =
    typeof args?.timeoutSeconds === "number" && args.timeoutSeconds > 0
      ? Math.min(1800, Math.max(30, args.timeoutSeconds)) * 1000
      : DEFAULT_TIMEOUT_MS;

  const lines: string[] = [];
  const emit = (event: SubagentEvent) => {
    extras.onSubagentEvent?.(event);
    if (extras.toolCallId && extras.onPartialOutput) {
      const line = `[${event.title}] ${event.status}${event.toolName ? ` ${event.toolName}` : ""}${event.message ? `: ${event.message.slice(0, 200)}` : ""}`;
      lines.push(line);
      extras.onPartialOutput({
        toolCallId: extras.toolCallId,
        contextItems: [
          {
            name: "Subagents",
            description: `${tasks.length} delegated task(s), max ${cap} in parallel`,
            content: lines.join("\n"),
          },
        ],
      });
    }
  };

  const subagentIds = tasks.map(() => uuidv4());
  tasks.forEach((task, i) =>
    emit({
      subagentId: subagentIds[i],
      parentToolCallId: extras.toolCallId,
      title: task.title?.trim() || `Subagent ${i + 1}`,
      status: "queued",
      message: task.prompt.slice(0, 200),
    }),
  );

  const results = await runWithParallelCap(tasks, cap, (index) =>
    runSubagent(
      tasks[index],
      index,
      subagentIds[index],
      extras,
      emit,
      maxSteps,
      timeoutMs,
    ),
  );

  const content = results
    .map(
      (r) =>
        `## ${r.title} (${r.model}, ${r.status}${r.toolCalls.length ? `, tools: ${r.toolCalls.join(", ")}` : ""})\n\n${r.report}`,
    )
    .join("\n\n---\n\n");
  const items: ContextItem[] = [
    {
      name: "Subagent reports",
      description: `${results.filter((r) => r.status === "done").length}/${results.length} subagent(s) completed (parallel cap ${cap})`,
      content,
    },
  ];
  return items;
};
