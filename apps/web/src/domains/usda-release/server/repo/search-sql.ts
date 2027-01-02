import { DATA_TYPE_PRIORITY } from "@cubby/schemas/usda-food";
import type { DataType } from "@cubby/schemas/usda-food";

import type { FoodSearchArgs } from "../../release";

export function sqlOrderBy(orderBy: FoodSearchArgs["orderBy"]): string {
  switch (orderBy) {
    case "data_type":
      return "data_type";
    case "fdc_id":
      return "fdc_id";
    default:
      return "description";
  }
}

export function sqlDirection(direction: FoodSearchArgs["direction"]): string {
  return direction === "desc" ? "DESC" : "ASC";
}

// SQL CASE that maps `data_type` to the existing richness preference. Relevance
// search uses this only after textual fit and description specificity: data
// types describe different evidence sources, not a universal quality ladder.
// Only the four food types are spelled out; everything else (the rare,
// near-empty sampling/research records) falls to the ELSE bucket. Priorities are
// bind-safe integer literals from a trusted constant, and `column` is fixed by
// the caller rather than user input.
export function dataTypePriorityCase(column: string): string {
  const whens = (
    [
      "sr_legacy_food",
      "survey_fndds_food",
      "foundation_food",
      "branded_food",
    ] as const
  )
    .map((dt) => `WHEN '${dt}' THEN ${DATA_TYPE_PRIORITY[dt]}`)
    .join(" ");
  return `CASE ${column} ${whens} ELSE 99 END`;
}

// Coarse food-source tier for relevance search: reference whole foods
// (SR Legacy, Foundation, Survey/FNDDS) before branded label rows, and
// sampling/research provenance records last. Keeps reference datasets competing
// fairly by FTS5 BM25 rank + description specificity while preventing noisy
// branded rows from outranking generic reference foods at the same match tier.
export function foodSourceTierCase(column: string): string {
  return (
    `CASE ${column}` +
    ` WHEN 'sr_legacy_food' THEN 0` +
    ` WHEN 'foundation_food' THEN 0` +
    ` WHEN 'survey_fndds_food' THEN 0` +
    ` WHEN 'branded_food' THEN 1` +
    ` ELSE 2 END`
  );
}

// SQL CASE that scores how closely a row's description matches the raw search
// term (lower = surfaced first). This is the "smart" tier that mimics USDA FDC's
// own search — it floats a literal "VANILLA BEAN" above noisy long descriptions
// like "VANILLA BEAN COCONUTMILK, VANILLA BEAN" that BM25 over-rewards because
// the query tokens repeat.
//
// Four tiers, because a bare prefix match isn't specific enough: FTS matches on
// `term*`, so searching "butter" also matches "Butterbur" (a Japanese
// vegetable), and since the tiers below it only compare description LENGTH,
// "Butterbur, canned" outranked "Butter, whipped, with salt" on brevity alone.
// Tier 1 requires the term to end at a word boundary — a space or a comma,
// which is how USDA separates a food from its qualifiers ("Butter, salted",
// "Butter oil, anhydrous") — so real butters sort above butterbur while the
// plain-prefix tier still catches everything else.
//
// Both the column and bound term normalize comma separators (", " or "," -> " ")
// so space-separated queries like "garlic raw" match USDA's "Garlic, raw" at
// tier 0 exact instead of losing to branded descriptions like
// "GARLIC RAW SAUERKRAUT, GARLIC" at tier 1.
//
// `substr` comparisons, not `LIKE`: D1 and Durable Object SQLite reject a LIKE
// pattern over 50 bytes, so a long typed query 500'd the whole search.
// `column` is a fixed column name (not a bind surface); bind
// `matchQualityBindings` in SQL appearance order.
export function matchQualityCase(column: string): string {
  const normalized = `trim(replace(replace(replace(replace(${column}, ',', ' '), '  ', ' '), '  ', ' '), '  ', ' '))`;
  return (
    `CASE WHEN ${normalized} = ? COLLATE NOCASE THEN 0` +
    ` WHEN substr(${normalized}, 1, ?) = ? COLLATE NOCASE AND substr(${normalized}, ?, 1) = ' ' THEN 1` +
    ` WHEN substr(${normalized}, 1, ?) = ? COLLATE NOCASE THEN 2 ELSE 3 END`
  );
}

function normalizeMatchTerm(term: string): string {
  return term.replace(/,\s*/g, " ").replace(/\s+/g, " ").trim();
}

/** The bind values `matchQualityCase` expects, in SQL appearance order. */
export function matchQualityBindings(term: string): Array<string | number> {
  const normalized = normalizeMatchTerm(term);
  const length = Array.from(normalized).length;
  return [normalized, length, normalized, length + 1, length, normalized];
}

// The four user-facing food types. The other five (agricultural_acquisition,
// market_acquisition, sample_food, sub_sample_food, experimental_food) are the
// Foundation sampling pipeline + research records — provenance, not pickable
// foods — which USDA FDC itself doesn't surface in food search.
const FOOD_DATA_TYPES = [
  "branded_food",
  "foundation_food",
  "sr_legacy_food",
  "survey_fndds_food",
] as const;

interface DataTypePredicate {
  sql: string;
  values: string[];
}

// Builds the data_type SQL predicate + bind values for a given column.
// Precedence: an explicit single `dataTypeFilter` wins, then a multi-type
// `dataTypes` list, then `foodsOnly` (the user-facing food
// types). Returns empty sql when none apply (all types).
export function dataTypePredicate(
  column: string,
  dataTypeFilter: string | undefined,
  foodsOnly: boolean | undefined,
  dataTypes?: readonly DataType[],
): DataTypePredicate {
  if (dataTypeFilter) return { sql: `${column} = ?`, values: [dataTypeFilter] };
  const multi = dataTypes ?? [];
  if (multi.length > 0) {
    return {
      sql: `${column} IN (${multi.map(() => "?").join(", ")})`,
      values: [...multi],
    };
  }
  if (foodsOnly) {
    return {
      sql: `${column} IN (${FOOD_DATA_TYPES.map(() => "?").join(", ")})`,
      values: [...FOOD_DATA_TYPES],
    };
  }
  return { sql: "", values: [] };
}
