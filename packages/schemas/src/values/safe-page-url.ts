import { normalizeBrowserDomain } from "./browser-domains";

/** Parts of a long order list. Read-only only on the list's own address. */
const LIST_PARAMS = [
  "year",
  "month",
  "period",
  "range",
  "timefilter",
  "status",
  "filter",
  "tab",
  "view",
  "offset",
  "startindex",
] as const;
/** Which part of a page an address shows. Pi's reader follows these too. */
export const PAGE_VIEW_PARAMS = [
  ...LIST_PARAMS,
  "page",
  "id",
  "orderid",
  "order_id",
  "ordernumber",
  "order_number",
  "sku",
  "v",
  "variant",
  "color",
  "colour",
  "size",
  "style",
] as const;
/**
 * The only query parameters a stored or reopened page may carry: read-only
 * identifiers of an order, listing or variant, or a part of a list. Any other
 * parameter (a token, signature, email, tracking tag, redirect target, or an
 * action such as `action=cancel`) refuses the URL.
 */
const READ_ONLY_PARAMS: ReadonlySet<string> = new Set([
  ...PAGE_VIEW_PARAMS,
  "purchaseorderid",
  "region_country",
]);
const ORDER_LIST_PATH =
  /^(?!.*(?:order|purchase|histor|transaction|receipt|invoice)[^/]*\/.*\d).*(?:orders|purchases|history|transactions|receipts|invoices)\/*$/iu;
const REDIRECT_PATH = /\/(?:redirect|redir|track|click|r|l|out|go)(?:\/|$)/iu;
// Share forbidden operations between decoded path segments and query values.
// Match route boundaries so that e.g. payment history remains readable.
const UNSAFE_LINK_WORD =
  /(?:^|[^a-z])(?:cancel|refund|delete|remove|log[-_]?out|sign[-_]?out|log[-_]?in|sign[-_]?in|oauth|sso|auth|unsubscribe|return|start[-_]?return|reorder|checkout|approve|confirm|submit|reset|subscribe|purchase[-_]?now|place[-_]?order|buy|cart|add[-_]?to[-_]?cart|send|pay|message|edit|update|write|save|change|verify|token|magic)(?:s|ed|ing)?(?:[^a-z]|$)/iu;

export function unsafeLinkWord(decoded: string): boolean {
  return UNSAFE_LINK_WORD.test(decoded);
}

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
  return forms.some((form) => hasControl(form) || form.includes("\\"))
    ? null
    : forms;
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
        REDIRECT_PATH.test(path) || unsafeLinkWord(path) || HAS_AT.test(path),
    )
  )
    return null;
  // Inspect raw query tokens BEFORE URLSearchParams replaces malformed `%FF`
  // with U+FFFD, so invalid escapes are always refused.
  const rawQuery = url.search.startsWith("?") ? url.search.slice(1) : "";
  if (rawQuery) {
    // A secondary purchase reference is meaningful only alongside the
    // order identifier. Keep the pair intact or refuse the whole URL.
    if (
      [...url.searchParams.keys()].some(
        (key) => key.toLowerCase() === "purchaseorderid",
      )
    ) {
      if (
        url.searchParams.size !== 2 ||
        !["orderId", "purchaseOrderId"].every((key) => {
          const id = url.searchParams.get(key);
          return id && /^[a-z0-9-]{3,23}$/iu.test(id) && /\d/u.test(id);
        })
      )
        return null;
    }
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
        (key === "page" && !/^[1-9][0-9]{0,5}$/u.test(rawParam)) ||
        // An address that names an ID is one order's, not the list.
        (LIST_PARAMS.some((name) => name === key) &&
          (!/^[\w-]{1,24}$/u.test(rawParam) ||
            !paths.every((path) => ORDER_LIST_PATH.test(path)) ||
            /(?:^|&)(?:order_?)?(?:id|number)=/iu.test(rawQuery)))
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
            unsafeLinkWord(form) ||
            (form.includes("/") && REDIRECT_PATH.test(form)),
        )
      )
        return null;
    }
  }
  url.hash = "";
  return url.href;
}

const TRACKING_PARAM =
  /^(?:utm_\w+|fbclid|gclid|ref_?|p[fd]_rd_\w+|qid|sr|psc|_encoding)$/iu;

/** {@link verifiedPageUrl} of an address without its tracking parameters. */
export function untrackedPageUrl(value: string): string | null {
  const url = URL.parse(value);
  const keys = [...(url?.searchParams.keys() ?? [])];
  for (const key of keys.filter((one) => TRACKING_PARAM.test(one)))
    url?.searchParams.delete(key);
  return url && verifiedPageUrl(url.href);
}
