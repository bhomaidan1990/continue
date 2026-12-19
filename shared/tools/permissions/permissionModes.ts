// Design adapted from aaif-goose/goose (Apache-2.0) permission modes
// (crates/goose/src/permission/*, docs/guides/managing-tools/goose-permissions.md).
// Clean-room reimplementation in TypeScript; no goose code or branding copied.
//
// Fail-closed rules:
// - A "disabled" base policy (per-tool setting, workspace trust, MCP pinning
//   downgrade, Plan mode) is never overridden by a mode or a remembered rule.
// - A remembered deny rule wins over allow rules and over Autonomous mode.
// - MCP / unknown tools are never auto-approved by Smart or Autonomous mode
//   unless their (pinning-checked) base policy already allows them without
//   permission, i.e. the user explicitly auto-approved that exact pinned
//   definition. Modes never bypass MCP trust/pinning.
// - Autonomous only auto-approves after an explicit opt-in for the current
//   session; without it, it degrades to Smart behaviour.
// - Audit entries carry only a redacted summary, never raw arguments/tokens.

import type { ToolPolicy } from "../terminalSecurity";
import { BuiltInToolNames } from "../builtIn";

export type PermissionMode = "manual" | "smart" | "autonomous";

export type ToolRisk =
  "read" | "write" | "shell" | "network" | "sensitive" | "unknown";

export interface PermissionRule {
  id: string;
  toolName: string;
  decision: "allow" | "deny";
  /** Shell only: command prefix, or anchored glob when it contains "*". */
  argPattern?: string;
  createdAt: number;
}

export type PermissionAuditOutcome =
  "auto-approved" | "approved" | "ask" | "denied";

export interface PermissionAuditEntry {
  timestamp: number;
  toolName: string;
  risk: ToolRisk;
  mode: PermissionMode;
  reason: PermissionReason;
  /** Final outcome. Optional only for pre-3D persisted entries. */
  outcome?: PermissionAuditOutcome;
  /** Redacted, length-capped summary. Never raw args or secrets. */
  argSummary: string;
}

export const PERMISSION_MODES: readonly PermissionMode[] = [
  "manual",
  "smart",
  "autonomous",
];
export const TOOL_RISKS: readonly ToolRisk[] = [
  "read",
  "write",
  "shell",
  "network",
  "sensitive",
  "unknown",
];
export const PERMISSION_AUDIT_OUTCOMES: readonly PermissionAuditOutcome[] = [
  "auto-approved",
  "approved",
  "ask",
  "denied",
];

/**
 * Fail-closed mode sanitization for persisted/untrusted values: a missing
 * value keeps the historical Smart default, but any present-but-invalid
 * value (corrupt/tampered storage) degrades to Manual, never to a more
 * permissive mode.
 */
export function sanitizePermissionMode(value: unknown): PermissionMode {
  if (value === undefined || value === null) {
    return "smart";
  }
  return (PERMISSION_MODES as readonly unknown[]).includes(value)
    ? (value as PermissionMode)
    : "manual";
}

export function outcomeForPolicy(policy: ToolPolicy): PermissionAuditOutcome {
  return policy === "allowedWithoutPermission"
    ? "auto-approved"
    : policy === "disabled"
      ? "denied"
      : "ask";
}

export type PermissionReason =
  | "base-disabled"
  | "remembered-deny"
  | "remembered-allow"
  | "manual-ask"
  | "smart-read-auto"
  | "smart-ask"
  | "explicit-tool-auto"
  | "explicit-tool-ask"
  | "autonomous-auto"
  | "autonomous-not-opted-in"
  | "mcp-pinning-ask"
  | "edit-diff-review"
  | "invalid-mode-ask"
  | "invalid-policy-deny"
  | "plan-mode-deny"
  | "unknown-tool-deny"
  | "dynamic-policy-ask"
  | "dynamic-policy-deny"
  | "audit-unavailable"
  | "subagent-approved"
  | "subagent-denied"
  | "subagent-cancelled"
  | "web-search";

