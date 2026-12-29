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
  /\b(?:for|to|from|gift|embroider\w*|inscri\w*|birthday|wedding|anniversary|congrat\w*|dedicat\w*|address|apt|suite|street|avenue|boulevard|road|drive|lane|highway|zip|postcode)\b/iu;
const domainOrReference =
  /[\p{L}\p{N}]\.\p{L}{2,}\b|\b\p{L}{1,6}[- ]?\d{5,}\b|\b\d{1,6}\s+\p{L}+(?:\s+\p{L}+)*\s+(?:st|ave|rd|dr|ln|blvd|ct|pl)\b/iu;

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
    if (
      value.length > (key === "name" ? 120 : 48) ||
      !allowedText.test(term) ||
      personalText.test(value) ||
      domainOrReference.test(value) ||
      privateText.test(value) ||
      /\d{7,}|\b\d{1,6}[.,]\d{2}\b|\b\d{3}[- .]\d{3}[- .]\d{4}\b|\b(?:https?|www)\b/iu.test(
        value,
      )
    )
      return null;
    cleaned[key] = term.replace(/ +/gu, " ");
  }
  return cleaned.name ? { ...cleaned, name: cleaned.name } : null;
}
