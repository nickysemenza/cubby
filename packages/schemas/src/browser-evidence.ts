import { z } from "zod";
import { verifiedPageUrl, unsafeLinkWord } from "./values/safe-page-url";

import {
  runShortcode,
  shipmentShortcode,
  vendorAccountShortcode,
} from "./identifier-fields";

export const BROWSER_EVIDENCE_VERSION = 1 as const;
export const BROWSER_EVIDENCE_MAX_PAGE = 20;
export const BROWSER_EVIDENCE_LEASE_MS = 90_000;
export const BROWSER_EVIDENCE_APPROVAL_MS = 14 * 86_400_000;

// Elapsed milliseconds on one device. Never used for deadlines or authority.
const phaseMs = z.number().int().nonnegative().max(300_000);
export const browserCaptureMs = z.object({
  load: phaseMs,
  settle: phaseMs,
  read: phaseMs,
  images: phaseMs,
  // Slowest observed call in each phase. Calls can overlap across images.
  imagePhases: z
    .object({
      fetch: phaseMs.optional(),
      encode: phaseMs.optional(),
      reserve: phaseMs.optional(),
      upload: phaseMs.optional(),
    })
    .optional(),
});
export type BrowserCaptureMs = z.infer<typeof browserCaptureMs>;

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

// Never put a sought order number into a request to the store. A profile
// identifies a history index the member opened and selected in this browser.
const historyUrl = z
  .url()
  .max(512)
  .refine((value) => !/[?#]/u.test(value) && verifiedPageUrl(value) === value);
export const browserHistoryProfile = z.strictObject({
  vendorAccount: vendorAccountShortcode,
  historyUrl,
  accountIdentityDigest: identityDigest,
});
export type BrowserHistoryProfile = z.infer<typeof browserHistoryProfile>;
// The history path can contain private capabilities. Only Chrome knows it.
const historyBinding = z.strictObject({
  origin: z
    .url()
    .refine(
      (value) =>
        URL.parse(value)?.origin === value &&
        verifiedPageUrl(value + "/") === value + "/",
    ),
  key: identityDigest,
});
export type HistoryBinding = z.infer<typeof historyBinding>;
const historyEnrollment = browserHistoryProfile
  .omit({ historyUrl: true })
  .extend({ history: historyBinding });
export const historyOrderNumber = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/u);

const page = z.int().min(1).max(BROWSER_EVIDENCE_MAX_PAGE);
const trackingNumber = z
  .string()
  .regex(/^[A-Z0-9]+$/u)
  .min(12)
  .max(34);
const browserEvidenceCarrier = z.enum(["ups", "usps", "fedex"]);
export type BrowserEvidenceCarrier = z.infer<typeof browserEvidenceCarrier>;

export const orderEvidenceKind = z.literal("missing_order");
const browserEvidenceApproval = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: orderEvidenceKind,
    vendorAccount: vendorAccountShortcode,
    history: historyBinding.optional(),
    accountIdentityDigest: identityDigest,
    orderNumber: historyOrderNumber,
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
    kind: orderEvidenceKind,
    accountIdentityDigest: identityDigest,
    orderNumber: historyOrderNumber,
    page,
    vendorAccount: vendorAccountShortcode.optional(),
    history: historyBinding.optional(),
  }),
  z.strictObject({
    kind: z.literal("carrier_tracking"),
    carrier: browserEvidenceCarrier,
    sourceUrl: z.string().max(512).optional(),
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

export const browserTrackingStatus = z.enum([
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
const receiptPreview = z.strictObject({
  orderNumber: historyOrderNumber,
  currency: z.literal("USD"),
  totalMinor: receiptMinor,
  // Printed magnitudes only. Sign is derived from the charge kind.
  chargesMinor: z
    .strictObject({
      tax: receiptMinor.optional(),
      shipping: receiptMinor.optional(),
      fee: receiptMinor.optional(),
      discount: receiptMinor.optional(),
      tip: receiptMinor.optional(),
    })
    .optional(),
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
      }),
    )
    .min(1)
    .max(20),
});
export type BrowserReceiptPreview = z.infer<typeof receiptPreview>;

export function browserReceiptCharges(receipt: BrowserReceiptPreview) {
  return (["tax", "shipping", "fee", "tip", "discount"] as const).flatMap(
    (kind) => {
      const magnitude = receipt.chargesMinor?.[kind];
      if (!magnitude) return [];
      const amount = (kind === "discount" ? -magnitude : magnitude) / 100;
      return [
        { kind, label: kind.charAt(0).toUpperCase() + kind.slice(1), amount },
      ];
    },
  );
}

export const browserEvidenceRefusal = z.enum([
  "permission",
  "identity",
  "redirect",
  "challenge",
  "unavailable",
  "timeout",
]);

// Candidate identifiers only. The claim supplies the required number and
// origin. Include international postal IDs regardless of issuing country so
// a second parcel cannot disappear when Chrome isolates a history table.
export const parcelIdentifierSource =
  /(?:1[ \t-]*Z(?:[ \t-]*[A-Z0-9]){16}|[A-Z][ \t-]*[A-Z](?:[ \t-]*[0-9]){9}(?:[ \t-]*[A-Z]){2}|[0-9](?:[ \t-]*[0-9]){11,33})/iu
    .source;

/** Check both sides of the bridge before transmitting any page text. */
export function singleParcelExcerpt(text: string, number: string) {
  const identifiers = Array.from(
    text.matchAll(new RegExp(`\\b${parcelIdentifierSource}\\b`, "giu")),
    ([printed]) => printed.replace(/[ \t-]/gu, "").toUpperCase(),
  );
  return identifiers.length > 0 && identifiers.every((id) => id === number);
}

export type ParcelReviewAnswer = {
  numberQuote: string;
  statusQuote: string;
  status: BrowserTrackingStatus | null;
};

export function verifiedParcelStatus(
  result: { trackingNumber: string; excerpt: string },
  answer: ParcelReviewAnswer | null | undefined,
): BrowserTrackingStatus | null {
  if (
    !answer?.status ||
    !answer.numberQuote.trim() ||
    !answer.statusQuote.trim() ||
    answer.numberQuote.replace(/[\s-]/gu, "").toUpperCase() !==
      result.trackingNumber ||
    !result.excerpt.includes(answer.numberQuote) ||
    !result.excerpt.includes(answer.statusQuote)
  )
    return null;
  if (answer.status !== "delivered") return answer.status;

  // A clipped quote can turn “not delivered” into a terminal milestone.
  // Check the printed context, including text the model left out.
  const quote = answer.statusQuote.trim();
  const start = result.excerpt.indexOf(quote);
  if (start !== result.excerpt.lastIndexOf(quote)) return null;
  // innerText separates table cells with tabs. Only accept the entire
  // delivery cell, never a clipped prediction within it.
  const text = result.excerpt.replace(/\t/gu, "\n");
  // Older clients can include a whole progress indicator. A bare future
  // step beside other milestones cannot establish delivery.
  const otherStep =
    /^(?:on the way|in transit|out for delivery|label created|shipped|not|not yet)[.!]?$/iu;
  if (text.split("\n").some((part) => otherStep.test(part.trim()))) return null;
  const end = text.indexOf("\n", start);
  const line = text
    .slice(text.lastIndexOf("\n", start) + 1, end < 0 ? undefined : end)
    .trim();
  // Older clients flatten the number and status onto one line.
  const statement = line.startsWith(answer.numberQuote)
    ? line.slice(answer.numberQuote.length).trim()
    : line;
  const delivered =
    /^(?:(?:(?:carrier|current|delivery|tracking|shipment) )?status\s*:?\s+)?(?:(?:package|shipment) )?(?:has been )?delivered[.!]?$/iu;
  return delivered.test(statement) && delivered.test(quote)
    ? answer.status
    : null;
}

const browserEvidenceResult = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("parcel_page"),
    finalUrl: z.url().max(512),
    trackingNumber,
    excerpt: z.string().trim().min(1).max(6000),
  }),
  z.strictObject({
    kind: orderEvidenceKind,
    finalUrl: z.url().max(512),
    accountIdentityDigest: identityDigest,
    orderFound: z.boolean(),
    hasNextPage: z.boolean(),
    nextPage: page.optional(),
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
    reason: browserEvidenceRefusal,
  }),
]);
export type BrowserEvidenceResult = z.infer<typeof browserEvidenceResult>;

