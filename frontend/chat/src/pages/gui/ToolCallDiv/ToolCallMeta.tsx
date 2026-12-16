import { ToolCallState } from "@continuedev/shared";
import { useEffect, useState } from "react";

export function describeToolCallMeta(state: ToolCallState, now: number) {
  const parts: string[] = [];
  const shown = (state.output ?? []).filter((item) => !item.hidden);
  if (state.status === "done" && shown.length > 1) {
    parts.push(`${shown.length} results`);
  } else if (
    state.status === "done" &&
    shown.length === 1 &&
    shown[0].content
  ) {
    const lines = shown[0].content.split("\n").length;
    parts.push(`${lines} line${lines === 1 ? "" : "s"}`);
  }
  if (state.startedAt && (state.endedAt || state.status === "calling")) {
    const ms = (state.endedAt ?? now) - state.startedAt;
    parts.push(`${(ms / 1000).toFixed(1)}s`);
  }
  return parts.join(" · ");
}

export function ToolCallMeta({
  toolCallState,
}: {
  toolCallState: ToolCallState;
}) {
  const [now, setNow] = useState(Date.now());
  const running = toolCallState.status === "calling";
  useEffect(() => {
    if (!running) {
      return;
    }
    const timer = setInterval(() => setNow(Date.now()), 100);
    return () => clearInterval(timer);
  }, [running]);
  const text = describeToolCallMeta(toolCallState, running ? now : Date.now());
  if (!text) {
    return null;
  }
  const [head, ...rest] = text.split(" · ");
  const headIsResult = /results?$/.test(head);
  return (
    <span
      className="whitespace-nowrap text-xs text-description"
      data-testid="tool-call-meta"
    >
      <span className={headIsResult ? "text-success" : undefined}>{head}</span>
      {rest.length > 0 ? ` · ${rest.join(" · ")}` : ""}
    </span>
  );
}
