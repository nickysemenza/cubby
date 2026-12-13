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
// Domains
// ---------------------------------------------------------------------------

/**
 * Hosts the companion never reads, whatever a member approves: banks and
 * brokerages, webmail, workplace tools and patient portals. A member's own
 * `deniedDomains` extend this list; nothing removes an entry.
 */
export const BROWSER_COMPANION_BUILT_IN_DENIED_DOMAINS = [
  // Banks, cards, brokerages and payment apps.
  "americanexpress.com",
  "ally.com",
  "bankofamerica.com",
  "capitalone.com",
  "chase.com",
  "citi.com",
  "discover.com",
  "fidelity.com",
  "paypal.com",
  "robinhood.com",
  "schwab.com",
  "sofi.com",
  "usbank.com",
  "vanguard.com",
  "venmo.com",
  "wellsfargo.com",
  // Mail and identity providers.
  "accounts.google.com",
  "mail.google.com",
  "fastmail.com",
  "icloud.com",
  "login.microsoftonline.com",
  "mail.yahoo.com",
  "outlook.live.com",
  "outlook.office.com",
  "proton.me",
  // Workplace tools.
  "atlassian.net",
  "okta.com",
  "slack.com",
  "workday.com",
  "zoom.us",
  // Patient portals and labs.
  "labcorp.com",
  "mychart.com",
  "kp.org",
  "questdiagnostics.com",
  "zocdoc.com",
  // Government accounts.
  "irs.gov",
  "ssa.gov",
] as const;

const DOMAIN_PATTERN =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/u;

/**
 * A registrable host spelled one way: lowercase, no scheme, port, path or
 * leading `www.`. A URL or bare host both work; anything else is null.
 */
export function normalizeBrowserDomain(value: string): string | null {
  const trimmed = value.trim().toLowerCase();
  if (!trimmed) return null;
  let host: string;
  try {
    const url = new URL(
      trimmed.includes("://") ? trimmed : `https://${trimmed}`,
    );
    if (url.username || url.password) return null;
    host = url.hostname;
  } catch {
    return null;
  }
  host = host.replace(/^www\./u, "").replace(/\.$/u, "");
  return DOMAIN_PATTERN.test(host) ? host : null;
}

/** Whether `host` is `domain` or one of its subdomains. */
export const browserHostMatchesDomain = (host: string, domain: string) =>
  host === domain || host.endsWith(`.${domain}`);

/** Whether a page host falls under any denied domain. */
export function isDeniedBrowserHost(
  host: string,
  deniedDomains: readonly string[],
): boolean {
  const normalized = normalizeBrowserDomain(host);
  if (!normalized) return true;
  return deniedDomains.some((domain) =>
    browserHostMatchesDomain(normalized, domain),
  );
}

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
  approvedDomains: ["amazon.com", "wholefoodsmarket.com"],
  deniedDomains: [],
};

/** `PUT /api/capture/settings`: any subset; omitted fields keep their value. */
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
const browserCompanionGrantSummary = z.object({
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
});
export type BrowserCompanionGrantSummary = z.infer<
  typeof browserCompanionGrantSummary
>;

export const createBrowserCompanionGrantInput = z.strictObject({
  deviceLabel: z.string().trim().min(1).max(80),
});

export const createBrowserCompanionGrantOut = z.object({
  grant: browserCompanionGrantSummary,
  /** Shown once; the server keeps only the token's hash. */
  connectionCode: z.string(),
});
export type CreateBrowserCompanionGrantOut = z.infer<
  typeof createBrowserCompanionGrantOut
>;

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
  });
export type BrowserPolicyResolution = z.infer<typeof browserPolicyResolution>;

const browserCaptureHealth = z.object({
  lastCaptureAt: z.iso.datetime().nullable(),
  needsHumanCount: z.int().nonnegative(),
  /** Whether a live connected browser holds a host permission for the vendor. */
  chromePermissionHealthy: z.boolean(),
});

const vendorAccountBrowserPolicy = z.object({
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
});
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
  "other",
]);
export type BrowserTaskFailureReason = z.infer<typeof browserTaskFailureReason>;

