import {
  browserClipDestination,
  browserClipIntent,
} from "./browser-clip-response";
import { productResearchHandoff } from "./product-capture-research";
export {
  browserClipOut,
  browserContextOut,
  browserClipStage,
} from "./browser-clip-response";
export type {
  BrowserClipDestination,
  BrowserClipIntent,
  BrowserOrderStage,
  BrowserOrderStatus,
  BrowserRecommendedAction,
  BrowserClipStage,
  BrowserEnrichmentOutcome,
  BrowserClipOut,
  BrowserContextOut,
} from "./browser-clip-response";
import {
  MARKETPLACE_DOMAINS,
  browserHostMatchesDomain,
  normalizeBrowserDomain,
} from "@cubby/schemas/values/browser-domains";
import { z } from "zod";

import { normalizedCurrencyCode, wholeCentAmount } from "./money";
import {
  accountReconciliationRequest,
  browserAgentCommandClaimOut,
  browserCommandObservation,
  browserEvidenceResponse,
  browserInterventionAction,
  browserInterventionKind,
  evidenceClaimRequest,
  purchaseRepairMode,
  reconciliationRequest,
  savedOrderProgress,
} from "./browser-repair";
import {
  imageShortcode,
  ledgerPartyShortcode,
  productShortcode,
  projectShortcode,
  purchaseShortcode,
  recipeShortcode,
  runShortcode,
  taskShortcode,
  vendorAccountShortcode,
} from "./identifier-fields";

/**
 * The Cubby Browser Companion: one revocable grant per member Chrome
 * installation and the typed endpoints the extension and Cubby web call. Every route authenticates the member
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
  normalizeBrowserDomain,
};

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
  /**
   * Compact offline lookup index of 16-hex-char SHA-256 prefixes for the
   * member's known Products (URLs, ASINs), Recipes (source URLs) and order
   * detail URLs. Enables instant 0ms toolbar `✓` badges with zero network
   * requests and zero readable catalog data in storage.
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

const httpsUrl = z.url({ protocol: /^https$/u }).max(2_000);

/** One printed order number or confirmation id, as the page shows it. */
const browserOrderId = z.string().trim().min(1).max(64);

/** What started a clip; passive revisits are deduplicated before any AI call. */
const browserClipTrigger = z.enum(["manual", "passive"]);
export type BrowserClipTrigger = z.infer<typeof browserClipTrigger>;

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

/**
 * What the whole page's own JSON-LD says of its price, judged in the page by
 * `pagePrice` before `jsonLd` is scrubbed. It carries no reason or address.
 */
const pagePriceVerdict = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("one"),
    usd: wholeCentAmount.positive().max(1_000_000_000),
  }),
  z.strictObject({ kind: z.literal("unclear") }),
  z.strictObject({ kind: z.literal("none") }),
]);
export type PagePrice = z.infer<typeof pagePriceVerdict>;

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
     * The extension's own `receiptDigest`, which it uses to send a receipt
     * once. Cubby computes its own from the clip and never reads this one.
     */
    receiptFingerprint: z
      .string()
      .regex(/^[a-f0-9]{16,64}$/u)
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
    /** Product pages only. An older extension leaves it out. */
    pagePrice: pagePriceVerdict.optional(),
    labelEvidenceComplete: z.literal(true).optional(),
    /** Preserved recipe markup for `recipe` clips. */
    recipeHtml: z.string().max(600_000).optional(),
    stagedMediaKeys: z.array(imageShortcode).max(10).optional(),
    /**
     * Where a recipe page shows its photos, best first. The recipe is saved
     * without waiting and Cubby fetches one after; with `targetRecipeId`, for a
     * recipe just saved, Cubby fetches it now and refuses when it can't.
     */
    coverUrls: z.array(z.url().max(2_000)).min(1).max(4).optional(),
    targetProductId: productShortcode.optional(),
    targetPurchaseId: purchaseShortcode.optional(),
    targetRecipeId: recipeShortcode.optional(),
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
      (value.targetProductId || value.targetPurchaseId || value.targetRecipeId)
    ) {
      ctx.addIssue({
        code: "custom",
        message: "forceCreate cannot be combined with a target entity id.",
        path: ["forceCreate"],
      });
    }
  });
export type BrowserClipInput = z.infer<typeof browserClipInput>;

// ---------------------------------------------------------------------------
// Live Cubby memory
// ---------------------------------------------------------------------------

export const browserProductIdentifier = z.strictObject({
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
  pageCurrency: normalizedCurrencyCode.optional(),
  /**
   * `exact` answers at once and says whether a similar check is still wanted;
   * `similar` runs only that check. Omitted, one answer waits for both.
   */
  match: z.enum(["exact", "similar"]).optional(),
});
export type BrowserContextInput = z.infer<typeof browserContextInput>;

// ---------------------------------------------------------------------------
// Direct Pi investigation from the Chrome popup
// ---------------------------------------------------------------------------

const investigationTargetFields = {
  url: httpsUrl.optional(),
  mode: purchaseRepairMode.default("repair"),
};
const investigationInitialObservation = browserCommandObservation.optional();

