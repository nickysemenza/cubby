import { normalizeBrowserDomain } from "./browser-domains";

/**
 * The only query parameters a stored or reopened page may carry: read-only
 * identifiers of an order, listing or variant. Any other parameter (a token,
 * signature, email, tracking tag, redirect target, or an action such as
 * `action=cancel`) refuses the URL.
 */
const READ_ONLY_PARAMS: ReadonlySet<string> = new Set([
  "page",
  "id",
  "orderid",
  "order_id",
  "ordernumber",
  "order_number",
  "sku",
  "v",
  "variant",
  "region_country",
]);
const REDIRECT_PATH = /\/(?:redirect|redir|track|click|r|l|out|go)(?:\/|$)/iu;
/**
 * A path segment that performs an action or signs in rather than showing a
 * page.
 */
const ACTION_PATH =
  /\/(?:cancel|refund|delete|remove|logout|log-out|signout|sign-out|login|log-in|signin|sign-in|oauth|sso|auth|unsubscribe|return-items?|start-return|reorder|checkout|approve|confirm|submit|reset|subscribe|purchase-now|buy-now|add-to-cart|send|pay-now)(?:[/_.-]|$)/iu;
const ACTION_VALUE =
  /(?:^|[^a-z])(?:cancel|refund|delete|remove|logout|log-out|signout|sign-out|login|log-in|signin|sign-in|oauth|sso|auth|unsubscribe|return-items?|start-return|reorder|checkout|approve|confirm|submit|reset|subscribe|purchase-now|buy-now|add-to-cart|send|pay-now)(?:[^a-z]|$)/iu;
/** Any `@` character (email or userinfo) anywhere in a decoded path or query. */
const HAS_AT = /@/u;
/** Whether a decoded value carries a C0 control character or DEL. */
function hasControl(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}
const STILL_ENCODED = /%[0-9a-f]{2}/iu;
/** Percent-decoding rounds read before a still-encoded value is refused. */
const MAX_DECODE_ROUNDS = 2;

/**
 * Every spelling of a value up to {@link MAX_DECODE_ROUNDS} percent-decodes
 * (`%2563ancel` → `%63ancel` → `cancel`), or null when it is malformed,
 * carries a control character or is still encoded after the last round.
 */
export function decodedForms(value: string): string[] | null {
  const forms = [value];
  let current = value;
  for (let round = 0; round < MAX_DECODE_ROUNDS; round++) {
    if (!current.includes("%")) break;
    try {
      current = decodeURIComponent(current);
    } catch {
      return null;
    }
    forms.push(current);
  }
  if (STILL_ENCODED.test(current)) return null;
  return forms.some(hasControl) ? null : forms;
}

/**
 * A URL Cubby may store or open later: HTTPS, no credentials or port, not a
 * redirect, click-tracking or action path (checked on every decoded spelling
 * of the path, so `%2Fcancel` or `%63ancel` is still an action), only
 * allowlisted read-only query parameters, and no email address in any path
 * segment or parameter. Returns the URL without its fragment, or null.
 */
export function verifiedPageUrl(value: string): string | null {
  const url = URL.parse(value);
  if (
    !url ||
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.port ||
    !normalizeBrowserDomain(url.hostname)
  )
    return null;
  const paths = decodedForms(url.pathname);
  if (
    !paths ||
    paths.some(
      (path) =>
        REDIRECT_PATH.test(path) || ACTION_PATH.test(path) || HAS_AT.test(path),
    )
  )
    return null;
  // Inspect raw query tokens BEFORE URLSearchParams replaces malformed `%FF`
  // with U+FFFD, so invalid escapes are always refused.
  const rawQuery = url.search.startsWith("?") ? url.search.slice(1) : "";
  if (rawQuery) {
    const seen = new Set<string>();
    for (const pair of rawQuery.split("&")) {
      const eq = pair.indexOf("=");
      const rawName = (eq === -1 ? pair : pair.slice(0, eq)).replace(
        /\+/gu,
        " ",
      );
      const rawParam = (eq === -1 ? "" : pair.slice(eq + 1)).replace(
        /\+/gu,
        " ",
      );
      const names = decodedForms(rawName);
      const values = decodedForms(rawParam);
      const key = rawName.toLowerCase();
      if (
        seen.has(key) ||
        (key === "page" && !/^[1-9][0-9]{0,5}$/u.test(rawParam))
      )
        return null;
      seen.add(key);
      if (
        !names ||
        !values ||
        names.some((key) => !READ_ONLY_PARAMS.has(key.toLowerCase())) ||
        values.some(
          (form) =>
            HAS_AT.test(form) ||
            form.includes("://") ||
            ACTION_VALUE.test(form) ||
            (form.includes("/") &&
              (REDIRECT_PATH.test(form) || ACTION_PATH.test(`/${form}`))),
        )
      )
        return null;
    }
  }
  url.hash = "";
  return url.href;
}
