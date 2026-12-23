import type { ListSlotId } from "@cubby/schemas/entity-manifest";
import type { ProductCategoryShortcode } from "@cubby/schemas/identifiers";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import type { ListSlotComponent } from "~/entity/entity-list/list-slot-types";
import { getEntityFilters } from "~/entity/filter-manifest";
import { useEntityMetadata } from "~/entity/metadata";
import { product as productOperations } from "~/integrations/tanstack-query/generated/domains/product.gen";
import { BackIcon } from "~/ui/icons/back.gen";
import { Alert, AlertDescription } from "~/ui/primitives/alert";
import { Button } from "~/ui/primitives/button";
import { ErrorDisplay } from "~/ui/primitives/error-display";
import { ListLoadingSkeleton } from "~/ui/primitives/loading-skeletons";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import { CatalogHomeSections } from "./catalog-category-tiles";
import {
  analyzeProductCatalogSearch,
  type CatalogHomeNode,
} from "./catalog-table-model";
import { CategoryCatalogView } from "./category-catalog-view";

function SingleCategoryCatalogPane({
  categoryId,
  onShowAllCategories,
  onSelectCategory,
}: {
  readonly categoryId: ProductCategoryShortcode;
  readonly onShowAllCategories: () => void;
  readonly onSelectCategory: (category: CatalogHomeNode) => void;
}) {
  const catalogQuery = useQuery(
    productOperations.catalog.queryOptions({ categoryId }),
  );

  return (
    <Stack gap="md" className="max-w-full min-w-0">
      <Row align="center" wrap gap="sm" className="min-w-0">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={onShowAllCategories}
        >
          <BackIcon aria-hidden className="size-3.5" />
          All categories
        </Button>
        {catalogQuery.data?.categoryName ? (
          <EntityRefLink
            entity="productCategory"
            id={categoryId}
            name={catalogQuery.data.categoryName}
          />
        ) : null}
      </Row>
      <CategoryCatalogView
        categoryId={categoryId}
        surface="list"
        headingAs="h2"
        onSelectSubcategory={onSelectCategory}
      />
    </Stack>
  );
}

const ProductCatalogListSlot: ListSlotComponent = ({ search, navigate }) => {
  const queryClient = useQueryClient();
  useEntityMetadata("product");

  const { singleCategoryId, hasOtherFilters, clearOtherFiltersPatch } = useMemo(
    () =>
      analyzeProductCatalogSearch(
        search,
        getEntityFilters(queryClient, "product"),
      ),
    [queryClient, search],
  );

  const homeQuery = useQuery({
    ...productOperations.catalogHome.queryOptions(),
    enabled: singleCategoryId === null,
  });

  const handleSelectCategory = useCallback(
    (category: CatalogHomeNode) => {
      navigate({
        category: category.id,
        categoryIdExclude: undefined,
        view: "catalog",
      });
    },
    [navigate],
  );

  const handleShowAllCategories = useCallback(() => {
    navigate({
      category: undefined,
      categoryIdExclude: undefined,
      view: "catalog",
    });
  }, [navigate]);

  const handleClearOtherFilters = useCallback(() => {
    navigate(clearOtherFiltersPatch);
  }, [clearOtherFiltersPatch, navigate]);

  return (
    <Stack
      gap="md"
      data-slot="product-catalog-list-view"
      className="max-w-full min-w-0 max-md:pt-2"
    >
      {hasOtherFilters ? (
        <Alert data-slot="catalog-other-filters-notice">
          <AlertDescription>
            {singleCategoryId
              ? "Catalog shows the whole category, not active search or other filters."
              : "Catalog shows whole categories, not active search or other filters."}
          </AlertDescription>
          <div data-slot="alert-action">
            <Button
              type="button"
              variant="outline"
              size="xs"
              onClick={handleClearOtherFilters}
            >
              Clear filters
            </Button>
          </div>
        </Alert>
      ) : null}

      {singleCategoryId ? (
        <SingleCategoryCatalogPane
          categoryId={singleCategoryId}
          onShowAllCategories={handleShowAllCategories}
          onSelectCategory={handleSelectCategory}
        />
      ) : homeQuery.isPending ? (
        <ListLoadingSkeleton label="Loading catalog…" />
      ) : homeQuery.isError ? (
        <ErrorDisplay
          title="catalog"
          error={homeQuery.error}
          onRetry={() => void homeQuery.refetch()}
        />
      ) : (
        <CatalogHomeSections
          categories={homeQuery.data.categories}
          headingAs="h2"
          onSelectCategory={handleSelectCategory}
        />
      )}
    </Stack>
  );
};

export const productListSlots = {
  catalog: ProductCatalogListSlot,
} satisfies Record<ListSlotId<"product">, ListSlotComponent>;
