import { z } from "zod";
import { reportBlock } from "./entity-report";
import { shipmentEstimateBounds } from "./shipment-evidence";
import {
  googleCalendarKindSchema,
  googleCalendarReceiptStatusSchema,
  googleCalendarSyncTriggerSchema,
} from "./calendar-kinds";
import {
  dataSourceKey,
  evidenceRoute,
  householdDataSourceKey,
} from "./data-sources";
import {
  ledgerPartyShortcode,
  recipeShortcode,
  runShortcode,
} from "./identifier-fields";
import { contributionRole } from "./ledger-party-fields";
import { messageIntakeTimeline } from "./message-intake";
import { parcelTimeline } from "./parcel";
import { providerGateState } from "./provider-gate";
import { syncActivityDay } from "./sync-activity";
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
const mailByMemberDay = z.object({
  day: z.iso.date(),
  received: count,
  /** Emails received that household day and linked to a Purchase now. */
  linked: count,
});
const mailByMemberEntry = z.object({
  ledgerPartyId: ledgerPartyShortcode,
  funnel: z.object({
    known: count,
    related: count,
    linked: count,
    failed: count,
    pending: count,
  }),
  queue: z.object({
    readyToImport: count,
    waitingClassification: count,
    researching: count,
    activeRuns: count,
  }),
  /**
   * Last SYNC_ACTIVITY_DAYS household days (America/Los_Angeles) by
   * Email.receivedAt, zero-filled, excluding future dates. `linked` counts
   * Emails received that day and linked to a Purchase now.
   */
  days: z.array(mailByMemberDay),
});
const sourceDaysByMemberEntry = z.object({
  source: z.enum(["shop", "parcel", "google-calendar", "messages"]),
  /** Owning household member shortcode, or null when the receipt has no owner. */
  ledgerPartyId: ledgerPartyShortcode.nullable(),
  days: z.array(syncActivityDay),
});
const coverageState = z.enum([
  "completed_empty",
  "searched_with_hits",
  "observed_only",
  "unknown",
]);
const coverageCalendarMember = z.object({
  ledgerPartyId: ledgerPartyShortcode,
  mailState: coverageState,
  shopState: coverageState,
  emailCount: count,
  shopOrderCount: count,
});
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
/** One Google Calendar sync attempt; the receipt row's own id stays storage-only. */
const googleCalendarTimelineReceipt = z.object({
  sourceName: z.string().nullable(),
  sourceKind: googleCalendarKindSchema.nullable(),
  ledgerPartyId: ledgerPartyShortcode.nullable(),
  trigger: googleCalendarSyncTriggerSchema,
  status: googleCalendarReceiptStatusSchema,
  eventsUpserted: count,
  eventsDeleted: count,
  durationMs: count,
  errorCode: z.string().nullable(),
  errorMessage: z.string().nullable(),
  createdAt: z.iso.datetime(),
});
const googleCalendarTimeline = z.object({
  connectedAccounts: count,
  enabledCalendars: count,
  failingCalendars: count,
  authRequiredCalendars: count,
  lastSuccessAt: z.iso.datetime().nullable(),
  recentReceipts: z.array(googleCalendarTimelineReceipt),
});
const sourceReceiptDay = z.object({
  day: z.iso.date(),
  receipts: count,
  /** Rate limits or deferrals carried by the receipts. Null if the source does not record the metric. */
  upstream429Count: count.nullable(),
  localDeferralCount: count.nullable(),
});
const sourceFacts = z.object({
  key: householdDataSourceKey,
  /** When the source last reported anything to Cubby, successful or not. */
  lastReportedAt: z.iso.datetime().nullable(),
  /** When a check last finished without an error, even if it found nothing. */
  lastSuccessfulCheckAt: z.iso.datetime().nullable(),
  /** When the source last brought in something Cubby did not have. */
  lastNewEvidenceAt: z.iso.datetime().nullable(),
  /** Null when the source has no connection to make, such as a file import. */
  connected: z.boolean().nullable(),
});
/**
 * One source as its reader sees it. Built after the snapshot is read: `state`
 * depends on today's date, and a private source appears only to its member.
 */
