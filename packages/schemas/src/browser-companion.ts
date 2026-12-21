import {
  MARKETPLACE_DOMAINS,
  browserHostMatchesDomain,
  isDeniedBrowserHost,
  normalizeBrowserDomain,
} from "@cubby/schemas/values/browser-domains";
import { z } from "zod";

import {
  browserCommandObservation,
  reconciliationRequest,
  accountReconciliationRequest,
  savedOrderProgress,
} from "./browser-repair";
import {
  financialAccountShortcode,
  financialTransactionShortcode,
  imageShortcode,
  ledgerPartyShortcode,
  outingShortcode,
  productShortcode,
  projectShortcode,
  purchaseShortcode,
  recipeShortcode,
  runShortcode,
  taskShortcode,
  vendorAccountShortcode,
  vendorShortcode,
} from "./identifier-fields";

/**
 * The Cubby Browser Companion: one revocable grant per member Chrome
 * installation, member-wide denied-domain exclusions, and the typed endpoints
 * the extension and Cubby web call. Every route authenticates the member
 * (a capture token or a Cubby session) and derives ownership itself; a client
 * never names another member's account, Purchase or Product.
 */

export const BROWSER_COMPANION_CONFIG_VERSION = 2 as const;

// ---------------------------------------------------------------------------
// Domains (canonical definitions live in `@cubby/schemas/values/browser-domains`)
// ---------------------------------------------------------------------------

export {
  MARKETPLACE_DOMAINS,
  browserHostMatchesDomain,
  isDeniedBrowserHost,
  normalizeBrowserDomain,
};

const browserDomain = z
  .string()
  .max(300)
  .transform((value, context) => {
    const domain = normalizeBrowserDomain(value);
    if (!domain) {
      context.addIssue({ code: "custom", message: "Not a domain." });
      return z.NEVER;
    }
    return domain;
  });

const browserDomainList = z
  .array(browserDomain)
  .max(200)
  .transform((domains) => [...new Set(domains)].sort());

// ---------------------------------------------------------------------------
// Member defaults
// ---------------------------------------------------------------------------

/** Member-wide Browser Companion settings; everything is active everywhere unless denied. */
export const browserCompanionSettings = z.object({
  /** Domains the member explicitly chose to exclude from Browser Companion. */
  deniedDomains: z.array(z.string()),
});
export type BrowserCompanionSettings = z.infer<typeof browserCompanionSettings>;

export const DEFAULT_BROWSER_COMPANION_SETTINGS: BrowserCompanionSettings = {
  deniedDomains: [],
};

/** `browserCompanion.updateSettings`: any subset; omitted fields keep their value. */
export const updateMemberBrowserCompanionSettingsInput = z.strictObject({
  deniedDomains: browserDomainList.optional(),
});
export type UpdateMemberBrowserCompanionSettingsInput = z.infer<
  typeof updateMemberBrowserCompanionSettingsInput
>;

// ---------------------------------------------------------------------------
// Grants
// ---------------------------------------------------------------------------

/** One connected Chrome installation, as the member sees it. */
const browserCompanionGrantSummary = z
  .object({
    id: z.uuid(),
    deviceLabel: z.string(),
    extensionVersion: z.string().nullable(),
    /** Host permission patterns Chrome reported on its last heartbeat. */
    grantedOrigins: z.array(z.string()),
    createdAt: z.iso.datetime(),
    revokedAt: z.iso.datetime().nullable(),
    lastSeenAt: z.iso.datetime().nullable(),
    lastCaptureAt: z.iso.datetime().nullable(),
    captureCount: z.int().nonnegative(),
  })
  .meta({ id: "BrowserCompanionGrantSummary" });
export type BrowserCompanionGrantSummary = z.infer<
  typeof browserCompanionGrantSummary
>;

/** `browserCompanion.revokeGrant`: disable one of the member's Chrome instances. */
export const revokeBrowserCompanionGrantInput = z.strictObject({
  grantId: z.uuid(),
});

export const revokeBrowserCompanionGrantOut = z.object({
  revoked: z.boolean(),
});

/** `GET /api/capture/grant`: what the extension may learn about its own browser instance. */
export const browserCompanionGrantStatus = z.object({
  status: z.enum(["active", "revoked"]),
  deviceLabel: z.string(),
  memberName: z.string().nullable(),
  lastCaptureAt: z.iso.datetime().nullable(),
  captureCount: z.int().nonnegative(),
});
export type BrowserCompanionGrantStatus = z.infer<
  typeof browserCompanionGrantStatus
