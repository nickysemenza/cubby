/**
 * Pages the extension never reads, clips, badges or describes to Cubby.
 *
 * The built-in list covers banks and brokerages, mail, sign-in and OAuth
 * screens, work and internal tools, and healthcare portals. Cubby's
 * `effectiveDeniedDomains` (the member's own list merged with Cubby's) is
 * added on top. Every feature checks `isDeniedUrl` before it runs a script in
 * a tab or sends a URL to Cubby; a page that fails the check is invisible to
 * the extension.
 */
const BUILT_IN_DENIED_DOMAINS = [
  // Banks, cards, brokerages and payment apps.
  "chase.com",
  "bankofamerica.com",
  "wellsfargo.com",
  "citi.com",
  "citibank.com",
  "capitalone.com",
  "usbank.com",
  "pnc.com",
  "tdbank.com",
  "schwab.com",
  "fidelity.com",
  "vanguard.com",
  "americanexpress.com",
  "discover.com",
  "ally.com",
  "sofi.com",
  "marcus.com",
  "synchrony.com",
  "barclaycardus.com",
  "navyfederal.org",
  "etrade.com",
  "robinhood.com",
  "wealthfront.com",
  "betterment.com",
  "coinbase.com",
  "paypal.com",
  "venmo.com",
  "zellepay.com",
  "cash.app",
  "monarchmoney.com",
  "mint.intuit.com",
  "card.apple.com",
  // Mail.
  "mail.google.com",
  "outlook.live.com",
  "outlook.office.com",
  "outlook.office365.com",
  "mail.yahoo.com",
  "mail.aol.com",
  "icloud.com",
  "proton.me",
  "protonmail.com",
  "fastmail.com",
  "hey.com",
  // Sign-in and identity providers.
  "accounts.google.com",
  "login.microsoftonline.com",
  "login.live.com",
  "appleid.apple.com",
  "idmsa.apple.com",
  "okta.com",
  "oktapreview.com",
  "auth0.com",
  "onelogin.com",
  "duosecurity.com",
  "1password.com",
  "lastpass.com",
  "bitwarden.com",
  // Work and internal tools.
  "slack.com",
  "atlassian.net",
  "atlassian.com",
  "notion.so",
  "docs.google.com",
  "drive.google.com",
  "calendar.google.com",
  "zoom.us",
  "myworkday.com",
  "workday.com",
  "salesforce.com",
  "cloudflareaccess.com",
  "github.com",
  "gitlab.com",
  // Healthcare and insurance portals.
  "mychart.com",
  "mychart.org",
  "kp.org",
  "epic.com",
  "anthem.com",
  "aetna.com",
  "uhc.com",
  "myuhc.com",
  "cigna.com",
  "bcbs.com",
  "healthcare.gov",
  "zocdoc.com",
  "onemedical.com",
  "labcorp.com",
  "questdiagnostics.com",
  "followmyhealth.com",
  "patientportal.com",
] as const;

/** Leading host labels that mark a sign-in or internal host anywhere. */
const DENIED_HOST_PREFIXES = [
  "login.",
  "signin.",
  "auth.",
  "sso.",
  "accounts.",
  "id.",
  "idp.",
  "mail.",
  "webmail.",
  "intranet.",
  "internal.",
  "vpn.",
  "mychart.",
];
const DENIED_HOST_SUFFIXES = [
  ".internal",
  ".local",
  ".corp",
  ".lan",
  ".intranet",
];
/** Sign-in, OAuth and account-security paths on any host. */
const DENIED_PATH =
  /\/(?:oauth2?|authorize|saml|sso|openid|signin|sign-in|login|logon|mfa|2fa|password|account\/security)(?:[/?#.]|$)/iu;

export function hostOf(rawUrl: string): string | null {
  try {
    return new URL(rawUrl).hostname.toLowerCase().replace(/\.$/u, "");
  } catch {
    return null;
  }
}

/** True when `host` is `domain` or one of its subdomains. */
export function hostMatches(host: string, domain: string): boolean {
  const normalized = domain.toLowerCase().replace(/^\*?\./u, "");
  return host === normalized || host.endsWith("." + normalized);
}

/** The registrable-ish domain shown to the member, e.g. `www.shop.com` → `shop.com`. */
export function displayDomain(rawUrl: string): string {
  const host = hostOf(rawUrl) ?? "";
  return host.replace(/^www\./u, "");
}

const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/u;

/**
 * Whether the extension must leave `rawUrl` alone. Non-https pages, IP and
 * private hosts, the built-in list and `extraDenied` (Cubby's effective list)
 * are all denied.
 */
export function isDeniedUrl(
  rawUrl: string | undefined,
  extraDenied: readonly string[] = [],
): boolean {
  if (!rawUrl) return true;
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return true;
  }
  if (url.protocol !== "https:" || url.username || url.password) return true;
  const host = url.hostname.toLowerCase().replace(/\.$/u, "");
  if (!host.includes(".") || IPV4.test(host) || host.startsWith("["))
    return true;
  if (DENIED_HOST_PREFIXES.some((prefix) => host.startsWith(prefix)))
    return true;
  if (DENIED_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))) return true;
  if (
    [...BUILT_IN_DENIED_DOMAINS, ...extraDenied].some((domain) =>
      hostMatches(host, domain),
    )
  )
    return true;
  return DENIED_PATH.test(url.pathname);
}

