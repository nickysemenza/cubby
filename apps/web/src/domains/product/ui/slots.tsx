import { fieldValueOf } from "@cubby/schemas/field-envelope";
import type { ProductLabelNutrition } from "@cubby/schemas/nutrition";
import type {
  ProductAveragePrice,
  ProductMeasuredPrice,
} from "@cubby/schemas/product-fields";
import { type FunctionComponent, useMemo } from "react";

import { EvidenceNotes } from "~/domains/nutrition/ui/evidence-notes";
import { FoodEditUndoBanner } from "~/domains/nutrition/ui/food-edit-undo-banner";
import { FoodHistory } from "~/domains/nutrition/ui/food-history";
import { FullNutrientBreakdown } from "~/domains/nutrition/ui/full-nutrient-breakdown";
import { NutrientDensityStats } from "~/domains/nutrition/ui/nutrient-density-stats";
import { ProductNutritionLabel } from "~/domains/nutrition/ui/product-nutrition-label";
import { UnitCoveragePanel } from "~/domains/units/ui/unit-coverage-panel";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import type { CollectionActionProps } from "~/entity/entity-detail/collection-actions";
import type { DetailSlotComponent } from "~/entity/entity-detail/detail-slots";
import { EntityReportSlot } from "~/entity/entity-detail/report-slot";
import { ShortcodeProse } from "~/entity/prose/shortcode-prose";
import { productConversionCoverage } from "~/lib/conversion-coverage";
import { productEvidence } from "~/lib/label-nutrition";
import {
  getAllUnitMappingsFromProduct,
  getProductDisplays,
  type ProductQuoteInput,
  quoteProducts,
} from "~/lib/unit-mapping-utils";
import {
  averagePricesOf,
  measuredPricesOf,
  productPriceInputs,
} from "~/lib/unit-price-format";
import { Description } from "~/ui/primitives/description";
import { Stack } from "~/ui/surfaces/stack";

import { LabelNutritionReview } from "./label-nutrition-review";
import { productConversionDifferences } from "./product-conversion-differences";

function productMappingInput(
  product: Parameters<DetailSlotComponent<"product">>[0]["record"],
  food: ReturnType<typeof fieldValueOf<typeof product.fields.food>>,
  price: ReturnType<typeof fieldValueOf<typeof product.fields.price>>,
  measuredPrices: readonly ProductMeasuredPrice[],
  averagePrices: readonly ProductAveragePrice[] | undefined,
): ProductQuoteInput {
  return {
    ...product,
    name: product.name,
    packageForm: product.packageForm,
    food,
    ...productPriceInputs({ price, measuredPrices, averagePrices }),
  };
}

/**
 * Nutrition: a package-label override (`labelNutrition`) leads and takes
 * precedence over a linked USDA food's nutrients (matching costing precedence
 * in `productWasmInputs`); the USDA food's portions still feed the
 * per-serving toggle either way, and its full nutrient breakdown stays
 * reachable (superseded) behind its own disclosure when both exist.
 */
export const ProductNutrition: DetailSlotComponent<"product"> = ({
  record: product,
}) => {
  const effectiveProductFood = fieldValueOf(product.fields.food);
  const effectiveProductPrice = fieldValueOf(product.fields.price);
  const effectiveMeasuredPrices = measuredPricesOf(product.fields);
  const effectiveAveragePrices = averagePricesOf(product.fields);
  const effectiveProductBrandName = fieldValueOf(product.fields.brandName);

  const mappingInput = useMemo(
    () =>
      productMappingInput(
        product,
        effectiveProductFood,
        effectiveProductPrice,
        effectiveMeasuredPrices,
        effectiveAveragePrices,
      ),
    [
      product,
      effectiveProductFood,
      effectiveProductPrice,
      effectiveMeasuredPrices,
      effectiveAveragePrices,
    ],
  );
  const mappings = useMemo(
    () => getAllUnitMappingsFromProduct(mappingInput),
    [mappingInput],
  );
  const labelNutrition: ProductLabelNutrition | null = product.labelNutrition;
  const usdaNutritionInfo = effectiveProductFood?.nutritionInfo ?? null;
  // Which source leads (and its captions) is the server's `nutritionDisplay`;
  // this only picks the matching per-100 g figures for the interactive panels.
  const display = product.nutritionDisplay;
  const evidence = productEvidence(labelNutrition, effectiveProductFood);
  const { nutrients } = evidence;
  const costPer100Basis = useMemo(
    () =>
      quoteProducts([
        {
          product: { ...mappingInput, name: null, packageForm: null },
          amounts: [{ value: 100, unit: evidence.basis }],
        },
      ])[0]?.[0]?.price.value ?? null,
    [mappingInput, evidence.basis],
  );
  if (!Object.keys(nutrients).length)
    return (
      <Stack gap="sm">
        <Description>{display.title}</Description>
        <FoodHistory subject={{ kind: "product", productId: product.id }} />
        <FoodEditUndoBanner
          subject={{ kind: "product", productId: product.id }}
        />
      </Stack>
    );
  return (
    <Stack gap="md">
      <FoodHistory subject={{ kind: "product", productId: product.id }} />
      <FoodEditUndoBanner
        subject={{ kind: "product", productId: product.id }}
      />
      <ProductNutritionLabel
        nutrients={nutrients}
        mappings={mappings}
        food={effectiveProductFood}
        servingGrams={
          display.source === "label" ? labelNutrition?.servingGrams : undefined
        }
        usda={display.usda}
        inferredZeroNutrients={evidence.inferred}
      />
      {display.source === "label" && (
        <Description size="xs">
          {display.title}
          {display.sourceNote ? (
            <>
              {" · "}
              <ShortcodeProse>{display.sourceNote}</ShortcodeProse>
            </>
          ) : null}
        </Description>
      )}
      <NutrientDensityStats
        basis={evidence.basis}
        nutrients={nutrients}
        price={mappingInput.price}
        costPer100Basis={costPer100Basis}
        mappingProduct={{
          id: product.id,
          name: product.name,
          brandName: effectiveProductBrandName,
        }}
      />
      {usdaNutritionInfo && (
        <>
          {display.source === "label" && (
            <Description size="xs">
              <EvidenceNotes evidence={evidence} />
            </Description>
          )}
          <FullNutrientBreakdown nutritionInfo={usdaNutritionInfo} />
        </>
      )}
    </Stack>
  );
};

