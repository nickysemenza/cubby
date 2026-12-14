import {
  MARKETPLACE_DOMAINS as SHARED_MARKETPLACE_DOMAINS,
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
  "amazonaws.com",
  "bigcommerce.com",
  "gumroad.com",
  "myshopify.com",
  "shop.app",
  "storenvy.com",
  "weebly.com",
]);

/** Marketplaces: the merchant of record may be the platform itself. */
const MARKETPLACE_DOMAINS: ReadonlySet<string> = new Set(
  SHARED_MARKETPLACE_DOMAINS,
);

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

/** Whether a domain is a shared storefront-hosting platform (tenant subdomains only). */
const isHostingPlatformDomain = (domain: string): boolean =>
  HOSTING_PLATFORM_DOMAINS.has(domain);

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
  if (isHostingPlatformDomain(domain)) return tenantScope(host, domain);
  // A recorded domain that is itself a public suffix (`co.uk`) names nobody.
  return registrableDomain(domain) ? domain : null;
}

/** The domains a Vendor row records, normalized. */
export type VendorDomainRow = {
  domains: readonly string[];
  /** Explicit `browserDomains` configured on the Vendor (normalized), if known. */
  explicitDomains?: readonly string[];
  /** Raw `website` URL of the Vendor, used to prefer root homepages over brand sub-paths. */
  website?: string | null;
};

/**
 * Whether `raw` is a root homepage URL (`https://shop.example` or
 * `https://shop.example/`, no port, credentials, query or hash — including
 * explicit default ports like `:443` or empty `/?`/`/#` delimiters) covering
 * `host` at the winning match specificity `expectedLength`.
 */
