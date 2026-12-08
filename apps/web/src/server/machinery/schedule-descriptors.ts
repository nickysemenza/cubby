import type { ScheduledJob } from "@cubby/schemas/scheduled-jobs";

export const STALE_RUN_CHECK_INTERVAL_MS = 15 * 60_000;
/** Offset daily maintenance past the 07:00 PT mail/Shop/embedding burst. */
export const DAILY_MAINTENANCE_STAGGER_MINUTES = 30;

const SCHEDULE_LABELS = {
  hourly: "Hourly 07:00–22:00 PT",
  watchdog: "Every 15m 07:00–22:00 PT",
  twiceDaily: "07:00 & 19:00 PT",
  daily: "Daily 07:00 PT",
  dailyMaintenance: "Daily 07:30 PT",
  onDemand: "On demand",
} as const;

export type ScheduledJobDescriptor = Pick<
  ScheduledJob,
  | "key"
  | "label"
  | "description"
  | "cadence"
  | "carrier"
  | "schedule"
  | "quietHoursGated"
  | "passName"
> & {
  /** The scheduled pass key; defaults to `default`. */
  passKey?: string;
  /** Whether scheduled admission revives exhausted pass rows. */
  revive?: boolean;
};

/**
 * Live scheduled jobs admitted by `HouseholdMachineryDO` (`admitDaytimeSlot`
 * and `checkStaleRuns`) and `startMailCheck`. Keeping one descriptor table
 * prevents schedule, quiet-hours, and pass-name drift between admission and UI.
 */
