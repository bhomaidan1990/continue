import { z } from "zod";

import { workerDiffArtifactSchema } from "./diff";

export const WORKER_RESULT_VERSION = 1;

const text = (max: number) => z.string().trim().min(1).max(max);

export const workerReportSchema = z.object({
  status: z.enum(["completed", "blocked", "failed"]),
  summary: text(600),
  findings: z
    .array(
      z.object({
        claim: text(300),
        evidence: z.array(text(200)).max(4),
      }),
    )
    .max(8),
  filesChanged: z.array(text(300)).max(100).default([]),
  blockers: z.array(text(300)).max(5),
  requiredActions: z.array(text(300)).max(5),
  confidence: z.number().min(0).max(1),
});

export type WorkerReport = z.infer<typeof workerReportSchema>;

export const workerReportJsonSchema = z.toJSONSchema(workerReportSchema);

export interface Finding {
  claim: string;
  evidence: string[];
}

export interface ArtifactRef {
  kind: "report" | "diff";
  ref: string;
}

const artifactRefSchema = z.object({
  kind: z.enum(["report", "diff"]),
  ref: z.string().min(1),
});

export const workerResultSchema = z.discriminatedUnion("status", [
  z.object({
    version: z.literal(WORKER_RESULT_VERSION),
    status: z.literal("completed"),
    summary: text(600),
    findings: z.array(
      z.object({ claim: text(300), evidence: z.array(text(200)) }),
    ),
    evidence: z.array(z.string()),
    artifacts: z.array(artifactRefSchema),
    filesChanged: z.array(z.string()),
    diff: workerDiffArtifactSchema.optional(),
    confidence: z.number().min(0).max(1),
  }),
  z.object({
    version: z.literal(WORKER_RESULT_VERSION),
    status: z.literal("blocked"),
    summary: text(600),
    blockers: z.array(text(300)).min(1),
    requiredActions: z.array(text(300)),
    artifacts: z.array(artifactRefSchema),
    diff: workerDiffArtifactSchema.optional(),
  }),
  z.object({
    version: z.literal(WORKER_RESULT_VERSION),
    status: z.literal("failed"),
    error: z.object({
      code: z.enum(["protocol", "runtime", "budget"]),
      message: text(2000),
    }),
  }),
]);

export type WorkerResult = z.infer<typeof workerResultSchema>;

export function parseWorkerReport(
  raw: string,
): { report: WorkerReport } | { error: string } {
  let json: unknown;
  try {
    json = JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1));
  } catch {
    return { error: "Output is not valid JSON" };
  }
  const parsed = workerReportSchema.safeParse(json);
  return parsed.success
    ? { report: parsed.data }
    : {
        error: parsed.error.issues
          .slice(0, 5)
          .map((issue) => `${issue.path.join(".") || "root"}: ${issue.message}`)
          .join("; "),
      };
}

export function workerResultFromReport(
  report: WorkerReport,
  verified: { evidence: string[]; artifacts: ArtifactRef[] },
): WorkerResult {
  const observed = new Set(verified.evidence);
  if (report.status === "failed") {
    return {
      version: WORKER_RESULT_VERSION,
      status: "failed",
      error: { code: "runtime", message: report.summary },
    };
  }
  if (report.status === "blocked" && report.blockers.length) {
    return {
      version: WORKER_RESULT_VERSION,
      status: "blocked",
      summary: report.summary,
      blockers: report.blockers,
      requiredActions: report.requiredActions,
      artifacts: verified.artifacts,
    };
  }
  return {
    version: WORKER_RESULT_VERSION,
    status: "completed",
    summary: report.summary,
    findings: report.findings.map((finding) => ({
      claim: finding.claim,
      evidence: finding.evidence.filter((item) => observed.has(item)),
    })),
    evidence: verified.evidence,
    artifacts: verified.artifacts,
    filesChanged: report.filesChanged,
    confidence: report.confidence,
  };
}
