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
import {
  profileToolNames,
  WORKER_PROFILES,
} from "@continuedev/shared/fleet/profiles";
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
import { FleetOverview, useFleetRuns } from "./FleetOverview";
import { ImageRename } from "./ImageRename";

type SubagentCard = Omit<SubagentCardRecord, "createdAt" | "updatedAt"> & {
  restored?: boolean;
};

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

const ROLE_LABEL = {
  lead: "Lead",
  worker: "Worker",
  reviewer: "Read-only reviewer",
};

const PHASE_LABEL = {
  work: "Work",
  review: "Independent review",
  findings: "Findings",
  revision: "Revision",
  escalation: "Escalation",
  synthesis: "Synthesis",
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
          Workers propose changes. A read-only reviewer can request one
          revision. You decide which edits to accept in Review.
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
  const awaiting = useRef(new Map<string, string | SubagentApprovalRequest>());
  const runs = useFleetRuns(sessionId);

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
          const restored = new Map(
            result.content
              .filter((c) => c.sessionId === sessionId)
              .map((c) => [c.id, { ...c, restored: true }]),
          );
          const live = prev.map((card) => {
            const saved = restored.get(card.id);
            if (!saved) return card;
            restored.delete(card.id);
            const overlap = saved.lines.findIndex((_, start) =>
              saved.lines
                .slice(start)
                .every((line, i) => line === card.lines[i]),
            );
            const earlier =
              overlap < 0 ? saved.lines : saved.lines.slice(0, overlap);
            return {
              ...saved,
              ...card,
              model: card.model ?? saved.model,
              lines: [...earlier, ...card.lines].slice(-50),
            };
          });
          return [...restored.values(), ...live].slice(-50);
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
    if (event.sessionId) {
      if (event.sessionId !== sessionId) return;
    } else if (
      !event.resumed &&
      (!event.parentToolCallId ||
        findToolCallById(session.history, event.parentToolCallId)?.toolCall
          .function.name !== BuiltInToolNames.Delegate)
    ) {
      return;
    }
    if (event.status === "awaiting_approval" && event.toolName) {
      awaiting.current.set(event.subagentId, event.toolName);
    } else {
      awaiting.current.delete(event.subagentId);
    }
    if (pendingRef.current.length) {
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
            reason: "Subagent is no longer waiting for approval",
          }),
        );
      }
    }
    setCards((prev) => {
      const line = `${event.status}${event.toolName ? ` ${event.toolName}` : ""}${event.message ? `: ${event.message}` : ""}`;
      const existing = prev.find((c) => c.id === event.subagentId);
      const card: SubagentCard = {
        ...existing,
        ...event,
        id: event.subagentId,
        restored: false,
        model: event.model ?? existing?.model,
        lines: [...(existing?.lines.slice(-49) ?? []), line],
      };
      return existing
        ? prev.map((c) => (c === existing ? card : c))
        : [...prev.slice(-49), card];
    });
  });

  const canApprove = (request: SubagentApprovalRequest, claim = false) => {
    const current = store.getState();
    // #109: the worker profile is the ceiling. Read-only tools are always
    // approvable; write/shell tools only when the profile grants them
    // (implementer/integrator writes, approved test commands). A
    // researcher asking to write is denied here as well as in the runtime.
    const profile = request.profile
      ? WORKER_PROFILES[request.profile]
      : undefined;
    const profileAllows = profile
      ? profileToolNames(profile).includes(request.toolName)
      : request.readonly;
    return (
      profileAllows &&
      awaiting.current.get(request.subagentId) ===
        (claim ? request.toolName : request) &&
      (!request.sessionId || request.sessionId === sessionId) &&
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
      if (!canApprove(request, true)) {
        return {
          approved: false,
          reason: "No active delegation in this session",
        };
      }
      awaiting.current.set(request.subagentId, request);
      // Preprocess args (e.g. resolved paths) like the parent loop, so
      // arg-dependent policies (file access, terminal) see the same inputs.
      const pre = await ideMessenger
        .request("tools/preprocessArgs", {
          toolName: request.toolName,
          args: request.args,
        })
        .catch(() => undefined);
      if (pre?.status !== "success" || pre.content.errorReason) {
        return { approved: false, reason: "Tool preprocessing failed" };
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
          processedArgs: pre.content.preprocessedArgs,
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

  if (cards.length === 0 && pending.length === 0 && runs.length === 0) {
    // Recipes must be reachable before the first run exists (#116):
    // the empty state shows setup plus the fleet recipes section.
    return expanded ? (
      <div className="px-2 py-1" data-testid="subagent-panel">
        <SubagentSetup />
        <FleetOverview runs={runs} sessionId={sessionId} />
        <ImageRename />
      </div>
    ) : null;
  }
  const active = cards.filter(
    (c) =>
      c.status !== "done" && c.status !== "error" && c.status !== "cancelled",
  ).length;
  const queued = cards.filter((card) => card.status === "queued").length;
  const cardsById = new Map(cards.map((card) => [card.id, card]));
  function ownerLabel(id?: string) {
    if (!id) return;
    const owner = cardsById.get(id);
    return owner ? `Owner: ${owner.title} (${id.slice(0, 8)})` : `Owner: ${id}`;
  }

  return (
    <div
      className="px-2 py-1 [overflow-wrap:anywhere]"
      data-testid="subagent-panel"
    >
      <div className="flex items-center justify-between text-xs text-description">
        <span role="status" aria-atomic="true">
          Subagents: {active - queued} running
          {queued > 0 && `, ${queued} queued`}, {cards.length - active} finished
          {pending.length > 0 ? `, ${pending.length} approval(s) needed` : ""}
        </span>
        {active === 0 && pending.length === 0 && (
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
          role="group"
          aria-label={`Approval for ${p.request.title}`}
          className="my-2 rounded border border-solid border-vsc-input-border px-3 py-2 text-sm"
          data-testid="subagent-approval"
        >
          <div>
            <strong>{p.request.title}</strong>
            {p.request.profile ? ` (${p.request.profile} profile)` : ""} wants
            to run{" "}
            <strong>{p.request.displayTitle ?? p.request.toolName}</strong>
          </div>
          {ownerLabel(cardsById.get(p.request.subagentId)?.ownerId)}
          <pre className="max-h-24 overflow-auto whitespace-pre-wrap break-all">
            {JSON.stringify(p.request.args, null, 2)}
          </pre>
          <div className="flex gap-2 py-1">
            <button
              type="button"
              className="cursor-pointer rounded bg-vsc-input-background px-3 py-2 text-foreground hover:underline"
              onClick={() => decide(p.key, true)}
            >
              Approve
            </button>
            <button
              type="button"
              className="cursor-pointer rounded border border-solid border-vsc-input-border px-3 py-2 text-foreground hover:underline"
              onClick={() => decide(p.key, false)}
            >
              Reject
            </button>
          </div>
        </div>
      ))}
      {expanded !== false && (
        <FleetOverview runs={runs} sessionId={sessionId} />
      )}
      {expanded !== false && <ImageRename />}
      {expanded !== false &&
        cards
          .filter((card) => !runs.length || card.restored)
          .map((card) => (
            <details
              key={card.id}
              className="my-2 rounded border border-solid border-vsc-input-border px-3 py-2 text-sm"
              data-testid="subagent-card"
            >
              <summary className="cursor-pointer">
                <strong>
                  {card.role && ROLE_LABEL[card.role] !== card.title
                    ? `${ROLE_LABEL[card.role]}: `
                    : ""}
                  {card.title}
                </strong>
                {" - "}
                {STATUS_LABEL[card.status]}
                {card.restored && " (restored)"}
                <span className="block text-xs text-description">
                  {[
                    card.phase && PHASE_LABEL[card.phase],
                    ownerLabel(card.ownerId),
                    card.revision !== undefined &&
                      `Revision ${card.revision} of 1`,
                    card.model,
                  ]
                    .filter(Boolean)
                    .join(" | ")}
                </span>
                <span className="block whitespace-pre-wrap">
                  {card.lines
                    .at(-1)
                    ?.replace(/^\w+(?::? |$)/, (prefix) =>
                      prefix.startsWith(card.status) ? "" : prefix,
                    )}
                </span>
              </summary>
              <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-all">
                {card.lines.join("\n")}
              </pre>
            </details>
          ))}
      {expanded && !active && !pending.length && !runs.length && (
        <SubagentSetup />
      )}
    </div>
  );
}
