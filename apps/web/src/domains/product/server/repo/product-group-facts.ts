/**
 * What a Product states about its own amount, count, size, color and flavor.
 * Pure: a value is kept only as words the Product itself carries.
 */
import type { WUnitMapping } from "@cubby/recipebridge";
import type { CatalogColumnKind } from "@cubby/schemas/catalog-table";
import type { Amount } from "@cubby/schemas/codec";
import type { ProductShortcode } from "@cubby/schemas/identifiers";
import type { ProductLabelNutrition } from "@cubby/schemas/nutrition";
import type { ProductAveragePrice } from "@cubby/schemas/product-fields";
import {
  productGroupFactKey,
  type ProductGroupFactKey,
  type ProductGroupFacts,
  type ProductGroupUnitPrice,
} from "@cubby/schemas/product-group";
import {
  compareSizeLabels,
  isApparelShoeSizeText,
  parseSizeSortKey,
} from "@cubby/schemas/size";
import type { FoodSummary } from "@cubby/schemas/usda-food";

import { extractNetQuantities } from "~/domains/product/server/repo/product-identity-variant-guards";
import { declaredSize } from "~/domains/product/server/repo/separate-package";
import {
  quoteProducts,
  type ProductQuoteInput,
} from "~/lib/unit-mapping-utils";
import { formatPerUnitPrice } from "~/lib/unit-price-format";

export type FactColumns = {
  name: string;
  size: string | null;
  color: string | null;
};

type FactSource = "name" | "size" | "color";
export type VerifiedValue = { value: string; from: FactSource };

const plain = (text: string) =>
  text
    // "1½" is one and a half; normalized as it stands it reads "11/2".
    .replace(/(\d)(?=[¼-¾⅐-⅞])/gu, "$1 ")
    .normalize("NFKC")
    .replaceAll("\u2044", "/")
    .toLowerCase()
    .replace(/\s+/gu, " ")
    .trim();

/** The whole number of a mixed fraction, unlike the thread in "#8-32 1/2 in". */
const MIXED_WHOLE = String.raw`(?<!(?<![\p{L}\d#-])\d{1,2}[ -])`;

