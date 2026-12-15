/**
 * Shared browser-companion domain, platform-host, and Chrome origin matching
 * helpers. Zero runtime dependencies so `@cubby/schemas`, `apps/web`, and the
 * MV3 extension (`apps/chrome`) all execute the exact same rules.
 */

/**
 * Shared commerce, hosting, and relay platforms whose bare domain can serve
 * unrelated merchants and therefore cannot identify one Vendor by itself.
 */
export const SHARED_COMMERCE_PLATFORM_DOMAINS = [
  "amazonaws.com",
  "bigcartel.com",
  "bigcommerce.com",
  "blogspot.com",
  "carrd.co",
  "cloudfront.net",
  "ecwid.com",
  "exploretock.com",
  "github.io",
  "gumroad.com",
  "memberful.com",
  "myshopify.com",
  "order.online",
  "pages.dev",
  "paypal.com",
  "shop.app",
  "shopify.com",
  "square.site",
  "squarespace.com",
  "squareup.com",
  "storenvy.com",
  "stripe.com",
  "webflow.io",
  "weebly.com",
  "wix.com",
  "wixsite.com",
  "wordpress.com",
] as const;

/** Marketplaces where the merchant of record may be the platform itself. */
export const MARKETPLACE_DOMAINS = [
  "ebay.com",
  "etsy.com",
  "faire.com",
  "mercari.com",
  "poshmark.com",
] as const;

/** Sentinel entry in `approvedDomains` approving every undenied HTTPS store. */
export const ALL_STORES_WILDCARD = "*" as const;

/** Whether an approved-domains list approves every undenied HTTPS store. */
export const hasAllStoresApproval = (domains: readonly string[]): boolean =>
  domains.includes(ALL_STORES_WILDCARD);

const DOMAIN_PATTERN =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/u;

/**
 * A registrable host spelled one way: lowercase, no scheme, port, path, or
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

/** Whether a page host is covered by an approved-domains list (including `*`). */
export function isApprovedBrowserDomainList(
  host: string,
  approvedDomains: readonly string[],
): boolean {
  const normalized = normalizeBrowserDomain(host);
  if (!normalized) return false;
  return approvedDomains.some(
    (domain) =>
      domain === ALL_STORES_WILDCARD ||
      browserHostMatchesDomain(normalized, domain),
  );
}

/** Whether a Chrome host permission pattern covers a normalized store domain (or `*`). */
export function originCoversDomain(pattern: string, domain: string): boolean {
  const match = /^(?:https?|\*):\/\/([^/]+)\//u.exec(pattern);
  const host = match?.[1];
  if (!host) return false;
  if (host === "*") return true;
  if (domain === ALL_STORES_WILDCARD) return false;
  if (host.startsWith("*.")) {
    const base = host.slice(2).toLowerCase();
    return base === domain || browserHostMatchesDomain(domain, base);
  }
  const normalized = normalizeBrowserDomain(host);
  return (
    normalized !== null &&
    (normalized === domain || browserHostMatchesDomain(normalized, domain))
  );
}