>;

// ---------------------------------------------------------------------------
// Held receipt release
// ---------------------------------------------------------------------------

/**
 * `work.releaseHeldReceipt`: a member releases a clipped receipt the Browser
 * Companion held for review. Only this books it; nothing else (bank
 * matching, later captures) settles a held receipt.
 */
export const releaseHeldReceiptInput = z.strictObject({
  observationId: z.uuid(),
});

export const releaseHeldReceiptOut = z.object({
  released: z.literal(true),
  purchaseShortcode: purchaseShortcode.nullable(),
});
export type ReleaseHeldReceiptOut = z.infer<typeof releaseHeldReceiptOut>;

// ---------------------------------------------------------------------------
// Settings overview (Cubby web, Mac app)
// ---------------------------------------------------------------------------

/** `browserCompanion.overview`: everything the settings screen shows. */
export const browserCompanionOverview = z.object({
  settings: browserCompanionSettings,
  grants: z.array(browserCompanionGrantSummary),
});
export type BrowserCompanionOverview = z.infer<typeof browserCompanionOverview>;

// ---------------------------------------------------------------------------
// Config sync and heartbeat (extension)
// ---------------------------------------------------------------------------

const httpsOrigin = z
  .url({ protocol: /^https$/u })
  .refine((value) => URL.parse(value)?.origin === value);

/** `GET /api/capture/config` (ETag / If-None-Match). */
export const browserCompanionConfig = z.object({
  labelReview: z.literal(true).optional(),
  version: z.literal(BROWSER_COMPANION_CONFIG_VERSION),
  member: z.object({ name: z.string().nullable() }),
  grant: z.object({ id: z.uuid(), deviceLabel: z.string() }),
  settings: browserCompanionSettings,
  /** Member's custom denied domains (empty by default; no hardcoded site blocklist). */
  effectiveDeniedDomains: z.array(z.string()),
  /**
   * Compact offline lookup index of 16-hex-char SHA-256 prefixes for the
   * member's known Products (URLs, ASINs, GTIN-14s), Recipes (source URLs),
   * order detail URLs, and member-scoped Orders
   * (`order:<vendorAccountShortcode>:<orderKey>`). Enables instant 0ms toolbar
   * `✓` badges with zero network requests and zero readable catalog data in
   * storage.
   */
  knownIndex: z.object({
    hashes: z.array(z.string().regex(/^[a-f0-9]{16}$/u)),
  }),
  /** Server-owned quiet hours window so background polling lets Neon sleep. */
  quietHours: z.object({
    timeZone: z.string().min(1).max(100),
    startHour: z.int().min(0).max(23),
    endHour: z.int().min(0).max(23),
  }),
  /** Data-driven tracking sites configured on the member's carrier Vendors. */
  trackingSites: z
    .array(
      z.strictObject({
        origin: httpsOrigin,
        label: z.string().trim().min(1).max(120),
      }),
    )
    .max(20)
    .optional(),
  /** Server rollout gate for zero-click order-history and carrier-tracking setup. */
  automaticSetup: z
    .strictObject({
      trackingOrigins: z.array(httpsOrigin).max(20),
    })
    .optional(),
});
export type BrowserCompanionConfig = z.infer<typeof browserCompanionConfig>;

const originPattern = z
  .string()
  .max(300)
  .regex(/^(https?|\*):\/\/[^\s/]+\/.*$/u, "Not a host permission pattern.");

/** `POST /api/capture/heartbeat`. */
export const browserCompanionHeartbeatInput = z.strictObject({
  extensionVersion: z.string().trim().min(1).max(40),
  grantedOrigins: z.array(originPattern).max(200),
});
export type BrowserCompanionHeartbeatInput = z.infer<
  typeof browserCompanionHeartbeatInput
>;

// ---------------------------------------------------------------------------
// Media upload
// ---------------------------------------------------------------------------

export const BROWSER_MEDIA_CONTENT_TYPES = [
  "image/jpeg",
  "image/png",
  "image/webp",
  "application/pdf",
] as const;
export const BROWSER_MEDIA_MAX_BYTES = 25 * 1024 * 1024;

/** `POST /api/capture/media-upload`: presigned PUTs, outside the JSON body cap. */
export const browserMediaUploadInput = z.strictObject({
  files: z
    .array(
      z.strictObject({
        contentType: z.enum(BROWSER_MEDIA_CONTENT_TYPES),
        byteLength: z.int().positive().max(BROWSER_MEDIA_MAX_BYTES),
        filename: z.string().trim().min(1).max(200).optional(),
      }),
    )
    .min(1)
    .max(10),
});
export type BrowserMediaUploadInput = z.infer<typeof browserMediaUploadInput>;

