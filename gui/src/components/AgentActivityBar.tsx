import { StopIcon } from "@heroicons/react/24/solid";
import { ChatHistoryItem, ToolCallState } from "core";
import { useEffect, useState } from "react";
import { useAppDispatch, useAppSelector } from "../redux/hooks";
import { cancelStream } from "../redux/thunks/cancelStream";

const activeStatuses: ToolCallState["status"][] = [
  "generating",
  "generated",
  "calling",
];

function describeActivity(
  history: ChatHistoryItem[],
  toolTitles: Map<string, string>,
) {
  const turnStart = history.findLastIndex(
    (item) => item.message.role === "user",
  );
  const turn = history.slice(turnStart + 1);
  const toolCalls = turn.flatMap((item) => item.toolCallStates ?? []);
  const finished = toolCalls.filter((call) => call.status === "done").length;
  const active = toolCalls.findLast((call) =>
    activeStatuses.includes(call.status),
  );
  const last = turn[turn.length - 1];

  if (active) {
    const name = active.toolCall.function?.name ?? "tool";
    const title = toolTitles.get(name) ?? name.replaceAll("_", " ");
    if (active.status === "generated") {
      return {
        label: `Waiting for your approval: ${title}`,
        finished,
        needsUser: true,
      };
    }
    return {
      label:
        active.status === "calling" ? `Running ${title}` : `Preparing ${title}`,
      finished,
      needsUser: false,
    };
  }
  if (!last || last.isGatheringContext) {
    return { label: "Gathering context", finished, needsUser: false };
  }
  if (last.message.role === "thinking") {
    return { label: "Thinking", finished, needsUser: false };
  }
  return { label: "Writing", finished, needsUser: false };
}

function formatElapsed(ms: number) {
  const seconds = Math.floor(ms / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

export function AgentActivityBar({
  waitingForModel,
}: {
  waitingForModel: boolean;
}) {
  const dispatch = useAppDispatch();
  const isStreaming = useAppSelector((state) => state.session.isStreaming);
  const history = useAppSelector((state) => state.session.history);
  const tools = useAppSelector((state) => state.config.config.tools);
  const [startedAt, setStartedAt] = useState<number | null>(null);
  const [now, setNow] = useState(Date.now());

  useEffect(() => {
    setStartedAt(isStreaming ? Date.now() : null);
  }, [isStreaming]);

  useEffect(() => {
    if (!startedAt) {
      return;
    }
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [startedAt]);

  if (waitingForModel) {
    return (
      <div className="agent-activity-bar" data-testid="agent-activity-bar">
        <span className="agent-activity-pulse" />
        <span className="agent-activity-label">
          Waiting for the model to load, your message will be sent
        </span>
      </div>
    );
  }

  if (!isStreaming || !startedAt) {
    return null;
  }

  const toolTitles = new Map(
    tools.map((tool) => [
      tool.function.name,
      tool.displayTitle ?? tool.function.name,
    ]),
  );
  const { label, finished, needsUser } = describeActivity(history, toolTitles);

  return (
    <div
      className={`agent-activity-bar${needsUser ? "needs-user" : ""}`}
      data-testid="agent-activity-bar"
    >
      <span className="agent-activity-pulse" />
      <span className="agent-activity-label">{label}</span>
      {finished > 0 && (
        <span className="agent-activity-meta">
          {finished} step{finished === 1 ? "" : "s"} done
        </span>
      )}
      <span className="agent-activity-meta">
        {formatElapsed(now - startedAt)}
      </span>
      <button
        className="agent-activity-stop"
        onClick={() => void dispatch(cancelStream())}
        title="Stop"
      >
        <StopIcon className="h-3 w-3" />
        Stop
      </button>
    </div>
  );
}
