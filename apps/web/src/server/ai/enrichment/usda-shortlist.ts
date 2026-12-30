import type { EdibleState } from "@cubby/recipebridge";
import type { UsdaFoodListRow } from "@cubby/schemas/usda";
import { type DataType } from "@cubby/schemas/usda-food";

import type { USDAService } from "~/domains/usda-food/server/service/usda.service";
/**
 * USDA shortlist assembly for the AI food matcher.
 *
 * Cookbook ingredients ("AP flour", "orange juice") rarely match the USDA
 * description verbatim, and a single raw name-search is dominated by branded
 * products. This derives structured query profiles from the v2 WASM ingredient
 * parser (`canonical_name`, `form`, `edible_state`, `brand`), queries generic
 * whole-food tables (`sr_legacy_food` + `foundation_food`) first, and only
 * queries `branded_food` when a brand is present or generic results are sparse.
 */
import { USDA_FOOD_SUGGEST_FEATURE } from "~/server/ai/policy/features";
import type { UsdaShortlistEntry } from "~/server/ai/policy/prompts/ingredient-selection";
import { wasm } from "~/server/wasm";

export interface UsdaLookupPort {
  listFoods: USDAService["listFoods"];
}

export interface UsdaIngredientHint {
  canonicalName?: string | null;
  form?: string | null;
  edibleState?: EdibleState | null;
  brand?: string | null;
}

export interface UsdaQueryProfile {
  rawName: string;
  canonicalName: string;
  form: string | null;
  edibleState: EdibleState | null;
  brand: string | null;
  headNoun: string | null;
}

const BRANDED_FALLBACK_MIN_GENERIC_RESULTS = 5;

const containsToken = (haystack: string, needle: string): boolean => {
  const tokens = new Set(haystack.toLowerCase().split(/[\s,-]+/u));
  return needle
    .toLowerCase()
    .split(/[\s,-]+/u)
    .filter(Boolean)
    .every((tok) => tokens.has(tok));
};

const dedupeQueries = (candidates: readonly (string | null | undefined)[]) => {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const candidate of candidates) {
    if (!candidate) continue;
    const trimmed = candidate.replace(/\s+/gu, " ").trim();
    if (trimmed.length === 0) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
};

/**
 * Extract structured v2 ingredient identity (`canonicalName`, `form`,
 * `edibleState`, `brand`, and head noun) from the WASM parser, honoring any
 * explicit caller overrides.
 */
export function buildUsdaQueryProfile(
  name: string,
  hint?: UsdaIngredientHint,
): UsdaQueryProfile {
  const parsed = wasm.parse_ingredient(name);
  const primary = parsed.items[0];
  const { segments } = wasm.decompose_ingredient(name);
  const nameText = segments
    .filter((segment) => segment.field === "name")
    .map((segment) => segment.text)
    .join(" ")
    .trim();

  const canonicalName =
    hint?.canonicalName?.trim() ||
    primary?.canonical_name.trim() ||
    wasm.canonicalize_ingredient_name(name).trim() ||
    name.trim();
  const form = hint?.form?.trim() || primary?.form?.trim() || null;
  const edibleState = hint?.edibleState ?? primary?.edible_state ?? null;
  const brand = hint?.brand?.trim() || primary?.brand?.trim() || null;

  const nounSource = nameText || canonicalName;
  const lastToken = nounSource.split(/\s+/u).filter(Boolean).at(-1) ?? "";
  const headNoun = lastToken.length > 2 ? lastToken : null;

  return {
    rawName: name.trim(),
    canonicalName,
    form,
    edibleState,
    brand,
    headNoun,
  };
}

/**
 * Build prioritized generic USDA query strings from a structured v2 profile:
 * 1. `<canonicalName> <form>` (plus `cooked`/`drained` edible state when informative)
 * 2. `<canonicalName>`
 * 3. verbatim `rawName`
 * 4. parser head noun (>2 chars)
 */
function usdaQueryVariantsForProfile(profile: UsdaQueryProfile): string[] {
  const qualifiedParts: string[] = [profile.canonicalName];
  if (profile.form && !containsToken(profile.canonicalName, profile.form)) {
    qualifiedParts.push(profile.form);
  }
  if (
    (profile.edibleState === "cooked" || profile.edibleState === "drained") &&
    !containsToken(qualifiedParts.join(" "), profile.edibleState)
  ) {
    qualifiedParts.push(profile.edibleState);
  }
  const qualified = qualifiedParts.join(" ").trim();

  return dedupeQueries([
    qualified,
    profile.canonicalName,
    profile.rawName,
    profile.headNoun,
  ]);
}