export const browserMediaUploadOut = z.object({
  uploads: z.array(
    z.object({
      /** Pass as `stagedMediaKeys` once the PUT succeeds. */
      stagedMediaKey: imageShortcode,
      uploadUrl: z.url(),
      contentType: z.enum(BROWSER_MEDIA_CONTENT_TYPES),
    }),
  ),
});
export type BrowserMediaUploadOut = z.infer<typeof browserMediaUploadOut>;

// ---------------------------------------------------------------------------
// Universal clipper
// ---------------------------------------------------------------------------

const browserClipDestination = z.enum([
  "auto",
  "order",
  "product",
  "recipe",
  "outing",
]);
export type BrowserClipDestination = z.infer<typeof browserClipDestination>;

const httpsUrl = z.url({ protocol: /^https$/u }).max(2_000);

/** One printed order number or confirmation id, as the page shows it. */
const browserOrderId = z.string().trim().min(1).max(64);

/** What a clip asks Cubby to do with an order page. */
const browserClipIntent = z.enum([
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

/** What started a clip; passive revisits are deduplicated before any AI call. */
const browserClipTrigger = z.enum(["manual", "passive"]);
export type BrowserClipTrigger = z.infer<typeof browserClipTrigger>;

const BROWSER_LINE_EVIDENCE_MAX = 100;
const EVIDENCE_ID = z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,15}$/u);

const browserEvidenceBlock = z.strictObject({
  id: EVIDENCE_ID,
  text: z.string().trim().min(1).max(600),
  groupId: EVIDENCE_ID.optional(),
  linkIds: z.array(EVIDENCE_ID).max(16).optional(),
  imageIds: z.array(EVIDENCE_ID).max(8).optional(),
  collapsed: z.boolean().optional(),
});

const browserEvidenceLink = z.strictObject({
  id: EVIDENCE_ID,
  href: httpsUrl,
  text: z.string().trim().max(300).optional(),
  groupId: EVIDENCE_ID.optional(),
});

const browserEvidenceImage = z.strictObject({
  id: EVIDENCE_ID,
  url: httpsUrl,
  alt: z.string().trim().max(300).optional(),
  groupId: EVIDENCE_ID.optional(),
  stagedMediaKey: imageShortcode.optional(),
});

/**
 * Structured main-content evidence read from one page pass: ordered text blocks
 * with stable IDs, optional item-container `groupId`s, and indexed links and
 * images. The model cites block/link/image IDs and the server resolves and
 * verifies provenance and URL safety deterministically.
 */
const browserEvidenceDocument = z.strictObject({
  blocks: z.array(browserEvidenceBlock).max(160),
  links: z.array(browserEvidenceLink).max(120),
  images: z.array(browserEvidenceImage).max(60),
});
export type BrowserEvidenceDocument = z.infer<typeof browserEvidenceDocument>;

/**
 * One order row as the page printed it, with the literal links and image the
 * same row carries. URLs are HTTPS and copied from the row, never built; a
 * staged thumbnail is an upload this browser reserved through media-upload.
 */
const browserLineEvidence = z.strictObject({
  title: z.string().trim().min(1).max(500),
  variant: z.string().trim().min(1).max(200).optional(),
  quantity: z.number().positive().max(10_000).optional(),
  /** The row's printed line total, in the order currency. */
  amount: z.number().finite().optional(),
  /** Printed unit price when a multi-quantity row omits an extended line total. */
  unitPrice: z.number().finite().nonnegative().optional(),
  sku: z.string().trim().min(1).max(100).optional(),
  productUrl: httpsUrl.optional(),
  imageUrl: httpsUrl.optional(),
  stagedMediaKey: imageShortcode.optional(),
});
export type BrowserLineEvidence = z.infer<typeof browserLineEvidence>;

