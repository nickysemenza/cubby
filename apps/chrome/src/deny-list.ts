import {
  MARKETPLACE_DOMAINS,
  SHARED_COMMERCE_PLATFORM_DOMAINS,
} from "@cubby/schemas/values/browser-domains";
import {
  decodedForms,
  unsafeLinkWord,
} from "@cubby/schemas/values/safe-page-url";
/**
 * Pages the extension leaves alone: non-https protocols, local/private hosts,
 * explicit auth endpoints (`/login`, `/oauth`, etc.) and any member-supplied
 * `extraDenied` list. No hardcoded site blocklist is applied.
 */

/** Leading host labels that mark a dedicated sign-in or internal host. */
const DENIED_HOST_PREFIXES = ["login.", "signin.", "auth.", "sso.", "idp."];
const DENIED_HOST_SUFFIXES = [
  ".internal",
  ".local",
  ".localhost",
  ".arpa",
  ".corp",
  ".lan",
  ".intranet",
];
/** Sign-in, OAuth and account-security paths on any host. */
const DENIED_PATH =
  /\/(?:oauth2?|authorize|saml|sso|openid|signin|sign-in|login|logon|mfa|2fa|checkpoint|challenge|captcha|password|account\/security)(?:[/?#.]|$)/iu;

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
  if (extraDenied.some((domain) => hostMatches(host, domain))) return true;
  return DENIED_PATH.test(url.pathname);
}

/** Only for handing an existing inactive tab to its owner. This must never
 * grant permission to read a sign-in page, follow a link or open a new tab. */
export function verificationDestination(
  source: string,
  landed: string,
  denied: readonly string[],
) {
  const from = URL.parse(source);
  const to = URL.parse(landed);
  if (
    !from ||
    !to ||
    isDeniedUrl(source, denied) ||
    to.protocol !== "https:" ||
    to.username ||
    to.password ||
    to.port ||
    denied.some((domain) => hostMatches(to.hostname, domain))
  )
    return false;
  if (from.origin === to.origin) return true;
  // Match a dedicated identity host under the exact enrolled domain. Never
  // infer a common parent from arbitrary sibling or tenant subdomains.
  const base = normalizedDomain(from.hostname);
  return (
    base.includes(".") &&
    DENIED_HOST_PREFIXES.some((prefix) => to.hostname === prefix + base)
  );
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
export function storeSite(host: string): string | null {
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

/** Whether two hosts belong to the same store scope. */
function sameStore(left: string, right: string): boolean {
  const a = storeSite(left);
  return a !== null && a === storeSite(right);
}

export function isSharedCommercePage(page: string): boolean {
  const domain = displayDomain(page);
  return SHARED_COMMERCE_PLATFORM_DOMAINS.some((host) => host === domain);
}

/** A platform hosting unrelated shops cannot stand in for a store.
 * Marketplace order history can belong to the platform itself. */
export function orderLinkDomain(page: string): string | undefined {
  if (isSharedCommercePage(page)) return undefined;
  const domain = displayDomain(page);
  return storeSite(domain) ||
    MARKETPLACE_DOMAINS.some((host) => host === domain)
    ? domain
    : undefined;
}

/** Query keys that carry a session, signature or contact detail. */
const SECRET_QUERY_KEY =
  /^(?:token|sig|signature|auth|key|secret|password|session|email|code)$|token|signature|secret|password|session/iu;
const EMAIL = /[^\s@/?&=]+@[^\s@/?&=]+\.[a-z]{2,}/iu;

/**
 * Whether `rawUrl` is a safe order detail link to open from the order list
 * at `listUrl`: HTTPS in the store scope (exact origin for ordinary observed links),
 * with no credentials or denied URLs. Check the path, query keys and
 * values for actions, sign-in, secrets and email addresses. Decode up to
 * twice and reject malformed or still-encoded escapes.
 */
export function safeOrderDetailUrl(
  rawUrl: string,
  listUrl: string,
  extraDenied: readonly string[] = [],
  scope: "store" | "observed" = "store",
  printedOrderId?: string,
): boolean {
  if (!URL.canParse(rawUrl) || !URL.canParse(listUrl)) return false;
  const url = new URL(rawUrl);
  const list = new URL(listUrl);
  const domain = orderLinkDomain(listUrl);
  const pairedDetail =
    printedOrderId &&
    domain &&
    url.hostname.endsWith("." + domain) &&
    url.searchParams.get("orderId") === printedOrderId;
  if (
    url.protocol !== "https:" ||
    list.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.port ||
    isDeniedUrl(url.href, extraDenied) ||
    // Only a paired order reference from a commanded read may cross hosts.
    // This never extends the store scope for unattended checks.
    (scope === "observed"
      ? (url.origin !== list.origin && !pairedDetail) ||
        (storeSite(url.hostname) === null &&
          !MULTI_MERCHANT.has(normalizedDomain(url.hostname)))
      : !sameStore(url.hostname, list.hostname))
  )
    return false;
  const pathForms = decodedForms(url.pathname);
  if (
    !pathForms ||
    pathForms.some(
      (form) => unsafeLinkWord(form) || EMAIL.test(form) || form.includes("@"),
    )
  )
    return false;
  const rawQuery = url.search.startsWith("?") ? url.search.slice(1) : "";
  if (!rawQuery) return true;
  const searchForms = decodedForms(url.search);
  if (
    !searchForms ||
    searchForms.some(
      (form) => unsafeLinkWord(form) || EMAIL.test(form) || form.includes("@"),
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
          unsafeLinkWord(form) ||
          EMAIL.test(form) ||
          form.includes("@"),
      ) ||
      valForms.some(
        (form) =>
          unsafeLinkWord(form) || EMAIL.test(form) || form.includes("@"),
      )
    )
      return false;
  }
  return true;
}
