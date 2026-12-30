import type { EntityFieldEnvelopeRead } from "@cubby/schemas/entity-field-envelopes";
import { ID_CHUNK_SIZE } from "@cubby/schemas/entity-media";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { FIELD_RESET_LABEL } from "@cubby/schemas/field-envelope-presentation";
import { type ProductFilters } from "@cubby/schemas/product";
import type { KitComponentRowOut } from "@cubby/schemas/product-components";
import {
  type QueryClient,
  type UseQueryResult,
  useQueries,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { chunk, uniq } from "es-toolkit";
import type { ReactNode } from "react";
import { useCallback, useEffect, useMemo, useState } from "react";

import { useCreateInventoryMutation } from "~/domains/inventory/ui/hooks/use-inventory-mutation";
import { InventoryEntriesQuickEditDialog } from "~/domains/inventory/ui/inventory-entries-quick-edit-dialog";
import { createInventoryEntriesColumn } from "~/domains/inventory/ui/list-columns";
import {
  PaidPriceCell,
  PriceComparison,
  PaidPriceSeries,
} from "~/domains/product/ui/paid-price-series";
import {
  buildProductTreeRows,
  groupComponentsByParent,
  isFoldedGroupRow,
  isKitComponentRow,
  isProductTreeStatusRow,
  type ProductTreeRow,
  productTreeRowCanExpand,
} from "~/domains/product/ui/product-kit-rows";
import { ProductGtin } from "~/entity/components/product-gtin";
import { entityListHiddenColumns } from "~/entity/display/entity-display";
import { ProductCostValue } from "~/entity/display/product-cost-value";
import { useEntityMetadata } from "~/entity/metadata";
import { useIsMobile } from "~/lib/hooks/use-mobile";
import { attachCubbyColumnMeta } from "~/ui/data-ink/table/table-meta";
import { AttributeIcon } from "~/ui/domain/attribute-icon";

type ProductListItem = EntityFieldEnvelopeRead<"product", "list">;
import { entityMutationOptionsFactory } from "~/entity/entity-contracts";
import {
  useEntityDisplayImages,
  entityDisplayImageKey,
} from "~/entity/entity-media/entity-display-images";
import { relationshipFieldProvenance } from "~/entity/fields/field-provenance";
import { recordFilterOption } from "~/entity/filter-option-presentation";
import { useFilterOptions } from "~/entity/hooks/use-filter-options";
import { useNameEditable } from "~/entity/hooks/use-name-editable";
import { useProductCategories } from "~/entity/hooks/use-product-categories";
import type { LoadedFoldedMembers } from "~/entity/hooks/use-server-tree-children";
import { useUpdateMutation } from "~/entity/hooks/use-update-mutation";
import {
  defineListOverride,
  interleaveDeclared,
} from "~/entity/list-columns/types";
import { useEntityListSource } from "~/entity/picker/with-search-hook";
import {
  createBooleanColumn,
  createUsdaLinkColumn,
  createSingleEntityInlineLinkColumn,
} from "~/entity/table/column-helpers";
import { EditableCell } from "~/entity/table/editable-cell";
import { product as productOperations } from "~/integrations/tanstack-query/generated/domains/product.gen";
import { isOperationQueryKey } from "~/integrations/tanstack-query/operation-catalog";
import { formatCurrency } from "~/lib/number-format";
import {
  createCubbyColumnCollection,
  createCubbyColumnHelper,
  type CubbyColumnCollection,
} from "~/ui/data-ink/table/table-features";
import type { PickerOption } from "~/ui/forms/picker-option";
import { booleanCellOptions } from "~/ui/forms/select-options";
import { treePickerItems } from "~/ui/forms/tree-items";
import { NoneValue } from "~/ui/primitives/none-value";

// Module-level fallbacks keep the runtime options reference stable while a
// roster query is loading.
const NO_FILTER_OPTIONS: PickerOption[] = [];
/** Reuse an empty per-batch fallback while components load. */
const EMPTY_KIT_ROWS: KitComponentRowOut[] = [];

const combineKitRows = (results: UseQueryResult<KitComponentRowOut[]>[]) =>
  results.flatMap((result) => result.data ?? EMPTY_KIT_ROWS);

/** Reattach cached memberships; operation options still own data freshness. */
const cachedKitBatches = (queryClient: QueryClient) =>
  queryClient
    .getQueryCache()
    .findAll({
      queryKey: ["operation", productOperations.kitComponentRows.id],
    })
    .flatMap((query) => {
      if (
        query.state.data === undefined ||
        !isOperationQueryKey(query.queryKey)
      )
        return [];
      const parsed =
        productOperations.kitComponentRows.definition.input.safeParse(
          query.queryKey[2].input,
        );
      if (!parsed.success) return [];
      const ids = parsed.data.parentProductIds;
      return ids.length > 0 && ids.length <= ID_CHUNK_SIZE ? [ids] : [];
    })
    .sort((a, b) => b.length - a.length);

// The generic tones fit here: tracked really is the resolved/good outcome.
const STOCK_TRACKED_OPTIONS = booleanCellOptions({
  true: "Tracked",
  false: "Not tracked",
});
// Stateless, so one per module; the collections below capture its row type.
const columnHelper = createCubbyColumnHelper<ProductTreeRow>();

// `components` is the one relation column outside the field model; every
// declared column hides itself through `display.listHidden`. Hide
// near-always-empty columns (`primaryGtin`, `ingredient`) by default so real
// columns (`Product`, `Locations`, `Owner`, `Cost`) have room to breathe;
// both remain toggleable in Display.
// A function, not a module-level const: entity-display imports the list renderers
// that import this module, so evaluating it at load hits the import cycle.
const productInitialColumnVisibility = (queryClient: QueryClient) => ({
  components: false,
  primaryGtin: false,
  ingredient: false,
  ...entityListHiddenColumns(queryClient, "product"),
});

function useProductFilterOptions() {
  const [active, setActive] = useState<Record<string, boolean>>({});
  const activate = useCallback((key: string) => {
    setActive((current) =>
      current[key] ? current : { ...current, [key]: true },
    );
  }, []);
  const {
    categories,
    isLoading: categoriesLoading,
    error: categoriesError,
    onRetry: retryCategories,
  } = useProductCategories(
    active.productCategories === true ||
      active.productCategoryFamilies === true,
  );
  const categoryImages = useEntityDisplayImages(
    categories.map((category) => ({
      entityKind: "productCategory",
      entityId: category.id,
    })),
  );
  const categoryOption = (id: string, label: string) =>
    recordFilterOption(
      "productCategory",
      { id, label },
      categoryImages[
        entityDisplayImageKey({ entityKind: "productCategory", entityId: id })
      ] ?? null,
    );
  const externalIdSourceOptionsQuery = useQuery({
    ...productOperations.externalIdSourceOptions.queryOptions(),
    enabled: active.externalIdSources === true,
  });
  const externalIdSourceOptions = useMemo<PickerOption[]>(
    () =>
      externalIdSourceOptionsQuery.data?.map(({ source, count }) => ({
        value: source,
        label: source,
        hint: String(count),
      })) ?? NO_FILTER_OPTIONS,
    [externalIdSourceOptionsQuery.data],
  );
  const options = {
    productCategories: treePickerItems(categories, {
      idOf: (category) => category.id,
      parentIdOf: (category) => {
        const effectiveCategoryPath = fieldValueOf(category.fields.path);
        return effectiveCategoryPath?.at(-2)?.id ?? null;
      },
      labelOf: (category) => category.name,
    }).map((item) => ({
      ...categoryOption(item.id, item.name),
      group: item.presentation?.group,
      depth: item.presentation?.depth,
      rowLabel: item.presentation?.rowLabel,
    })),
    productCategoryFamilies: categories.flatMap((category) => {
      const effectiveCategoryFeature = fieldValueOf(category.fields.feature);
      return effectiveCategoryFeature
        ? [
            {
              ...categoryOption(category.id, category.name),
              value: effectiveCategoryFeature,
            },
          ]
        : [];
    }),
    externalIdSources: externalIdSourceOptions,
  };
  const externalSourceStatus = {
    error: externalIdSourceOptionsQuery.error?.message ?? null,
    onRetry: () => {
      void externalIdSourceOptionsQuery.refetch();
    },
    isLoading: externalIdSourceOptionsQuery.isFetching,
  };
  const categoriesStatus = {
    error: categoriesError?.message ?? null,
    onRetry: retryCategories,
    isLoading: categoriesLoading,
  };
  return useFilterOptions(
    Object.fromEntries(
      Object.entries(options).map(([key, options]) => {
        const status =
          key === "externalIdSources" ? externalSourceStatus : categoriesStatus;
        return [
          key,
          {
            options,
            onActivate: () => activate(key),
            error: status.error,
            onRetry: status.onRetry,
            isLoading: active[key] === true && status.isLoading,
          },
        ];
      }),
    ),
  );
}

export const productListOverride = defineListOverride<
  ProductTreeRow,
  ProductFilters,
  ProductListItem
>({
  use() {
    const queryClient = useQueryClient();
    useEntityMetadata("product");
    const filterOptions = useProductFilterOptions();
    const updateProductMutation = useUpdateMutation({
      mutationFn: entityMutationOptionsFactory("product", "update"),
      entity: "product",
    });
    const updateInventoryMutation = useUpdateMutation({
      mutationFn: entityMutationOptionsFactory("inventory", "update"),
      entity: "inventory",
    });
    const compactActions = useIsMobile();
    const createInventoryMutation = useCreateInventoryMutation();
    // Column memos key on these stable functions, never on the mutation
    // result objects: those change every render, and a column rebuild
    // remounts every cell (it swallowed row-checkbox clicks mid-hover).
    const updateProduct = updateProductMutation.mutateAsync;
    const updateInventory = updateInventoryMutation.mutateAsync;
    const createInventory = createInventoryMutation.mutateAsync;
    const nameEditable = useNameEditable<ProductTreeRow>(updateProduct);

    // The dialog tracks an id and derives the product from live list data, so
    // post-save invalidation refreshes the open dialog too.
    const [quickEditProductId, setQuickEditProductId] = useState<string | null>(
      null,
    );

    const overrides = useMemo(
      () =>
        createCubbyColumnCollection<ProductTreeRow>((add) => {
          add(
            columnHelper.accessor(
              (row) => fieldValueOf(row.fields.primaryGtin),
              {
                id: "primaryGtin",
                header: "Barcode / ISBN",
                meta: {
                  className: "w-24",
                  mono: true,
                  code: true,
                },
                cell: (info) => {
                  const value = info.getValue();
                  return (
                    <EditableCell
                      value={value}
                      onSave={async (newValue) => {
                        await updateProduct({
                          id: info.row.original.id,
                          data: { barcode: newValue },
                        });
                      }}
                      config={{ type: "text" }}
                      trigger="pencil"
                      renderValue={(current) =>
                        current ? <ProductGtin gtin={current} /> : <NoneValue />
                      }
                    />
                  );
                },
              },
            ),
          );
          add(
            createUsdaLinkColumn(columnHelper, "fdc_id", {
              className: "w-32",
              editable: {
                onSave: async (newValue, product) => {
                  await updateProduct({
                    id: product.id,
                    data: { fdc_id: newValue ? Number(newValue) : null },
                  });
                },
              },
            }),
          );
          // Editable, and tri-state on purpose: `null` is the undecided
          // backlog the "Not on a shelf" saved view filters on, so this cell
          // is where that view gets worked. It shows the effective decision
          // (the product's own, else its category's — ADR 0013) and edits the
          // product's own.
          add(
            createBooleanColumn(columnHelper, "stockTracked", {
              header: "Stock tracking",
              className: "w-28",
              placeholder: "Filter stock tracking...",
              trueFalseOptions: STOCK_TRACKED_OPTIONS,
              undecided: { label: "Undecided" },
              // The header control stays the manifest's presence filter
              // (undecided vs reviewed), which backs the worklist view.
              filterConfig: null,
              editable: {
                onSave: async (stockTracked, product) => {
                  await updateProduct({
                    id: product.id,
                    data: { stockTracked },
                  });
                },
              },
            }),
          );
          add(
            columnHelper.accessor(
              (product) => fieldValueOf(product.fields.cost)?.amount,
              {
                id: "cost",
                header: () => "Cost",
                meta: {
                  numeric: true,
                  valueKind: "money",
                  widthKind: "money",
                  className: "w-32 pe-3 whitespace-nowrap",
                },
                footer: (info) => {
                  const total =
                    info.table.options.meta?.serverTotals?.sums?.price;
                  return total !== undefined ? (
                    <span
                      className="tabular-nums"
                      title="Item prices only; service averages are excluded."
                    >
                      {formatCurrency(total, 2, { fixedCents: true })}
                    </span>
                  ) : null;
                },
                cell: (info) => {
                  const product = info.row.original;
                  const price = product.fields.price;
                  if (price.current.controls.kind === "readonly")
                    return <ProductCostValue envelope={product.fields.cost} />;
                  return (
                    <EditableCell
                      value={
                        price.current.assignment?.kind === "value"
                          ? price.current.assignment.value
                          : null
                      }
                      onSave={async (price) => {
                        await updateProduct({
                          id: product.id,
                          data: { price },
                        });
                      }}
                      config={{
                        type: "currency",
                        clearable: { label: FIELD_RESET_LABEL },
                      }}
                      renderValue={() => (
                        <ProductCostValue envelope={product.fields.cost} />
                      )}
                    />
                  );
                },
              },
            ),
          );
        }),
      [updateProduct],
    );

    const compose = useCallback(
      (declared: CubbyColumnCollection<ProductTreeRow>) =>
        createCubbyColumnCollection<ProductTreeRow>((add) => {
          const { place, rest } = interleaveDeclared(declared, add);
          // Only the relation and inventory-entry columns sit outside the
          // field model; they interleave among the declared columns, whose
          // order this keeps.
          place("categoryId");
          add(
            createSingleEntityInlineLinkColumn(
              queryClient,
              columnHelper,
              "ingredient",
              "ingredient",
              {
                header: "Ingredient",
                columnGroup: "Food",
                className: "w-32",
                enableSorting: true,
                provenance: relationshipFieldProvenance(
                  queryClient,
                  "product",
                  "ingredient",
                  "reference",
                ),
                editable: {
                  onSave: async (newIngredientId, product) => {
                    await updateProduct({
                      id: product.id,
                      data: { ingredientId: newIngredientId },
                    });
                  },
                  clearable: true,
                },
              },
            ),
          );
          place("categoryFeature");
          place("brandName");
          place("primaryGtin");
          place("fdc_id");
          place("model");
          place("notes");
          place("modelPresence");
          place("upcPresence");
          place("notesPresence");
          place("stockTracked");
          place("dataQuality");
          place("dataGaps");
          place("externalIds");
          place("cost");
          place("price");
          place("unitPrice");
          add(
            columnHelper.display({
              id: "paidPrices",
              header: () => (
                <span className="flex items-center gap-1.5">
                  <AttributeIcon name="money" />
                  <span>Paid / unit</span> <PriceComparison />
                </span>
              ),
              size: compactActions ? 156 : 192,
              minSize: compactActions ? 144 : 166,
              meta: attachCubbyColumnMeta({
                numeric: true,
                provenance: relationshipFieldProvenance(
                  queryClient,
                  "product",
                  "expenses",
                ),
              }),
              cell: ({ row }) => <PaidPriceCell id={row.original.id} />,
            }),
          );
          place("expenseTotal");
          place("servingAsLocations");
          place("componentCount");
          place("ledgerExpectedQuantity");
          place("quantityVariance");
          place("purchaseDate");
          place("food");
          add(
            createInventoryEntriesColumn(
              columnHelper,
              "inventoryEntry",
              "location",
              (e: ProductListItem["inventoryEntry"][number]) => e.location,
              {
                id: "location",
                columnGroup: "Stock",
                className: "min-w-48 w-56 max-w-72",
                context: (product) => fieldValueOf(product.fields.stockStatus),
                explanation: {
                  entity: "product",
                  field: "stockStatus",
                  label: "Locations",
                },
                enableSorting: true,
                provenance: relationshipFieldProvenance(
                  queryClient,
                  "product",
                  "inventory",
                ),
                onQuickEdit: (product) => setQuickEditProductId(product.id),
                inlineEdit: {
                  SearchProvider: (props) => {
                    const { dialog, ...search } = useEntityListSource(
                      "location",
                      { scope: props.scope },
                    );
                    return (
                      <>
                        {dialog}
                        {props.children(search)}
                      </>
                    );
                  },
                  onMoveEntry: async (entry, locationId) => {
                    await updateInventory({
                      id: entry.id,
                      data: { locationId },
                    });
                  },
                  onCreateEntry: async (product, locationId) => {
                    await createInventory({
                      productId: product.id,
                      locationId,
                      amount: { value: 1, unit: "each" },
                    });
                  },
                },
              },
            ),
          );
          place("owners");
          place("tags");
          place("expenseCount");
          rest();
        }),
      [
        compactActions,
        createInventory,
        queryClient,
        updateInventory,
        updateProduct,
      ],
    );

    // Kits on the currently loaded pages, fetched for the whole page rather
    // than per expanded row: fetching on expand would deliver children AFTER
    // render, where `DesktopDataRow`'s memo (which compares `row.original`)
    // cannot see them. Nesting before rows are built sidesteps that.
    const [kitBatches, setKitBatches] = useState<string[][]>([]);
    const publishKitIds = useCallback(
      (ids: string[]) => {
        const cached = cachedKitBatches(queryClient);
        setKitBatches((current) => {
          const wanted = new Set(ids);
          const retained = current.filter((batch) =>
            batch.every((id) => wanted.has(id)),
          );
          const covered = new Set(retained.flat());
          // A route remount loses local batch state, not its operation cache.
          for (const batch of cached) {
            if (!batch.every((id) => wanted.has(id) && !covered.has(id)))
              continue;
            retained.push(batch);
            for (const id of batch) covered.add(id);
          }
          const added = ids.filter((id) => !covered.has(id));
          if (
            added.length === 0 &&
            retained.length === current.length &&
            retained.every((batch, index) => batch === current[index])
          )
            return current;
          // Growing an existing key drops its children while the replacement
          // query loads, unmounting open child editors. Keep admitted batches.
          return [...retained, ...chunk(added, ID_CHUNK_SIZE)];
        });
      },
      [queryClient],
    );
    const kitRows = useQueries({
      queries: kitBatches.map((parentProductIds) =>
        productOperations.kitComponentRows.queryOptions({ parentProductIds }),
      ),
      combine: combineKitRows,
    });
    const componentsByParent = useMemo(
      () => groupComponentsByParent(kitRows),
      [kitRows],
    );
    const tree = useMemo(
      () => ({
        nest: (
          rows: ProductListItem[],
          foldedMembers?: ReadonlyMap<
            string,
            LoadedFoldedMembers<ProductListItem>
          >,
        ) => buildProductTreeRows(rows, componentsByParent, foldedMembers),
        getSubRows: (row: ProductTreeRow) => row.subRows,
        getRowCanExpand: productTreeRowCanExpand,
        expandable: true,
        // `id` stays the real shortcode at both depths, so uniqueness lives
        // here — see `ProductTreeRow.rowKey`.
        rowKey: (row: ProductTreeRow) => row.rowKey,
        // Folded group headers, tree status rows, and kit components cannot be
        // bulk-selected or given per-record row menus; opened group members
        // behave as ordinary selectable/editable rows.
        rowIsEntity: (row: ProductTreeRow) =>
          !isKitComponentRow(row) &&
          !isFoldedGroupRow(row) &&
          !isProductTreeStatusRow(row),
      }),
      [componentsByParent],
    );

    const list = useMemo(
      () => ({
        deletable: true as const,
        filterOptions,
        nameClassName: "w-72",
        nameEditable,
        namePrefix: (row: ProductTreeRow) =>
          row.foldedMemberDiff ? (
            <span className="shrink-0 rounded-chip border border-border bg-muted/60 px-1.5 py-0.5 text-2xs font-medium text-foreground">
              {row.foldedMemberDiff}
            </span>
          ) : null,
        initialColumnVisibility: productInitialColumnVisibility(queryClient),
      }),
      [filterOptions, nameEditable, queryClient],
    );

    return {
      overrides,
      compose,
      tree,
      list,
      below: ({ data }) => {
        const quickEditProduct = quickEditProductId
          ? (data.find((p) => p.id === quickEditProductId) ?? null)
          : null;
        return quickEditProduct ? (
          <InventoryEntriesQuickEditDialog
            open
            onOpenChange={(open) => {
              if (!open) setQuickEditProductId(null);
            }}
            productName={quickEditProduct.name}
            entries={quickEditProduct.inventoryEntry}
          />
        ) : null;
      },
      wrap: (children, { data }) => (
        <ProductListHydration data={data} onKitIds={publishKitIds}>
          {children}
        </ProductListHydration>
      ),
    };
  },
});

/**
 * Publish a stable de-duplicated roster in loaded order. The query owner
 * reconciles membership without replacing batches on page appends.
 */
function ProductListHydration({
  data,
  onKitIds,
  children,
}: {
  data: ProductListItem[];
  onKitIds: (ids: string[]) => void;
  children: ReactNode;
}) {
  const kitIdsKey = useMemo(
    () =>
      uniq(
        data
          .filter(
            (product) => (fieldValueOf(product.fields.componentCount) ?? 0) > 0,
          )
          .map((product) => product.id),
      ).join(","),
    [data],
  );
  const stableKitIds = useMemo(
    () => (kitIdsKey ? kitIdsKey.split(",") : []),
    [kitIdsKey],
  );
  useEffect(() => onKitIds(stableKitIds), [onKitIds, stableKitIds]);
  const ids = useMemo(() => uniq(data.map((row) => row.id)), [data]);
  return (
    <PaidPriceSeries ids={ids} rows={data}>
      {children}
    </PaidPriceSeries>
  );
}