/** `POST /api/capture/clip`: a sanitized compact page bundle and its target. */
export const browserClipInput = z
  .strictObject({
    destination: browserClipDestination,
    /** Order pages only; default `save`. */
    intent: browserClipIntent.optional(),
    /** Default `manual`. */
    trigger: browserClipTrigger.optional(),
    pageUrl: httpsUrl,
    canonicalUrl: httpsUrl.optional(),
    title: z.string().trim().min(1).max(500),
    /** The order number the page labels as such (never a tracking number). */
    orderId: browserOrderId.optional(),
    /**
     * The same-origin order detail URL the page was reached by, when its path
     * carries an opaque id (`/orders/5550001234567`) rather than the order
     * number. Recorded as a verified locator once the order is identified.
     */
    orderLocatorUrl: httpsUrl.optional(),
    /**
     * Optional client fingerprint of the receipt facts; the server computes its
     * own and uses this only as a hint for passive revisits.
     */
    receiptFingerprint: z
      .string()
      .regex(/^[a-f0-9]{16,64}$/u)
      .optional(),
    /**
     * @deprecated Ignored by the server for extraction and asset binding; kept
     * optional for one-release compatibility with installed Chrome `.134`
     * payloads (whose `stagedMediaKey` entries are still released).
     */
    lineEvidence: z
      .array(browserLineEvidence)
      .max(BROWSER_LINE_EVIDENCE_MAX)
      .optional(),
    /** Indexed main-content blocks, links and images for deterministic asset binding. */
    evidenceDoc: browserEvidenceDocument.optional(),
    /** Cleaned visible text; inputs, passwords and tokens already stripped. */
    compactText: z.string().max(60_000).optional(),
    tables: z
      .array(
        z.strictObject({
          caption: z.string().max(300).optional(),
          rows: z.array(z.array(z.string().max(500)).max(20)).max(200),
        }),
      )
      .max(20)
      .optional(),
    jsonLd: z.array(z.json()).max(20).optional(),
    labelEvidenceComplete: z.literal(true).optional(),
    /** Preserved recipe markup for `recipe` clips. */
    recipeHtml: z.string().max(600_000).optional(),
    stagedMediaKeys: z.array(imageShortcode).max(10).optional(),
    targetProductId: productShortcode.optional(),
    targetProjectId: projectShortcode.optional(),
    targetPurchaseId: purchaseShortcode.optional(),
    targetRecipeId: recipeShortcode.optional(),
    targetOutingId: outingShortcode.optional(),
    /** When set on a product clip, also saves the created/matched Product to this party's wishlist. */
    wishlistPartyId: ledgerPartyShortcode.optional(),
    /** Optional wishlist note recorded alongside `wishlistPartyId`. */
    wishlistNote: z.string().trim().max(500).optional(),
    /** Optional wishlist tags recorded alongside `wishlistPartyId`. */
    wishlistTags: z.array(z.string().trim().min(1).max(60)).max(20).optional(),
    /**
     * Explicit create-only intent (e.g. clicking "Save as new" on a fuzzy popup
     * match): skips existing-record matching so a rejected match is never
     * silently updated. Cannot be combined with any `target*Id`.
     */
    forceCreate: z.boolean().optional(),
  })
  .superRefine((value, ctx) => {
    if (
      value.forceCreate &&
      (value.targetProductId ||
        value.targetProjectId ||
        value.targetPurchaseId ||
        value.targetRecipeId ||
        value.targetOutingId)
    ) {
      ctx.addIssue({
        code: "custom",
        message: "forceCreate cannot be combined with a target entity id.",
        path: ["forceCreate"],
      });
    }
  });
export type BrowserClipInput = z.infer<typeof browserClipInput>;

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

const browserClipStage = z.enum([
  ...browserOrderStage.options,
  "created",
  "updated",
  "attached",
]);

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
});
export type BrowserClipOut = z.infer<typeof browserClipOut>;

// ---------------------------------------------------------------------------
// Live Cubby memory
// ---------------------------------------------------------------------------

const browserProductIdentifier = z.strictObject({
  /**
   * Barcodes (gtin/upc/ean/isbn) and ASINs compare across stores; `sku`,
   * `variant_id` and `mpn` compare only within the page's Vendor.
   */
  kind: z.enum([
    "asin",
    "gtin",
    "upc",
    "ean",
    "isbn",
    "mpn",
    "sku",
    "variant_id",
  ]),
  value: z.string().trim().min(1).max(64),
});

/** `POST /api/capture/context`: called on popup open, never while browsing. */
export const browserContextInput = z.strictObject({
  url: httpsUrl,
  canonicalUrl: httpsUrl.optional(),
  /** The strongest order number the page labels. */
  orderId: browserOrderId.optional(),
  /** The opaque same-origin detail URL, when the path id is not the order number. */
  orderLocatorUrl: httpsUrl.optional(),
  /** Weaker order-number candidates, tried only when `orderId` is absent. */
  candidateOrderIds: z.array(browserOrderId).max(5).optional(),
  /** Visible order IDs on an order-history page, for live reconciliation diff. */
  visibleOrderIds: z.array(browserOrderId).max(60).optional(),
  identifiers: z.array(browserProductIdentifier).max(10).optional(),
  title: z.string().trim().min(1).max(500).optional(),
  /** Optional short page snippet (brand/price/headings) for Jev fuzzy matching. */
  snippet: z.string().trim().max(1_000).optional(),
  /** Optional single-unit offer price detected on a product page (USD/comparable). */
  pagePrice: z.number().finite().positive().max(1_000_000).optional(),
  pageCurrency: z.string().trim().length(3).optional(),
});
export type BrowserContextInput = z.infer<typeof browserContextInput>;