const sourceStatus = sourceFacts.extend({
  key: dataSourceKey,
  state: z.enum(["ok", "due", "overdue", "never", "not_connected"]),
});
export const sourcesOverviewData = z.object({
  /** Household facts only, because every member reads the same snapshot. */
  sources: z.array(sourceFacts).default([]),
  /** Seven UTC days, including the current partial day. Only receipt-backed source rows are present. */
  receiptHistory: z
    .object({
      shop: z.array(sourceReceiptDay),
      parcel: z.array(sourceReceiptDay),
      "google-calendar": z.array(sourceReceiptDay),
      messages: z.array(sourceReceiptDay),
    })
    .optional(),
  /** Current records grouped by UTC activity day. These are not sync attempts. */
  activityHistory: z
    .array(
      z.object({
        day: z.iso.date(),
        emailsAdded: count,
        bankImports: count,
        photosLastEmbedded: count,
        calDavWrites: count,
      }),
    )
    .optional(),
  globalEmailFunnel: funnel.extend({
    bodyDropped: count,
    previewSkipped: count,
    pending: count,
    unsettled: count,
    approximateInboxNote: z.string(),
  }),
  /**
   * Mail import's live queue: Emails ready for first admission, upstream
   * classification and in-flight research, Run slots, and the last hour's
   * completed throughput.
   */
  mailImportQueue: z.object({
    readyToImport: count,
    waitingClassification: count,
    researching: count,
    activeRuns: count,
    maxActiveRuns: count,
    oldestReadyReceivedAt: z.iso.datetime().nullable(),
    newestReadyReceivedAt: z.iso.datetime().nullable(),
    lastHourCompletedRuns: count,
    lastHourCompletedEmails: count,
    lastHourAvgEmailsPerRun: z.number().nullable(),
    lastHourMedianDurationSec: z.number().nullable(),
  }),
  /** Per-member mail funnel, live queue counts, and 30-day received/linked history. */
  mailByMember: z.array(mailByMemberEntry).optional(),
  /** Daily receipt counts per source and member over the last SYNC_ACTIVITY_DAYS household days. */
  sourceDaysByMember: z.array(sourceDaysByMemberEntry).optional(),
  coverageCalendar: z.array(
    z.object({
      month: z.string().regex(/^\d{4}-\d{2}$/),
      mailState: coverageState,
      shopState: coverageState,
      emailCount: count,
      shopOrderCount: count,
      byMember: z.array(coverageCalendarMember).optional(),
    }),
  ),
  shopTimeline: z.object({
    connectedMembers: count,
    activeRetryAt: z.iso.datetime().nullable(),
    totalUpstream429s: count,
    totalLocalDeferrals: count,
    recentWindows: z.array(window),
  }),
  parcelTimeline,
  googleCalendarTimeline: googleCalendarTimeline.default({
    connectedAccounts: 0,
    enabledCalendars: 0,
    failingCalendars: 0,
    authRequiredCalendars: 0,
    lastSuccessAt: null,
    recentReceipts: [],
  }),
  messageIntakeTimeline,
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
        /** Owning member shortcodes from the purchase-owner rule; empty means household. */
        ledgerPartyIds: z.array(ledgerPartyShortcode).optional(),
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
      /** The one owning member of the grouped records; empty means household. */
      ledgerPartyIds: z.array(ledgerPartyShortcode).optional(),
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
export const recipeCoverageInput = z.strictObject({
  after: recipeShortcode.optional(),
});
export const recipeCoveragePage = z.object({
  counts: z.object({
    totalLines: count,
    linkedIngredient: count,
    linkedProduct: count,
    hasNutrition: count,
    hasUnitConversion: count,
    hasUsablePrice: count,
  }),
  nextAfter: recipeShortcode.nullable(),
  skippedQuietHours: z.boolean().optional(),
});
export type RecipeCoveragePage = z.infer<typeof recipeCoveragePage>;
export const qualityOverviewData = z.object({
  entityScorecard: z.array(
    z.object({
      entityType: z.string(),
      label: z.string(),
      totalRecords: count,
      satisfied: count,
      open: count,
      excepted: count,
      notApplicable: count,
      unassessed: count,
      completeRecords: count,
      unavailableRecords: count,
      completenessPct: z.int().nullable(),
      blockers: z.object({
        researchGaps: count,
        needsYou: count,
        waitingEvidence: count,
        terminalExempt: count,
        diagnosticGaps: count.optional(),
      }),
      /** Published records each check applies to and has a gap on, by check id. Unlike `blockers`, a gap waiting on evidence is not open here, so the number matches the list filter it links to. Absent on snapshots retained before it was counted. */
      checkCounts: z
        .record(z.string(), z.object({ open: count, applicable: count }))
        .optional(),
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
  sourceStatuses: z.array(sourceStatus).default([]),
});
export const qualityOverview = z.object({
  meta: meta.extend({ stale: z.boolean().optional() }),
  data: qualityOverviewData.nullable(),
});
export type SourcesOverview = z.infer<typeof sourcesOverview>;
export type QualityOverview = z.infer<typeof qualityOverview>;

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
  key: z.enum(["gmail", "shop", "bank", "caldav"]),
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
  /** Open Needs you questions across urgency bands. */
  needsYouCount: count,
  pausedWorkCount: count.nullable().default(null),
  blockedProviderCount: count.nullable().default(null),
  /** A confirmed future retry from scheduler evidence. */
  retryingCount: count.nullable().default(null),
  sourceHeartbeats: z.array(heartbeat),
  vitals,
  paidAiWeekCents: count,
});
export const healthDigestData = pulseSummary.extend({
  activeRuns: count,
  stalledRuns: count,
  /** Complete trailing hours, oldest first. Absent on older night snapshots. */
  runsByHour: z.array(count).length(24).optional(),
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
      /** The carrier reported a delay; the package is still moving. */
      delayed: z.boolean(),
      /** The viewer bought it, or nobody knows who did. */
      mine: z.boolean(),
      /** The latest delivery estimate's day. */
      etaDate: z.iso.date().nullable(),
      /** The first day of a multi-day estimate when the same source supplies both bounds. */
      etaFrom: z.iso.date().nullable(),
      /** Displayable delivery date or time window, when known. */
      etaWindow: textOrNull,
      /** Timezone-resolved start of a same-day delivery window, when both bounds are known. */
      etaWindowStart: stamp.optional(),
      /** Timezone-resolved end of a same-day delivery window, strictly after `etaWindowStart`. */
      etaWindowEnd: stamp.optional(),
      etaBounds: shipmentEstimateBounds.nullable().optional(),
      /** Latest non-estimate scan city/location, when reported by the carrier. */
      latestLocation: textOrNull.optional(),
      /** Short delay reason extracted from the latest delayed/exception scan, when known. */
      delayReason: textOrNull.optional(),
      /** Confirmed delivery timestamp from the winning stated delivered scan, when it carries a clock. */
      deliveredAt: stamp.optional(),
      itemSummary: textOrNull,
      itemCount: count,
      /** What this box holds (its ShipmentItems), first few; empty when only the order is known. */
      items: z.array(
        z.object({
          productShortcode: z.string(),
          name: z.string(),
          quantity: count.nullable(),
        }),
      ),
      /**
       * Stock-tracked lines in this box not yet received into Inventory. A client offers
       * "Receive into Inventory" for them once the box is delivered; nothing moves on its own.
       */
      receivable: z.array(
        z.object({
          expenseShortcode: z.string(),
          expenseName: z.string(),
          productShortcode: z.string(),
          productName: z.string(),
        }),
      ),
      imageUrl: textOrNull,
      /** True when `imageUrl` is a vendor or carrier brand mark rather than a product photo. */
      imageIsBrandMark: z.boolean(),
      carrierImageUrl: textOrNull,
      convergence: z.object({
        hasEmail: z.boolean(),
        hasShop: z.boolean(),
        hasCharge: z.boolean(),
        delivered: z.boolean(),
      }),
    }),
  ),
  /**
   * Anonymized same-day deliveries belonging to other household members: opaque id,
   * recipient first name, carrier, and confirmed delivery clock—never seller, items, or shortcode.
   */
  householdDeliveredToday: z
    .array(
      z.object({
        id: z.string(),
        recipientFirstName: z.string(),
        carrier: textOrNull,
        deliveredAt: stamp,
        statusDay: z.iso.date(),
      }),
    )
    .default([]),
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
export const financeAnomaliesInput = z
  .strictObject({
    attributionRole: contributionRole.optional(),
    attributionParties: z.array(z.string().min(1)).min(1).max(32).optional(),
    effectiveHouseholdSplit: z.boolean().optional(),
  })
  .optional();
export type FinanceAnomaliesInput = z.infer<typeof financeAnomaliesInput>;

/** The windows behind each anomaly; its query and its copy both read them. */
export const FINANCE_ANOMALY_WINDOWS = {
  spikeDays: 30,
  spikeBaselineMonths: 3,
  unsettledAfterDays: 14,
  unmatchedAfterDays: 7,
} as const;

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
  referencesOnly: z
    .boolean()
    .optional()
    .describe("Use shortcodes as labels and skip record text lookup."),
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
/** A position in this response. Never a row id, and not stable across reads. */
const hopKey = z.string().regex(/^h\d+$/);
const recordTraceHop = z.object({
  key: hopKey,
  kind: z.enum(["creation", "evidence", "update", "settlement", "undo"]),
  at: stamp,
  label: z.string(),
  /** Who did it, as a display name. */
  actor: textOrNull,
  /** The app name the client reported: a label, never proof of identity. */
  clientName: textOrNull,
  /** Null for a hop that carried no evidence, or whose route is not recorded. */
  route: evidenceRoute.nullable(),
  reason: textOrNull,
  /** Keys of the root record's fields this hop supplied. */
  fields: z.array(z.string()),
  /**
   * How this hop follows the previous one: `recorded` by a stored reference,
   * `inferred` from time order alone, `none` when nothing connects them.
   */
  link: z.enum(["recorded", "inferred", "none"]),
  /** Absent when there is none, or the viewer may not see it. */
  record: traceRecord.optional(),
  /** Absent when there is none, or the viewer may not see it. */
  run: traceRecord.optional(),
});
/** Where one current value of the root record came from. */
const recordTraceFieldHop = z.object({
  field: z.string(),
  hop: hopKey,
  link: z.enum(["recorded", "inferred"]),
  /** `hop` supplied the earlier value; null when that step isn't recorded. */
  replaced: z.array(z.object({ hop: hopKey.nullable(), text: textOrNull })),
});
const purchaseTraceMoment = z.object({
  kind: z.enum([
    "email_received",
    "email_evidence",
    "email_captured",
    "run_created",
    "purchase_booked",
    "import_committed",
    "import_run_completed",
  ]),
  label: z.string(),
  at: z.iso.datetime(),
  record: traceRecord,
});
export const purchaseTraceCatalog = z.object({
  product: traceRecord,
  state: z.enum([
    "no_lookup",
    "awaiting_quality",
    "lookup_due",
    "retry_due",
    "lookup_recorded",
  ]),
  label: z.string(),
  /** True only when the current published product quality check has a gap. */
  missingIdentifier: z.boolean(),
  /** Curated explanation of the last recorded outcome. */
  reason: textOrNull,
  requestedAt: stamp,
  attemptedAt: stamp,
  /** Eligibility or claim recovery time, with no guarantee of execution at that time. */
  dueAt: stamp,
  research: z
    .object({
      route: z.enum(["public_research", "capture"]),
      label: z.string(),
      status: z.string(),
      at: z.iso.datetime(),
      run: traceRecord,
    })
    .optional(),
});
const recordTraceLinkedItemPresentation = z
  .object({
    id: z.string(),
    role: z.enum(["record", "run"]),
    entity: z.string(),
    shortcode: z.string(),
    rawTitle: z.string().nullable(),
    displayLabel: z.string(),
    isCurrentRecord: z.boolean(),
  })
  .meta({ id: "RecordTraceLinkedItemPresentation" });

const recordTraceStepPresentation = z
  .object({
    id: z.string(),
    key: hopKey,
    stepNumber: z.number().int().positive(),
    kind: recordTraceHop.shape.kind,
    label: z.string(),
    at: stamp,
    actor: textOrNull,
    clientName: textOrNull,
    routeLabel: textOrNull,
    reason: textOrNull,
    metadataParts: z.array(z.string()),
    metadataLine: textOrNull,
    isInferred: z.boolean(),
    incomingConnector: z.enum(["none", "solid", "dashed"]),
    record: recordTraceLinkedItemPresentation.nullable(),
    run: recordTraceLinkedItemPresentation.nullable(),
    links: z.array(recordTraceLinkedItemPresentation),
    accessibilitySentence: z.string(),
  })
  .meta({ id: "RecordTraceStepPresentation" });

const recordTraceDisplayRow = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("step"),
    id: z.string(),
    stepKey: hopKey,
  }),
  z.object({
    kind: z.literal("fold"),
    id: z.string(),
    hiddenCount: z.number().int().positive(),
    label: z.string(),
  }),
]);

