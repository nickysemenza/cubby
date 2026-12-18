import { z } from "zod";
import {
  recordStage as kernelStage,
  waitCause as kernelWaitCause,
} from "./field-provenance";
import { providerGateState } from "./provider-gate";

const timestamp = z.iso.datetime();
const durationHistory = z.array(
  z.object({ at: timestamp, ms: z.number().nonnegative() }),
);
export type { RunWaitingOn } from "./run-work-progress";
import { runWaitingOn } from "./run-work-progress";
export const runHealth = z.object({
  verdict: z.enum([
    "progressing",
    "waiting",
    "held",
    "stalled",
    "needs_you",
    "ended",
  ]),
  waitingOn: runWaitingOn.nullable(),
  heartbeatAgeS: z.number().nonnegative().nullable(),
  lastProgressAgeS: z.number().nonnegative().nullable(),
  lease: z
    .object({
      executor: z.string().nullable(),
      deadline: timestamp.nullable(),
      expired: z.boolean(),
    })
    .nullable(),
  nextWakeAt: timestamp.nullable(),
  wakeSource: z.enum(["queue", "continuation", "cron"]).nullable(),
  lastTool: z
    .object({
      name: z.string(),
      outcome: z.string(),
      durationMs: z.number().nullable(),
      at: timestamp,
    })
    .nullable(),
  cost: z.object({
    micros: z.number(),
    tokensIn: z.number(),
    tokensOut: z.number(),
    byTier: z.record(z.string(), z.number()),
  }),
  phases: z.array(
    z.object({
      phase: z.string(),
      label: z.string(),
      startedAt: timestamp,
      endedAt: timestamp.nullable(),
      durationMs: z.number().nonnegative().nullable(),
      state: z.string(),
      waitCause: kernelWaitCause.nullable(),
    }),
  ),
  stallReason: z.string().nullable(),
  lastWatchdogNudgeAt: timestamp.nullable(),
  externalGate: providerGateState.nullable().default(null),
  debug: z.object({
    // A measured step carries wall time only. It cannot be retried or hold a lease.
    passes: z.array(
      z.union([
        z.object({
          source: z.literal("step"),
          key: z.string(),
          label: z.string(),
          durationHistory,
          lastDurationMs: z.number().nonnegative(),
          p50DurationMs: z.number().nonnegative(),
          sampleCount: z.number().int().positive(),
        }),
        z.object({
          name: z.string(),
          key: z.string(),
          stage: kernelStage,
          cursor: z.json().nullable(),
          claimToken: z.string().nullable(),
          claimDeadline: timestamp.nullable(),
          availableAt: timestamp.nullable(),
          waitCause: kernelWaitCause.nullable(),
          attempts: z.number(),
          maxAttempts: z.number(),
          durationHistory,
          lastError: z.string().nullable(),
        }),
      ]),
    ),
  }),
});
export type RunHealth = z.infer<typeof runHealth>;