const pickerTarget = z.object({ shortcode: z.string(), name: z.string() });

const browserStockLocation = z.object({
  locationName: z.string(),
  count: z.number().nullable(),
  unit: z.string().nullable(),
});

const browserProductMaintenance = z.object({
  name: z.string(),
  lastCompletedOn: z.string().nullable(),
  completionCount: z.int().nonnegative(),
  medianIntervalDays: z.number().nullable(),
});

const browserProductProjectTool = z.object({
  projectShortcode,
  projectName: z.string(),
  projectStatus: z.string(),
});

const browserMatchedProduct = z.object({
  shortcode: productShortcode,
  name: z.string(),
  productKind: z.enum(["consumable", "durable"]).nullable(),
  packageForm: z.string().nullable(),
  purchaseCount: z.int().nonnegative(),
  lastPurchasedAt: z.string().nullable(),
  lastPrice: z.number().nullable(),
  /** ISO-4217 currency of the latest recorded purchase price (e.g. "USD"). */
  lastPriceCurrency: z.string().nullable(),
  /** Unit-normalized last price ONLY when the latest expense had an explicit positive quantity. */
  lastUnitPrice: z.number().nullable(),
  /** Quantity recorded on the latest purchase line (when known). */
  lastUnitQuantity: z.number().nullable(),
  lastPurchaseShortcode: purchaseShortcode.nullable(),
  stockCount: z.number().nullable(),
  stockUnit: z.string().nullable(),
  /** Most recent inventory verification/update date (YYYY-MM-DD) for this Product's stock. */
  stockUpdatedAt: z.string().nullable(),
  /** True when recorded stock hasn't been verified/updated recently (>60 days) or lacks a count date. */
  stockStale: z.boolean(),
  primaryLocation: z.string().nullable(),
  otherLocationCount: z.int().nonnegative(),
  stockLocations: z.array(browserStockLocation).max(8),
  maintenanceHistory: z.array(browserProductMaintenance).max(6),
  projectTools: z.array(browserProductProjectTool).max(6),
  wishlistPartyIds: z.array(ledgerPartyShortcode).optional(),
  hasCover: z.boolean(),
});

const browserRecipeShortfall = z.object({
  name: z.string(),
  /** Human-readable shortfall quantity + unit (e.g. "200 g"), or null when amount-less. */
  needed: z.string().nullable(),
});

const browserRecipePantry = z.object({
  status: z.enum(["ready", "partial", "missing", "unknown"]),
  availableCount: z.int().nonnegative(),
  insufficientCount: z.int().nonnegative(),
  unknownCount: z.int().nonnegative(),
  totalCount: z.int().nonnegative(),
  missingNames: z.array(z.string()).max(6),
  shortfalls: z.array(browserRecipeShortfall).max(8),
});

const browserMatchedRecipe = z.object({
  shortcode: recipeShortcode,
  title: z.string(),
  servings: z.number().positive().nullable(),
  cookCount: z.int().nonnegative(),
  lastCookedAt: z.string().nullable(),
  hasCover: z.boolean(),
  pantry: browserRecipePantry.nullable(),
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
  /** Up to 3 close cousins in the household catalog for popup awareness. */
  similarProducts: z.array(
    z.object({
      shortcode: productShortcode,
      name: z.string(),
      purchaseCount: z.int().nonnegative(),
      lastPrice: z.number().nullable(),
      hasCover: z.boolean(),
    }),
  ),
  recipe: browserMatchedRecipe.nullable(),
  /** High-confidence Jev fuzzy Recipe match when exact URL matching found nothing. */
  fuzzyRecipe: browserMatchedRecipe
    .extend({ confidence: z.number().min(0).max(1) })
    .nullable(),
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
  recentProjects: z.array(pickerTarget),
  /** Live member + household parties the user can save a product wishlist item to. */
  wishlistParties: z.array(pickerTarget).optional(),
  /** Signed-in member's own LedgerParty shortcode, used to preselect the wishlist picker. */
  currentPartyId: ledgerPartyShortcode.nullable().optional(),
});
export type BrowserContextOut = z.infer<typeof browserContextOut>;