/**
 * Conversion capabilities + Convert modal above the source-attributed rows.
 * Non-food (household/garage) products skip food-coverage grading (no
 * calories/price chips, no USDA nudge), and with no mappings at all collapse
 * to a note instead of an empty converter surface.
 */
export const ProductUnitMappings: DetailSlotComponent<"product"> = ({
  record: product,
}) => {
  const food = fieldValueOf(product.fields.food);
  const price = fieldValueOf(product.fields.price);
  const measuredPrices = measuredPricesOf(product.fields);
  const averagePrices = averagePricesOf(product.fields);
  const { mappingInput, mappings, unitPrice, coverage, differences } =
    useMemo(() => {
      const mappingInput = productMappingInput(
        product,
        food,
        price,
        measuredPrices,
        averagePrices,
      );
      const [display] = getProductDisplays([mappingInput]);
      const mappings = display?.unitPriceMappings ?? [];
      return {
        mappingInput,
        mappings,
        unitPrice: display?.unitPrice ?? null,
        coverage: productConversionCoverage(mappingInput, undefined, mappings),
        differences: productConversionDifferences(
          product.unitMappings,
          mappings,
          food,
        ),
      };
    }, [product, food, price, measuredPrices, averagePrices]);
  const feature = fieldValueOf(product.fields.categoryFeature);
  const isNonFood = feature !== null && feature !== "food";
  if (isNonFood && mappings.length === 0)
    return (
      <Description>
        No unit conversions — not needed for non-food items.
      </Description>
    );
  return (
    <Stack gap="sm">
      {food &&
        differences.map(({ key, quantity, saved, usda }) => (
          <Description key={key} size="xs">
            Cubby uses the saved conversion of {saved} for {quantity}. USDA
            gives {usda} for <EntityRefLink entity="usda-food" data={food} />.
          </Description>
        ))}
      <UnitCoveragePanel
        mappings={mappings}
        prices={unitPrice}
        coverage={coverage}
        product={mappingInput}
        showCoverage={!isNonFood}
        servingAlias={{
          productId: product.id,
          storedMappings: product.unitMappings,
        }}
      />
    </Stack>
  );
};

/** Every price behind the Unit price: purchases, kit shares and saved Prices. */
export const ProductPrices: DetailSlotComponent<"product"> = ({
  record: product,
  place,
}) => (
  <EntityReportSlot
    slot="product.prices"
    id={product.id}
    record={product}
    limit={place.rows}
  />
);

/**
 * Recipes the product's linked ingredient is used in, one row per usage, from the server's
 * report. The browser adds a badge to a line a fresh parse would change (the WASM parser runs
 * only here).
 */
export const ProductRecipeAppearances: DetailSlotComponent<"product"> = ({
  record: product,
}) => (
  <Stack gap="sm">
    {product.ingredient && (
      <div className="flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
        Recipes using{" "}
        <EntityRefLink entity="ingredient" data={product.ingredient} />. The
        exact product may vary.
      </div>
    )}
    <EntityReportSlot
      slot="product.recipe-appearances"
      id={product.id}
      record={product}
    />
  </Stack>
);

/**
 * Row action of the labels report: compares the detected nutrition for one package label against
 * the product's saved values. The label is looked up on the loaded product, so the review always
 * sees the evidence the row names.
 */
export const ReviewLabelNutritionAction: FunctionComponent<
  CollectionActionProps<"product">
> = ({ record: product, item }) => {
  const label = product.labelImages.find(
    (candidate) => candidate.id === item?.id,
  );
  return label ? (
    <LabelNutritionReview product={product} label={label} />
  ) : null;
};
