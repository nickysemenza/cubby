import { normalizeOrderKey } from "../purchase-order-identity";
import { sha256Hex } from "./sha256";

/**
 * Shared browser-companion domain, platform-host, and Chrome origin matching
 * helpers. Zero runtime dependencies so `@cubby/schemas`, `apps/web`, and the
 * MV3 extension (`apps/chrome`) all execute the exact same rules.
 */

/**
 * Platforms that take a restaurant's order themselves, so their own mail may
 * vouch for its receipt (`checkPlatformReceipt`). Add one only with the
 * member's approval. A platform where anyone can send mail never belongs here.
 */
export const ORDERING_PLATFORM_DOMAINS = [
  "order.online",
  "toasttab.com",
] as const;

/**
 * Shared commerce, hosting, and relay platforms whose bare domain can serve
 * unrelated merchants and therefore cannot identify one Vendor by itself.
 */
export const SHARED_COMMERCE_PLATFORM_DOMAINS = [
  ...ORDERING_PLATFORM_DOMAINS,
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

/** Whether a Chrome host permission pattern covers a normalized store domain (or `*`). */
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

const KNOWN_INDEX_TRACKING_PARAMS =
  /^(?:utm_[a-z0-9_]+|fbclid|gclid|msclkid|mc_cid|mc_eid|ref|ref_|referrer|src|source|from|tag|linkcode|psc|th|sr|qid|dib|dib_tag|keywords|sprefix|crid|pd_rd_[a-z0-9_]+|pf_rd_[a-z0-9_]+|content-id|hvadid|hvpos|hvnetw|hvrand|hvpone|hvptwo|hvqmt|hvdev|hvdvcmdl|hvlocint|hvlocphy|hvtargid|hydadcr|gad_source|s|sp_csd)$/iu;

const PRODUCT_ASIN_PATH =
  /(?:^|\/)(?:dp|gp\/product)\/([A-Z0-9]{10})(?:\/|$)/iu;

/**
 * Canonical HTTPS URL form for the offline `✓` badge hash index: strips
 * `www.`, fragments, trailing slashes, and tracking query parameters, then
 * sorts remaining query parameters deterministically.
 */
export function normalizeKnownUrl(
  raw: string | null | undefined,
): string | null {
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const host = url.hostname
    .toLowerCase()
    .replace(/^www\./u, "")
    .replace(/\.$/u, "");
  if (!host) return null;
  const path = url.pathname.replace(/\/+$/u, "") || "/";
  const entries = [...url.searchParams.entries()].filter(
    ([key]) => !KNOWN_INDEX_TRACKING_PARAMS.test(key),
  );
  entries.sort(([aKey, aVal], [bKey, bVal]) =>
    aKey === bKey ? aVal.localeCompare(bVal) : aKey.localeCompare(bKey),
  );
  const query =
    entries.length > 0
      ? `?${entries.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&")}`
      : "";
  return `${host}${path}${query}`;
}

/** Extract a 10-character product catalog ASIN from `/dp/<id>` or `/gp/product/<id>` paths. */
export function extractUrlAsin(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const match = PRODUCT_ASIN_PATH.exec(url.pathname);
  const code = match?.[1]?.toUpperCase();
  return code && /^[A-Z0-9]{10}$/u.test(code) ? code : null;
}

/** Offline `knownIndex` key for one member-owned order, or null when incomplete. */
export function knownOrderIndexKey(
  vendorAccount: string,
  orderId: string,
): string | null {
  const account = vendorAccount.trim();
  const key = normalizeOrderKey(orderId);
  return account && key ? `order:${account}:${key}` : null;
}

/** Opaque `knownIndex` sentinel indicating at least one order is indexed for this account. */
export function knownOrderAccountSentinelKey(
  vendorAccount: string,
): string | null {
  const account = vendorAccount.trim();
  return account ? `order-account:${account}` : null;
}

/** 16-hex-char SHA-256 prefix for one offline `knownIndex` key (`url:...`, `asin:...`, `gtin:...`, `order:...`, `order-account:...`). */
export async function knownIndexHash(key: string): Promise<string> {
  return (await sha256Hex(key)).slice(0, 16);
}