const recordTracePresentation = z
  .object({
    steps: z.array(recordTraceStepPresentation),
    /** Compact display order folding middle steps behind `+N more` when > 3 steps. */
    compactRows: z.array(recordTraceDisplayRow),
    foldHiddenCount: z.number().int().nonnegative(),
    blocks: z.array(reportBlock),
  })
  .meta({ id: "RecordTracePresentation" });
export type RecordTracePresentation = z.infer<typeof recordTracePresentation>;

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
  /** What happened to the root record, oldest first. */
  hops: z.array(recordTraceHop).default([]),
  fieldHops: z.array(recordTraceFieldHop).default([]),
  /** Observed intake times and catalog evidence from the purchase's own lines. */
  purchaseEvidence: z
    .object({
      intake: z.array(purchaseTraceMoment),
      catalog: z.array(purchaseTraceCatalog),
      /** Timing from the uniquely identified original email to booking. */
      elapsed: z
        .object({
          email: traceRecord,
          emailToBookedMs: count.nullable(),
          captureToBookedMs: count.nullable(),
        })
        .optional(),
    })
    .optional(),
  /** Server-composed step labels, folded strip rows, accessibility sentences, and report blocks. */
  presentation: recordTracePresentation.optional(),
});

export type HouseholdPulse = z.infer<typeof householdPulse>;
export type FinanceAnomalies = z.infer<typeof financeAnomalies>;
export type RecordTrace = z.infer<typeof recordTrace>;
export type ActivitySeen = z.infer<typeof activitySeen>;
