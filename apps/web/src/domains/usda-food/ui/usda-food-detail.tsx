import { fieldValueOf } from "@cubby/schemas/field-envelope";
import type { FoodSummaryWithLinkedProducts } from "@cubby/schemas/usda";
import { dataTypeLabel } from "@cubby/schemas/usda-food";
import { useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useMemo, useState } from "react";

import { FullNutrientBreakdown } from "~/domains/nutrition/ui/full-nutrient-breakdown";
import { NutrientDensityStats } from "~/domains/nutrition/ui/nutrient-density-stats";
import { NutritionLabel } from "~/domains/nutrition/ui/nutrition-label";
import { UnitMappingDisplay } from "~/domains/units/ui/unit-mapping-display";
import { EntityActionButtons } from "~/entity/actions/entity-actions";
import { createEntityDisplayColumns } from "~/entity/display/entity-display";
import type { ListRowOf } from "~/entity/display/list-renderer-types";
import { planDetailPage } from "~/entity/entity-detail/plan/plan-detail-page";
import { entityListFor } from "~/entity/entity-list";
import { useEntityList } from "~/entity/hooks/use-entity-list";
import { useEntityFieldSave } from "~/entity/hooks/use-update-mutation";
import { entityMetadata, useEntityMetadata } from "~/entity/metadata";
import { Page, usePageDetailContext } from "~/entity/page/page";
import { ListWorkbench } from "~/entity/table/list-workbench";
import { USDA_KINDS } from "~/lib/conversion-coverage";
import { sourceNutritionEstimate } from "~/lib/nutrition-format";
import {
  getAllUnitMappingsFromProduct,
  priceProductAmounts,
  servingBasisUnit,
  unitMappingsFromFood,
  usdaServing,
} from "~/lib/unit-mapping-utils";
import { measuredPricesOf } from "~/lib/unit-price-format";
import { StaticTable } from "~/ui/data-ink/table/static-table";
import {
  createCubbyColumnCollection,
  createCubbyColumnHelper,
} from "~/ui/data-ink/table/table-features";
import {
  AttributeIcon,
  registerAttributeIcons,
} from "~/ui/domain/attribute-icon";
import { type Fact, Facts, FactsDensityProvider } from "~/ui/domain/facts";
import { BrandIcon } from "~/ui/icons/brand.gen";
import { BuildingIcon } from "~/ui/icons/building.gen";
import { ChevronRightIcon } from "~/ui/icons/chevron-right.gen";
import { FoodIcon } from "~/ui/icons/food.gen";
import { ScanBarcodeIcon } from "~/ui/icons/scan-barcode.gen";
import { SourcesIcon } from "~/ui/icons/sources.gen";
import { WeightIcon } from "~/ui/icons/weight.gen";
import { domainWayfinding } from "~/ui/surfaces/domain-wayfinding";
import { SectionFrame } from "~/ui/surfaces/section-frame";

import { UsdaFoodActions } from "./usda-food-actions";

import "~/ui/data-ink/table/record-workspace.css";
import "~/entity/entity-detail/page/record-page.css";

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

type ProductRow = ListRowOf<"product">;
type LinkedProductFilters = { ids?: string[] };

const productHelper = createCubbyColumnHelper<ProductRow>();
const listProducts = entityListFor("product").listQueryPlan;

const LINKED_PRODUCTS_TABLE_STATE = {
  initialSort: "name",
  initialSortDesc: false,
  initialPagination: { pageIndex: 0, pageSize: 50 },
  urlSync: false,
  readUrlState: false,
  syncPaginationToUrl: false,
} as const;

