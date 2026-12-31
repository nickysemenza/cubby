import { type inventoryListItemOut } from "@cubby/schemas/entities/inventory";
import { multiSelectFilterFn } from "@cubby/schemas/entity-definitions/list-filters";
import type { EntityFieldProvenance } from "@cubby/schemas/entity-fields";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import type { LocationShortcode } from "@cubby/schemas/identifiers";
import { useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useMemo } from "react";
import type { z } from "zod";

import { ColorLabel } from "~/domains/color/ui/color-swatch";
import { SizeLabel } from "~/domains/product/ui/size-label";
import {
  EntityRefLink,
  EntityRouteLink,
} from "~/entity/components/entity-ref-link";
import { ProductGtin } from "~/entity/components/product-gtin";
import { entities, entityDetailParams } from "~/entity/entities";
import { entityMutationOptionsFactory } from "~/entity/entity-contracts";
import {
  EntityDisplayImagesProvider,
  useEntityDisplayImage,
} from "~/entity/entity-media/entity-display-images";
import { relationshipFieldProvenance } from "~/entity/fields/field-provenance";
import { useFilterOptions } from "~/entity/hooks/use-filter-options";
import { useProductCategories } from "~/entity/hooks/use-product-categories";
import { useUpdateMutation } from "~/entity/hooks/use-update-mutation";
import {
  defineListOverride,
  interleaveDeclared,
} from "~/entity/list-columns/types";
import type { EntityListParamsByEntity } from "~/entity/model/list-contracts";
import type { SearchProviderProps } from "~/entity/picker/with-search-hook";
import { CategoryLabel } from "~/entity/presentation/category-label";
import {
  createEditableAmountColumn,
  createSingleEntityInlineLinkColumn,
} from "~/entity/table/column-helpers";
import {
  InventoryEntriesCell,
  type InventoryEntriesCellProps,
} from "~/entity/table/inventory-entries-cell";
import { useDenseCell } from "~/ui/data-ink/stacked-value";
import type {
  InventoryEntryBase,
  InventoryRelatedEntity,
} from "~/ui/data-ink/table/inventory-column-helpers";
import {
  createCubbyColumnCollection,
  createCubbyColumnHelper,
  type CubbyColumnCollection,
  type CubbyColumnHelper as ColumnHelper,
} from "~/ui/data-ink/table/table-features";
import {
  attachCubbyColumnMeta,
  type FilterConfig,
  type ColumnExplanation,
} from "~/ui/data-ink/table/table-meta";
import { NoneValue } from "~/ui/primitives/none-value";
import { Stack } from "~/ui/surfaces/stack";

import {
  buildInventoryShelfCard,
  inventoryColorFactFor,
  InventoryPriceDisplay,
} from "./inventory-shelf-card";

type InventoryListItem = z.infer<typeof inventoryListItemOut>;
type InventoryFilters = EntityListParamsByEntity["inventory"]["filters"];

const INVENTORY_DELETABLE = { entityLabel: "Inventory Entry" } as const;

const columnHelper = createCubbyColumnHelper<InventoryListItem>();

function InventoryProductLink({
  product,
}: {
  product: InventoryListItem["product"];
}) {
  const displayImage = useEntityDisplayImage({
    entityKind: "product",
    entityId: product.id,
  });
  return (
    <EntityRefLink
      displayImage={displayImage}
      entity="product"
      data={product}
    />
  );
}

/**
 * Dense desktop rows are one line tall (28px); stacking GTIN underneath clips
 * the row. Keep product identity and GTIN on one line in dense table cells,
 * and stacked in taller phone/card layouts.
 */
export function InventoryProductCell({
  product,
}: {
  product: InventoryListItem["product"];
}) {
  const dense = useDenseCell();
  const gtin = fieldValueOf(product.fields.primaryGtin);
  if (dense) {
    return (
      <div className="flex min-w-0 flex-1 items-center gap-1.5">
        <div className="min-w-0 flex-1 overflow-hidden">
          <InventoryProductLink product={product} />
        </div>
        {gtin ? (
          <span className="max-w-28 shrink-0 overflow-hidden text-xs text-muted-foreground">
            <ProductGtin gtin={gtin} />
          </span>
        ) : null}
      </div>
    );
  }
  return (
    <Stack gap="xs" className="min-w-0 flex-1">
      <InventoryProductLink product={product} />
      {gtin && (
        <div className="text-xs text-muted-foreground">
          <ProductGtin gtin={gtin} />
        </div>
      )}
    </Stack>
  );
}