/** `POST /api/capture/investigate`: launch a Pi-durable browser Run from the popup. */
export const browserInvestigateInput = z.discriminatedUnion("targetKind", [
  z.strictObject({
    targetKind: z.literal("purchase"),
    shortcode: purchaseShortcode,
    ...investigationTargetFields,
    includedOnly: z.literal(true).optional(),
    reconciliation: reconciliationRequest.optional(),
    initialObservation: investigationInitialObservation,
  }),
  z.strictObject({
    targetKind: z.literal("vendor_account"),
    shortcode: vendorAccountShortcode,
    ...investigationTargetFields,
    focusOrderIds: z.array(z.string().trim().min(1).max(64)).max(30).optional(),
    focusPurchaseShortcodes: z.array(purchaseShortcode).max(20).optional(),
    includedOnly: z.literal(true).optional(),
    reconciliation: accountReconciliationRequest.optional(),
    initialObservation: investigationInitialObservation,
  }),
  z.strictObject({
    targetKind: z.literal("product"),
    shortcode: productShortcode,
    ...investigationTargetFields,
    initialObservation: investigationInitialObservation,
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
  savedOrders: savedOrderProgress.optional(),
  runShortcode: runShortcode,
  status: z.enum(["running", "completed", "failed", "cancelled"]),
  stage: z.string().nullable(),
  summary: z.string().nullable(),
  steps: z.array(
    z.object({
      id: z.string(),
      url: z.string(),
      title: z.string().nullable(),
      status: z.string(),
    }),
  ),
  pendingIntervention: z
    .object({
      interventionId: z.string().nullable(),
      taskId: z.string().nullable(),
      kind: browserInterventionKind,
      prompt: z.string(),
      openUrl: z.string().nullable(),
    })
    .nullable(),
  runUrl: z.string(),
});
export type BrowserRunStatusOut = z.infer<typeof browserRunStatusOut>;

/** What an undo of an older repair on the Run page changed. */
export type BrowserRunUndoOut = {
  proposalId: string;
  status: string;
  undoneCount: number;
  failedCount: number;
  undoneActionIds: string[];
  messages: string[];
};

/** `POST /api/capture/runs/:shortcode/intervention`: Side Panel sign-in/captcha handoff. */
export const browserRunInterventionInput = z.strictObject({
  interventionId: z.string().trim().min(1).max(128),
  taskId: z.string().trim().min(1).max(64),
  action: browserInterventionAction,
  url: httpsUrl.optional(),
  note: z.string().trim().max(1_000).optional(),
});
export type BrowserRunInterventionInput = z.infer<
  typeof browserRunInterventionInput
>;

export const browserRunInterventionOut = z.object({
  accepted: z.boolean(),
  action: browserInterventionAction,
});
export type BrowserRunInterventionOut = z.infer<
  typeof browserRunInterventionOut
>;

/** `POST /api/capture/commands/next`: claim one browser agent command or evidence task. */
export const browserAgentCommandClaimInput = z
  .object({
    trackingOrigins: evidenceClaimRequest.shape.trackingOrigins,
    evidence: evidenceClaimRequest.optional(),
    /** Opt in outside the strict evidence request so older Workers still accept the poll. */
    evidenceShipment: z.literal(true).optional(),
    /** This build leaves pictures alone when a command says so. */
    skipImages: z.literal(true).optional(),
    /** This Chrome build can execute read-only Product research commands. */
    productResearch: z.literal(true).optional(),
    /** This Chrome build supports the explicitly requested interactive tab. */
    researchHandoff: z.literal(true).optional(),
    /** Exclusive cursor for this member's last completed public research Run scanned. */
    productResearchCursor: z.uuid().optional(),
  })
  .optional();

export const browserAgentCommandClaimResponse =
  browserAgentCommandClaimOut.extend({
    evidence: browserEvidenceResponse.optional(),
    productResearchCursor: z.uuid().nullable().optional(),
    researchHandoff: productResearchHandoff.optional(),
  });
export type BrowserAgentCommandClaimResponse = z.infer<
  typeof browserAgentCommandClaimResponse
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

export const BILLING_PAGES = 8;
/** What Cubby hands Capture to send back with the next page of a history. It
 * only words the answer and ends the reading. */
const nextPage = z.strictObject({ page: z.int().min(2).max(BILLING_PAGES) });

/** Why Capture could not turn to the page Cubby asked for. */
const billingStop = z.enum([
  "no_button",
  "no_rows",
  "same_rows",
  "address",
  "lost",
]);
export type BillingStop = z.infer<typeof billingStop>;

/** `POST /api/capture/quick-action`: explicit 1-click non-financial household actions. */
export const browserQuickActionInput = z.discriminatedUnion("action", [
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
  /** Fill in the member's charges at this store from its billing history. */
  z.strictObject({
    action: z.literal("fill_charges"),
    url: httpsUrl,
    /** Of the page in view, behind those of the pages read before it. */
    tables: z.array(browserCommandObservation.shape.tables.element).max(60),
    /** Whether Capture can turn to the next page. */
    hasNext: z.boolean().default(false),
    after: nextPage.optional(),
    /** Why the page of `after` was not read. These are all there are. */
    stopped: billingStop.optional(),
  }),
]);
export type BrowserQuickActionInput = z.infer<typeof browserQuickActionInput>;

export const browserQuickActionOut = z.object({
  ok: z.literal(true),
  summary: z.string(),
  /** Missing when nothing was saved. */
  entityUrl: z.string().optional(),
  /** Nothing is saved yet: this Run reads what was sent. */
  runShortcode: runShortcode.optional(),
  /** Turn to the next page and send the action again with this. */
  next: nextPage.optional(),
});
export type BrowserQuickActionOut = z.infer<typeof browserQuickActionOut>;

/** Refusals every capture route can answer with. */
const browserCompanionErrorCode = z.enum([
  "unauthorized",
  "grant_revoked",
  "binding_invalid",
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
