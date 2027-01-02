import type { ShipmentTrackingPortalKind } from "@cubby/schemas/shipment-evidence";

import {
  CARRIER_HOSTS,
  carrierFromNumberInContext,
  normalizeTrackingNumber,
  TRACKING_PARAMS,
  TRACKING_TOKEN,
} from "~/domains/shipment/server/repo/carrier-recognition";

/**
 * Pure URL vocabulary for public parcel tracking: which Email links name
 * tracking, which hosts are click-tracking wrappers that must be followed to
 * their target, which targets are public tracking portals Cubby may fetch, and
 * how to redact a URL before it reaches a log or an operator view.
 */

/** Anchor wording that introduces a tracking, order-status or delivery link. */
export const TRACKING_ANCHOR_CUE =
  /\b(?:track(?:ing)?|shipments?|orders?|deliver(?:y|ies)|packages?|parcels?)\b/iu;

/**
 * Email service click wrappers (Klaviyo, Target's Salesforce wrapper,
 * SendGrid, `trk.` trackers, SparkPost, Postmark). Their target is only known
 * by following the redirect.
 */
const BRANDED_SENDGRID =
  /^(?:link\.order\.homedepot\.com|url[0-9]+\.sendcutsend\.com|ablink\.mail\.route\.com)$/u;

const CLICK_WRAPPER_HOSTS: readonly RegExp[] = [
  /(?:^|\.)klclick1?\.com$/u,
  /^click\.oe\.target\.com$/u,
  /(?:^|\.)sendgrid\.net$/u,
  /^trk\./u,
  /(?:^|\.)sparkpostmail\d*\.com$/u,
  /(?:^|\.)spgo\.io$/u,
  /(?:^|\.)pstmrk\.it$/u,
];

/**
 * Path or query wording that marks an action link rather than a tracking
 * page. Cubby never follows one, even behind a tracking anchor: a click can
 * unsubscribe, cancel or sign in.
 */
export const UNSAFE_LINK_WORDING =
  /(?:un-?subscribe|opt-?out|cancel|(?:^|[\s/?&=_.-])edit(?:$|[\s/?&=_.-])|log-?in|sign-?in|magic|review|survey|preferences|password|verify|\/account(?:\/|$))/iu;

/** Carrier sites that refuse automated reads; Cubby never fetches them. */
const BOT_HOSTILE_HOSTS: readonly RegExp[] = CARRIER_HOSTS.filter(
  (entry) => entry.botHostile,
).map((entry) => entry.pattern);

const PORTAL_HOSTS: readonly [ShipmentTrackingPortalKind, RegExp][] = [
  ["narvar", /(?:^|\.)narvar\.com$/u],
  ["malomo", /(?:^|\.)(?:gomalomo|malomo)\.com$/u],
  ["wonderment", /(?:^|\.)wonderment\.com$/u],
  ["aftership", /(?:^|\.)aftership\.com$/u],
  ["route", /(?:^|\.)route\.com$|(?:^|\.)routeapp\.io$/u],
  ...CARRIER_HOSTS.flatMap<[ShipmentTrackingPortalKind, RegExp]>((entry) =>
    entry.portalKind ? [[entry.portalKind, entry.pattern]] : [],
  ),
];

/** A Shopify order status page: `/<shop id>/orders/<token>` (no sign-in). */
const SHOPIFY_ORDER_PATH =
  /^(?:\/\d+)?\/orders\/([0-9a-f]{20,64})(?:\/[a-z_]*)?\/?$/iu;

const parse = (href: string | URL): URL | null => {
  if (href instanceof URL)
    return href.protocol === "https:" || href.protocol === "http:"
      ? href
      : null;
  try {
    const url = new URL(href);
    return url.protocol === "https:" || url.protocol === "http:" ? url : null;
  } catch {
    // SILENT: an unparseable href is no link.
    return null;
  }
};

export function isBrandedSendgrid(url: URL) {
  return (
    BRANDED_SENDGRID.test(url.hostname) &&
    url.pathname === "/ls/click" &&
    url.searchParams.has("upn")
  );
}

/** Whether the href is a known click-tracking wrapper. */
export function isClickWrapper(href: string | URL): boolean {
  const url = parse(href);
  if (!url) return false;
  const host = url.hostname.toLowerCase();
  if (isBrandedSendgrid(url)) return true;
  return CLICK_WRAPPER_HOSTS.some((pattern) => pattern.test(host));
}

