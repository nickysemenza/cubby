import type { CatalogRowOut } from "@cubby/schemas/catalog-table";
import type { ProductCategoryShortcode } from "@cubby/schemas/identifiers";
import { useQuery } from "@tanstack/react-query";
import { useCallback } from "react";

import type { DetailSlotComponent } from "~/entity/entity-detail/detail-slots";
import { useEntityPreview } from "~/entity/hooks/use-entity-preview";
import { product as productOperations } from "~/integrations/tanstack-query/generated/domains/product.gen";
import { EmptyState } from "~/ui/primitives/empty-state";
import { ErrorDisplay } from "~/ui/primitives/error-display";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { ListLoadingSkeleton } from "~/ui/primitives/loading-skeletons";
import { FloatingInspectorLayout } from "~/ui/surfaces/floating-inspector";
import { Section } from "~/ui/surfaces/section";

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
 * Loads one category's catalog tables, or its non-empty subcategories as
 * tiles when the category has no direct Products of its own.
 */
export function CategoryCatalogView({
  categoryId,
  groupOnly = false,
  surface,
  headingAs = "h3",
  onSelectSubcategory,
}: {
  readonly categoryId: ProductCategoryShortcode;
  readonly groupOnly?: boolean;
  readonly surface: "detail" | "list";
  readonly headingAs?: "h2" | "h3";
  readonly onSelectSubcategory?: (category: CatalogHomeNode) => void;
}) {
  const catalogQuery = useQuery(
    productOperations.catalog.queryOptions({ categoryId }),
  );
  const needsSubcategories =
    groupOnly ||
    (catalogQuery.isSuccess && catalogQuery.data.productCount === 0);
  const homeQuery = useQuery({
    ...productOperations.catalogHome.queryOptions(),
    enabled: needsSubcategories,
  });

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
        <CatalogTables
          tables={catalogQuery.data.tables}
          headingAs={headingAs}
          selectedRowId={
            preview.isInspectorOpen ? (preview.preview?.id ?? null) : null
          }
          onOpen={handleOpenRow}
        />
      </FloatingInspectorLayout>
    );
  }

  if (homeQuery.isPending) {
    return <CatalogLoading surface={surface} />;
  }

  if (homeQuery.isError) {
    return (
      <ErrorDisplay
        title="subcategories"
        error={homeQuery.error}
        onRetry={() => void homeQuery.refetch()}
      />
    );
  }

  const node = findCatalogHomeCategory(homeQuery.data.categories, categoryId);
  const subcategories = node ? nonEmptyCatalogCategories(node.children) : [];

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
      surface="detail"
      headingAs="h3"
    />
  </Section>
);
