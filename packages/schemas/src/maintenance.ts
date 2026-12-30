import { z } from "zod";
import {
  productShortcode,
  runShortcode,
  shipmentShortcode,
} from "./identifier-fields";
import { runStatus, runTrigger } from "./run-fields";
import { runStepState } from "./run-step";

/** `maintenance.run`: the pass it started, or the one already active. */
export const maintenanceRunOutSchema = z.object({
  runId: runShortcode,
  existing: z.boolean(),
});
export type MaintenanceRunOut = z.infer<typeof maintenanceRunOutSchema>;

const count = z.number().int().nonnegative();

const maintenanceRunSummarySchema = z.object({
  runId: runShortcode,
  status: runStatus,
  trigger: runTrigger,
  startedAt: z.iso.datetime(),
  endedAt: z.iso.datetime().nullable(),
  /** The Run's raw failure text: failed step labels or its Workflow error. */
  failure: z.string().nullable(),
  steps: count,
  failedSteps: count,
  /** The first unfinished step, 1-based; null once every step ended. */
  current: z
    .object({
      position: z.number().int().positive(),
      label: z.string(),
      state: runStepState,
      found: count,
      done: count,
      failed: count,
      skipped: count,
      /** Null for a step without a frozen count, which shows no bar. */
      left: count.nullable(),
      pausedReason: z.string().nullable(),
      pausedUntil: z.iso.datetime().nullable(),
    })
    .nullable(),
});
export type MaintenanceRunSummary = z.infer<typeof maintenanceRunSummarySchema>;

/**
 * The active (or most recent) maintenance pass and the backlogs it drains,
 * each read from the source rows' own staleness markers.
 */
export const maintenanceStatusSchema = z.object({
  active: maintenanceRunSummarySchema.nullable(),
  last: maintenanceRunSummarySchema.nullable(),
  backlog: z.object({
    staleImageMetadata: count,
    originalsMissing: count,
    metadataExtractionFailed: count,
    staleRecipeTotals: count,
    unembeddedEntities: count,
    pendingUploads: count,
  }),
  computedAt: z.iso.datetime(),
});
export type MaintenanceStatus = z.infer<typeof maintenanceStatusSchema>;

/**
 * The live Worker's deployment and runtime metadata, read from its in-memory
 * environment without touching the database. Bindings report presence only.
 */
export const runtimeInfoSchema = z.object({
  release: z.object({
    commit: z.string(),
    fullCommit: z.string().nullable(),
    branch: z.string(),
    commitDate: z.iso.datetime().nullable(),
    sentryRelease: z.string(),
  }),
  worker: z.object({
    runtime: z.enum(["cloudflare", "node"]),
    environment: z.string(),
    /** Cloudflare's Worker version id, not a Cubby record id. */
    versionId: z.string().nullable(),
    deployedAt: z.string().nullable(),
    appOrigin: z.string().nullable(),
    usdaActiveRelease: z.string().nullable(),
  }),
  clock: z.object({
    serverTime: z.iso.datetime(),
    timezone: z.string(),
    quietHoursActive: z.boolean(),
    quietHoursUntil: z.iso.datetime().nullable(),
  }),
  bindings: z.object({
    ai: z.boolean(),
    vectorize: z.boolean(),
    docsSearch: z.boolean(),
    browser: z.boolean(),
    backgroundQueue: z.boolean(),
    telemetryQueue: z.boolean(),
    telemetry: z.boolean(),
    externalAccount: z.boolean(),
    cronGate: z.boolean().default(false),
    usdaRelease: z.boolean(),
    mediaBucket: z.boolean(),
    images: z.boolean(),
  }),
});
export type RuntimeInfo = z.infer<typeof runtimeInfoSchema>;

export const repairImageDimensionsInputSchema = z.object({
  batchSize: z.number().int().positive().max(100).default(25),
  maxBatches: z.number().int().positive().max(100).default(20),
});
export const repairImageDimensionsOutSchema = z.object({
  batches: z.number().int().nonnegative(),
  scanned: z.number().int().nonnegative(),
  repaired: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  remaining: z.number().int().nonnegative(),
  stopped: z.enum(["complete", "limit", "no_progress"]),
});
export type RepairImageDimensionsInput = z.infer<
  typeof repairImageDimensionsInputSchema
