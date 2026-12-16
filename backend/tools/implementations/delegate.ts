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
import { killTerminalProcess } from "../../util/processTerminalStates";
import {
  BuiltInToolNames,
  CLIENT_TOOLS_IMPLS,
} from "@continuedev/shared/tools/builtIn";
import { getDurableAuditLog } from "../../audit/durableAuditLog";
import {
  classifyToolRisk,
  redactArgSummary,
} from "@continuedev/shared/tools/permissions/permissionModes";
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
  status: "done" | "error" | "cancelled";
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
 * Active delegate trees in this core process, keyed by tree id.
 * Parent Stop reaches children two ways, both ending here:
 *   1. `extras.abortSignal` (in-process callers / scheduler / tests);
 *   2. the "subagent/cancel" protocol message -> cancelSubagentTrees()
 *      (GUI Stop: cancelStream cannot abort an in-flight tools/call,
 *      so it explicitly cancels every tree; this core serves one user).
 * Cancelling a tree aborts each child's AbortController, which ends
 * its model stream, rejects any pending approval fail-closed, kills a
 * running terminal tool process, and prevents queued children and
 * further tool calls from starting. Trees unregister in a finally, so
 * a finished/cancelled tree leaves no registry entry behind.
 */
interface ActiveSubagentTree {
  controller: AbortController;
  parentToolCallId?: string;
  childIds: Set<string>;
}

const activeSubagentTrees = new Map<string, ActiveSubagentTree>();

export function cancelSubagentTrees(filter?: {
  parentToolCallId?: string;
}): number {
  let cancelled = 0;
  for (const tree of activeSubagentTrees.values()) {
    if (
      filter?.parentToolCallId &&
      tree.parentToolCallId !== filter.parentToolCallId
    ) {
      continue;
    }
    if (!tree.controller.signal.aborted) {
      tree.controller.abort();
      cancelled++;
    }
  }
  return cancelled;
}

export function getActiveSubagentIds(): Set<string> {
  const ids = new Set<string>();
  for (const tree of activeSubagentTrees.values()) {
    for (const id of tree.childIds) {
      ids.add(id);
    }
  }
  return ids;
}

export function activeSubagentTreeCount(): number {
  return activeSubagentTrees.size;
}

export class SubagentCancelledError extends Error {
  constructor() {
    super("Subagent cancelled by parent Stop");
    this.name = "SubagentCancelledError";
  }
}

/**
 * Race a promise against an abort signal. The losing promise gets a
 * swallow-handler so a late rejection (e.g. a tool that finishes after
 * cancellation) never surfaces as an unhandled rejection, and its
 * result is discarded - in particular a late approval can never cause
 * a tool to execute after Stop.
 */
export function raceAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(new SubagentCancelledError());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new SubagentCancelledError());
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

/**
 * Approval inheritance, core-side fallback: when no GUI approval channel is
 * wired (headless/tests), only read-only tools whose default policy needs no
 * permission may run. Anything else is denied rather than silently allowed,
 * so a subagent is never more permissive than a Manual-mode parent.
 */