/** One deduplicated sign-in handoff: at most one per VendorAccount. */
const browserHandoff = z.object({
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
});
export type BrowserHandoff = z.infer<typeof browserHandoff>;

export const browserHandoffsOut = z.object({
  handoffs: z.array(browserHandoff),
});
export type BrowserHandoffsOut = z.infer<typeof browserHandoffsOut>;

export const resumeBrowserHandoffOut = z.object({
  resumed: z.boolean(),
});

/**
 * `POST /api/capture/held-receipts/:observationId/release`: a member releases
 * a clipped receipt the Browser Companion held for review. Only this books
 * it; nothing else (bank matching, later captures) settles a held receipt.
 */
export const releaseHeldReceiptOut = z.object({
  released: z.literal(true),
  purchaseShortcode: purchaseShortcode.nullable(),
});
export type ReleaseHeldReceiptOut = z.infer<typeof releaseHeldReceiptOut>;

// ---------------------------------------------------------------------------
// Settings overview (Cubby web, Mac app)
// ---------------------------------------------------------------------------

/** `GET /api/capture/grants`: everything the settings screen shows. */
export const browserCompanionOverview = z.object({
  settings: browserCompanionSettings,
  builtInDeniedDomains: z.array(z.string()),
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

/** `POST /api/capture/clip`: a sanitized compact page bundle and its target. */
export const browserClipInput = z.strictObject({
  destination: browserClipDestination,
  pageUrl: httpsUrl,
  canonicalUrl: httpsUrl.optional(),
  title: z.string().trim().min(1).max(500),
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
  /** Add the page's domain to the member's approved domains. */
  approveDomain: z.boolean().optional(),
});
export type BrowserClipInput = z.infer<typeof browserClipInput>;

/** How far an order has converged in Cubby. */
export const browserOrderStage = z.enum([
  "captured",
  "itemized",
  "settled",
  "needs_review",
]);
export type BrowserOrderStage = z.infer<typeof browserOrderStage>;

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

export const browserClipOut = z.object({
  destination: browserClipDestination.exclude(["auto"]),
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
});
export type BrowserClipOut = z.infer<typeof browserClipOut>;

// ---------------------------------------------------------------------------
// Live Cubby memory
// ---------------------------------------------------------------------------

const browserProductIdentifier = z.strictObject({
  kind: z.enum(["asin", "gtin", "upc", "ean", "isbn", "mpn", "sku"]),
  value: z.string().trim().min(1).max(64),
});

/** `POST /api/capture/context`: called on popup open, never while browsing. */
export const browserContextInput = z.strictObject({
  url: httpsUrl,
  orderId: z.string().trim().min(1).max(64).optional(),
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
    })
    .nullable(),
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
  recentProjects: z.array(pickerTarget),
  recentProducts: z.array(pickerTarget),
  domainApproved: z.boolean(),
  vendorAccount: vendorAccountBrowserPolicy.nullable(),
});
export type BrowserContextOut = z.infer<typeof browserContextOut>;

// ---------------------------------------------------------------------------
// Stateless order-list backfill
// ---------------------------------------------------------------------------

/** `POST /api/capture/missing-orders`: the submitted list is never stored. */
export const browserMissingOrdersInput = z.strictObject({
  vendorDomain: z.string().trim().min(1).max(300),
  orderIds: z.array(z.string().trim().min(1).max(64)).min(1).max(100),
});
export type BrowserMissingOrdersInput = z.infer<
  typeof browserMissingOrdersInput
>;

export const browserMissingOrdersOut = z.object({
  missingOrders: z.array(
    z.object({
      orderId: z.string(),
      detailUrl: httpsUrl,
      reason: z.enum(["not_captured", "not_itemized"]),
    }),
  ),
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
  /** A URL Cubby constructed from a verified rule; open it read-only. */
  url: httpsUrl,
  targetShortcode: z.string(),
  vendorAccountId: vendorAccountShortcode.nullable(),
  claimExpiresAt: z.iso.datetime(),
});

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