export const LIVE_SCHEDULED_JOB_DESCRIPTORS: readonly ScheduledJobDescriptor[] =
  [
    {
      key: "mailbox-discovery",
      label: "Gmail discovery",
      description:
        "Scans each connected Gmail mailbox for new order mail every daytime hour, skipping Run creation when there are no new messages.",
      cadence: "hourly",
      carrier: "pass",
      schedule: SCHEDULE_LABELS.hourly,
      quietHoursGated: true,
      passName: "purchase.mailbox-discovery",
    },
    {
      key: "shop-sync",
      label: "Shop MCP sync",
      description:
        "Syncs recent Shop orders for every Member with a connected Shop account.",
      cadence: "twice_daily",
      carrier: "pass",
      schedule: SCHEDULE_LABELS.twiceDaily,
      quietHoursGated: true,
      passName: "shop.discovery",
      revive: true,
    },
    {
      key: "order-history-sync",
      label: "Order history sync",
      description:
        "Reviews retained order evidence against recorded orders in bounded pages.",
      cadence: "twice_daily",
      carrier: "pass",
      schedule: SCHEDULE_LABELS.twiceDaily,
      quietHoursGated: true,
      passName: "purchase.recorded-order-history",
      revive: true,
    },
    {
      key: "parked-probe-release",
      label: "Parked probe release",
      description:
        "Releases parked configuration, rendition and sweep probes in daylight; skipped when HouseholdMachineryDO reports no parked probes.",
      cadence: "twice_daily",
      carrier: "pass",
      schedule: SCHEDULE_LABELS.twiceDaily,
      quietHoursGated: true,
      passName: "probe.release",
      revive: true,
    },
    {
      key: "funding-resume",
      label: "Funding resume",
      description:
        "Wakes work paused for AI funding once a funding source is usable again; skipped when HouseholdMachineryDO reports no funding waiters.",
      cadence: "twice_daily",
      carrier: "pass",
      schedule: SCHEDULE_LABELS.twiceDaily,
      quietHoursGated: true,
      passName: "funding.resume",
      revive: true,
    },
    {
      key: "stall-watchdog",
      label: "Stall watchdog",
      description:
        "Nudges running Run actors whose progress stalled, driven by HouseholdMachineryDO alarms every 15 daytime minutes.",
      cadence: "hourly",
      carrier: "durable_object",
      schedule: SCHEDULE_LABELS.watchdog,
      quietHoursGated: true,
      passName: null,
    },
    {
      key: "oauth-client-prune",
      label: "OAuth client cleanup",
      description:
        "Deletes self-registered OAuth clients that never reached consent within a day.",
      cadence: "twice_daily",
      carrier: "pass",
      schedule: SCHEDULE_LABELS.twiceDaily,
      quietHoursGated: true,
      passName: "oauth.prune",
      revive: true,
    },
    {
      key: "product-cover-lookup",
      label: "Product cover lookup",
      description:
        "Fetches automatic catalog covers requested by Product creates, retrying failures a bounded number of times; repairs lost save-time wakes.",
      cadence: "twice_daily",
      carrier: "pass",
      schedule: SCHEDULE_LABELS.twiceDaily,
      quietHoursGated: true,
      passName: "product.cover-lookup",
      revive: true,
    },
    {
      key: "daily-maintenance",
      label: "Daily maintenance",
      description: "Runs the household maintenance Run once a day.",
      cadence: "daily_upkeep",
      carrier: "run",
      schedule: SCHEDULE_LABELS.dailyMaintenance,
      quietHoursGated: true,
      passName: "daily.maintenance",
      revive: true,
    },
    {
      key: "hosted-turn-retirement",
      label: "Hosted turn retirement",
      description: "Retires hosted agent turns whose Runs no longer need them.",
      cadence: "daily_upkeep",
      carrier: "pass",
      schedule: SCHEDULE_LABELS.daily,
      quietHoursGated: true,
      passName: "runs.retire-hosted-turns",
      revive: true,
    },
    {
      key: "retention",
      label: "Retention",
      description:
        "Prunes expired execution history while keeping answers, decisions, evidence and unfinished work.",
      cadence: "daily_upkeep",
      carrier: "pass",
      schedule: SCHEDULE_LABELS.daily,
      quietHoursGated: true,
      passName: "retention",
      revive: true,
    },
    {
      key: "recheck-cause",
      label: "Cause recheck",
      description:
        "Rechecks records holding a gap from an older revision of its cause.",
      cadence: "daily_upkeep",
      carrier: "pass",
      schedule: SCHEDULE_LABELS.daily,
      quietHoursGated: true,
      passName: "kernel.recheck-cause",
      revive: true,
    },
    {
      key: "purchase-discovery",
      label: "Purchase discovery",
      description:
        "Admits retained mail and order evidence for purchase import in bounded pages.",
      cadence: "daily_upkeep",
      carrier: "pass",
      schedule: SCHEDULE_LABELS.daily,
      quietHoursGated: true,
      passName: "purchase.discovery",
    },
    {
      key: "embedding-sync",
      label: "Embedding sync",
      description: "Drains pending search embeddings and vector deletions.",
      cadence: "daily_upkeep",
      carrier: "pass",
      schedule: SCHEDULE_LABELS.daily,
      quietHoursGated: true,
      passName: "embedding.sync",
      passKey: "default",
      revive: true,
    },
    {
      key: "photo-embedding-sync",
      label: "Photo embedding sync",
      description: "Drains pending photo vectors and vector deletions.",
      cadence: "daily_upkeep",
      carrier: "pass",
      schedule: SCHEDULE_LABELS.daily,
      quietHoursGated: true,
      passName: "photo-embedding.sync",
      passKey: "default",
      revive: true,
    },
    {
      key: "derived-rebuild",
      label: "Derived rebuild",
      description:
        "Requests a fresh cycle of derived snapshots such as quality scores and gap views.",
      cadence: "daily_upkeep",
      carrier: "pass",
      schedule: SCHEDULE_LABELS.daily,
      quietHoursGated: true,
      passName: "derived.snapshot",
      passKey: "default",
    },
  ];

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
    schedule: SCHEDULE_LABELS.onDemand,
    quietHoursGated: false,
    passName: null,
  },
  {
    key: "shop-rate-limit",
    label: "Shop rate-limit gate",
    description:
      "ShopAccountDurableObject holds each Member's Shop session and spaces calls under Shop's rate limit.",
    cadence: "event_driven",
    carrier: "durable_object",
    schedule: SCHEDULE_LABELS.onDemand,
    quietHoursGated: false,
    passName: null,
  },
] as const satisfies readonly ScheduledJobDescriptor[];
