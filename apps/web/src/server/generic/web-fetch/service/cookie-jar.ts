/**
 * The gateway's single-call cookie jar. It lives for one fetch only, is never
 * persisted, and replays a cookie only to hosts of the registrable domain
 * (eTLD+1) that set it, so a stateless token redirect such as
 * `/orders/<token>/authenticate?key=…` → 302 Set-Cookie → `/orders/<token>`
 * keeps its session while nothing leaks to another site.
 */

// Multi-label public suffixes Cubby meets; anything else uses its last two labels.
const MULTI_LABEL_SUFFIXES = new Set([
  "co.uk",
  "org.uk",
  "ac.uk",
  "gov.uk",
  "com.au",
  "net.au",
  "org.au",
  "co.nz",
  "co.jp",
  "com.br",
  "com.mx",
  "co.in",
  "com.cn",
  "com.sg",
  "myshopify.com",
]);

const IP_HOST = /^(?:\d{1,3}(?:\.\d{1,3}){3}|\[[0-9a-f:]+\])$/iu;

/** The registrable domain (eTLD+1) of a host name. */
function registrableDomain(hostname: string): string {
  const host = hostname.toLowerCase().replace(/\.$/u, "");
  if (IP_HOST.test(host)) return host;
  const labels = host.split(".");
  if (labels.length <= 2) return host;
  const suffix = labels.slice(-2).join(".");
  return MULTI_LABEL_SUFFIXES.has(suffix)
    ? labels.slice(-3).join(".")
    : labels.slice(-2).join(".");
}

type StoredCookie = { value: string };

export class EphemeralCookieJar {
  private readonly sites = new Map<string, Map<string, StoredCookie>>();

  /** Stores a response's Set-Cookie headers under the responding site. */
  store(url: URL, setCookies: readonly string[]): void {
    const site = registrableDomain(url.hostname);
    for (const header of setCookies) {
      const [pair, ...attributes] = header.split(";");
      const separator = pair?.indexOf("=") ?? -1;
      if (!pair || separator <= 0) continue;
      const name = pair.slice(0, separator).trim();
      const value = pair.slice(separator + 1).trim();
      let expired = false;
      let crossSite = false;
      for (const attribute of attributes) {
        const [rawKey, ...rest] = attribute.split("=");
        const key = rawKey?.trim().toLowerCase();
        const attributeValue = rest.join("=").trim();
        if (key === "domain" && attributeValue)
          crossSite =
            registrableDomain(attributeValue.replace(/^\./u, "")) !== site;
        if (key === "max-age" && Number(attributeValue) <= 0) expired = true;
        if (key === "expires") {
          const at = Date.parse(attributeValue);
          if (Number.isFinite(at) && at <= Date.now()) expired = true;
        }
      }
      // A Domain attribute naming another site is ignored, as a browser would.
      if (crossSite) continue;
      const cookies = this.sites.get(site) ?? new Map<string, StoredCookie>();
      if (expired) cookies.delete(name);
      else cookies.set(name, { value });
      this.sites.set(site, cookies);
    }
  }

  /** The Cookie header for a request, or null when its site set none. */
  header(url: URL): string | null {
    const cookies = this.sites.get(registrableDomain(url.hostname));
    if (!cookies?.size) return null;
    return [...cookies.entries()]
      .map(([name, cookie]) => `${name}=${cookie.value}`)
      .join("; ");
  }
}

/** Set-Cookie headers of a response, one per cookie. */
export function setCookieHeaders(headers: Headers): string[] {
  if (typeof headers.getSetCookie === "function") return headers.getSetCookie();
  const raw = headers.get("set-cookie");
  return raw ? [raw] : [];
}
