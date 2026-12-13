import {
  BROWSER_COMPANION_BUILT_IN_DENIED_DOMAINS,
  DEFAULT_BROWSER_COMPANION_SETTINGS,
  VENDOR_ACCOUNT_BROWSER_OVERRIDES,
  browserHostMatchesDomain,
  isDeniedBrowserHost,
  normalizeBrowserDomain,
  type BrowserCompanionSettings,
  type BrowserPolicyResolution,
  type VendorAccountBrowserOverrideField,
} from "@cubby/schemas/browser-companion";
import { RETAILER_INTAKE_RETAILERS } from "@cubby/schemas/retailer-intake";
import { sha256Hex } from "@cubby/shared/sha256";

/** A stored settings row, or none: a missing row reads as the defaults. */
export type SettingsRow = Partial<BrowserCompanionSettings> | null | undefined;

const domainList = (values: unknown): string[] =>
  Array.isArray(values)
    ? [
        ...new Set(
          values.flatMap((value) => {
            const domain =
              typeof value === "string" ? normalizeBrowserDomain(value) : null;
            return domain ? [domain] : [];
          }),
        ),
      ].sort()
    : [];

/** The member's effective defaults, with domain lists normalized. */
export function resolveBrowserSettings(
  row: SettingsRow,
): BrowserCompanionSettings {
  const merged = { ...DEFAULT_BROWSER_COMPANION_SETTINGS, ...row };
  return {
    passiveOrderCapture: merged.passiveOrderCapture,
    quietOrderListBackfill: merged.quietOrderListBackfill,
    checkoutBadgeDetection: merged.checkoutBadgeDetection,
    livePopupMemory: merged.livePopupMemory,
    downloadPdfPrompt: merged.downloadPdfPrompt,
    aiReceiptAutoSettle: merged.aiReceiptAutoSettle,
    backgroundProductEnrichment: merged.backgroundProductEnrichment,
    backgroundOrderFetch: merged.backgroundOrderFetch,
    backgroundDailyCap: merged.backgroundDailyCap,
    macSignInNotifications: merged.macSignInNotifications,
    approvedDomains: domainList(merged.approvedDomains),
    deniedDomains: domainList(merged.deniedDomains),
  };
}

/** Built-in hosts plus the member's own; nothing removes a built-in entry. */
export function effectiveDeniedDomains(
  settings: BrowserCompanionSettings,
): string[] {
  return [
    ...new Set([
      ...BROWSER_COMPANION_BUILT_IN_DENIED_DOMAINS,
      ...settings.deniedDomains,
    ]),
  ].sort();
}

export const isBuiltInDeniedDomain = (domain: string) =>
  BROWSER_COMPANION_BUILT_IN_DENIED_DOMAINS.some((denied) =>
    browserHostMatchesDomain(domain, denied),
  );

/** Whether a page host is on the member's approved list and not denied. */
export function isApprovedHost(
  host: string,
  settings: BrowserCompanionSettings,
): boolean {
  const normalized = normalizeBrowserDomain(host);
  if (!normalized) return false;
  if (isDeniedBrowserHost(normalized, effectiveDeniedDomains(settings)))
    return false;
  return settings.approvedDomains.some((domain) =>
    browserHostMatchesDomain(normalized, domain),
  );
}

/** Add a page's domain to the approved list, unless any deny list holds it. */
export function approveDomain(
  settings: BrowserCompanionSettings,
  pageUrl: string,
): { settings: BrowserCompanionSettings; approved: boolean } {
  const domain = normalizeBrowserDomain(pageUrl);
  if (!domain || isDeniedBrowserHost(domain, effectiveDeniedDomains(settings)))
    return { settings, approved: false };
  if (settings.approvedDomains.includes(domain))
    return { settings, approved: true };
  return {
    settings: {
      ...settings,
      approvedDomains: [...settings.approvedDomains, domain].sort(),
    },
    approved: true,
  };
}

/** One VendorAccount override in FieldResolution shape. */
function resolveOverride(
  stored: boolean | null,
  fallbackValue: boolean,
): BrowserPolicyResolution {
  const explicit = stored !== null;
  return {
    mode: explicit ? "explicit" : "inherit",
    storedValue: stored,
    value: explicit ? stored : fallbackValue,
    fallbackValue,
    source: explicit ? "vendorAccount" : "memberBrowserCompanionSettings",
    matchesFallback: !explicit || stored === fallbackValue,
    canReset: explicit,
  };
}

