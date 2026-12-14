/**
 * Shared browser-companion domain, platform-host, deny-list, and Chrome origin
 * matching helpers. Zero runtime dependencies so `@cubby/schemas`, `apps/web`,
 * and the MV3 extension (`apps/chrome`) all execute the exact same rules.
 */

/**
 * Hosts the Browser Companion never reads, clips, badges, or describes to
 * Cubby, whatever a member approves: banks and brokerages, mail, sign-in/SSO,
 * workplace tools, patient portals, and government accounts. A member's own
 * `deniedDomains` extend this list; nothing removes an entry.
 */
export const BROWSER_COMPANION_BUILT_IN_DENIED_DOMAINS = [
  // Banks, cards, brokerages and payment apps.
  "ally.com",
  "americanexpress.com",
  "bankofamerica.com",
  "barclaycardus.com",
  "betterment.com",
  "capitalone.com",
  "card.apple.com",
  "cash.app",
  "chase.com",
  "citi.com",
  "citibank.com",
  "coinbase.com",
  "discover.com",
  "etrade.com",
  "fidelity.com",
  "marcus.com",
  "mint.intuit.com",
  "monarchmoney.com",
  "navyfederal.org",
  "paypal.com",
  "pnc.com",
  "robinhood.com",
  "schwab.com",
  "sofi.com",
  "synchrony.com",
  "tdbank.com",
  "usbank.com",
  "vanguard.com",
  "venmo.com",
  "wealthfront.com",
  "wellsfargo.com",
  "zellepay.com",
  // Mail and identity providers.
  "1password.com",
  "accounts.google.com",
  "appleid.apple.com",
  "auth0.com",
  "bitwarden.com",
  "duosecurity.com",
  "fastmail.com",
  "hey.com",
  "icloud.com",
  "idmsa.apple.com",
  "lastpass.com",
  "login.live.com",
  "login.microsoftonline.com",
  "mail.aol.com",
  "mail.google.com",
  "mail.yahoo.com",
  "okta.com",
  "oktapreview.com",
  "onelogin.com",
  "outlook.live.com",
  "outlook.office.com",
  "outlook.office365.com",
  "proton.me",
  "protonmail.com",
  // Workplace and internal tools.
  "atlassian.com",
  "atlassian.net",
  "calendar.google.com",
  "cloudflareaccess.com",
  "docs.google.com",
  "drive.google.com",
  "github.com",
  "gitlab.com",
  "myworkday.com",
  "notion.so",
  "salesforce.com",
  "slack.com",
  "workday.com",
  "zoom.us",
  // Healthcare and insurance portals.
  "aetna.com",
  "anthem.com",
  "bcbs.com",
  "cigna.com",
  "epic.com",
  "followmyhealth.com",
  "healthcare.gov",
  "kp.org",
  "labcorp.com",
  "mychart.com",
  "mychart.org",
  "myuhc.com",
  "onemedical.com",
  "patientportal.com",
  "questdiagnostics.com",
  "uhc.com",
  "zocdoc.com",
  // Government accounts.
  "irs.gov",
  "ssa.gov",
] as const;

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

/** Common two-label public suffixes that must never be treated as a store root. */
const TWO_LABEL_PUBLIC_SUFFIXES = new Set([
  "co.jp",
  "co.kr",
  "co.nz",
  "co.uk",
  "co.za",
  "com.au",
  "com.br",
  "com.cn",
  "com.mx",
  "com.sg",
  "org.uk",
]);

const SHARED_MULTI_MERCHANT_HOSTS = new Set<string>([
  ...SHARED_COMMERCE_PLATFORM_DOMAINS,
  ...MARKETPLACE_DOMAINS,
  ...TWO_LABEL_PUBLIC_SUFFIXES,
]);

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

/** Whether a Chrome host permission pattern covers a normalized store domain. */
export function originCoversDomain(pattern: string, domain: string): boolean {
  const match = /^(?:https?|\*):\/\/([^/]+)\//u.exec(pattern);
  const host = match?.[1];
  if (!host) return false;
  if (host === "*") return true;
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

/**
 * Whether `candidateHost` belongs to the same store as `pageHost` (exact host,
 * `www.` sibling, or storefront root of an `account.`/`accounts.`/`orders.`
 * subdomain on a non-platform host). Keeps third-party seller profiles and
 * multi-tenant platform siblings (e.g. `orders.wixsite.com` vs
 * `www.wixsite.com`) out of same-store product evidence.
 */
export function sameStoreHost(
  candidateHost: string,
  pageHost: string,
): boolean {
  const a = candidateHost.toLowerCase().replace(/\.$/u, "");
  const b = pageHost.toLowerCase().replace(/\.$/u, "");
  if (!a || !b) return false;
  if (a === b) return true;
  const isSharedRoot = (host: string) =>
    SHARED_MULTI_MERCHANT_HOSTS.has(host) ||
    [...SHARED_MULTI_MERCHANT_HOSTS].some((platform) => host === platform);
  if (
    (a === `www.${b}` && !isSharedRoot(b)) ||
    (b === `www.${a}` && !isSharedRoot(a))
  )
    return true;
  const pageBase = b.replace(/^(?:account|accounts|orders)\./u, "");
  if (
    pageBase !== b &&
    pageBase.includes(".") &&
    !isSharedRoot(pageBase) &&
    (a === pageBase || a === `www.${pageBase}`)
  )
    return true;
  return false;
}
