import { z } from "zod";
import { WAYFINDING_DOMAINS } from "./entity-definitions/definition";
import {
  ledgerPartyShortcode,
  runShortcode,
  vendorShortcode,
} from "./identifier-fields";
import { providerGateState } from "./provider-gate";
import { scheduledJobs } from "./scheduled-jobs";
const count = z.int().nonnegative();
const meta = z.object({
  computedAt: z.iso.datetime().nullable(),
  fromCache: z.boolean(),
  nightMode: z.boolean(),
  quietHoursActive: z.boolean(),
  quietHoursUntil: z.iso.datetime().nullable(),
});
export const overviewInput = z
  .strictObject({ forceRefresh: z.boolean().optional() })
  .optional();
const funnel = z.object({
  known: count,
  related: count,
  disregarded: count,
  previewReady: count,
  accepted: count,
  linked: count,
  failed: count,
});
const vendor = {
  vendorShortcode,
  vendorName: z.string(),
};
const coverageState = z.enum([
  "completed_empty",
  "searched_with_hits",
  "observed_only",
  "unknown",
]);
/** One completed Shop sync window; the receipt row's own id stays storage-only. */
const window = z.object({
  runId: runShortcode.nullable(),
  ledgerPartyId: ledgerPartyShortcode,
  mode: z.enum(["incremental", "backfill"]),
  windowFrom: z.iso.datetime(),
  windowTo: z.iso.datetime(),
  completedAt: z.iso.datetime(),
  nativeOrders: count,
  emailOrders: count,
  standaloneShipments: count,
  linkedPurchases: count,
  pagesFetched: count,
  upstream429Count: count,
  localDeferralCount: count,
});
export const sourcesOverviewData = z.object({
  globalEmailFunnel: funnel.extend({
    bodyDropped: count,
    previewSkipped: count,
    pending: count,
    unsettled: count,
    approximateInboxNote: z.string(),
  }),
  vendorFunnels: z.array(
    funnel.extend({ ...vendor, unattributedCount: count }),
  ),
  vendorOverlapNote: z.string(),
  templateDriftAlerts: z.array(
    z.object({
      vendorShortcode,
      vendorName: z.string(),
      recentSkipRate: z.number(),
      baselineSkipRate: z.number(),
      independentOrderCount: count,
      reason: z.string(),
    }),
  ),
  coverageCalendar: z.array(
    z.object({
      month: z.string().regex(/^\d{4}-\d{2}$/),
      mailState: coverageState,
      shopState: coverageState,
      emailCount: count,
      shopOrderCount: count,
    }),
  ),
  shopTimeline: z.object({
    connectedMembers: count,
    activeRetryAt: z.iso.datetime().nullable(),
    totalUpstream429s: count,
    totalLocalDeferrals: count,
    recentWindows: z.array(window),
  }),
  providerGates: z.array(providerGateState).default([]),
  purchaseConvergence: z.object({
    total: count,
    threeWayMatched: count,
    twoWayMatched: count,
    singleSource: count,
    shippingNotExpected: count,
    missingEvidence: count,
    recent: z.array(
      z.object({
        shortcode: z.string(),
        vendorName: z.string().nullable(),
        hasEmail: z.boolean(),
        hasShop: z.boolean(),
        shopOriginIndependent: z.boolean(),
        hasBank: z.boolean(),
        hasShipment: z.boolean(),
        shippingExpected: z.boolean(),
      }),
    ),
  }),
  orderRecoveryInbox: z.array(
    z.object({
      kind: z.enum([
        "unallocated_charge",
        "shop_email_lead",
        "retailer_shortlist",
      ]),
      vendorName: z.string(),
      vendorShortcode: z.string().nullable(),
      orderCount: count,
      totalCents: z.int(),
      effort: z.enum(["low", "medium", "high"]),
      actionLabel: z.string(),
      targetLink: z.string(),
    }),
  ),
  bankBalanceSheet: z.object({
    declaredRows: count,
    retainedMemberships: count,
    uniqueOccurrences: count,
    acceptedTransactions: count,
    allocatedPurchases: count,
    heldOrReviewCount: count,
    unmatchedCount: count,
  }),
  attachmentSearch: z.object({
    totalImages: count,
    photoVectorsReady: count,
    photoVectorsPending: count,
    photoVectorsBackingOff: count,
    photoVectorsParked: count,
    pdfTotal: count,
    pdfMarkdownCached: count,
    textVectorsReady: count,
    textVectorsStale: count,
    textVectorsMissing: count,
  }),
});
export const qualityOverviewData = z.object({
  entityScorecard: z.array(
    z.object({
      entityType: z.string(),
      label: z.string(),
      totalRecords: count,
      satisfied: count,
      open: count,
      excepted: count,
      unassessed: count,
      completenessPct: z.number().nullable(),
      blockers: z.object({
        autoEnrichable: count,
        needsYou: count,
        waitingEvidence: count,
        terminalExempt: count,
      }),
    }),
  ),
  cohortTrend: z.array(
    z.object({
      cohortDate: z.iso.date(),
      totalOpen: count,
      totalSatisfied: count,
      totalExcepted: count,
    }),
  ),
  externalIdMatrix: z.array(
    z.object({
      entityType: z.string(),
      kind: z.string(),
      source: z.string(),
      issuerVendorName: z.string().nullable(),
      coveredEntities: count,
      eligibleEntities: count,
      liveClaims: count,
      historicalClaims: count,
      missingPrimaryCount: count,
      softDeletedParentClaims: count,
      coveragePct: z.number().nullable(),
    }),
  ),
  typedEvidence: z.array(
    z.object({
      kind: z.enum([
        "gmail",
        "shop_order",
        "usda_fdc",
        "bank_statement",
        "shipment_tracking",
      ]),
      entityType: z.string(),
      coveredEntities: count,
      eligibleEntities: count,
    }),
  ),
  identityDisagreements: z.array(
    z.object({
      kind: z.enum([
        "issuer_drift",
        "competing_alias",
        "missing_primary",
        "soft_deleted_parent",
      ]),
      entityType: z.string(),
      summary: z.string(),
      count,
      sampleShortcode: z.string().nullable(),
    }),
  ),
  provenanceMix: z.array(
    z.object({
      entityType: z.string(),
      own: count,
      inherited: count,
      defaulted: count,
      allocated: count,
      computed: count,
      missing: count,
      ambiguous: count,
    }),
  ),
  standingAnswerImpact: z.array(
    z.object({
      label: z.string(),
      affectedCount: count,
      shortcode: z.string(),
    }),
  ),
  recipeWaterfall: z.object({
    totalLines: count,
    linkedIngredient: count,
    linkedProduct: count,
    hasNutrition: count,
    hasUnitConversion: count,
    hasUsablePrice: count,
  }),
  leverageRanking: z.array(
    z.object({
      entityType: z.string(),
      shortcode: z.string(),
      label: z.string(),
      gapKind: z.string(),
      affectedCount: count,
      impactSummary: z.string(),
    }),
  ),
});
export const sourcesOverview = z.object({
  meta,
  data: sourcesOverviewData.nullable(),
});
export const qualityOverview = z.object({
  meta,
  data: qualityOverviewData.nullable(),
});
export type SourcesOverview = z.infer<typeof sourcesOverview>;
export type QualityOverview = z.infer<typeof qualityOverview>;

