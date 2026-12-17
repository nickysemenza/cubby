import { fieldValueOf } from "@cubby/schemas/field-envelope";
import type { FoodSummaryWithLinkedProducts } from "@cubby/schemas/usda";
import { dataTypeLabel } from "@cubby/schemas/usda-food";
import { useMemo } from "react";

import { FullNutrientBreakdown } from "~/domains/nutrition/ui/full-nutrient-breakdown";
import { NutrientDensityStats } from "~/domains/nutrition/ui/nutrient-density-stats";
import { NutritionLabel } from "~/domains/nutrition/ui/nutrition-label";
import { UnitMappingDisplay } from "~/domains/units/ui/unit-mapping-display";
import { EntityActionButtons } from "~/entity/actions/entity-actions";
import { ListRefLink } from "~/entity/components/ref-link/list";
import { Page } from "~/entity/page/page";
import { DetailSections } from "~/entity/table/detail-page";
import { USDA_KINDS } from "~/lib/conversion-coverage";
import { sourceNutritionEstimate } from "~/lib/nutrition-format";
import {
  getAllUnitMappingsFromProduct,
  servingBasisUnit,
  unitMappingsFromFood,
  usdaServing,
} from "~/lib/unit-mapping-utils";
import type { IndexedSection } from "~/ui/data-ink/table/indexed-sections";
import { StaticTable } from "~/ui/data-ink/table/static-table";
import {
  AttributeIcon,
  registerAttributeIcons,
} from "~/ui/domain/attribute-icon";
import { type Fact, Facts } from "~/ui/domain/facts";
import { BrandIcon } from "~/ui/icons/brand.gen";
import { BuildingIcon } from "~/ui/icons/building.gen";
import { FoodIcon } from "~/ui/icons/food.gen";
import { ScanBarcodeIcon } from "~/ui/icons/scan-barcode.gen";
import { SourcesIcon } from "~/ui/icons/sources.gen";
import { WeightIcon } from "~/ui/icons/weight.gen";
import { domainWayfinding } from "~/ui/surfaces/domain-wayfinding";

import { UsdaFoodActions } from "./usda-food-actions";

// USDA fact glyphs outside the eager core and entity sets.
registerAttributeIcons({
  brand: BrandIcon,
  building: BuildingIcon,
  food: FoodIcon,
  scanBarcode: ScanBarcodeIcon,
  sources: SourcesIcon,
  weight: WeightIcon,
});

const COOK_WAYFINDING = {
  label: domainWayfinding("cook").label,
  domain: "cook",
} as const;

function FoodNutrientDensity({
  food,
  linkedProducts,
  pricedProduct,
  mappings,
}: {
  food: FoodSummaryWithLinkedProducts;
  linkedProducts: FoodSummaryWithLinkedProducts["linkedProducts"];
  pricedProduct:
    | FoodSummaryWithLinkedProducts["linkedProducts"][number]
    | undefined;
  mappings: ReturnType<typeof getAllUnitMappingsFromProduct>;
}) {
  if (linkedProducts.length === 0) return null;
  const mappingProduct = pricedProduct ?? linkedProducts[0];
  if (!mappingProduct) return null;
  return (
    <NutrientDensityStats
      canSeeStoredMappings={false}
      nutrients={food.nutritionInfo.nutrientsPer100}
      mappings={mappings}
      price={pricedProduct ? fieldValueOf(pricedProduct.fields.price) : null}
      mappingProduct={{
        id: mappingProduct.id,
        name: mappingProduct.name,
        brandName: fieldValueOf(mappingProduct.fields.brandName),
      }}
    />
  );
}

