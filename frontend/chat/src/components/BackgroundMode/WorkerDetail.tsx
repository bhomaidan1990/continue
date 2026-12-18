import type { WorkerDiffArtifact } from "@continuedev/shared/fleet/diff";
import type { FleetEvent } from "@continuedev/shared/fleet/events";
import type {
  IntegrationCandidate,
  WorkerIntegration,
} from "@continuedev/shared/fleet/integration";
import {
  recoveryDecision,
  unknownOperations,
} from "@continuedev/shared/fleet/journal";
import { isResumable, recoveryLabel } from "@continuedev/shared/fleet/recovery";
import type { WorkerRecord } from "@continuedev/shared/fleet/types";
import { useContext, useEffect, useRef, useState } from "react";
import { IdeMessengerContext } from "../../context/IdeMessenger";
import { useWebviewListener } from "../../hooks/useWebviewListener";
import { DashboardStatusBadge } from "../dashboard/DashboardPrimitives";
import { Button } from "../ui";

type Tab = "transcript" | "result" | "artifacts";

const ROLE_LABEL: Record<NonNullable<FleetEvent["role"]>, string> = {
  parent: "Parent to worker",
  worker: "Worker",
  reviewer: "Reviewer",
  result: "Structured report",
};

const HIDDEN: FleetEvent["type"][] = ["worker.usage", "worker.result"];

function duration(from?: number, to?: number) {
  return from === undefined || to === undefined
    ? undefined
    : `${((to - from) / 1000).toFixed(1)}s`;
}

function Field({ label, value }: { label: string; value?: string | number }) {
  return (
    <div className="flex gap-2">
      <dt className="w-32 shrink-0 text-description">{label}</dt>
      <dd className="m-0 min-w-0">{value ?? "not reported"}</dd>
    </div>
  );
}

function TranscriptEntry({ event }: { event: FleetEvent }) {
  if (event.type === "worker.message") {
    return (
      <div
        data-testid="transcript-entry"
        data-kind="message"
        className="my-1 border-0 border-l-2 border-solid border-vsc-input-border pl-2"
      >
        <div className="text-xs font-medium text-description">
          {ROLE_LABEL[event.role ?? "worker"]}
        </div>
        <div className="max-h-60 overflow-auto whitespace-pre-wrap">
          {event.message}
        </div>
      </div>
    );
  }
  if (event.type === "worker.tool") {
    return (
      <div
        data-testid="transcript-entry"
        data-kind="tool"
        className="my-1 rounded border border-solid border-vsc-input-border bg-vsc-input-background px-2 py-1 font-mono text-xs"
      >
        <div>
          Tool {event.toolName} {event.status}
          {event.status === "started" && event.message
            ? `: ${event.message}`
            : ""}
        </div>
        {event.status !== "started" && event.message && (
          <details>
            <summary className="cursor-pointer text-description">
              output
            </summary>
            <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-all">
              {event.message}
            </pre>
          </details>
        )}
      </div>
    );
  }
  const text =
    event.type === "worker.approval"
      ? `Approval ${event.status} for ${event.toolName}`
      : event.type === "worker.steer"
        ? `Steering ${event.status}: ${event.message}`
        : event.type === "worker.phase"
          ? `Phase: ${event.phase}`
          : event.type === "worker.progress"
            ? event.message
            : `${event.type.replace("worker.", "")}${
                event.message ? `: ${event.message}` : ""
              }`;
  return (
    <div
      data-testid="transcript-entry"
      data-kind={event.type === "worker.progress" ? "progress" : "state"}
      className="text-xs text-description"
    >
      {text}
    </div>
  );
}

