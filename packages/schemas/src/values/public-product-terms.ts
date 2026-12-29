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
const catalogWords = new Set([
  ...colors,
  ...productCategoryFeatureValues,
  "synthetic",
  ..."adjustable cordless electric extra hard heavy indoor large light lightweight long medium narrow one outdoor petite small soft tall thick thin wide".split(
    " ",
  ),
  ..."acrylic aluminum aluminium backpack bag ball bamboo basket beanie belt board bone book boot bottle bowl box bracelet brand cable camera canvas cap cartridge cast ceramic chair chalk classic clear coat coffee container cotton cover cup curtain denim desk dish dog drill dryer electronic embroidered enamel fabric fan filter filament flask frame freezer garden glass glossy grinder hair hat helmet hoodie insulated iron jacket jar jeans kettle kit lamp leather lid linen machine metal mini mixer mug nylon ornament oven pack pants paper petg picture pillow pla plastic plate polyester porcelain poster pot pouch powder printer pump refill replacement road rope rubber rug sandal satin scarf screw set shirt shoe short shorts silicone single sock sponge spool stainless stand stock stone stoneware strap sweater tablet tag tall tank tea teapot terracotta textile tool tote towel trail travel tray trophy tube vinyl wallet washer water wax wire wood wooden wool wrench".split(
    " ",
  ),
]);
const catalogSize =
  /^(?:[2-6]?x{1,6}[sl]|s|m|l|small|medium|large|(?:extra[- ]+)+(?:small|large)|one[- ]*size(?: fits all)?|osfa?|(?:us |uk |eu |jp )?\d{1,4}(?:[.,]\d{1,3})?(?:(?:\s*[x×]\s*\d{1,4}(?:[.,]\d{1,3})?){1,2}|\s*[/–-]\s*\d{1,3}(?:[.,]\d{1,3})?)?(?:\s*(?:mm|cm|m|in|ft|ml|cl|l|mg|kg|g|lb|oz|w|h|pack|ct|count))?)$/iu;
const measuredVariant =
  /\b(?:\d{1,4}(?:[.,]\d{1,3})?\s*[x×]\s*){0,2}\d{1,4}(?:[.,]\d{1,3})?[- ]*(?:mm|cm|in|ft|ml|cl|l|mg|kg|g|lb|(?:fl\s*)?oz|packs?|pieces?|count|ct)\b/giu;
const modelCode = /^[A-Z]{1,6}-\d{1,4}[A-Z]?$/u;
const audience = /\bfor (?:men|women|kids|boys|girls|adults)$/iu;
const titleChars = /^[\p{L}\p{M}\p{N} .,'’+&×/–-]+$/u;
const makerChars = /^[\p{L}\p{M}\p{N} .,'’&+-]+$/u;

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
    .split(/[ ,/–]+|-(?!\d)/u)
    .filter(Boolean);
  return (
    words.length > 0 &&
    words.every(
      (word) =>
        catalogWords.has(word.toLowerCase()) ||
        (word === model && modelCode.test(word)) ||
        (/^x{0,4}[sl]$|^m$/iu.test(word) && catalogSize.test(word)),
    )
  );
}

/** A linked merchant assertion comes from the host, never from the Product's
 * free text. Both the host and the outgoing search project the same fields. */
export function cleanPublicProductTerms(
  fields: Partial<Record<keyof PublicProductTerms, string | null>>,
  trustedBrand?: string | null,
): PublicProductTerms | null {
  const rawName = normalize(fields.name);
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
  const name =
    !maker &&
    rawBrand &&
    heading.toLowerCase().startsWith(rawBrand.toLowerCase() + " ")
      ? heading.slice(rawBrand.length).trim()
      : heading;
  const model = normalize(fields.model);
  const size = normalize(fields.size);
  const color = normalize(fields.color);
  if (
    rawName.length > 120 ||
    !titleChars.test(name) ||
    !catalogTitle(name, maker, model)
  )
    return null;
  return {
    name,
    ...(maker && { brand: maker }),
    ...(modelCode.test(model) && { model }),
    ...(catalogSize.test(size) && { size }),
    ...(color &&
      color
        .split(/[ /–-]+/u)
        .every((word) => colors.has(word.toLowerCase())) && { color }),
  };
}