// ---------------------------------------------------------------------------
// Direct Pi investigation from the Chrome popup
// ---------------------------------------------------------------------------

/** `POST /api/capture/investigate`: launch a Pi-durable browser Run from the popup. */
export const browserInvestigateInput = z.discriminatedUnion("targetKind", [
  z.strictObject({
    targetKind: z.literal("purchase"),
    shortcode: purchaseShortcode,
    url: httpsUrl.optional(),
    mode: z.enum(["investigate", "repair"]).default("repair"),
    includedOnly: z.literal(true).optional(),
    reconciliation: reconciliationRequest.optional(),
    initialObservation: browserCommandObservation.optional(),
  }),
  z.strictObject({
    targetKind: z.literal("vendor_account"),
    shortcode: vendorAccountShortcode,
    url: httpsUrl.optional(),
    mode: z.enum(["investigate", "repair"]).default("repair"),
    focusOrderIds: z.array(z.string().trim().min(1).max(64)).max(30).optional(),
    focusPurchaseShortcodes: z.array(purchaseShortcode).max(20).optional(),
    includedOnly: z.literal(true).optional(),
    reconciliation: accountReconciliationRequest.optional(),
    initialObservation: browserCommandObservation.optional(),
  }),
  z.strictObject({
    targetKind: z.literal("product"),
    shortcode: productShortcode,
    url: httpsUrl.optional(),
    mode: z.enum(["investigate", "repair"]).default("repair"),
    initialObservation: browserCommandObservation.optional(),
  }),
]);
export type BrowserInvestigateInput = z.infer<typeof browserInvestigateInput>;

export const browserInvestigateOut = z.object({
  runId: z.uuid(),
  runShortcode: runShortcode,
  runUrl: z.string(),
});
export type BrowserInvestigateOut = z.infer<typeof browserInvestigateOut>;

/** `GET /api/capture/runs/:shortcode`: live Run status for popup and Side Panel. */
export const browserRunStatusOut = z.object({
  reconciliation: accountReconciliationRequest.optional(),
  savedOrders: savedOrderProgress.optional(),
  runShortcode: runShortcode,
  status: z.enum(["running", "completed", "failed", "cancelled"]),
  stage: z.string().nullable(),
  summary: z.string().nullable(),
  targetLabel: z.string().nullable(),
  targetShortcode: z.string().nullable(),
  steps: z.array(
    z.object({
      id: z.string(),
      evidenceRef: z
        .string()
        .regex(/^[a-f0-9]{64}$/)
        .optional(),
      kind: z.string(),
      url: z.string(),
      title: z.string().nullable(),
      status: z.string(),
      capturedAt: z.string().nullable().optional(),
    }),
  ),
  screenshots: z
    .array(
      z.object({
        imageShortcode: z.string(),
        pageUrl: z.string(),
        title: z.string(),
        capturedAt: z.string(),
        note: z.string().nullable().optional(),
      }),
    )
    .optional(),
  pendingIntervention: z
    .object({
      interventionId: z.string().nullable(),
      taskId: z.string().nullable(),
      kind: z.enum(["sign_in", "captcha", "missing_url", "clarification"]),
      prompt: z.string(),
      openUrl: z.string().nullable(),
    })
    .nullable(),
  pendingProposal: z
    .object({
      proposalId: z.uuid().nullable(),
      status: z.string(),
      summary: z.string(),
      actionCount: z.int().nonnegative(),
      findingCount: z.int().nonnegative(),
      hasFinancialActions: z.boolean(),
      decisionSource: z.enum(["auto", "member", "mixed"]).nullable().optional(),
      pendingReviewActionIds: z.array(z.string()).optional(),
      actions: z.array(
        z.object({
          id: z.string(),
          kind: z.string(),
          label: z.string(),
          rationale: z.string(),
          nonFinancial: z.boolean(),
          purchaseShortcode: z.string().nullable(),
          outcomeStatus: z
            .enum(["applied", "skipped", "failed", "undone"])
            .nullable()
            .optional(),
          outcomeDetail: z.string().nullable().optional(),
          entityShortcode: z.string().nullable().optional(),
          reversible: z.boolean().optional(),
          landedCostAttribution: z.boolean().optional(),
          stagedMediaKey: z.string().nullable().optional(),
        }),
      ),
      findings: z.array(
        z.object({
          id: z.string(),
          severity: z.enum(["info", "warning", "gap"]),
          title: z.string(),
          detail: z.string(),
          sourceUrl: z.string().nullable(),
          missingOrderId: z.string().nullable(),
        }),
      ),
    })
    .nullable(),
  runUrl: z.string(),
});
export type BrowserRunStatusOut = z.infer<typeof browserRunStatusOut>;