function ResultView({ worker }: { worker: WorkerRecord }) {
  const result = worker.outcome?.result;
  if (!result) {
    return (
      <div className="text-description">
        No structured result{worker.outcome ? "." : " yet."}
        {worker.outcome?.report && (
          <pre className="whitespace-pre-wrap">{worker.outcome.report}</pre>
        )}
      </div>
    );
  }
  if (result.status === "failed") {
    return (
      <dl className="m-0 text-sm" data-testid="worker-result">
        <Field label="Status" value="failed" />
        <Field
          label="Error"
          value={`${result.error.code}: ${result.error.message}`}
        />
      </dl>
    );
  }
  return (
    <div className="text-sm" data-testid="worker-result">
      <dl className="m-0">
        <Field label="Status" value={result.status} />
        <Field label="Summary" value={result.summary} />
        {result.status === "completed" && (
          <>
            <Field
              label="Confidence"
              value={`${Math.round(result.confidence * 100)}%`}
            />
            <Field
              label="Evidence"
              value={result.evidence.join(", ") || "none"}
            />
            <Field
              label="Files changed"
              value={result.filesChanged.join(", ") || "none"}
            />
          </>
        )}
      </dl>
      {result.status === "completed" && result.findings.length > 0 && (
        <>
          <h4 className="mb-1 mt-2">Findings</h4>
          <ul className="m-0 pl-4">
            {result.findings.map((finding, i) => (
              <li key={i}>
                {finding.claim}
                {finding.evidence.length > 0 && (
                  <span className="text-xs text-description">
                    {" "}
                    ({finding.evidence.join(", ")})
                  </span>
                )}
              </li>
            ))}
          </ul>
        </>
      )}
      {result.status === "blocked" && (
        <>
          <h4 className="mb-1 mt-2">Blockers</h4>
          <ul className="m-0 pl-4">
            {result.blockers.map((blocker, i) => (
              <li key={i}>{blocker}</li>
            ))}
          </ul>
          {result.requiredActions.length > 0 && (
            <>
              <h4 className="mb-1 mt-2">Required actions</h4>
              <ul className="m-0 pl-4">
                {result.requiredActions.map((action, i) => (
                  <li key={i}>{action}</li>
                ))}
              </ul>
            </>
          )}
        </>
      )}
    </div>
  );
}

function WorkerControls({ worker }: { worker: WorkerRecord }) {
  const ideMessenger = useContext(IdeMessengerContext);
  const [instruction, setInstruction] = useState("");
  const [error, setError] = useState<string>();
  // Historical workers get no steer/follow-up; an interrupted worker
  // resumes only through the explicit Resume action (#115).
  if (worker.historical) return null;
  const steer = worker.state === "running" || worker.state === "queued";
  if (!steer && worker.state !== "completed") return null;
  const label = steer ? "Send steering" : "Send follow-up";

  const send = async () => {
    const result = await ideMessenger.request(
      steer ? "fleet/steerWorker" : "fleet/followUpWorker",
      { workerId: worker.workerId, instruction },
    );
    if (result.status === "error") {
      setError(result.error);
      return;
    }
    setError(undefined);
    setInstruction("");
  };

  return (
    <div className="py-1" data-testid="worker-controls">
      <textarea
        aria-label={steer ? "Steering instruction" : "Follow-up instruction"}
        className="w-full rounded border border-solid border-vsc-input-border bg-vsc-input-background px-2 py-1 text-sm text-foreground"
        rows={2}
        value={instruction}
        placeholder={
          steer
            ? "Tell the worker what to change while it works"
            : "Ask the worker to continue from its last result"
        }
        onChange={(e) => setInstruction(e.target.value)}
      />
      <Button disabled={!instruction.trim()} onClick={() => void send()}>
        {label}
      </Button>
      {error && <div className="text-xs text-error">{error}</div>}
    </div>
  );
}

function SteeringList({ worker }: { worker: WorkerRecord }) {
  if (!worker.steering?.length) return null;
  const terminal = !["running", "queued"].includes(worker.state);
  return (
    <details className="py-1" open data-testid="worker-steering">
      <summary className="cursor-pointer">
        Steering ({worker.steering.length})
      </summary>
      <ul className="m-0 pl-4 text-xs">
        {worker.steering.map((item) => (
          <li key={item.steerId}>
            {item.instruction}{" "}
            <span className="text-description">
              {item.deliveredAt !== undefined
                ? `delivered ${new Date(item.deliveredAt).toLocaleTimeString()}`
                : terminal
                  ? "not delivered"
                  : "pending"}
            </span>
          </li>
        ))}
      </ul>
    </details>
  );
}

