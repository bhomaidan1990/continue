// Design adapted from aaif-goose/goose (Apache-2.0) subagents: expandable
// subagent cards with live tool calls. Clean-room implementation reusing
// Continue's BackgroundMode/AgentActivityBar area; no goose code/branding.
import type { SubagentApprovalRequest, SubagentEvent } from "core";
import { useContext, useRef, useState } from "react";
import { useStore } from "react-redux";
import { IdeMessengerContext } from "../../context/IdeMessenger";
import { useWebviewListener } from "../../hooks/useWebviewListener";
import { selectActiveTools } from "../../redux/selectors/selectActiveTools";
import { RootState } from "../../redux/store";
import { sanitizePermissionMode } from "core/tools/permissions/permissionModes";
import { evaluateToolPolicy } from "../../redux/thunks/evaluateToolPolicies";

interface SubagentCard {
  id: string;
  title: string;
  model?: string;
  status: SubagentEvent["status"];
  lines: string[];
}

interface PendingApproval {
  key: string;
  request: SubagentApprovalRequest;
  resolve: (result: { approved: boolean; reason?: string }) => void;
}

const STATUS_LABEL: Record<SubagentEvent["status"], string> = {
  queued: "queued",
  running: "running",
  awaiting_approval: "waiting for approval",
  tool_call: "running tool",
  done: "done",
  error: "error",
};

/**
 * Live subagent cards + approval prompts.
 *
 * Approval inheritance: a subagent tool call is evaluated with exactly the
 * parent's mode, per-tool settings, group settings and pinned definitions
 * (the same evaluateToolPolicy the parent loop uses). Auto-approved only if
 * the parent would auto-approve; Manual mode shows Approve/Reject here;
 * disabled/plan-mode/non-active tools are denied. Never more permissive.
 */
export function SubagentPanel() {
  const ideMessenger = useContext(IdeMessengerContext);
  const store = useStore<RootState>();
  const [cards, setCards] = useState<SubagentCard[]>([]);
  const [pending, setPending] = useState<PendingApproval[]>([]);
  const pendingRef = useRef<PendingApproval[]>([]);

  useWebviewListener("subagent/event", async (event) => {
    setCards((prev) => {
      const line = `${event.status}${event.toolName ? ` ${event.toolName}` : ""}${event.message ? `: ${event.message}` : ""}`;
      const existing = prev.find((c) => c.id === event.subagentId);
      if (!existing) {
        return [
          ...prev.slice(-11),
          {
            id: event.subagentId,
            title: event.title,
            model: event.model,
            status: event.status,
            lines: [line],
          },
        ];
      }
      return prev.map((c) =>
        c.id === event.subagentId
          ? {
              ...c,
              title: event.title,
              model: event.model ?? c.model,
              status: event.status,
              lines: [...c.lines.slice(-49), line],
            }
          : c,
      );
    });
  });

  useWebviewListener(
    "subagent/requestApproval",
    async (request): Promise<{ approved: boolean; reason?: string }> => {
      const state = store.getState();
      const mode = state.session.mode ?? "agent";
      if (mode === "chat") {
        return { approved: false, reason: "Tools are disabled in Chat mode" };
      }
      // Preprocess args (e.g. resolved paths) like the parent loop, so
      // arg-dependent policies (file access, terminal) see the same inputs.
      let processedArgs: Record<string, unknown> | undefined;
      try {
        const pre = await ideMessenger.request("tools/preprocessArgs", {
          toolName: request.toolName,
          args: request.args,
        });
        if (pre.status === "success") {
          processedArgs = pre.content.preprocessedArgs;
        }
      } catch {
        processedArgs = undefined;
      }
      const { policy } = await evaluateToolPolicy(
        ideMessenger,
        selectActiveTools(state),
        {
          toolCallId: `${request.subagentId}-${request.toolName}`,
          toolCall: {
            id: `${request.subagentId}-${request.toolName}`,
            type: "function",
            function: {
              name: request.toolName,
              arguments: JSON.stringify(request.args),
            },
          },
          status: "generated",
          parsedArgs: request.args,
          processedArgs,
        },
        state.ui.toolSettings,
        state.config.config.tools,
        state.ui.toolGroupSettings,
        mode,
        state.ui.approvedToolDefinitions,
        {
          mode: sanitizePermissionMode(state.ui.permissionMode),
          rules: state.ui.permissionRules ?? [],
          autonomousOptedIn:
            state.ui.autonomousOptInSessionId !== null &&
            state.ui.autonomousOptInSessionId === state.session.id,
          sessionId: state.session.id,
        },
      );
      if (policy === "allowedWithoutPermission") {
        return { approved: true };
      }
      if (policy === "disabled") {
        return {
          approved: false,
          reason: `${request.toolName} is disabled by the parent tool policy/mode`,
        };
      }
      // allowedWithPermission (Manual): ask the user on the card.
      return new Promise((resolve) => {
        const entry: PendingApproval = {
          key: `${request.subagentId}-${Date.now()}-${Math.random()}`,
          request,
          resolve,
        };
        pendingRef.current = [...pendingRef.current, entry];
        setPending(pendingRef.current);
      });
    },
    [ideMessenger, store],
  );

  const decide = (key: string, approved: boolean) => {
    const entry = pendingRef.current.find((p) => p.key === key);
    pendingRef.current = pendingRef.current.filter((p) => p.key !== key);
    setPending(pendingRef.current);
    entry?.resolve(
      approved
        ? { approved: true }
        : { approved: false, reason: "User rejected the subagent tool call" },
    );
  };

  if (cards.length === 0 && pending.length === 0) {
    return null;
  }
  const running = cards.filter(
    (c) => c.status !== "done" && c.status !== "error",
  ).length;

  return (
    <div className="px-2 py-1" data-testid="subagent-panel">
      <div className="text-description-muted flex items-center justify-between text-xs">
        <span>
          Subagents: {running} running, {cards.length - running} finished
          {pending.length > 0 ? ` — ${pending.length} approval(s) needed` : ""}
        </span>
        {running === 0 && pending.length === 0 && (
          <button
            className="underline"
            onClick={() => setCards([])}
            title="Dismiss subagent cards"
          >
            dismiss
          </button>
        )}
      </div>
      {pending.map((p) => (
        <div
          key={p.key}
          className="my-1 rounded border border-yellow-500/60 px-2 py-1 text-xs"
          data-testid="subagent-approval"
        >
          <div>
            <strong>{p.request.title}</strong> wants to run{" "}
            <strong>{p.request.displayTitle ?? p.request.toolName}</strong>
          </div>
          <pre className="max-h-24 overflow-auto whitespace-pre-wrap break-all">
            {JSON.stringify(p.request.args, null, 2).slice(0, 2000)}
          </pre>
          <div className="flex gap-2 py-1">
            <button
              className="rounded bg-blue-600 px-2 py-0.5 text-white"
              onClick={() => decide(p.key, true)}
            >
              Approve
            </button>
            <button
              className="rounded border px-2 py-0.5"
              onClick={() => decide(p.key, false)}
            >
              Reject
            </button>
          </div>
        </div>
      ))}
      {cards.map((card) => (
        <details
          key={card.id}
          className="my-1 rounded border px-2 py-1 text-xs"
          data-testid="subagent-card"
        >
          <summary className="cursor-pointer">
            {card.title}
            {card.model ? ` (${card.model})` : ""} — {STATUS_LABEL[card.status]}
          </summary>
          <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-all">
            {card.lines.join("\n")}
          </pre>
        </details>
      ))}
    </div>
  );
}