>;

// Never EXTERNAL_ACCOUNT: its `account_state` holds provider API keys and OAuth tokens.
const mcpDurableSqlBindingSchema = z.enum(["PURCHASE_IMPORT_RUN"]);

const doSqlParam = z.union([z.string(), z.number(), z.null()]);
const doSqlCell = z.union([
  z.string(),
  z.number(),
  z.null(),
  z.object({ base64: z.string() }),
]);

export const doSqlReadInputSchema = z.strictObject({
  binding: mcpDurableSqlBindingSchema,
  /** Named DO key resolved via idFromName (e.g. "household", "gmail:<userId>"). */
  name: z.string().min(1).max(200),
  /** Omit sql to inspect sqlite_schema tables; supply SELECT/WITH to query. */
  sql: z.string().min(1).max(100_000).optional(),
  params: z.array(doSqlParam).max(100).optional(),
});

export const doSqlWriteInputSchema = z.strictObject({
  binding: mcpDurableSqlBindingSchema,
  name: z.string().min(1).max(200),
  sql: z.string().min(1).max(100_000),
  params: z.array(doSqlParam).max(100).optional(),
});

export const doSqlOutSchema = z.object({
  ok: z.boolean(),
  binding: mcpDurableSqlBindingSchema,
  name: z.string(),
  columns: z.array(z.string()).default([]),
  rows: z.array(z.array(doSqlCell)).default([]),
  rowsRead: count.default(0),
  rowsWritten: count.default(0),
  truncated: z.boolean().default(false),
  error: z.string().nullable().default(null),
});
export type DoSqlOut = z.infer<typeof doSqlOutSchema>;
export type RepairImageDimensionsOut = z.infer<
  typeof repairImageDimensionsOutSchema
>;

/**
 * Queue the search repair pass for live images missing a SearchDocument.
 */
export const backfillImageSearchOutSchema = z.object({
  batches: z.number().int().nonnegative(),
  scanned: z.number().int().nonnegative(),
  published: z.number().int().nonnegative(),
  remaining: z.number().int().nonnegative(),
  stopped: z.enum(["complete", "limit"]),
});
export type BackfillImageSearchOut = z.infer<
  typeof backfillImageSearchOutSchema
>;

/** Classify weak image-source provenance. Manual and capture evidence is protected. */
export const classifyImageProvenanceInputSchema = z.object({
  dryRun: z.boolean().default(false),
  batchSize: z.number().int().positive().max(100).default(25),
  maxBatches: z.number().int().positive().max(100).default(20),
  afterId: z.string().uuid().optional(),
});
export const classifyImageProvenanceOutSchema = z.object({
  dryRun: z.boolean(),
  batches: z.number().int().nonnegative(),
  scanned: z.number().int().nonnegative(),
  classified: z.number().int().nonnegative(),
  capturedAtSeeded: z.number().int().nonnegative(),
  unresolved: z.number().int().nonnegative(),
  remaining: z.number().int().nonnegative(),
  nextCursor: z.string().uuid().nullable(),
  stopped: z.enum(["complete", "limit", "no_progress"]),
});
export type ClassifyImageProvenanceInput = z.infer<
  typeof classifyImageProvenanceInputSchema
>;
export type ClassifyImageProvenanceOut = z.infer<
  typeof classifyImageProvenanceOutSchema
>;

/** Committed computations across the shared pass; no estimated population or fabricated repair counts. */
const searchRebuildResultSchema = z.object({
  processedRecords: z.int().nonnegative(),
  failedPages: z.int().nonnegative(),
  finishedAt: z.iso.datetime().nullable(),
  cleanAt: z.iso.datetime().nullable(),
});
export type SearchRebuildResult = z.infer<typeof searchRebuildResultSchema>;
export const searchIndexRepairEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("status"),
    target: z.string().nullable(),
    result: searchRebuildResultSchema,
  }),
  z.object({ type: z.literal("done"), result: searchRebuildResultSchema }),
]);
export type SearchIndexRepairEvent = z.infer<
  typeof searchIndexRepairEventSchema