function LinkedProductsTable({
  productIds,
}: {
  productIds: readonly string[];
}) {
  const queryClient = useQueryClient();
  useEntityMetadata("product");
  const onSaveField = useEntityFieldSave("product");

  const embeddedColumns = useMemo(
    () =>
      entityMetadata(queryClient, "product").summary.list.embeddedColumns ?? [],
    [queryClient],
  );

  const initialColumnVisibility = useMemo(() => {
    const { fields, relatedViews } = entityMetadata(queryClient, "product");
    const added = [
      "machineryStage",
      ...relatedViews.map((view) => `related:${view.key}`),
      ...fields.fields
        .filter(
          (field) =>
            field.display.list &&
            field.display.standard &&
            field.display.standard !== "name",
        )
        .map((field) => field.display.columnId ?? field.key),
    ];
    return Object.fromEntries(
      added
        .filter((id) => !embeddedColumns.includes(id))
        .map((id) => [id, false]),
    );
  }, [embeddedColumns, queryClient]);

  const columns = useMemo(
    () =>
      createCubbyColumnCollection<ProductRow>((add) => {
        createEntityDisplayColumns<ProductRow>(
          queryClient,
          "product",
          productHelper,
          undefined,
          {
            only: embeddedColumns,
            skipSpecialized: true,
            onSaveField,
          },
        ).visit(add);
      }),
    [embeddedColumns, onSaveField, queryClient],
  );

  const scope = useMemo<LinkedProductFilters>(
    () => ({ ids: [...productIds] }),
    [productIds],
  );

  const list = useEntityList<ProductRow, LinkedProductFilters>({
    entity: "product",
    queryOptions: listProducts,
    scopeFilters: scope,
    columns,
    initialColumnVisibility,
    selectable: false,
    tableStateOptions: LINKED_PRODUCTS_TABLE_STATE,
    preview: { responsiveInspector: true, mobileBehavior: "sheet" },
  });

  const { preview, floatingInspector, closePreview, ...inspection } =
    list.inspection;

  return (
    <ListWorkbench<ProductRow>
      model={list.workbench}
      mode="embedded"
      toolbarMode="none"
      showColumnMenu={false}
      ariaLabel="Products"
      onRowClick={inspection.onRowClick}
      onRowHover={inspection.onRowHover}
      onRowHoverEnd={inspection.onRowHoverEnd}
      currentRowId={preview?.rowKey ?? preview?.id}
      inspector={{
        title: preview?.name ?? "Product",
        content: floatingInspector,
        onClose: closePreview,
      }}
    />
  );
}

function FoodNutrientDensity({
  food,
  linkedProducts,
  pricedProduct,
  mappings,
  costPer100Basis,
}: {
  food: FoodSummaryWithLinkedProducts;
  linkedProducts: FoodSummaryWithLinkedProducts["linkedProducts"];
  pricedProduct:
    | FoodSummaryWithLinkedProducts["linkedProducts"][number]
    | undefined;
  mappings: ReturnType<typeof getAllUnitMappingsFromProduct>;
  costPer100Basis: number | null;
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
      costPer100Basis={costPer100Basis}
      mappingProduct={{
        id: mappingProduct.id,
        name: mappingProduct.name,
        brandName: fieldValueOf(mappingProduct.fields.brandName),
      }}
    />
  );
}

/**
 * The food's resolved page. USDA foods are outside the record kernel (no edit,
 * graph, activity or data quality), so this draws the plan's sections itself:
 * nutrition in the main column, facts and links beside it.
 */
