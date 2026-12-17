// Design adapted from aaif-goose/goose (Apache-2.0) subagents: expandable
// subagent cards with live tool calls. Clean-room implementation reusing
// Continue's BackgroundMode/AgentActivityBar area; no goose code/branding.
import type {
  SubagentApprovalRequest,
  SubagentCardRecord,
  SubagentEvent,
} from "@continuedev/shared";
import { applyToolOverrides } from "@continuedev/shared/tools/applyToolOverrides";
import { BuiltInToolNames } from "@continuedev/shared/tools/builtIn";
import { useContext, useEffect, useRef, useState } from "react";
import { useStore } from "react-redux";
import { useNavigate } from "react-router-dom";
import { IdeMessengerContext } from "../../context/IdeMessenger";
import { useWebviewListener } from "../../hooks/useWebviewListener";
import { useAppDispatch, useAppSelector } from "../../redux/hooks";
import { selectActiveTools } from "../../redux/selectors/selectActiveTools";
import { selectSelectedChatModel } from "../../redux/slices/configSlice";
import { setMode } from "../../redux/slices/sessionSlice";
import { RootState } from "../../redux/store";
import { sanitizePermissionMode } from "@continuedev/shared/tools/permissions/permissionModes";
import { evaluateToolPolicy } from "../../redux/thunks/evaluateToolPolicies";
import { findToolCallById } from "../../redux/util";
import { CONFIG_ROUTES } from "../../util/navigation";
import { useMainEditor } from "../mainInput/TipTapEditor/MainEditorProvider";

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
  cancelled: "cancelled",
};

function SubagentSetup() {
  const ideMessenger = useContext(IdeMessengerContext);
  const dispatch = useAppDispatch();
  const navigate = useNavigate();
  const { mainEditor } = useMainEditor();
  const enabled = useAppSelector(
    (state) => state.config.config.experimental?.enableSubagents,
  );
  const mode = useAppSelector((state) => state.session.mode);
  const model = useAppSelector(selectSelectedChatModel);
  const tools = useAppSelector(selectActiveTools);
  const canDelegate = applyToolOverrides(
    tools,
    model?.toolOverrides,
  ).tools.some((tool) => tool.function.name === BuiltInToolNames.Delegate);

  function setup(
    title: string,
    action: string,
    run: () => void,
    disabled = false,
  ) {
    return (
      <section className="mx-auto max-w-sm px-3 py-5 text-center text-sm">
        <strong>{title}</strong>
        <p className="text-description">
          Subagents work on separate tasks and follow your tool permissions.
        </p>
        <button
          type="button"
          className="cursor-pointer rounded border border-solid border-vsc-input-border bg-vsc-input-background px-3 py-2 text-sm text-foreground hover:underline disabled:opacity-50"
          disabled={disabled}
          onClick={run}
        >
          {action}
        </button>
      </section>
    );
  }
  if (!enabled) {
    return setup("Subagents are disabled", "Enable subagents", () =>
      ideMessenger.post("config/updateSharedConfig", { enableSubagents: true }),
    );
  }
  if (mode !== "agent") {
    return setup("Delegation requires Agent mode", "Switch to Agent mode", () =>
      dispatch(setMode("agent")),
    );
  }
  if (!model) {
    return setup(
      "Select a chat model to delegate",
      "Open Models",
      () => void navigate(CONFIG_ROUTES.MODELS),
    );
  }
  if (!canDelegate) {
    return setup(
      "The delegate tool is unavailable. Check tools and model overrides.",
      "Open Tools",
      () => void navigate(CONFIG_ROUTES.TOOLS),
    );
  }
  return setup(
    "Ready to delegate",
    "Insert sample delegation",
    () => {
      mainEditor
        ?.chain()
        .focus("end")
        .insertContent({
          type: "paragraph",
          content: [
            {
              type: "text",
              text: "Use the delegate tool for two independent read-only tasks: summarize the project structure and identify how to run the tests. Combine the findings without changing any files.",
            },
          ],
        })
        .run();
    },
    !mainEditor,
  );
}

/**
 * Live subagent cards + approval prompts.
 *
 * Approval inheritance: a subagent tool call is evaluated with exactly the
 * parent's mode, per-tool settings, group settings and pinned definitions
 * (the same evaluateToolPolicy the parent loop uses). Auto-approved only if
 * the parent would auto-approve; Manual mode shows Approve/Reject here;
 * disabled/plan-mode/non-active tools are denied. Never more permissive.
 */
