// Design adapted from aaif-goose/goose (Apache-2.0) permission settings
// (ui/desktop/src/components/settings/{mode,permission}). Reimplemented in
// Continue's component style; no goose branding.
import type { AuditListResult } from "@continuedev/shared/contracts/audit";
import {
  PermissionMode,
  sanitizePermissionMode,
  validatePermissionRule,
} from "@continuedev/shared/tools/permissions/permissionModes";
import { useCallback, useContext, useEffect, useState } from "react";
import { IdeMessengerContext } from "../../../context/IdeMessenger";
import Alert from "../../../components/gui/Alert";
import { Button, Card, EmptyState } from "../../../components/ui";
import { useAppDispatch, useAppSelector } from "../../../redux/hooks";
import {
  addPermissionRule,
  clearAutonomousOptIn,
  clearPermissionRules,
  optInAutonomous,
  removePermissionRule,
  setPermissionMode,
} from "../../../redux/slices/uiSlice";
import { ConfigHeader } from "../components/ConfigHeader";

const MODE_DESCRIPTIONS: Record<PermissionMode, string> = {
  manual:
    "Ask before every tool call, including reads. Remembered allow rules still apply.",
  smart:
    "Auto-approve read-only tools (read_file, grep_search, …). Ask before writes, shell commands, network access and unknown/MCP tools. Tools you explicitly set to auto-approve in Tools settings are respected.",
  autonomous:
    "Auto-approve built-in tools, including writes and shell commands, without asking. MCP tools still require their pinned per-tool approval. Requires explicit opt-in for each session.",
};

