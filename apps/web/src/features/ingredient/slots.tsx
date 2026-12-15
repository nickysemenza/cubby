import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { hasKnownEstimate } from "@cubby/schemas/nutrition";
import {
  TIER1_NUTRIENTS,
  TIER1_NUTRIENT_KEYS,
  type NutrientKey,
} from "@cubby/usda";
import { useState } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import type { DetailSlotComponent } from "~/entity/entity-detail/detail-slots";
import { EvidenceNotes } from "~/features/nutrition/evidence-notes";
import { FoodHistory } from "~/features/nutrition/food-history";
import { FullNutrientBreakdown } from "~/features/nutrition/full-nutrient-breakdown";
import {
  computeNutrientDensityFigures,
  NutrientDensityStats,
} from "~/features/nutrition/nutrient-density-stats";
import { ProductNutritionLabel } from "~/features/nutrition/product-nutrition-label";
import { RecipeUsagesTable } from "~/features/recipe/recipe-usages-table";
import { useReparseUsage } from "~/features/recipe/use-reparse-usage";
import { productEvidence } from "~/lib/label-nutrition";
import { calculateFoodAmount } from "~/lib/meal-food-nutrition";
import { formatCurrency } from "~/lib/number-format";
import { trimAmount, formatEstimate } from "~/lib/nutrition-format";
import { usdaFoodSourceOf } from "~/lib/nutrition-provenance";
import { getAllUnitMappingsFromProduct } from "~/lib/unit-mapping-utils";
import { Picker } from "~/ui/forms/picker";
import { Description } from "~/ui/primitives/description";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Stack } from "~/ui/surfaces/stack";

function ratioText(
  values: number[],
  total: number,
  format: (n: number) => string,
) {
  const low = Math.min(...values),
    high = Math.max(...values);
  const range =
    low === high
      ? format(low)
      : format(low) === format(high)
        ? `≈${format(low)}`
        : `${format(low)}–${format(high)}`;
  return values.length === total
    ? range
    : `${values.length === 1 ? "Proxy" : "Coverage"} ${values.length}/${total} · ${range}`;
}

const mainNutrients: NutrientKey[] = ["kcal", "protein", "carbs", "fat"];

