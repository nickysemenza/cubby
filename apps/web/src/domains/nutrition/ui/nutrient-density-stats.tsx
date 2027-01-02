import type { UnitMapping } from "@cubby/schemas/unitmapping";
import {
  getNutrientValueByKey,
  type NutrientsPer100,
} from "@cubby/schemas/usda-food";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import {
  entityDisplayImageKey,
  useEntityDisplayImages,
} from "~/entity/entity-media/entity-display-images";
import { formatCurrency, formatDecimal } from "~/lib/number-format";
import { costPerNutrient, proteinPer100Kcal } from "~/lib/nutrition-intel";
import { safeConvertAmount } from "~/lib/recipe-costing";
import { MoneyIcon } from "~/ui/icons/money.gen";
import { ProteinIcon } from "~/ui/icons/protein.gen";
import { Description } from "~/ui/primitives/description";
import { Row } from "~/ui/surfaces/row";

/** A glyph set in the text run, so the row keeps its baseline alignment. */
const INLINE_GLYPH = "mr-1 inline size-3.5 align-[-0.125em]";

/**
 * Basis-units-per-each — the amount a per-each `price` needs to become a
 * per-basis-unit figure, where "basis" matches whatever unit the USDA
 * per-100 nutrient record is stated in ("g", or "ml" for mL-serving branded
 * foods — see `usdaNutrientBasis`). Resolved via the WASM unit-mapping graph
 * (a stored "1 each = X g/ml" product mapping, same as
 * `ProductNutritionLabel`'s `resolveServingBasis`) rather than assumed,
 * because a package's weight/volume is never derivable from the USDA
 * nutrient record alone. Null when no such edge exists in `mappings`.
 */
export function resolveUnitBasisAmount(
  mappings: UnitMapping[],
  unit: "each" | "serving",
  basis: "g" | "ml",
): number | null {
  const result = safeConvertAmount(
    { value: 1, unit },
    mappings,
    basis === "ml" ? "volume" : "weight",
  );
  if (
    result.isOk() &&
    result.value.unit === basis &&
    Number.isFinite(result.value.value) &&
    result.value.value > 0
  ) {
    return result.value.value;
  }
  return null;
}

export function resolveBasisAmountPerEach(
  mappings: UnitMapping[],
  basis: "g" | "ml",
): number | null {
  return resolveUnitBasisAmount(mappings, "each", basis);
}

interface NutrientDensityFigures {
  proteinDensity: number | null;
  costPerGramProtein: number | null;
  /** Price exists but the quote engine could not reach the per-100 basis yet. */
  needsWeightMapping: boolean;
  /** Which per-each edge is missing: matches the per-100 nutrition basis. */
  missingMappingKind: "weight" | "volume";
}

/**
 * Pure composition behind {@link NutrientDensityStats} — derives protein
 * density and cost per gram of protein from the pre-quoted `costPer100Basis`
 * (dollars per 100 g or 100 mL). Never re-derives a price from raw unit
 * mappings when the quote returned `null`.
 */
export function computeNutrientDensityFigures(
  nutrients: NutrientsPer100,
  price: number | null,
  basis: "g" | "ml",
  costPer100Basis: number | null,
): NutrientDensityFigures {
  const kcal = getNutrientValueByKey(nutrients, "kcal");
  const protein = getNutrientValueByKey(nutrients, "protein");
  const proteinDensity =
    protein != null && kcal != null ? proteinPer100Kcal(protein, kcal) : null;
  const missingMappingKind = basis === "ml" ? "volume" : "weight";

  if (costPer100Basis != null && Number.isFinite(costPer100Basis)) {
    const costPerGramProtein =
      protein != null && protein > 0
        ? costPerNutrient(costPer100Basis, protein)
        : null;
    return {
      proteinDensity,
      costPerGramProtein,
      needsWeightMapping: false,
      missingMappingKind,
    };
  }

  return {
    proteinDensity,
    costPerGramProtein: null,
    needsWeightMapping: price != null && protein != null && protein > 0,
    missingMappingKind,
  };
}

/**
 * Nutrient-density intel — protein-per-100-kcal (same-basis division, always
 * available once both figures exist) and cost-per-gram-protein (from the
 * product's `quoteProducts` per-100 g/mL quote). Shared by product,
 * ingredient, and USDA food detail so "cost per g protein" reads identically
 * everywhere it appears.
 *
 * When a price exists but no weight/volume quote resolves, that renders as an
 * explicit "needs a weight mapping" nudge rather than silently omitting the
 * figure — a missing mapping is a gap to fill, not a reason to guess.
 */
export function NutrientDensityStats({
  nutrients,
  price,
  costPer100Basis,
  mappingProduct,
  basis = "g",
  canSeeStoredMappings = true,
}: {
  nutrients: NutrientsPer100;
  basis?: "g" | "ml";
  /** Per-each price, or null when nothing is priced (gates the missing-size nudge). */
  price: number | null;
  /** Pre-resolved dollars per 100 g / 100 mL from `quoteProducts` (includes measured prices). */
  costPer100Basis: number | null;
  /** The product whose weight mapping would resolve the basis — links the
   * "needs a weight mapping" nudge to where a human fixes it. */
  mappingProduct: { id: string; name: string; brandName?: string | null };
  /**
   * Whether this view actually has access to the product's STORED unit mappings.
   * False on the USDA food page, whose `linkedProducts` projection has no
   * `unitMappings` field — there, an unresolved basis means "this view cannot
   * see the mappings", not "the product lacks one", so claiming a gap would
   * point a human at a product that may already carry the exact mapping.
   * Suppress the nudge rather than assert something this view cannot know.
   */
  canSeeStoredMappings?: boolean;
}) {
  const {
    proteinDensity,
    costPerGramProtein,
    needsWeightMapping,
    missingMappingKind,
  } = computeNutrientDensityFigures(nutrients, price, basis, costPer100Basis);

  const showMappingNudge = needsWeightMapping && canSeeStoredMappings;
  const showZeroProtein =
    (price != null || costPer100Basis != null) &&
    getNutrientValueByKey(nutrients, "protein") === 0;
  const productRef = {
    entityKind: "product",
    entityId: mappingProduct.id,
  } as const;
  const displayImages = useEntityDisplayImages(
    showMappingNudge ? [productRef] : [],
  );

  if (
    proteinDensity == null &&
    costPerGramProtein == null &&
    !showZeroProtein &&
    !showMappingNudge
  )
    return null;

  return (
    <Row gap="md" wrap align="baseline">
      {proteinDensity != null && (
        <Description>
          <ProteinIcon className={INLINE_GLYPH} aria-hidden />
          {formatDecimal(proteinDensity, 1)} g protein / 100 kcal
        </Description>
      )}
      {costPerGramProtein != null ? (
        <Description>
          <MoneyIcon className={INLINE_GLYPH} aria-hidden />
          {formatCurrency(costPerGramProtein)} / g protein
        </Description>
      ) : showZeroProtein ? (
        <Description>
          Zero protein. Cost per gram of protein does not apply.
        </Description>
      ) : showMappingNudge ? (
        <Description>
          Confirm {missingMappingKind === "weight" ? "grams" : "millilitres"}{" "}
          per package for{" "}
          <EntityRefLink
            displayImage={
              displayImages[entityDisplayImageKey(productRef)] ?? null
            }
            entity="product"
            data={mappingProduct}
          />{" "}
          to calculate cost per gram of protein. A serving may be only part of a
          package.
        </Description>
      ) : null}
    </Row>
  );
}
