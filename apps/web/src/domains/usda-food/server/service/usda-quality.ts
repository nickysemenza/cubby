import {
  dataCheckFacet,
  dataCheckKind,
  dataCheckMessage,
  dataChecksByEntity,
  dataQualityFacets,
  qualityCompleteness,
  qualityStatusOf,
  type DataCheckOf,
  type DataQuality,
  type DataQualityGap,
} from "@cubby/schemas/data-quality";
import type { EntityQualityCheckState } from "@cubby/schemas/data-quality-shape";
import type { FieldExplanationOutput } from "@cubby/schemas/field-explanation";
import type { FoodSummaryCompact } from "@cubby/schemas/usda-food";

import { releaseId as releaseIdSchema } from "~/domains/usda-release/release";
import { buildQualityBreakdown } from "~/server/generic/data-quality/repo/hydrate";
import { qualityTerms } from "~/server/generic/data-quality/repo/presentation";

export type UsdaFoodCheck = DataCheckOf<"usda-food">;

const KNOWN_BRANDED_BASIS_UNITS = new Set([
  "g",
  "gm",
  "grm",
  "gram",
  "grams",
  "ml",
  "mlt",
  "mc",
  "milliliter",
  "milliliters",
]);

export type UsdaFoodQualityInput = {
  food: Pick<
    FoodSummaryCompact,
    "fdc_id" | "foodInfo" | "brandedFoodInfo" | "nutritionInfo"
  >;
  /** Active USDA release id (`YYYY-MM`), or null when release metadata is unavailable. */
  release: string | null;
  /** FDC ID requested by the caller, if looking up a specific revision. */
  requestedFdcId?: number;
};

/**
 * Whether this food's per-100 nutrient basis (100 g or 100 mL) is known.
 * Non-branded USDA datasets are stated per 100 g; branded foods require an
 * explicit g/mL serving basis unit rather than falling back to a default.
 */
export function hasKnownUsdaNutrientBasis(
  food: UsdaFoodQualityInput["food"],
): boolean {
  const hasNutrients = Object.values(
    food.nutritionInfo.nutrientsPer100 ?? {},
  ).some(
    (amount) =>
      typeof amount === "number" && Number.isFinite(amount) && amount >= 0,
  );
  if (!hasNutrients) return false;
  if (food.foodInfo.data_type !== "branded_food") return true;
  const rawUnit = food.brandedFoodInfo?.serving?.serving_size_unit
    ?.trim()
    .toLowerCase();
  return rawUnit != null && KNOWN_BRANDED_BASIS_UNITS.has(rawUnit);
}

/** Evaluate the three declared USDA food checks from live release facts. */
export function evaluateUsdaFoodChecks({
  food,
  release,
  requestedFdcId,
}: UsdaFoodQualityInput): Record<UsdaFoodCheck, EntityQualityCheckState> {
  const releaseFound =
    release !== null && releaseIdSchema.safeParse(release).success;
  const revisionFound =
    Number.isInteger(food.fdc_id) &&
    food.fdc_id > 0 &&
    food.foodInfo.description.trim().length > 0 &&
    (requestedFdcId === undefined || food.fdc_id === requestedFdcId);
  const basisKnown = hasKnownUsdaNutrientBasis(food);
  return {
    usda_food_release: releaseFound ? "pass" : "gap",
    usda_food_revision: revisionFound ? "pass" : "gap",
    usda_food_nutrient_basis: basisKnown ? "pass" : "gap",
  };
}

/** Compute `DataQuality` for a USDA food using the shared scoring rules. */
export function evaluateUsdaFoodQuality(
  input: UsdaFoodQualityInput,
): DataQuality {
  const checks = dataChecksByEntity["usda-food"].options;
  const states = evaluateUsdaFoodChecks(input);
  const unresolved: UsdaFoodCheck[] = [];
  const gaps: DataQualityGap[] = [];
  const targetId = String(input.food.fdc_id);
  for (const check of checks) {
    if (states[check] === "gap") {
      unresolved.push(check);
      gaps.push({
        check,
        facet: dataCheckFacet[check],
        kind: dataCheckKind[check],
        targetType: "usda-food",
        targetId,
        message: dataCheckMessage[check],
      });
    }
  }
  const terms = qualityTerms(checks, unresolved, []);
  const completeness = qualityCompleteness(terms);
  const facets = dataQualityFacets["usda-food"].map((name) => ({
    name,
    status: qualityStatusOf(
      terms.filter((term) => dataCheckFacet[term.check] === name),
    ),
    gaps: gaps.filter((gap) => gap.facet === name),
  }));
  return {
    status: qualityStatusOf(terms),
    ...completeness,
    facets,
    gaps,
    exceptions: [],
    relatedGaps: [],
    relatedExceptions: [],
  };
}

/** Compute the full checklist breakdown using the shared explanation contract. */
export function buildUsdaFoodQualityBreakdown(
  input: UsdaFoodQualityInput,
): NonNullable<FieldExplanationOutput["qualityBreakdown"]> {
  const checks = dataChecksByEntity["usda-food"].options;
  const states = evaluateUsdaFoodChecks(input);
  const unresolved = checks.filter((check) => states[check] === "gap");
  return buildQualityBreakdown(checks, unresolved, [], [], "usda-food");
}
