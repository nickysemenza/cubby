import {
  CATALOG_LAYOUT_MAX_SPEC_COLUMNS,
  CATALOG_LAYOUT_MAX_TABLES,
  layoutCatalogInputSchema,
  layoutCatalogOutSchema,
  undoCatalogLayoutInputSchema,
  undoCatalogLayoutOutSchema,
} from "@cubby/schemas/catalog-table";
import {
  maintenanceRunOutSchema,
  maintenanceStatusSchema,
  repairImageDimensionsInputSchema,
  repairImageDimensionsOutSchema,
  runtimeInfoSchema,
  classifyImageProvenanceInputSchema,
  classifyImageProvenanceOutSchema,
  backfillImageSearchOutSchema,
  doSqlReadInputSchema,
  doSqlWriteInputSchema,
  doSqlOutSchema,
  recoverMailTrackingInputSchema,
  recoverMailTrackingOutSchema,
  convergeProductIdentityInputSchema,
  convergeProductIdentityOutSchema,
  repairReferentialLivenessInputSchema,
  repairReferentialLivenessOutSchema,
} from "@cubby/schemas/maintenance";
import {
  groupProductsInputSchema,
  groupProductsOutSchema,
  undoProductGroupsInputSchema,
  undoProductGroupsOutSchema,
} from "@cubby/schemas/product-group";
import { providerGateState } from "@cubby/schemas/provider-gate";
import { z } from "zod";

import { defineContract, mutation, query } from "~/contracts/define";

/**
 * Maintenance passes are `maintenance` Runs: the morning window and "Run now"
 * launch one (one active at a time), and its steps keep the history of what
 * each backlog found, did and failed. The backlog counts are read from the
 * source rows' own staleness markers.
 */
