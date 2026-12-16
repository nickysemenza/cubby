import { z } from "zod";

import {
  runShortcode,
  shipmentShortcode,
  vendorAccountShortcode,
} from "./identifier-fields";

export const BROWSER_EVIDENCE_VERSION = 1 as const;
export const BROWSER_EVIDENCE_MAX_PAGE = 20;
export const BROWSER_EVIDENCE_LEASE_MS = 90_000;
export const BROWSER_EVIDENCE_APPROVAL_MS = 14 * 86_400_000;

const identityDigest = z.string().regex(/^[a-f0-9]{64}$/u);
const ebayOrderNumber = /^\d{2}-\d{5}-\d{5}$/u;
const amazonOrderNumber = /^\d{3}-\d{7}-\d{7}$/u;

export function browserEvidenceOrderRetailer(
  orderNumber: string,
): "ebay" | "amazon" | null {
  if (ebayOrderNumber.test(orderNumber)) return "ebay";
  if (amazonOrderNumber.test(orderNumber)) return "amazon";
  return null;
}

const orderNumber = z
  .string()
  .refine((value) => browserEvidenceOrderRetailer(value) !== null);
const page = z.int().min(1).max(BROWSER_EVIDENCE_MAX_PAGE);
const trackingNumber = z
  .string()
  .regex(/^[A-Z0-9]+$/u)
  .min(12)
  .max(34);
const browserEvidenceCarrier = z.enum(["ups", "usps", "fedex"]);
export type BrowserEvidenceCarrier = z.infer<typeof browserEvidenceCarrier>;

const browserEvidenceApproval = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("missing_order"),
    vendorAccount: vendorAccountShortcode,
    accountIdentityDigest: identityDigest,
    orderNumber,
  }),
  z.strictObject({
    kind: z.literal("carrier_tracking"),
    shipment: shipmentShortcode,
    carrier: browserEvidenceCarrier,
  }),
]);
export type BrowserEvidenceApproval = z.infer<typeof browserEvidenceApproval>;

const browserEvidenceTarget = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("missing_order"),
    accountIdentityDigest: identityDigest,
    orderNumber,
    page,
  }),
  z.strictObject({
    kind: z.literal("carrier_tracking"),
    carrier: browserEvidenceCarrier,
    trackingNumber,
  }),
]);
export type BrowserEvidenceTarget = z.infer<typeof browserEvidenceTarget>;

const browserEvidenceClaim = z.strictObject({
  automatic: z.literal(true).optional(),
  run: runShortcode,
  lease: z.uuid(),
  expiresAt: z.iso.datetime(),
  target: browserEvidenceTarget,
});
export type BrowserEvidenceClaim = z.infer<typeof browserEvidenceClaim>;

const browserTrackingStatus = z.enum([
  "label_created",
  "in_transit",
  "out_for_delivery",
  "delivered",
  "exception",
]);
export type BrowserTrackingStatus = z.infer<typeof browserTrackingStatus>;

// Only the matching order's printed fields. Never a page bundle, payment
// details, account names, URLs or another order on the same history page.
const receiptMinor = z.int().min(1).max(99_999_999);
export const receiptPreview = z.strictObject({
  orderNumber,
  currency: z.literal("USD"),
  totalMinor: receiptMinor,
  taxMinor: z.int().min(0).max(99_999_999).optional(),
  lines: z
    .array(
      z.strictObject({
        title: z
          .string()
          .trim()
          .min(1)
          .max(160)
          .regex(/^[^\p{Cc}\p{Cf}]+$/u),
        quantity: z.int().min(1).max(999),
        unitMinor: receiptMinor,
        asin: z
          .string()
          .regex(/^[A-Z0-9]{10}$/)
          .optional(),
      }),
    )
    .min(1)
    .max(20),
});
export type BrowserReceiptPreview = z.infer<typeof receiptPreview>;