/** Whether the URL's path or query reads as an action link Cubby never opens. */
export function isUnsafeTrackingTarget(href: string | URL): boolean {
  const url = parse(href);
  if (!url) return true;
  let target = `${url.pathname}${url.search}`;
  try {
    target = decodeURIComponent(target);
  } catch {
    // SILENT: a malformed escape is read as printed.
  }
  return UNSAFE_LINK_WORDING.test(target);
}

/** The public tracking portal a URL opens, or null when Cubby must not fetch it. */
export function trackingPortalKind(
  href: string,
): ShipmentTrackingPortalKind | null {
  const url = parse(href);
  if (!url || url.username || url.password) return null;
  const host = url.hostname.toLowerCase();
  if (BOT_HOSTILE_HOSTS.some((pattern) => pattern.test(host))) return null;
  if (isUnsafeTrackingTarget(href)) return null;
  const portal = PORTAL_HOSTS.find(([, pattern]) => pattern.test(host))?.[0];
  if (portal) return portal;
  return SHOPIFY_ORDER_PATH.test(url.pathname) ? "shopify_order_status" : null;
}

/** The Shopify order status token a URL names, or null. */
export function shopifyOrderToken(href: string): string | null {
  const url = parse(href);
  return url ? (SHOPIFY_ORDER_PATH.exec(url.pathname)?.[1] ?? null) : null;
}

/** Query names that hold tracking numbers on portals and carrier trackers. */
const PORTAL_TRACKING_PARAMS = new Set([
  ...TRACKING_PARAMS,
  "trackingnumbers",
  "tracking",
  "tracking_numbers",
  "trackingid",
  "tracking_id",
  "tn",
  "id",
]);

/**
 * Tracking numbers a URL's query or path names: a tracking-named query value,
 * or a path segment whose format proves a carrier in the URL's own context.
 */
export function trackingNumbersInUrl(href: string): string[] {
  const url = parse(href);
  if (!url) return [];
  const found = new Set<string>();
  const context = `${url.hostname} ${url.pathname}`;
  const consider = (raw: string, named: boolean) => {
    for (const part of raw.split(/[,\s|]+/u)) {
      const number = normalizeTrackingNumber(part);
      if (!TRACKING_TOKEN.test(number) || !/\d/u.test(number)) continue;
      if (named || carrierFromNumberInContext(number, context))
        found.add(number);
    }
  };
  for (const [name, value] of url.searchParams)
    if (PORTAL_TRACKING_PARAMS.has(name.toLowerCase()))
      // `id` is too generic alone: only a carrier-shaped value counts.
      consider(value, name.toLowerCase() !== "id");
  for (const segment of url.pathname.split("/")) {
    let decoded = segment;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      // SILENT: a malformed escape is read as printed.
    }
    consider(decoded, false);
  }
  return [...found];
}

const SECRET_PARAM =
  /^(?:k|e|t|key|token|sig|signature|auth|hash|secret|session|sid|email|uid|user|_kx|mc_eid|utm_[a-z]+)$|token|secret|signature|password|email/iu;

/**
 * The URL with secret-looking query values and order-status tokens masked,
 * safe for logs and operator views. Unparseable input is replaced entirely.
 */
export function redactTrackingUrl(href: string): string {
  const url = parse(href);
  if (!url) return "[unparseable link]";
  url.hash = "";
  url.username = "";
  url.password = "";
  for (const name of Array.from(url.searchParams.keys()))
    if (SECRET_PARAM.test(name)) url.searchParams.set(name, "…");
  url.pathname = url.pathname.replace(
    /\/orders\/([0-9a-f]{20,64})/iu,
    (_match, token: string) => `/orders/…${token.slice(-4)}`,
  );
  // Click wrappers encode the whole target, including secrets, in the path.
  // Check before clearing `url.search` because branded SendGrid detection reads `upn`.
  const clickWrapper = isClickWrapper(url);
  if (clickWrapper) url.search = "";
  if (url.hostname === "tracking.route.com") url.pathname = "/…";
  if (clickWrapper)
    url.pathname =
      url.pathname.length > 24 ? `${url.pathname.slice(0, 16)}…` : url.pathname;
  return url.toString();
}

export const TRACKING_LINK_LIFETIME_MS = 14 * 24 * 60 * 60 * 1000;