export const maintenanceContract = defineContract(
  "maintenance",
  {
    run: mutation({
      description:
        "Start or join a maintenance Run for cleanup and repair. Inspect maintenance_read.status for step progress and outcome.",
      input: z.undefined(),
      output: maintenanceRunOutSchema,
      invalidates: ["maintenance", "runOnly"],
    }),
    refreshQuality: mutation({
      description:
        "Queue missing and outdated quality scores by default. Select conversions explicitly to renew only missing, unavailable, outdated or six-day-old unit coverage instead. Neither changes source records. Queued does not mean complete.",
      input: z.strictObject({
        target: z.enum(["scores", "conversions"]).optional(),
      }),
      output: z.object({ queued: z.boolean() }),
    }),
    rebuildDerived: mutation({
      description:
        "Start or resume the deterministic household rebuild on Workers. An active pass keeps its committed cursor. This regenerates no AI responses or embeddings.",
      input: z.undefined(),
      output: z.object({ existing: z.boolean() }),
    }),
    // Live operational state.
    status: query({
      description:
        "Read the status and latest result of a maintenance operation. This does not start or retry it.",
      input: z.undefined(),
      output: maintenanceStatusSchema,
    }),
    runtime: query({
      description:
        "Read the live Worker's deployed release, version, clock and binding presence from the in-memory environment without reading database rows.",
      input: z.strictObject({}),
      output: runtimeInfoSchema,
    }),
    repairImageDimensions: mutation({
      description:
        "Repair missing or invalid dimensions on retained image records. This updates derived metadata and leaves the image bytes unchanged.",
      input: repairImageDimensionsInputSchema,
      output: repairImageDimensionsOutSchema,
      invalidates: ["maintenance"],
    }),
    classifyImageProvenance: mutation({
      description:
        "Classify retained image provenance from its stored evidence. This updates image metadata; inspect the result before using it for a household decision.",
      input: classifyImageProvenanceInputSchema,
      output: classifyImageProvenanceOutSchema,
      invalidates: ["image"],
    }),
    backfillImageSearch: mutation({
      description:
        "Backfill image search records from retained images. This changes derived search data; use search_read.debug to inspect index coverage afterward.",
      input: z.undefined(),
      output: backfillImageSearchOutSchema,
      invalidates: ["maintenance"],
    }),
    recoverMailTracking: mutation({
      description:
        "Recover mail-derived tracking: settle unrelated Emails stuck pending, fill missing Shipment carriers from recognized tracking numbers or the one carrier family their observations name, and return recent unsettled Emails to discovery with a fresh admission budget. Opt-in steps: backfillShopItems seeds ShipmentItems from linked Shop orders' parcel lines, refreshStaleShipmentSnapshots re-derives Shipments whose event summary or quality predates their evidence, and reprocessCarrierFeeds re-reads carrier-feed Emails without structured signals and records their parcels. dryRun (default true) only counts. For Shop, pass shopItems.nextAfterShipment as afterShopShipment until null, even on empty pages. remaining counts unscanned parcels. matched counts parcels with source lines. On dry runs, shopItems.preview separates eligible parcels from holds. Each preview considers one parcel independently. Commit checks sibling quantities again. Other steps restart on each call.",
      input: recoverMailTrackingInputSchema,
      output: recoverMailTrackingOutSchema,
      invalidates: ["maintenance", "email", "shipment"],
    }),
    convergeProductIdentity: mutation({
      description:
        "Converge duplicate Product identity using deterministic proof only (a shared verified GTIN, an exact variant identifier such as an ASIN or manufacturer part, or the same Brand with the same model, color and size). Steps: backfillStructuredIdentity (opt-in) fills missing Product brand/model/color/size from retained order lines; convergeOpenPhotoProposals pre-binds open photo proposals to a uniquely proven Product; reconsiderUnboundOrderLines binds retained order lines without a Product to a uniquely proven Product; convergeDuplicateProducts merges proven duplicate Products and opens a question for inferred pairs. Fuzzy title or visual similarity never acts on its own. dryRun (default true) only counts.",
      input: convergeProductIdentityInputSchema,
      output: convergeProductIdentityOutSchema,
      invalidates: ["maintenance", "productMerge", "purchase", "runOnly"],
    }),
    groupProducts: mutation({
      description:
        "Group Products that are the same maker's same item in other package amounts, counts, sizes, colors or flavors, cutting existing groups again. Only Products of one brand are compared. dryRun (default true) returns every group it would leave with its member names and writes no group; it does keep the model's answers, so applying the same page asks nothing new. A real call is one Run, returned as runId, that undoProductGroups reverses. Corrections made with product_enrichment.correct_group always win. Limit it with brandIds or productIds; pass nextAfterBrandId as afterBrandId until it is null.",
      input: groupProductsInputSchema,
      output: groupProductsOutSchema,
      invalidates: ["maintenance", "product", "runOnly"],
    }),
    undoProductGroups: mutation({
      description:
        "Reverse one groupProducts Run. Each Product returns to its earlier group only while its entry is still what that Run wrote and no correction holds it; skipped lists the others and why. Corrections are never touched. dryRun (default true) only lists.",
      input: undoProductGroupsInputSchema,
      output: undoProductGroupsOutSchema,
      invalidates: ["maintenance", "product"],
    }),
    layoutCatalog: mutation({
      description: `Lay out ProductCategories into McMaster-style catalog tables (1 to ${CATALOG_LAYOUT_MAX_TABLES} tables, up to ${CATALOG_LAYOUT_MAX_SPEC_COLUMNS} spec columns each) and fill verified spec cells from each Product's own words. Existing layouts only add tables or columns unless relayout is true. dryRun (default true) returns table/cell counts and sample rows while storing model answers so applying the same page reuses them. A real call is one Run (runId) reversed by undoCatalogLayout. Pass nextAfterCategoryId as afterCategoryId until remaining is 0; when retrySamePage is true, repeat the same page.`,
      input: layoutCatalogInputSchema,
      output: layoutCatalogOutSchema,
      invalidates: ["maintenance", "product", "productCategory", "runOnly"],
    }),
    undoCatalogLayout: mutation({
      description:
        "Reverse one layoutCatalog Run per category. Restores each category's tables while they still match what that Run left, restores unchanged Products whose prior table exists again, and clears other live Products in that category for upkeep; skipped lists categories changed since. dryRun (default true) only previews.",
      input: undoCatalogLayoutInputSchema,
      output: undoCatalogLayoutOutSchema,
      invalidates: ["maintenance", "product", "productCategory"],
    }),
    repairReferentialLiveness: mutation({
      description:
        "Retire live child rows left behind on already soft-deleted parents by running removeDeclaredChildren for eligible referential-liveness violations whose declared delete policy is soft-delete or hard-delete, excluding self-edges, entities with custom delete hooks, side-effect-bearing EntityAttachment or shortcode-entity cascades, and parents that still have any live non-cascade blocker (for example live ExpenseAttribution rows on soft-deleted Expenses). Ineligible violations (block, detach, preserve, custom-hook, self-edge, side-effect cascade, or mixed-parent) are counted as manualRequired and left untouched. dryRun (default true) only counts; rerun while remainingRepairable > 0.",
      input: repairReferentialLivenessInputSchema,
      output: repairReferentialLivenessOutSchema,
      invalidates: ["maintenance", "problems"],
    }),
    doSqlRead: query({
      description:
        "Run a read-only SQLite schema inspection or SELECT query against a named Durable Object. Never modifies storage.",
      input: doSqlReadInputSchema,
      output: doSqlOutSchema,
    }),
    doSqlWrite: mutation({
      description:
        "Break-glass single INSERT, UPDATE, or DELETE statement against a named machinery Durable Object's SQLite storage. Automatically rearms DO alarms on completion.",
      input: doSqlWriteInputSchema,
      output: doSqlOutSchema,
      destructive: true,
      invalidates: ["maintenance", "runOnly", "machinery", "providerGate"],
    }),
    clearProviderGate: mutation({
      description:
        "Clear a stored rate-limit backoff on any provider gate (e.g. shop:<member>, gmail:<member>, ai:gateway) and wake queued work once the provider is accepting requests again.",
      input: z.strictObject({
        gateKey: z.string().min(1).max(128),
      }),
      output: providerGateState,
      invalidates: ["machinery", "providerGate"],
    }),
  },
  { exposure: "capability" },
);