export function DiffView({ diff }: { diff: WorkerDiffArtifact }) {
  return (
    <div className="text-sm" data-testid="worker-diff">
      <dl className="m-0 text-xs">
        <Field label="Diff ref" value={diff.ref} />
        <Field label="Base revision" value={diff.baseRevision} />
        <Field label="Head revision" value={diff.headRevision} />
        <Field label="Branch" value={diff.branch} />
        <Field
          label="Changes"
          value={`${diff.totals.files} file(s), +${diff.totals.additions}/-${diff.totals.deletions}`}
        />
        <Field
          label="Uncommitted"
          value={diff.uncommitted ? "yes, kept in the assigned worktree" : "no"}
        />
        <Field label="Worker commits" value={diff.commits} />
        <Field label="Patch" value={diff.patchPath} />
        {!diff.validation.verified && (
          <Field
            label="Unverified reported"
            value={diff.validation.unverifiedFiles.join(", ")}
          />
        )}
      </dl>
      {diff.files.length ? (
        <ul className="m-0 pl-4 font-mono text-xs">
          {diff.files.map((file) => (
            <li key={file.path} data-testid="worker-diff-file">
              {file.previousPath ? `${file.previousPath} -> ` : ""}
              {file.path} ({file.status} +{file.additions}/-
              {file.deletions}
              {file.binary ? " binary" : ""})
            </li>
          ))}
        </ul>
      ) : (
        <div className="text-xs text-description">
          No changes against the base revision.
        </div>
      )}
    </div>
  );
}

/**
 * Human-controlled diff integration (#111). Preparing a candidate never
 * touches the main workspace; only the explicit confirm-accept action
 * applies changes, after showing the exact files and conflicts.
 */
function IntegrationControls({ worker }: { worker: WorkerRecord }) {
  const ideMessenger = useContext(IdeMessengerContext);
  const [candidate, setCandidate] = useState<IntegrationCandidate>();
  const [integration, setIntegration] = useState<WorkerIntegration>(
    worker.integration ?? { state: "pending" },
  );
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const diff = worker.diff;
  if (!diff) return null;
  const decided = ["accepted", "disposed"].includes(integration.state);
  // Historical workers can re-prepare a candidate from the registry
  // after a restart (#115); accept still needs a fresh candidate.
  const canPrepare =
    !decided && integration.state !== "rejected" && diff.files.length > 0;
  const canAccept =
    candidate !== undefined &&
    candidate.appliedWorkerIds.includes(worker.workerId) &&
    integration.state === "candidate";

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setError(undefined);
    try {
      await action();
    } catch (e) {
      setError(e instanceof Error ? e.message : `${e}`);
    } finally {
      setBusy(false);
    }
  };
  const prepare = () =>
    run(async () => {
      const result = await ideMessenger.request("fleet/prepareIntegration", {
        workerIds: [worker.workerId],
      });
      if (result.status === "error") throw new Error(result.error);
      setCandidate(result.content);
      const conflicts = result.content.conflicts.filter(
        (c) => c.workerId === worker.workerId,
      );
      setIntegration({
        state: conflicts.length ? "conflict" : "candidate",
        candidateId: result.content.candidateId,
        conflicts: conflicts.length ? conflicts : undefined,
        mainHead: result.content.mainHead,
      });
    });
  const accept = () =>
    run(async () => {
      const result = await ideMessenger.request("fleet/acceptIntegration", {
        candidateId: candidate!.candidateId,
        workerId: worker.workerId,
      });
      if (result.status === "error") throw new Error(result.error);
      setCandidate(result.content);
      setConfirming(false);
      setIntegration({
        state: "accepted",
        candidateId: result.content.candidateId,
        decidedAt: result.content.acceptedAt,
        mainHead: result.content.mainHead,
      });
    });
  const reject = () =>
    run(async () => {
      const result = await ideMessenger.request("fleet/rejectIntegration", {
        workerId: worker.workerId,
      });
      if (result.status === "error") throw new Error(result.error);
      setConfirming(false);
      setIntegration(result.content);
    });
  const dispose = () =>
    run(async () => {
      const result = await ideMessenger.request("fleet/disposeIntegration", {
        workerId: worker.workerId,
      });
      if (result.status === "error") throw new Error(result.error);
      setIntegration({ state: "disposed", decidedAt: Date.now() });
    });

  return (
    <div className="py-1 text-xs" data-testid="worker-integration">
      <div>
        Integration: <strong>{integration.state}</strong>
        {integration.state === "pending" && " (main workspace not modified)"}
        {integration.state === "rejected" &&
          " (diff and worktree retained for inspection)"}
        {integration.state === "accepted" &&
          " (applied to the main workspace by your accept)"}
        {worker.historical &&
          " (restored after restart; prepare a fresh candidate to decide)"}
      </div>
      {integration.conflicts?.map((conflict) => (
        <div
          key={conflict.ref}
          className="text-error"
          data-testid="integration-conflict"
        >
          Conflict in {conflict.files.join(", ")}: {conflict.reason}
        </div>
      ))}
      {candidate && integration.state !== "accepted" && (
        <div className="text-description" data-testid="integration-candidate">
          Candidate {candidate.candidateId.slice(0, 8)} against main{" "}
          {candidate.mainHead.slice(0, 8)}: {candidate.totals.files} file(s), +
          {candidate.totals.additions}/-
          {candidate.totals.deletions}, worktree {candidate.path}
        </div>
      )}
      {!diff.files.length && (
        <div className="text-description">
          Nothing to integrate: the diff is empty.
        </div>
      )}
      <div className="flex flex-wrap gap-1 py-1">
        {canPrepare && (
          <Button
            disabled={busy}
            onClick={() => void prepare()}
            data-testid="integration-prepare"
          >
            {candidate ? "Re-prepare candidate" : "Prepare candidate"}
          </Button>
        )}
        {canAccept && !confirming && (
          <Button
            disabled={busy}
            onClick={() => setConfirming(true)}
            data-testid="integration-accept"
          >
            Accept changes
          </Button>
        )}
        {!decided &&
          integration.state !== "rejected" &&
          diff.files.length > 0 && (
            <Button
              disabled={busy}
              onClick={() => void reject()}
              data-testid="integration-reject"
            >
              Reject
            </Button>
          )}
        {(integration.state === "rejected" ||
          integration.state === "accepted") && (
          <Button
            disabled={busy}
            onClick={() => void dispose()}
            data-testid="integration-dispose"
          >
            Dispose worktree and diff
          </Button>
        )}
      </div>
      {confirming && candidate && (
        <div
          className="rounded border border-solid border-vsc-input-border px-2 py-1"
          data-testid="integration-confirm"
        >
          <div>
            Apply these changes to the main workspace working tree? This does
            not commit.
          </div>
          <ul className="m-0 pl-4 font-mono">
            {candidate.files.map((file) => (
              <li key={file.path}>
                {file.path} (+{file.additions}/-{file.deletions})
              </li>
            ))}
          </ul>
          {candidate.conflicts.length > 0 && (
            <div className="text-error">
              Conflicting worker patches are excluded and stay unapplied:{" "}
              {candidate.conflicts.map((c) => c.ref).join(", ")}
            </div>
          )}
          <div className="flex gap-1 py-1">
            <Button
              disabled={busy}
              onClick={() => void accept()}
              data-testid="integration-confirm-accept"
            >
              Confirm accept
            </Button>
            <Button disabled={busy} onClick={() => setConfirming(false)}>
              Cancel
            </Button>
          </div>
        </div>
      )}
      {error && <div className="text-error">{error}</div>}
    </div>
  );
}

