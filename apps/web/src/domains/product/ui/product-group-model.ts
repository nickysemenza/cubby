import {
  productGroupFactKey,
  type ProductGroupFactKey,
  type ProductGroupOut,
} from "@cubby/schemas/product-group";

export type ProductGroupMember = ProductGroupOut["members"][number];

const SIZE_ONLY_FACT_KEYS = new Set<ProductGroupFactKey>([
  "amount",
  "count",
  "size",
]);

export const PRODUCT_GROUP_FACT_LABELS: Readonly<
  Record<ProductGroupFactKey, string>
> = {
  amount: "Amount",
  count: "Count",
  size: "Size",
  color: "Color",
  flavor: "Flavor",
};

const normalizeFact = (value: string | undefined): string =>
  (value ?? "").normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase();

/**
 * Fact columns that actually distinguish members of a group: at least one
 * member states a value, and members do not all state the exact same value.
 */
export function differingGroupFactKeys(
  members: readonly Pick<ProductGroupMember, "facts">[],
): ProductGroupFactKey[] {
  if (members.length < 2) return [];
  const columns: ProductGroupFactKey[] = [];
  for (const key of productGroupFactKey.options) {
    let anyPresent = false;
    const distinct = new Set<string>();
    for (const member of members) {
      const normalized = normalizeFact(member.facts[key]?.value);
      if (normalized) anyPresent = true;
      distinct.add(normalized);
    }
    if (anyPresent && distinct.size > 1) columns.push(key);
  }
  return columns;
}

/**
 * "Sizes" when only amount, count, or size differ; "Versions" otherwise
 * (including when color/flavor differ or when no stated fact differs yet).
 */
export function productGroupTitle(
  differingKeys: readonly ProductGroupFactKey[],
): "Sizes" | "Versions" {
  return differingKeys.length > 0 &&
    differingKeys.every((key) => SIZE_ONLY_FACT_KEYS.has(key))
    ? "Sizes"
    : "Versions";
}

export function hasAnyGroupUnitPrice(
  members: readonly Pick<ProductGroupMember, "unitPrice">[],
): boolean {
  return members.some((member) => member.unitPrice !== null);
}

// ── Comparable amount / count / size ordering ──────────────────────────────

type ParsedQuantity = {
  dimension: "mass" | "volume" | "length" | "count" | "number" | "apparel";
  value: number;
};

const MASS_TO_GRAMS: Record<string, number> = {
  mg: 0.001,
  milligram: 0.001,
  milligrams: 0.001,
  g: 1,
  gm: 1,
  gms: 1,
  gram: 1,
  grams: 1,
  kg: 1000,
  kilogram: 1000,
  kilograms: 1000,
  oz: 28.349_523_125,
  ounce: 28.349_523_125,
  ounces: 28.349_523_125,
  lb: 453.592_37,
  lbs: 453.592_37,
  pound: 453.592_37,
  pounds: 453.592_37,
};

const VOLUME_TO_ML: Record<string, number> = {
  ml: 1,
  milliliter: 1,
  milliliters: 1,
  millilitre: 1,
  millilitres: 1,
  cl: 10,
  dl: 100,
  l: 1000,
  liter: 1000,
  liters: 1000,
  litre: 1000,
  litres: 1000,
  "fl oz": 29.573_529_562_5,
  "fl. oz": 29.573_529_562_5,
  "fl. oz.": 29.573_529_562_5,
  floz: 29.573_529_562_5,
  "fluid oz": 29.573_529_562_5,
  "fluid ounce": 29.573_529_562_5,
  "fluid ounces": 29.573_529_562_5,
  tsp: 4.928_921_593_75,
  tbsp: 14.786_764_781_25,
  cup: 236.588_236_5,
  cups: 236.588_236_5,
  pt: 473.176_473,
  pint: 473.176_473,
  pints: 473.176_473,
  qt: 946.352_946,
  quart: 946.352_946,
  quarts: 946.352_946,
  gal: 3785.411_784,
  gallon: 3785.411_784,
  gallons: 3785.411_784,
};