export const IngredientNutritionProduct: DetailSlotComponent<"ingredient"> = ({
  record: ingredient,
}) => {
  const [view, setView] = useState("recipe");
  const products = ingredient.product.map((p) => ({
    id: p.id,
    name: p.name,
    stocked: ingredient.nutritionComparison?.products.some(
      (source) => source.productId === p.id && source.stocked,
    ),
    brandName: fieldValueOf(p.fields.brandName),
    price: fieldValueOf(p.fields.price),
    food: fieldValueOf(p.fields.food),
    unitMappings: p.unitMappings,
    labelNutrition: p.labelNutrition,
  }));
  const rows = products.map((product) => ({
    product,
    evidence: productEvidence(product.labelNutrition, product.food),
    mappings: getAllUnitMappingsFromProduct(product),
  }));
  const ratios = rows.map(({ product, evidence, mappings }) =>
    computeNutrientDensityFigures(evidence.nutrients, mappings, product.price),
  );
  const density = ratios.flatMap((r) =>
    r.proteinDensity == null ? [] : [r.proteinDensity],
  );
  const prices = ratios.flatMap((r) =>
    r.costPerGramProtein == null ? [] : [r.costPerGramProtein],
  );
  const missingWeights = products.filter(
    (_, index) => ratios[index]?.needsWeightMapping,
  );
  const basis =
    rows.some((r) => r.evidence.basis === "ml") &&
    !rows.some(
      (r) =>
        r.evidence.basis === "g" && Object.keys(r.evidence.nutrients).length,
    )
      ? "ml"
      : "g";
  const amounts = ingredient.recipeUsages.flatMap((usage) => usage.amounts);
  const saved = amounts[0];
  const common =
    ingredient.recipeUsages.every((usage) => usage.amounts.length === 1) &&
    saved &&
    saved.value > 0 &&
    saved.unit === basis &&
    saved.upperValue == null &&
    saved.value !== 100 &&
    amounts.every(
      (a) =>
        a.value === saved.value && a.unit === basis && a.upperValue == null,
    )
      ? saved.value
      : null;
  const unit = basis === "ml" ? "mL" : "g";
  const amount = {
    value: view === "recipe" && common ? common : 100,
    unit: basis,
  };
  const { nutrition } = calculateFoodAmount(amount, {
    kind: "ingredient",
    ingredient: { product: products, naKinds: ingredient.naKinds },
  }).totals;
  const detail = (key: NutrientKey) => {
    const estimate = nutrition[key];
    const meta = TIER1_NUTRIENTS[key];
    const suffix =
      key === "kcal"
        ? "kcal"
        : meta.unit === "UG"
          ? "µg"
          : meta.unit.toLowerCase();
    if (!hasKnownEstimate(estimate))
      return (
        <Description key={key}>
          {meta.displayName} · {formatEstimate(estimate, "macro")}
        </Description>
      );
    const { lower, upper, coverage } = estimate;
    const source = (id?: string) => products.find((p) => p.id === id);
    const low = source(coverage.lowerProductId);
    const high = source(coverage.upperProductId);
    return (
      <Disclosure
        keepFolded
        key={key}
        summary={
          <span className="tabular-nums">
            {meta.displayName} ·{" "}
            <strong>
              {formatEstimate(
                estimate,
                key === "kcal" ? "kcal" : "macro",
                suffix,
              )}
            </strong>
          </span>
        }
      >
        <Description>
          {Number(lower.toPrecision(6))} {suffix}
          {low && (
            <>
              {" "}
              · <EntityRefLink entity="product" data={low} />
            </>
          )}
        </Description>
        {upper != null && upper !== lower && (
          <Description>
            {Number(upper.toPrecision(6))} {suffix}
            {high && (
              <>
                {" "}
                · <EntityRefLink entity="product" data={high} />
              </>
            )}
          </Description>
        )}
        {coverage.alternativesTotal != null && (
          <Description>
            {coverage.alternativesTotal === 1
              ? "One formulation reports this nutrient."
              : `${coverage.alternativesCovered} of ${coverage.alternativesTotal} formulations report this nutrient.`}
          </Description>
        )}
        {coverage.mean != null && upper != null && (
          <Description>
            Mean of distinct formulations ·{" "}
            {Number(coverage.mean.toPrecision(5))} {suffix}
          </Description>
        )}
      </Disclosure>
    );
  };
  return (
    <Stack gap="sm">
      <FoodHistory
        subject={{ kind: "ingredient", ingredientId: ingredient.id }}
      />
      {common ? (
        <Picker
          mode="segmented"
          label="Nutrition basis"
          options={[
            { value: "recipe", label: `Recipe · ${common} ${unit}` },
            { value: "100", label: `100 ${unit}` },
          ]}
          value={view}
          onValueChange={(next) => {
            if (next) setView(next);
          }}
        />
      ) : (
        <Description>Per 100 {unit}</Description>
      )}
      {products.length === 0 ? (
        <Description>
          Link a product with a package label or USDA food to calculate
          nutrition.
        </Description>
      ) : (
        <>
          {mainNutrients.map(detail)}
          {density.length > 0 && (
            <Description>
              {ratioText(density, products.length, trimAmount)} g protein / 100
              kcal
            </Description>
          )}
          {prices.length > 0 && (
            <Description>
              {ratioText(prices, products.length, formatCurrency)} / g protein
            </Description>
          )}
          {missingWeights.length > 0 && (
            <Description>
              Add the net weight of{" "}
              {missingWeights.length === 1 ? (
                <EntityRefLink entity="product" data={missingWeights[0]!} />
              ) : (
                `${missingWeights.length} packages`
              )}{" "}
              to calculate cost per gram of protein. A serving size alone
              doesn’t tell us how much is in a package.
            </Description>
          )}
          <Disclosure keepFolded summary="Other nutrients">
            {TIER1_NUTRIENT_KEYS.filter(
              (key) => !mainNutrients.includes(key),
            ).map(detail)}
          </Disclosure>
          <Disclosure
            keepFolded
            summary={
              products.length === 1 ? "Product and source" : "Compare products"
            }
            meta={products.length > 1 ? products.length : undefined}
          >
            <Stack gap="md">
              {rows.map(({ product, evidence, mappings }) => {
                const { food, labelNutrition } = product;
                const totals = calculateFoodAmount(amount, {
                  kind: "product",
                  product,
                }).totals;
                return (
                  <Stack gap="xs" key={product.id}>
                    <EntityRefLink entity="product" data={product} />
                    {product.stocked && <Description>In stock</Description>}
                    {!Object.keys(evidence.nutrients).length ? (
                      <Description>
                        Missing nutrition · add a package label or link a USDA
                        food.
                      </Description>
                    ) : (
                      <>
                        <Description>
                          {labelNutrition ? "Package label" : "USDA"} ·{" "}
                          {formatEstimate(
                            totals.nutrition.kcal,
                            "kcal",
                            "kcal",
                          )}{" "}
                          ·{" "}
                          {formatEstimate(
                            totals.nutrition.protein,
                            "macro",
                            "g protein",
                          )}{" "}
                          ·{" "}
                          {formatEstimate(
                            totals.nutrition.carbs,
                            "macro",
                            "g carbs",
                          )}{" "}
                          ·{" "}
                          {formatEstimate(
                            totals.nutrition.fat,
                            "macro",
                            "g fat",
                          )}
                        </Description>
                        <NutrientDensityStats
                          nutrients={evidence.nutrients}
                          mappings={mappings}
                          price={product.price}
                          mappingProduct={product}
                        />
                        <Disclosure keepFolded summary="Label and sources">
                          {labelNutrition && (
                            <Description>
                              <EvidenceNotes evidence={evidence} />
                            </Description>
                          )}
                          <ProductNutritionLabel
                            nutrients={evidence.nutrients}
                            mappings={mappings}
                            portions={food?.portionInfoRaw ?? []}
                            servingGrams={labelNutrition?.servingGrams}
                            inferredZeroNutrients={evidence.inferred}
                            usda={usdaFoodSourceOf(food)}
                          />
                          {food?.nutritionInfo && (
                            <FullNutrientBreakdown
                              nutritionInfo={food.nutritionInfo}
                            />
                          )}
                        </Disclosure>
                      </>
                    )}
                  </Stack>
                );
              })}
            </Stack>
          </Disclosure>
        </>
      )}
    </Stack>
  );
};

/**
 * Every recipe line using this ingredient, with parser drift. A drifted line
 * offers "Re-parse", which applies the fresh parse to that line.
 */
export const IngredientRecipeUsages: DetailSlotComponent<"ingredient"> = ({
  record: ingredient,
}) => {
  const { reparse } = useReparseUsage();
  return ingredient.recipeUsages.length > 0 ? (
    <RecipeUsagesTable
      usages={ingredient.recipeUsages}
      ingredientName={ingredient.name}
      aliases={ingredient.aliases}
      onReparse={reparse}
    />
  ) : (
    <Description>Not used in any recipes yet.</Description>
  );
};
