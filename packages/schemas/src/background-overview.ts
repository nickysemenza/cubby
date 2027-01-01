import { z } from "zod";

import {
  ledgerPartyShortcode,
  runShortcode,
  vendorAccountShortcode,
  vendorShortcode,
} from "./identifier-fields";
import { providerGateState } from "./provider-gate";
import { runPurpose } from "./run-fields";
import { workGoalId } from "./values/work-goals";

const count = z.int().nonnegative();
const stamp = z.iso.datetime().nullable();
const textOrNull = z.string().nullable();

/**
 * Discriminated union for goal and source progress. A percentage exists ONLY
 * on `fraction` when a real total exists; date cursors, freshness timestamps,
 * and open/shared counts never fabricate a percentage.
 */
export const goalProgressSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("fraction"),
    done: count,
    total: count,
    percent: z.int().min(0).max(100).nullable(),
    unit: z.string(),
    label: z.string(),
    detail: textOrNull.default(null),
  }),
  z.object({
    kind: z.literal("cursor"),
    cursorAt: stamp,
    cursorDay: z.iso.date().nullable(),
    label: z.string(),
    detail: textOrNull.default(null),
  }),
  z.object({
    kind: z.literal("freshness"),
    checkedAt: stamp,
    label: z.string(),
    detail: textOrNull.default(null),
  }),
  z.object({
    kind: z.literal("count"),
    value: count,
    unit: z.string(),
    /** True when sibling brands share these records and rows must never be summed. */
    shared: z.boolean().default(false),
    label: z.string(),
    detail: textOrNull.default(null),
  }),
]);
export type GoalProgress = z.infer<typeof goalProgressSchema>;

const goalStateSchema = z.enum([
  "running",
  "waiting",
  "paused",
  "off",
  "failed",
  "done",
  "unknown",
]);

const goalBlockerSchema = z.object({
  summary: z.string(),
  actor: z
    .enum(["member", "provider", "system", "chrome", "quiet_hours"])
    .nullable(),
  untilAt: stamp,
  untilLabel: textOrNull,
});

/** Typed counts behind one row of a goal's table, so clients never parse labels. */
const backgroundGoalMeasuresSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("sort_mail"),
    sorted: count,
    waiting: count,
    total: count,
  }),
  z.object({
    kind: z.literal("import_mail"),
    /** Emails an import will still pick up. */
    waiting: count,
    /** Emails an ended import read without finding an order. */
    triedNoOrder: count,
    failed: count,
    /** Emails no import can pick up, such as ones whose original was not kept. */
    notImportable: count,
    lastImportAt: stamp,
  }),
  z.object({
    kind: z.literal("itemize"),
    itemized: count,
    missing: count,
    total: count,
  }),
  z.object({
    kind: z.literal("charges"),
    charges: count,
    totalCents: count,
    /** Merchant text exactly as the bank wrote it; null when the bank named none. */
    merchant: textOrNull,
  }),
  z.object({
    kind: z.literal("research"),
    researched: count,
    left: count,
    /** Null when failures are not recorded per account. */
    failed: count.nullable(),
    total: count,
  }),
]);
export type BackgroundGoalMeasures = z.infer<
  typeof backgroundGoalMeasuresSchema
>;

/** Why a table's rows do not add up to the goal's total. */
const backgroundGoalOverlapSchema = z.object({
  /** Distinct records counted in more than one row. */
  inSeveralRows: count,
  /** Sum of (rows counting a record - 1), so rows - extraRowCount + inNoRow is the total. */
  extraRowCount: count,
  /** Distinct records that no row counts. */
  inNoRow: count,
});

/** Saved daily progress for one goal; null until two days are recorded. */
const backgroundGoalTrendSchema = z.object({
  points: z.array(z.object({ day: z.iso.date(), done: count, total: count })),
  /** The earlier day the change is measured from. */
  sinceDay: z.iso.date(),
  doneChange: z.int(),
  openChange: z.int(),
  /** Null unless the open count is falling steadily. */
  estimatedFinishDay: z.iso.date().nullable(),
});
export type BackgroundGoalTrend = z.infer<typeof backgroundGoalTrendSchema>;

const backgroundGoalAccountSchema = z.object({
  vendorAccountId: vendorAccountShortcode.nullable(),
  vendorId: vendorShortcode.nullable(),
  label: z.string(),
  memberShortcode: ledgerPartyShortcode.nullable(),
  progress: goalProgressSchema,
  state: goalStateSchema,
  stateLabel: z.string(),
  reason: z.string(),
  blocker: textOrNull,
  /** True when sibling brands share these records; never sum across rows. */
  countsShared: z.boolean().default(false),
  measures: backgroundGoalMeasuresSchema.nullable().default(null),
});
export type BackgroundGoalAccount = z.infer<typeof backgroundGoalAccountSchema>;