export type OverrideColumns = Record<
  VendorAccountBrowserOverrideField,
  boolean | null
>;

/** Non-denied domains for a vendor; empty when every domain is denied. */
export function allowedVendorDomains(
  vendorDomains: readonly string[],
  settings: BrowserCompanionSettings,
): string[] {
  const denied = effectiveDeniedDomains(settings);
  return vendorDomains.filter((domain) => !isDeniedBrowserHost(domain, denied));
}

export function resolveAccountPolicy(
  columns: OverrideColumns,
  settings: BrowserCompanionSettings,
  vendorDomains?: readonly string[],
) {
  const allowed = vendorDomains
    ? allowedVendorDomains(vendorDomains, settings)
    : null;
  const allDenied = allowed !== null && allowed.length === 0;
  const domainApproved =
    allowed === null ||
    allowed.some((domain) => isApprovedHost(domain, settings));
  const resolve = (field: VendorAccountBrowserOverrideField) => {
    const memberDefault = settings[
      VENDOR_ACCOUNT_BROWSER_OVERRIDES[field]
    ] as boolean;
    if (allDenied) return resolveOverride(null, false);
    return resolveOverride(columns[field], domainApproved && memberDefault);
  };
  return {
    passiveCapture: resolve("browserPassiveCaptureOverride"),
    quietBackfill: resolve("browserQuietBackfillOverride"),
    backgroundFetch: resolve("browserBackgroundFetchOverride"),
  };
}

/** Whether a reported Chrome host pattern covers a domain. */
export function originCoversDomain(pattern: string, domain: string): boolean {
  const match = /^(?:https?|\*):\/\/([^/]+)\//u.exec(pattern);
  const host = match?.[1];
  if (!host) return false;
  if (host === "*") return true;
  if (host.startsWith("*.")) {
    const base = host.slice(2);
    return browserHostMatchesDomain(domain, base) || base === domain;
  }
  const normalized = normalizeBrowserDomain(host);
  return (
    normalized !== null &&
    (normalized === domain || browserHostMatchesDomain(normalized, domain))
  );
}

/** Stable weak ETag over a JSON-serializable config body. */
export async function configEtag(body: unknown): Promise<string> {
  return `W/"${(await sha256Hex(JSON.stringify(body))).slice(0, 32)}"`;
}

/** Whether an `If-None-Match` header names this ETag. */
export function etagMatches(header: string | null, etag: string): boolean {
  if (!header) return false;
  const bare = (value: string) => value.trim().replace(/^W\//u, "");
  return header
    .split(",")
    .some(
      (candidate) => candidate.trim() === "*" || bare(candidate) === bare(etag),
    );
}

// ---------------------------------------------------------------------------
// Verified order-detail URLs
// ---------------------------------------------------------------------------

const AMAZON = RETAILER_INTAKE_RETAILERS.amazon;

/**
 * The order-detail page Cubby may open for an order: only for a vendor whose
 * domains prove it is Amazon or Whole Foods Market, and only for an order id
 * in Amazon's printed format. Never a link read from mail.
 */
export function orderDetailUrl(
  vendorDomains: readonly string[],
  orderId: string,
): string | null {
  if (!AMAZON.orderId.test(orderId)) return null;
  const has = (domain: string) =>
    vendorDomains.some((value) => browserHostMatchesDomain(value, domain));
  const path = has("wholefoodsmarket.com")
    ? "/fopo/order-details"
    : has("amazon.com")
      ? "/gp/your-account/order-details"
      : null;
  return path
    ? `https://www.amazon.com${path}?orderID=${encodeURIComponent(orderId)}`
    : null;
}

/** The canonical Amazon product page of an ASIN, or null. */
export function amazonProductUrl(asin: string): string | null {
  return /^[A-Z0-9]{10}$/u.test(asin)
    ? `https://www.amazon.com/dp/${asin}`
    : null;
}

/** The domains a Vendor's recorded website and browser domains name. */
export function vendorDomainsOf(vendor: {
  website: string | null;
  browserDomains: readonly string[] | null;
}): string[] {
  return [
    ...new Set(
      [...(vendor.browserDomains ?? []), vendor.website ?? ""].flatMap(
        (value) => {
          const domain = value ? normalizeBrowserDomain(value) : null;
          return domain ? [domain] : [];
        },
      ),
    ),
  ].sort();
}
