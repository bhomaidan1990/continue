import type {
  PermissionAuditEntry,
  PermissionAuditOutcome,
} from "../tools/permissions/permissionModes";

export interface AuditAppendInput extends PermissionAuditEntry {
  outcome: PermissionAuditOutcome;
  /** Raw session id; only its fingerprint is persisted. */
  sessionId?: string;
}

export interface DurableAuditEntry extends PermissionAuditEntry {
  outcome: PermissionAuditOutcome;
  seq: number;
  prevHash: string;
  hash: string;
  sessionFingerprint?: string;
}

export interface AuditVerification {
  ok: boolean;
  checked: number;
  error?: string;
}

export interface AuditListResult {
  entries: DurableAuditEntry[];
  total: number;
  verification: AuditVerification;
}