export const PERMISSION_REASONS: readonly PermissionReason[] = [
  "base-disabled",
  "remembered-deny",
  "remembered-allow",
  "manual-ask",
  "smart-read-auto",
  "smart-ask",
  "explicit-tool-auto",
  "explicit-tool-ask",
  "autonomous-auto",
  "autonomous-not-opted-in",
  "mcp-pinning-ask",
  "edit-diff-review",
  "invalid-mode-ask",
  "invalid-policy-deny",
  "plan-mode-deny",
  "unknown-tool-deny",
  "dynamic-policy-ask",
  "dynamic-policy-deny",
  "audit-unavailable",
  "subagent-approved",
  "subagent-denied",
  "subagent-cancelled",
  "web-search",
];

export interface PermissionDecision {
  policy: ToolPolicy;
  risk: ToolRisk;
  reason: PermissionReason;
  /** True when this decision auto-approves and must be audit-logged. */
  autoApproved: boolean;
}

export interface PermissionInput {
  mode: PermissionMode;
  /** True only after explicit opt-in for the current session. */
  autonomousOptedIn: boolean;
  toolName: string;
  args?: Record<string, unknown>;
  /** Per-tool policy after MCP trust/pinning checks have been applied. */
  basePolicy: ToolPolicy;
  /**
   * The tool's default policy. When basePolicy allows without permission but
   * the default does not, the user explicitly auto-approved this tool in
   * settings; Smart mode respects that explicit choice.
   */
  defaultToolPolicy?: ToolPolicy;
  rules?: PermissionRule[];
  isMcp?: boolean;
  readonly?: boolean;
}

const READ_TOOLS = new Set<string>([
  BuiltInToolNames.ReadFile,
  BuiltInToolNames.ReadFileRange,
  BuiltInToolNames.ReadCurrentlyOpenFile,
  BuiltInToolNames.GrepSearch,
  BuiltInToolNames.FileGlobSearch,
  BuiltInToolNames.LSTool,
  BuiltInToolNames.ViewDiff,
  BuiltInToolNames.ViewRepoMap,
  BuiltInToolNames.ViewSubdirectory,
  BuiltInToolNames.CodebaseTool,
  BuiltInToolNames.ReadSkill,
  BuiltInToolNames.SearchMcpTools,
  BuiltInToolNames.CreatePlan,
  BuiltInToolNames.UpdatePlan,
  BuiltInToolNames.DelegateStatus,
]);

const WRITE_TOOLS = new Set<string>([
  BuiltInToolNames.EditExistingFile,
  BuiltInToolNames.SingleFindAndReplace,
  BuiltInToolNames.MultiEdit,
  BuiltInToolNames.CreateNewFile,
  BuiltInToolNames.RenameFile,
  BuiltInToolNames.CreateRuleBlock,
  BuiltInToolNames.RequestRule,
]);

const NETWORK_TOOLS = new Set<string>([
  BuiltInToolNames.SearchWeb,
  BuiltInToolNames.FetchUrlContent,
]);

// Capturing the user's screen or loading a photo sends image contents to
// the selected model (possibly a cloud provider). That is never a silent
// "read": Smart mode must ask, matching these tools' allowedWithPermission
// default, even though they are readonly.
const SENSITIVE_TOOLS = new Set<string>([
  BuiltInToolNames.TakeScreenshot,
  BuiltInToolNames.ReadImage,
]);

export function classifyToolRisk(
  toolName: string,
  opts: { isMcp?: boolean; readonly?: boolean } = {},
): ToolRisk {
  // MCP annotations (readonly hints) are advisory, never a security boundary.
  if (opts.isMcp) {
    return "unknown";
  }
  if (toolName === BuiltInToolNames.RunTerminalCommand) {
    return "shell";
  }
  if (NETWORK_TOOLS.has(toolName)) {
    return "network";
  }
  if (SENSITIVE_TOOLS.has(toolName)) {
    return "sensitive";
  }
  if (WRITE_TOOLS.has(toolName)) {
    return "write";
  }
  if (READ_TOOLS.has(toolName)) {
    return "read";
  }
  // Unknown/custom tools: only a readonly declaration from a non-MCP source
  // counts as read; anything else stays unknown and asks in Smart mode.
  return opts.readonly === true ? "read" : "unknown";
}

