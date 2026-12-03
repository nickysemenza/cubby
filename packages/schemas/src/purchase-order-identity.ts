// A printed field label before the identifier: `Trip ID: X`, `Order number: X`,
// `Confirmation No.: X` or `Order #X`. Only a label ending in an id/number word
// followed by `:`/`#`, or words followed by `#`, is removed, so `No. X` and
// identifiers that merely contain letters (`INV-123`, `ID-9`) are unchanged.
const SPACE = String.raw`[\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]`;
const LABEL_WORDS = String.raw`(?:[A-Za-z][A-Za-z.]*${SPACE}+)`;
export const ID_LABEL = String.raw`^${SPACE}*${LABEL_WORDS}{0,3}(?:id|no\.?|number|num)${SPACE}*[:#]${SPACE}*`;
export const HASH_LABEL = String.raw`^${SPACE}*${LABEL_WORDS}{1,3}#${SPACE}*`;
export const ORDER_EDGE_SPACE = String.raw`^${SPACE}+|${SPACE}+$`;
export const ORDER_HASH = "^#+";

// Root Unicode uppercase and the same whitespace rules as the JavaScript key.
export const NORMALIZED_ORDER_ID_SQL = [
  "upper(regexp_replace(regexp_replace(regexp_replace(regexp_replace(regexp_replace(",
  `, '${ID_LABEL}', '', 'i'), '${HASH_LABEL}', '', 'i'), '${ORDER_EDGE_SPACE}', '', 'g'), '${ORDER_HASH}', ''), '${ORDER_EDGE_SPACE}', '', 'g') COLLATE "und-x-icu")`,
] as const;