export function SubagentPanel({ expanded }: { expanded?: boolean }) {
  const ideMessenger = useContext(IdeMessengerContext);
  const store = useStore<RootState>();
  const sessionId = useAppSelector((state) => state.session.id);
  const [cards, setCards] = useState<SubagentCard[]>([]);
  const [pending, setPending] = useState<PendingApproval[]>([]);
  const pendingRef = useRef<PendingApproval[]>([]);
  const awaiting = useRef(new Set<string>());

  // Restore persisted cards across restart (3F). Core reconciles any
  // card left non-terminal by the previous process to "cancelled";
  // restored cards are inert history and never resume execution or an
  // approval. Live events for the same id merge over the restored card.
  useEffect(() => {
    let alive = true;
    ideMessenger
      .request("subagent/cards", { sessionId })
      .then((result) => {
        if (!alive || result.status !== "success") {
          return;
        }
        setCards((prev) => {
          const liveIds = new Set(prev.map((c) => c.id));
          const restored = result.content
            .filter(
              (c: SubagentCardRecord) =>
                c.sessionId === sessionId && !liveIds.has(c.id),
            )
            .map((c: SubagentCardRecord) => ({
              id: c.id,
              title: c.title,
              model: c.model,
              status: c.status,
              lines: c.lines,
            }));
          return [...restored, ...prev].slice(-12);
        });
      })
      .catch(() => {});
    return () => {
      alive = false;
      awaiting.current.clear();
      pendingRef.current.forEach((p) =>
        p.resolve({ approved: false, reason: "Session closed" }),
      );
    };
  }, [ideMessenger, sessionId]);

  useWebviewListener("subagent/event", async (event) => {
    const session = store.getState().session;
    if (session.id !== sessionId) return;
    if ("sessionId" in event && event.sessionId) {
      if (event.sessionId !== sessionId) return;
    } else if (
      !event.parentToolCallId ||
      findToolCallById(session.history, event.parentToolCallId)?.toolCall
        .function.name !== BuiltInToolNames.Delegate
    ) {
      return;
    }
    if (event.status === "awaiting_approval") {
      awaiting.current.add(event.subagentId);
    } else {
      awaiting.current.delete(event.subagentId);
    }
    if (event.status === "cancelled" || event.status === "error") {
      // Tree cleanup in the GUI: a stopped/finished subagent must not
      // leave an approval prompt hanging (core already denied it
      // fail-closed; this resolves the local promise the same way).
      const orphaned = pendingRef.current.filter(
        (p) => p.request.subagentId === event.subagentId,
      );
      if (orphaned.length > 0) {
        pendingRef.current = pendingRef.current.filter(
          (p) => p.request.subagentId !== event.subagentId,
        );
        setPending(pendingRef.current);
        orphaned.forEach((p) =>
          p.resolve({
            approved: false,
            reason: "Subagent cancelled by parent Stop",
          }),
        );
      }
    }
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

  const canApprove = (request: SubagentApprovalRequest) => {
    const current = store.getState();
    return (
      awaiting.current.has(request.subagentId) &&
      (!("sessionId" in request) ||
        !request.sessionId ||
        request.sessionId === sessionId) &&
      current.session.id === sessionId &&
      current.session.mode === "agent" &&
      current.config.config.experimental?.enableSubagents
    );
  };

  useWebviewListener(
    "subagent/requestApproval",
    async (request): Promise<{ approved: boolean; reason?: string }> => {
      const state = store.getState();
      const mode = state.session.mode ?? "agent";
      if (!canApprove(request)) {
        return {
          approved: false,
          reason: "No active delegation in this session",
        };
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
      if (!canApprove(request)) {
        return { approved: false, reason: "Delegation is no longer active" };
      }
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
    [ideMessenger, store, sessionId],
  );

  const decide = (key: string, approved: boolean) => {
    const entry = pendingRef.current.find((p) => p.key === key);
    pendingRef.current = pendingRef.current.filter((p) => p.key !== key);
    setPending(pendingRef.current);
    entry?.resolve(
      approved && canApprove(entry.request)
        ? { approved: true }
        : { approved: false, reason: "User rejected the subagent tool call" },
    );
  };

  if (cards.length === 0 && pending.length === 0) {
    return expanded ? <SubagentSetup /> : null;
  }
  const running = cards.filter(
    (c) =>
      c.status !== "done" && c.status !== "error" && c.status !== "cancelled",
  ).length;

  return (
    <div className="px-2 py-1" data-testid="subagent-panel">
      {expanded && !running && !pending.length && <SubagentSetup />}
      <div className="flex items-center justify-between text-xs text-description">
        <span role="status">
          Subagents: {running} running, {cards.length - running} finished
          {pending.length > 0 ? `, ${pending.length} approval(s) needed` : ""}
        </span>
        {running === 0 && pending.length === 0 && (
          <button
            className="underline"
            onClick={() => setCards([])}
            title="Hide subagent cards until this session is reopened"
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
      {expanded !== false &&
        cards.map((card) => (
          <details
            key={card.id}
            className="my-1 rounded border px-2 py-1 text-xs"
            data-testid="subagent-card"
          >
            <summary className="cursor-pointer">
              {card.title}
              {card.model ? ` (${card.model})` : ""} ·{" "}
              {STATUS_LABEL[card.status]}
            </summary>
            <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-all">
              {card.lines.join("\n")}
            </pre>
          </details>
        ))}
    </div>
  );
}
