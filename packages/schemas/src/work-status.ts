import { entitySchema } from "./entity";
import { z } from "zod";

/**
 * Work that cannot finish on its own. `integrity` groups count standing
 * findings of a hard data-integrity invariant by its diagnostic `kind`.
 */
export const workFailureReason = z.enum([
  "unknown_outcome",
  "attempt_limit",
  "attempt_limit_retrying",
  "auth_required",
  "run_failed",
  "provider_blocked",
  "unregistered_reconciler",
  "integrity_violation",
]);

const stuckGroup = z.object({
  type: z.enum(["scope", "ask", "pass", "integrity"]),
  kind: z.string(),
  reason: workFailureReason,
  count: z.number().int().positive(),
  /** A bounded detector reached its row limit. */
  countAtLeast: z.boolean().optional(),
});

const healthSources = z.object({
  runsAvailable: z.boolean(),
  providersAvailable: z.boolean(),
});

/** Aggregate Run and provider health. Integrity findings live in workDiagnostics. */
export const workStatus = z.object({
  readAt: z.iso.datetime(),
  lastFinishedAt: z.iso.datetime().nullable(),
  /** Work has waited a while but is still finishing. */
  behind: z.boolean().nullable(),
  /** Active queued or running Runs observed now. */
  activeCount: z.number().int().nonnegative().optional(),
  quietHoursActive: z.boolean().optional(),
  quietHoursUntil: z.iso.datetime().nullable().optional(),
  stuckGroups: z.array(stuckGroup).default([]),
  stuckCount: z.number().int().nonnegative().default(0),
  sources: healthSources,
  /** Priority alerts visible to the member, shared with the Apple badge. */
  alertCount: z.number().int().nonnegative().nullable(),
  /** Open Needs you questions, across urgency bands, visible to the member. */
  needsYouCount: z.number().int().nonnegative().nullable(),
});
export type WorkStatus = z.infer<typeof workStatus>;

/** Bounded read-only snapshot of derived projection backlog and sweep progress. */
const workDiagnosticsRecompute = z.object({
  available: z.boolean(),
  health: z.enum(["ok", "warning", "error"]),
  summary: z.string(),
  draining: z.boolean(),
  pendingWrites: z.number().int().nonnegative(),
  oldestPendingAgeMs: z.number().nonnegative(),
  runningSweeps: z.number().int().nonnegative(),
  waitingSweeps: z.number().int().nonnegative(),
  /** Total sweep requests queued in Postgres, even when CronGate is unavailable. */
  queuedSweeps: z.number().int().nonnegative().optional(),
  /** Whether CronGate answered so running-vs-waiting sweep state is known. */
  sweepsKnown: z.boolean().optional(),
  oldestWaitingSweepAgeMs: z.number().nonnegative(),
  pendingTables: z
    .array(
      z.object({
        table: z.string(),
        rows: z.number().int().nonnegative(),
        oldestAgeMs: z.number().nonnegative(),
      }),
    )
    .default([]),
  waitingSweepTargets: z
    .array(
      z.object({
        target: z.string(),
        requests: z.number().int().nonnegative(),
        oldestAgeMs: z.number().nonnegative(),
      }),
    )
    .default([]),
});
export type WorkDiagnosticsRecompute = z.infer<typeof workDiagnosticsRecompute>;

/** Lightweight quiet-hours-safe read of derived projection freshness. */
export const projectionFreshness = z.object({
  observedAt: z.iso.datetime(),
  skippedQuietHours: z.boolean(),
  quietHoursUntil: z.iso.datetime().nullable(),
  recompute: workDiagnosticsRecompute.nullable(),
});
export type ProjectionFreshness = z.infer<typeof projectionFreshness>;

/** A member may explicitly retry an Ask or Pass. */
export const workRetryTarget = z.discriminatedUnion("type", [
  z.object({ type: z.literal("ask"), id: z.uuid() }),
  z.object({ type: z.literal("pass"), kind: z.string(), key: z.string() }),
]);
const workDiagnosticTarget = z.discriminatedUnion("type", [
  z.object({ type: z.literal("scope"), kind: z.string(), key: z.string() }),
  ...workRetryTarget.options,
]);
export const workDiagnostics = z.object({
  observedAt: z.iso.datetime(),
  quietHoursActive: z.boolean().optional(),
  quietHoursUntil: z.iso.datetime().nullable().optional(),
  sources: healthSources.extend({
    unavailableIntegrityChecks: z.array(z.string()),
  }),
  derivedRecompute: workDiagnosticsRecompute.optional(),
  /** Coarse indicator that another household member has stuck private Runs (no counts or purposes disclosed). */
  otherMemberStuckWork: z.boolean().optional(),
  /** Latest retained write failure per open work item, grouped by class. */
  retainedWriteFailures: z
    .array(
      z.object({
        failureClass: z.string(),
        count: z.number().int().positive(),
      }),
    )
    .default([]),
  lastFinishedAt: z.iso.datetime().nullable(),
  groups: z.array(stuckGroup),
  writeGate: z.object({
    observedAt: z.iso.datetime(),
    waiting: z.number().int().nonnegative(),
    longestCurrentWaitMs: z.number().int().nonnegative().nullable(),
    holderTransactionAgeMs: z.number().int().nonnegative().nullable(),
    retainedRefusalCount: z.number().int().nonnegative(),
    refusalCount: z.number().int().nonnegative().nullable(),
  }),
  failures: z.array(
    z.object({
      target: workDiagnosticTarget,
      kind: stuckGroup.shape.kind,
      reason: stuckGroup.shape.reason,
      record: z
        .object({ entity: entitySchema, id: z.string() })
        .nullable()
        .default(null),
      label: z.string(),
      unknown: z.boolean(),
      error: z.string(),
      failureClass: z.string().nullable().default(null),
      /** Set on Runs only: whether the member reading this controls the Run. */
      controlledByViewer: z.boolean().optional(),
      at: z.iso.datetime(),
    }),
  ),
});