async function requestApprovalInner(
  extras: ToolExtras,
  request: {
    subagentId: string;
    title: string;
    tool: Tool;
    args: Record<string, unknown>;
  },
  signal?: AbortSignal,
): Promise<{ approved: boolean; reason?: string }> {
  // Cancelled before asking: never prompt, never approve.
  if (signal?.aborted) {
    return { approved: false, reason: "Cancelled by parent Stop" };
  }
  if (extras.requestSubagentApproval) {
    try {
      const pending = extras.requestSubagentApproval({
        subagentId: request.subagentId,
        title: request.title,
        toolName: request.tool.function.name,
        displayTitle: request.tool.displayTitle,
        readonly: request.tool.readonly,
        args: request.args,
      });
      // Parent Stop while the prompt is open denies fail-closed; a
      // late GUI approval is discarded by raceAbort, never executed.
      return signal ? await raceAbort(pending, signal) : await pending;
    } catch (e) {
      if (e instanceof SubagentCancelledError || signal?.aborted) {
        return { approved: false, reason: "Cancelled by parent Stop" };
      }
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

/**
 * 3F->3D wiring: every subagent approval decision (approved/denied/
 * cancelled) is appended to the durable audit log. An approval only
 * executes after the append succeeds; audit failure downgrades it to a
 * fail-closed denial. Denials/cancellations stay denied even if the
 * append fails.
 */
export async function requestApproval(
  extras: ToolExtras,
  request: {
    subagentId: string;
    title: string;
    tool: Tool;
    args: Record<string, unknown>;
  },
  signal?: AbortSignal,
  auditSink: (entry: {
    timestamp: number;
    toolName: string;
    risk: ReturnType<typeof classifyToolRisk>;
    mode: "manual";
    reason: "subagent-approved" | "subagent-denied" | "subagent-cancelled";
    outcome: "approved" | "denied";
    argSummary: string;
  }) => void = (entry) => {
    getDurableAuditLog().append(entry);
  },
): Promise<{ approved: boolean; reason?: string }> {
  const decision = await requestApprovalInner(extras, request, signal);
  const cancelled =
    !decision.approved &&
    (signal?.aborted || decision.reason === "Cancelled by parent Stop");
  try {
    auditSink({
      timestamp: Date.now(),
      toolName: request.tool.function.name,
      risk: classifyToolRisk(request.tool.function.name, {
        readonly: request.tool.readonly,
      }),
      mode: "manual",
      reason: decision.approved
        ? "subagent-approved"
        : cancelled
          ? "subagent-cancelled"
          : "subagent-denied",
      outcome: decision.approved ? "approved" : "denied",
      argSummary: redactArgSummary(request.tool.function.name, request.args),
    });
  } catch {
    if (decision.approved) {
      return {
        approved: false,
        reason: "Durable audit unavailable; denied fail-closed",
      };
    }
  }
  return decision;
}

async function runSubagent(
  task: SubagentTask,
  index: number,
  subagentId: string,
  extras: ToolExtras,
  emit: (event: SubagentEvent) => void,
  maxSteps: number,
  timeoutMs: number,
  treeSignal: AbortSignal,
): Promise<SubagentResult> {
  const title = task.title?.trim() || `Subagent ${index + 1}`;
  const toolCalls: string[] = [];
  let terminalEmitted = false;
  const emitTerminal = (
    status: "done" | "error" | "cancelled",
    model: string | undefined,
    message: string,
  ) => {
    if (terminalEmitted) {
      return;
    }
    terminalEmitted = true;
    emit({
      subagentId,
      parentToolCallId: extras.toolCallId,
      title,
      model,
      status,
      message,
    });
  };
  const cancelledResult = (model: string): SubagentResult => {
    const report = `Subagent cancelled by parent Stop. Tools used: ${toolCalls.join(", ") || "none"}.`;
    emitTerminal("cancelled", model, report);
    return { title, model, status: "cancelled", report, toolCalls };
  };

  // Queued child whose tree was stopped before a parallel slot freed:
  // never call the model, never prompt for approval.
  if (treeSignal.aborted) {
    return cancelledResult(task.model ?? "unknown");
  }

  let model: ILLM;
  try {
    model = selectSubagentModel(extras, task.model);
  } catch (e) {
    const report = e instanceof Error ? e.message : `${e}`;
    emitTerminal("error", undefined, report);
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

  // Child controller: aborted by parent Stop (tree) or by its own
  // timeout; `cancelReason` keeps the two outcomes distinguishable.
  const abort = new AbortController();
  let cancelReason: "parent" | "timeout" | undefined;
  const onTreeAbort = () => {
    cancelReason = "parent";
    abort.abort();
  };
  if (treeSignal.aborted) {
    onTreeAbort();
  } else {
    treeSignal.addEventListener("abort", onTreeAbort, { once: true });
  }
  const timer = setTimeout(() => {
    cancelReason = "timeout";
    abort.abort();
  }, timeoutMs);
  let finalText = "";
  try {
    for (let step = 0; step < maxSteps; step++) {
      if (abort.signal.aborted) {
        throw new SubagentCancelledError();
      }
      let text = "";
      const calls: ToolCall[] = [];
      const stream = model.streamChat(messages, abort.signal, {
        tools: tools.length > 0 ? tools : undefined,
      });
      // Manual iteration raced against abort: a provider that ignores
      // the signal (or hangs) cannot keep a stopped child alive.
      const iterator = stream[Symbol.asyncIterator]();
      try {
        for (;;) {
          const next = await raceAbort(iterator.next(), abort.signal);
          if (next.done) {
            break;
          }
          const chunk = next.value;
          if (chunk.role === "assistant" || chunk.role === "thinking") {
            text += messageText(chunk.content);
            if (chunk.toolCalls?.length) {
              mergeToolCallDeltas(calls, chunk.toolCalls);
            }
          }
        }
      } catch (e) {
        // Fire-and-forget: return() queues behind a pending next() in
        // an async generator, so awaiting it would deadlock exactly
        // the hanging-provider case cancellation exists for.
        try {
          void iterator.return?.(undefined as any)?.catch?.(() => {});
        } catch {
          // Provider cleanup is best-effort; cancellation already won.
        }
        throw e;
      }
      if (abort.signal.aborted) {
        throw new SubagentCancelledError();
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
        if (abort.signal.aborted) {
          throw new SubagentCancelledError();
        }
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
            // Redacted summary only (3D audit pattern): raw arg values
            // must not land in live card lines or the persisted card.
            // The approval prompt itself still receives full args.
            message: redactArgSummary(tool.function.name, parsedArgs),
          });
          const approval = await requestApproval(
            extras,
            { subagentId, title, tool, args: parsedArgs },
            abort.signal,
          );
          if (abort.signal.aborted) {
            // Stop won over a (possibly late) approval: do not execute.
            throw new SubagentCancelledError();
          }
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
            const onAbortKill = () => {
              // Best-effort: kill a running terminal process owned by
              // this inner tool call; other tools are raced/discarded.
              void killTerminalProcess(call.id).catch(() => {});
            };
            abort.signal.addEventListener("abort", onAbortKill, {
              once: true,
            });
            try {
              const result = await raceAbort(
                executeTool(tool, call, {
                  ...extras,
                  llm: model,
                  tool,
                  toolCallId: call.id,
                  subagentDepth: (extras.subagentDepth ?? 0) + 1,
                  abortSignal: abort.signal,
                  onPartialOutput: undefined,
                }),
                abort.signal,
              );
              output = result.errorMessage
                ? `Error: ${result.errorMessage}`
                : result.contextItems
                    .map((item) => item.content)
                    .join("\n\n") || "(no output)";
            } finally {
              abort.signal.removeEventListener("abort", onAbortKill);
            }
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
    if (cancelReason === "parent" || treeSignal.aborted) {
      return cancelledResult(modelName);
    }
    const report =
      cancelReason === "timeout" || abort.signal.aborted
        ? `Subagent timed out after ${Math.round(timeoutMs / 1000)}s. Tools used: ${toolCalls.join(", ") || "none"}.`
        : `Subagent failed: ${e instanceof Error ? e.message : e}`;
    emitTerminal("error", modelName, report);
    return { title, model: modelName, status: "error", report, toolCalls };
  } finally {
    clearTimeout(timer);
    treeSignal.removeEventListener("abort", onTreeAbort);
  }

  if (treeSignal.aborted) {
    return cancelledResult(modelName);
  }
  const report = truncate(
    finalText || "(subagent returned no report)",
    MAX_REPORT_CHARS,
  );
  emitTerminal("done", modelName, report.slice(0, 500));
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
    // Persist first (write-ahead, 2.1 pattern): the queued card is on
    // disk before any child runs, and every transition - including
    // cancelled - is recorded even if the GUI is gone. A store failure
    // must not kill the tree; cards are display state, not settlement.
    try {
      extras.subagentCardSink?.record(event, {
        sessionId: extras.sessionId,
      });
    } catch (e) {
      console.warn(`Failed to persist subagent card: ${e}`);
    }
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

  // Tree controller: linked to the parent's abort signal (when the
  // caller provides one) and registered so "subagent/cancel" (GUI
  // Stop) can reach it. Unregistered in the finally below - a stopped
  // or finished tree leaves nothing behind.
  const treeController = new AbortController();
  const onParentAbort = () => treeController.abort();
  if (extras.abortSignal?.aborted) {
    treeController.abort();
  } else {
    extras.abortSignal?.addEventListener("abort", onParentAbort, {
      once: true,
    });
  }
  const subagentIds = tasks.map(() => uuidv4());
  const treeId = uuidv4();
  activeSubagentTrees.set(treeId, {
    controller: treeController,
    parentToolCallId: extras.toolCallId,
    childIds: new Set(subagentIds),
  });
  tasks.forEach((task, i) =>
    emit({
      subagentId: subagentIds[i],
      parentToolCallId: extras.toolCallId,
      title: task.title?.trim() || `Subagent ${i + 1}`,
      status: "queued",
      message: task.prompt.slice(0, 200),
    }),
  );

  let results: SubagentResult[];
  try {
    results = await runWithParallelCap(tasks, cap, (index) =>
      runSubagent(
        tasks[index],
        index,
        subagentIds[index],
        extras,
        emit,
        maxSteps,
        timeoutMs,
        treeController.signal,
      ),
    );
  } finally {
    activeSubagentTrees.delete(treeId);
    extras.abortSignal?.removeEventListener("abort", onParentAbort);
  }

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
