import { fieldValueOf } from "@cubby/schemas/field-envelope";
import type { ProductLabelNutrition } from "@cubby/schemas/nutrition";
import { type FunctionComponent, useMemo } from "react";

import { EvidenceNotes } from "~/domains/nutrition/ui/evidence-notes";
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
import { productEvidence } from "~/lib/label-nutrition";
import { getAllUnitMappingsFromProduct } from "~/lib/unit-mapping-utils";
import { Description } from "~/ui/primitives/description";
import { Stack } from "~/ui/surfaces/stack";

import { LabelNutritionReview } from "./label-nutrition-review";
import { productConversionDifferences } from "./product-conversion-differences";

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
  const effectiveProductBrandName = fieldValueOf(product.fields.brandName);

  const mappings = useMemo(
    () =>
      getAllUnitMappingsFromProduct({
        ...product,
        food: effectiveProductFood,
        price: effectiveProductPrice,
      }),
    [product, effectiveProductFood, effectiveProductPrice],
  );
  const labelNutrition: ProductLabelNutrition | null = product.labelNutrition;
  const usdaNutritionInfo = effectiveProductFood?.nutritionInfo ?? null;
  // Which source leads (and its captions) is the server's `nutritionDisplay`;
  // this only picks the matching per-100 g figures for the interactive panels.
  const display = product.nutritionDisplay;
  const evidence = productEvidence(labelNutrition, effectiveProductFood);
  const { nutrients } = evidence;
  if (!Object.keys(nutrients).length)
    return (
      <Stack gap="sm">
        <Description>{display.title}</Description>
        <FoodHistory subject={{ kind: "product", productId: product.id }} />
      </Stack>
    );
  return (
    <Stack gap="md">
      <FoodHistory subject={{ kind: "product", productId: product.id }} />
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
        mappings={mappings}
        price={effectiveProductPrice}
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
  const { mappings, differences } = useMemo(() => {
    const mappings = getAllUnitMappingsFromProduct({
      ...product,
      food,
      price: fieldValueOf(product.fields.price),
    });
    return {
      mappings,
      differences: productConversionDifferences(
        product.unitMappings,
        mappings,
        food,
      ),
    };
  }, [product, food]);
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
        showCoverage={!isNonFood}
        servingAlias={{
          productId: product.id,
          storedMappings: product.unitMappings,
        }}
      />
    </Stack>
  );
};

/** The cookbooks whose physical copies this product is, from the server's report. */
export const ProductCookbooks: DetailSlotComponent<"product"> = ({
  record: product,
}) => (
  <EntityReportSlot slot="product.cookbooks" id={product.id} record={product} />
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

/** Package labels are retained as evidence but deliberately excluded from item covers. */
export const ProductLabels: DetailSlotComponent<"product"> = ({
  record: product,
}) => (
  <EntityReportSlot slot="product.labels" id={product.id} record={product} />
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