const LENGTH_TO_MM: Record<string, number> = {
  mm: 1,
  millimeter: 1,
  millimeters: 1,
  cm: 10,
  centimeter: 10,
  centimeters: 10,
  m: 1000,
  meter: 1000,
  meters: 1000,
  in: 25.4,
  inch: 25.4,
  inches: 25.4,
  '"': 25.4,
  ft: 304.8,
  foot: 304.8,
  feet: 304.8,
  "'": 304.8,
  yd: 914.4,
  yard: 914.4,
  yards: 914.4,
};

const COUNT_UNITS = new Set([
  "ct",
  "count",
  "pk",
  "pack",
  "packs",
  "pc",
  "pcs",
  "piece",
  "pieces",
  "ea",
  "each",
  "bag",
  "bags",
  "box",
  "boxes",
  "can",
  "cans",
  "bottle",
  "bottles",
  "roll",
  "rolls",
  "sheet",
  "sheets",
  "pod",
  "pods",
  "tab",
  "tabs",
  "tablet",
  "tablets",
  "capsule",
  "capsules",
  "pair",
  "pairs",
  "set",
]);

const APPAREL_ORDER: Record<string, number> = {
  xxxs: 0,
  "3xs": 0,
  xxs: 1,
  "2xs": 1,
  xs: 2,
  "x-small": 2,
  "extra small": 2,
  s: 3,
  sm: 3,
  small: 3,
  m: 4,
  md: 4,
  med: 4,
  medium: 4,
  l: 5,
  lg: 5,
  large: 5,
  xl: 6,
  "x-large": 6,
  "extra large": 6,
  xxl: 7,
  "2xl": 7,
  "2x": 7,
  xxxl: 8,
  "3xl": 8,
  "3x": 8,
  xxxxl: 9,
  "4xl": 9,
  "4x": 9,
  "5xl": 10,
  "5x": 10,
};

function parseLeadingNumber(
  text: string,
): { value: number; rest: string } | null {
  // Mixed fraction e.g. "1 1/2 in" or "1-1/2 in"
  const mixed = /^(\d+)[\s-]+(\d+)\s*\/\s*(\d+)(.*)$/u.exec(text);
  if (mixed) {
    const whole = Number(mixed[1]);
    const num = Number(mixed[2]);
    const den = Number(mixed[3]);
    if (den > 0) return { value: whole + num / den, rest: mixed[4]!.trim() };
  }
  // Simple fraction e.g. "3/4 in"
  const frac = /^(\d+)\s*\/\s*(\d+)(.*)$/u.exec(text);
  if (frac) {
    const num = Number(frac[1]);
    const den = Number(frac[2]);
    if (den > 0) return { value: num / den, rest: frac[3]!.trim() };
  }
  // Decimal or integer e.g. "16.5 oz", "1,000 ml"
  const dec = /^(\d+(?:,\d{3})*(?:\.\d+)?)(.*)$/u.exec(text);
  if (dec) {
    const value = Number(dec[1]!.replace(/,/gu, ""));
    if (Number.isFinite(value)) return { value, rest: dec[2]!.trim() };
  }
  return null;
}

function parseComparableValue(
  raw: string | undefined,
  allowApparel: boolean,
): ParsedQuantity | null {
  const text = normalizeFact(raw);
  if (!text) return null;

  if (allowApparel && text in APPAREL_ORDER) {
    return { dimension: "apparel", value: APPAREL_ORDER[text]! };
  }

  // Handle "pack of 12", "box of 24"
  const ofCount = /^(?:pack|box|case|set|bag)\s+of\s+(\d+(?:\.\d+)?)$/u.exec(
    text,
  );
  if (ofCount) {
    return { dimension: "count", value: Number(ofCount[1]) };
  }

  // Handle multipack "12 x 2 oz" or "12x16oz" -> total quantity if unit known
  const multi = /^(\d+(?:\.\d+)?)\s*[x×]\s*(\d+(?:\.\d+)?)\s*(.+)$/u.exec(text);
  if (multi) {
    const multiplier = Number(multi[1]);
    const inner = parseComparableValue(`${multi[2]} ${multi[3]}`, false);
    if (inner && Number.isFinite(multiplier) && multiplier > 0) {
      return { dimension: inner.dimension, value: inner.value * multiplier };
    }
  }

  const parsed = parseLeadingNumber(text);
  if (!parsed) return null;
  const unit = parsed.rest.replace(/\.$/u, "").replace(/^-+/u, "").trim();
  if (!unit) return { dimension: "number", value: parsed.value };
  if (unit in MASS_TO_GRAMS)
    return { dimension: "mass", value: parsed.value * MASS_TO_GRAMS[unit]! };
  if (unit in VOLUME_TO_ML)
    return { dimension: "volume", value: parsed.value * VOLUME_TO_ML[unit]! };
  if (unit in LENGTH_TO_MM)
    return { dimension: "length", value: parsed.value * LENGTH_TO_MM[unit]! };
  if (COUNT_UNITS.has(unit)) return { dimension: "count", value: parsed.value };
  return null;
}