/**
 * Execution journal (#113): every tool operation with its state and
 * recovery metadata. Unknown operations had ambiguous outcomes after
 * an interruption; they were not re-executed and need manual review.
 */
export function OperationsView({ worker }: { worker: WorkerRecord }) {
  const operations = worker.operations ?? [];
  if (!operations.length) return null;
  const unknown = unknownOperations(operations);
  return (
    <details
      className="py-1"
      open={unknown.length > 0}
      data-testid="worker-operations"
    >
      <summary className="cursor-pointer">
        Operations ({operations.length})
        {unknown.length
          ? `, ${unknown.length} unknown, manual review needed`
          : ""}
      </summary>
      {unknown.length > 0 && (
        <div className="text-xs text-error" data-testid="worker-unknown-ops">
          {unknown.length} operation(s) have unknown outcomes after
          interruption. They were not re-executed; inspect the workspace and
          diff before deciding what to do.
        </div>
      )}
      <ul className="m-0 pl-4 text-xs">
        {operations.map((operation) => (
          <li key={operation.operationId} data-testid="worker-operation">
            {operation.toolName}: {operation.state} ({operation.idempotency},{" "}
            {operation.recoverability})
            {operation.resultRef && (
              <span className="text-description">
                {" "}
                result {operation.resultRef}
              </span>
            )}
            {operation.state === "unknown" && (
              <div className="text-description">
                Recovery: {recoveryDecision(operation).action}.{" "}
                {recoveryDecision(operation).reason}
              </div>
            )}
            {operation.errorSummary && (
              <div className="text-description">{operation.errorSummary}</div>
            )}
          </li>
        ))}
      </ul>
    </details>
  );
}