function FoodSheet({
  bodies,
}: {
  /** What each declared section draws; null when the food has none of it. */
  bodies: Readonly<Record<string, ReactNode>>;
}) {
  const queryClient = useQueryClient();
  const identity = usePageDetailContext()?.identity;
  const { page } = entityMetadata(queryClient, "usda-food").summary;
  const [detailsOpen, setDetailsOpen] = useState(false);
  const filled = new Set(
    page.sections.flatMap(({ id, draws }) => (bodies[id] ? draws : [])),
  );
  const plan = planDetailPage({
    page,
    surface: "page",
    loadOf: (output) => ({ state: filled.has(output) ? "ready" : "empty" }),
    can: () => false,
  });
  return (
    <div
      data-record-workspace
      className="record-workspace record-page @container/record"
    >
      <div className="record-title">{identity}</div>
      <div className="record-page-columns">
        <aside
          aria-label="Record details"
          className="record-page-side"
          data-collapsed={detailsOpen ? undefined : ""}
        >
          <div id="side-details" className="contents">
            <FactsDensityProvider density="compact">
              {plan.side.map(({ id, title }, index) => (
                <div
                  key={id}
                  className="record-page-side-item"
                  data-phone-facts={index === plan.side.length - 1 ? 0 : 4}
                >
                  <SectionFrame id={id} title={title} place="side">
                    {bodies[id]}
                  </SectionFrame>
                </div>
              ))}
            </FactsDensityProvider>
          </div>
          <button
            type="button"
            className="record-page-details-toggle"
            aria-expanded={detailsOpen}
            aria-controls="side-details"
            onClick={() => setDetailsOpen((value) => !value)}
          >
            <ChevronRightIcon aria-hidden className="size-3" />
            {detailsOpen ? "Fewer details" : "All details"}
          </button>
        </aside>
        <div className="record-page-main">
          {plan.main.map(({ id, title }) => (
            <SectionFrame key={id} id={id} title={title}>
              {bodies[id]}
            </SectionFrame>
          ))}
        </div>
      </div>
    </div>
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
    () =>
      linkedProducts.find(
        (p) =>
          fieldValueOf(p.fields.price) != null ||
          measuredPricesOf(p.fields).length > 0,
      ),
    [linkedProducts],
  );
  const nutrientBasis = servingBasisUnit(food);
  const { nutrientDensityMappings, costPer100Basis } = useMemo(() => {
    if (!pricedProduct) {
      return { nutrientDensityMappings: [], costPer100Basis: null };
    }
    const productInput = {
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
      measuredPrices: measuredPricesOf(pricedProduct.fields),
    };
    return {
      nutrientDensityMappings: getAllUnitMappingsFromProduct(productInput),
      costPer100Basis:
        priceProductAmounts(productInput, [
          { value: 100, unit: nutrientBasis },
        ])[0] ?? null,
    };
  }, [pricedProduct, food, nutrientBasis]);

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
  const foodFacts: Fact[] = [
    ...identityFacts,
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
        columns={(col) => [
          col.text("Amount", (portion) => portion.amount),
          col.text("Portion", (portion) => portion.modifier || "portion"),
          col.text("Grams", (portion) => <> {portion.gram_weight}g </>),
        ]}
      />
    ) : null;

  const source: Fact[] = [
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
  ];

  const linkedProductIds = useMemo(
    () => linkedProducts.map((product) => product.id),
    [linkedProducts],
  );

  const bodies: Record<string, ReactNode> = {
    nutrition: (
      <div className="grid min-w-0 gap-3">
        <NutritionLabel
          estimates={sourceNutritionEstimate(nutritionInfo.nutrientsPer100)}
          servingLabel={`per 100 ${nutrientBasis === "ml" ? "mL" : "g"}`}
        />
        {/* Printed under the nutrients, as on a package. */}
        {brandedFoodInfo?.ingredients ? (
          <p className="record-prose text-sm whitespace-pre-wrap">
            <span className="font-medium text-foreground-strong">
              Ingredients:
            </span>{" "}
            {brandedFoodInfo.ingredients}
          </p>
        ) : null}
        {/* An unlinked food has no price; a linked product gates it. */}
        <FoodNutrientDensity
          food={food}
          linkedProducts={linkedProducts}
          pricedProduct={pricedProduct}
          mappings={nutrientDensityMappings}
          costPer100Basis={costPer100Basis}
        />
        <FullNutrientBreakdown nutritionInfo={nutritionInfo} />
      </div>
    ),
    portions,
    "unit-conversions":
      mappings.length > 0 ? (
        <UnitMappingDisplay mappings={mappings} title="" kinds={USDA_KINDS} />
      ) : null,
    products:
      linkedProductIds.length > 0 ? (
        <LinkedProductsTable productIds={linkedProductIds} />
      ) : null,
    food:
      foodFacts.length > 0 ? <Facts layout="list" facts={foodFacts} /> : null,
    source: <Facts layout="list" facts={source} />,
  };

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
        // `usda-food`).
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
      <FoodSheet bodies={bodies} />
    </Page>
  );
};