const orderDetailEvidence = z.strictObject({
  date: z.string().regex(/^[A-Za-z]{3,9} \d{1,2}, \d{4}$/u),
  orderNumber: z.string().regex(amazonOrderNumber),
  status: z
    .array(
      z
        .string()
        .regex(
          /^(?:delivered|arriving|shipped|pending|canceled|returned|refunded)$/iu,
        ),
    )
    .min(1)
    .max(20),
  summary: z
    .array(
      z
        .string()
        .max(110)
        .regex(
          /^(?:item\(s\) subtotal|shipping & handling|total before tax|estimated tax to be collected|grand total|discount|promotion|gift card|refund|credit|fee)\s*:?\s*[-+$\d,. ]+$/iu,
        ),
    )
    .min(1)
    .max(16),
  items: z
    .array(
      z.strictObject({
        asin: z.string().regex(/^[A-Z0-9]{10}$/u),
        price: z
          .string()
          .max(16)
          .regex(/^\$[\d,]+\.\d\d$/u),
        quantity: z.string().regex(/^(?:\d{1,3})?$/u),
      }),
    )
    .min(1)
    .max(20),
});
export type OrderDetailEvidence = z.infer<typeof orderDetailEvidence>;
const browserEvidenceResult = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("missing_order"),
    finalUrl: z.url().max(512),
    accountIdentityDigest: identityDigest,
    orderFound: z.boolean(),
    hasNextPage: z.boolean(),
    receipt: receiptPreview.optional(),
  }),
  z.strictObject({
    kind: z.literal("carrier_tracking"),
    finalUrl: z.url().max(512),
    trackingNumber,
    status: browserTrackingStatus,
  }),
  z.strictObject({
    kind: z.literal("refused"),
    reason: z.enum([
      "permission",
      "identity",
      "redirect",
      "challenge",
      "unavailable",
      "timeout",
    ]),
  }),
]);
export type BrowserEvidenceResult = z.infer<typeof browserEvidenceResult>;

const protocol = z.literal(BROWSER_EVIDENCE_VERSION);
export const evidenceClaimRequest = z.strictObject({
  action: z.literal("claim"),
  version: protocol,
  amazonProfile: identityDigest.optional(),
  ebayProfile: identityDigest.optional(),
  carriers: z.array(browserEvidenceCarrier).max(3).optional(),
});
export const browserEvidenceRequest = z.discriminatedUnion("action", [
  evidenceClaimRequest,
  z.strictObject({
    action: z.literal("check"),
    version: protocol,
    detailTarget: z
      .strictObject({ orderNumber, accountIdentityDigest: identityDigest })
      .optional(),
    run: runShortcode,
    lease: z.uuid(),
  }),
  z.strictObject({
    action: z.literal("report"),
    version: protocol,
    run: runShortcode,
    lease: z.uuid(),
    result: browserEvidenceResult,
    detail: orderDetailEvidence.optional(),
  }),
  z.strictObject({
    action: z.literal("approve"),
    version: protocol,
    approval: browserEvidenceApproval,
  }),
  z.strictObject({
    action: z.literal("cancel"),
    version: protocol,
    run: runShortcode,
  }),
  z.strictObject({
    action: z.literal("pause"),
    version: protocol,
    run: runShortcode,
    paused: z.boolean(),
  }),
  z.strictObject({
    action: z.literal("preview"),
    version: protocol,
    run: runShortcode,
  }),
]);
export type BrowserEvidenceRequest = z.infer<typeof browserEvidenceRequest>;

const retainedResult = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("missing_order"),
    orderFound: z.boolean(),
    pagesRead: page,
    receipt: receiptPreview.optional(),
  }),
  z.strictObject({
    kind: z.literal("carrier_tracking"),
    status: browserTrackingStatus,
  }),
  z.strictObject({ kind: z.literal("refused"), reason: z.string().max(40) }),
]);

