import { z } from "zod";

import {
  RETAILER_INTAKE_RETAILERS,
  isRetailerOrderPage,
  retailerKeys,
  type RetailerIntakeKey,
  type RetailerIntakeDefinition,
} from "./retailer-registry";
import { plainDate } from "./base-entity";
import { extractedStoredValueRefund } from "./purchase-import";
import { vendorAccountShortcode } from "./identifier-fields";

/**
 * The private Chrome extension sends only allowlisted order
 * facts read from an order page the member is viewing: never cookies,
 * credentials, page HTML, screenshots or unrelated browsing. The server binds
 * every submission to a member and a VendorAccount it already verified; a
 * client can never choose a Purchase, Project or Product resolution here.
 */
const RETAILER_INTAKE_VERSION = 1 as const;

/** Retailers whose order pages a client may read. Each starts off per member. */
export const retailerIntakeKey = z.enum(retailerKeys);
export type { RetailerIntakeKey } from "./retailer-registry";
export {
  RETAILER_INTAKE_RETAILERS,
  isRetailerOrderPage,
} from "./retailer-registry";

/** The capture identity: one order of one retailer, whatever client saw it. */
export const retailerIntakeExternalKey = (
  retailer: RetailerIntakeKey,
  orderId: string,
) => `${retailer}:${orderId}`;

/** The hosts a Vendor's recorded website and browser domains name. */
function vendorHosts(vendor: {
  website: string | null;
  browserDomains: readonly string[] | null;
}): string[] {
  return [
    ...(vendor.browserDomains ?? []),
    ...(vendor.website ? [vendor.website] : []),
  ].flatMap((value) => {
    let url: URL;
    try {
      url = new URL(value.includes("://") ? value : `https://${value}`);
    } catch {
      return [];
    }
    return ["http:", "https:"].includes(url.protocol) &&
      !url.username &&
      !url.password
      ? [url.hostname]
      : [];
  });
}

/** Whether `host` is `domain` or one of its subdomains. */
const hostMatchesDomain = (host: string, domain: string) =>
  host === domain || host.endsWith(`.${domain}`);

/** Whether a Vendor's recorded domains name `domain` (or a subdomain of it). */
export function vendorHasDomain(
  vendor: { website: string | null; browserDomains: readonly string[] | null },
  domain: string,
): boolean {
  return vendorHosts(vendor).some((host) => hostMatchesDomain(host, domain));
}

/**
 * Whether a Vendor's recorded domains prove it is this retailer. A Vendor with
 * no recorded domain is never assumed to be one.
 */
export function vendorMatchesRetailer(
  retailer: RetailerIntakeKey,
  vendor: { website: string | null; browserDomains: readonly string[] | null },
): boolean {
  const definition: RetailerIntakeDefinition =
    RETAILER_INTAKE_RETAILERS[retailer];
  return definition.vendorDomains.some((domain) =>
    vendorHasDomain(vendor, domain),
  );
}

const money = z
  .number()
  .finite()
  .refine(
    (value) => Math.abs(Math.round(value * 100) - value * 100) < 1e-6,
    "expected whole cents",
  );

/** Canonical product page; query strings and fragments are never sent. */
const productPageUrl = z
  .url({ protocol: /^https$/u })
  .max(300)
  .refine((value) => {
    const url = URL.parse(value);
    return (
      !!url && /^https:\/\/www\.amazon\.com\/dp\/[A-Z0-9]{10}$/u.test(url.href)
    );
  }, "send the canonical product URL without query or fragment");

const imageUrl = z
  .url({ protocol: /^https$/u })
  .max(1_000)
  .refine((value) => {
    const url = URL.parse(value);
    return (
      !!url &&
      [
        "https://m.media-amazon.com",
        "https://images-na.ssl-images-amazon.com",
      ].includes(url.origin) &&
      url.pathname.startsWith("/images/I/") &&
      value === url.origin + url.pathname
    );
  });

const retailerIntakeLine = z.strictObject({
  title: z.string().trim().min(1).max(500),
  quantity: z.number().positive().max(10_000),
  unit: z.literal("lb").optional(),
  /** The line's printed total (unit price × quantity), in the order currency. */
  amount: money.nullable(),
  productUrl: productPageUrl.optional(),
  imageUrl: imageUrl.optional(),
  seller: z.string().trim().min(1).max(300).optional(),
});

const retailerIntakeCharge = z.strictObject({
  kind: z.enum(["shipping", "tax", "discount", "fee", "tip"]),
  label: z.string().trim().min(1).max(200),
  /** Signed: discounts are negative. */
  amount: money,
});

