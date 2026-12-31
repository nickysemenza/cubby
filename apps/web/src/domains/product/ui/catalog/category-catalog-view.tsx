import type {
  CatalogRowOut,
  ProductCatalogHomeOut,
} from "@cubby/schemas/catalog-table";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import type { ProductCategoryShortcode } from "@cubby/schemas/identifiers";
import {
  useQuery,
  useQueryClient,
  type UseQueryResult,
} from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useCallback, useMemo } from "react";

import type {
  CustomSectionPlace,
  DetailSlotComponent,
} from "~/entity/entity-detail/detail-slots";
import { overviewRows } from "~/entity/entity-detail/plan/plan-detail-page";
import { useEntityPreview } from "~/entity/hooks/use-entity-preview";
import { product as productOperations } from "~/integrations/tanstack-query/generated/domains/product.gen";
import { formatCount } from "~/lib/number-format";
import { EmptyState } from "~/ui/primitives/empty-state";
import { QueryError } from "~/ui/primitives/error-display";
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

const EMPTY_CATEGORY = (
  <EmptyState size="inline">No products in this category yet.</EmptyState>
);

type CategoryCatalogQueryResult = UseQueryResult<
  Awaited<
    ReturnType<
      NonNullable<
        ReturnType<typeof productOperations.catalog.queryOptions>["queryFn"]
      >
    >
  >
>;

/**
 * Loads one category's catalog tables and, only when subcategories can exist,
 * its non-empty subcategory tiles. Mixed categories show tables immediately
 * and render non-empty subcategories underneath under a "Subcategories" heading.
 */
export function CategoryCatalogView({
  categoryId,
  catalogQuery,
  surface,
  headingAs = "h3",
  onSelectSubcategory,
  place,
}: {
  readonly categoryId: ProductCategoryShortcode;
  readonly catalogQuery: CategoryCatalogQueryResult;
  readonly surface: "detail" | "list";
  readonly headingAs?: "h2" | "h3";
  readonly onSelectSubcategory?: (category: CatalogHomeNode) => void;
  /** Where a category's own page draws it, and how much of it. */
  readonly place?: CustomSectionPlace;
}) {
  const queryClient = useQueryClient();
  const cachedHome = queryClient.getQueryData<ProductCatalogHomeOut>(
    productOperations.catalogHome.queryKey(),
  );
  const cachedNode = cachedHome
    ? findCatalogHomeCategory(cachedHome.categories, categoryId)
    : null;

  // The detail page already has the complete children relation.
  const canHaveSubcategories =
    surface === "list" && cachedNode === null && catalogQuery.isSuccess;

  const homeQuery = useQuery({
    ...productOperations.catalogHome.queryOptions(),
    enabled: canHaveSubcategories,
  });

  const subcategories = useMemo(() => {
    if (surface === "detail") return [];
    const categories = homeQuery.data?.categories ?? cachedHome?.categories;
    if (!categories) return [];
    const node = findCatalogHomeCategory(categories, categoryId);
    return node ? nonEmptyCatalogCategories(node.children) : [];
  }, [cachedHome?.categories, categoryId, homeQuery.data?.categories, surface]);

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
    return <QueryError query={catalogQuery} title="catalog" />;
  }

  if (catalogQuery.data.productCount > 0) {
    const drawn = overviewRows(
      place?.rows ?? null,
      catalogQuery.data.productCount,
    );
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
            flat={surface === "detail"}
            preview={
              place && drawn !== null
                ? { rows: drawn, onOpenAll: place.onOpenAll }
                : undefined
            }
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
          ) : canHaveSubcategories && homeQuery.isPending ? (
            <LoadingLine label="Loading subcategories…" />
          ) : canHaveSubcategories && homeQuery.isError ? (
            <QueryError query={homeQuery} title="subcategories" />
          ) : null}
        </Stack>
      </FloatingInspectorLayout>
    );
  }

  if (surface === "detail")
    return (
      <p className="text-sm text-muted-foreground">
        No products in this category yet.
      </p>
    );
  if (canHaveSubcategories && homeQuery.isPending) {
    return <CatalogLoading surface={surface} />;
  }

  if (canHaveSubcategories && homeQuery.isError) {
    return <QueryError query={homeQuery} title="subcategories" />;
  }

  if (subcategories.length > 0) {
    return (
      <CatalogCategoryTiles
        categories={subcategories}
        onSelectCategory={onSelectSubcategory}
      />
    );
  }

  return EMPTY_CATEGORY;
}

/**
 * A category page's Products: the category's own catalog tables, then the way
 * to the products its subcategories hold.
 */
export const ProductCategoryCatalogSlot: DetailSlotComponent<
  "productCategory"
> = ({ record, place }) => {
  const total = fieldValueOf(record.fields.productCount) ?? undefined;
  const catalogQuery = useQuery(
    productOperations.catalog.queryOptions({ categoryId: record.id }),
  );
  const direct = catalogQuery.data?.productCount;
  const below =
    total === undefined || direct === undefined ? 0 : total - direct;
  return (
    <Stack gap="sm" className="max-w-full min-w-0">
      <CategoryCatalogView
        categoryId={record.id}
        catalogQuery={catalogQuery}
        surface="detail"
        headingAs="h3"
        place={place}
      />
      {below > 0 ? (
        <Link
          to="/products"
          search={{ category: record.id, includeSubProductCategories: "true" }}
          className="w-fit text-xs text-link hover:underline"
        >
          {formatCount(below)} more in subcategories
        </Link>
      ) : null}
    </Stack>
  );
};