function shellCommand(args?: Record<string, unknown>): string {
  const command = args?.command;
  return typeof command === "string" ? command.trim() : "";
}

export function matchesArgPattern(pattern: string, command: string): boolean {
  const p = pattern.trim();
  const c = command.trim();
  if (!p || !c) {
    return false;
  }
  if (p.includes("*")) {
    const escaped = p
      .split("*")
      .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .join(".*");
    return new RegExp(`^${escaped}$`, "s").test(c);
  }
  // Prefix match on a token boundary: "git status" matches
  // "git status --short" but not "git statusx" or "git stash".
  return c === p || c.startsWith(`${p} `) || c.startsWith(`${p}\t`);
}

export function ruleMatches(
  rule: PermissionRule,
  toolName: string,
  args?: Record<string, unknown>,
): boolean {
  if (!rule || rule.toolName !== toolName) {
    return false;
  }
  if (rule.argPattern === undefined || rule.argPattern === "") {
    return true;
  }
  // Argument patterns are only defined for shell commands. A pattern on any
  // other tool never matches (fail closed for allow; validate on creation).
  if (toolName !== BuiltInToolNames.RunTerminalCommand) {
    return false;
  }
  return matchesArgPattern(rule.argPattern, shellCommand(args));
}

export function validatePermissionRule(
  rule: Omit<PermissionRule, "id" | "createdAt">,
): string | undefined {
  if (!rule.toolName.trim()) {
    return "Tool name is required";
  }
  if (rule.decision !== "allow" && rule.decision !== "deny") {
    return "Decision must be allow or deny";
  }
  if (
    rule.argPattern &&
    rule.toolName !== BuiltInToolNames.RunTerminalCommand
  ) {
    return "Argument patterns are only supported for run_terminal_command";
  }
  return undefined;
}

