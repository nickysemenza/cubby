import { productCategoryFeatureValues } from "../product-category-fields";

/** The only Product fields that can leave an unattended Run for search. */
export type PublicProductTerms = {
  name: string;
  brand?: string;
  model?: string;
  size?: string;
  color?: string;
};

const colors = new Set(
  "amber ash beige black blue bone bright bronze brown brushed burgundy charcoal clear copper coral cream dark deep gloss gold gray green grey heather indigo ivory khaki lavender light maroon matte mint multi navy natural olive orange pale pink purple red rose rust sand silver slate steel tan teal translucent turquoise violet white yellow".split(
    " ",
  ),
);
const ambiguousColors = new Set([
  "amber",
  "ash",
  "coral",
  "ivory",
  "lavender",
  "olive",
  "rose",
  "violet",
]);
const colorModifiers = new Set(
  "bright brushed dark deep gloss heather light matte pale".split(" "),
);
const compoundColors = new Set([
  "ash gray",
  "ash grey",
  "olive green",
  "rose gold",
  "rose pink",
  "rose red",
]);
const catalogItems = new Set(
  "backpack bag ball basket beanie belt board book boot bottle bowl box bracelet cable camera cap cartridge case chair coat coffee container cover cup curtain desk dish drill dryer fan filter filament flask frame freezer grinder hat helmet hoodie jacket jar jeans kettle kit lamp lid machine mixer mug ornament oven pack pants paper petg phone picture pillow pla plate poster pot pouch powder printer pump refill rope rug sandal scarf screw set shirt shoe shorts skillet sock sponge spool stand strap sweater tablet tag tank tea teapot tool tote towel tray trophy tube wallet washer wire wrench".split(
    " ",
  ),
);
const catalogWords = new Set([
  ...[...colors].filter((color) => !ambiguousColors.has(color)),
  ...catalogItems,
  ...productCategoryFeatureValues,
  "synthetic",
  ..."adjustable cordless electric extra hard heavy indoor large light lightweight long medium narrow one outdoor petite running small soft tall thick thin wide".split(
    " ",
  ),
  ..."acrylic aluminum aluminium bamboo bone brand canvas cast ceramic chalk classic cotton denim dog electronic embroidered enamel fabric garden glass glossy hair insulated iron leather linen metal mini nylon plastic polyester porcelain replacement road rubber satin short silicone single stainless stock stone stoneware terracotta textile trail travel vinyl water wax wood wooden wool".split(
    " ",
  ),
]);
const catalogSize =
  /^(?:[2-6]?x{1,6}[sl]|s|m|l|small|medium|large|(?:extra[- ]+)+(?:small|large)|one[- ]*size(?: fits all)?|osfa?|(?:us |uk |eu |jp )?\d{1,4}(?:[.,]\d{1,3})?(?:(?:\s*[x×]\s*\d{1,4}(?:[.,]\d{1,3})?){1,2}|\s*[/–-]\s*\d{1,3}(?:[.,]\d{1,3})?)?(?:\s*(?:mm|cm|m|in|ft|ml|cl|l|mg|kg|g|lb|oz|w|h|pack|ct|count))?)$/iu;
const sizedNumber = /^(?:us|uk|eu|jp) |[a-z]$/iu;
const shortSize = /^\d{1,2}$/u;
const measuredVariant =
  /\b(?:\d{1,4}(?:[.,]\d{1,3})?\s*[x×]\s*){0,2}\d{1,4}(?:[.,]\d{1,3})?[- ]*(?:mm|cm|in|ft|ml|cl|l|mg|kg|g|lb|(?:fl\s*)?oz|packs?|pieces?|count|ct)\b/giu;
const modelCode =
  /^(?!(?:ORD|ORDER|INV|INVC|RCPT|ACCT|TRACK|TEL|USD|EUR|GBP|JPY)-)[A-Z]{1,6}-\d{1,4}[A-Z]?$/u;