/** Whole words only: "red" is not stated by "shredded", nor "6" by "16". */
function statesWords(text: string | null, words: string): boolean {
  const needle = plain(words);
  if (!text || !needle) return false;
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`);
  const whole = /^\d+\/\d/u.test(needle) ? MIXED_WHOLE : "";
  return new RegExp(
    String.raw`(?<![\p{L}\p{N}]|\d[.,/])${whole}${escaped}(?![\p{L}\p{N}]|[.,/]\d)`,
    "u",
  ).test(plain(text));
}

/** Which of the Product's own columns states these exact words, or null. */
function verifyProductValue(
  product: FactColumns,
  rawValue: string | null | undefined,
): VerifiedValue | null {
  const value = rawValue?.trim();
  if (!value) return null;
  const from = (["name", "size", "color"] as const).find((column) =>
    statesWords(product[column], value),
  );
  return from ? { value, from } : null;
}

/** Verify proposed key->value pairs against the Product's own columns; drop everything else. */
export function verifiedColumns<K extends string>(
  product: FactColumns,
  keys: readonly K[],
  proposed: Partial<Record<K, string | null | undefined>> = {},
): Record<string, VerifiedValue> {
  const out: Record<string, VerifiedValue> = {};
  for (const key of keys) {
    const verified = verifyProductValue(product, proposed[key]);
    if (verified) out[key] = verified;
  }
  return out;
}

const isCount = (dimension: string) => dimension.startsWith("count:");

/** A size column holds a net amount, a pack count or an item size. */
function sizeColumnKey(size: string): ProductGroupFactKey {
  const dimensions = [...extractNetQuantities([size]).keys()];
  if (!dimensions.length) return "size";
  return dimensions.every(isCount) ? "count" : "amount";
}

/**
 * The Product's own columns first, then each proposed value whose words the
 * Product really states. Everything else is dropped.
 */
export function verifiedFacts(
  product: FactColumns,
  proposed: Partial<Record<ProductGroupFactKey, string | null>> = {},
): ProductGroupFacts {
  const facts: ProductGroupFacts = {};
  const size = product.size?.trim();
  const color = product.color?.trim();
  if (size) facts[sizeColumnKey(size)] = { value: size, from: "size" };
  if (color) facts.color = { value: color, from: "color" };
  for (const key of productGroupFactKey.options) {
    if (facts[key]) continue;
    const verified = verifyProductValue(product, proposed[key]);
    if (!verified) continue;
    if (key === "count" && !COUNTS.test(verified.value)) continue;
    facts[key] = verified;
  }
  return facts;
}

/** A count is a number of things: "Tool Only" and "XC Kit" are not one. */
const COUNTS =
  /\d|\b(?:single|pair|half|dozen|two|three|four|five|six|eight|ten|twelve)\b/iu;

/** A number with its unit, such as "1.75mm" or "6 pack": the same words anywhere. */
const MEASURE_KEYS = ["amount", "count", "size"] as const;
const MEASURED = /\d[\s-]*[\p{L}"”″'’′]/u;

/**
 * One group's facts, each measure a member states filled in for every other
 * member whose own columns state the same words. The model reads each Product
 * separately and may leave out of one what it copied from the next. Only
 * measures carry over: "Fig" in "Fig & Honey" is not that Product's flavor.
 */
export function sharedMeasures<T extends FactColumns>(
  members: readonly { product: T; facts: ProductGroupFacts }[],
): ProductGroupFacts[] {
  return members.map(({ product, facts }) => {
    const own = new Set(
      Object.values(facts).map((fact) => statedValue(fact.value)),
    );
    const filled = { ...facts };
    for (const key of MEASURE_KEYS) {
      if (facts[key]) continue;
      const stated = new Map<string, VerifiedValue>();
      for (const { facts: theirs } of members) {
        const value = theirs[key]?.value;
        if (!value || !MEASURED.test(value)) continue;
        const verified = verifyProductValue(product, value);
        if (verified) stated.set(statedValue(value), verified);
      }
      const [only, ...others] = stated;
      if (!only || others.length || own.has(only[0])) continue;
      own.add(only[0]);
      filled[key] = only[1];
    }
    return filled;
  });
}

/** Notation aside, what one stated value says: "16 oz" is "16 Ounce". */
function statedValue(value: string, key?: ProductGroupFactKey): string {
  const { quantities } = declaredSize({
    name: value,
    size: null,
    aliases: null,
  });
  if (quantities.size) {
    return JSON.stringify(
      [...quantities].sort(([a], [b]) => a.localeCompare(b)),
    );
  }
  const base =
    key === "size"
      ? plain(value).replace(/^(?:size|sz)\s*[:#-]?\s*/iu, "")
      : plain(value);
  return base
    .replace(/[”"″]/gu, " in")
    .replace(/[^\p{L}\p{N}/]+/gu, " ")
    .trim();
}

/**
 * Whether these Products state at least two different versions. Ones that all
 * state the same, or nothing, are duplicates or look-alikes, not versions.
 */
export const statesVersions = (members: readonly ProductGroupFacts[]) =>
  new Set(
    members.map((facts) =>
      JSON.stringify(
        productGroupFactKey.options.map((key) => {
          const fact = facts[key];
          return fact ? statedValue(fact.value, key) : null;
        }),
      ),
    ),
  ).size > 1;

export type ComparablePriceMember<Id extends string = string> = FactColumns & {
  id: Id;
  shortcode: ProductShortcode;
  facts: ProductGroupFacts;
  averagePrices: readonly ProductAveragePrice[];
  unitMappings?: readonly WUnitMapping[];
  food?: FoodSummary | null;
  labelNutrition?: ProductLabelNutrition | null;
  service?: boolean;
  categoryName?: string | null | undefined;
  catalogTableTitle?: string | null | undefined;
};
type UnitPrice = ProductGroupUnitPrice;

const GRAMS_PER_OUNCE = 28.349_523_125;
const ML_PER_FLUID_OUNCE = 29.573_529_562_5;
const FILAMENT = /\bfilament\b/iu;
const FILAMENT_CLASS = /\bfilaments?\s*$/iu;
const STORAGE_CAPACITY =
  /\b(?:storage (?:bins?|box(?:es)?|containers?)|totes?)\b/iu;
const isCapacity = (member: FactColumns) => STORAGE_CAPACITY.test(member.name);

const EACH_PROBE_PRICES: readonly ProductAveragePrice[] = [
  { unit: "each", price: 1, count: 1, estimated: false },
];

/**
 * Quote every group's comparable unit prices in one batched engine pass.
 *
 * Choosing the comparison basis stays separate from pricing: keep the
 * pack-count, ambiguity, capacity and filament rules; supply an unambiguous
 * stated size as a comparison-only conversion only when the engine cannot
 * already convert `1 each` to that dimension (without nutrition links); apply
 * the count divisor exactly once. Services and unpriced Products stay blank;
 * genuine $0 and direct per-weight prices count.
 */
export function comparableUnitPricesBatch<Id extends string>(
  groups: readonly (readonly ComparablePriceMember<Id>[])[],
): Map<Id, UnitPrice>[] {
  type BaseProduct = Omit<ProductQuoteInput, "unitMappings">;
  type CountSlot = {
    kind: "count";
    id: Id;
    basisKey: string;
    packCount: number;
    reqIndex: number;
  };
  type ContinuousCandidate = {
    kind: "continuous";
    id: Id;
    baseProduct: BaseProduct;
    storedMappings: readonly WUnitMapping[];
    capacity: boolean;
    statedMass: number | null;
    statedVolume: number | null;
    probeIndex: number | null;
  };
  type ContinuousSlot = {
    kind: "continuous";
    id: Id;
    massRef: { reqIndex: number; amountIndex: number };
    volumeRef: { reqIndex: number; amountIndex: number } | null;
  };
  type GroupStage = {
    massUnit: "kg" | "oz";
    items: (CountSlot | ContinuousCandidate)[];
  };

  const probeRequests: { product: ProductQuoteInput; amounts: Amount[] }[] = [];
  const requests: { product: ProductQuoteInput; amounts: Amount[] }[] = [];
  const stages: GroupStage[] = [];

  for (const members of groups) {
    const massUnit: "kg" | "oz" = members.some(
      ({ name, categoryName, catalogTableTitle }) =>
        FILAMENT.test(name) ||
        FILAMENT_CLASS.test(categoryName ?? "") ||
        FILAMENT_CLASS.test(catalogTableTitle ?? ""),
    )
      ? "kg"
      : "oz";
    const items: (CountSlot | ContinuousCandidate)[] = [];
    if (members.length < 2) {
      stages.push({ massUnit, items });
      continue;
    }

    for (const member of members) {
      if (member.service || member.averagePrices.length === 0) continue;
      const { amount, count } = member.facts;
      const { quantities, weights, counts } = declaredSize({
        name: member.name,
        size: member.size,
        aliases: null,
      });
      const storedMappings = member.unitMappings ?? [];
      // Pass null for name and packageForm so quotes match the Product page header.
      const baseProduct: BaseProduct = {
        id: member.shortcode,
        name: null,
        packageForm: null,
        food: member.food ?? null,
        labelNutrition: member.labelNutrition ?? null,
        price: null,
        measuredPrices: [],
        averagePrices: member.averagePrices,
      };

      if (count) {
        const declaredCounts = [...quantities].filter(([key]) => isCount(key));
        const stated = declaredCounts.flatMap(([key, values]) =>
          values
            .filter((n) => n > 1 || counts.length === 0)
            .map((n) => [key, n] as const),
        );
        const [only] = stated;
        if (only && stated.length === 1 && counts.every((n) => n === only[1])) {
          const basisAmount = amount ? statedValue(amount.value) : "";
          const reqIndex = requests.length;
          requests.push({
            product: { ...baseProduct, unitMappings: [...storedMappings] },
            amounts: [{ value: 1, unit: "each" }],
          });
          items.push({
            kind: "count",
            id: member.id,
            basisKey: `${only[0]}:${basisAmount}`,
            packCount: only[1],
            reqIndex,
          });
        }
        continue;
      }

      // A pack whose count is not one of its facts leaves each-or-total open.
      if (counts.length) continue;

      const capacity = isCapacity(member);
      const only = (dimension: string) => {
        const values = weights.filter(([key]) => key === dimension);
        return values.length === 1 ? values[0]![1] : null;
      };
      const statedMass = amount ? only("mass") : null;
      const statedVolume = amount && !capacity ? only("volume") : null;
      let probeIndex: number | null = null;
      // Only ask the engine whether `1 each` already converts when the product
      // both states a size and carries mappings, food portions, or label data.
      if (
        (statedMass !== null || statedVolume !== null) &&
        (storedMappings.length > 0 ||
          baseProduct.food !== null ||
          baseProduct.labelNutrition !== null)
      ) {
        probeIndex = probeRequests.length;
        const probeAmounts: Amount[] = [];
        if (statedMass !== null) probeAmounts.push({ value: 1, unit: "g" });
        if (statedVolume !== null) probeAmounts.push({ value: 1, unit: "ml" });
        probeRequests.push({
          product: {
            ...baseProduct,
            unitMappings: [...storedMappings],
            averagePrices: EACH_PROBE_PRICES,
          },
          amounts: probeAmounts,
        });
      }

      items.push({
        kind: "continuous",
        id: member.id,
        baseProduct,
        storedMappings,
        capacity,
        statedMass,
        statedVolume,
        probeIndex,
      });
    }

    stages.push({ massUnit, items });
  }

  const probeQuotes =
    probeRequests.length > 0 ? quoteProducts(probeRequests) : [];

  const plans = stages.map(({ massUnit, items }) => {
    const slots: (CountSlot | ContinuousSlot)[] = [];
    for (const item of items) {
      if (item.kind === "count") {
        slots.push(item);
        continue;
      }
      const {
        id,
        baseProduct,
        storedMappings,
        capacity,
        statedMass,
        statedVolume,
        probeIndex,
      } = item;
      const probe = probeIndex !== null ? probeQuotes[probeIndex] : undefined;
      const connectedMass = statedMass !== null && probe?.[0] != null;
      const connectedVolume =
        statedVolume !== null && probe?.[statedMass !== null ? 1 : 0] != null;
      // Bare "oz" emits both mass and volume; if the engine already resolves
      // `1 each` to either dimension, do not invent the other one.
      const ambiguousOunce = statedMass !== null && statedVolume !== null;
      const massExtra: WUnitMapping | null =
        statedMass && !connectedMass && !(ambiguousOunce && connectedVolume)
          ? {
              a: { value: 1, unit: "each" },
              b: {
                value:
                  massUnit === "kg"
                    ? statedMass / 1000
                    : statedMass / GRAMS_PER_OUNCE,
                unit: massUnit,
              },
            }
          : null;
      const volumeExtra: WUnitMapping | null =
        statedVolume && !connectedVolume && !(ambiguousOunce && connectedMass)
          ? {
              a: { value: 1, unit: "each" },
              b: {
                value: statedVolume / ML_PER_FLUID_OUNCE,
                unit: "fl oz",
              },
            }
          : null;

      if (massExtra && volumeExtra) {
        // Keep ambiguous bare-ounce mass and volume conversions in separate
        // requests so they never form a cross-dimension bridge.
        const massReqIndex = requests.length;
        requests.push({
          product: {
            ...baseProduct,
            unitMappings: [...storedMappings, massExtra],
          },
          amounts: [{ value: 1, unit: massUnit }],
        });
        const volumeReqIndex = requests.length;
        requests.push({
          product: {
            ...baseProduct,
            unitMappings: [...storedMappings, volumeExtra],
          },
          amounts: [{ value: 1, unit: "fl oz" }],
        });
        slots.push({
          kind: "continuous",
          id,
          massRef: { reqIndex: massReqIndex, amountIndex: 0 },
          volumeRef: { reqIndex: volumeReqIndex, amountIndex: 0 },
        });
      } else {
        const reqIndex = requests.length;
        const extra = massExtra ?? volumeExtra;
        requests.push({
          product: {
            ...baseProduct,
            unitMappings: extra
              ? [...storedMappings, extra]
              : [...storedMappings],
          },
          amounts: capacity
            ? [{ value: 1, unit: massUnit }]
            : [
                { value: 1, unit: massUnit },
                { value: 1, unit: "fl oz" },
              ],
        });
        slots.push({
          kind: "continuous",
          id,
          massRef: { reqIndex, amountIndex: 0 },
          volumeRef: capacity ? null : { reqIndex, amountIndex: 1 },
        });
      }
    }
    return { massUnit, slots };
  });

  const allQuotes = quoteProducts(requests);
  const quotedDollar = (
    reqIndex: number,
    amountIndex: number,
  ): number | null => {
    const quote = allQuotes[reqIndex]?.[amountIndex];
    if (!quote || quote.averaged == null) return null;
    const value = quote.price.value;
    return Number.isFinite(value) && value >= 0 ? value : null;
  };

  return plans.map(({ massUnit, slots }) => {
    type QuotedRow = { id: Id; price: number };
    const bases = new Map<
      string,
      { unit: UnitPrice["unit"]; rows: QuotedRow[] }
    >();
    const add = (
      key: string,
      unit: UnitPrice["unit"],
      id: Id,
      price: number,
    ) => {
      const basis = bases.get(key) ?? { unit, rows: [] };
      basis.rows.push({ id, price });
      bases.set(key, basis);
    };

    for (const slot of slots) {
      if (slot.kind === "count") {
        const packPrice = quotedDollar(slot.reqIndex, 0);
        if (packPrice !== null) {
          add(slot.basisKey, "each", slot.id, packPrice / slot.packCount);
        }
        continue;
      }
      const massPrice = quotedDollar(
        slot.massRef.reqIndex,
        slot.massRef.amountIndex,
      );
      if (massPrice !== null) {
        add("mass", massUnit, slot.id, massPrice);
      }
      if (slot.volumeRef) {
        const volumePrice = quotedDollar(
          slot.volumeRef.reqIndex,
          slot.volumeRef.amountIndex,
        );
        if (volumePrice !== null) {
          add("volume", "fl oz", slot.id, volumePrice);
        }
      }
    }

    let best: { unit: UnitPrice["unit"]; rows: QuotedRow[] } | null = null;
    for (const [key, basis] of bases) {
      if (
        basis.rows.length > (best?.rows.length ?? 1) ||
        (key === "mass" &&
          best?.unit === "fl oz" &&
          basis.rows.length === best.rows.length)
      )
        best = basis;
    }
    if (!best) return new Map();
    const { unit, rows } = best;
    return new Map(
      rows.map(({ id, price }) => [
        id,
        { price, unit, label: formatPerUnitPrice({ price, unit }) },
      ]),
    );
  });
}

const APPAREL_ORDER = new Map<string, number>([
  ["xxxs", 1],
  ["3xs", 1],
  ["xxs", 2],
  ["2xs", 2],
  ["xs", 3],
  ["x-small", 3],
  ["extra small", 3],
  ["s", 4],
  ["sm", 4],
  ["small", 4],
  ["m", 5],
  ["md", 5],
  ["med", 5],
  ["medium", 5],
  ["l", 6],
  ["lg", 6],
  ["large", 6],
  ["xl", 7],
  ["x-large", 7],
  ["extra large", 7],
  ["xxl", 8],
  ["2xl", 8],
  ["xxxl", 9],
  ["3xl", 9],
  ["4xl", 10],
]);

const UNICODE_FRACS: Readonly<Record<string, number>> = {
  "½": 0.5,
  "¼": 0.25,
  "¾": 0.75,
  "⅛": 0.125,
  "⅜": 0.375,
  "⅝": 0.625,
  "⅞": 0.875,
  "⅓": 1 / 3,
  "⅔": 2 / 3,
};

const expandFractions = (raw: string): string =>
  raw
    .replaceAll("\u2044", "/")
    .replace(
      /(?:(\d+)[\s-]*)?([½¼¾⅛⅜⅝⅞⅓⅔])/gu,
      (_m, w: string | undefined, f: string) =>
        String(Number(w ?? 0) + (UNICODE_FRACS[f] ?? 0)),
    )
    .replace(
      /(?<![\d./])(?:(\d+)[\s-]+)?(\d{1,2})\/(\d{1,2})(?!\d)/gu,
      (m, w: string | undefined, n: string, d: string) =>
        Number(d) ? String(Number(w ?? 0) + Number(n) / Number(d)) : m,
    )
    .replace(/(\d),(\d{3})(?!\d)/gu, "$1$2");

const LENGTH_MM: Readonly<Record<string, number>> = {
  mm: 1,
  cm: 10,
  m: 1000,
  in: 25.4,
  ft: 304.8,
  yd: 914.4,
};
const LENGTH_RE =
  /(?<![a-z\d.])(\d+(?:\.\d+)?|\.\d+)\s*(mm|cm|yd|ft|in|m|millimet(?:er|re)s?|centimet(?:er|re)s?|met(?:er|re)s?|inch(?:es)?|foot|feet|yards?|["”″'’′])\.?(?![a-z\d])/iu;
const FT_IN_RE =
  /(?<![a-z\d.])(\d+(?:\.\d+)?)\s*(?:ft\.?|foot|feet|['’′])\s*(\d+(?:\.\d+)?)\s*(?:in\.?|inch(?:es)?|["”″])?(?![a-z\d])/iu;

function parseLengthMm(raw: string): number | null {
  if (isApparelShoeSizeText(raw)) return null;
  const text = expandFractions(raw);
  const comp = FT_IN_RE.exec(text);
  if (comp) return Number(comp[1]) * 304.8 + Number(comp[2]) * 25.4;
  const match = LENGTH_RE.exec(text);
  if (!match) return null;
  const u = match[2]!.toLowerCase();
  const key =
    /["”″]/u.test(u) || u.startsWith("inch")
      ? "in"
      : /['’′]/u.test(u) || u === "foot" || u === "feet"
        ? "ft"
        : u.startsWith("millim")
          ? "mm"
          : u.startsWith("centim")
            ? "cm"
            : u.startsWith("met")
              ? "m"
              : u.startsWith("yard")
                ? "yd"
                : u;
  const val = (LENGTH_MM[key] ?? 0) * Number(match[1]);
  return Number.isFinite(val) && val > 0 ? val : null;
}

const NUMBER_TOKEN = String.raw`(?:\d+(?:[ -]\d+\/\d+|\/\d+|[.,]\d+)?[¼½¾⅐-⅞]?|[¼½¾⅐-⅞]|\.\d+)`;
const NUMBER_BOUNDARY = String.raw`(?<![\p{L}\p{N}./])`;
const COUNT_TEXT =
  /\b(?:pack|box|case|set|bag|carton|bundle)\s+of\s+\d+\b|(?<![\p{L}\p{N}./])\d[\d,]*\s*-?\s*(?:ct|cnt|count|pk|packs?|pcs?|pieces?|cans?|bottles?|bars?|bags?|boxes|pods?|capsules?|tablets?|softgels?|gumm(?:y|ies)|rolls?|sheets?|wipes?|pouches?|packets?|sticks?|jars?|tubes?|pairs?|servings?)\b/giu;
const AMOUNT_TEXT = new RegExp(
  String.raw`${NUMBER_BOUNDARY}${NUMBER_TOKEN}\s*-?\s*(?:fl\.?\s*oz|fluid\s+ounces?|ounces?|oz|lbs?|pounds?|kgs?|kilograms?|mg|milligrams?|mcg|micrograms?|g|grams?|ml|milliliters?|millilitres?|l|liters?|litres?|ltr|qts?|quarts?|gals?|gallons?|pts?|pints?)\b`,
  "giu",
);
const LENGTH_UNIT_TEXT = String.raw`(?:mm|cm|yd|ft|in|m|millimet(?:er|re)s?|centimet(?:er|re)s?|met(?:er|re)s?|inch(?:es)?|foot|feet|yards?)\b\.?|["”″'’′]`;
const DIMENSION_TEXT = new RegExp(
  String.raw`${NUMBER_BOUNDARY}(?:${NUMBER_TOKEN}(?:\s*(?:${LENGTH_UNIT_TEXT}))?\s*[x×]\s*){1,2}${NUMBER_TOKEN}\s*(?:${LENGTH_UNIT_TEXT})`,
  "giu",
);
const LENGTH_TEXT = new RegExp(
  String.raw`${NUMBER_BOUNDARY}${NUMBER_TOKEN}\s*(?:${LENGTH_UNIT_TEXT})`,
  "giu",
);

const measureText = (value: string | null, pattern: RegExp) =>
  [...(value ?? "").matchAll(pattern)].map(([match]) => match.trim());

/** A labeled count, with no weight, capacity or length. */
function isCountOnlyMeasure(value: string): boolean {
  return (
    sizeColumnKey(value) === "count" &&
    measureText(value, LENGTH_TEXT).length === 0
  );
}

/** A catalog Size column is redundant when the value has a mass or count basis. */
export function isMassOrCountMeasure(value: string): boolean {
  return isCountOnlyMeasure(value) || extractNetQuantities([value]).has("mass");
}

function normalizeCountFacts(facts: ProductGroupFacts) {
  // Count-only legacy facts can duplicate a count already projected from Product.size.
  for (const key of ["amount", "size"] as const) {
    const fact = facts[key];
    if (!fact || !isCountOnlyMeasure(fact.value)) continue;
    facts.count ??= fact;
    delete facts[key];
  }
}

/** Repair omissions and obsolete facts in stored answers when projecting reads. */
export function readProductGroupFacts(
  member: FactColumns & { facts: ProductGroupFacts },
  specs?: Readonly<Record<string, string>>,
): ProductGroupFacts {
  const spec = (...labels: string[]) =>
    Object.entries(specs ?? {}).find(([label]) =>
      labels.includes(plain(label)),
    )?.[1];
  const verifiedPhysicalSpec = (...labels: string[]) => {
    for (const [label, value] of Object.entries(specs ?? {})) {
      if (!labels.includes(plain(label)) || isCountOnlyMeasure(value)) continue;
      const verified = verifyProductValue(member, value);
      if (verified) return verified;
    }
  };
  const stored = member.facts;
  const facts = verifiedFacts(
    member,
    Object.fromEntries(
      productGroupFactKey.options.map((key) => [key, stored[key]?.value]),
    ),
  );
  if (!facts.flavor) {
    const specFlavor = verifyProductValue(member, spec("flavor", "flavour"));
    if (specFlavor) facts.flavor = specFlavor;
  }
  if (!facts.color) {
    const specColor = verifyProductValue(member, spec("color", "colour"));
    if (specColor) facts.color = specColor;
  }
  normalizeCountFacts(facts);
  // Some old answers stored the only measure under Size regardless of its units.
  const capacity = isCapacity(member);
  if (facts.size && !capacity && sizeColumnKey(facts.size.value) === "amount") {
    facts.amount ??= facts.size;
    delete facts.size;
  }
  const texts = [member.size, member.name];
  const declared = declaredSize({ ...member, aliases: null });

  // Ignore one outer package when the same title states the count of pieces.
  const counts = texts.flatMap((text) => measureText(text, COUNT_TEXT));
  const candidates = counts.flatMap((value) => {
    const [[key, values] = []] = extractNetQuantities([value]);
    return key && isCount(key) && values?.length === 1
      ? [{ value, count: values[0]! }]
      : [];
  });
  const actualCount =
    declared.counts.length === 1 ? declared.counts[0] : undefined;
  if (actualCount !== undefined) {
    const stated = candidates.find(({ count }) => count === actualCount);
    const current =
      facts.count &&
      [...extractNetQuantities([facts.count.value]).values()].flat();
    if (stated && !(current?.length === 1 && current[0] === actualCount)) {
      const count = verifyProductValue(member, stated.value);
      if (count) facts.count = count;
    }
  } else if (
    !facts.count &&
    declared.counts.length === 0 &&
    candidates.length
  ) {
    const count = verifyProductValue(member, candidates[0]!.value);
    if (count) facts.count = count;
  }

  if (
    capacity &&
    facts.amount &&
    !extractNetQuantities([facts.amount.value]).has("mass")
  ) {
    facts.size ??= facts.amount;
    delete facts.amount;
  }
  const amounts = texts.flatMap((text) => measureText(text, AMOUNT_TEXT));
  const genericSize = spec("size");
  const itemSize =
    verifiedPhysicalSpec("dimensions", "length", "capacity") ??
    (genericSize && !isMassOrCountMeasure(genericSize)
      ? verifyProductValue(member, genericSize)
      : undefined) ??
    texts
      .flatMap((text) => measureText(text, DIMENSION_TEXT))
      .map((value) => verifyProductValue(member, value))
      .find(Boolean) ??
    verifyProductValue(member, inferSingleLength(member.size)) ??
    verifyProductValue(member, inferSingleLength(member.name)) ??
    (capacity
      ? amounts
          .filter((value) => extractNetQuantities([value]).has("volume"))
          .map((value) => verifyProductValue(member, value))
          .find(Boolean)
      : undefined);
  if (itemSize) facts.size ??= itemSize;
  if (!facts.amount && !capacity) {
    const amount =
      verifiedPhysicalSpec("net weight", "net volume", "amount", "mass") ??
      amounts
        .filter((value) => {
          const weights = declaredSize({
            name: value,
            size: null,
            aliases: null,
          }).weights;
          return weights.some(([dim, quantity]) => {
            const matches = declared.weights.filter(([key]) => key === dim);
            return matches.length === 1 && matches[0]![1] === quantity;
          });
        })
        .map((value) => verifyProductValue(member, value))
        .find(Boolean);
    if (amount) facts.amount = amount;
  }
  const flavor = verifyProductValue(
    member,
    /\bflavou?r\s*:\s*([^,;()]+)/iu.exec(member.name)?.[1],
  );
  if (flavor) facts.flavor ??= flavor;
  const color = verifyProductValue(
    member,
    /\bcolou?r(?:way)?\s*:\s*([^,;()]+)/iu.exec(member.name)?.[1],
  );
  if (color) facts.color ??= color;
  return facts;
}

function inferSingleLength(name: string | null): string | undefined {
  if (isApparelShoeSizeText(name)) return undefined;
  const [only, ...more] = new Set(measureText(name, LENGTH_TEXT));
  return more.length ? undefined : only;
}

const firstNumber = (raw: string): number | null => {
  const text = expandFractions(raw);
  const metric = /(?<![a-z\d.])m(\d+(?:\.\d+)?)(?![a-wyz\d])/iu.exec(text);
  const m = metric ?? /(?<![a-z\d./])-?(?:\d+(?:\.\d+)?|\.\d+)/iu.exec(text);
  const n = m ? Number(metric ? m[1] : m[0]) : NaN;
  return Number.isFinite(n) ? n : null;
};

/** Sortable number for one catalog spec cell, reusing the quantity parsers. */
export function parseSortableNumber(
  value: string,
  kind: CatalogColumnKind,
): number | null {
  if (kind === "text") return null;
  if (kind === "length") return parseLengthMm(value) ?? firstNumber(value);
  if (kind === "number") return firstNumber(value);
  const { quantities, weights, counts } = declaredSize({
    name: value,
    size: null,
    aliases: null,
  });
  if (kind === "mass" || kind === "volume") {
    const vals = weights.filter(([dim]) => dim === kind);
    return vals.length === 1 ? vals[0]![1] : firstNumber(value);
  }
  if (counts.length === 1) return counts[0]!;
  const dims = [...quantities].filter(([d, v]) => isCount(d) && v.length === 1);
  return dims.length === 1 ? dims[0]![1][0]! : firstNumber(value);
}

function sortableScalar(
  member: FactColumns & { facts: ProductGroupFacts },
): { dimension: string; value: number; rawSize?: string } | null {
  const { amount, count, size } = member.facts;
  const text = amount?.value ?? count?.value ?? size?.value ?? member.size;
  if (!text) return null;
  const { quantities, weights, counts } = declaredSize({
    name: text,
    size: null,
    aliases: null,
  });
  if (amount) {
    const mass = weights.filter(([dim]) => dim === "mass");
    if (mass.length === 1) return { dimension: "mass", value: mass[0]![1] };
    const volume = weights.filter(([dim]) => dim === "volume");
    if (volume.length === 1)
      return { dimension: "volume", value: volume[0]![1] };
  }
  if (count && counts.length === 1) {
    return { dimension: "count", value: counts[0]! };
  }
  const singleDims = [...quantities].filter(([, vals]) => vals.length === 1);
  if (singleDims.length === 1) {
    const [dim, vals] = singleDims[0]!;
    return {
      dimension: isCount(dim) ? "count" : dim,
      value: vals[0]!,
    };
  }
  const lengthMm = parseLengthMm(text);
  if (lengthMm !== null) return { dimension: "length", value: lengthMm };
  const normalized = plain(text);
  const apparel = APPAREL_ORDER.get(normalized);
  if (apparel !== undefined) {
    return { dimension: "apparel", value: apparel, rawSize: text };
  }
  const sizeKey = parseSizeSortKey(text);
  if (sizeKey) {
    return {
      dimension: sizeKey.group === "numeric" ? "number" : "apparel",
      value:
        sizeKey.group === "numeric"
          ? sizeKey.primary
          : sizeKey.groupOrder * 10_000 +
            sizeKey.primary * 10 +
            sizeKey.secondary * 0.01,
      rawSize: text,
    };
  }
  const bareNum = Number(normalized);
  if (Number.isFinite(bareNum) && normalized !== "") {
    return { dimension: "number", value: bareNum };
  }
  return null;
}

/** Numeric sort key for a Product's size/amount, or null when non-numeric. */
export const sortableScalarValue = (
  member: FactColumns & { facts: ProductGroupFacts },
): number | null => sortableScalar(member)?.value ?? null;

const compareByName = (
  a: { name: string; id: string },
  b: { name: string; id: string },
) =>
  a.name.localeCompare(b.name, undefined, {
    numeric: true,
    sensitivity: "base",
  }) || a.id.localeCompare(b.id);

/**
 * Group members smallest first, by the kind of quantity most of them state.
 * Members that state none, or another kind, follow by name.
 */
export function sortProductGroupMembers<
  T extends FactColumns & { id: string; facts: ProductGroupFacts },
>(members: readonly T[]): T[] {
  const parsed = members.map((member) => ({
    member,
    scalar: sortableScalar(member),
  }));
  const voteCounts = new Map<string, number>();
  for (const { scalar } of parsed) {
    if (!scalar) continue;
    voteCounts.set(
      scalar.dimension,
      (voteCounts.get(scalar.dimension) ?? 0) + 1,
    );
  }
  const [main] = [...voteCounts.keys()].sort(
    (a, b) =>
      (voteCounts.get(b) ?? 0) - (voteCounts.get(a) ?? 0) || (a < b ? -1 : 1),
  );
  const rank = ({ scalar }: (typeof parsed)[number]) =>
    scalar?.dimension === main && scalar ? scalar.value : Infinity;
  return parsed
    .sort((a, b) => {
      if (
        main === "apparel" &&
        a.scalar?.dimension === "apparel" &&
        b.scalar?.dimension === "apparel" &&
        a.scalar.rawSize &&
        b.scalar.rawSize
      ) {
        const cmp = compareSizeLabels(a.scalar.rawSize, b.scalar.rawSize);
        if (cmp !== 0) return cmp;
      }
      const [x, y] = [rank(a), rank(b)];
      return x === y ? compareByName(a.member, b.member) : x - y;
    })
    .map(({ member }) => member);
}
