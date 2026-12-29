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
  /\b(?:for|to|from|gift|embroider\w*|inscri\w*|birthday|wedding|anniversary|graduat\w*|congrat\w*|dedicat\w*|address|apt|suite|zip|postcode|class of|in memoriam|with love)\b/iu;
const address =
  /\b(?:p\.?\s*o\.?\s+box|post office box|rural route|private mailbox|pmb)\s+\d|\b\d{1,6}\p{L}?\s+[\p{L}\p{N}]+(?:\s+[\p{L}\p{N}]+)*\s+(?:st|street|ave|avenue|rd|road|dr|drive|ln|lane|blvd|boulevard|ct|court|pl|place|way|trail|terrace|circle|highway|parkway)\b/iu;
const linkOrReference =
  /[\p{L}\p{N}]\.\p{L}{2,}(?!\p{L})|\b(?:https?|www)\b|\b(?:ord|trk|txn|inv|rcpt)[\s./-]+[\p{L}\p{N}-]*\d|\b\p{L}{1,6}[- ]?\d{5,}\b|\d{7,}|\b(?:\d{2,6}[- .]){2,}\d{2,6}\b|\b\d{3,6}[- ]\d{4,6}\b/iu;
const amount =
  /\p{Sc}|\b\d{1,6}[.,]\d{2}(?!\d|\s*(?:mm|cm|in|ft|ml|cl|l|mg|kg|g|lb|oz)\b)|\d\s*(?:aud|cad|chf|cny|eur|gbp|jpy|nzd|usd)\b|\b(?:aud|cad|chf|cny|eur|gbp|jpy|nzd|usd)\s*\d/iu;
const catalogSize =
  /^(?:[2-6]?x{1,6}[sl]|xs|s|m|l|xl|small|medium|large|(?:extra[- ]+)+(?:small|large)|one[- ]*size(?: fits all)?|osfa?|(?:us |uk |eu |jp )?\d{1,4}(?:[.,]\d{1,3})?(?:\s*(?:[x×/–-]\s*\d{1,4}(?:[.,]\d{1,3})?){1,2})?(?:\s*(?:mm|cm|m|in|ft|ml|cl|l|mg|kg|g|lb|oz|w|h|pack|ct|count))?)$/iu;
const colorWord =
  /^(?:amber|ash|bone|beige|black|blue|bright|bronze|brown|brushed|burgundy|charcoal|clear|copper|coral|cream|dark|deep|gloss|gold|gray|green|grey|heather|indigo|ivory|khaki|lavender|light|maroon|matte|mint|multi|navy|natural|olive|orange|pale|pink|purple|red|rose|rust|sand|silver|slate|steel|tan|teal|translucent|turquoise|violet|white|yellow)$/iu;
const audience = /\bfor (?:men|women|kids|boys|girls|adults)$/iu;
const embroideredItem =
  /\bembroidered (?:hat|cap|beanie|shirt|t-shirt|sweater|hoodie|jacket|patch|tote|bag|towel)$/iu;
const titleSeparator = /\s+[-–—/]\s+|\s*[:|]\s*/u;
const personalizationSurface =
  /\b(?:plaque|poster|mug|nameplate|keepsake|ornament|trophy|yard sign|greeting card)\b/iu;
const variantWord =
  /^(?:ceramic|stoneware|porcelain|paper|cotton|glass|plastic|stainless|metal|wood|wooden|standard|classic|mini|travel|insulated|short|tall|small|medium|large|matte|glossy|unisex|men|women|kids|boys|girls|adults|set|pair|single|refill|spool|cartridge|bottle|pouch)$/iu;
const measuredVariant =
  /\b\d{1,4}(?:[.,]\d{1,3})?[- ]*(?:mm|cm|in|ft|ml|cl|l|mg|kg|g|lb|(?:fl\s*)?oz|packs?|pieces?|count|ct)\b/giu;
const modelText =
  /^(?:[\p{L}\p{N}]+(?:[.+/-][\p{L}\p{N}]+)*|[\p{L}\p{N}]{1,16} \d{1,4}[a-z]?(?: (?:pro|max|plus|ultra|mini|xl|ii|iii))*)$/iu;
const modelCode = /^[A-Z]{1,6}-?\d{1,4}[A-Z]?$/u;

function catalogQualifier(text: string): boolean {
  const words = text
    .replace(measuredVariant, "")
    .split(/[ ,/]+/u)
    .filter(Boolean);
  return (
    !!text.trim() &&
    words.every(
      (word) =>
        colorWord.test(word) ||
        variantWord.test(word) ||
        modelCode.test(word) ||
        (/\p{L}/u.test(word) && catalogSize.test(word)),
    )
  );
}

function hasCatalogTitleShape(title: string, brand?: string | null): boolean {
  const [head, ...qualifiers] = title.split(titleSeparator);
  if (!head || !qualifiers.every(catalogQualifier)) return false;
  const surface = personalizationSurface.exec(head);
  if (!surface) return true;
  const maker = brand?.normalize("NFKC").trim();
  const heading = head.slice(0, surface.index).trim();
  const prefix =
    maker && heading.toLowerCase().startsWith(maker.toLowerCase() + " ")
      ? heading.slice(maker.length).trim()
      : maker?.toLowerCase() === heading.toLowerCase()
        ? ""
        : heading;
  const suffix = head.slice(surface.index + surface[0].length).trim();
  return (
    (!prefix || catalogQualifier(prefix)) &&
    (!suffix || catalogQualifier(suffix))
  );
}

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
    const cleanedTerm = term.replace(/ +/gu, " ").replaceAll("—", "–");
    const personalContext =
      key === "name"
        ? value.replace(audience, "").trimEnd().replace(embroideredItem, "")
        : value;
    if (
      value.length > (key === "name" ? 120 : 48) ||
      !allowedText.test(cleanedTerm) ||
      (!/\p{L}/u.test(cleanedTerm) && key === "name") ||
      (key === "name" && !hasCatalogTitleShape(cleanedTerm, fields.brand)) ||
      (key === "brand" && titleSeparator.test(cleanedTerm)) ||
      personalText.test(personalContext) ||
      address.test(value) ||
      linkOrReference.test(value) ||
      privateText.test(value) ||
      amount.test(value)
    )
      return null;
    // Optional fields with an unsupported shape are omitted. A usable title
    // can still be searched without a merchandising color or non-code model.
    if (
      (key === "size" && !catalogSize.test(cleanedTerm)) ||
      (key === "color" &&
        !cleanedTerm.split(/[ /–-]+/u).every((word) => colorWord.test(word))) ||
      (key === "model" && !modelText.test(cleanedTerm))
    )
      continue;
    cleaned[key] = cleanedTerm;
  }
  return cleaned.name ? { ...cleaned, name: cleaned.name } : null;
}
