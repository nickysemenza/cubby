import { z } from "zod";
import {
  imageShortcode,
  ledgerPartyShortcode,
  productShortcode,
  purchaseShortcode,
  recipeShortcode,
  runShortcode,
  vendorAccountShortcode,
  vendorShortcode,
} from "./identifier-fields";

export const browserClipDestination = z.enum([
  "auto",
  "order",
  "product",
  "recipe",
  "outing",
]);
export type BrowserClipDestination = z.infer<typeof browserClipDestination>;

/** What a clip asks Cubby to do with an order page. */
export const browserClipIntent = z.enum([
  /** Record the order (default). */
  "save",
  /** Record line items for an order Cubby holds only as a total. */
  "itemize",
  /**
   * Attach Product links and photos to an already itemized order. Never
   * changes booked amounts, Expenses, allocations or settlement.
   */
  "enrich",
]);
export type BrowserClipIntent = z.infer<typeof browserClipIntent>;

/** How far an order has converged in Cubby. */
const browserOrderStage = z.enum([
  "captured",
  "itemized",
  "settled",
  "needs_review",
]);
export type BrowserOrderStage = z.infer<typeof browserOrderStage>;

/**
 * One order's actionable state, shared by the popup, order-list backfill and
 * background work:
 * - `missing`: no Purchase of the member's at this Vendor or its sibling;
 * - `unitemized`: a Purchase (or an order Email) without item lines;
 * - `needs_enrichment`: itemized, but lines lack Product links or covers;
 * - `held`: a Browser Companion receipt waits for the member's review;
 * - `complete`: itemized with every line linked and every Product covered.
 */
const browserOrderStatus = z.enum([
  "missing",
  "unitemized",
  "needs_enrichment",
  "held",
  "complete",
]);
export type BrowserOrderStatus = z.infer<typeof browserOrderStatus>;

/** The popup's primary action for a known Purchase. */
const browserRecommendedAction = z.enum([
  "itemize",
  "enrich",
  "review",
  "view",
]);
export type BrowserRecommendedAction = z.infer<typeof browserRecommendedAction>;

export const browserClipStage = z.enum([
  ...browserOrderStage.options,
  "created",
  "updated",
  "attached",
]);
export type BrowserClipStage = z.infer<typeof browserClipStage>;

const browserClipEntityKind = z.enum([
  "purchase",
  "product",
  "recipe",
  "project",
  "outing",
]);

/**
 * What an enrich clip did. Completed attachments and queued lookups are
 * counted apart; no count here ever moved money.
 */
const browserEnrichmentOutcome = z.object({
  /**
   * Submitted lines matched to exactly one existing order line that was
   * already linked or gained a proposal; never a row skipped as unusable.
   */
  matchedLineCount: z.int().nonnegative(),
  /** Lines that matched more than one order line, left for review. */
  ambiguousLineCount: z.int().nonnegative(),
  /** Lines that matched no order line, or matched one but carried nothing usable. */
  unmatchedLineCount: z.int().nonnegative(),
  /** Products that gained a browser-observed listing URL or a cover. */
  enrichedProductsCount: z.int().nonnegative(),
  /** Unlinked order lines linked to a matched or newly created Product. */
  linkedProductsCount: z.int().nonnegative(),
  attachedCoversCount: z.int().nonnegative(),
  /**
   * Catalog and cover lookups queued for later, plus Product-link proposals
   * staged for matched lines that have no Product yet.
   */
  queuedEnrichmentCount: z.int().nonnegative(),
});
export type BrowserEnrichmentOutcome = z.infer<typeof browserEnrichmentOutcome>;

export const browserClipOut = z.object({
  destination: browserClipDestination.exclude(["auto"]),
  intent: browserClipIntent,
  stage: browserClipStage,
  entity: z
    .object({
      kind: browserClipEntityKind,
      shortcode: z.string(),
      title: z.string().nullable(),
    })
    .nullable(),
  preview: z.object({
    summary: z.string(),
    /** Extracted order lines, for an order held for review. */
    lines: z
      .array(
        z.object({
          title: z.string(),
          quantity: z.number().nullable(),
          amount: z.number().nullable(),
        }),
      )
      .optional(),
    total: z.number().nullable().optional(),
  }),
  attachedMedia: z.array(imageShortcode),
  /** Why an order was held for review rather than settled. */
  reviewReasons: z.array(z.string()),
  /**
   * A passive revisit of an order Cubby already holds with the same receipt
   * facts: nothing was read by AI and nothing was written.
   */
  deduped: z.boolean(),
  /** Set for an order clip that enriched an existing Purchase. */
  enrichment: browserEnrichmentOutcome.nullable(),
  /**
   * Set for an order clip (`stage: "captured"`) whose evidence Cubby accepted
   * for Pi to process asynchronously; `entity` is nullable with no promise of
   * a saved Purchase yet.
   */
  runShortcode: runShortcode.optional(),
});
export type BrowserClipOut = z.infer<typeof browserClipOut>;

const pickerTarget = z.object({ shortcode: z.string(), name: z.string() });