export function PermissionsSection() {
  const dispatch = useAppDispatch();
  const mode = useAppSelector((store) =>
    sanitizePermissionMode(store.ui.permissionMode),
  );
  const rules = useAppSelector((store) => store.ui.permissionRules ?? []);
  const auditLog = useAppSelector((store) => store.ui.permissionAuditLog ?? []);
  const sessionId = useAppSelector((store) => store.session.id);
  const optedIn = useAppSelector(
    (store) =>
      store.ui.autonomousOptInSessionId !== null &&
      store.ui.autonomousOptInSessionId === store.session.id,
  );

  const ideMessenger = useContext(IdeMessengerContext);
  const [durableAudit, setDurableAudit] = useState<AuditListResult | null>(
    null,
  );
  const [auditError, setAuditError] = useState<string | undefined>();
  const refreshAudit = useCallback(async () => {
    try {
      const result = await ideMessenger.request("audit/list", { limit: 50 });
      if (result.status === "success") {
        setDurableAudit(result.content);
        setAuditError(undefined);
      } else {
        setAuditError(result.error);
      }
    } catch (e) {
      setAuditError(e instanceof Error ? e.message : String(e));
    }
  }, [ideMessenger]);
  useEffect(() => {
    void refreshAudit();
  }, [refreshAudit, auditLog.length]);

  const [toolName, setToolName] = useState("");
  const [decision, setDecision] = useState<"allow" | "deny">("allow");
  const [argPattern, setArgPattern] = useState("");
  const [formError, setFormError] = useState<string | undefined>();

  const addRule = () => {
    const candidate = {
      toolName: toolName.trim(),
      decision,
      argPattern: argPattern.trim() || undefined,
    };
    const error = validatePermissionRule(candidate);
    if (error) {
      setFormError(error);
      return;
    }
    setFormError(undefined);
    dispatch(
      addPermissionRule({
        ...candidate,
        id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`,
        createdAt: Date.now(),
      }),
    );
    setToolName("");
    setArgPattern("");
  };

  return (
    <>
      <ConfigHeader
        title="Permissions"
        subtext="Approval mode, remembered rules and durable permission audit log"
        className="mb-2"
      />
      <div className="mb-4 space-y-6">
        <section>
          <h3 className="my-0 text-sm font-medium">Permission mode</h3>
          <div className="mt-2 flex gap-2">
            {(["manual", "smart", "autonomous"] as PermissionMode[]).map(
              (m) => (
                <Button
                  key={m}
                  variant={mode === m ? "primary" : "ghost"}
                  size="sm"
                  onClick={() => dispatch(setPermissionMode(m))}
                >
                  {m === "manual"
                    ? "Manual"
                    : m === "smart"
                      ? "Smart"
                      : "Autonomous"}
                </Button>
              ),
            )}
          </div>
          <p className="mt-2 text-xs text-description">
            {MODE_DESCRIPTIONS[mode]}
          </p>
          {mode === "autonomous" && (
            <Alert type="warning" size="sm">
              <span className="text-xs">
                Autonomous mode runs writes and shell commands without asking.
                It is never enabled by default and must be opted into for each
                session. MCP trust and tool-definition pinning are never
                bypassed.
              </span>
              <div className="mt-2">
                {optedIn ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => dispatch(clearAutonomousOptIn())}
                  >
                    Opted in for this session — click to revoke
                  </Button>
                ) : (
                  <Button
                    variant="primary"
                    size="sm"
                    onClick={() => dispatch(optInAutonomous(sessionId))}
                  >
                    I understand — enable Autonomous for this session
                  </Button>
                )}
              </div>
            </Alert>
          )}
        </section>

        <section>
          <h3 className="my-0 text-sm font-medium">Remembered rules</h3>
          <p className="mt-1 text-xs text-description">
            Allow/deny per tool. For run_terminal_command an optional argument
            pattern matches a command prefix (e.g. "git status") or glob (e.g.
            "npm run *"). Deny rules win over allow rules and over Autonomous
            mode. Rules persist across sessions.
          </p>
          {rules.length === 0 ? (
            <Card>
              <EmptyState message="No remembered rules. Use Always allow / Always deny on a pending tool call, or add one below." />
            </Card>
          ) : (
            <div className="space-y-1">
              {rules.map((rule) => (
                <div
                  key={rule.id}
                  className="flex items-center gap-2 rounded bg-gray-50 bg-opacity-5 px-2 py-1 text-xs"
                >
                  <span
                    className={
                      rule.decision === "allow" ? "text-success" : "text-error"
                    }
                  >
                    {rule.decision}
                  </span>
                  <code>{rule.toolName}</code>
                  {rule.argPattern && <code>{rule.argPattern}</code>}
                  <Button
                    variant="ghost"
                    size="sm"
                    className="ml-auto"
                    onClick={() => dispatch(removePermissionRule(rule.id))}
                  >
                    Remove
                  </Button>
                </div>
              ))}
              <Button
                variant="ghost"
                size="sm"
                onClick={() => dispatch(clearPermissionRules())}
              >
                Clear all rules
              </Button>
            </div>
          )}
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <input
              className="rounded border border-input bg-input px-2 py-1 text-xs"
              placeholder="Tool name (e.g. run_terminal_command)"
              value={toolName}
              onChange={(e) => setToolName(e.target.value)}
            />
            <select
              className="rounded border border-input bg-input px-2 py-1 text-xs"
              value={decision}
              onChange={(e) => setDecision(e.target.value as "allow" | "deny")}
            >
              <option value="allow">allow</option>
              <option value="deny">deny</option>
            </select>
            <input
              className="rounded border border-input bg-input px-2 py-1 text-xs"
              placeholder="Shell arg pattern (optional)"
              value={argPattern}
              onChange={(e) => setArgPattern(e.target.value)}
            />
            <Button variant="primary" size="sm" onClick={addRule}>
              Add rule
            </Button>
          </div>
          {formError && <p className="mt-1 text-xs text-error">{formError}</p>}
        </section>

        <section>
          <h3 className="my-0 text-sm font-medium">Permission audit log</h3>
          <p className="mt-1 text-xs text-description">
            Durable, append-only, hash-chained log in
            ~/.continue/audit/permission-audit.jsonl (auto-approvals, asks and
            denials). An auto-approval only runs after its entry is recorded; if
            the log is unavailable it degrades to ask-first. Argument values are
            never recorded; shell commands are redacted and truncated. There is
            no clear button by design.
          </p>
          {auditError && (
            <Alert type="warning" size="sm">
              <span className="text-xs">
                Durable audit unavailable ({auditError}). Auto-approvals will
                ask first until it recovers.
              </span>
            </Alert>
          )}
          {durableAudit && !durableAudit.verification.ok && (
            <Alert type="warning" size="sm">
              <span className="text-xs">
                Audit chain verification failed:{" "}
                {durableAudit.verification.error}. Auto-approvals will ask
                first; move the log file aside manually to recover.
              </span>
            </Alert>
          )}
          {durableAudit && (
            <p className="mt-1 text-xs text-description">
              {durableAudit.total} entries · chain{" "}
              {durableAudit.verification.ok ? "verified" : "FAILED"} (
              {durableAudit.verification.checked} checked)
            </p>
          )}
          {(() => {
            const entries = durableAudit
              ? [...durableAudit.entries].reverse()
              : [...auditLog].reverse().slice(0, 50);
            return entries.length === 0 ? (
              <Card>
                <EmptyState message="No permission decisions recorded yet." />
              </Card>
            ) : (
              <div className="space-y-1">
                {entries.map((entry, i) => (
                  <div
                    key={`${entry.timestamp}-${i}`}
                    className="rounded bg-gray-50 bg-opacity-5 px-2 py-1 text-xs"
                    data-testid="permission-audit-entry"
                  >
                    <span className="text-description">
                      {new Date(entry.timestamp).toLocaleString()}
                    </span>{" "}
                    <code>{entry.toolName}</code> {entry.outcome ?? ""} ·{" "}
                    {entry.risk} · {entry.mode} · {entry.reason}
                    {entry.argSummary && (
                      <span className="text-description">
                        {" "}
                        — {entry.argSummary}
                      </span>
                    )}
                  </div>
                ))}
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => void refreshAudit()}
                >
                  Refresh
                </Button>
              </div>
            );
          })()}
        </section>
      </div>
    </>
  );
}
