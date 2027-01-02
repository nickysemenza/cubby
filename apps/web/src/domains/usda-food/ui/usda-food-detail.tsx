import { fieldValueOf } from "@cubby/schemas/field-envelope";
import type { FoodSummaryWithLinkedProducts } from "@cubby/schemas/usda";
import { dataTypeLabel } from "@cubby/schemas/usda-food";
import { useQueryClient } from "@tanstack/react-query";
import { lazy, type ReactNode, Suspense, useMemo, useState } from "react";

import { FullNutrientBreakdown } from "~/domains/nutrition/ui/full-nutrient-breakdown";
import { NutrientDensityStats } from "~/domains/nutrition/ui/nutrient-density-stats";
import { NutritionLabel } from "~/domains/nutrition/ui/nutrition-label";
import { EntityActionButtons } from "~/entity/actions/entity-actions";
import {
  RecordTabs,
  type RecordTab,
} from "~/entity/entity-detail/page/record-chrome";
import {
  planDetailPage,
  projectDetailPlacement,
} from "~/entity/entity-detail/plan/plan-detail-page";
import { ScopedRecordTable } from "~/entity/entity-detail/scoped-record-table";
import { StoredRecordPanel } from "~/entity/entity-detail/stored-record-panel";
import { entityMetadata } from "~/entity/metadata";
import type { DetailPresentation } from "~/entity/model/read-presentation";
import { Page, usePageDetailContext } from "~/entity/page/page";
import { USDA_KINDS } from "~/lib/conversion-coverage";
import { formatCount } from "~/lib/number-format";
import { sourceNutritionEstimate, trimAmount } from "~/lib/nutrition-format";
import {
  quoteProducts,
  servingBasisUnit,
  unitMappingsFromFood,
  usdaServing,
} from "~/lib/unit-mapping-utils";
import {
  averagePricesOf,
  measuredPricesOf,
  productPriceInputs,
} from "~/lib/unit-price-format";
import { StaticTable } from "~/ui/data-ink/table/static-table";
import {
  AttributeIcon,
  registerAttributeIcons,
} from "~/ui/domain/attribute-icon";
import { type Fact, Facts, FactsDensityProvider } from "~/ui/domain/facts";
import { BrandIcon } from "~/ui/icons/brand.gen";
import { BuildingIcon } from "~/ui/icons/building.gen";
import { Skeleton } from "~/ui/primitives/skeleton";

const UnitMappingDisplay = lazy(() =>
  import("~/domains/units/ui/unit-mapping-display").then((m) => ({
    default: m.UnitMappingDisplay,
  })),
);
import { ChevronRightIcon } from "~/ui/icons/chevron-right.gen";
import { FoodIcon } from "~/ui/icons/food.gen";
import { ScanBarcodeIcon } from "~/ui/icons/scan-barcode.gen";
import { SourcesIcon } from "~/ui/icons/sources.gen";
import { WeightIcon } from "~/ui/icons/weight.gen";
import { domainWayfinding } from "~/ui/surfaces/domain-wayfinding";
import { SectionFrame } from "~/ui/surfaces/section-frame";

import { UsdaFoodActions } from "./usda-food-actions";
import {
  UsdaFoodChecklistTab,
  UsdaFoodHeaderScore,
  usdaFoodCheckCount,
} from "./usda-food-quality";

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

const BY_NAME = { field: "name", direction: "asc" } as const;

const priceInputsForLinkedProduct = (
  product: FoodSummaryWithLinkedProducts["linkedProducts"][number],
) =>
  productPriceInputs({
    price: fieldValueOf(product.fields.price),
    measuredPrices: measuredPricesOf(product.fields),
    averagePrices: averagePricesOf(product.fields),
  });