const retailerIntakeOrder = z
  .strictObject({
    retailer: retailerIntakeKey,
    orderId: z.string().trim().min(1).max(64),
    /** The order details page the facts were read from, without fragment. */
    pageUrl: z.url({ protocol: /^https$/u }).max(1_000),
    orderedAt: plainDate
      .refine(
        (value) => z.iso.date().safeParse(value).success,
        "expected a real calendar day",
      )
      .nullable(),
    currency: z.string().trim().length(3).toUpperCase(),
    grandTotal: money.nullable(),
    giftCardApplied: money.positive().max(1000000).optional(),
    giftCardRefunds: z
      .array(extractedStoredValueRefund)
      .min(1)
      .max(50)
      .optional(),
    lines: z.array(retailerIntakeLine).min(1).max(200),
    charges: z.array(retailerIntakeCharge).max(20).default([]),
    /** Last four digits of the card the order page names, when shown. */
    cardLastFour: z
      .string()
      .regex(/^\d{4}$/u)
      .nullable()
      .default(null),
    /** Extractor build that read the page, for replay and parser triage. */
    extractorVersion: z.string().trim().min(1).max(40),
  })
  .superRefine((order, context) => {
    const definition: RetailerIntakeDefinition =
      RETAILER_INTAKE_RETAILERS[order.retailer];
    if (!definition.orderId.test(order.orderId))
      context.addIssue({
        code: "custom",
        path: ["orderId"],
        message: `Not a ${definition.label} order number.`,
      });
    const page = URL.parse(order.pageUrl);
    // Receipt arithmetic and tender rules run in receipt-validator, both in
    // the Chrome worker and in the server's verifiedReceiptSubmission.
    if (
      !page ||
      !isRetailerOrderPage(order.retailer, order.pageUrl) ||
      order.pageUrl !==
        page.origin + page.pathname + "?orderID=" + order.orderId
    )
      context.addIssue({
        code: "custom",
        path: ["pageUrl"],
        message: `Not a ${definition.label} order details page.`,
      });
  });
export type RetailerIntakeOrder = z.infer<typeof retailerIntakeOrder>;

/**
 * The required Chrome capture grant identifies both member and account.
 */
export const retailerIntakeSubmission = z.strictObject({
  version: z.literal(RETAILER_INTAKE_VERSION),
  client: z.literal("chrome_extension"),
  order: retailerIntakeOrder,
});

const retailerIntakeResult = z.object({
  status: z.enum(["ingested", "replayed"]),
  externalKey: z.string(),
  /** Stored but not conserving (lines vs printed total): it waits for review. */
  extractionStatus: z.enum(["ok", "needs_review"]),
  extractionReason: z.string().nullable(),
  /** The existing preview's reading of the order before this capture. */
  match: z.enum([
    "already_captured",
    "matched_purchase",
    "matched_payment_candidate",
    "new_order",
    "ambiguous",
    "unknown",
  ]),
});
export type RetailerIntakeResult = z.infer<typeof retailerIntakeResult>;

/** Machine-readable refusals a client turns into its own status. */
const retailerIntakeErrorCode = z.enum([
  "unauthorized",
  "grant_revoked",
  "binding_invalid",
  "retailer_mismatch",
  "account_conflict",
  "invalid_payload",
  "payload_too_large",
  "origin_forbidden",
]);
export type RetailerIntakeErrorCode = z.infer<typeof retailerIntakeErrorCode>;

/** What the extension may learn about its own grant. */
const retailerCaptureGrantStatus = z.object({
  status: z.enum(["active", "revoked"]),
  retailer: retailerIntakeKey,
  accountLabel: z.string(),
  lastCaptureAt: z.iso.datetime().nullable(),
  captureCount: z.number().int().nonnegative(),
});
export type RetailerCaptureGrantStatus = z.infer<
  typeof retailerCaptureGrantStatus
>;

/** Member-facing grant management, read from Cubby web settings. */
const retailerCaptureGrantSummary = z.object({
  id: z.uuid(),
  retailer: retailerIntakeKey,
  vendorAccountId: vendorAccountShortcode,
  accountLabel: z.string(),
  createdAt: z.iso.datetime(),
  revokedAt: z.iso.datetime().nullable(),
  lastCaptureAt: z.iso.datetime().nullable(),
  captureCount: z.number().int().nonnegative(),
});
export type RetailerCaptureGrantSummary = z.infer<
  typeof retailerCaptureGrantSummary
>;

export const retailerCaptureSettings = z.object({
  grants: z.array(retailerCaptureGrantSummary),
  eligibleAccounts: z.array(
    z.object({
      retailer: retailerIntakeKey,
      vendorAccountId: vendorAccountShortcode,
      accountLabel: z.string(),
    }),
  ),
});
export type RetailerCaptureSettings = z.infer<typeof retailerCaptureSettings>;

export const createRetailerCaptureGrantInput = z.strictObject({
  retailer: retailerIntakeKey,
  vendorAccountId: vendorAccountShortcode,
});

export const createRetailerCaptureGrantOut = z.object({
  grant: retailerCaptureGrantSummary,
  /** Shown once; the server keeps only its hash. */
  connectionCode: z.string(),
});
export type CreateRetailerCaptureGrantOut = z.infer<
  typeof createRetailerCaptureGrantOut
>;

/**
 * `cubbycap1.<base64url origin>.<token>`: everything the extension needs to
 * reach one Cubby, so the public extension source carries no private origin.
 */
export const CAPTURE_CONNECTION_PREFIX = "cubbycap1";
export const CAPTURE_TOKEN_PATTERN = /^cct_[A-Za-z0-9_-]{43}$/u;