/** `POST /api/capture/runs/:shortcode/decision`: Side Panel inline non-financial approval. */
export const browserRunDecisionInput = z.strictObject({
  proposalId: z.uuid(),
  decision: z.enum(["approved", "rejected"]),
  approvedActionIds: z
    .array(z.string().trim().min(1).max(64))
    .max(25)
    .optional(),
  note: z.string().trim().max(500).optional(),
});
export type BrowserRunDecisionInput = z.infer<typeof browserRunDecisionInput>;

export const browserRunDecisionOut = z.object({
  proposalId: z.uuid(),
  status: z.string(),
  approvedActionIds: z.array(z.string()),
});
export type BrowserRunDecisionOut = z.infer<typeof browserRunDecisionOut>;

/** `POST /api/capture/runs/:shortcode/undo`: Side Panel or web instant Undo. */
export const browserRunUndoInput = z.strictObject({
  proposalId: z.uuid(),
  actionIds: z.array(z.string().trim().min(1).max(64)).max(25).optional(),
});
export type BrowserRunUndoInput = z.infer<typeof browserRunUndoInput>;

export const browserRunUndoOut = z.object({
  proposalId: z.uuid(),
  status: z.string(),
  undoneCount: z.int().nonnegative(),
  failedCount: z.int().nonnegative(),
  undoneActionIds: z.array(z.string()),
  messages: z.array(z.string()),
});
export type BrowserRunUndoOut = z.infer<typeof browserRunUndoOut>;

/** `POST /api/capture/runs/:shortcode/screenshot`: Explicit member-confirmed screenshot evidence. */
export const browserRunScreenshotInput = z.strictObject({
  dataUrl: z
    .string()
    .min(32)
    .max(5_500_000)
    .regex(/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/u),
  pageUrl: httpsUrl,
  title: z.string().trim().max(240).optional(),
  note: z.string().trim().max(500).optional(),
});
export type BrowserRunScreenshotInput = z.infer<
  typeof browserRunScreenshotInput
>;

export const browserRunScreenshotOut = z.object({
  imageShortcode: z.string(),
  pageUrl: z.string(),
  title: z.string(),
  capturedAt: z.string(),
});
export type BrowserRunScreenshotOut = z.infer<typeof browserRunScreenshotOut>;

/** `POST /api/capture/runs/:shortcode/intervention`: Side Panel sign-in/captcha handoff. */
export const browserRunInterventionInput = z.strictObject({
  interventionId: z.string().trim().min(1).max(120),
  taskId: z.string().trim().min(1).max(64),
  action: z.enum(["continue", "cancel"]),
  url: httpsUrl.optional(),
  note: z.string().trim().max(500).optional(),
});
export type BrowserRunInterventionInput = z.infer<
  typeof browserRunInterventionInput
>;

export const browserRunInterventionOut = z.object({
  accepted: z.boolean(),
  action: z.enum(["continue", "cancel"]),
});
export type BrowserRunInterventionOut = z.infer<
  typeof browserRunInterventionOut
>;

/** `POST /api/capture/search`: instant `⌘⇧Y` household search from the popup. */
const browserSearchEntityKind = z.enum([
  "product",
  "recipe",
  "project",
  "task",
  "location",
  "purchase",
]);

export const browserSearchInput = z.strictObject({
  query: z.string().trim().min(1).max(120),
  limit: z.int().min(1).max(12).default(8),
  kinds: z.array(browserSearchEntityKind).min(1).max(6).optional(),
});
export type BrowserSearchInput = z.infer<typeof browserSearchInput>;

export const browserSearchOut = z.object({
  results: z.array(
    z.object({
      kind: z.string(),
      shortcode: z.string(),
      title: z.string(),
      subtitle: z.string().nullable(),
      url: z.string(),
    }),
  ),
});
export type BrowserSearchOut = z.infer<typeof browserSearchOut>;