/**
 * An inventory entry is about its product, so product verbs — "add another
 * of these here" — reach this row without the inventory table declaring one.
 */
const PRODUCT_SUBJECT = {
  entity: "product" as const,
  resolve: (row: InventoryListItem) => ({
    entity: "product" as const,
    id: row.product.id,
    name: row.product.name,
  }),
};

// Apparel and catalog attributes remain available on All and are enabled per saved view (e.g. Wardrobe).
const INVENTORY_INITIAL_COLUMN_VISIBILITY = {
  size: false,
  color: false,
  garmentType: false,
  brandName: false,
  category: false,
};

export const inventoryListOverride = defineListOverride<
  InventoryListItem,
  InventoryFilters
>({
  use() {
    const queryClient = useQueryClient();
    const { categories } = useProductCategories();
    const filterOptions = useFilterOptions({
      productCategories: categories.map((category) => {
        const effectiveCategoryPath = fieldValueOf(category.fields.path);
        return {
          value: category.id,
          label: (effectiveCategoryPath ?? [])
            .map((node) => node.name)
            .join(" / "),
        };
      }),
    });
    const updateMutation = useUpdateMutation({
      mutationFn: entityMutationOptionsFactory("inventory", "update"),
      entity: "inventory",
    });
    // Custom dialog noun rather than the contract default: the dialog says
    // "Inventory Entry", which is what the row IS.
    const deletable = INVENTORY_DELETABLE;

    const overrides = useMemo(
      () =>
        createCubbyColumnCollection<InventoryListItem>((add) => {
          add(
            createEditableAmountColumn(
              columnHelper,
              (row) => fieldValueOf(row.fields.amount),
              {
                id: "amount",
                isEditable: (row) =>
                  row.fields.amount.current.controls.kind === "editable",
                header: "Qty",
                className: "w-36",
                onSave: async (newAmount, row) => {
                  await updateMutation.mutateAsync({
                    id: row.id,
                    data: { amount: newAmount },
                  });
                },
                // The click-through to the entry's detail page survives the
                // editable (same link-in-display pattern as the name column).
                renderDisplay: (content, row) => (
                  <EntityRouteLink
                    to={entities.inventory.routes.detail}
                    params={entityDetailParams(row.id)}
                    tone="identity"
                  >
                    {content}
                  </EntityRouteLink>
                ),
              },
            ),
          );
          add(
            columnHelper.accessor((row) => fieldValueOf(row.fields.valuation), {
              id: "valuation",
              header: "Valuation",
              meta: {
                columnGroup: "Stock",
                className: "w-28 text-right",
              },
              cell: (info) => {
                const valuation = info.getValue() ?? null;
                const productPrice =
                  fieldValueOf(info.row.original.product.fields.price) ?? null;
                if (valuation === null && productPrice === null) {
                  return <NoneValue />;
                }
                return (
                  <div className="flex justify-end">
                    <InventoryPriceDisplay
                      valuation={valuation}
                      productPrice={productPrice}
                      fixedCents
                    />
                  </div>
                );
              },
            }),
          );
        }),
      // oxlint-disable-next-line react/exhaustive-deps -- updateMutation changes every render but is functionally stable
      [queryClient],
    );

    const compose = useMemo(
      () => (declared: CubbyColumnCollection<InventoryListItem>) =>
        createCubbyColumnCollection<InventoryListItem>((add) => {
          const { place, rest } = interleaveDeclared(declared, add);
          add(
            columnHelper.accessor("product", {
              header: "Product",
              enableSorting: false,
              meta: {
                columnGroup: "Catalog",
                provenance: relationshipFieldProvenance(
                  queryClient,
                  "inventory",
                  "product",
                  "reference",
                ),
                className: "min-w-0 w-64",
                filterConfig: { placeholder: "Filter product..." },
              },
              cell: (info) => (
                <InventoryProductCell product={info.getValue()} />
              ),
            }),
          );
          add(
            columnHelper.accessor((row) => row.product.size, {
              id: "size",
              header: "Size",
              enableSorting: true,
              meta: {
                columnGroup: "Apparel",
                provenance: relationshipFieldProvenance(
                  queryClient,
                  "inventory",
                  "product",
                ),
                className: "w-28",
                filterConfig: { placeholder: "Filter by size..." },
              },
              cell: (info) => {
                const size = info.getValue()?.trim();
                return size ? (
                  <SizeLabel value={size} size="sm" />
                ) : (
                  <NoneValue />
                );
              },
            }),
          );
          add(
            columnHelper.accessor((row) => row.product.color, {
              id: "color",
              header: "Color",
              enableSorting: true,
              meta: {
                columnGroup: "Apparel",
                provenance: relationshipFieldProvenance(
                  queryClient,
                  "inventory",
                  "product",
                ),
                className: "min-w-0 w-36 truncate",
                filterConfig: { placeholder: "Filter by color..." },
              },
              cell: (info) => {
                const colorFact = inventoryColorFactFor(
                  info.row.original.product,
                );
                return colorFact ? (
                  <ColorLabel color={colorFact} size="sm" />
                ) : (
                  <NoneValue />
                );
              },
            }),
          );
          add(
            columnHelper.accessor(
              (row) => fieldValueOf(row.product.fields.garmentType),
              {
                id: "garmentType",
                header: "Type",
                enableSorting: true,
                filterFn: multiSelectFilterFn,
                meta: {
                  columnGroup: "Apparel",
                  provenance: relationshipFieldProvenance(
                    queryClient,
                    "inventory",
                    "product",
                  ),
                  className: "w-28",
                  filterConfig: {
                    placeholder: "Filter by type...",
                    filterType: "multiselect",
                  },
                },
                cell: (info) => info.getValue() || <NoneValue />,
              },
            ),
          );
          place("placement");
          add(
            columnHelper.accessor(
              (row) => fieldValueOf(row.product.fields.brandName),
              {
                id: "brandName",
                header: "Manufacturer",
                enableSorting: false,
                meta: {
                  columnGroup: "Catalog",
                  provenance: relationshipFieldProvenance(
                    queryClient,
                    "inventory",
                    "product",
                  ),
                  className: "min-w-0 w-40 truncate",
                  filterConfig: { placeholder: "Filter by brandName..." },
                },
                cell: (info) => info.getValue() || <NoneValue />,
              },
            ),
          );
          add(
            columnHelper.accessor((row) => row.product.category, {
              id: "category",
              header: "Category",
              enableSorting: false,
              filterFn: multiSelectFilterFn,
              meta: {
                columnGroup: "Catalog",
                provenance: relationshipFieldProvenance(
                  queryClient,
                  "inventory",
                  "product",
                ),
                className: "w-32",
                filterConfig: {
                  placeholder: "Filter by category...",
                  filterType: "multiselect",
                },
              },
              cell: (info) => <CategoryLabel category={info.getValue()} />,
            }),
          );
          add(
            createSingleEntityInlineLinkColumn(
              queryClient,
              columnHelper,
              "location",
              "location",
              {
                columnGroup: "Stock",
                className: "min-w-0 w-40 max-w-56",
                filterConfig: { placeholder: "Filter location..." },
                provenance: relationshipFieldProvenance(
                  queryClient,
                  "inventory",
                  "location",
                  "reference",
                ),
                editable: {
                  // Not clearable, so the fallback only satisfies the
                  // optional (non-nullable) `locationId` update field.
                  onSave: async (newLocationId, row) => {
                    await updateMutation.mutateAsync({
                      id: row.id,
                      data: { locationId: newLocationId ?? undefined },
                    });
                  },
                },
              },
            ),
          );
          place("valuation");
          place("amount");
          place("verifiedAt");
          rest();
        }),
      // oxlint-disable-next-line react/exhaustive-deps -- updateMutation changes every render but is functionally stable
      [queryClient],
    );

    const list = useMemo(
      () => ({
        deletable,
        filterOptions,
        subject: PRODUCT_SUBJECT,
        initialColumnVisibility: INVENTORY_INITIAL_COLUMN_VISIBILITY,
      }),
      [deletable, filterOptions],
    );

    return {
      overrides,
      compose,
      list,
      shelfCard: buildInventoryShelfCard,
      wrap: (children, { data }) => (
        <EntityDisplayImagesProvider
          refs={data.flatMap((row) => [
            { entityKind: "product" as const, entityId: row.product.id },
            { entityKind: "location" as const, entityId: row.location.id },
          ])}
        >
          {children}
        </EntityDisplayImagesProvider>
      ),
    };
  },
});

