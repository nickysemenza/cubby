import {
  browserHostMatchesDomain,
  isDeniedBrowserHost,
  normalizeBrowserDomain,
} from "@cubby/schemas/browser-companion";
import { getDomain } from "tldts";

import { SHARED_PLATFORM_DOMAINS } from "~/lib/vendor/domains";

/**
 * The one store-scope policy every Browser Companion route shares: which
 * recorded Vendor domain a page belongs to, and which domain "Remember this
 * store" approves. Pure; the Vendor rows come from the caller.
 */

/**
 * Storefront and checkout platforms hosting unrelated merchants: their bare
 * domain never identifies a Vendor (a tenant subdomain can).
 */
const HOSTING_PLATFORM_DOMAINS: ReadonlySet<string> = new Set([
  ...SHARED_PLATFORM_DOMAINS,
  "bigcommerce.com",
  "gumroad.com",
  "myshopify.com",
  "shop.app",
  "storenvy.com",
  "weebly.com",
]);

/** Marketplaces: the merchant of record may be the platform itself. */
const MARKETPLACE_DOMAINS: ReadonlySet<string> = new Set([
  "ebay.com",
  "etsy.com",
  "faire.com",
  "mercari.com",
  "poshmark.com",
]);

/**
 * Hosts that serve many unrelated merchants. Approving one of these would
 * approve every seller on it, so approval stays scoped to the tenant's own
 * subdomain, and a page on the bare platform host is never approved.
 */
const MULTI_MERCHANT_DOMAINS: ReadonlySet<string> = new Set([
  ...HOSTING_PLATFORM_DOMAINS,
  ...MARKETPLACE_DOMAINS,
]);

/**
 * The registrable domain of a host, honoring private suffixes, so a tenant
 * of a private-suffix platform (`acme.myshopify.com`) is its own domain. A
 * private suffix root itself (`pages.dev`, `github.io`, `myshopify.com`) is
 * no one's registrable domain: never read again as a public-suffix domain.
 */
export function registrableDomain(host: string): string | null {
  const normalized = normalizeBrowserDomain(host);
  if (!normalized) return null;
  return getDomain(normalized, { allowPrivateDomains: true }) ?? null;
}

/** Whether a domain is a shared multi-merchant platform host itself. */
const isMultiMerchantDomain = (domain: string): boolean =>
  MULTI_MERCHANT_DOMAINS.has(domain);

/**
 * The tenant scope of a host on a shared platform: the one label directly
 * under the platform domain (`acme.square.site` for
 * `shop.acme.square.site`), or null on the bare platform host.
 */
function tenantScope(host: string, platform: string): string | null {
  if (host === platform || !browserHostMatchesDomain(host, platform))
    return null;
  const labels = host.slice(0, -(platform.length + 1)).split(".");
  const tenant = labels.at(-1);
  return tenant && tenant !== "www" ? `${tenant}.${platform}` : null;
}

/** The narrowest safe scope for `domain` on `host`, or null. */
function safeScope(host: string, domain: string): string | null {
  if (isMultiMerchantDomain(domain)) return tenantScope(host, domain);
  // A recorded domain that is itself a public suffix (`co.uk`) names nobody.
  return registrableDomain(domain) ? domain : null;
}

/** The domains a Vendor row records, normalized. */
export type VendorDomainRow = { domains: readonly string[] };

/** Whether a recorded Vendor domain can identify that Vendor at all. */
const identifiesVendor = (domain: string) =>
  !HOSTING_PLATFORM_DOMAINS.has(domain) && registrableDomain(domain) !== null;

/** The longest of a Vendor's recorded domains that covers the host, or 0. */
function vendorMatchLength(host: string, row: VendorDomainRow): number {
  return Math.max(
    0,
    ...row.domains
      .filter(
        (domain) =>
          identifiesVendor(domain) && browserHostMatchesDomain(host, domain),
      )
      .map((domain) => domain.length),
  );
}

/**
 * The single Vendor whose recorded domain covers the host most specifically.
 * A tie is resolved only by sibling reconciliation: a Vendor that records the
 * tied domain only as its sibling retailer's (a Whole Foods Market Vendor
 * that also lists amazon.com) yields to the Vendor that owns it. Any other
 * tie is ambiguous and refused, never guessed.
 */
export function bestVendorMatch<T extends VendorDomainRow>(
  host: string,
  rows: readonly T[],
  siblingDomainsOf: (row: T) => readonly string[] = () => [],
): T | "ambiguous" | null {
  const normalized = normalizeBrowserDomain(host);
  if (!normalized) return null;
  const scored = rows
    .map((row) => ({ row, score: vendorMatchLength(normalized, row) }))
    .filter((entry) => entry.score > 0)
    .sort((left, right) => right.score - left.score);
  const top = scored[0];
  if (!top) return null;
  const tied = scored.filter((entry) => entry.score === top.score);
  if (tied.length === 1) return top.row;
  const owners = tied.filter(
    (entry) =>
      !siblingDomainsOf(entry.row).some((domain) =>
        browserHostMatchesDomain(normalized, domain),
      ),
  );
  return owners.length === 1 ? owners[0]!.row : "ambiguous";
}