export const browserEvidenceResponse = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("claim"),
    version: protocol,
    claim: browserEvidenceClaim.nullable(),
  }),
  z.strictObject({
    action: z.literal("check"),
    version: protocol,
    accepted: z.boolean(),
  }),
  z.strictObject({
    action: z.literal("report"),
    version: protocol,
    accepted: z.boolean(),
    receipt: receiptPreview.optional(),
  }),
  z.strictObject({
    action: z.literal("approve"),
    version: protocol,
    run: runShortcode.nullable(),
    state: z.enum(["waiting", "already_covered", "unavailable"]),
  }),
  z.strictObject({
    action: z.literal("cancel"),
    version: protocol,
    accepted: z.boolean(),
  }),
  z.strictObject({
    action: z.literal("pause"),
    version: protocol,
    accepted: z.boolean(),
  }),
  z.strictObject({
    action: z.literal("preview"),
    version: protocol,
    preview: z
      .object({
        kind: z.enum(["missing_order", "carrier_tracking"]),
        state: z.enum([
          "waiting",
          "paused",
          "expired",
          "finished",
          "cancelled",
          "refused",
        ]),
        result: retainedResult.nullable(),
      })
      .nullable(),
  }),
]);
export type BrowserEvidenceResponse = z.infer<typeof browserEvidenceResponse>;

/** Durable owner-approved scope, current lease and compact evidence preview. */
export const browserEvidenceRunInput = z.strictObject({
  kind: z.literal("browser_evidence"),
  version: protocol,
  grantId: z.uuid(),
  automatic: z.literal(true).optional(),
  approval: browserEvidenceApproval,
  /** Fingerprint of the current source binding (record and tracking identity or retailer account). */
  binding: identityDigest,
  approvedUntil: z.iso.datetime(),
  nextPage: page,
  attempts: z.int().min(0).max(3),
  leaseUntil: z.iso.datetime().nullable(),
  retryAfter: z.iso.datetime().nullable(),
  result: retainedResult.nullable(),
});
export type BrowserEvidenceRunInput = z.infer<typeof browserEvidenceRunInput>;

export function browserEvidenceDestination(
  target: BrowserEvidenceTarget,
): URL | null {
  if (target.kind === "missing_order") {
    if (!page.safeParse(target.page).success) return null;
    const retailer = browserEvidenceOrderRetailer(target.orderNumber);
    if (retailer === "amazon") {
      if (target.page !== 1) return null;
      // Never disclose an expected order number to the current browser account.
      return new URL("https://www.amazon.com/your-orders/orders");
    }
    if (retailer !== "ebay") return null;
    const url = new URL("https://www.ebay.com/mye/myebay/purchase");
    url.search = new URLSearchParams({
      filter: "year_filter:ALL_YEARS",
      page: String(target.page),
      moduleId: "122164",
      pg: "purchase",
      mp: "purchase-module-v2",
      type: "v2",
    }).toString();
    return url;
  }

  const number = target.trackingNumber;
  switch (target.carrier) {
    case "ups":
      return /^1Z[A-Z0-9]{16}$/u.test(number)
        ? new URL(`https://www.ups.com/track?tracknum=${number}`)
        : null;
    case "usps":
      return /^(?:9\d{19,21}|[A-Z]{2}\d{9}US)$/u.test(number)
        ? new URL(
            `https://tools.usps.com/go/TrackConfirmAction?tLabels=${number}`,
          )
        : null;
    case "fedex":
      return /^(?:\d{12}|\d{15}|\d{20}|\d{22})$/u.test(number)
        ? new URL(`https://www.fedex.com/fedextrack/?trknbr=${number}`)
        : null;
  }
}

/** Exact route and identifier. Reject credentials, fragments and extra or repeated keys. */
export function browserEvidenceUrlMatches(
  target: BrowserEvidenceTarget,
  candidate: string,
): boolean {
  const expected = browserEvidenceDestination(target);
  const landed = URL.parse(candidate);
  if (!expected || !landed || landed.username || landed.password || landed.hash)
    return false;
  if (
    expected.origin !== landed.origin ||
    expected.pathname !== landed.pathname
  )
    return false;
  landed.searchParams.sort();
  expected.searchParams.sort();
  return landed.search === expected.search;
}