const backgroundGoalSourceSchema = z.object({
  id: z.string(),
  label: z.string(),
  memberShortcode: ledgerPartyShortcode.nullable(),
  progress: goalProgressSchema,
  state: goalStateSchema,
  stateLabel: z.string(),
  reason: z.string(),
  blocker: textOrNull,
  nextAt: stamp,
  accounts: z.array(backgroundGoalAccountSchema),
  /** True total of matching accounts before bounding `accounts`. */
  accountsTotal: count,
  accountsTruncated: z.boolean(),
  measures: backgroundGoalMeasuresSchema.nullable().default(null),
  overlap: backgroundGoalOverlapSchema.nullable().default(null),
});
export type BackgroundGoalSource = z.infer<typeof backgroundGoalSourceSchema>;

const backgroundGoalEntrySchema = z.object({
  id: workGoalId,
  label: z.string(),
  target: z.string(),
  progress: goalProgressSchema,
  secondaryMeasure: z
    .object({
      label: z.string(),
      progress: goalProgressSchema,
    })
    .nullable()
    .default(null),
  state: goalStateSchema,
  stateLabel: z.string(),
  reason: z.string(),
  nextItemRule: z.string(),
  schedule: textOrNull,
  blocker: goalBlockerSchema.nullable(),
  nextAt: stamp,
  overlapNote: textOrNull.default(null),
  /** When the oldest item still waiting was received, for goals that know it. */
  oldestWaitingAt: stamp.default(null),
  trend: backgroundGoalTrendSchema.nullable().default(null),
  sources: z.array(backgroundGoalSourceSchema),
});
export type BackgroundGoalEntry = z.infer<typeof backgroundGoalEntrySchema>;

const activeWorkRunSchema = z.object({
  runId: runShortcode,
  purpose: runPurpose,
  goalId: workGoalId,
  goalLabel: z.string(),
  subject: z.string(),
  reason: textOrNull,
  startedAt: stamp,
  memberShortcode: ledgerPartyShortcode.nullable(),
  vendorAccountId: vendorAccountShortcode.nullable(),
  vendorId: vendorShortcode.nullable(),
  holdsCoordinatorSlot: z.boolean(),
  stalled: z.boolean(),
});
export type ActiveWorkRun = z.infer<typeof activeWorkRunSchema>;

const backgroundRecentEventSchema = z.object({
  id: z.string(),
  kind: z.enum(["run", "browser_read_failed"]),
  at: z.iso.datetime(),
  goalId: workGoalId,
  goalLabel: z.string(),
  subject: z.string(),
  reason: textOrNull,
  outcome: textOrNull,
  status: z.string(),
  error: textOrNull,
  durationMs: count.nullable(),
  runId: runShortcode.nullable(),
  predecessorRunId: runShortcode.nullable(),
  parentRunId: runShortcode.nullable(),
  vendorAccountId: vendorAccountShortcode.nullable(),
  vendorId: vendorShortcode.nullable(),
  memberShortcode: ledgerPartyShortcode.nullable(),
  /** Observed redirect origin on a `host_changed` failed browser read (direct owner only). */
  redirectOrigin: textOrNull.default(null),
});
export type BackgroundRecentEvent = z.infer<typeof backgroundRecentEventSchema>;

const stuckWorkItemSchema = z.object({
  kind: z.string(),
  goalId: workGoalId,
  goalLabel: z.string(),
  runId: runShortcode.nullable(),
  subject: z.string(),
  reason: z.string(),
  error: textOrNull,
  at: z.iso.datetime(),
  controlledByViewer: z.boolean().default(false),
  /** True when only a sign-in or authorization by its member moves it on. */
  needsMemberAction: z.boolean().default(false),
});
export type StuckWorkItem = z.infer<typeof stuckWorkItemSchema>;

const coordinatorSlotHolderSchema = z.object({
  runId: runShortcode.nullable(),
  purpose: textOrNull,
  goalId: workGoalId.nullable(),
  goalLabel: textOrNull,
  subject: textOrNull,
  memberShortcode: ledgerPartyShortcode.nullable(),
});
export type CoordinatorSlotHolder = z.infer<typeof coordinatorSlotHolderSchema>;