>;

/**
 * Operator recovery for mail-derived tracking: settles `unrelated` Emails left
 * `pending`, fills missing Shipment carriers from recognized tracking numbers,
 * and returns recent `unsettled` Emails to discovery with a fresh admission
 * budget. A dry run (the default) only counts.
 */
export const recoverMailTrackingInputSchema = z.object({
  dryRun: z.boolean().default(true),
  drainUnrelated: z.boolean().default(true),
  recognizeCarriers: z.boolean().default(true),
  /** Requeue `unsettled` Emails received this many days back; 0 skips. */
  requeueDays: z.number().int().min(0).max(90).default(30),
  /** Rows each step handles per call; rerun while `remaining` is non-zero. */
  batchSize: z.number().int().positive().max(500).default(200),
  /** Seed ShipmentItems from linked Shop orders' parcel lines where a Shipment has none. */
  backfillShopItems: z.boolean().default(false),
  /** Resume the Shop scan beyond the last inspected Shipment, including holds. */
  afterShopShipment: shipmentShortcode.optional(),
  /** Re-derive Shipments whose event summary or quality predates their latest evidence. */
  refreshStaleShipmentSnapshots: z.boolean().default(false),
  /**
   * Re-read carrier-feed Emails (USPS, UPS, FedEx, DHL) from the last
   * `requeueDays` (14 when 0) that hold no structured signals, or whose
   * recorded parcels still lack their `related` release or forecast estimate,
   * and record the parcels they list.
   */
  reprocessCarrierFeeds: z.boolean().default(false),
});
const recoveryStepSchema = z.object({
  matched: z.number().int().nonnegative(),
  applied: z.number().int().nonnegative(),
  remaining: z.number().int().nonnegative(),
});
export const recoverMailTrackingOutSchema = z.object({
  dryRun: z.boolean(),
  drainedUnrelated: recoveryStepSchema,
  carriers: recoveryStepSchema.extend({
    /** Recognized carrier families with no Vendor by that name or alias. */
    missingVendors: z.array(z.string()),
  }),
  requeuedUnsettled: recoveryStepSchema,
  /** Shipments that gained ShipmentItems from Shop parcel lines. */
  shopItems: recoveryStepSchema.extend({
    nextAfterShipment: shipmentShortcode.nullable().optional(),
    /** Independent per-parcel decisions on dry runs. Sibling claims can compete. */
    preview: z
      .object({
        eligible: z.int().nonnegative(),
        protected: z.int().nonnegative(),
        repeatedProduct: z.int().nonnegative(),
        ambiguous: z.int().nonnegative(),
        unresolved: z.int().nonnegative(),
        quantityConflict: z.int().nonnegative(),
      })
      .optional(),
  }),
  /** Shipments whose derived snapshots were queued to refresh. */
  staleSnapshots: recoveryStepSchema,
  /** Carrier-feed Emails re-read; `applied` counts those whose parcels were recorded. */
  carrierFeeds: recoveryStepSchema.extend({
    /** Parcels recorded across the re-read Emails. */
    parcels: z.number().int().nonnegative(),
  }),
  /** Proof-failed classifications the daily retained roster re-asks under the current prompt. */
  proofRetryEligible: z.number().int().nonnegative(),
});
export type RecoverMailTrackingInput = z.infer<
  typeof recoverMailTrackingInputSchema
>;
export type RecoverMailTrackingOut = z.infer<
  typeof recoverMailTrackingOutSchema
>;

/**
 * Operator convergence of duplicate Product identity: backfill structured
 * brand/model/color/size from retained order lines, pre-bind open photo
 * proposals and unbound order lines to a uniquely proven Product, and merge
 * proven duplicate Products. Only deterministic proof (shared GTIN, exact
 * variant identifier, or Brand + model + color + size) acts; everything else
 * is counted or opened as a question. A dry run (the default) only counts.
 */