/** Popups older than 2026-12-22 read these, some without checking. */
const retired = z.null().default(null);
const retiredList = z.array(z.never()).default([]);

const browserMatchedProduct = z.object({
  shortcode: productShortcode,
  name: z.string(),
  purchaseCount: z.int().nonnegative(),
  lastPurchasedAt: z.string().nullable(),
  /** It could show a price and has none, so a page may still give it one. */
  lacksPrice: z.boolean().optional(),
  /** A price from this site was saved without its store, so a clip can still add it. */
  lacksSeller: z.boolean().optional(),
  /** People who still want it: a bought or removed entry is not listed. */
  wishlistPartyIds: z.array(ledgerPartyShortcode).optional(),
  hasCover: z.boolean(),
  productKind: retired,
  packageForm: retired,
  lastPrice: retired,
  lastPriceCurrency: retired,
  lastUnitPrice: retired,
  lastUnitQuantity: retired,
  lastPurchaseShortcode: retired,
  stockCount: retired,
  stockUnit: retired,
  stockUpdatedAt: retired,
  stockStale: z.literal(false).default(false),
  primaryLocation: retired,
  otherLocationCount: z.literal(0).default(0),
  stockLocations: retiredList,
  maintenanceHistory: retiredList,
  projectTools: retiredList,
});

const browserMatchedRecipe = z.object({
  shortcode: recipeShortcode,
  title: z.string(),
  servings: z.number().positive().nullable(),
  cookCount: z.int().nonnegative(),
  lastCookedAt: z.string().nullable(),
  hasCover: z.boolean(),
});

export const browserContextOut = z.object({
  purchase: z
    .object({
      shortcode: purchaseShortcode,
      title: z.string().nullable(),
      date: z.string().nullable(),
      amount: z.number().nullable(),
      stage: browserOrderStage,
      completenessScore: z.number().min(0).max(1).nullable(),
      openGapCount: z.int().nonnegative(),
      openGaps: z.array(z.string()),
      /** Item lines, not nothing and not one unitemized total. */
      itemized: z.boolean(),
      /** Item lines (not tax, shipping or other charges) with no Product. */
      unlinkedItemCount: z.int().nonnegative(),
      /** Distinct Products on the order with no cover image. */
      missingCoverCount: z.int().nonnegative(),
      /** A clipped receipt of this order waits for the member's review. */
      hasHeldEvidence: z.boolean(),
      recommendedAction: browserRecommendedAction,
    })
    .nullable(),
  /**
   * The order's state when the page names one: `missing` with no Purchase,
   * `held` for a held receipt not yet on a Purchase. Null with no order id.
   */
  orderStatus: browserOrderStatus.nullable(),
  product: browserMatchedProduct.nullable(),
  /**
   * High-confidence Jev fuzzy Product match when exact ASIN/GTIN/URL/SKU
   * matching found nothing. Presented in the popup as an interactive choice
   * ("Link & enrich existing" vs "Save as new") — never auto-bound silently.
   */
  fuzzyProduct: browserMatchedProduct
    .extend({ confidence: z.number().min(0).max(1) })
    .nullable(),
  recipe: browserMatchedRecipe.nullable(),
  /** High-confidence Jev fuzzy Recipe match when exact URL matching found nothing. */
  fuzzyRecipe: browserMatchedRecipe
    .extend({ confidence: z.number().min(0).max(1) })
    .nullable(),
  /** The similar check behind the two fuzzy matches; absent when not wanted. */
  similar: z.enum(["pending", "checked", "failed"]).optional(),
  /** The Vendor whose recorded domain covers the page, with or without an account. */
  vendor: z
    .object({
      vendorId: vendorShortcode,
      vendorName: z.string(),
    })
    .nullable(),
  /** The member's own VendorAccount on this store, if one exists (enables account Pi Runs). */
  vendorAccount: z
    .object({
      shortcode: vendorAccountShortcode,
      vendorName: z.string(),
    })
    .nullable(),
  /** Live reconciliation diff for an order-history page's visible orders. */
  orderListDiff: z
    .object({
      visibleCount: z.int().nonnegative(),
      recordedCount: z.int().nonnegative(),
      missingCount: z.int().nonnegative(),
      missingOrderIds: z.array(z.string()).max(30),
      gapCount: z.int().nonnegative(),
      gapShortcodes: z.array(purchaseShortcode).max(20),
      heldCount: z.int().nonnegative(),
    })
    .nullable(),
  /** What to say of the member's charges at this store without details, and
   * the name of the button that fills them in from this page. */
  charges: z
    .object({
      title: z.string(),
      detail: z.string(),
      button: z.string().optional(),
    })
    .optional(),
  recentProjects: z.array(pickerTarget),
  /** Live member + household parties the user can save a product wishlist item to. */
  wishlistParties: z.array(pickerTarget).optional(),
  /** Signed-in member's own LedgerParty shortcode, used to preselect the wishlist picker. */
  currentPartyId: ledgerPartyShortcode.nullable().optional(),
});
export type BrowserContextOut = z.input<typeof browserContextOut>;