/**
 * Latest safe execution checkpoint (#114): boundary, progress, budget
 * consumption, journal/event position and whether it is restorable.
 */
export function CheckpointView({ worker }: { worker: WorkerRecord }) {
  const checkpoint = worker.checkpoint;
  if (!checkpoint) return null;
  const validation = worker.checkpointValidation;
  return (
    <details
      className="py-1"
      open={validation?.restorable === false}
      data-testid="worker-checkpoint"
    >
      <summary className="cursor-pointer">
        Checkpoint ({checkpoint.boundary}
        {validation
          ? validation.restorable
            ? ", restorable"
            : ", not restorable"
          : ""}
        )
      </summary>
      <dl className="m-0 text-xs">
        <Field
          label="Captured"
          value={new Date(checkpoint.createdAt).toLocaleTimeString()}
        />
        <Field label="Attempt" value={checkpoint.attempt} />
        <Field label="State" value={checkpoint.progress.state} />
        <Field label="Step" value={checkpoint.progress.step} />
        <Field label="Tool calls" value={checkpoint.progress.toolCalls} />
        <Field
          label="Tokens in/out"
          value={`${checkpoint.budget.use.inputTokens}/${checkpoint.budget.use.outputTokens}`}
        />
        <Field
          label="Journal position"
          value={`${checkpoint.journal.operationCount} operation(s)${
            checkpoint.journal.lastOperationState
              ? `, last ${checkpoint.journal.lastOperationState}`
              : ""
          }`}
        />
        <Field label="Event position" value={checkpoint.session.eventSeq} />
        <Field label="Worktree" value={checkpoint.workspace?.path} />
        <Field label="Branch" value={checkpoint.workspace?.branch} />
        <Field
          label="Pending approval"
          value={checkpoint.pendingApproval?.toolName}
        />
      </dl>
      {validation && !validation.restorable && (
        <div
          className="text-xs text-error"
          data-testid="worker-checkpoint-reasons"
        >
          Not restorable: {validation.reasons.join("; ")}
        </div>
      )}
    </details>
  );
}

/**
 * Restart recovery (#115): classification, explicit reasons, unknown
 * operation warning, and the human Resume action. Resume never
 * auto-approves a pending tool approval; it is re-presented.
 */