/** `POST /api/capture/quick-action`: explicit 1-click non-financial household actions. */
export const browserQuickActionInput = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("add_recipe_to_meal"),
    recipeShortcode,
    date: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/u)
      .optional(),
    mealType: z
      .enum(["breakfast", "lunch", "dinner", "snack"])
      .default("dinner"),
    /** Desired servings; server derives `scale = servings / recipe.servings` when recipe yield is known. */
    servings: z.number().finite().positive().max(40).optional(),
    /** Explicit scale override (takes precedence over `servings` when both are provided). */
    scale: z.number().finite().positive().max(20).optional(),
  }),
  z.strictObject({
    action: z.literal("save_page_to_project"),
    target: z.discriminatedUnion("kind", [
      z.strictObject({
        kind: z.literal("project"),
        shortcode: projectShortcode,
      }),
      z.strictObject({
        kind: z.literal("task"),
        shortcode: taskShortcode,
      }),
    ]),
    url: httpsUrl,
    title: z.string().trim().min(1).max(300),
    note: z.string().trim().max(500).optional(),
    productShortcode: productShortcode.optional(),
    stagedMediaKeys: z.array(imageShortcode).max(4).optional(),
  }),
  z.strictObject({
    action: z.literal("save_product_to_wishlist"),
    productShortcode,
    ledgerPartyId: ledgerPartyShortcode,
    note: z.string().trim().max(500).optional(),
  }),
]);
export type BrowserQuickActionInput = z.infer<typeof browserQuickActionInput>;

export const browserQuickActionOut = z.object({
  ok: z.literal(true),
  summary: z.string(),
  entityUrl: z.string(),
});
export type BrowserQuickActionOut = z.infer<typeof browserQuickActionOut>;

// ---------------------------------------------------------------------------
// On-demand read-only bank/card statement diff (zero writes, zero raw DOM)
// ---------------------------------------------------------------------------

const browserStatementTransactionRow = z.strictObject({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/u),
  description: z.string().trim().min(1).max(240),
  /** Signed amount printed on the visible statement row. */
  amount: z.number().finite().min(-1_000_000).max(1_000_000),
  currency: z.string().trim().length(3).optional(),
  pending: z.boolean().default(false),
  /** True when the row carried an explicit credit/refund marker (e.g. "+", "CR"). */
  isCredit: z.boolean().optional(),
});
export type BrowserStatementTransactionRow = z.infer<
  typeof browserStatementTransactionRow
>;

/** `POST /api/capture/statement-diff`: scoped read-only comparison against Cubby transactions. */
export const browserStatementDiffInput = z.strictObject({
  /** Omit to fetch the member's authorized FinancialAccounts for the picker. */
  accountShortcode: financialAccountShortcode.optional(),
  /** How to interpret positive vs negative numbers; "auto" uses the account kind. */
  signMode: z.enum(["auto", "card", "depository"]).default("auto"),
  transactions: z.array(browserStatementTransactionRow).max(150).default([]),
});
export type BrowserStatementDiffInput = z.infer<
  typeof browserStatementDiffInput
>;

const browserStatementAccountOption = z.object({
  shortcode: financialAccountShortcode,
  name: z.string(),
  kind: z.string(),
});

const browserStatementDiffItem = z.object({
  date: z.string(),
  description: z.string(),
  amount: z.number(),
  pending: z.boolean(),
  matchedTransactionShortcode: financialTransactionShortcode.nullable(),
  matchedDate: z.string().nullable(),
  matchedMerchant: z.string().nullable(),
  matchedStatus: z.string().nullable(),
  candidateShortcodes: z.array(financialTransactionShortcode).max(5),
  note: z.string().nullable(),
});
export type BrowserStatementDiffItem = z.infer<typeof browserStatementDiffItem>;

export const browserStatementDiffOut = z.object({
  accounts: z.array(browserStatementAccountOption),
  selectedAccount: browserStatementAccountOption.nullable(),
  visibleCount: z.int().nonnegative(),
  matched: z.array(browserStatementDiffItem),
  missingFromCubby: z.array(browserStatementDiffItem),
  pendingHolds: z.array(browserStatementDiffItem),
  refunds: z.array(browserStatementDiffItem),
  ambiguous: z.array(browserStatementDiffItem),
});
export type BrowserStatementDiffOut = z.infer<typeof browserStatementDiffOut>;

/** Refusals every capture route can answer with. */
const browserCompanionErrorCode = z.enum([
  "unauthorized",
  "grant_revoked",
  "binding_invalid",
  "retailer_mismatch",
  "account_conflict",
  "invalid_payload",
  "payload_too_large",
  "origin_forbidden",
  "domain_denied",
  "not_found",
  "conflict",
]);
export type BrowserCompanionErrorCode = z.infer<
  typeof browserCompanionErrorCode
>;
