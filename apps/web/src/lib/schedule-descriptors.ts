import type {
  ScheduledJob,
  ScheduledJobCadence,
} from "@cubby/schemas/scheduled-jobs";

export type LiveScheduledJobCadence = Exclude<
  ScheduledJobCadence,
  "event_driven"
>;

export type ScheduledJobDescriptor = Pick<
  ScheduledJob,
  | "key"
  | "label"
  | "description"
  | "cadence"
  | "carrier"
  | "quietHoursGated"
  | "passName"
  | "staggerMinutes"
> & {
  /** The scheduled pass key; defaults to `default`. */
  passKey?: string;
  /** Whether scheduled admission revives exhausted pass rows. */
  revive?: boolean;
  /** Sub-hourly admission interval in minutes when CronGate admits faster than `cadence`. */
  intervalMinutes?: 15;
};

/**
 * Live scheduled jobs admitted by `CronGateDO` (`tick`) and dispatched onto
 * `BACKGROUND_QUEUE`; `staggerMinutes` delays each daily admission past the
 * morning slot (as a queue `delaySeconds`) so the burst spreads out instead of waking every sweep at once. Keeping one
 * descriptor table prevents schedule, stagger, quiet-hours, and job-key drift
 * between admission and `/system/pipelines`.
 */
export const LIVE_SCHEDULED_JOB_DESCRIPTORS = [
  {
    key: "orphan-run-reconcile",
    label: "Orphan Run recovery",
    description:
      "Re-enqueues stranded running hosted Runs, lost mail discovery wakes, and unfinished discovery handoffs every 15 daytime minutes.",
    cadence: "every_two_hours",
    carrier: "pass",
    quietHoursGated: true,
    passName: "runs.orphan-reconcile",
    staggerMinutes: 0,
    intervalMinutes: 15,
  },
  {
    key: "mailbox-discovery",
    label: "Gmail discovery",
    description:
      "Scans each connected Gmail mailbox for new order mail, skipping Run creation when there are no new messages.",
    cadence: "every_two_hours",
    carrier: "pass",
    quietHoursGated: true,
    passName: "purchase.mailbox-discovery",
    staggerMinutes: 0,
  },
  {
    key: "tracking-link-poll",
    label: "Public tracking updates",
    description: "Polls due public shipment tracking pages.",
    cadence: "every_two_hours",
    carrier: "pass",
    quietHoursGated: true,
    passName: "shipment.tracking-link-poll",
    staggerMinutes: 0,
  },
  {
    key: "parcel-sync",
    label: "Parcel tracking sync",
    description:
      "Pulls recent deliveries from every connected Parcel account into Shipment tracking and registers new parcels, checking more often while a delivery is out or due today.",
    cadence: "every_two_hours",
    carrier: "pass",
    quietHoursGated: true,
    passName: "shipment.parcel-sync",
    staggerMinutes: 0,
  },
  {
    key: "calendar-sync",
    label: "Google Calendar sync",
    description:
      "Pulls changes from every enabled Google calendar with incremental sync tokens, falling back to a full import when a token expires.",
    cadence: "every_two_hours",
    carrier: "pass",
    quietHoursGated: true,
    passName: "calendar.google-sync",
    staggerMinutes: 0,
  },
  {
    key: "shop-sync",
    label: "Shop MCP sync",
    description:
      "Syncs recent Shop orders for every Member with a connected Shop account.",
    cadence: "twice_daily",
    carrier: "pass",
    quietHoursGated: true,
    passName: "shop.discovery",
    staggerMinutes: 0,
    revive: true,
  },
  {
    key: "oauth-client-prune",
    label: "OAuth client cleanup",
    description:
      "Deletes self-registered OAuth clients that never reached consent.",
    cadence: "twice_daily",
    carrier: "pass",
    quietHoursGated: true,
    passName: "oauth.prune",
    staggerMinutes: 0,
    revive: true,
  },
  {
    key: "product-cover-lookup",
    label: "Product cover lookup",
    description:
      "Retries due Product covers and catalog checks after new evidence, including requests that missed their initial wake.",
    cadence: "twice_daily",
    carrier: "pass",
    quietHoursGated: true,
    passName: "product.cover-lookup",
    staggerMinutes: 0,
    revive: true,
  },
  {
    key: "daily-maintenance",
    label: "Daily maintenance",
    description: "Runs the household maintenance Run.",
    cadence: "daily_upkeep",
    carrier: "run",
    quietHoursGated: true,
    passName: "daily.maintenance",
    staggerMinutes: 30,
    revive: true,
  },
  {
    key: "retention",
    label: "Retention",
    description:
      "Prunes expired execution history while keeping answers, decisions, evidence and unfinished work.",
    cadence: "daily_upkeep",
    carrier: "pass",
    quietHoursGated: true,
    passName: "retention",
    staggerMinutes: 15,
    revive: true,
  },
  {
    key: "purchase-discovery",
    label: "Purchase discovery",
    description:
      "Admits retained mail and order evidence for purchase import in bounded pages.",
    cadence: "daily_upkeep",
    carrier: "pass",
    quietHoursGated: true,
    passName: "purchase.discovery",
    staggerMinutes: 0,
  },
  {
    key: "embedding-sync",
    label: "Embedding sync",
    description: "Drains pending search embeddings and vector deletions.",
    cadence: "daily_upkeep",
    carrier: "pass",
    quietHoursGated: true,
    passName: "embedding.sync",
    staggerMinutes: 15,
    passKey: "default",
    revive: true,
  },
  {
    key: "photo-embedding-sync",
    label: "Photo embedding sync",
    description: "Drains pending photo vectors and vector deletions.",
    cadence: "daily_upkeep",
    carrier: "pass",
    quietHoursGated: true,
    passName: "photo-embedding.sync",
    staggerMinutes: 15,
    passKey: "default",
    revive: true,
  },
  {
    key: "derived-rebuild",
    label: "Derived rebuild",
    description:
      "Runs the full backstop sweep of derived snapshots such as quality scores and gap views; write-time refreshes and daily catch-up cover incremental changes.",
    cadence: "weekly_upkeep",
    carrier: "pass",
    quietHoursGated: true,
    passName: "derived.snapshot",
    staggerMinutes: 45,
    passKey: "default",
  },
] as const satisfies readonly (ScheduledJobDescriptor & {
  cadence: LiveScheduledJobCadence;
})[];

