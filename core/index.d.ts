import type {
  IDE,
  ILLM,
  FetchFunction,
  Tool,
  SubagentEvent,
  SubagentApprovalRequest,
  ToolCall,
  ContextItem,
  ContinueConfig,
} from "@continuedev/shared";
import type { CodebaseIndexer } from "./indexing/CodebaseIndexer";

export * from "@continuedev/shared";

export interface ToolExtras {
  ide: IDE;
  llm: ILLM;
  fetch: FetchFunction;
  tool: Tool;
  toolCallId?: string;
  /** 0 for the parent agent; subagents run at depth 1 and cannot delegate. */
  subagentDepth?: number;
  /**
   * Parent cancellation (user Stop). The delegate tool links its tree
   * AbortController to this signal so stopping the parent aborts every
   * child stream, pending approval and inner tool call. Absent = the
   * tree is still cancellable via the core subagent registry
   * ("subagent/cancel" protocol message).
   */
  abortSignal?: AbortSignal;
  /** Chat session id, stamped onto persisted subagent cards. */
  sessionId?: string;
  /**
   * Sink for persisted subagent cards. Core injects the file store;
   * absent in tests/headless callers that do not want persistence.
   * Implementations must not throw into the delegate loop.
   */
  subagentCardSink?: {
    record: (event: SubagentEvent, opts?: { sessionId?: string }) => unknown;
  };
  onSubagentEvent?: (event: SubagentEvent) => void;
  /**
   * Ask the GUI to approve a subagent tool call under the parent's exact
   * policy (mode + per-tool settings). Absent = fail-closed in core.
   */
  requestSubagentApproval?: (
    request: SubagentApprovalRequest,
  ) => Promise<{ approved: boolean; reason?: string }>;
  /**
   * Executes a subagent's inner tool call (injected by Core to avoid a
   * callTool <-> delegate import cycle). Falls back to dynamic import.
   */
  subagentToolExecutor?: (
    tool: Tool,
    toolCall: ToolCall,
    extras: ToolExtras,
  ) => Promise<{ contextItems: ContextItem[]; errorMessage?: string }>;
  onPartialOutput?: (params: {
    toolCallId: string;
    contextItems: ContextItem[];
  }) => void;
  config: ContinueConfig;
  codeBaseIndexer?: CodebaseIndexer;
}
