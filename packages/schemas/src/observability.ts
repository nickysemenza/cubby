import { z } from "zod";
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
  vendorId: z.string(),
  vendorShortcode: z.string(),
  vendorName: z.string(),
};
const coverageState = z.enum([
  "completed_empty",
  "searched_with_hits",
  "observed_only",
  "unknown",
]);
const window = z.object({
  id: z.guid(),
  runId: z.guid().nullable(),
  ledgerPartyId: z.guid(),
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
      vendorId: z.string(),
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