/**
 * `host` as Cubby normalizes a domain: lower case, no trailing dot, and a
 * leading `www.` dropped only when a multi-label domain remains, so
 * `www.shop.example` is `shop.example` while `www.example` stays whole.
 */
export function normalizedDomain(host: string): string {
  const clean = host.toLowerCase().replace(/\.$/u, "");
  const bare = clean.replace(/^www\./u, "");
  return bare.includes(".") ? bare : clean;
}

/** Second-level labels under a two-letter country code (`co.uk`, `com.au`). */
const COUNTRY_SECOND_LEVEL =
  /^(?:co|com|org|net|ac|gov|edu|ne|or|go|ltd|plc)$/u;
/**
 * Shared storefront platforms and marketplaces, as Cubby's store scope names
 * them: one tenant's subdomain is its own store, never the whole platform.
 */
const MULTI_MERCHANT = new Set([
  "bigcartel.com",
  "bigcommerce.com",
  "ebay.com",
  "ecwid.com",
  "etsy.com",
  "exploretock.com",
  "faire.com",
  "gumroad.com",
  "mercari.com",
  "myshopify.com",
  "order.online",
  "poshmark.com",
  "shop.app",
  "shopify.com",
  "square.site",
  "storenvy.com",
  "weebly.com",
]);

/**
 * The store scope of `host`, as Cubby's `sameStoreOrigin` compares two hosts:
 * its registrable domain (`account.shop.example` → `shop.example`), or the
 * tenant's own subdomain on a shared platform. Null for an IP or one label.
 */
function storeSite(host: string): string | null {
  const labels = normalizedDomain(host).split(".");
  if (labels.length < 2 || labels.some((label) => !label)) return null;
  if (labels.every((label) => /^\d+$/u.test(label))) return null;
  const country =
    labels.length > 2 &&
    labels.at(-1)!.length === 2 &&
    COUNTRY_SECOND_LEVEL.test(labels.at(-2)!);
  const take = country ? 3 : 2;
  const site = labels.slice(-take).join(".");
  if (!MULTI_MERCHANT.has(site)) return site;
  return labels.length > take ? labels.slice(-take - 1).join(".") : null;
}

/** Whether two hosts belong to the same store scope. */
export function sameStore(left: string, right: string): boolean {
  const a = storeSite(left);
  return a !== null && a === storeSite(right);
}

/** Path or query words that perform an action, sign in, or carry a secret. */
const UNSAFE_LINK_WORD =
  /(?:^|[^a-z])(?:cancel|delete|logout|log-out|signout|sign-out|unsubscribe|reorder|buy|checkout|cart|return|refund|confirm|approve|verify|reset|token|auth|login|log-in|signin|sign-in|oauth|sso|magic)(?:s|ed|ing)?(?:[^a-z]|$)/iu;
/** Query keys that carry a session, signature or contact detail. */
const SECRET_QUERY_KEY =
  /^(?:token|sig|signature|auth|key|secret|password|session|email|code)$|token|signature|secret|password|session/iu;
const EMAIL = /[^\s@/?&=]+@[^\s@/?&=]+\.[a-z]{2,}/iu;

/**
 * `value` decoded up to twice (`%252F` is `/`), or null when an escape is
 * malformed: an unreadable link is never followed.
 */
function decodeTwice(value: string): string | null {
  let decoded = value;
  for (let round = 0; round < 2; round++) {
    if (!decoded.includes("%")) break;
    try {
      decoded = decodeURIComponent(decoded);
    } catch {
      return null;
    }
  }
  return decoded;
}

/**
 * Whether `rawUrl` is a safe order detail link to open from the order list
 * at `listUrl`: HTTPS on the list's own store scope, no credentials, not
 * denied, and neither its path nor any query key or value (decoded up to
 * twice; a malformed escape fails) names an action, a sign-in, a secret or an
 * email address.
 */
export function safeOrderDetailUrl(
  rawUrl: string,
  listUrl: string,
  extraDenied: readonly string[] = [],
): boolean {
  if (!URL.canParse(rawUrl) || !URL.canParse(listUrl)) return false;
  const url = new URL(rawUrl);
  const list = new URL(listUrl);
  if (
    url.protocol !== "https:" ||
    list.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.port ||
    isDeniedUrl(url.href, extraDenied) ||
    !sameStore(url.hostname, list.hostname)
  )
    return false;
  const parts = [url.pathname];
  for (const [key, value] of url.searchParams) {
    if (SECRET_QUERY_KEY.test(key)) return false;
    parts.push(key, value);
  }
  // The raw query too, so an escaped `&` or `=` cannot hide a key.
  parts.push(url.search);
  for (const part of parts) {
    const decoded = decodeTwice(part);
    if (decoded === null) return false;
    if (UNSAFE_LINK_WORD.test(decoded) || EMAIL.test(decoded)) return false;
    if (decoded.includes("@")) return false;
  }
  return true;
}