const protocol = z.literal(BROWSER_EVIDENCE_VERSION);
// The previous protocol named each digest field after its local storage key.
// Only these historical fields can read an old grant.
const previousProfileFields = {
  amazonProfile: identityDigest.optional(),
  ebayProfile: identityDigest.optional(),
};
export const previousProfileSites = Object.keys(previousProfileFields).map(
  (field) =>
    field.slice(0, -"Profile".length) as NonNullable<
      ReturnType<typeof browserEvidenceOrderRetailer>
    >,
);
export const evidenceClaimRequest = z.strictObject({
  action: z.literal("claim"),
  version: protocol,
  /** Lease previously approved work only. Discovery has its own cadence. */
  pendingOnly: z.literal(true).optional(),
  parcelLinks: z.union([z.literal(true), z.literal("paths")]).optional(),
  histories: z.array(historyEnrollment).max(20).optional(),
  /** An explicit check may only lease work for this exact enrollment. */
  checkHistory: historyEnrollment
    .extend({ resume: runShortcode.optional() })
    .optional(),
  ...previousProfileFields,
  carriers: z.array(browserEvidenceCarrier).max(3).optional(),
  resumeParcel: runShortcode.optional(),
});
export const browserEvidenceRequest = z.discriminatedUnion("action", [
  evidenceClaimRequest,
  z.strictObject({
    action: z.literal("check"),
    version: protocol,
    run: runShortcode,
    lease: z.uuid(),
  }),
  z.strictObject({
    action: z.literal("report"),
    version: protocol,
    run: runShortcode,
    lease: z.uuid(),
    profilePaused: z.literal(true).optional(),
    result: browserEvidenceResult,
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
    kind: orderEvidenceKind,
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
    busy: z.literal(true).optional(),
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
    verifiedStatus: browserTrackingStatus.nullable().optional(),
    retryAfter: z.iso.datetime().optional(),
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
  parcelReview: z.literal(true).optional(),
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

// These grant keys use the existing Parcel carrier codes for display.
export { parcelCarrierName } from "./parcel";

export const browserCarrierOrigins = {
  ups: "https://www.ups.com",
  usps: "https://tools.usps.com",
  fedex: "https://www.fedex.com",
} as const;

// A source may select a tracking page within a grant, never grant its own
// host. Accept only a tracking route and one literal parcel identifier.
// Do not strip unknown parameters from a signed or wrapped reference.
export function parcelSourceDestination(
  carrier: BrowserEvidenceCarrier,
  number: string,
  raw: string,
  allowPath = true,
): URL | null {
  const canonical = canonicalParcelDestination(carrier, number);
  if (!canonical || raw === canonical.href) return canonical;
  const url = URL.parse(raw);
  if (
    !url ||
    url.protocol !== "https:" ||
    url.origin !== canonical.origin ||
    raw !== url.href ||
    url.username ||
    url.password ||
    url.hash ||
    raw.includes("#") ||
    !trackingNumber.safeParse(number).success ||
    unsafeLinkWord(url.pathname) ||
    unsafeLinkWord(number)
  )
    return null;
  // A parcel path has no query, action or other identifiers.
  if (
    allowPath &&
    url.pathname === "/tracking/" + number &&
    verifiedPageUrl(raw) === raw &&
    !raw.includes("?")
  )
    return url;
  if (
    !/^\/(?:track|tracking)\/?$/iu.test(url.pathname) &&
    url.pathname.toLowerCase().replace(/\/$/u, "") !== "/" + carrier + "track"
  )
    return null;
  const key = url.search.slice(1).split("=")[0];
  if (
    !key ||
    !/^(?:track(?:ing)?|trk)?_?(?:id|num|number|nbr|code)$/iu.test(key) ||
    url.search !== "?" + key + "=" + number
  )
    return null;
  return url;
}

export function browserEvidenceDestination(
  target: BrowserEvidenceTarget,
): URL | null {
  if (target.kind === "missing_order") {
    if (!page.safeParse(target.page).success) return null;
    // The destination exposes only the origin. Chrome
    // matches the local binding and exact observed route before navigation.
    if (target.history)
      return target.vendorAccount &&
        historyBinding.safeParse(target.history).success
        ? new URL(target.history.origin)
        : null;
    if (target.vendorAccount) return null;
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

  const { carrier, trackingNumber: number, sourceUrl } = target;
  return sourceUrl === undefined
    ? canonicalParcelDestination(carrier, number)
    : parcelSourceDestination(carrier, number, sourceUrl);
}

function canonicalParcelDestination(
  carrier: BrowserEvidenceCarrier,
  number: string,
) {
  const base = browserCarrierOrigins[carrier];
  switch (carrier) {
    case "ups":
      return /^1Z[A-Z0-9]{16}$/u.test(number)
        ? new URL(`${base}/track?tracknum=${number}`)
        : null;
    case "usps":
      // The suffix identifies the issuer. An inbound parcel can have
      // another country's suffix even when this carrier handles delivery.
      return /^(?:9\d{19,21}|[A-Z]{2}\d{9}[A-Z]{2})$/u.test(number)
        ? new URL(`${base}/go/TrackConfirmAction?tLabels=${number}`)
        : null;
    case "fedex":
      return /^(?:\d{12}|\d{15}|\d{20}|\d{22})$/u.test(number)
        ? new URL(`${base}/fedextrack/?trknbr=${number}`)
        : null;
  }
}

/** The URL authorizes the carrier origin only. Parcel identity comes from
 * the visible document and is checked again against the claim on report.
 * Order history still binds pagination and account scope to the exact URL. */
export function browserEvidenceUrlMatches(
  target: BrowserEvidenceTarget,
  candidate: string,
): boolean {
  const expected = browserEvidenceDestination(target);
  const landed = URL.parse(candidate);
  if (
    !expected ||
    !landed ||
    landed.username ||
    landed.password ||
    expected.origin !== landed.origin ||
    landed.protocol !== "https:"
  )
    return false;
  if (target.kind === "carrier_tracking") return true;
  if (landed.hash) return false;
  if (target.history) return landed.href === expected.href;
  // The signed-in navigation link opens the same first page with a menu
  // attribution parameter. Never accept a search, filter or another page.
  if (
    expected.hostname === "www.amazon.com" &&
    landed.pathname === "/gp/css/order-history"
  ) {
    return !landed.search || /^\?ref_=[a-z0-9_-]{1,64}$/iu.test(landed.search);
  }
  if (expected.pathname !== landed.pathname) return false;
  landed.searchParams.sort();
  expected.searchParams.sort();
  return landed.search === expected.search;
}