const sharedLimitsSchema = z.object({
  coordinatorSlots: z.object({
    max: count,
    mailImportAutoMax: count,
    /** Null when CronGate is unavailable; 0 when CronGate answers with no active holders. */
    used: count.nullable(),
    holders: z.array(coordinatorSlotHolderSchema),
  }),
  quietHours: z.object({
    active: z.boolean(),
    startHour: count,
    endHour: count,
    timeZone: z.string(),
    untilAt: stamp,
    summary: z.string(),
  }),
  providerGates: z.array(providerGateState),
  chrome: z.object({
    connectedBrowsers: count,
    activeGrants: count,
    lastSeenAt: stamp,
    unattendedEnabledMembers: count,
    summary: z.string(),
  }),
  openQuestions: z.object({
    totalCount: count.nullable(),
    alertCount: count.nullable(),
    clusterCount: count.nullable(),
    summary: z.string(),
  }),
});

const runsByHourBucketSchema = z.object({
  hourStart: z.iso.datetime(),
  count,
  quiet: z.boolean(),
  partial: z.boolean(),
});
export type RunsByHourBucket = z.infer<typeof runsByHourBucketSchema>;

/** Enough for every account and merchant; the web page asks for all of them. */
export const BACKGROUND_ACCOUNT_LIMIT_MAX = 500;

export const backgroundOverviewInput = z
  .strictObject({
    forceRefresh: z.boolean().optional(),
    accountLimit: z.int().min(1).max(BACKGROUND_ACCOUNT_LIMIT_MAX).optional(),
    readOnly: z.boolean().optional(),
  })
  .optional();

export const backgroundOverviewData = z.object({
  /** When each shared stale-while-revalidate aggregate input was last computed (null when unavailable). */
  inputComputedAt: z.object({
    sources: stamp,
    quality: stamp,
    pulse: stamp,
    mailSearches: stamp,
    mailAccounts: stamp.optional(),
    itemizationAccounts: stamp.optional(),
    productAccounts: stamp.optional(),
    paymentMatch: stamp.optional(),
    activeParcels: stamp.optional(),
  }),
  goals: z.array(backgroundGoalEntrySchema),
  activeNow: z.object({
    /** Null when a quiet-hours copy cannot be checked against live slots. */
    total: count.nullable(),
    items: z.array(activeWorkRunSchema),
  }),
  recentEvents: z.array(backgroundRecentEventSchema),
  stuck: z.object({
    totalCount: count,
    otherMemberStuckWork: z.boolean(),
    items: z.array(stuckWorkItemSchema),
  }),
  sharedLimits: sharedLimitsSchema,
  /** Trailing 24 hours, oldest first. */
  runsByHour: z.array(runsByHourBucketSchema).length(24),
});
export type BackgroundOverviewData = z.infer<typeof backgroundOverviewData>;

const snapshotMeta = z.object({
  computedAt: stamp,
  fromCache: z.boolean(),
  nightMode: z.boolean(),
  quietHoursActive: z.boolean(),
  quietHoursUntil: stamp,
  stale: z.boolean().optional(),
});

export const backgroundOverview = z.object({
  meta: snapshotMeta,
  data: backgroundOverviewData.nullable(),
});
export type BackgroundOverview = z.infer<typeof backgroundOverview>;

export const vendorAccountOverviewInput = z.strictObject({
  vendorAccountId: vendorAccountShortcode,
});

const vendorAccountRunSummarySchema = z.object({
  runId: runShortcode,
  purpose: runPurpose,
  goalId: workGoalId,
  goalLabel: z.string(),
  subject: z.string(),
  reason: textOrNull,
  outcome: textOrNull,
  status: z.string(),
  startedAt: stamp,
  endedAt: stamp,
  predecessorRunId: runShortcode.nullable(),
  /** True when this Run had no direct `vendorAccountId` and matched via vendor + member mail scope. */
  matchedWithoutVendorAccountId: z.boolean(),
});
export type VendorAccountRunSummary = z.infer<
  typeof vendorAccountRunSummarySchema
>;

const vendorAccountGoalEntrySchema = z.object({
  goalId: workGoalId,
  goalLabel: z.string(),
  progress: goalProgressSchema,
  state: goalStateSchema,
  stateLabel: z.string(),
  reason: z.string(),
  nextItemRule: z.string(),
  blocker: textOrNull,
  countsShared: z.boolean().default(false),
});
export type VendorAccountGoalEntry = z.infer<
  typeof vendorAccountGoalEntrySchema