export const USDAFoodDetail: React.FC<{
  id: number;
  food: FoodSummaryWithLinkedProducts;
}> = ({ food }) => {
  const {
    brandedFoodInfo,
    foodInfo,
    nutritionInfo,
    portionInfoRaw,
    fdc_id,
    linkedProducts,
    legacyFoodInfo,
  } = food;

  const mappings = useMemo(() => unitMappingsFromFood(food), [food]);

  // Nutrient-density intel needs a priced product — an unlinked USDA food has
  // no price at all. Deliberately pick the first linked product that HAS one
  // (rather than just `linkedProducts[0]`), the same "pick one deliberately"
  // rule ingredient-detail follows, so a free/unpriced product earlier in the
  // list doesn't shadow a priced one. Falls back to the first linked product
  // only to give the "needs a weight mapping" nudge somewhere to link when
  // nothing is priced yet — that branch never renders a $ figure regardless.
  const pricedProduct = useMemo(
    () => linkedProducts.find((p) => fieldValueOf(p.fields.price) != null),
    [linkedProducts],
  );
  const nutrientDensityMappings = useMemo(
    () =>
      pricedProduct
        ? getAllUnitMappingsFromProduct({
            id: pricedProduct.id,
            // This product's own stored conversions aren't available on the
            // food-detail page's `linkedProducts` projection (no unitMappings
            // field) — only its food-derived + price edges resolve here. A
            // product with a stored "1 each = X g" mapping still resolves
            // correctly on its own detail page.
            unitMappings: [],
            food,
            // This USDA-food-centric view has no reach into a linked
            // product's own label override; the food's own nutrients are
            // what's being inspected here regardless.
            labelNutrition: null,
            price: fieldValueOf(pricedProduct.fields.price),
          })
        : [],
    [pricedProduct, food],
  );

  const identityFacts: Fact[] = [
    {
      id: "brand",
      label: "Brand",
      icon: <AttributeIcon name="brand" />,
      value: brandedFoodInfo?.brand_name,
    },
    {
      id: "manufacturer",
      label: "Manufacturer",
      icon: <AttributeIcon name="building" />,
      value: brandedFoodInfo?.brand_owner,
    },
    {
      id: "category",
      label: "Category",
      icon: <AttributeIcon name="productCategory" />,
      value: brandedFoodInfo?.branded_food_category,
    },
    {
      id: "upc",
      label: "UPC",
      icon: <AttributeIcon name="scanBarcode" />,
      value: brandedFoodInfo?.gtin_upc,
      className: "font-mono tabular-nums",
    },
  ].filter((fact) => fact.value != null && fact.value !== "");

  const serving = brandedFoodInfo?.serving;
  const resolved = usdaServing(mappings);
  const servingFacts: Fact[] = [
    {
      id: "serving-size",
      icon: <AttributeIcon name="weight" />,
      label:
        resolved?.source === "USDA NLEA serving"
          ? "USDA reference serving (NLEA)"
          : "Serving size",
      value: resolved
        ? `${resolved.value} ${resolved.unit === "ml" ? "mL" : "g"}`
        : undefined,
    },
    {
      id: "household-serving",
      label: "Household serving",
      icon: <AttributeIcon name="food" />,
      value: serving?.household_serving_fulltext,
    },
  ].filter((fact) => fact.value != null && fact.value !== "");

  const portions =
    portionInfoRaw.length > 0 ? (
      <StaticTable
        className="table-auto"
        rows={portionInfoRaw}
        rowKey={(portion) =>
          `${portion.amount}-${portion.modifier ?? "default"}-${portion.gram_weight}`
        }
        columns={[
          {
            id: "column-0",
            header: "Amount",
            cell: (portion) => portion.amount,
          },
          {
            id: "column-1",
            header: "Portion",
            cell: (portion) => portion.modifier || "portion",
          },
          {
            id: "column-2",
            header: "Grams",
            cell: (portion) => <> {portion.gram_weight}g </>,
          },
        ]}
      />
    ) : null;

  const nutrientBasis = servingBasisUnit(food);

  const sections: IndexedSection[] = [
    {
      id: "associated-products",
      title: "Associated products",
      pairs: "one-row",
      count: linkedProducts.length,
      content: <ListRefLink entity="product" items={linkedProducts} />,
    },
    {
      id: "nutrition-information",
      title: "Nutrition",
      content: (
        <div className="grid min-w-0 gap-3">
          <NutritionLabel
            estimates={sourceNutritionEstimate(nutritionInfo.nutrientsPer100)}
            servingLabel={`per 100 ${nutrientBasis === "ml" ? "mL" : "g"}`}
          />
          {/* An unlinked food has no price; a linked product gates it. */}
          <FoodNutrientDensity
            food={food}
            linkedProducts={linkedProducts}
            pricedProduct={pricedProduct}
            mappings={nutrientDensityMappings}
          />
          <FullNutrientBreakdown nutritionInfo={nutritionInfo} />
        </div>
      ),
    },
    {
      id: "serving-information",
      title: "Portions",
      empty: portions === null,
      content: portions,
    },
    {
      id: "branded-ingredients",
      title: "Ingredients",
      empty: !brandedFoodInfo?.ingredients,
      content: (
        <p className="record-prose text-sm whitespace-pre-wrap">
          {brandedFoodInfo?.ingredients}
        </p>
      ),
    },
    {
      id: "unit-conversions",
      title: "Unit conversions",
      empty: mappings.length === 0,
      content: (
        <UnitMappingDisplay mappings={mappings} title="" kinds={USDA_KINDS} />
      ),
    },
  ];

  const facts: IndexedSection[] = [
    {
      id: "food-information",
      title: "Food",
      pairs: "always",
      empty: identityFacts.length === 0,
      content: <Facts layout="list" facts={identityFacts} />,
    },
    {
      id: "serving",
      title: "Serving",
      pairs: "always",
      empty: servingFacts.length === 0,
      content: <Facts layout="list" facts={servingFacts} />,
    },
  ];

  // A USDA food is reference data: its machinery is where the record came
  // from, never a Cubby workflow.
  const provenance: Fact[] = [
    {
      id: "source",
      label: "Source",
      icon: <AttributeIcon name="sources" />,
      value: "USDA FoodData Central",
    },
    {
      id: "fdc-id",
      label: "FDC ID",
      icon: <AttributeIcon name="identifier" />,
      value: String(fdc_id),
      className: "font-mono tabular-nums",
    },
    {
      id: "data-type",
      label: "Data type",
      icon: <AttributeIcon name="kind" />,
      value: dataTypeLabel(foodInfo.data_type),
    },
    ...(legacyFoodInfo
      ? [
          {
            id: "ndb",
            label: "NDB",
            icon: <AttributeIcon name="identifier" />,
            value: legacyFoodInfo.ndb_number,
            className: "font-mono tabular-nums",
          },
        ]
      : []),
    {
      id: "linked",
      label: "Linked products",
      icon: <AttributeIcon name="product" />,
      value: String(linkedProducts.length),
      className: "font-mono tabular-nums",
    },
  ];

  return (
    <Page
      variant="detail"
      workspace
      entity="usda-food"
      // USDA foods are browsed from the Cook section (sidebar), though the
      // entity's own domain is Pantry; lead the breadcrumb with Cook.
      wayfinding={COOK_WAYFINDING}
      title={foodInfo.description || "Unnamed Food"}
      rawData={food}
      heroActions={{
        // `UsdaFoodActions` is this page's own custom action set; the
        // registry contributes `copyIdentifiers` (the one verb declared for
        // `usda-food`) — `DetailSections` no longer surfaces registry verbs
        // in the strip, so this is now the only place either renders.
        secondary: (
          <EntityActionButtons
            entity="usda-food"
            record={{ id: String(fdc_id) }}
            overflow="panel"
            additionalActions={<UsdaFoodActions food={food} />}
          />
        ),
      }}
    >
      <DetailSections
        facts={facts}
        sections={sections}
        rawData={food}
        machinery={
          <section aria-labelledby="usda-provenance" className="grid gap-1">
            <h2
              id="usda-provenance"
              className="text-xs font-semibold text-foreground-strong"
            >
              Provenance
            </h2>
            <Facts layout="list" facts={provenance} />
          </section>
        }
        strip={
          <span className="text-muted-foreground">
            USDA FoodData Central ·{" "}
            <span className="font-mono tabular-nums">FDC {fdc_id}</span> ·{" "}
            {dataTypeLabel(foodInfo.data_type)}
          </span>
        }
      />
    </Page>
  );
};
