import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { hasKnownEstimate } from "@cubby/schemas/nutrition";
import { TIER1_NUTRIENTS, type NutrientKey } from "@cubby/schemas/usda-food";
import { Link } from "@tanstack/react-router";
import { useState } from "react";

import { EvidenceNotes } from "~/domains/nutrition/ui/evidence-notes";
import { FoodEditUndoBanner } from "~/domains/nutrition/ui/food-edit-undo-banner";
import { FoodHistory } from "~/domains/nutrition/ui/food-history";
import { FullNutrientBreakdown } from "~/domains/nutrition/ui/full-nutrient-breakdown";
import {
  computeNutrientDensityFigures,
  NutrientDensityStats,
  resolveBasisAmountPerEach,
} from "~/domains/nutrition/ui/nutrient-density-stats";
import { NutritionLabel } from "~/domains/nutrition/ui/nutrition-label";
import { ProductNutritionLabel } from "~/domains/nutrition/ui/product-nutrition-label";
import { RecipeUsagesTable } from "~/domains/recipe/ui/recipe-usages-table";
import { useReparseUsage } from "~/domains/recipe/ui/use-reparse-usage";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import type { DetailSlotComponent } from "~/entity/entity-detail/detail-slots";
import { ingredientSources } from "~/lib/ingredient-sources";
import { productEvidence } from "~/lib/label-nutrition";
import { calculateFoodAmount } from "~/lib/meal-food-nutrition";
import { formatCurrency } from "~/lib/number-format";
import { trimAmount, formatEstimate } from "~/lib/nutrition-format";
import { usdaFoodSourceOf } from "~/lib/nutrition-provenance";
import { safeConvertAmount } from "~/lib/recipe-costing";
import {
  getAllUnitMappingsFromProduct,
  quoteProducts,
} from "~/lib/unit-mapping-utils";
import {
  averagePricesOf,
  measuredPricesOf,
  productPriceInputs,
} from "~/lib/unit-price-format";
import { Picker } from "~/ui/forms/picker";
import { Description } from "~/ui/primitives/description";
import { EmptyState } from "~/ui/primitives/empty-state";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { NestedSheet } from "~/ui/surfaces/overlay";
import { Stack } from "~/ui/surfaces/stack";

function IngredientNutritionEmpty() {
  return (
    <EmptyState
      size="inline"
      action={<Link to="/usda">Browse USDA foods</Link>}
    >
      Link a product with a package label or USDA food to calculate nutrition.
    </EmptyState>
  );
}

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

