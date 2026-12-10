/**
 * What a web-fetch trace may keep: query values that act as credentials
 * (`key`, `token`, `sig`, `auth`, `utm_*`, `_kx`, `qs`, …), any opaque query
 * value (a click wrapper's `upn=`) and long opaque path tokens (an order-status or click-wrapper path) are masked before a URL or a
 * preview reaches the egress store, a log or the operator console.
 */

const SECRET_PARAM =
  /^(?:k|e|t|c|q?s|key|token|sig|signature|auth|hash|secret|session|sid|code|state|email|uid|user|_kx|mc_eid|utm_[a-z]+)$|token|secret|signature|password|email|auth|session/iu;

/** A path segment long and opaque enough to be a bearer token. */
const OPAQUE_SEGMENT = /^[A-Za-z0-9_-]{20,}$/u;
const isOpaque = (segment: string) =>
  OPAQUE_SEGMENT.test(segment) &&
  /\d/u.test(segment) &&
  /[A-Za-z]/u.test(segment) &&
  // Ordinary slugs separate words; a token is one unbroken run.
  !/^[a-z]+(?:-[a-z0-9]+){2,}$/u.test(segment);

/** A query value opaque enough to be a token, whatever its parameter name. */
const OPAQUE_VALUE = /^[A-Za-z0-9_.~+/=%-]{20,}$/u;
const isOpaqueValue = (value: string) =>
  OPAQUE_VALUE.test(value) && /\d/u.test(value) && /[A-Za-z]/u.test(value);

/** The URL with credentials, secret query values and opaque path tokens masked. */
export function redactWebUrl(href: string): string {
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    // SILENT: an unparseable address is replaced entirely, never echoed.
    return "[unparseable url]";
  }
  if (url.protocol !== "https:" && url.protocol !== "http:")
    return "[unsupported url]";
  url.username = "";
  url.password = "";
  url.hash = "";
  for (const name of Array.from(new Set(url.searchParams.keys())))
    if (
      SECRET_PARAM.test(name) ||
      url.searchParams.getAll(name).some(isOpaqueValue)
    )
      url.searchParams.set(name, "…");
  url.pathname = url.pathname
    .split("/")
    .map((segment) => (isOpaque(segment) ? `…${segment.slice(-4)}` : segment))
    .join("/");
  return url.toString();
}

/** True when nothing in the URL needed masking: safe to keep for a replay. */
export function isUntokenizedUrl(href: string): boolean {
  try {
    const url = new URL(href);
    url.hash = "";
    return redactWebUrl(href) === url.toString();
  } catch {
    // SILENT: an unparseable address is never replayable.
    return false;
  }
}

const URL_IN_TEXT = /https?:\/\/[^\s<>"')\]]+/giu;
const LONG_HEX = /\b[0-9a-f]{32,}\b/giu;

/** Preview text with every printed URL redacted and long hex tokens masked. */
export function redactPreview(text: string, maxChars: number): string {
  return text
    .slice(0, maxChars * 2)
    .replace(URL_IN_TEXT, (match) => redactWebUrl(match))
    .replace(LONG_HEX, (match) => `…${match.slice(-4)}`)
    .slice(0, maxChars);
}