const nocWindow = z.enum(["24h", "7d", "30d", "all"]);
export const nocTopologyInput = z.strictObject({
  window: nocWindow.default("7d"),
  vendorId: vendorShortcode.optional(),
  forceRefresh: z.boolean().optional(),
});
const stageId = z.enum([
  "sources",
  "runtime",
  "pipelines",
  "entities",
  "projections",
]);
const pct = z.number().min(0).max(100);
const fact = z.object({ label: z.string(), value: z.string() });
const node = z.object({
  id: z.string(),
  stageId,
  title: z.string(),
  subtitle: z.string(),
  domain: z.enum([...WAYFINDING_DOMAINS, "system"]),
  verdict: z.enum([
    "healthy",
    "progressing",
    "waiting",
    "held",
    "stalled",
    "needs_you",
  ]),
  primaryMetric: z.string(),
  deltaLabel: z.string(),
  qualityMetric: z.string(),
  completenessPct: pct.nullable(),
  meter: z.object({ done: pct, active: pct, warn: pct, err: pct, drop: pct }),
  tags: z.array(z.string()),
  healthTags: z.array(z.string()),
  qualityTags: z.array(z.string()),
  facts: z.array(fact),
  breakdown: z.array(
    fact.extend({ tone: z.enum(["default", "warn", "err", "ok"]).optional() }),
  ),
  drillLink: z.string(),
  scheduledJobs: scheduledJobs.optional(),
});
export const nocTopologyData = z.object({
  neonState: z.enum(["sleeping", "awake"]),
  availableVendors: z
    .array(
      z.object({
        shortcode: vendorShortcode,
        name: z.string(),
        emailCount: count,
        purchaseCount: count,
      }),
    )
    .max(30),
  stages: z.array(z.object({ id: stageId, title: z.string() })).length(5),
  nodes: z.array(node),
  edges: z.array(
    z.object({
      id: z.string(),
      source: z.string(),
      target: z.string(),
      volume: count,
      active: z.boolean(),
      label: z.string(),
      funnel: z
        .object({ kept: count, disregarded: count, failed: count })
        .nullable(),
      dropReasons: z.array(
        z.object({ reason: z.string(), count, link: z.string() }),
      ),
      proofClass: z.string().nullable(),
    }),
  ),
  neonTimeline: z
    .array(
      z.object({
        hourPacific: z.int().min(0).max(23),
        wakes: count,
        maxAcquireMs: z.number().nonnegative(),
        quietHour: z.boolean(),
        quietNoProgressClaims: count.default(0),
        unexpectedQuietWake: z.boolean(),
      }),
    )
    .length(24),
  neonTimelineObserved: z.boolean(),
  providerGates: z.array(providerGateState).default([]),
  summary: z.object({
    activeRuns: count,
    stalledRuns: count,
    needsYouCount: count,
    openQualityChecks: count,
    upstream429Count: count,
    quietHeldCount: count,
    nextScheduledLabel: z.string(),
  }),
});
export const nocTopology = z.object({
  meta: meta.extend({
    window: nocWindow,
    vendorId: vendorShortcode.nullable(),
  }),
  data: nocTopologyData.nullable(),
});
export type NocTopology = z.infer<typeof nocTopology>;
export type NocTopologyData = z.infer<typeof nocTopologyData>;
export type NocTopologyInput = z.input<typeof nocTopologyInput>;