export const IngredientNutritionProduct: DetailSlotComponent<"ingredient"> = ({
  record: ingredient,
}) => {
  const [selected, setSelected] = useState<NutrientKey | null>(null);
  const [view, setView] = useState("recipe");
  const products = ingredient.product.map((p) => ({
    id: p.id,
    name: p.name,
    stocked: ingredient.nutritionComparison?.products.some(
      (source) => source.productId === p.id && source.stocked,
    ),
    brandName: fieldValueOf(p.fields.brandName),
    ...productPriceInputs({
      price: fieldValueOf(p.fields.price),
      measuredPrices: measuredPricesOf(p.fields),
      averagePrices: averagePricesOf(p.fields),
    }),
    food: fieldValueOf(p.fields.food),
    unitMappings: p.unitMappings,
    labelNutrition: p.labelNutrition,
  }));
  const prepared = products.map((product) => ({
    product,
    evidence: productEvidence(product.labelNutrition, product.food),
    mappings: getAllUnitMappingsFromProduct(product),
  }));
  const quotes = quoteProducts(
    prepared.map(({ product, evidence }) => ({
      product: { ...product, name: null, packageForm: null },
      amounts: [{ value: 100, unit: evidence.basis }],
    })),
  );
  const rows = prepared.map((row, index) => ({
    ...row,
    costPer100Basis: quotes[index]?.[0]?.price.value ?? null,
  }));
  const ratios = rows.map(({ product, evidence, costPer100Basis }) =>
    computeNutrientDensityFigures(
      evidence.nutrients,
      product.price,
      evidence.basis,
      costPer100Basis,
    ),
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
  const servings = rows.filter(({ mappings, evidence }) => {
    const result = safeConvertAmount(
      { value: 1, unit: "serving" },
      mappings,
      evidence.basis === "ml" ? "volume" : "weight",
    );
    return (
      result.isOk() &&
      result.value.value > 0 &&
      result.value.unit === evidence.basis
    );
  }).length;
  const packages = rows.filter(
    ({ mappings, evidence }) =>
      resolveBasisAmountPerEach(mappings, evidence.basis) != null,
  ).length;
  const densities = rows.filter(({ mappings }) => {
    const result = safeConvertAmount(
      { value: 1, unit: "ml" },
      mappings,
      "weight",
    );
    return result.isOk() && result.value.unit === "g" && result.value.value > 0;
  }).length;
  const macros = rows.filter(
    ({ evidence }) =>
      evidence.nutrients[TIER1_NUTRIENTS.kcal.code] != null &&
      evidence.nutrients[TIER1_NUTRIENTS.protein.code] != null,
  ).length;
  const unit = view === "serving" ? "serving" : basis === "ml" ? "mL" : "g";
  const amount = {
    value: view === "serving" ? 1 : view === "recipe" && common ? common : 100,
    unit: view === "serving" ? "serving" : basis,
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
    const groups = ingredientSources(products, amount, nutrition);
    const rank = (group: (typeof groups)[number]) => {
      if (group.lowerFor.includes(key)) return 0;
      if (group.upperFor.includes(key)) return 1;
      return hasKnownEstimate(group.nutrition[key]) ? 2 : 3;
    };
    groups.sort((a, b) => rank(a) - rank(b));
    const known = hasKnownEstimate(estimate);
    const coverage = "coverage" in estimate ? estimate.coverage : undefined;
    const precision = (n: number) => Number(n.toPrecision(5));
    return (
      <NestedSheet
        open
        title={meta.displayName}
        onClose={() => setSelected(null)}
      >
        <div className="space-y-3 p-4">
          <h3 className="pr-10 text-lg font-semibold">
            {meta.displayName} · {amount.value} {unit}
          </h3>
          <p className="font-mono text-2xl font-normal tabular-nums">
            {formatEstimate(
              estimate,
              key === "kcal" ? "kcal" : "macro",
              suffix,
            )}
          </p>
          {coverage?.alternativesTotal != null && (
            <Description>
              {coverage.alternativesTotal === 1 &&
              coverage.alternativesCovered === 1
                ? "One formulation reports this nutrient."
                : `${coverage.alternativesCovered} of ${coverage.alternativesTotal} formulations report this nutrient.`}
            </Description>
          )}
          {known && coverage?.mean != null && estimate.upper != null && (
            <Description>
              Mean of distinct formulations · {trimAmount(coverage.mean)}{" "}
              {suffix}
            </Description>
          )}
          <div className="divide-y border-t">
            {groups.map((group) => {
              const value = group.nutrition[key];
              const low = group.lowerFor.includes(key),
                high = group.upperFor.includes(key);
              const first = group.packages[0]!;
              const evidence = "coverage" in value ? value.coverage : undefined;
              const supplier =
                group.packages.find((p) => p.id === evidence?.lowerProductId) ??
                first;
              const { labelNutrition, food } = supplier;
              const printed = labelNutrition?.nutrients[key];
              const source = group.referenceFdcId
                ? "USDA reference"
                : printed != null
                  ? "Package label"
                  : evidence?.inferredZero
                    ? "Inferred zero"
                    : food
                      ? "USDA"
                      : "Product mapping";
              const label =
                known && estimate.upper != null
                  ? low && high
                    ? "Low and high"
                    : low
                      ? "Low"
                      : high
                        ? "High"
                        : null
                  : null;
              const included =
                known &&
                hasKnownEstimate(value) &&
                !(
                  value.coverage.inferredZero &&
                  (estimate.upper ?? estimate.lower) > 0
                );
              return (
                <div key={group.formulationKey} className="space-y-1 py-3">
                  <div className="flex flex-wrap justify-between gap-2 font-medium">
                    <span>
                      {first.brandName &&
                      !groups.some(
                        (other) =>
                          other !== group &&
                          other.packages[0]?.brandName === first.brandName,
                      )
                        ? first.brandName
                        : first.name}
                    </span>
                    <span className="tabular-nums">
                      {label && `${label} · `}
                      {included
                        ? `${precision(value.lower)}${value.upper != null ? "–" + precision(value.upper) : ""} ${suffix}`
                        : "Not counted"}
                    </span>
                  </div>
                  {included ? (
                    <Description as="div">
                      {value.upper != null ? "Low · " : ""}
                      {source} ·{" "}
                      {printed != null && labelNutrition && unit === "g"
                        ? `${printed} ${suffix} × ${amount.value} g ÷ ${labelNutrition.servingGrams} g`
                        : food && source.startsWith("USDA")
                          ? food.foodInfo.description
                          : supplier.name}
                      {value.upper != null && (
                        <div>
                          High ·{" "}
                          {group.packages.find(
                            (p) => p.id === evidence?.upperProductId,
                          )?.name ?? "See package details"}
                        </div>
                      )}
                    </Description>
                  ) : (
                    <Description>
                      {evidence?.inferredZero
                        ? "A reported value takes precedence over an inferred zero."
                        : "No supported value for this amount."}
                    </Description>
                  )}
                  <Disclosure
                    keepFolded
                    summary={
                      group.packages.length === 1
                        ? "View package"
                        : `${group.packages.length} packages`
                    }
                  >
                    <Stack gap="xs">
                      {group.supplies.map(
                        ({ product: p, lowerFor, upperFor }) => (
                          <div key={p.id}>
                            <EntityRefLink entity="product" data={p} />
                            {known &&
                              estimate.upper != null &&
                              lowerFor.includes(key) &&
                              " · Low"}
                            {upperFor.includes(key) && " · High"}
                            {p.stocked && " · In stock"}
                          </div>
                        ),
                      )}
                    </Stack>
                  </Disclosure>
                </div>
              );
            })}
          </div>
        </div>
      </NestedSheet>
    );
  };
  return (
    <Stack gap="sm">
      {common || servings > 0 ? (
        <Picker
          mode="segmented"
          label="Nutrition basis"
          options={[
            ...(common
              ? [{ value: "recipe", label: `Recipe · ${common} ${basis}` }]
              : []),
            { value: "100", label: `100 ${basis}` },
            ...(servings > 0 ? [{ value: "serving", label: "1 serving" }] : []),
          ]}
          value={view === "recipe" && !common ? "100" : view}
          onValueChange={(next) => {
            if (next) setView(next);
          }}
        />
      ) : null}
      {products.length === 0 ? (
        <IngredientNutritionEmpty />
      ) : (
        <>
          <NutritionLabel
            estimates={nutrition}
            servingLabel={`Per ${amount.value} ${unit} · ${products.length} ${products.length === 1 ? "product" : "products"}`}
            explain={setSelected}
          />
          {view === "serving" && (
            <Description>
              One labeled serving of each eligible product. Serving weights can
              differ between products.
            </Description>
          )}
          {selected && detail(selected)}
          <Disclosure
            keepFolded
            summary="Product coverage"
            meta={`${macros}/${rows.length} with calories and protein`}
          >
            <Description>
              Of {rows.length} {rows.length === 1 ? "product" : "products"},{" "}
              {servings} have a serving size, {packages} have a package amount
              usable for nutrition and {densities} convert between volume and
              weight. Named portions count separately from servings.
            </Description>
          </Disclosure>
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
          <Disclosure
            keepFolded
            summary={
              products.length === 1 ? "Product and source" : "Compare products"
            }
            meta={products.length > 1 ? products.length : undefined}
          >
            <Stack gap="md">
              {rows.map(({ product, evidence, mappings, costPer100Basis }) => {
                const { food, labelNutrition } = product;
                const calculation = calculateFoodAmount(amount, {
                  kind: "product",
                  product,
                });
                const totals = calculation.totals;
                return (
                  <Stack gap="xs" key={product.id}>
                    <EntityRefLink entity="product" data={product} />
                    {product.stocked && <Description>In stock</Description>}
                    {view === "serving" && (
                      <Description>
                        1 serving ·{" "}
                        {hasKnownEstimate(calculation.weight)
                          ? formatEstimate(calculation.weight, "macro", "g")
                          : "weight unavailable"}
                      </Description>
                    )}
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
                          basis={evidence.basis}
                          nutrients={evidence.nutrients}
                          price={product.price}
                          costPer100Basis={costPer100Basis}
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
                            food={food}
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

export const IngredientFoodHistory: DetailSlotComponent<"ingredient"> = ({
  record: ingredient,
}) => (
  <Stack gap="sm">
    <FoodHistory
      subject={{ kind: "ingredient", ingredientId: ingredient.id }}
    />
    <FoodEditUndoBanner
      subject={{ kind: "ingredient", ingredientId: ingredient.id }}
    />
  </Stack>
);

/**
 * Every recipe line using this ingredient, with parser drift. A drifted line
 * offers "Update recipe line", which applies the fresh parse to that line.
 */
export const IngredientRecipeUsages: DetailSlotComponent<"ingredient"> = ({
  record: ingredient,
  place,
}) => {
  const { reparse } = useReparseUsage();
  return (
    <RecipeUsagesTable
      usages={ingredient.recipeUsages}
      ingredientName={ingredient.name}
      aliases={ingredient.aliases}
      onReparse={reparse}
      recipeLimit={place.rows}
    />
  );
};