const audience = /\bfor (?:men|women|kids|boys|girls|adults)$/iu;
const titleChars = /^[\p{L}\p{M}\p{N} .,'’+&×/–-]+$/u;
const makerChars = /^[\p{L}\p{M}\p{N} .,'’&+-]+$/u;
const titleBoundary = /([ \t]+-[ \t]+|[ \t]*[–|/:;][ \t]*|,[ \t]+|\r?\n)/u;
const variantSeparator = /^[ ,/–-]+$/u;
const packagingOrMaterial = /^(?:refill|single pack|stainless steel)$/iu;

const normalize = (value?: string | null) =>
  value?.normalize("NFKC").trim().replace(/ +/gu, " ") ?? "";

function catalogTitle(name: string, maker: string, model: string): boolean {
  const heading =
    maker && name.toLowerCase().startsWith(maker.toLowerCase() + " ")
      ? name.slice(maker.length).trim()
      : name;
  const words = heading
    .replace(audience, "")
    .replace(measuredVariant, "")
    .split(/[ ,]+|-(?!\d)/u)
    .filter(Boolean);
  return (
    words.some((word) => hasCatalogWord(catalogItems, word)) &&
    words.every(
      (word) =>
        hasCatalogWord(catalogWords, word) ||
        word === model ||
        /^x{0,4}[sl]$|^m$/iu.test(word),
    )
  );
}

function hasCatalogWord(vocabulary: ReadonlySet<string>, word: string) {
  const lower = word.toLowerCase();
  return (
    vocabulary.has(lower) ||
    (lower.endsWith("s") && vocabulary.has(lower.slice(0, -1)))
  );
}

function catalogColor(value: string) {
  const words = value.toLowerCase().split(/[ -]+/u);
  const hue = words.pop();
  return (
    hue !== undefined &&
    colors.has(hue) &&
    (words.length
      ? words.every((word) => colorModifiers.has(word)) ||
        compoundColors.has([...words, hue].join(" "))
      : !ambiguousColors.has(hue))
  );
}

function catalogVariant(value: string, color: string) {
  const descriptor = value.replace(measuredVariant, "").trim();
  return (
    !descriptor ||
    packagingOrMaterial.test(descriptor) ||
    (catalogColor(descriptor) &&
      (descriptor.toLowerCase() === color.toLowerCase() ||
        descriptor.includes(" ")))
  );
}

function publicTitle(
  value: string,
  maker: string,
  model: string,
  color: string,
) {
  const [head = "", ...tail] = value.split(titleBoundary);
  if (!titleChars.test(head) || !catalogTitle(head, maker, model)) return null;

  // A suffix may be an engraving even when it resembles a catalog word. Keep
  // independently recognizable qualifiers only, and stop at the first gap.
  let title = head.trim();
  for (let index = 0; index < tail.length; index += 2) {
    const separator = tail[index] ?? "";
    const variant = tail[index + 1]?.trim();
    if (
      !variant ||
      !variantSeparator.test(separator) ||
      !titleChars.test(variant) ||
      !catalogVariant(variant, color)
    )
      break;
    title += separator + variant;
  }
  return title;
}

/** A linked merchant assertion comes from the host, never from the Product's
 * free text. Both the host and the outgoing search project the same fields. */
export function cleanPublicProductTerms(
  fields: Partial<Record<keyof PublicProductTerms, string | null>>,
  trustedBrand?: string | null,
): PublicProductTerms | null {
  const rawName = normalize(fields.name);
  if (rawName.length > 120) return null;
  const heading = rawName
    .replace(/\s*\([^()]*\)\s*/gu, " ")
    .trim()
    .replaceAll("—", "–");
  const rawBrand = normalize(fields.brand);
  const assertedBrand = normalize(trustedBrand);
  const maker =
    assertedBrand.length <= 48 &&
    makerChars.test(assertedBrand) &&
    rawBrand.toLowerCase() === assertedBrand.toLowerCase()
      ? assertedBrand
      : "";
  const title =
    !maker &&
    rawBrand &&
    heading.toLowerCase().startsWith(rawBrand.toLowerCase() + " ")
      ? heading.slice(rawBrand.length).trim()
      : heading;
  const rawModel = normalize(fields.model);
  const model = modelCode.test(rawModel) ? rawModel : "";
  const rawSize = normalize(fields.size);
  const size =
    catalogSize.test(rawSize) &&
    (sizedNumber.test(rawSize) || shortSize.test(rawSize))
      ? rawSize
      : "";
  const rawColor = normalize(fields.color);
  const color = catalogColor(rawColor) ? rawColor : "";
  const name = publicTitle(title, maker, model, color);
  if (!name) return null;
  return {
    name,
    ...(maker && { brand: maker }),
    ...(model && { model }),
    ...(size && { size }),
    ...(color && { color }),
  };
}
