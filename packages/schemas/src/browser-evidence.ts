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

export const httpsOrigin = z
  .url({ protocol: /^https$/u })
  .max(256)
  .refine(
    (value) =>
      URL.parse(value)?.origin === value &&
      verifiedPageUrl(value + "/") === value + "/",
  );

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
  origin: httpsOrigin,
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
const carrierCode = z
  .string()
  .trim()
  .min(1)
  .max(40)
  .regex(/^[a-z0-9][a-z0-9_-]*$/iu);

function safeDecodedUrlPart(part: string): boolean {
  let current = part;
  for (let pass = 0; pass < 3; pass += 1) {
    if (
      unsafeLinkWord(current) ||
      current.includes("://") ||
      current.includes("@")
    )
      return false;
    try {
      const decoded = decodeURIComponent(current);
      if (decoded === current) break;
      current = decoded;
    } catch {
      return false;
    }
  }
  return true;
}

function validTrackingDestinationUrl(value: string): URL | null {
  if (value.length > 512 || value.includes("#")) return null;
  const parsed = URL.parse(value);
  if (
    !parsed ||
    parsed.protocol !== "https:" ||
    parsed.href !== value ||
    parsed.username ||
    parsed.password ||
    parsed.hash ||
    verifiedPageUrl(parsed.origin + "/") !== parsed.origin + "/" ||
    !safeDecodedUrlPart(parsed.pathname)
  )
    return null;
  for (const [key, param] of parsed.searchParams) {
    if (!safeDecodedUrlPart(key) || !safeDecodedUrlPart(param)) return null;
  }
  return parsed;
}

const trackingDestinationUrl = z
  .url({ protocol: /^https$/u })
  .max(512)
  .refine((value) => validTrackingDestinationUrl(value) !== null);

const orderEvidenceKind = z.literal("missing_order");
const browserEvidenceApproval = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: orderEvidenceKind,
    vendorAccount: vendorAccountShortcode,
    // Optional only so historical Run rows remain parseable.
    history: historyBinding.optional(),
    accountIdentityDigest: identityDigest,
    orderNumber: historyOrderNumber,
  }),
  z.strictObject({
    kind: z.literal("carrier_tracking"),
    shipment: shipmentShortcode,
    origin: httpsOrigin.optional(),
    // Optional only so historical Run rows remain parseable.
    carrier: carrierCode.optional(),
  }),
]);
export type BrowserEvidenceApproval = z.infer<typeof browserEvidenceApproval>;

const browserEvidenceTarget = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: orderEvidenceKind,
    accountIdentityDigest: identityDigest,
    orderNumber: historyOrderNumber,
    page,
    vendorAccount: vendorAccountShortcode,
    history: historyBinding,
  }),
  z.strictObject({
    kind: z.literal("carrier_tracking"),
    destinationUrl: trackingDestinationUrl.optional(),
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
  /** Granted tracking site origins (exact HTTPS origins). */
  trackingOrigins: z.array(httpsOrigin).max(20).optional(),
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
]);
export type BrowserEvidenceRequest = z.infer<typeof browserEvidenceRequest>;

const retainedResult = z.discriminatedUnion("kind", [
  z.object({
    kind: orderEvidenceKind,
    orderFound: z.boolean(),
    pagesRead: page,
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
]);
export type BrowserEvidenceResponse = z.infer<typeof browserEvidenceResponse>;

/** The history check that let Cubby start a repair by itself. The binding
 * ties it to one purchase, account, login and history. */
export const repairAdmission = z.strictObject({
  vendorAccount: vendorAccountShortcode,
  /** The login a history check found the order in. Without one, the order page
   * has to show whose login it is. */
  accountIdentityDigest: identityDigest.optional(),
  history: historyBinding.optional(),
  orderNumber: historyOrderNumber,
  binding: identityDigest,
});
export type RepairAdmission = z.infer<typeof repairAdmission>;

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
  /** The store last asked for a sign-in or a check, whatever came after. */
  challengedAt: z.iso.datetime().optional(),
  /** The browser last had another person's login, whatever came after. */
  otherLoginAt: z.iso.datetime().optional(),
  result: retainedResult.nullable(),
});
export type BrowserEvidenceRunInput = z.infer<typeof browserEvidenceRunInput>;

const TRACKING_PLACEHOLDER = "{trackingNumber}";
const SAMPLE_TRACKING_NUMBER = "999999999999";

/**
 * Expand a Vendor's `trackingUrlTemplate` for one validated tracking number.
 * Templates are data on the carrier Vendor (e.g.
 * `https://carrier.example/track?id={trackingNumber}`), never hardcoded here.
 */
export function expandTrackingUrlTemplate(
  template: string | null | undefined,
  number: string,
): URL | null {
  if (!template) return null;
  const trimmed = template.trim();
  const first = trimmed.indexOf(TRACKING_PLACEHOLDER);
  if (
    first < 0 ||
    first !== trimmed.lastIndexOf(TRACKING_PLACEHOLDER) ||
    !trackingNumber.safeParse(number).success ||
    unsafeLinkWord(number)
  )
    return null;
  const expanded =
    trimmed.slice(0, first) +
    number +
    trimmed.slice(first + TRACKING_PLACEHOLDER.length);
  if (expanded.includes("{") || expanded.includes("}")) return null;
  const parsed = validTrackingDestinationUrl(expanded);
  if (!parsed || first < parsed.origin.length) return null;
  return parsed;
}

/** Extract the exact HTTPS origin of a valid `trackingUrlTemplate`, or null. */
export function trackingTemplateOrigin(
  template: string | null | undefined,
): string | null {
  return (
    expandTrackingUrlTemplate(template, SAMPLE_TRACKING_NUMBER)?.origin ?? null
  );
}

// A source may select a tracking page within a grant, never grant its own
// host. Accept only a tracking route and one literal parcel identifier.
// Do not strip unknown parameters from a signed or wrapped reference.
export function parcelSourceDestination(
  destinationUrl: string,
  number: string,
  raw: string,
  allowPath = true,
): URL | null {
  const canonical = URL.parse(destinationUrl);
  if (!canonical || !trackingDestinationUrl.safeParse(destinationUrl).success)
    return null;
  if (raw === canonical.href) return canonical;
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
  const normalizedPath = url.pathname.toLowerCase().replace(/\/$/u, "");
  const canonicalPath = canonical.pathname.toLowerCase().replace(/\/$/u, "");
  if (
    !/^\/(?:track|tracking)$/iu.test(normalizedPath) &&
    normalizedPath !== canonicalPath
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
    // The destination exposes only the origin. Chrome matches the local
    // binding and exact observed route before navigation.
    return historyBinding.safeParse(target.history).success
      ? new URL(target.history.origin)
      : null;
  }

  const { destinationUrl, trackingNumber: number, sourceUrl } = target;
  if (!destinationUrl) return null;
  return sourceUrl === undefined
    ? trackingDestinationUrl.safeParse(destinationUrl).success
      ? new URL(destinationUrl)
      : null
    : parcelSourceDestination(destinationUrl, number, sourceUrl);
}

/** The URL authorizes the carrier origin only. Parcel identity comes from
 * the visible document and is checked again against the claim on report.
 * Order history still binds pagination and account scope to the exact origin. */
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
  return landed.href === expected.href;
}
