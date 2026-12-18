import { z } from "zod";

import { workerResultSchema } from "./result";

export const fleetEventSchema = z.object({
  seq: z.number().int().positive(),
  at: z.number(),
  runId: z.string().min(1),
  workerId: z.string().min(1).optional(),
  attempt: z.number().int().positive().optional(),
  type: z.enum([
    "run.created",
    "worker.queued",
    "worker.started",
    "worker.phase",
    "worker.progress",
    "worker.message",
    "worker.steer",
    "worker.tool",
    "worker.approval",
    "worker.usage",
    "worker.result",
    "worker.completed",
    "worker.blocked",
    "worker.failed",
    "worker.cancelled",
  ]),
  phase: z
    .enum([
      "planning",
      "researching",
      "implementing",
      "testing",
      "reviewing",
      "revising",
      "reporting",
    ])
    .optional(),
  message: z.string().optional(),
  role: z.enum(["parent", "worker", "reviewer", "result"]).optional(),
  toolName: z.string().optional(),
  status: z
    .enum([
      "requested",
      "delivered",
      "approved",
      "denied",
      "started",
      "completed",
      "failed",
    ])
    .optional(),
  usage: z
    .object({
      source: z.enum(["provider", "estimated", "unavailable"]),
      modelCalls: z.number().int().nonnegative(),
      toolCalls: z.number().int().nonnegative(),
      inputTokens: z.number().nonnegative().optional(),
      outputTokens: z.number().nonnegative().optional(),
      contextWindow: z.number().positive().optional(),
      contextUtilization: z.number().nonnegative().optional(),
      provider: z.string().optional(),
      model: z.string().optional(),
      costUsd: z.number().nonnegative().optional(),
    })
    .optional(),
  result: workerResultSchema.optional(),
});

export type FleetEvent = z.infer<typeof fleetEventSchema>;
export type FleetEventType = FleetEvent["type"];