export type LiveScheduledJobDescriptor =
  (typeof LIVE_SCHEDULED_JOB_DESCRIPTORS)[number];

export type LiveScheduledJobKey = LiveScheduledJobDescriptor["key"];

const [firstLiveScheduledJob, ...restLiveScheduledJobs] =
  LIVE_SCHEDULED_JOB_DESCRIPTORS;

/** All live scheduled job keys in descriptor order, as a non-empty tuple for schemas. */
export const LIVE_SCHEDULED_JOB_KEYS: readonly [
  LiveScheduledJobKey,
  ...LiveScheduledJobKey[],
] = [firstLiveScheduledJob.key, ...restLiveScheduledJobs.map((job) => job.key)];

/** Live scheduled job keys admitted every 15 daytime minutes. */
export const EVERY_FIFTEEN_MINUTES_JOB_KEYS: readonly Extract<
  LiveScheduledJobDescriptor,
  { intervalMinutes: 15 }
>["key"][] = LIVE_SCHEDULED_JOB_DESCRIPTORS.filter(
  (job): job is Extract<LiveScheduledJobDescriptor, { intervalMinutes: 15 }> =>
    "intervalMinutes" in job && job.intervalMinutes === 15,
).map((job) => job.key);

/** Live scheduled job keys grouped by cadence, preserving descriptor order. */
export const LIVE_SCHEDULED_JOB_KEYS_BY_CADENCE: {
  readonly [Cadence in LiveScheduledJobCadence]: readonly Extract<
    LiveScheduledJobDescriptor,
    { cadence: Cadence }
  >["key"][];
} = {
  every_two_hours: LIVE_SCHEDULED_JOB_DESCRIPTORS.filter(
    (
      job,
    ): job is Extract<
      LiveScheduledJobDescriptor,
      { cadence: "every_two_hours" }
    > =>
      job.cadence === "every_two_hours" &&
      !("intervalMinutes" in job && job.intervalMinutes === 15),
  ).map((job) => job.key),
  twice_daily: LIVE_SCHEDULED_JOB_DESCRIPTORS.filter(
    (job) => job.cadence === "twice_daily",
  ).map((job) => job.key),
  daily_upkeep: LIVE_SCHEDULED_JOB_DESCRIPTORS.filter(
    (job) => job.cadence === "daily_upkeep",
  ).map((job) => job.key),
  weekly_upkeep: LIVE_SCHEDULED_JOB_DESCRIPTORS.filter(
    (job) => job.cadence === "weekly_upkeep",
  ).map((job) => job.key),
};

/**
 * Event-driven Durable Object infrastructure documented alongside scheduled
 * jobs, kept distinct from live scheduled admission rows.
 */
export const STATIC_EVENT_DRIVEN_JOB_DESCRIPTORS = [
  {
    key: "calendar-feed",
    label: "Calendar feed",
    description:
      "CalendarFeedDurableObject publishes the household CalDAV and VTODO feed as records change.",
    cadence: "event_driven",
    carrier: "durable_object",
    quietHoursGated: false,
    passName: null,
    staggerMinutes: 0,
  },
  {
    key: "shop-rate-limit",
    label: "Shop rate-limit gate",
    description:
      "ExternalAccountDurableObject (shop:<member>) holds each Member's Shop session and spaces calls under Shop's rate limit.",
    cadence: "event_driven",
    carrier: "durable_object",
    quietHoursGated: false,
    passName: null,
    staggerMinutes: 0,
  },
] as const satisfies readonly (ScheduledJobDescriptor & {
  cadence: "event_driven";
})[];

/** The descriptor for a live scheduled job key, when it is one. */
export function liveScheduledJobDescriptor(
  key: string,
): LiveScheduledJobDescriptor | undefined {
  return LIVE_SCHEDULED_JOB_DESCRIPTORS.find((job) => job.key === key);
}

/** The descriptor for a job named in code. */
export const scheduledJobDescriptor = (
  key: LiveScheduledJobKey,
): LiveScheduledJobDescriptor =>
  LIVE_SCHEDULED_JOB_DESCRIPTORS.find((job) => job.key === key)!;