export function createInventoryEntriesColumn<
  TEntry extends InventoryEntryBase,
  TEntity extends InventoryRelatedEntity["entity"],
  K extends PropertyKey,
  T extends Record<K, TEntry[]>,
>(
  columnHelper: ColumnHelper<T>,
  accessor: K,
  entity: TEntity,
  getRelatedEntity: InventoryEntriesCellProps<
    T,
    TEntry,
    TEntity
  >["getRelatedEntity"],
  options?: {
    columnGroup?: string;
    id?: string;
    header?: string;
    className?: string;
    enableSorting?: boolean;
    layout?: "stacked" | "inline";
    filterConfig?: FilterConfig;
    provenance?: EntityFieldProvenance;
    context?: (row: T) => string | null | undefined;
    explanation?: ColumnExplanation;
    /**
     * When set, rows with entries get a hover-revealed pencil that opens a
     * quick-edit surface (e.g. the per-entry inventory dialog). A pencil
     * affordance rather than a whole-cell click target: the entry links inside
     * the cell must stay navigable, and interactive-inside-interactive nesting
     * is invalid.
     */
    onQuickEdit?: (row: T) => void;
    /**
     * Inline edit + clipboard on the 0/1-entry cases: an `EditableEntityCell`
     * (pencil trigger) lets you move the single entry's location, or create a
     * new entry at a picked location when there are none. Only meaningful for
     * entity === "location" + layout === "inline" — ignored otherwise (e.g.
     * LocationList's Products column, or the "stacked" layout).
     */
    inlineEdit?: {
      /** `useEntityListSource("location", ...)` — injected so unit tests can stub it. */
      SearchProvider: (
        props: SearchProviderProps<LocationShortcode>,
      ) => ReactNode;
      onMoveEntry: (
        entry: TEntry,
        locationId: LocationShortcode,
      ) => Promise<void>;
      onCreateEntry: (row: T, locationId: LocationShortcode) => Promise<void>;
    };
  },
) {
  const layout = options?.layout ?? "inline";

  return columnHelper.accessor((row: T) => row[accessor], {
    id: options?.id ?? String(accessor),
    header:
      options?.header ?? (entity === "location" ? "Locations" : "Products"),
    enableSorting: options?.enableSorting ?? false,
    meta: attachCubbyColumnMeta<T>({
      columnGroup: options?.columnGroup,
      className: options?.className ?? "min-w-0 w-40 max-w-56",
      filterConfig: options?.filterConfig,
      provenance: options?.provenance,
      explanation: options?.explanation,
      linksTo: entity,
      entityRefs: (row) =>
        row[accessor].flatMap((entry) => {
          const related = getRelatedEntity(entry);
          return related ? [{ entityKind: entity, entityId: related.id }] : [];
        }),
    }),
    cell: (info) => (
      <InventoryEntriesCell<T, TEntry, TEntity>
        entries={info.row.original[accessor] ?? []}
        context={options?.context?.(info.row.original)}
        entity={entity}
        getRelatedEntity={getRelatedEntity}
        layout={layout}
        row={info.row.original}
        onQuickEdit={options?.onQuickEdit}
        inlineEdit={
          entity === "location" && layout === "inline"
            ? options?.inlineEdit
            : undefined
        }
      />
    ),
  });
}
