import { entitySchema } from "./entity";
import { z } from "zod";

const stuckGroup = z.object({
  type: z.enum(["scope", "ask", "pass"]),
  kind: z.string(),
  reason: z.enum([
    "unknown_outcome",
    "attempt_limit",
    "unregistered_reconciler",
  ]),
  count: z.number().int().positive(),
});

/** Aggregate household work health. Item diagnostics live in workDiagnostics. */
export const workStatus = z.object({
  readAt: z.iso.datetime(),
  lastFinishedAt: z.iso.datetime().nullable(),
  /** Work has waited a while but is still finishing. */
  behind: z.boolean(),
  stuckGroups: z.array(stuckGroup).default([]),
  stuckCount: z.number().int().nonnegative().default(0),
});
export type WorkStatus = z.infer<typeof workStatus>;

/** Durable queue diagnostics; retries name one exhausted item. */
export const workRetryTarget = z.discriminatedUnion("type", [
  z.object({ type: z.literal("scope"), kind: z.string(), key: z.string() }),
  z.object({ type: z.literal("ask"), id: z.uuid() }),
  z.object({ type: z.literal("pass"), kind: z.string(), key: z.string() }),
]);
export const workDiagnostics = z.object({
  agentAdmissionReason: z.string().nullable(),
  lastFinishedAt: z.iso.datetime().nullable(),
  groups: z.array(
    z.object({
      type: z.enum(["scope", "ask", "pass"]),
      kind: z.string(),
      due: z.number(),
      claimed: z.number(),
      waiting: z.number(),
      stuck: z.number(),
      oldestWaiting: z.iso.datetime().nullable(),
    }),
  ),
  failures: z.array(
    z.object({
      target: workRetryTarget,
      record: z
        .object({ entity: entitySchema, id: z.string() })
        .nullable()
        .default(null),
      label: z.string(),
      unknown: z.boolean(),
      error: z.string(),
      failureClass: z.string().nullable().default(null),
      at: z.iso.datetime(),
    }),
  ),
});
