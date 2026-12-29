/** The only Product fields that can leave an unattended Run for search. */
export type PublicProductTerms = {
  name: string;
  brand?: string;
  model?: string;
  size?: string;
  color?: string;
};

const privateText =
  /\b(?:accounts?|bill to|card ending|custom(?:ized|ization)?|customer|deliver(?:y| to)|engrav\w*|initials|invoice|message|monogram\w*|nameplate|notes?|orders?|paid|personali[sz]\w*|price|receipt|ship(?:ping| to)|subtotal|tracking|total|usd)\b/iu;
const allowedText = /^[\p{L}\p{M}\p{N} .,'’+&×/–-]+$/u;
const personalText =
  /\b(?:for|to|from|gift|embroider\w*|inscri\w*|birthday|wedding|anniversary|congrat\w*|dedicat\w*|address|apt|suite|zip|postcode)\b/iu;
const address =
  /\b\d{1,6}\s+\p{L}+(?:\s+\p{L}+)*\s+(?:st|street|ave|avenue|rd|road|dr|drive|ln|lane|blvd|boulevard|ct|court|pl|place|highway)\b/iu;
const linkOrReference =
  /[\p{L}\p{N}]\.\p{L}{2,}(?!\p{L})|\b(?:https?|www)\b|\b(?:ord|trk|txn|inv|rcpt)[\s./-]+[\p{L}\p{N}-]*\d|\b\p{L}{1,6}[- ]?\d{5,}\b|\d{7,}|\b\d{3}[- .]\d{3}[- .]\d{4}\b/iu;
const amount =
  /\p{Sc}|\b\d{1,6}[.,]\d{2}(?!\d|\s*(?:mm|cm|in|ft|ml|cl|l|mg|kg|g|lb|oz)\b)|\d\s*(?:aud|cad|chf|cny|eur|gbp|jpy|nzd|usd)\b|\b(?:aud|cad|chf|cny|eur|gbp|jpy|nzd|usd)\s*\d/iu;
const catalogSize =
  /^(?:[2-6]?x{1,6}[sl]|xs|s|m|l|xl|small|medium|large|(?:extra[- ]+)+(?:small|large)|one[- ]*size(?: fits all)?|osfa?|(?:us |uk |eu |jp )?\d{1,4}(?:[.,]\d{1,3})?(?:\s*(?:[x×/–-]\s*\d{1,4}(?:[.,]\d{1,3})?){1,2})?(?:\s*(?:mm|cm|m|in|ft|ml|cl|l|mg|kg|g|lb|oz|w|h|pack|ct|count))?)$/iu;
const colorWord =
  /^(?:amber|ash|beige|black|blue|bright|bronze|brown|brushed|burgundy|charcoal|clear|copper|coral|cream|dark|deep|gloss|gold|gray|green|grey|heather|indigo|ivory|khaki|lavender|light|maroon|matte|mint|multi|navy|natural|olive|orange|pale|pink|purple|red|rose|rust|sand|silver|slate|steel|tan|teal|translucent|turquoise|violet|white|yellow)$/iu;
const audience = /\bfor (?:men|women|kids|boys|girls|adults)$/iu;
const embroideredItem =
  /\bembroidered (?:hat|cap|beanie|shirt|t-shirt|sweater|hoodie|jacket|patch|tote|bag|towel)$/iu;

/** Reject ambiguous or private-looking text as a whole. A receipt or order
 * title isn't a safe fallback. Never interpolate arbitrary extra keys. */
export function cleanPublicProductTerms(
  fields: Partial<Record<keyof PublicProductTerms, string | null>>,
): PublicProductTerms | null {
  const keys = ["name", "brand", "model", "size", "color"] as const;
  const cleaned: Partial<PublicProductTerms> = {};
  for (const key of keys) {
    const value = fields[key]?.normalize("NFKC").trim();
    if (!value) continue;
    // Titles often carry an order annotation or a variant in parentheses.
    // Search gets the title outside it and the independently stored variant.
    const term =
      key === "name" ? value.replace(/\s*\([^()]*\)\s*/gu, " ").trim() : value;
    const cleanedTerm = term.replace(/ +/gu, " ");
    const personalContext =
      key === "name"
        ? value.replace(audience, "").trimEnd().replace(embroideredItem, "")
        : value;
    if (
      value.length > (key === "name" ? 120 : 48) ||
      !allowedText.test(cleanedTerm) ||
      (!/\p{L}/u.test(cleanedTerm) && key === "name") ||
      personalText.test(personalContext) ||
      address.test(value) ||
      linkOrReference.test(value) ||
      privateText.test(value) ||
      amount.test(value) ||
      (key === "size" && !catalogSize.test(cleanedTerm)) ||
      (key === "color" &&
        !cleanedTerm.split(/[ /–-]+/u).every((word) => colorWord.test(word)))
    )
      return null;
    cleaned[key] = cleanedTerm;
  }
  return cleaned.name ? { ...cleaned, name: cleaned.name } : null;
}