const SECRET_PATTERNS: RegExp[] = [
  // Auth schemes first: "Authorization: Bearer/Basic <cred>" must not leave
  // the credential (the generic pattern below would only eat the scheme).
  /\b(bearer|basic)\s+\S+/gi,
  /\b(api[_-]?key|access[_-]?token|auth[_-]?token|token|secret|password|passwd|authorization)\b\s*[:=]?\s*\S+/gi,
  // Known credential formats, even when short or embedded in a URL/flag.
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/g,
  /\bsk-(ant-)?[A-Za-z0-9_-]{8,}\b/g,
  /\b(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{8,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{8,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{8,}\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  // Long opaque blobs (hex/base64-ish) are likely keys or hashes.
  /\b[A-Za-z0-9+/=_-]{32,}\b/g,
];

/**
 * Defense-in-depth re-redaction of an already-built summary. The durable
 * audit store applies this to every entry it persists, so a caller bug (or
 * a forged audit/append message) cannot write a secret to disk.
 */
export function redactAuditSummary(summary: string): string {
  let out = String(summary ?? "").replace(/[\u0000-\u001f\u007f]/g, " ");
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, "[redacted]");
  }
  return out.slice(0, 120);
}

export function redactArgSummary(
  toolName: string,
  args?: Record<string, unknown>,
): string {
  if (toolName === BuiltInToolNames.RunTerminalCommand) {
    let command = shellCommand(args);
    for (const pattern of SECRET_PATTERNS) {
      command = command.replace(pattern, "[redacted]");
    }
    return redactAuditSummary(command);
  }
  // For other tools, record only argument names, never values (file contents,
  // URLs with query tokens, etc. stay out of the audit log).
  const keys = args ? Object.keys(args).sort() : [];
  return keys.length ? `args: ${keys.join(", ")}`.slice(0, 120) : "";
}

export function decidePermission(input: PermissionInput): PermissionDecision {
  const risk = classifyToolRisk(input.toolName, {
    isMcp: input.isMcp,
    readonly: input.readonly,
  });
  const rules = input.rules ?? [];
  const decide = (
    policy: ToolPolicy,
    reason: PermissionReason,
  ): PermissionDecision => ({
    policy,
    risk,
    reason,
    autoApproved: policy === "allowedWithoutPermission",
  });

  if (
    input.basePolicy !== "disabled" &&
    input.basePolicy !== "allowedWithPermission" &&
    input.basePolicy !== "allowedWithoutPermission"
  ) {
    return decide("disabled", "invalid-policy-deny");
  }
  if (input.basePolicy === "disabled") {
    return decide("disabled", "base-disabled");
  }

  const matching = rules.filter((rule) =>
    ruleMatches(rule, input.toolName, input.args),
  );
  if (matching.some((rule) => rule.decision === "deny")) {
    return decide("disabled", "remembered-deny");
  }
  if (matching.some((rule) => rule.decision === "allow")) {
    // A remembered allow must not bypass MCP pinning: if the pinned
    // definition check downgraded this tool to ask-first, keep asking.
    if (input.isMcp && input.basePolicy !== "allowedWithoutPermission") {
      return decide("allowedWithPermission", "mcp-pinning-ask");
    }
    return decide("allowedWithoutPermission", "remembered-allow");
  }

  const explicitToolAuto =
    input.basePolicy === "allowedWithoutPermission" &&
    input.defaultToolPolicy !== undefined &&
    input.defaultToolPolicy !== "allowedWithoutPermission";
  // User explicitly set this tool to ask-first although its default is
  // auto-approve; Smart must not silently override that choice.
  const explicitToolAsk =
    input.basePolicy === "allowedWithPermission" &&
    input.defaultToolPolicy === "allowedWithoutPermission";

  switch (input.mode) {
    case "manual":
      return decide("allowedWithPermission", "manual-ask");
    case "autonomous": {
      if (!input.autonomousOptedIn) {
        // Fail closed: no opt-in for this session, behave like Smart.
        if (explicitToolAsk) {
          return decide("allowedWithPermission", "explicit-tool-ask");
        }
        if (risk === "read") {
          return decide("allowedWithoutPermission", "smart-read-auto");
        }
        if (explicitToolAuto) {
          return decide("allowedWithoutPermission", "explicit-tool-auto");
        }
        return decide("allowedWithPermission", "autonomous-not-opted-in");
      }
      if (input.isMcp || risk === "unknown") {
        // Autonomous never bypasses MCP trust/pinning or unknown-tool asks;
        // only an explicit, pinning-checked auto-approval runs unattended.
        return input.basePolicy === "allowedWithoutPermission"
          ? decide("allowedWithoutPermission", "autonomous-auto")
          : decide("allowedWithPermission", "mcp-pinning-ask");
      }
      return decide("allowedWithoutPermission", "autonomous-auto");
    }
    case "smart": {
      if (explicitToolAsk) {
        return decide("allowedWithPermission", "explicit-tool-ask");
      }
      if (risk === "read") {
        return decide("allowedWithoutPermission", "smart-read-auto");
      }
      if (explicitToolAuto) {
        return decide("allowedWithoutPermission", "explicit-tool-auto");
      }
      return decide("allowedWithPermission", "smart-ask");
    }
    default:
      // Unknown/corrupt mode: fail closed to asking, never Smart.
      return decide("allowedWithPermission", "invalid-mode-ask");
  }
}

export function makeAuditEntry(
  input: PermissionInput,
  decision: PermissionDecision,
  now: number = Date.now(),
): PermissionAuditEntry {
  return {
    timestamp: now,
    toolName: input.toolName,
    risk: decision.risk,
    mode: input.mode,
    reason: decision.reason,
    outcome: outcomeForPolicy(decision.policy),
    argSummary: redactArgSummary(input.toolName, input.args),
  };
}

export const MAX_PERMISSION_AUDIT_ENTRIES = 200;