function FoodNutrientDensity({
  food,
  linkedProducts,
  pricedProduct,
  basis,
  costPer100Basis,
}: {
  food: FoodSummaryWithLinkedProducts;
  linkedProducts: FoodSummaryWithLinkedProducts["linkedProducts"];
  pricedProduct:
    | FoodSummaryWithLinkedProducts["linkedProducts"][number]
    | undefined;
  basis: "g" | "ml";
  costPer100Basis: number | null;
}) {
  if (linkedProducts.length === 0) return null;
  const mappingProduct = pricedProduct ?? linkedProducts[0];
  if (!mappingProduct) return null;
  return (
    <NutrientDensityStats
      canSeeStoredMappings={false}
      basis={basis}
      nutrients={food.nutritionInfo.nutrientsPer100}
      price={
        pricedProduct ? priceInputsForLinkedProduct(pricedProduct).price : null
      }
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
 * graph, or activity), so this draws the plan's sections alongside its
 * read-time Checklist and Stored record tabs.
 */
function FoodSheet({
  food,
  bodies,
}: {
  food: FoodSummaryWithLinkedProducts;
  /** What each declared section draws; null when the food has none of it. */
  bodies: Readonly<Record<string, ReactNode>>;
}) {
  const queryClient = useQueryClient();
  const identity = usePageDetailContext()?.identity;
  const { page } = entityMetadata(queryClient, "usda-food").summary;
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [activeTab, setActiveTab] = useState<
    "overview" | "checklist" | "stored-record"
  >("overview");
  const filled = new Set(
    page.sections.flatMap(({ id, draws }) => (bodies[id] ? draws : [])),
  );
  const presentation = useMemo<DetailPresentation>(
    () => ({
      version: 1,
      surface: "page",
      ...projectDetailPlacement({
        page,
        surface: "page",
        can: () => false,
      }),
    }),
    [page],
  );
  const plan = planDetailPage({
    page,
    surface: "page",
    presentation,
    loadOf: (output) => ({ state: filled.has(output) ? "ready" : "empty" }),
    can: () => false,
  });
  const tabs: RecordTab[] = [
    { id: "overview", label: "Overview" },
    {
      id: "checklist",
      label: "Checklist",
      count: usdaFoodCheckCount(food.dataQuality),
    },
    { id: "stored-record", label: "Stored record" },
  ];
  const tabId = (tab: string) => `usda-food-tab-${tab}`;
  const panelId = "usda-food-tab-panel";

  return (
    <div
      data-record-workspace
      className="record-workspace record-page @container/record"
    >
      <div className="record-title record-page-heading">
        {identity}
        <UsdaFoodHeaderScore
          quality={food.dataQuality}
          onOpen={() => setActiveTab("checklist")}
        />
      </div>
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
          <div className="record-tabs-slot record-page-tabs">
            <RecordTabs
              tabs={tabs}
              active={activeTab}
              tabId={tabId}
              panelId={panelId}
              onSelect={(tab) => {
                if (
                  tab === "overview" ||
                  tab === "checklist" ||
                  tab === "stored-record"
                ) {
                  setActiveTab(tab);
                }
              }}
            />
          </div>
          <div
            id={panelId}
            role="tabpanel"
            aria-labelledby={tabId(activeTab)}
            className="grid min-w-0 gap-6"
          >
            {activeTab === "checklist" ? (
              <SectionFrame id="checklist" title="Checklist">
                <UsdaFoodChecklistTab
                  fdcId={food.fdc_id}
                  quality={food.dataQuality}
                />
              </SectionFrame>
            ) : activeTab === "stored-record" ? (
              <SectionFrame id="stored-record" title="Stored record">
                <StoredRecordPanel entity="usda-food" record={food} />
              </SectionFrame>
            ) : (
              plan.main.map(({ id, title }) => (
                <SectionFrame key={id} id={id} title={title}>
                  {bodies[id]}
                </SectionFrame>
              ))
            )}
          </div>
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
      linkedProducts.find((p) => {
        const inputs = priceInputsForLinkedProduct(p);
        return (
          inputs.price != null ||
          inputs.measuredPrices.length > 0 ||
          (inputs.averagePrices?.length ?? 0) > 0
        );
      }),
    [linkedProducts],
  );
  const nutrientBasis = servingBasisUnit(food);
  const costPer100Basis = useMemo(() => {
    if (!pricedProduct) return null;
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
      ...priceInputsForLinkedProduct(pricedProduct),
    };
    return (
      quoteProducts([
        {
          product: { ...productInput, name: null, packageForm: null },
          amounts: [{ value: 100, unit: nutrientBasis }],
        },
      ])[0]?.[0]?.price.value ?? null
    );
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
          {
            id: "amount",
            header: "Amount",
            numeric: true,
            cell: (portion) => formatCount(portion.amount),
          },
          col.text("Portion", (portion) => portion.modifier || "portion"),
          {
            id: "grams",
            header: "Grams",
            unit: "g",
            numeric: true,
            cell: (portion) => trimAmount(portion.gram_weight),
          },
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
          basis={nutrientBasis}
          costPer100Basis={costPer100Basis}
        />
        <FullNutrientBreakdown nutritionInfo={nutritionInfo} />
      </div>
    ),
    portions,
    "unit-conversions":
      mappings.length > 0 ? (
        <Suspense fallback={<Skeleton className="h-6 w-32" />}>
          <UnitMappingDisplay mappings={mappings} title="" kinds={USDA_KINDS} />
        </Suspense>
      ) : null,
    products:
      linkedProductIds.length > 0 ? (
        <ScopedRecordTable
          source="usda-food"
          recordId={String(food.fdc_id)}
          target="product"
          filterKey="ids"
          filterValue={linkedProductIds}
          title="Products"
          sort={BY_NAME}
        />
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
      <FoodSheet food={food} bodies={bodies} />
    </Page>
  );
};
