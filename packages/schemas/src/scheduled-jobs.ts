import { z } from "zod";

/** How a job is started: every 15 daytime minutes, every 2 daytime hours, twice daily, daily upkeep, weekly upkeep, or an event. */
const scheduledJobCadence = z.enum([
  "every_fifteen_minutes",
  "every_two_hours",
  "twice_daily",
  "daily_upkeep",
  "weekly_upkeep",
  "event_driven",
]);
export type ScheduledJobCadence = z.infer<typeof scheduledJobCadence>;

/** What carries the job: a kernel Pass row, a Run, an inline sweep in the tick, or a Durable Object. */
const scheduledJobCarrier = z.enum(["pass", "run", "sweep", "durable_object"]);

/**
 * The job's last observed outcome. `never` means no retained row; `unobserved`
 * means the carrier keeps no row Cubby can read (sweeps and Durable Objects).
 */
const scheduledJobOutcome = z.enum([
  "done",
  "running",
  "waiting",
  "cancelled",
  "failed",
  "never",
  "unobserved",
]);
export type ScheduledJobOutcome = z.infer<typeof scheduledJobOutcome>;

const scheduledJobProgress = z.object({
  /** The current phase or step, e.g. `retention` or `derived_snapshot`. */
  phase: z.string().nullable(),
  /** Pages processed so far in the current chain. */
  pages: z.number().int().nonnegative().nullable(),
  /** Records processed so far in the current chain. */
  processed: z.number().int().nonnegative().nullable(),
  detail: z.string().nullable(),
});
export type ScheduledJobProgress = z.infer<typeof scheduledJobProgress>;

const scheduledJobHistory = z.object({
  /** A Run outcome or a scheduler invocation outcome (for sweeps, the trigger only). */
  basis: z.enum(["run", "scheduler"]),
  /** Most recent settled outcomes, oldest first. Cancelled and in-flight work is excluded. */
  samples: z.array(
    z.object({
      outcome: z.enum(["done", "failed"]),
      durationMs: z.number().nonnegative().nullable(),
      /** Recorded finish, or start when the outcome has no finish time. */
      at: z.iso.datetime().optional(),
      /** Household maintenance receipt. Other jobs only expose aggregate Run history. */
      runId: z.string().optional(),
    }),
  ),
  failed: z.number().int().nonnegative(),
  settled: z.number().int().nonnegative(),
});

const scheduledJob = z.object({
  /** Null when no settled outcome was retained. */
  history: scheduledJobHistory.nullable().optional(),
  /** Stable registry key, e.g. `mailbox-discovery`. */
  key: z.string().min(1),
  label: z.string().min(1),
  description: z.string().min(1),
  cadence: scheduledJobCadence,
  carrier: scheduledJobCarrier,
  /** Human schedule, e.g. "07:00 & 19:00 PT". */
  schedule: z.string().min(1),
  /** True when the 23:00–07:00 Pacific quiet hours hold the job back. */
  quietHoursGated: z.boolean(),
  /** The kernel Pass name behind the job, when it has one. */
  passName: z.string().nullable(),
  outcome: scheduledJobOutcome,
  /** When the current or last row was created or claimed. */
  lastStartedAt: z.iso.datetime().nullable(),
  lastDoneAt: z.iso.datetime().nullable(),
  /** The most recent recorded duration. */
  lastDurationMs: z.number().nonnegative().nullable(),
  /** Recent durations, oldest first, at most ten. */
  durationHistoryMs: z.array(z.number().nonnegative()),
  /** Earliest eligibility observed for a waiting row. */
  availableAt: z.iso.datetime().nullable(),
  waitCause: z.string().nullable(),
  attempts: z.number().int().nonnegative().nullable(),
  lastError: z.string().nullable(),
  /** Estimated next cadence slot, if it can be inferred from scheduler state. */
  nextRunAt: z.iso.datetime().nullable(),
  /** Minutes past the 07:00 PT daily slot the job's admission is delayed. */
  staggerMinutes: z.number().int().nonnegative().default(0),
  /** Whether `machinery.runScheduledJobNow` may start the job now. */
  canRunNow: z.boolean().default(false),
  /** Live progress of a running sweep, pass, or maintenance Run. */
  progress: scheduledJobProgress.nullable().default(null),
});
export type ScheduledJob = z.infer<typeof scheduledJob>;

export const scheduledJobs = z.object({
  observedAt: z.iso.datetime(),
  schedulerAvailable: z.boolean(),
  /** False when quiet hours had no retained Run snapshot to project from. */
  runsAvailable: z.boolean().default(true),
  timeZone: z.literal("America/Los_Angeles"),
  quietHours: z.object({
    /** Local hour quiet hours start (23) and end (7). */
    startHour: z.number().int().min(0).max(23),
    endHour: z.number().int().min(0).max(23),
    active: z.boolean(),
    /** When the current quiet hours end; null outside them. */
    endsAt: z.iso.datetime().nullable(),
  }),
  /** When the last mail-check job ran (ISO timestamp), or null if never observed. */
  lastMailCheck: z.iso.datetime().nullable(),
  /** The next mail discovery slot. */
  nextTickAt: z.iso.datetime(),
  /** The latest household maintenance Run. */
  maintenance: z
    .object({
      runId: z.string(),
      status: z.string(),
      startedAt: z.iso.datetime().nullable(),
      completedAt: z.iso.datetime().nullable(),
    })
    .nullable(),
  jobs: z.array(scheduledJob),
});
export type ScheduledJobs = z.infer<typeof scheduledJobs>;
