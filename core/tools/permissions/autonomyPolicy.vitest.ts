import { describe, expect, it } from "vitest";

import {
  applyAuditGate,
  auditRequiredBeforeExecution,
  resolveAutonomySettings,
} from "@continuedev/shared/tools/permissions/autonomyPolicy";

describe("autonomy audit gate (deny paths)", () => {
  it("auto-approval requires a successful durable audit append", () => {
    expect(auditRequiredBeforeExecution("allowedWithoutPermission")).toBe(true);
    expect(applyAuditGate("allowedWithoutPermission", true)).toEqual({
      policy: "allowedWithoutPermission",
      outcome: "auto-approved",
      downgraded: false,
    });
    // Audit unavailable/corrupt: degrade to ask-first, never execute.
    expect(applyAuditGate("allowedWithoutPermission", false)).toEqual({
      policy: "allowedWithPermission",
      outcome: "ask",
      downgraded: true,
    });
  });

  it("audit failure never weakens a deny or an ask", () => {
    expect(applyAuditGate("disabled", false)).toEqual({
      policy: "disabled",
      outcome: "denied",
      downgraded: false,
    });
    expect(applyAuditGate("allowedWithPermission", false)).toEqual({
      policy: "allowedWithPermission",
      outcome: "ask",
      downgraded: false,
    });
    expect(applyAuditGate("disabled", true).policy).toBe("disabled");
  });

  it("missing settings fail closed to Manual without opt-in", () => {
    expect(resolveAutonomySettings(undefined)).toEqual({
      mode: "manual",
      autonomousOptedIn: false,
    });
    expect(resolveAutonomySettings(null)).toEqual({
      mode: "manual",
      autonomousOptedIn: false,
    });
    expect(resolveAutonomySettings({})).toEqual({
      mode: "manual",
      autonomousOptedIn: false,
    });
  });

  it("invalid mode degrades to Manual; opt-in must be exactly true", () => {
    expect(
      resolveAutonomySettings({
        mode: "yolo" as any,
        autonomousOptedIn: "yes" as any,
      }),
    ).toEqual({ mode: "manual", autonomousOptedIn: false });
    expect(
      resolveAutonomySettings({ mode: "autonomous", autonomousOptedIn: true }),
    ).toEqual({ mode: "autonomous", autonomousOptedIn: true });
  });
});
