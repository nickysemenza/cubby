import type { ProductGroupFacts } from "@cubby/schemas/product-group";

export {
  comparisonPricePositions,
  type PricePosition,
} from "../comparison-price-positions";

const FACT_ORDER = [
  "Flavor",
  "Color",
  "Material",
  "Size",
  "Dimensions",
  "Diameter",
  "Length",
  "Capacity",
  "Mass",
  "Per pack",
];

const MEASURE_UNIT_ALIASES: Record<string, string> = {
  inches: "in",
  inch: "in",
  feet: "ft",
  foot: "ft",
  gallons: "gal",
  gallon: "gal",
  quarts: "qt",
  quart: "qt",
  qts: "qt",
  pints: "pt",
  pint: "pt",
  pts: "pt",
  liters: "L",
  litres: "L",
  liter: "L",
  litre: "L",
  l: "L",
  lbs: "lb",
  ounces: "oz",
  ounce: "oz",
};

const MEASURE_UNIT =
  /(?<=\d)\s*(fl\.?\s*oz|mm|cm|m|in(?:ch(?:es)?)?|ft|feet|foot|ml|l|lit(?:er|re)s?|gal(?:lons?)?|qts?|quarts?|pts?|pints?|kg|g|mg|lbs?|oz|ounces?)\.?(?![\p{L}])/giu;
const LENGTH = /(?: (?:mm|cm|m|in|ft)|["″′'])$/u;
const VOLUME = / (?:fl oz|ml|L|gal|qt|pt)$/u;
const MASS = / (?:kg|g|mg|lb)$/u;

function normalizeMeasure(value: string) {
  return value
    .replace(MEASURE_UNIT, (_, raw: string) => {
      const unit = raw.toLowerCase().replace(".", "");
      return ` ${MEASURE_UNIT_ALIASES[unit] ?? unit.replace(/\s+/gu, " ")}`;
    })
    .replace(
      /(?<=\d|\bin|\bft|\bmm|\bcm)\s*(?:[×x]|\bby\b)\s*(?=\d)/giu,
      " × ",
    );
}

const labelKey = (label: string) => label.trim().toLowerCase();

function specLabel(label: string): string {
  switch (labelKey(label)) {
    case "color":
    case "colour":
      return "Color";
    case "volume":
      return "Capacity";
    case "weight":
    case "net weight":
      return "Mass";
    case "count":
    case "pack":
    case "pack count":
    case "pack size":
    case "pieces":
    case "per pack":
      return "Per pack";
    default:
      return (
        FACT_ORDER.find((known) => labelKey(known) === labelKey(label)) ??
        label.trim()
      );
  }
}

function measureLabel(value: string) {
  if (/\d.*?(?:[×x]|\bby\b)\s*\d/iu.test(value) && LENGTH.test(value))
    return "Dimensions";
  if (/^[⌀Øø]|\b(?:diameter|dia\.?)\b/iu.test(value)) return "Diameter";
  if (LENGTH.test(value)) return "Length";
  if (VOLUME.test(value)) return "Capacity";
  if (MASS.test(value)) return "Mass";
  return "Size";
}

function comparableFactValue(label: string, value: string) {
  const normalized = value.toLowerCase().normalize("NFKC").replace(/\s+/gu, "");
  return label === "Per pack"
    ? normalized.replace(
        /(?:[- ]?(?:counts?|ct|packs?|pk|pieces?|pcs?|sets?))$/u,
        "",
      )
    : normalized;
}

/** Prefer explicitly named specs; keep sourced facts that identify other dimensions. */
export function comparisonFacts(
  facts: ProductGroupFacts | undefined,
  specs?: Record<string, string>,
): ReadonlyMap<string, string> {
  const values = new Map<string, string>();
  for (const [label, raw] of Object.entries(specs ?? {})) {
    const value = raw.trim();
    if (!label.trim() || !value) continue;
    const canonicalLabel = specLabel(label);
    const isMeasure = [
      "Size",
      "Length",
      "Dimensions",
      "Diameter",
      "Capacity",
      "Mass",
    ].includes(canonicalLabel);
    const display = isMeasure ? normalizeMeasure(value) : value;
    const normalized = comparableFactValue(canonicalLabel, display);
    values.set(
      canonicalLabel === "Size" ? measureLabel(display) : canonicalLabel,
      canonicalLabel === "Per pack" && /^\d+$/u.test(normalized)
        ? normalized
        : display,
    );
  }
  for (const [key, fact] of Object.entries(facts ?? {})) {
    const raw = fact?.value.trim();
    if (!raw) continue;
    const value =
      key === "amount" || key === "size" ? normalizeMeasure(raw) : raw;
    const label =
      key === "color"
        ? "Color"
        : key === "flavor"
          ? "Flavor"
          : key === "count"
            ? "Per pack"
            : measureLabel(value);
    if (values.has(label)) continue;
    const normalized = comparableFactValue(label, value);
    if (
      [...values].some(
        ([otherLabel, otherValue]) =>
          (label === otherLabel ||
            !["Color", "Flavor", "Per pack"].includes(label)) &&
          comparableFactValue(label, otherValue) === normalized,
      )
    )
      continue;
    values.set(
      label,
      label === "Per pack" && /^\d+$/u.test(normalized) ? normalized : value,
    );
  }
  return values;
}

export function comparisonFactLabels(
  rows: Iterable<ReadonlyMap<string, string>>,
) {
  const labels = new Set<string>();
  for (const row of rows) for (const label of row.keys()) labels.add(label);
  const order = (label: string) => {
    const index = FACT_ORDER.indexOf(label);
    return index === -1 ? FACT_ORDER.length : index;
  };
  return [...labels].sort((a, b) => order(a) - order(b) || a.localeCompare(b));
}