>;

export const vendorAccountOverview = z.object({
  observedAt: z.iso.datetime(),
  /** `owner` when the viewer owns this VendorAccount as a direct member; `restricted` hides private mail, Chrome and private Runs. */
  accessScope: z.enum(["owner", "restricted"]),
  account: z.object({
    id: vendorAccountShortcode,
    label: z.string(),
    vendorId: vendorShortcode,
    vendorName: z.string(),
    website: textOrNull,
    browserDomains: z.array(z.string()),
    memberShortcode: ledgerPartyShortcode,
    memberName: z.string(),
  }),
  sharedBrandNote: textOrNull,
  mail: z
    .object({
      searches: goalProgressSchema,
      undecidedCount: count,
      unlinkedRelatedCount: count,
      linkedOrderCount: count,
      shared: z.boolean(),
      sharedBrandCount: count,
      historicalSearchEnabled: z.boolean(),
    })
    .nullable(),
  purchases: z.object({
    totalCount: count,
    checkedItemizationCount: count,
    needsItemizationCount: count,
    unassessedCount: count,
    missingAccountForVendorCount: count,
    progress: goalProgressSchema,
  }),
  payments: z.object({
    unmatchedChargeCount: count,
    unmatchedTotalCents: z.int(),
    progress: goalProgressSchema,
  }),
  products: z.object({
    totalCount: count,
    completeCount: count,
    researchGapCount: count,
    waitingEvidenceCount: count,
    unassessedCount: count,
    /** True when one or more products bought on this account are also bought through another account. */
    countsShared: z.boolean().default(false),
    progress: goalProgressSchema,
  }),
  chromeStatus: z
    .object({
      redirectBackoffActive: z.boolean(),
      redirectBackoffUntil: stamp,
      redirectOrigin: textOrNull,
      redirectRunId: runShortcode.nullable(),
      storeStopActive: z.boolean(),
      storeStopKind: z.enum(["purchase", "product"]).nullable(),
      storeStopAt: stamp,
      storeStopRunId: runShortcode.nullable(),
    })
    .nullable(),
  runs: z.array(vendorAccountRunSummarySchema),
  goals: z.array(vendorAccountGoalEntrySchema),
});
export type VendorAccountOverview = z.infer<typeof vendorAccountOverview>;

/** Build a `fraction` progress value; percentage exists only when `total > 0`. */
export function fractionProgress(
  done: number,
  total: number,
  unit: string,
  options?: { label?: string; detail?: string | null },
): Extract<GoalProgress, { kind: "fraction" }> {
  const safeDone = Math.max(0, Math.trunc(done));
  const safeTotal = Math.max(0, Math.trunc(total));
  const percent =
    safeTotal > 0
      ? Math.min(100, Math.max(0, Math.round((safeDone / safeTotal) * 100)))
      : null;
  return {
    kind: "fraction",
    done: safeDone,
    total: safeTotal,
    percent,
    unit,
    label:
      options?.label ??
      `${safeDone.toLocaleString("en-US")} / ${safeTotal.toLocaleString("en-US")} ${unit}`,
    detail: options?.detail ?? null,
  };
}

/** Build a `cursor` progress value (unknown total, never carries a percentage). */
export function cursorProgress(
  cursorAt: string | null,
  cursorDay: string | null,
  label: string,
  detail: string | null = null,
): Extract<GoalProgress, { kind: "cursor" }> {
  return {
    kind: "cursor",
    cursorAt,
    cursorDay,
    label,
    detail,
  };
}

/** Build a `freshness` progress value (last check timestamp, never carries a percentage). */
export function freshnessProgress(
  checkedAt: string | null,
  label: string,
  detail: string | null = null,
): Extract<GoalProgress, { kind: "freshness" }> {
  return {
    kind: "freshness",
    checkedAt,
    label,
    detail,
  };
}

/** Build a `count` progress value (open or shared count, never carries a percentage). */
export function countProgress(
  value: number,
  unit: string,
  options?: { shared?: boolean; label?: string; detail?: string | null },
): Extract<GoalProgress, { kind: "count" }> {
  const safeValue = Math.max(0, Math.trunc(value));
  const shared = options?.shared ?? false;
  return {
    kind: "count",
    value: safeValue,
    unit,
    shared,
    label:
      options?.label ??
      `${safeValue.toLocaleString("en-US")} ${unit}${shared ? " (shared)" : ""}`,
    detail: options?.detail ?? null,
  };
}
