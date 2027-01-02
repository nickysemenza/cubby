import type { EntityFieldEnvelopeRead } from "@cubby/schemas/entity-field-envelopes";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import type { IngredientFilters } from "@cubby/schemas/ingredient";
import { useQueryClient } from "@tanstack/react-query";
import { uniq } from "es-toolkit";
import type { ReactNode } from "react";
import { useCallback, useEffect, useMemo, useState } from "react";

import {
  ProductFoodSummariesProvider,
  useHydratedProductFood,
  useProductFoodSummaries,
} from "~/domains/product/ui/product-food-summaries";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { ListRefLink } from "~/entity/components/ref-link/list";
import { EntityIcon } from "~/entity/entities";
import {
  EntityDisplayImagesProvider,
  useEntityDisplayImage,
} from "~/entity/entity-media/entity-display-images";
import { relationshipFieldProvenance } from "~/entity/fields/field-provenance";
import { defineListOverride } from "~/entity/list-columns/types";
import {
  gradedKinds,
  ingredientConversionCoverage,
} from "~/lib/conversion-coverage";
import { formatCount } from "~/lib/number-format";
import { getAllUnitMappingsFromProduct } from "~/lib/unit-mapping-utils";
import {
  averagePricesOf,
  measuredPricesOf,
  productPriceInputs,
} from "~/lib/unit-price-format";
import {
  createCubbyColumnCollection,
  createCubbyColumnHelper,
  type CubbyColumnCollection,
} from "~/ui/data-ink/table/table-features";
import { attachCubbyColumnMeta } from "~/ui/data-ink/table/table-meta";
import { ChipCluster } from "~/ui/domain/chip-cluster";
import { NoneValue } from "~/ui/primitives/none-value";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "~/ui/primitives/tooltip";
import { Row } from "~/ui/surfaces/row";

type IngredientListItem = EntityFieldEnvelopeRead<"ingredient", "list">;

type IngredientProduct = NonNullable<
  IngredientListItem["productSummaries"]
>[number];

/** Selected rosters use summaries; complete reads retain their Product records. */
const ingredientProducts = (
  ingredient: IngredientListItem,
): IngredientProduct[] => ingredient.productSummaries ?? ingredient.product;

const columnHelper = createCubbyColumnHelper<IngredientListItem>();

/**
 * The product pill plus a small USDA adornment when the product resolved to
 * a USDA food — a coverage signal for triaging nutrition/cost links without
 * opening each product. USDA summaries hydrate after the first table paint.
 */
function ProductPillsCell({ products }: { products: IngredientProduct[] }) {
  if (products.length === 0) return <NoneValue />;
  return (
    <ChipCluster
      lines={1}
      limit={1}
      items={products.map((product) => ({
        key: product.id,
        label: product.name,
        node: <ProductPillWithFood product={product} />,
      }))}
    />
  );
}

function ProductPillWithFood({ product }: { product: IngredientProduct }) {
  const food = useHydratedProductFood(product);
  const displayImage = useEntityDisplayImage({
    entityKind: "product",
    entityId: product.id,
  });
  return (
    <span className="inline-flex min-w-0 items-center gap-1">
      <EntityRefLink
        displayImage={displayImage}
        entity="product"
        data={product}
      />
      {food ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <span
                // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- Tooltip trigger must take keyboard focus; the sr-only label names it.
                tabIndex={0}
                className="inline-flex shrink-0 rounded-chip outline-none focus-visible:ring-2 focus-visible:ring-ring"
              />
            }
          >
            <EntityIcon entity="usda-food" size={12} aria-hidden />
            <span className="sr-only">Linked to USDA food data</span>
          </TooltipTrigger>
          <TooltipContent className="max-w-xs">
            USDA: {food.foodInfo.description ?? "linked food"}
          </TooltipContent>
        </Tooltip>
      ) : null}
    </span>
  );
}

/**
 * The distinct-recipe count up front, followed by one linked pill. The
 * leading count is what the column sorts on, so it stays put as the narrow
 * column clips the pill.
 */
function RecipeUsageCell({ ingredient }: { ingredient: IngredientListItem }) {
  const recipes = ingredient.appearsInRecipes;
  if (recipes.length === 0) return <NoneValue />;
  return (
    <Row align="center" gap="sm" className="min-w-0">
      {recipes.length > 1 && (
        <Tooltip>
          <TooltipTrigger
            render={
              <span
                // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- Tooltip trigger must take keyboard focus to reveal recipe count.
                tabIndex={0}
                className="shrink-0 rounded-chip font-mono text-xs whitespace-nowrap text-muted-foreground tabular-nums outline-none focus-visible:ring-2 focus-visible:ring-ring"
              />
            }
          >
            {formatCount(recipes.length)}
          </TooltipTrigger>
          <TooltipContent>
            Appears in {formatCount(recipes.length)} recipes
          </TooltipContent>
        </Tooltip>
      )}
      <ListRefLink
        entity="recipe"
        items={recipes.slice(0, 1)}
        maxItems={1}
        compact
        resolveImages={false}
      />
    </Row>
  );
}