export function usdaQueryVariants(
  name: string,
  hint?: UsdaIngredientHint,
): string[] {
  return usdaQueryVariantsForProfile(buildUsdaQueryProfile(name, hint));
}

function formatShortlistLine(food: UsdaFoodListRow): string {
  const brand = food.brandedFoodInfo?.brand_owner
    ? `, ${food.brandedFoodInfo.brand_owner}`
    : "";
  return `FDC ${food.fdc_id} [${food.foodInfo.data_type}${brand}]: ${food.foodInfo.description}`;
}

interface SearchSpec {
  query: string;
  dataType: DataType;
  pageSize: number;
}

/**
 * Assemble a deduped USDA shortlist:
 * - Queries `sr_legacy_food` + `foundation_food` first using structured v2
 *   `{ canonicalName, form, edibleState }` variants.
 * - Queries `branded_food` ONLY when `brand` is present on the ingredient OR
 *   when generic queries return fewer than 5 results.
 */
export async function buildUsdaShortlist(
  usdaService: UsdaLookupPort,
  name: string,
  limit = 25,
  hint?: UsdaIngredientHint,
  precomputedProfile?: UsdaQueryProfile,
): Promise<UsdaShortlistEntry[]> {
  const profile = precomputedProfile ?? buildUsdaQueryProfile(name, hint);
  const variants = usdaQueryVariantsForProfile(profile);
  const primaryQuery = variants[0] ?? profile.canonicalName;
  const secondaryQuery = variants[1];
  const fallbackQuery = variants[2];

  const genericSpecs: SearchSpec[] = [];
  if (primaryQuery) {
    genericSpecs.push(
      {
        query: primaryQuery,
        dataType: "sr_legacy_food",
        pageSize: 15,
      },
      {
        query: primaryQuery,
        dataType: "foundation_food",
        pageSize: 10,
      },
    );
  }
  if (secondaryQuery) {
    genericSpecs.push({
      query: secondaryQuery,
      dataType: "sr_legacy_food",
      pageSize: 10,
    });
  }
  if (fallbackQuery) {
    genericSpecs.push({
      query: fallbackQuery,
      dataType: "sr_legacy_food",
      pageSize: 8,
    });
  }

  const brandedQuery = profile.brand
    ? containsToken(profile.rawName, profile.brand)
      ? profile.rawName
      : `${profile.brand} ${profile.canonicalName}`.trim()
    : null;

  const initialSpecs: SearchSpec[] = brandedQuery
    ? [
        ...genericSpecs,
        { query: brandedQuery, dataType: "branded_food", pageSize: 15 },
      ]
    : genericSpecs;

  const runSpecs = (specs: readonly SearchSpec[]) =>
    Promise.all(
      specs.map((spec) =>
        usdaService.listFoods(
          spec.query,
          spec.dataType,
          { orderBy: "relevance", direction: "asc" },
          { pageIndex: 0, pageSize: spec.pageSize },
        ),
      ),
    );

  const byId = new Map<number, UsdaShortlistEntry>();
  const collect = (pages: Awaited<ReturnType<typeof runSpecs>>) => {
    for (const { data } of pages) {
      for (const food of data) {
        if (byId.has(food.fdc_id)) continue;
        byId.set(food.fdc_id, {
          fdcId: food.fdc_id,
          line: formatShortlistLine(food),
          food,
        });
      }
    }
  };

  collect(await runSpecs(initialSpecs));

  if (
    !brandedQuery &&
    primaryQuery &&
    byId.size < BRANDED_FALLBACK_MIN_GENERIC_RESULTS
  ) {
    collect(
      await runSpecs([
        { query: primaryQuery, dataType: "branded_food", pageSize: 15 },
      ]),
    );
  }

  return [...byId.values()].slice(0, limit);
}

export const usdaFoodSpec = {
  ...USDA_FOOD_SUGGEST_FEATURE.selection,
  feature: USDA_FOOD_SUGGEST_FEATURE,
};