/**
 * The exact domain "Remember this store" approves for a page: the matched
 * Vendor's recorded domain covering the host when there is one, else the
 * host's registrable domain (`account.shop.example` → `shop.example`). On a
 * shared multi-merchant platform it is the tenant's own subdomain, and null
 * on the bare platform host. Null as well for a denied or unreadable host:
 * denial always wins.
 */
export function approvalScope(
  host: string,
  options: {
    vendorDomains?: readonly string[];
    deniedDomains: readonly string[];
  },
): string | null {
  const normalized = normalizeBrowserDomain(host);
  if (!normalized || isDeniedBrowserHost(normalized, options.deniedDomains))
    return null;
  const vendorDomain = (options.vendorDomains ?? [])
    .filter((domain) => browserHostMatchesDomain(normalized, domain))
    .map((domain) => safeScope(normalized, domain))
    .filter((domain): domain is string => domain !== null)
    .sort((left, right) => right.length - left.length)[0];
  const registrable = registrableDomain(normalized);
  const scope =
    vendorDomain ??
    (registrable ? safeScope(normalized, registrable) : null) ??
    // `acme.myshopify.com` is registrable itself under its private suffix;
    // its public registrable domain is the platform.
    (() => {
      const publicDomain = getDomain(normalized);
      return publicDomain && isMultiMerchantDomain(publicDomain)
        ? tenantScope(normalized, publicDomain)
        : null;
    })();
  if (!scope || isDeniedBrowserHost(scope, options.deniedDomains)) return null;
  return scope;
}

/**
 * The domain a "Remember this store" click may approve when the browser names
 * the exact domain it showed the member: that domain itself, only when it is
 * approvable (never a whole shared platform or a bare suffix), undenied,
 * covers the page host and is no broader than the scope Cubby computes for
 * the page (it may be narrower). Anything else is refused, never widened.
 */
export function requestedApprovalScope(
  host: string,
  requested: string,
  options: { computedScope: string | null; deniedDomains: readonly string[] },
): { kind: "ok"; scope: string } | { kind: "denied" } | { kind: "invalid" } {
  const page = normalizeBrowserDomain(host);
  const domain = normalizeBrowserDomain(requested);
  if (!page || !domain) return { kind: "invalid" };
  if (
    isDeniedBrowserHost(domain, options.deniedDomains) ||
    isDeniedBrowserHost(page, options.deniedDomains)
  )
    return { kind: "denied" };
  if (
    !isApprovableDomain(domain) ||
    !browserHostMatchesDomain(page, domain) ||
    !options.computedScope ||
    !browserHostMatchesDomain(domain, options.computedScope)
  )
    return { kind: "invalid" };
  return { kind: "ok", scope: domain };
}

/**
 * Whether an approved-domain entry is safe to keep: a real registrable or
 * tenant domain, never a whole shared platform.
 */
export const isApprovableDomain = (domain: string): boolean =>
  !isMultiMerchantDomain(domain) && registrableDomain(domain) !== null;

/**
 * The only query parameters a stored or reopened page may carry: read-only
 * identifiers of an order, listing or variant. Any other parameter (a token,
 * signature, email, tracking tag, redirect target, or an action such as
 * `action=cancel`) refuses the URL.
 */
const READ_ONLY_PARAMS: ReadonlySet<string> = new Set([
  "id",
  "orderid",
  "order_id",
  "ordernumber",
  "order_number",
  "sku",
  "v",
  "variant",
  "region_country",
]);
const REDIRECT_PATH = /\/(?:redirect|redir|track|click|r|l|out|go)(?:\/|$)/iu;
/** A path segment that performs an action rather than showing a page. */
const ACTION_PATH =
  /\/(?:cancel|delete|remove|logout|log-out|signout|sign-out|unsubscribe|return-items?|start-return)(?:[/_.-]|$)/iu;

/**
 * A URL Cubby may store or open later: HTTPS, no credentials or port, not a
 * redirect, click-tracking or action path, and only allowlisted read-only
 * query parameters (see {@link READ_ONLY_PARAMS}). Returns the URL without
 * its fragment, or null.
 */
export function verifiedPageUrl(value: string): string | null {
  const url = URL.parse(value);
  if (
    !url ||
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.port ||
    !normalizeBrowserDomain(url.hostname)
  )
    return null;
  if (REDIRECT_PATH.test(url.pathname) || ACTION_PATH.test(url.pathname))
    return null;
  for (const name of url.searchParams.keys())
    if (!READ_ONLY_PARAMS.has(name.toLowerCase())) return null;
  url.hash = "";
  return url.href;
}

/** Whether two hosts belong to the same registrable (or tenant) domain. */
export function sameStoreOrigin(left: string, right: string): boolean {
  const a = normalizeBrowserDomain(left);
  const b = normalizeBrowserDomain(right);
  if (!a || !b) return false;
  const scopeA = approvalScope(a, { deniedDomains: [] });
  const scopeB = approvalScope(b, { deniedDomains: [] });
  return scopeA !== null && scopeA === scopeB;
}
