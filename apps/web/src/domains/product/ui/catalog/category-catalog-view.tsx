import type {
  CatalogRowOut,
  ProductCatalogHomeOut,
} from "@cubby/schemas/catalog-table";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import type { ProductCategoryShortcode } from "@cubby/schemas/identifiers";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo } from "react";

import type { DetailSlotComponent } from "~/entity/entity-detail/detail-slots";
import { useEntityPreview } from "~/entity/hooks/use-entity-preview";
import { product as productOperations } from "~/integrations/tanstack-query/generated/domains/product.gen";
import { EmptyState } from "~/ui/primitives/empty-state";
import { ErrorDisplay } from "~/ui/primitives/error-display";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { ListLoadingSkeleton } from "~/ui/primitives/loading-skeletons";
import { FloatingInspectorLayout } from "~/ui/surfaces/floating-inspector";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

import { CatalogCategoryTiles } from "./catalog-category-tiles";
import {
  type CatalogHomeNode,
  findCatalogHomeCategory,
  nonEmptyCatalogCategories,
} from "./catalog-table-model";
import { CatalogTables } from "./catalog-tables";

function CatalogLoading({ surface }: { readonly surface: "detail" | "list" }) {
  return surface === "detail" ? (
    <LoadingLine label="Loading catalog…" />
  ) : (
    <ListLoadingSkeleton label="Loading catalog…" />
  );
}

/**
 * Loads one category's catalog tables and, only when subcategories can exist,
 * its non-empty subcategory tiles. Mixed categories show tables immediately
 * and render non-empty subcategories underneath under a "Subcategories" heading.
 */
export function CategoryCatalogView({
  categoryId,
  groupOnly = false,
  subtreeProductCount,
  surface,
  headingAs = "h3",
  onSelectSubcategory,
}: {
  readonly categoryId: ProductCategoryShortcode;
  readonly groupOnly?: boolean;
  /** Subtree count when already known (Category page), so leaf categories skip catalogHome. */
  readonly subtreeProductCount?: number;
  readonly surface: "detail" | "list";
  readonly headingAs?: "h2" | "h3";
  readonly onSelectSubcategory?: (category: CatalogHomeNode) => void;
}) {
  const queryClient = useQueryClient();
  const catalogQuery = useQuery(
    productOperations.catalog.queryOptions({ categoryId }),
  );
  const cachedHome = queryClient.getQueryData<ProductCatalogHomeOut>(
    productOperations.catalogHome.queryKey(),
  );
  const cachedNode = cachedHome
    ? findCatalogHomeCategory(cachedHome.categories, categoryId)
    : null;

  const canHaveSubcategories =
    subtreeProductCount !== undefined
      ? (groupOnly && subtreeProductCount > 0) ||
        (catalogQuery.isSuccess &&
          subtreeProductCount > catalogQuery.data.productCount)
      : cachedNode === null && (groupOnly || catalogQuery.isSuccess);

  const homeQuery = useQuery({
    ...productOperations.catalogHome.queryOptions(),
    enabled: canHaveSubcategories,
  });

  const subcategories = useMemo(() => {
    const categories = homeQuery.data?.categories ?? cachedHome?.categories;
    if (!categories) return [];
    const node = findCatalogHomeCategory(categories, categoryId);
    return node ? nonEmptyCatalogCategories(node.children) : [];
  }, [cachedHome?.categories, categoryId, homeQuery.data?.categories]);

  const preview = useEntityPreview("product", {
    responsiveInspector: true,
    mobileBehavior: "sheet",
  });
  const handleOpenRow = useCallback(
    (row: CatalogRowOut) => {
      preview.onRowClick({
        id: row.id,
        original: { id: row.id, name: row.name },
      });
    },
    [preview],
  );

  if (catalogQuery.isPending) {
    return <CatalogLoading surface={surface} />;
  }

  if (catalogQuery.isError) {
    return (
      <ErrorDisplay
        title="catalog"
        error={catalogQuery.error}
        onRetry={() => void catalogQuery.refetch()}
      />
    );
  }

  if (catalogQuery.data.productCount > 0) {
    return (
      <FloatingInspectorLayout
        panel={preview.floatingInspector}
        title={preview.preview?.name ?? "Product"}
        onClose={preview.closePreview}
      >
        <Stack gap="lg" className="max-w-full min-w-0">
          <CatalogTables
            tables={catalogQuery.data.tables}
            headingAs={headingAs}
            selectedRowId={
              preview.isInspectorOpen ? (preview.preview?.id ?? null) : null
            }
            onOpen={handleOpenRow}
          />
          {subcategories.length > 0 ? (
            <Section
              data-slot="catalog-subcategories"
              title="Subcategories"
              headingAs={headingAs}
              className="max-w-full min-w-0"
            >
              <CatalogCategoryTiles
                categories={subcategories}
                onSelectCategory={onSelectSubcategory}
              />
            </Section>
          ) : null}
        </Stack>
      </FloatingInspectorLayout>
    );
  }

  if (canHaveSubcategories && homeQuery.isPending) {
    return <CatalogLoading surface={surface} />;
  }

  if (canHaveSubcategories && homeQuery.isError) {
    return (
      <ErrorDisplay
        title="subcategories"
        error={homeQuery.error}
        onRetry={() => void homeQuery.refetch()}
      />
    );
  }

  if (subcategories.length > 0) {
    return (
      <CatalogCategoryTiles
        categories={subcategories}
        onSelectCategory={onSelectSubcategory}
      />
    );
  }

  return (
    <EmptyState size="inline">No products in this category yet.</EmptyState>
  );
}

/** Category page Catalog section (appended to Summary and shown on Full Record). */
export const ProductCategoryCatalogSlot: DetailSlotComponent<
  "productCategory"
> = ({ record }) => (
  <Section id="catalog" title="Catalog" headingAs="h2">
    <CategoryCatalogView
      categoryId={record.id}
      groupOnly={record.groupOnly}
      subtreeProductCount={
        fieldValueOf(record.fields.productCount) ?? undefined
      }
      surface="detail"
      headingAs="h3"
    />
  </Section>
);
