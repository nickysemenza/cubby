// A printed field label before the identifier: `Trip ID: X`, `Order number: X`,
// `Confirmation No.: X` or `Order #X`. Only a label ending in an id/number word
// followed by `:`/`#`, or words followed by `#`, is removed, so `No. X` and
// identifiers that merely contain letters (`INV-123`, `ID-9`) are unchanged.
const SPACE = String.raw`[\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]`;
const LABEL_WORDS = String.raw`(?:[A-Za-z][A-Za-z.]*${SPACE}+)`;
const ID_LABEL = String.raw`^${SPACE}*${LABEL_WORDS}{0,3}(?:id|no\.?|number|num)${SPACE}*[:#]${SPACE}*`;
const HASH_LABEL = String.raw`^${SPACE}*${LABEL_WORDS}{1,3}#${SPACE}*`;
const ORDER_EDGE_SPACE = String.raw`^${SPACE}+|${SPACE}+$`;
const ORDER_HASH = "^#+";

// Match Postgres POSIX regexes: `i` without `u` keeps ASCII-only case folding
// so Kelvin sign (U+212A) and long s (U+017F) are not folded into label letters.
const ID_LABEL_RE = new RegExp(ID_LABEL, "i");
const HASH_LABEL_RE = new RegExp(HASH_LABEL, "i");
const ORDER_SPACE_RE = new RegExp(ORDER_EDGE_SPACE, "gu");
const ORDER_HASH_RE = new RegExp(ORDER_HASH, "u");
const trimOrder = (value: string) => value.replace(ORDER_SPACE_RE, "");
const withoutHash = (value: string) =>
  trimOrder(value.replace(ORDER_HASH_RE, ""));

/**
 * The order identifier a source printed, without its field label. Extraction
 * keeps what the page shows, so one vendor's order can arrive as `Trip ID: X`
 * in one Email and `X` in another; Purchases store this canonical form.
 */
export const canonicalOrderId = (value: string | null): string | null => {
  if (value === null) return null;
  const stripped = trimOrder(
    value.replace(ID_LABEL_RE, "").replace(HASH_LABEL_RE, ""),
  );
  return withoutHash(stripped) ? stripped : null;
};

/**
 * An order number as keys and Purchase lookups compare it: label removed,
 * trimmed, leading `#` removed, upper-cased. Hyphens and suffixes stay, so an
 * Amazon `NNN-NNNNNNN-NNNNNNN` id or a split-shipment `-2` remains its own key.
 */
export const normalizeOrderKey = (value: string): string =>
  withoutHash(canonicalOrderId(value) ?? "").toUpperCase();

// Root Unicode uppercase and the same whitespace rules as the JavaScript key;
// rare Unicode uppercase differences between JS and ICU are accepted.
export const NORMALIZED_ORDER_ID_SQL = [
  "upper(regexp_replace(regexp_replace(regexp_replace(regexp_replace(regexp_replace(",
  `, '${ID_LABEL}', '', 'i'), '${HASH_LABEL}', '', 'i'), '${ORDER_EDGE_SPACE}', '', 'g'), '${ORDER_HASH}', ''), '${ORDER_EDGE_SPACE}', '', 'g') COLLATE "und-x-icu")`,
] as const;
