import { sha256Hex } from "./sha256";

/**
 * Shared browser-companion domain and platform-host matching helpers. Zero
 * runtime dependencies so `@cubby/schemas`, `apps/web`, and the MV3 extension
 * (`apps/chrome`) all execute the exact same rules.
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
  "toasttab.com",
  "webflow.io",
  "weebly.com",
  "wix.com",
  "wixsite.com",
  "wordpress.com",
] as const;

/** Hosts that give each customer a subdomain. Unlike the commerce platforms,
 * the bare domain can be a Vendor itself. */
export const TENANT_HOST_DOMAINS = [
  "appspot.com",
  "azurewebsites.net",
  "beehiiv.com",
  "firebaseapp.com",
  "fly.dev",
  "gitlab.io",
  "herokuapp.com",
  "medium.com",
  "mybigcommerce.com",
  "netlify.app",
  "notion.site",
  "onrender.com",
  "r2.dev",
  "railway.app",
  "substack.com",
  "tumblr.com",
  "vercel.app",
  "web.app",
  "workers.dev",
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

const KNOWN_INDEX_TRACKING_PARAMS =
  /^(?:utm_[a-z0-9_]+|fbclid|gclid|msclkid|mc_cid|mc_eid|ref|ref_|referrer|src|source|from|tag|linkcode|psc|th|sr|qid|dib|dib_tag|keywords|sprefix|crid|pd_rd_[a-z0-9_]+|pf_rd_[a-z0-9_]+|content-id|hvadid|hvpos|hvnetw|hvrand|hvpone|hvptwo|hvqmt|hvdev|hvdvcmdl|hvlocint|hvlocphy|hvtargid|hydadcr|gad_source|s|sp_csd)$/iu;

const PRODUCT_ASIN_PATH =
  /(?:^|\/)(?:dp|gp\/product)\/([A-Z0-9]{10})(?:\/|$)/iu;

const compareCodeUnits = (a: string, b: string): number =>
  a < b ? -1 : a > b ? 1 : 0;

/**
 * Canonical HTTPS URL form for the offline `✓` badge hash index: strips
 * `www.`, fragments, trailing slashes, and tracking query parameters, then
 * sorts remaining query parameters deterministically by UTF-16 code units so
 * server and extension hashes match across every runtime locale.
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
    aKey === bKey ? compareCodeUnits(aVal, bVal) : compareCodeUnits(aKey, bKey),
  );
  const query =
    entries.length > 0
      ? `?${entries.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&")}`
      : "";
  return `${host}${path}${query}`;
}

const ASIN_DOMAINS = [
  "amazon.com",
  "amazon.ca",
  "amazon.co.uk",
  "amazon.co.jp",
  "amazon.com.au",
  "amazon.com.mx",
  "amazon.com.br",
  "amazon.de",
  "amazon.fr",
  "amazon.it",
  "amazon.es",
  "amazon.nl",
  "amazon.se",
  "amazon.pl",
  "amazon.sg",
  "amazon.ae",
  "amazon.sa",
  "amazon.in",
  "amazon.eg",
] as const;

/**
 * Extract a 10-character ASIN from `/dp/<id>` or `/gp/product/<id>` paths only
 * on explicit Amazon retail domains so unrelated stores never collide with or
 * mint global ASIN identities.
 */
export function extractUrlAsin(raw: string | null | undefined): string | null {
  const url = raw ? URL.parse(raw.trim()) : null;
  if (url?.protocol !== "https:" && url?.protocol !== "http:") return null;
  const host = url.hostname.toLowerCase().replace(/\.$/u, "");
  const usesAsins = ASIN_DOMAINS.some((domain) =>
    browserHostMatchesDomain(host, domain),
  );
  return usesAsins
    ? (PRODUCT_ASIN_PATH.exec(url.pathname)?.[1]?.toUpperCase() ?? null)
    : null;
}

/** 16-hex-char SHA-256 prefix for one offline `knownIndex` key (`url:...`, `asin:...`). */
export async function knownIndexHash(key: string): Promise<string> {
  return (await sha256Hex(key)).slice(0, 16);
}
