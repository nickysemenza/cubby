import {
  MARKETPLACE_DOMAINS,
  browserHostMatchesDomain,
  isDeniedBrowserHost,
  normalizeBrowserDomain,
  originCoversDomain,
} from "@cubby/shared/browser-domains";
import { z } from "zod";

import { fieldResolutionSchema } from "./field-resolution";
import {
  imageShortcode,
  productShortcode,
  projectShortcode,
  purchaseShortcode,
  vendorAccountShortcode,
  vendorShortcode,
} from "./identifier-fields";

/**
 * The Cubby Browser Companion: one revocable grant per member Chrome
 * installation, member-wide capture defaults, per-VendorAccount overrides that
 * inherit those defaults, and the typed endpoints the extension, Cubby web and
 * the Mac app call. Every route authenticates the member (a capture token or a
 * Cubby session) and derives the VendorAccount itself; a client never names
 * another member's account, Purchase or Product.
 */

export const BROWSER_COMPANION_CONFIG_VERSION = 1 as const;

// ---------------------------------------------------------------------------
// Domains (canonical definitions live in `@cubby/shared/browser-domains`)
// ---------------------------------------------------------------------------

export {
  MARKETPLACE_DOMAINS,
  browserHostMatchesDomain,
  isDeniedBrowserHost,
  normalizeBrowserDomain,
  originCoversDomain,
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

/**
 * A domain exactly as spelled: already lowercase, trimmed, with no scheme,
 * port, path or leading `www.`. Nothing is normalized away, so a scope the
 * member saw as `www.shop.example` is refused rather than widened.
 */
const exactBrowserDomain = z
  .string()
  .max(300)
  .refine(
    (value) =>
      !value.startsWith("www.") && normalizeBrowserDomain(value) === value,
    { message: "Not an exact domain." },
  );

const browserDomainList = z
  .array(browserDomain)
  .max(200)
  .transform((domains) => [...new Set(domains)].sort());

// ---------------------------------------------------------------------------
// Member defaults
// ---------------------------------------------------------------------------

export const BROWSER_BACKGROUND_DAILY_CAP = { min: 1, max: 50 } as const;

/** Every member-wide default the companion reads; one row per member. */
export const browserCompanionSettings = z.object({
  /** Record an order page the member opens on an approved retailer. */
  passiveOrderCapture: z.boolean(),
  /** Read the visible order list quietly to find orders Cubby lacks. */
  quietOrderListBackfill: z.boolean(),
  /** Offer a local badge on a first visit to an unseen checkout. */
  checkoutBadgeDetection: z.boolean(),
  /** Show what Cubby knows about the current page in the popup. */
  livePopupMemory: z.boolean(),
  /** Offer to attach a finished PDF download. */
  downloadPdfPrompt: z.boolean(),
  /** Settle an AI-read receipt when every conservation and corroboration gate passes. */
  aiReceiptAutoSettle: z.boolean(),
  /** Open canonical Product pages in the background to fill missing images and specs. */
  backgroundProductEnrichment: z.boolean(),
  /** Open verified order-detail pages in the background; never arbitrary links. */
  backgroundOrderFetch: z.boolean(),
  backgroundDailyCap: z
    .int()
    .min(BROWSER_BACKGROUND_DAILY_CAP.min)
    .max(BROWSER_BACKGROUND_DAILY_CAP.max),
  /** Let the Mac app notify when a retailer needs the member to sign in. */
  macSignInNotifications: z.boolean(),
  approvedDomains: z.array(z.string()),
  /** The member's own additions to the built-in deny list. */
  deniedDomains: z.array(z.string()),
});
export type BrowserCompanionSettings = z.infer<typeof browserCompanionSettings>;

export const DEFAULT_BROWSER_COMPANION_SETTINGS: BrowserCompanionSettings = {
  passiveOrderCapture: true,
  quietOrderListBackfill: false,
  checkoutBadgeDetection: true,
  livePopupMemory: true,
  downloadPdfPrompt: true,
  aiReceiptAutoSettle: true,
  backgroundProductEnrichment: true,
  backgroundOrderFetch: true,
  backgroundDailyCap: 15,
  macSignInNotifications: true,
  /** A new member approves each store from the popup; nothing is pre-approved. */
  approvedDomains: [],
  deniedDomains: [],
};

/** `browserCompanion.updateSettings`: any subset; omitted fields keep their value. */
export const updateMemberBrowserCompanionSettingsInput = z.strictObject({
  passiveOrderCapture: z.boolean().optional(),
  quietOrderListBackfill: z.boolean().optional(),
  checkoutBadgeDetection: z.boolean().optional(),
  livePopupMemory: z.boolean().optional(),
  downloadPdfPrompt: z.boolean().optional(),
  aiReceiptAutoSettle: z.boolean().optional(),
  backgroundProductEnrichment: z.boolean().optional(),
  backgroundOrderFetch: z.boolean().optional(),
  backgroundDailyCap:
    browserCompanionSettings.shape.backgroundDailyCap.optional(),
  macSignInNotifications: z.boolean().optional(),
  approvedDomains: browserDomainList.optional(),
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

export const createBrowserCompanionGrantInput = z.strictObject({
  deviceLabel: z.string().trim().min(1).max(80),
});

/** `browserCompanion.revokeGrant`: one of the member's own keys. */
export const revokeBrowserCompanionGrantInput = z.strictObject({
  grantId: z.uuid(),
});

export const revokeBrowserCompanionGrantOut = z.object({
  revoked: z.boolean(),
});

export const createBrowserCompanionGrantOut = z.object({
  grant: browserCompanionGrantSummary,
  /** Shown once; the server keeps only the token's hash. */
  connectionCode: z.string(),
});

/** `GET /api/capture/grant`: what the extension may learn about its own key. */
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
// VendorAccount policy (layered over the member defaults)
// ---------------------------------------------------------------------------

/** The VendorAccount override columns and the member default each inherits. */
export const VENDOR_ACCOUNT_BROWSER_OVERRIDES = {
  browserPassiveCaptureOverride: "passiveOrderCapture",
  browserQuietBackfillOverride: "quietOrderListBackfill",
  browserBackgroundFetchOverride: "backgroundOrderFetch",
} as const satisfies Record<string, keyof BrowserCompanionSettings>;
export type VendorAccountBrowserOverrideField =
  keyof typeof VENDOR_ACCOUNT_BROWSER_OVERRIDES;

/**
 * One override, in Cubby's FieldResolution shape: `inherit` while the column
 * is null (the member default applies), `explicit` once set; resetting writes
 * null.
 */
const browserPolicyResolution = fieldResolutionSchema
  .pick({ source: true, matchesFallback: true, canReset: true })
  .extend({
    mode: z.enum(["inherit", "explicit"]),
    storedValue: z.boolean().nullable(),
    value: z.boolean(),
    fallbackValue: z.boolean(),
  })
  .meta({ id: "BrowserPolicyResolution" });
export type BrowserPolicyResolution = z.infer<typeof browserPolicyResolution>;

const browserCaptureHealth = z
  .object({
    lastCaptureAt: z.iso.datetime().nullable(),
    needsHumanCount: z.int().nonnegative(),
    /** Whether a live connected browser holds a host permission for the vendor. */
    chromePermissionHealthy: z.boolean(),
  })
  .meta({ id: "BrowserCaptureHealth" });

const vendorAccountBrowserPolicy = z
  .object({
    vendorAccountId: vendorAccountShortcode,
    vendorId: vendorShortcode,
    vendorName: z.string(),
    accountLabel: z.string(),
    vendorDomains: z.array(z.string()),
    /** Domains of the vendor's known sibling retailer (Amazon ↔ Whole Foods Market). */
    siblingDomains: z.array(z.string()),
    passiveCapture: browserPolicyResolution,
    quietBackfill: browserPolicyResolution,
    backgroundFetch: browserPolicyResolution,
    health: browserCaptureHealth,
  })
  .meta({ id: "VendorAccountBrowserPolicy" });
export type VendorAccountBrowserPolicy = z.infer<
  typeof vendorAccountBrowserPolicy
>;

// ---------------------------------------------------------------------------
// Handoffs (needs_human)
// ---------------------------------------------------------------------------

export const browserTaskKind = z.enum(["order_detail", "product_enrichment"]);
export type BrowserTaskKind = z.infer<typeof browserTaskKind>;

export const browserCoordinationStatus = z.enum([
  "active",
  "needs_human",
  "cooldown",
]);
export type BrowserCoordinationStatus = z.infer<
  typeof browserCoordinationStatus
>;

export const browserTaskFailureReason = z.enum([
  "login_required",
  "captcha",
  "not_found",
  "layout_changed",
  "network",
  "denied_domain",
  /** The page read back as a receipt Cubby held for the member's review. */
  "held_for_review",
  /** The landed page was not the expected order or Product. */
  "identity_mismatch",
  "other",
]);
export type BrowserTaskFailureReason = z.infer<typeof browserTaskFailureReason>;

/** One deduplicated sign-in handoff: at most one per VendorAccount. */
const browserHandoff = z
  .object({
    id: z.uuid(),
    vendorAccountId: vendorAccountShortcode.nullable(),
    vendorName: z.string().nullable(),
    accountLabel: z.string().nullable(),
    targetKind: browserTaskKind,
    reason: browserTaskFailureReason.nullable(),
    /** A verified retailer URL to open for sign-in; never a link from mail. */
    resumeUrl: z.url().nullable(),
    createdAt: z.iso.datetime(),
    notifiedAt: z.iso.datetime().nullable(),
  })
  .meta({ id: "BrowserHandoff" });
export type BrowserHandoff = z.infer<typeof browserHandoff>;

export const browserHandoffsOut = z.object({
  handoffs: z.array(browserHandoff),
});

/** `browserCompanion.resumeHandoff`: one open sign-in handoff. */
export const resumeBrowserHandoffInput = z.strictObject({
  coordinationId: z.uuid(),
});

export const resumeBrowserHandoffOut = z.object({
  resumed: z.boolean(),
});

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
  vendorAccounts: z.array(vendorAccountBrowserPolicy),
  handoffs: z.array(browserHandoff),
});
export type BrowserCompanionOverview = z.infer<typeof browserCompanionOverview>;

// ---------------------------------------------------------------------------
// Config sync and heartbeat (extension)
// ---------------------------------------------------------------------------

/** `GET /api/capture/config` (ETag / If-None-Match). */
export const browserCompanionConfig = z.object({
  version: z.literal(BROWSER_COMPANION_CONFIG_VERSION),
  member: z.object({ name: z.string().nullable() }),
  grant: z.object({ id: z.uuid(), deviceLabel: z.string() }),
  settings: browserCompanionSettings,
  vendorAccounts: z.array(vendorAccountBrowserPolicy),
  approvedDomains: z.array(z.string()),
  /** Built-in banks, mail, work and medical hosts plus the member's own. */
  effectiveDeniedDomains: z.array(z.string()),
  activeHandoffs: z.array(browserHandoff),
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
  "document",
  "product_cover",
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
const browserClipTrigger = z.enum([
  "manual",
  "passive",
  "backfill",
  "background",
]);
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
export const browserClipInput = z.strictObject({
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
  /** Row-associated order lines with their literal links and thumbnails. */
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
  openGraph: z.record(z.string().max(100), z.string().max(2_000)).optional(),
  /** Preserved recipe markup for `recipe` clips. */
  recipeHtml: z.string().max(600_000).optional(),
  links: z
    .array(
      z.strictObject({
        href: httpsUrl,
        text: z.string().max(300).optional(),
      }),
    )
    .max(100)
    .optional(),
  stagedMediaKeys: z.array(imageShortcode).max(10).optional(),
  candidateImageUrls: z.array(httpsUrl).max(10).optional(),
  targetProductId: productShortcode.optional(),
  targetProjectId: projectShortcode.optional(),
  targetPurchaseId: purchaseShortcode.optional(),
  /**
   * The background task this clip answers (`trigger: "background"`): the
   * server checks the page against the claimed target and expected order.
   */
  taskId: z.uuid().optional(),
  /** Remember the page's store (the context's `suggestedApprovalDomain`). */
  approveDomain: z.boolean().optional(),
  /**
   * The exact domain the member saw and agreed to remember. The server never
   * approves a broader one: it must cover the page, be approvable, undenied
   * and no wider than the store scope Cubby computes, or the clip is refused.
   */
  approveDomainScope: exactBrowserDomain.optional(),
});
export type BrowserClipInput = z.infer<typeof browserClipInput>;

/**
 * The clip request as the server accepts it: `browserClipInput`, and a clip
 * that remembers its store (`approveDomain: true`) always names the exact
 * domain the member saw. Kept apart from the object so clients may extend it.
 */
export const browserClipRequest = browserClipInput.superRefine(
  (input, context) => {
    if (input.approveDomain === true && input.approveDomainScope === undefined)
      context.addIssue({
        code: "custom",
        message: "Remembering a store names the exact domain to remember.",
        path: ["approveDomainScope"],
      });
  },
);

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
  domainApproved: z.boolean(),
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
  identifiers: z.array(browserProductIdentifier).max(10).optional(),
  title: z.string().trim().min(1).max(500).optional(),
});
export type BrowserContextInput = z.infer<typeof browserContextInput>;

const pickerTarget = z.object({ shortcode: z.string(), name: z.string() });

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
  product: z
    .object({
      shortcode: productShortcode,
      name: z.string(),
      purchaseCount: z.int().nonnegative(),
      lastPurchasedAt: z.string().nullable(),
      lastPrice: z.number().nullable(),
      hasCover: z.boolean(),
    })
    .nullable(),
  /** The Vendor whose recorded domain covers the page, with or without an account. */
  vendor: z
    .object({
      vendorId: vendorShortcode,
      vendorName: z.string(),
    })
    .nullable(),
  recentProjects: z.array(pickerTarget),
  recentProducts: z.array(pickerTarget),
  domainApproved: z.boolean(),
  /**
   * The exact store scope "Remember" approves (`approveDomain: true` on a
   * clip): the Vendor's verified domain covering the page, else its
   * registrable domain, tenant-scoped on shared platforms. Null when the page
   * is denied, already approved, or on a shared host with no tenant.
   */
  suggestedApprovalDomain: z.string().nullable(),
  vendorAccount: vendorAccountBrowserPolicy.nullable(),
});
export type BrowserContextOut = z.infer<typeof browserContextOut>;

