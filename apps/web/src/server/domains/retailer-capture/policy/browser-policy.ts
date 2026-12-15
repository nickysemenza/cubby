import {
  ALL_STORES_WILDCARD,
  DEFAULT_BROWSER_COMPANION_SETTINGS,
  isApprovedBrowserDomainList,
  isDeniedBrowserHost,
  normalizeBrowserDomain,
  type BrowserCompanionSettings,
} from "@cubby/schemas/browser-companion";
import { sha256Hex } from "@cubby/shared/sha256";

import { isApprovableDomain } from "./domain-scope";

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

const approvedDomainList = (values: unknown): string[] =>
  Array.isArray(values)
    ? [
        ...new Set(
          values.flatMap((value) => {
            if (typeof value !== "string") return [];
            if (value.trim() === ALL_STORES_WILDCARD)
              return [ALL_STORES_WILDCARD];
            const domain = normalizeBrowserDomain(value);
            return domain ? [domain] : [];
          }),
        ),
      ].sort()
    : [];

/**
 * Only approvals that are safe to act on: the explicit `*` wildcard or a real
 * registrable or tenant domain (never a bare suffix, a private-suffix root
 * like `cloudfront.net` or a whole shared platform) that no built-in or member
 * deny list covers. Applied on every read, so an entry stored before a rule
 * tightened grants nothing.
 */
function safeApprovals(
  approved: readonly string[],
  memberDenied: readonly string[],
): string[] {
  return approved.filter(
    (domain) =>
      domain === ALL_STORES_WILDCARD ||
      (isApprovableDomain(domain) &&
        !isDeniedBrowserHost(domain, memberDenied)),
  );
}

/**
 * The member's effective defaults, with domain lists normalized and unsafe
 * approvals dropped (see {@link safeApprovals}).
 */
export function resolveBrowserSettings(
  row: SettingsRow,
): BrowserCompanionSettings {
  const merged = { ...DEFAULT_BROWSER_COMPANION_SETTINGS, ...row };
  const deniedDomains = domainList(merged.deniedDomains);
  return {
    passiveOrderCapture: merged.passiveOrderCapture,
    quietOrderListBackfill: merged.quietOrderListBackfill,
    checkoutBadgeDetection: merged.checkoutBadgeDetection,
    livePopupMemory: merged.livePopupMemory,
    aiReceiptAutoSettle: merged.aiReceiptAutoSettle,
    backgroundProductEnrichment: merged.backgroundProductEnrichment,
    backgroundOrderFetch: merged.backgroundOrderFetch,
    backgroundDailyCap: merged.backgroundDailyCap,
    approvedDomains: safeApprovals(
      approvedDomainList(merged.approvedDomains),
      deniedDomains,
    ),
    deniedDomains,
  };
}

/** The member's own denied domains, sorted and deduplicated. */
export function effectiveDeniedDomains(
  settings: BrowserCompanionSettings,
): string[] {
  return [...new Set(settings.deniedDomains)].sort();
}

/** Whether a page host is on the member's approved list (or `*`) and not denied. */
export function isApprovedHost(
  host: string,
  settings: BrowserCompanionSettings,
): boolean {
  const normalized = normalizeBrowserDomain(host);
  if (!normalized) return false;
  if (isDeniedBrowserHost(normalized, effectiveDeniedDomains(settings)))
    return false;
  return isApprovedBrowserDomainList(normalized, settings.approvedDomains);
}

/**
 * Add one store scope (see `approvalScope`) to the approved list, unless any
 * deny list holds it or it is a whole shared platform.
 */
export function approveDomain(
  settings: BrowserCompanionSettings,
  scope: string,
): { settings: BrowserCompanionSettings; approved: boolean } {
  const domain = normalizeBrowserDomain(scope);
  if (
    !domain ||
    !isApprovableDomain(domain) ||
    isDeniedBrowserHost(domain, effectiveDeniedDomains(settings))
  )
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