export function RecoveryView({ worker }: { worker: WorkerRecord }) {
  const ideMessenger = useContext(IdeMessengerContext);
  const [busy, setBusy] = useState(false);
  const [resumed, setResumed] = useState(false);
  const [error, setError] = useState<string>();
  const recovery = worker.recovery;
  if (!recovery) return null;
  const unknown = unknownOperations(worker.operations);
  const canResume = worker.historical && isResumable(recovery) && !resumed;
  const resume = async () => {
    setBusy(true);
    setError(undefined);
    try {
      const result = await ideMessenger.request("fleet/resumeWorker", {
        workerId: worker.workerId,
      });
      if (result.status === "error") throw new Error(result.error);
      setResumed(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : `${e}`);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="py-1 text-xs" data-testid="worker-recovery">
      <div>
        Recovery: <strong>{recoveryLabel(recovery.state)}</strong>
        {recovery.boundary && ` (checkpoint ${recovery.boundary})`}
      </div>
      {recovery.reasons.map((reason) => (
        <div
          key={reason}
          className={
            recovery.state === "unrecoverable"
              ? "text-error"
              : "text-description"
          }
          data-testid="worker-recovery-reason"
        >
          {reason}
        </div>
      ))}
      {unknown.length > 0 && (
        <div className="text-error" data-testid="worker-recovery-unknown">
          {unknown.length} unknown operation(s) block resume until manual
          review: {unknown.map((op) => op.toolName).join(", ")}. They were not
          re-executed.
        </div>
      )}
      {canResume && (
        <div className="py-1">
          <Button
            disabled={busy}
            onClick={() => void resume()}
            data-testid="worker-resume"
          >
            {recovery.state === "pending-approval"
              ? "Resume and re-present approval"
              : "Resume worker"}
          </Button>
          <div className="text-description">
            Starts a new attempt from the checkpoint. Completed operations are
            not repeated
            {recovery.state === "pending-approval"
              ? "; the pending approval is asked again before anything runs."
              : "."}
          </div>
        </div>
      )}
      {resumed && (
        <div className="text-description" data-testid="worker-resumed">
          Resume started; watch the worker state and approval prompts.
        </div>
      )}
      {error && <div className="text-error">{error}</div>}
    </div>
  );
}

function ArtifactsView({ worker }: { worker: WorkerRecord }) {
  const result = worker.outcome?.result;
  const artifacts =
    result && result.status !== "failed" ? result.artifacts : [];
  if (!artifacts.length && !worker.diff) {
    return <div className="text-description">No artifacts.</div>;
  }
  return (
    <>
      {artifacts.map((artifact) => (
        <details key={artifact.ref} open data-testid="worker-artifact">
          <summary className="cursor-pointer">
            {artifact.kind}{" "}
            {artifact.kind === "diff" ? artifact.ref : artifact.ref.slice(0, 8)}
          </summary>
          {artifact.kind === "diff" && worker.diff ? (
            <DiffView diff={worker.diff} />
          ) : (
            <pre className="max-h-80 overflow-auto whitespace-pre-wrap">
              {worker.outcome?.report}
            </pre>
          )}
        </details>
      ))}
      {worker.diff &&
        !artifacts.some((artifact) => artifact.kind === "diff") && (
          <details open data-testid="worker-artifact">
            <summary className="cursor-pointer">diff {worker.diff.ref}</summary>
            <DiffView diff={worker.diff} />
          </details>
        )}
    </>
  );
}

export function WorkerDetail({
  worker,
  onBack,
}: {
  worker: WorkerRecord;
  onBack: () => void;
}) {
  const ideMessenger = useContext(IdeMessengerContext);
  const [events, setEvents] = useState<FleetEvent[]>([]);
  const [tab, setTab] = useState<Tab>("transcript");
  const lastSeq = useRef(0);
  const chain = useRef(Promise.resolve());

  const fetchMore = () => {
    chain.current = chain.current.then(async () => {
      const result = await ideMessenger
        .request("fleet/events", {
          runId: worker.runId,
          afterSeq: lastSeq.current,
        })
        .catch(() => undefined);
      if (result?.status !== "success" || !result.content.length) return;
      lastSeq.current = result.content.at(-1)!.seq;
      const mine = result.content.filter(
        (event) => event.workerId === worker.workerId,
      );
      if (mine.length) setEvents((prev) => [...prev, ...mine]);
    });
  };

  useEffect(fetchMore, [ideMessenger, worker.runId, worker.workerId]);
  useWebviewListener(
    "fleet/event",
    async (event) => {
      if (event.workerId === worker.workerId) fetchMore();
    },
    [ideMessenger, worker.runId, worker.workerId],
  );

  const attempt = worker.attempts.at(-1)!;
  const usage = attempt.usage;
  const tabs: { id: Tab; label: string }[] = [
    { id: "transcript", label: "Transcript" },
    { id: "result", label: "Result" },
    { id: "artifacts", label: "Artifacts" },
  ];

  return (
    <section
      aria-label={`Worker ${worker.config.title}`}
      data-testid="worker-detail"
      className="text-sm"
    >
      <div className="flex items-center gap-2 py-1">
        <button
          type="button"
          onClick={onBack}
          className="cursor-pointer border-0 bg-transparent px-0 text-xs text-description underline hover:text-foreground"
        >
          Back to fleet
        </button>
        <DashboardStatusBadge status={worker.state} />
        <strong className="min-w-0 flex-1 truncate">
          {worker.config.title}
        </strong>
        {worker.phase && (
          <span className="text-xs text-description">{worker.phase}</span>
        )}
      </div>
      <details className="py-1">
        <summary className="cursor-pointer">Instructions</summary>
        <pre className="max-h-40 overflow-auto whitespace-pre-wrap">
          {worker.config.prompt}
        </pre>
        {[...(worker.config.files ?? []), ...(worker.config.directories ?? [])]
          .length > 0 && (
          <div className="text-xs text-description">
            Scope:{" "}
            {[
              ...(worker.config.files ?? []),
              ...(worker.config.directories ?? []),
            ].join(", ")}
          </div>
        )}
      </details>
      <details className="py-1" data-testid="worker-usage">
        <summary className="cursor-pointer">Usage and context</summary>
        <dl className="m-0 text-xs">
          <Field label="Source" value={usage?.source} />
          <Field label="Provider" value={usage?.provider} />
          <Field label="Model" value={usage?.model ?? worker.config.model} />
          <Field label="Model calls" value={usage?.modelCalls} />
          <Field label="Tool calls" value={usage?.toolCalls} />
          <Field label="Input tokens" value={usage?.inputTokens} />
          <Field label="Output tokens" value={usage?.outputTokens} />
          <Field label="Context window" value={usage?.contextWindow} />
          <Field
            label="Context used"
            value={
              usage?.contextUtilization === undefined
                ? undefined
                : `${Math.round(usage.contextUtilization * 100)}%`
            }
          />
          <Field
            label="Cost"
            value={
              usage?.costUsd === undefined
                ? undefined
                : `$${usage.costUsd.toFixed(4)}`
            }
          />
          <Field label="Pool" value={worker.resource?.poolId} />
          <Field
            label="Profile"
            value={worker.config.profile ?? "researcher"}
          />
          <Field
            label="External resources"
            value={worker.config.externalResources?.join(", ")}
          />
          <Field label="Worktree" value={worker.workspace?.path} />
          <Field label="Worktree branch" value={worker.workspace?.branch} />
        </dl>
      </details>
      {(worker.diff || worker.diffError) && (
        <details className="py-1" open data-testid="worker-changes">
          <summary className="cursor-pointer">
            Changes
            {worker.diff
              ? ` (${worker.diff.totals.files} file(s), +${worker.diff.totals.additions}/-${worker.diff.totals.deletions})`
              : ""}
          </summary>
          {worker.diff ? (
            <>
              <DiffView diff={worker.diff} />
              <IntegrationControls
                key={`${worker.workerId}-${worker.diff.ref}`}
                worker={worker}
              />
            </>
          ) : (
            <div className="text-xs text-error">
              Diff collection failed, worktree kept: {worker.diffError}
            </div>
          )}
        </details>
      )}
      <details className="py-1" data-testid="worker-attempts">
        <summary className="cursor-pointer">
          Attempts ({worker.attempts.length})
        </summary>
        <ul className="m-0 pl-4 text-xs">
          {worker.attempts.map((a) => (
            <li key={a.attemptId}>
              #{a.number} {a.reason}
              {a.instruction && `: ${a.instruction}`}
              {a.startedAt !== undefined &&
                `, queued ${duration(a.queuedAt, a.startedAt)}`}
              {a.endedAt !== undefined &&
                `, ran ${duration(a.startedAt ?? a.queuedAt, a.endedAt)}`}
              {a.termination &&
                `, ${a.termination.kind}${
                  a.termination.reason ? `: ${a.termination.reason}` : ""
                }`}
              {a.outcome?.result && (
                <div className="text-description">
                  {a.outcome.result.status}
                  {a.outcome.result.status === "failed"
                    ? `: ${a.outcome.result.error.message}`
                    : `: ${a.outcome.result.summary}`}
                </div>
              )}
            </li>
          ))}
        </ul>
      </details>
      <RecoveryView worker={worker} />
      <OperationsView worker={worker} />
      <CheckpointView worker={worker} />
      <SteeringList worker={worker} />
      <WorkerControls key={worker.state} worker={worker} />
      <div role="tablist" className="flex gap-1 py-1">
        {tabs.map(({ id, label }) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={tab === id}
            onClick={() => setTab(id)}
            className={`cursor-pointer rounded border border-solid px-2 py-0.5 text-xs ${
              tab === id
                ? "border-[#7c8cff] bg-[#e3e7f7] text-foreground dark:border-[#4b56a8] dark:bg-[#1d2340]"
                : "border-vsc-input-border bg-transparent text-description hover:text-foreground"
            }`}
          >
            {label}
          </button>
        ))}
      </div>
      <div role="tabpanel">
        {tab === "transcript" &&
          (events.length ? (
            events
              .filter((event) => !HIDDEN.includes(event.type))
              .map((event) => <TranscriptEntry key={event.seq} event={event} />)
          ) : (
            <div className="text-description">No events yet.</div>
          ))}
        {tab === "result" && <ResultView worker={worker} />}
        {tab === "artifacts" && <ArtifactsView worker={worker} />}
      </div>
    </section>
  );
}
