import pluralize from "pluralize";
import { z } from "zod";

type GarmentSlot =
  | "top"
  | "bottom"
  | "onePiece"
  | "shoes"
  | "outerwear"
  | "accessory";

const garmentCatalog = {
  "T-shirt": ["top", ["tee", "shirt", "top"]],
  Shirt: ["top", ["top"]],
  Blouse: ["top", ["shirt", "top"]],
  "Polo shirt": ["top", ["polo", "shirt", "top"]],
  "Tank top": ["top", ["tank", "sleeveless top", "shirt", "top"]],
  "Spaghetti-strap tank": [
    "top",
    ["camisole", "cami", "tank", "tank top", "shirt", "top"],
  ],
  "Crop top": ["top", ["shirt", "top"]],
  Sweater: ["top", ["pullover", "knitwear", "top"]],
  Cardigan: ["top", ["sweater", "knitwear", "top"]],
  Sweatshirt: ["top", ["top"]],
  Hoodie: ["top", ["hooded sweatshirt", "sweatshirt", "top"]],
  Vest: ["top", ["top"]],
  Blazer: ["outerwear", ["jacket", "outerwear"]],
  Jacket: ["outerwear", ["outerwear"]],
  Coat: ["outerwear", ["outerwear"]],
  Raincoat: ["outerwear", ["coat", "jacket", "outerwear"]],
  Dress: ["onePiece", []],
  Jumpsuit: ["onePiece", []],
  Romper: ["onePiece", []],
  Jeans: ["bottom", ["denim", "pants", "trousers", "bottoms"]],
  Pants: ["bottom", ["trousers", "bottoms"]],
  Leggings: ["bottom", ["pants", "bottoms"]],
  Shorts: ["bottom", ["bottoms"]],
  Skirt: ["bottom", ["bottoms"]],
  Skort: ["bottom", ["skirt", "shorts", "bottoms"]],
  Swimwear: [null, ["swimsuit", "bathing suit"]],
  Underwear: [null, []],
  Bra: [null, ["underwear"]],
  Socks: ["accessory", ["hosiery"]],
  Tights: ["accessory", ["hosiery"]],
  Pajamas: [null, ["sleepwear", "pyjamas"]],
  Sneaker: ["shoes", ["shoe", "footwear", "trainer", "sneakers"]],
  Boot: ["shoes", ["shoe", "footwear", "boots"]],
  Sandal: ["shoes", ["shoe", "footwear", "sandals"]],
  "Flip-flop": ["shoes", ["sandal", "shoe", "footwear", "flip flops"]],
  Loafer: ["shoes", ["shoe", "footwear"]],
  Flat: ["shoes", ["shoe", "footwear"]],
  Heel: ["shoes", ["shoe", "footwear"]],
  Pump: ["shoes", ["heel", "shoe", "footwear", "pumps"]],
  Clog: ["shoes", ["shoe", "footwear", "clogs"]],
  Mule: ["shoes", ["shoe", "footwear", "mules"]],
  "Dress shoe": [
    "shoes",
    ["oxford", "derby", "shoe", "footwear", "dress shoes"],
  ],
  Slipper: ["shoes", ["shoe", "footwear"]],
  Hat: ["accessory", ["headwear"]],
  Scarf: ["accessory", ["accessory"]],
  Belt: ["accessory", ["accessory"]],
  Gloves: ["accessory", ["accessory"]],
} as const satisfies Record<
  string,
  readonly [GarmentSlot | null, readonly string[]]
>;

type GarmentTypeKey = keyof typeof garmentCatalog;

const PLURAL_ONLY_GARMENTS = new Set([
  "jeans",
  "pants",
  "shorts",
  "leggings",
  "socks",
  "tights",
  "gloves",
]);
const HEEL_ALIASES = new Set([
  "high-heel",
  "high-heels",
  "high-heeled",
  "heeled",
]);

export const garmentType = z.enum(
  Object.keys(garmentCatalog) as [GarmentTypeKey, ...GarmentTypeKey[]],
);

export function garmentSearchTerms(type: string | null): string[] {
  const parsed = garmentType.safeParse(type);
  return parsed.success ? [parsed.data, ...garmentCatalog[parsed.data][1]] : [];
}

export function garmentTermForms(term: string): string[] {
  return [...new Set([term, pluralize.singular(term), pluralize.plural(term)])];
}

const normalizeKey = (value: string): string =>
  value.trim().toLowerCase().replaceAll("_", "-");

const slotByKey = new Map<string, GarmentSlot>();
const canonicalByKey = new Map<string, GarmentTypeKey>();
const knownSingulars = new Set<string>(["stiletto", "wedge", "bottom"]);
export const GARMENT_KNOWN_TERMS = new Set<string>([
  ...PLURAL_ONLY_GARMENTS,
  "stiletto",
  "wedge",
  "bottom",
]);

function indexVariants<V>(target: Map<string, V>, raw: string, value: V): void {
  for (const form of garmentTermForms(raw.toLowerCase())) {
    target.set(form, value);
    target.set(form.replaceAll(" ", "-"), value);
    target.set(form.replaceAll("-", " "), value);
  }
}

for (const [canonical, [slot, terms]] of Object.entries(garmentCatalog) as [
  GarmentTypeKey,
  (typeof garmentCatalog)[GarmentTypeKey],
][]) {
  if (!slot) continue;
  indexVariants(canonicalByKey, canonical, canonical);
  for (const term of [canonical.toLowerCase(), ...terms]) {
    indexVariants(slotByKey, term, slot);
    const lower = term.toLowerCase();
    GARMENT_KNOWN_TERMS.add(lower);
    if (!PLURAL_ONLY_GARMENTS.has(lower)) {
      const singular = pluralize.singular(lower);
      knownSingulars.add(singular);
      GARMENT_KNOWN_TERMS.add(singular);
    }
  }
}

export function classifyGarmentSlot(
  type: string | null | undefined,
): GarmentSlot | null {
  if (!type) return null;
  const key = normalizeKey(type);
  return slotByKey.get(key) ?? slotByKey.get(key.replaceAll("-", " ")) ?? null;
}

export function garmentTermsForType(type: string | null | undefined): string[] {
  if (!type) return [];
  const key = normalizeKey(type);
  const canonical =
    canonicalByKey.get(key) ?? canonicalByKey.get(key.replaceAll("-", " "));
  return canonical ? garmentSearchTerms(canonical) : [];
}

export function singularizeGarmentWord(word: string): string {
  if (HEEL_ALIASES.has(word)) return "heel";
  if (PLURAL_ONLY_GARMENTS.has(word)) return word;
  const singular = pluralize.singular(word);
  return singular !== word && knownSingulars.has(singular) ? singular : word;
}