function comparableDimension(
  values: readonly (ParsedQuantity | null)[],
): ParsedQuantity["dimension"] | null {
  const dimensions = new Set<ParsedQuantity["dimension"]>();
  let parsedCount = 0;
  for (const item of values) {
    if (!item) continue;
    parsedCount += 1;
    dimensions.add(item.dimension);
  }
  return parsedCount >= 2 && dimensions.size === 1
    ? ([...dimensions][0] ?? null)
    : null;
}

const compareName = (
  a: Pick<ProductGroupMember, "name" | "id">,
  b: Pick<ProductGroupMember, "name" | "id">,
) =>
  a.name.localeCompare(b.name, undefined, {
    numeric: true,
    sensitivity: "base",
  }) || a.id.localeCompare(b.id);

/**
 * Order group members by comparable amount, count, or size ascending when at
 * least two members parse onto a single comparable dimension; otherwise by
 * name. Ties and unparseable stragglers fall back to name order.
 */
export function sortProductGroupMembers<
  T extends Pick<ProductGroupMember, "id" | "name" | "facts">,
>(members: readonly T[]): T[] {
  if (members.length < 2) return [...members];

  const candidates: Array<{
    key: "amount" | "count" | "size";
    allowApparel: boolean;
  }> = [
    { key: "amount", allowApparel: false },
    { key: "count", allowApparel: false },
    { key: "size", allowApparel: true },
  ];

  for (const { key, allowApparel } of candidates) {
    const parsed = members.map((member) =>
      parseComparableValue(member.facts[key]?.value, allowApparel),
    );
    const dimension = comparableDimension(parsed);
    if (!dimension) continue;

    return members
      .map((member, index) => ({ member, quantity: parsed[index] ?? null }))
      .sort((a, b) => {
        if (a.quantity !== null && b.quantity !== null) {
          const diff = a.quantity.value - b.quantity.value;
          if (Math.abs(diff) > 1e-9) return diff;
          return compareName(a.member, b.member);
        }
        if (a.quantity !== null) return -1;
        if (b.quantity !== null) return 1;
        return compareName(a.member, b.member);
      })
      .map((entry) => entry.member);
  }

  return [...members].sort(compareName);
}

/**
 * Resolve which `correctGroup` call removes `rowId` from the group being
 * viewed on `currentId`'s page:
 * - For another member row: subject = rowId, kind = "not_with", productId = currentId.
 * - For the current Product's own row: subject = currentId, kind = "not_with",
 *   productId = first other member in the group.
 */
export function removeMemberCorrection(
  currentId: ProductGroupMember["id"],
  rowId: ProductGroupMember["id"],
  members: readonly Pick<ProductGroupMember, "id">[],
): {
  id: ProductGroupMember["id"];
  correction: { kind: "not_with"; productId: ProductGroupMember["id"] };
} | null {
  if (rowId !== currentId) {
    return {
      id: rowId,
      correction: { kind: "not_with", productId: currentId },
    };
  }
  const peer = members.find((member) => member.id !== currentId);
  if (!peer) return null;
  return {
    id: currentId,
    correction: { kind: "not_with", productId: peer.id },
  };
}