function isRootWebsiteForHost(
  raw: string | null | undefined,
  host: string,
  expectedLength: number,
): boolean {
  if (!raw) return false;
  const trimmed = raw.trim();
  if (!trimmed || /[?#]/u.test(trimmed)) return false;
  const withoutScheme = trimmed.replace(/^https?:\/\//iu, "");
  const slashIndex = withoutScheme.indexOf("/");
  const authority =
    slashIndex === -1 ? withoutScheme : withoutScheme.slice(0, slashIndex);
  if (!authority || authority.includes(":") || authority.includes("@"))
    return false;
  const withScheme = /^https?:\/\//iu.test(trimmed)
    ? trimmed
    : `https://${trimmed}`;
  const parsed = URL.parse(withScheme);
  if (!parsed) return false;
  if (
    parsed.username ||
    parsed.password ||
    parsed.port ||
    (parsed.pathname && parsed.pathname !== "/") ||
    parsed.search ||
    parsed.hash
  )
    return false;
  const domain = normalizeBrowserDomain(parsed.hostname);
  return (
    domain !== null &&
    domain.length === expectedLength &&
    identifiesVendor(domain) &&
    browserHostMatchesDomain(host, domain)
  );
}

/** Whether a candidate lists `host` explicitly via `browserDomains` at `expectedLength`. */
const hasExplicitDomainForHost = (
  row: VendorDomainRow,
  host: string,
  expectedLength: number,
): boolean =>
  (row.explicitDomains ?? []).some(
    (domain) =>
      identifiesVendor(domain) &&
      domain.length === expectedLength &&
      browserHostMatchesDomain(host, domain),
  );

/** Whether a recorded Vendor domain can identify that Vendor at all. */
const identifiesVendor = (domain: string) =>
  !HOSTING_PLATFORM_DOMAINS.has(domain) &&
  !browserHostMatchesDomain(domain, "amazonaws.com") &&
  registrableDomain(domain) !== null;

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
 * Narrow a set of equally-specific Vendor candidates covering `normalized`:
 * 1. Sibling reconciliation: a Vendor listing the domain only as a sibling
 *    retailer yields to the Vendor that owns it (runs before explicit/root
 *    tie-breaks so a sibling alias can never outrank the domain owner).
 * 2. Explicit `browserDomains` covering `normalized` beats website-only matches.
 * 3. A root homepage `website` (`https://store.example/`) beats brand/category
 *    sub-path URLs (`https://store.example/stores/brand-a`).
 * Returns the remaining tied candidates (1 = unique winner; >1 = still tied),
 * plus whether every remaining candidate is a primary non-marketplace store
 * match eligible for member-account tie-breaking.
 */
export function resolveVendorCandidates<T extends VendorDomainRow>(
  host: string,
  rows: readonly T[],
  siblingDomainsOf: (row: T) => readonly string[] = () => [],
): { candidates: T[]; primaryTie: boolean } {
  const normalized = normalizeBrowserDomain(host);
  if (!normalized) return { candidates: [], primaryTie: false };
  const scored = rows
    .map((row) => ({ row, score: vendorMatchLength(normalized, row) }))
    .filter((entry) => entry.score > 0)
    .sort((left, right) => right.score - left.score);
  const top = scored[0];
  if (!top) return { candidates: [], primaryTie: false };
  let candidates = scored
    .filter((entry) => entry.score === top.score)
    .map((entry) => entry.row);
  if (candidates.length === 1) return { candidates, primaryTie: false };

  const owners = candidates.filter(
    (row) =>
      !siblingDomainsOf(row).some((domain) =>
        browserHostMatchesDomain(normalized, domain),
      ),
  );
  if (owners.length > 0 && owners.length < candidates.length) {
    candidates = owners;
    if (candidates.length === 1) return { candidates, primaryTie: false };
  }

  // Primary claims (explicit `browserDomains` or root homepage `website`) beat
  // secondary sub-path matches (`https://store.example/stores/brand-a`),
  // without letting an explicit alias silently outrank another Vendor's root
  // homepage on the same domain.
  const isPrimary = (row: T) =>
    hasExplicitDomainForHost(row, normalized, top.score) ||
    isRootWebsiteForHost(row.website, normalized, top.score);
  const primaries = candidates.filter(isPrimary);
  if (primaries.length > 0 && primaries.length < candidates.length) {
    candidates = primaries;
    if (candidates.length === 1) return { candidates, primaryTie: false };
  }

  const winningDomains = new Set(
    candidates.flatMap((row) =>
      row.domains.filter(
        (domain) =>
          identifiesVendor(domain) &&
          domain.length === top.score &&
          browserHostMatchesDomain(normalized, domain),
      ),
    ),
  );
  const registrable = registrableDomain(normalized);
  const multiMerchantTie =
    (registrable !== null && isMultiMerchantDomain(registrable)) ||
    [...winningDomains].some((domain) => isMultiMerchantDomain(domain));
  const primaryTie =
    candidates.length > 1 && !multiMerchantTie && candidates.every(isPrimary);
  return { candidates, primaryTie };
}

/**
 * The single Vendor whose recorded domain covers the host most specifically.
 * Ties narrow by explicit `browserDomains`, root homepage `website` over brand
 * sub-paths, and sibling reconciliation; any remaining tie is `"ambiguous"`.
 */
export function bestVendorMatch<T extends VendorDomainRow>(
  host: string,
  rows: readonly T[],
  siblingDomainsOf: (row: T) => readonly string[] = () => [],
): T | "ambiguous" | null {
  const { candidates } = resolveVendorCandidates(host, rows, siblingDomainsOf);
  if (candidates.length === 0) return null;
  return candidates.length === 1 ? candidates[0]! : "ambiguous";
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
  if (
    !normalized ||
    browserHostMatchesDomain(normalized, "amazonaws.com") ||
    isDeniedBrowserHost(normalized, options.deniedDomains)
  )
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
      return publicDomain && isHostingPlatformDomain(publicDomain)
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
 * tenant domain, never a whole shared platform or cloud/regional infrastructure
 * domain (`amazonaws.com`, `us-west-2.amazonaws.com`, etc.).
 */
export const isApprovableDomain = (domain: string): boolean =>
  !isHostingPlatformDomain(domain) &&
  !browserHostMatchesDomain(domain, "amazonaws.com") &&
  registrableDomain(domain) !== null;

/** Whether two hosts belong to the same registrable (or tenant) domain. */
export function sameStoreOrigin(left: string, right: string): boolean {
  const a = normalizeBrowserDomain(left);
  const b = normalizeBrowserDomain(right);
  if (!a || !b) return false;
  const scopeA = approvalScope(a, { deniedDomains: [] });
  const scopeB = approvalScope(b, { deniedDomains: [] });
  return scopeA !== null && scopeA === scopeB;
}