// ---------------------------------------------------------------------------
// Stateless order-list backfill
// ---------------------------------------------------------------------------

const BROWSER_MISSING_ORDERS_MAX = 100;

/**
 * `POST /api/capture/missing-orders`: the submitted list is never stored, and
 * detail URLs stay in the extension. Name the page by `url` (preferred) or
 * `hostname`.
 */
export const browserMissingOrdersInput = z
  .strictObject({
    url: httpsUrl.optional(),
    hostname: z.string().trim().min(1).max(300).optional(),
    orderIds: z.array(browserOrderId).min(1).max(BROWSER_MISSING_ORDERS_MAX),
  })
  .refine((input) => input.url !== undefined || input.hostname !== undefined, {
    message: "Name the order list page by url or hostname.",
    path: ["url"],
  });
export type BrowserMissingOrdersInput = z.infer<
  typeof browserMissingOrdersInput
>;

const browserOrderClassification = z.object({
  /** As submitted (trimmed). */
  orderId: z.string(),
  status: browserOrderStatus,
  purchaseShortcode: purchaseShortcode.nullable(),
  unlinkedItemCount: z.int().nonnegative().nullable(),
  missingCoverCount: z.int().nonnegative().nullable(),
});
export type BrowserOrderClassification = z.infer<
  typeof browserOrderClassification