export const ingredientListOverride = defineListOverride<
  IngredientListItem,
  IngredientFilters
>({
  use() {
    const queryClient = useQueryClient();
    const [foodHydrationIds, setFoodHydrationIds] = useState<readonly string[]>(
      [],
    );
    const foodByProductId = useProductFoodSummaries(foodHydrationIds);
    const getMappings = useCallback(
      (ingredient: IngredientListItem) => {
        const products = ingredientProducts(ingredient).map((product) => ({
          ...product,
          name: product.name,
          packageForm: product.packageForm,
          ...productPriceInputs({
            price: fieldValueOf(product.fields.price),
            measuredPrices: measuredPricesOf(product.fields),
            averagePrices: averagePricesOf(product.fields),
          }),
          food: foodByProductId[product.id] ?? null,
        }));
        const mappingsByProduct = products.map((product) =>
          getAllUnitMappingsFromProduct(product),
        );
        return {
          mappings: mappingsByProduct.flat(),
          coverage: ingredientConversionCoverage(
            products,
            gradedKinds(ingredient.naKinds),
            mappingsByProduct,
          ),
          products,
        };
      },
      [foodByProductId],
    );

    const compose = useMemo(
      () => (declared: CubbyColumnCollection<IngredientListItem>) =>
        createCubbyColumnCollection<IngredientListItem>((add) => {
          declared.visit(add);
          add(
            columnHelper.accessor("appearsInRecipes", {
              id: "appearsInRecipes",
              header: "Recipes",
              meta: attachCubbyColumnMeta<IngredientListItem>({
                columnGroup: "Use",
                provenance: relationshipFieldProvenance(
                  queryClient,
                  "ingredient",
                  "recipes",
                ),
                className: "w-56 overflow-hidden",
                entityRefs: (row) =>
                  row.appearsInRecipes.map((recipe) => ({
                    entityKind: "recipe",
                    entityId: recipe.id,
                  })),
              }),
              cell: (info) => (
                <RecipeUsageCell ingredient={info.row.original} />
              ),
            }),
          );
          add(
            columnHelper.accessor(
              (ingredient) => ingredientProducts(ingredient),
              {
                id: "product",
                header: "Product",
                meta: {
                  columnGroup: "Catalog",
                  provenance: relationshipFieldProvenance(
                    queryClient,
                    "ingredient",
                    "products",
                  ),
                  className: "w-72 overflow-hidden",
                },
                cell: (info) => <ProductPillsCell products={info.getValue()} />,
              },
            ),
          );
        }),
      [queryClient],
    );

    const list = useMemo(
      // Resolve generated delete actions once; a fresh factory remounts cell editors.
      () => ({ deletable: true as const, getMappings }),
      [getMappings],
    );

    return {
      compose,
      list,
      wrap: (children, { data }) => (
        <IngredientFoodHydration
          data={data}
          summaries={foodByProductId}
          onIds={setFoodHydrationIds}
        >
          {children}
        </IngredientFoodHydration>
      ),
    };
  },
});

function IngredientFoodHydration({
  data,
  summaries,
  onIds,
  children,
}: {
  data: IngredientListItem[];
  summaries: ReturnType<typeof useProductFoodSummaries>;
  onIds: React.Dispatch<React.SetStateAction<readonly string[]>>;
  children: ReactNode;
}) {
  const productIds = useMemo(
    () =>
      data.flatMap((ingredient) =>
        ingredientProducts(ingredient).map((p) => p.id),
      ),
    [data],
  );
  useEffect(() => {
    const next = uniq(productIds).sort();
    onIds((current) =>
      current.length === next.length &&
      current.every((id, index) => id === next[index])
        ? current
        : next,
    );
  }, [onIds, productIds]);
  return (
    <ProductFoodSummariesProvider productIds={productIds} summaries={summaries}>
      <EntityDisplayImagesProvider
        refs={productIds.map((entityId) => ({
          entityKind: "product" as const,
          entityId,
        }))}
      >
        {children}
      </EntityDisplayImagesProvider>
    </ProductFoodSummariesProvider>
  );
}
