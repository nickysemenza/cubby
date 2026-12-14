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
function normalizedDomain(host: string): string {
  const clean = host.toLowerCase().replace(/\.$/u, "");
  const bare = clean.replace(/^www\./u, "");
  return bare.includes(".") ? bare : clean;
}

/**
 * Exact fallback approval scope when live Cubby context is unavailable:
 * strips one leading `www.` ONLY when a clean, non-`www.` multi-label domain
 * remains (`www.shop.example` → `shop.example`), and returns null for
 * repeated `www.www.*` hosts so the displayed label never diverges from the
 * scope Cubby receives.
 */
export function exactApprovalDomain(host: string): string | null {
  const clean = host.toLowerCase().replace(/\.$/u, "");
  const bare = clean.replace(/^www\./u, "");
  if (!bare.includes(".") || bare.startsWith("www.")) return null;
  return bare;
}

/** Second-level labels under a two-letter country code (`co.uk`, `com.au`). */
const COUNTRY_SECOND_LEVEL =
  /^(?:co|com|org|net|ac|gov|edu|ne|or|go|ltd|plc)$/u;
/**
 * Shared storefront platforms, marketplaces and multi-tenant hosting suffixes:
 * one tenant's subdomain is its own store, never the whole platform or a
 * sibling tenant (`alpha.pages.dev` and `beta.pages.dev` are distinct).
 */
const MULTI_MERCHANT = new Set([
  "appspot.com",
  "azurewebsites.net",
  "bigcartel.com",
  "bigcommerce.com",
  "blogspot.com",
  "cloudfront.net",
  "ebay.com",
  "ecwid.com",
  "etsy.com",
  "exploretock.com",
  "faire.com",
  "firebaseapp.com",
  "fly.dev",
  "github.io",
  "gitlab.io",
  "gumroad.com",
  "herokuapp.com",
  "medium.com",
  "mercari.com",
  "myshopify.com",
  "netlify.app",
  "notion.site",
  "onrender.com",
  "order.online",
  "pages.dev",
  "poshmark.com",
  "r2.dev",
  "railway.app",
  "shop.app",
  "shopify.com",
  "square.site",
  "squarespace.com",
  "storenvy.com",
  "substack.com",
  "tumblr.com",
  "vercel.app",
  "web.app",
  "webflow.io",
  "weebly.com",
  "wixsite.com",
  "wordpress.com",
  "workers.dev",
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
  if (labels.length >= 3) {
    const prefix = labels.slice(0, -take);
    if (/^s3(?:[.-]|$)/u.test(prefix[0] ?? "")) return null;
    if (prefix.slice(1).some((label) => /^s3(?:[.-]|$)/u.test(label)))
      return labels.join(".");
  }
  if (!MULTI_MERCHANT.has(site)) return site;
  return labels.length > take ? labels.slice(-take - 1).join(".") : null;
}

/** Whether two hosts are the same normalized hostname (stripping one `www.`). */
export function sameNormalizedHost(left: string, right: string): boolean {
  const a = normalizedDomain(left);
  return a.includes(".") && a === normalizedDomain(right);
}

/** Whether two hosts belong to the same store scope. */
export function sameStore(left: string, right: string): boolean {
  const a = storeSite(left);
  return a !== null && a === storeSite(right);
}

/** Path or query words that perform an action, sign in, or carry a secret. */
const UNSAFE_LINK_WORD =
  /(?:^|[^a-z])(?:cancel|delete|remove|logout|log-out|signout|sign-out|unsubscribe|reorder|buy|checkout|cart|return|refund|confirm|approve|verify|reset|token|auth|login|log-in|signin|sign-in|oauth|sso|magic)(?:s|ed|ing)?(?:[^a-z]|$)/iu;
/** Query keys that carry a session, signature or contact detail. */
const SECRET_QUERY_KEY =
  /^(?:token|sig|signature|auth|key|secret|password|session|email|code)$|token|signature|secret|password|session/iu;
const EMAIL = /[^\s@/?&=]+@[^\s@/?&=]+\.[a-z]{2,}/iu;

const STILL_ENCODED = /%[0-9a-f]{2}/iu;

function hasControl(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/**
 * Every spelling of `value` decoded up to twice (`%252F` → `%2F` → `/`), or
 * null when an escape is malformed, a control character appears, or residual
 * percent-encoding remains after the second round.
 */
function decodedForms(value: string): string[] | null {
  const forms = [value];
  let current = value;
  for (let round = 0; round < 2; round++) {
    if (!current.includes("%")) break;
    try {
      current = decodeURIComponent(current);
    } catch {
      return null;
    }
    forms.push(current);
  }
  if (STILL_ENCODED.test(current) || forms.some(hasControl)) return null;
  return forms;
}

/**
 * Whether `rawUrl` is a safe order detail link to open from the order list
 * at `listUrl`: HTTPS on the list's own store scope, no credentials, not
 * denied, and neither its path nor any query key or value (decoded up to
 * twice; malformed or still-encoded escapes fail) names an action, a sign-in,
 * a secret or an email address.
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
  const pathForms = decodedForms(url.pathname);
  if (
    !pathForms ||
    pathForms.some(
      (form) =>
        UNSAFE_LINK_WORD.test(form) || EMAIL.test(form) || form.includes("@"),
    )
  )
    return false;
  const rawQuery = url.search.startsWith("?") ? url.search.slice(1) : "";
  if (!rawQuery) return true;
  const searchForms = decodedForms(url.search);
  if (
    !searchForms ||
    searchForms.some(
      (form) =>
        UNSAFE_LINK_WORD.test(form) || EMAIL.test(form) || form.includes("@"),
    )
  )
    return false;
  for (const pair of rawQuery.split("&")) {
    const eq = pair.indexOf("=");
    const rawKey = (eq === -1 ? pair : pair.slice(0, eq)).replace(/\+/gu, " ");
    const rawVal = (eq === -1 ? "" : pair.slice(eq + 1)).replace(/\+/gu, " ");
    const keyForms = decodedForms(rawKey);
    const valForms = decodedForms(rawVal);
    if (
      !keyForms ||
      !valForms ||
      keyForms.some(
        (form) =>
          SECRET_QUERY_KEY.test(form) ||
          UNSAFE_LINK_WORD.test(form) ||
          EMAIL.test(form) ||
          form.includes("@"),
      ) ||
      valForms.some(
        (form) =>
          UNSAFE_LINK_WORD.test(form) || EMAIL.test(form) || form.includes("@"),
      )
    )
      return false;
  }
  return true;
}