>;

export const browserMissingOrdersOut = z.object({
  /** Null when no single Vendor's recorded domain covers the page. */
  vendor: z
    .object({ vendorId: vendorShortcode, vendorName: z.string() })
    .nullable(),
  /** One entry per distinct submitted order id, in submitted order. */
  items: z.array(browserOrderClassification),
  /** `missing`: offer "Sync N missing orders". */
  missingOrderIds: z.array(z.string()),
  /** `unitemized`: synced with the missing ones to add their lines. */
  unitemizedOrderIds: z.array(z.string()),
  /** `needs_enrichment`: offer "Enrich N existing orders". */
  enrichableOrderIds: z.array(z.string()),
  heldOrderIds: z.array(z.string()),
});
export type BrowserMissingOrdersOut = z.infer<typeof browserMissingOrdersOut>;

// ---------------------------------------------------------------------------
// Gap-derived background fetch
// ---------------------------------------------------------------------------

/** `POST /api/capture/tasks/next`. */
export const browserTaskClaimInput = z.strictObject({
  kinds: z.array(browserTaskKind).min(1).max(2).optional(),
});
export type BrowserTaskClaimInput = z.infer<typeof browserTaskClaimInput>;

const browserTask = z.object({
  id: z.uuid(),
  kind: browserTaskKind,
  /**
   * A verified HTTPS URL on an approved store: an order detail page Cubby saw
   * the member open, the Vendor's order URL template, or a Product's
   * recorded listing. Open it read-only.
   */
  url: httpsUrl,
  /** The host the landed page must still be on (redirects elsewhere fail). */
  expectedHost: z.string(),
  /** For `order_detail`: the order number the landed page must show. */
  expectedOrderId: z.string().nullable(),
  /** The Purchase (`order_detail`) or Product (`product_enrichment`) shortcode. */
  targetShortcode: z.string(),
  vendorAccountId: vendorAccountShortcode.nullable(),
  claimExpiresAt: z.iso.datetime(),
});
export type BrowserTask = z.infer<typeof browserTask>;

export const browserTaskClaimOut = z.object({
  task: browserTask.nullable(),
  remainingToday: z.int().nonnegative(),
  /** Why nothing was issued, when `task` is null. */
  idleReason: z.enum(["disabled", "daily_cap", "no_gaps", "paused"]).nullable(),
});
export type BrowserTaskClaimOut = z.infer<typeof browserTaskClaimOut>;

/** `POST /api/capture/tasks/:id/report`. */
export const browserTaskReportInput = z.strictObject({
  outcome: z.enum(["completed", "needs_human", "failed", "skipped"]),
  reason: browserTaskFailureReason.optional(),
  detail: z.string().trim().max(300).optional(),
});
export type BrowserTaskReportInput = z.infer<typeof browserTaskReportInput>;

export const browserTaskReportOut = z.object({
  accepted: z.boolean(),
  /** Whether the gap is still open after this report. */
  stillEligible: z.boolean(),
  status: z.enum(["closed", ...browserCoordinationStatus.options]),
  /**
   * The target's receipt is held for the member's review: the task is parked
   * (`cooldown`, reason `held_for_review`), never counted as completed.
   */
  heldForReview: z.boolean(),
});
export type BrowserTaskReportOut = z.infer<typeof browserTaskReportOut>;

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