export const convergeProductIdentityInputSchema = z.object({
  dryRun: z.boolean().default(true),
  /** Fill missing Product brand/model/color/size from proven order-line evidence. */
  backfillStructuredIdentity: z.boolean().default(false),
  /** Pre-bind open photo proposals whose observed identity proves one existing Product. */
  convergeOpenPhotoProposals: z.boolean().default(true),
  /** Bind retained order lines without a Product to a uniquely proven Product. */
  reconsiderUnboundOrderLines: z.boolean().default(true),
  /** Merge proven duplicate Products; inferred pairs open a question instead. */
  convergeDuplicateProducts: z.boolean().default(true),
  /** Rows each step handles per call. Resume duplicate discovery with its separate cursor. */
  batchSize: z.number().int().positive().max(200).default(50),
  /** Keyset cursor for `backfillStructuredIdentity`: resume after this Product. */
  afterProductId: productShortcode.optional(),
  /** Opaque continuation from duplicateProducts.nextAfter. */
  duplicateProductsAfter: z.string().max(256).optional(),
});
const convergeStepCounts = {
  scanned: z.number().int().nonnegative(),
  remaining: z.number().int().nonnegative(),
};
export const convergeProductIdentityOutSchema = z.object({
  dryRun: z.boolean(),
  backfillStructuredIdentity: z.object({
    ...convergeStepCounts,
    updated: z.number().int().nonnegative(),
    /** Fills that would make two live Products share one proven identity. */
    skippedCollisions: z.number().int().nonnegative(),
    /** Fields a member cleared or chose, which backfill never overwrites. */
    skippedMemberCleared: z.number().int().nonnegative(),
    /** Pass as `afterProductId` to resume backfill; null when every candidate has been scanned. */
    nextAfterProductId: productShortcode.nullable(),
  }),
  openPhotoProposals: z.object({
    ...convergeStepCounts,
    preBound: z.number().int().nonnegative(),
    /** Pre-bound proposals whose proof no longer holds, restored to `create`. */
    restaged: z.number().int().nonnegative(),
    skipped: z.number().int().nonnegative(),
  }),
  unboundOrderLines: z.object({
    ...convergeStepCounts,
    bound: z.number().int().nonnegative(),
    /** Lines bound by copying a proven sibling line's Product. */
    linkedCopies: z.number().int().nonnegative(),
    skipped: z.number().int().nonnegative(),
  }),
  duplicateProducts: z.object({
    ...convergeStepCounts,
    merged: z.number().int().nonnegative(),
    questionsOpened: z.number().int().nonnegative(),
    /** Proven pairs a merge blocker or member decision refused. */
    skippedBlocked: z.number().int().nonnegative(),
    /** Pairs a member already marked distinct. */
    skippedDistinct: z.number().int().nonnegative(),
    /** Distinct skip reasons, without entity identifiers. */
    skipReasons: z.array(z.string()),
    /** Resume even when the current candidate window had no pairs. */
    nextAfter: z.string().max(256).nullable(),
  }),
});
export type ConvergeProductIdentityInput = z.infer<
  typeof convergeProductIdentityInputSchema
>;
export type ConvergeProductIdentityOut = z.infer<
  typeof convergeProductIdentityOutSchema
>;

/**
 * Operator repair for referential-liveness violations whose owning entity's
 * declared delete policy cascades (`soft-delete` or `hard-delete`) those child
 * rows without custom delete hooks. Runs `removeDeclaredChildren` for already
 * soft-deleted parents while leaving `block`, `detach`, `preserve`, and
 * custom-hook entities untouched as `manualRequired`. A dry run (the default)
 * only counts.
 */
export const repairReferentialLivenessInputSchema = z.object({
  dryRun: z.boolean().default(true),
});
export const repairReferentialLivenessOutSchema = z.object({
  dryRun: z.boolean(),
  scanned: count,
  repairable: count,
  repairedParents: count,
  resolvedViolations: count,
  manualRequired: count,
  remaining: count,
  remainingRepairable: count,
  byEntity: z.array(
    z.object({
      entity: z.string(),
      edgeKeys: z.array(z.string()),
      parentCount: count,
      rowCount: count,
    }),
  ),
});
export type RepairReferentialLivenessInput = z.infer<
  typeof repairReferentialLivenessInputSchema
>;
export type RepairReferentialLivenessOut = z.infer<
  typeof repairReferentialLivenessOutSchema
>;