const stamp = z.iso.datetime().nullable();
const textOrNull = z.string().nullable();
const outcomeItem = z.object({
  key: z.string(),
  verbLabel: z.string(),
  count,
  sinceLastSeenCount: count,
  domain: z.string(),
  link: z.string(),
});
export const activitySinceInput = z.strictObject({
  since: z.iso.datetime().optional(),
});
export const activitySince = z.object({
  sinceAt: z.iso.datetime(),
  items: z.array(outcomeItem),
  entries: z.array(
    z.object({
      entity: z.string(),
      shortcode: z.string().nullable(),
      action: z.string(),
      at: z.iso.datetime(),
    }),
  ),
  moreEntries: z.boolean(),
});
export const activitySeen = z.object({ activitySeenAt: z.iso.datetime() });
const heartbeat = z.object({
  key: z.enum(["gmail", "inbound", "shop", "bank", "caldav"]),
  label: z.string(),
  expectedCadence: z.string(),
  lastSeenAt: stamp,
  status: z.enum(["healthy", "quiet", "never"]),
  detail: z.string(),
});
const vitals = z.object({
  pantryRecountAgeDays: count.nullable(),
  recipesMissingNutritionCount: count,
  gardenLogAgeDays: count.nullable(),
  overdueMaintenanceTasksCount: count,
  moneyImportedThroughDate: z.iso.date().nullable(),
});
const pulseSummary = z.object({
  caughtUpSentence: z.string(),
  needsYouCount: count,
  retryingCount: count,
  sourceHeartbeats: z.array(heartbeat),
  vitals,
  paidAiWeekCents: count,
});
export const healthDigestData = pulseSummary.extend({
  activeRuns: count,
  stalledRuns: count,
});
export const healthDigest = z.object({
  meta,
  data: healthDigestData.nullable(),
});
export const householdPulseData = pulseSummary.extend({
  statusTone: z.enum(["ok", "warn", "quiet"]),
  handledDigest: z.object({
    sinceAt: stamp,
    windowDays: count,
    items: z.array(outcomeItem),
  }),
  arriving: z.array(
    z.object({
      shipmentShortcode: z.string(),
      purchaseShortcode: textOrNull,
      vendorName: z.string(),
      carrier: textOrNull,
      trackingNumber: textOrNull.optional(),
      status: z.string(),
      statusDay: z.iso.date().nullable().optional(),
      outForDelivery: z.boolean(),
      etaDate: z.iso.date().nullable(),
      itemSummary: textOrNull,
      itemCount: count,
      imageUrl: textOrNull,
      convergence: z.object({
        hasEmail: z.boolean(),
        hasShop: z.boolean(),
        hasCharge: z.boolean(),
        delivered: z.boolean(),
      }),
    }),
  ),
  whereIsMyUpdate: z.object({
    photoRun: z
      .object({
        shortcode: z.string(),
        label: z.string(),
        stateSummary: z.string(),
        updatedAt: z.iso.datetime(),
        nextActor: z.string(),
      })
      .nullable(),
    calendarFeed: z.object({
      publishedAt: stamp,
      changeSeq: count.nullable(),
      statusLabel: z.string(),
    }),
  }),
});
export const householdPulse = z.object({
  meta,
  data: householdPulseData.nullable(),
});
export const financeAnomalies = z.object({
  missingRecurringBills: z.array(
    z.object({
      vendorShortcode: z.string(),
      vendorName: z.string(),
      cadenceDays: count,
      daysSinceLast: count,
      typicalCents: z.int(),
    }),
  ),
  categorySpikes: z.array(
    z.object({
      categoryShortcode: z.string(),
      categoryName: z.string(),
      current30dCents: z.int(),
      trailingAvgCents: z.int(),
      deltaPct: z.number(),
    }),
  ),
  unsettledPurchases: z.array(
    z.object({
      purchaseShortcode: z.string(),
      vendorName: z.string(),
      purchasedAt: z.iso.date(),
      totalCents: z.int(),
      daysOpen: count,
    }),
  ),
  unmatchedSettlements: z.array(
    z.object({
      transactionShortcode: z.string(),
      description: z.string(),
      postedAt: z.iso.date(),
      amountCents: z.int(),
      daysOpen: count,
    }),
  ),
});
export const traceInput = z.strictObject({
  id: z
    .string()
    .trim()
    .min(1)
    .max(512)
    .describe(
      "A Cubby shortcode, record UUID, or a retained email message ID belonging to this member.",
    ),
});
const traceRecord = z.object({
  entity: z.string(),
  shortcode: z.string(),
  label: z.string(),
});
export const recordTrace = z.object({
  root: traceRecord,
  steps: z.array(
    traceRecord.extend({
      stage: z.enum([
        "import",
        "evidence",
        "run",
        "booking",
        "settlement",
        "fulfillment",
        "catalog",
      ]),
      at: stamp,
      relation: z.string(),
      isRoot: z.boolean(),
    }),
  ),
});

export type HouseholdPulse = z.infer<typeof householdPulse>;
export type FinanceAnomalies = z.infer<typeof financeAnomalies>;
export type RecordTrace = z.infer<typeof recordTrace>;
export type ActivitySeen = z.infer<typeof activitySeen>;
