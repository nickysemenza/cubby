import { productCategoryShortcode } from "@cubby/schemas/identifiers";

import { defineCategoryListOverride } from "~/domains/finance/ui/category-list-override";
import {
  MappingSourceText,
  ProductCategoryConnections,
} from "~/domains/product-category/ui/mapping-workspace";
import type { ListRowOf } from "~/entity/display/list-renderer-types";
import type { EntityPreviewRendererProps } from "~/entity/hooks/use-entity-preview";
import { SidePanel } from "~/ui/surfaces/side-panel";

type CategoryRow = ListRowOf<"productCategory">;

function ProductCategoryInspector({
  preview,
  onClose,
}: EntityPreviewRendererProps) {
  const id = productCategoryShortcode.parse(preview.id);
  return (
    <SidePanel
      label="Category mapping inspector"
      title={preview.name ?? "Product category"}
      onClose={onClose}
    >
      <div className="p-4">
        <ProductCategoryConnections key={id} id={id} />
      </div>
    </SidePanel>
  );
}

function MappingSource({ row }: { row: CategoryRow }) {
  return (
    <span>
      <MappingSourceText
        mapping={row.spendingCategoryMapping}
        emptyLabel="Missing"
      />
    </span>
  );
}

const PREVIEW = {
  responsiveInspector: true,
  mobileBehavior: "sheet",
  renderInspector: (props: EntityPreviewRendererProps) => (
    <ProductCategoryInspector {...props} />
  ),
} as const;

export const productCategoryListOverride = defineCategoryListOverride({
  entity: "productCategory",
  preview: PREVIEW,
  description: (
    <>
      All history, including planned. Products and net spending include
      descendants. Display filters change rows, not historical review scope.
    </>
  ),
  columnsAfterNet: (add, helper) =>
    add(
      helper.accessor(
        (row) => row.spendingCategoryMapping?.state ?? "unmapped",
        {
          id: "mappingSource",
          header: "Mapping source",
          enableSorting: false,
          meta: {
            provenance: null,
          },
          cell: ({ row }) => <MappingSource row={row.original} />,
        },
      ),
    ),
});
