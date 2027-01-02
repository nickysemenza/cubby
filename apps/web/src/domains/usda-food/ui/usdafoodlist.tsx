import {
  buildFiltersFromManifest,
  filterGetterFromColumnFilters,
} from "@cubby/schemas/entity-definitions/list-filters";
import type { UsdaFoodListRow, USDAFoodSortField } from "@cubby/schemas/usda";
import { usdaListInput } from "@cubby/schemas/usda";
import { type DataType, dataTypeLabel } from "@cubby/schemas/usda-food";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { lazy, Suspense, useCallback, useEffect, useMemo } from "react";

import { EntityRouteLink } from "~/entity/components/entity-ref-link";
import { EntityShelf } from "~/entity/entity-list/entity-shelf";
import { ListDisplaySections } from "~/entity/entity-list/list-display-sections";
import {
  useEntityListCardDensity,
  useListSearch,
} from "~/entity/entity-list/list-search";
import { resolveListView } from "~/entity/entity-list/resolve-list-view";
import { getEntityFilters } from "~/entity/filter-manifest";
import { useEntityList } from "~/entity/hooks/use-entity-list";
import { useEntityMetadata } from "~/entity/metadata";
import { KEY_NUTRIENTS } from "~/entity/presentation/nutrients-summary";
import { adaptiveColumnPriority } from "~/entity/table/adaptive-column-priorities";
import { createEntityInlineLinkColumn } from "~/entity/table/column-helpers";
import { DataTableToolbar } from "~/entity/table/data-table-toolbar";
import { ListDisplaySectionsContext } from "~/entity/table/display-menu";
import { TableEmptyState } from "~/entity/table/entity-empty-states";
import { ListWorkbench } from "~/entity/table/list-workbench";
import type { ListQueryOptionsFn } from "~/entity/table/use-paginated-table-core";
import type { TableStateReturn } from "~/entity/table/use-table-state";
import { usdaFood } from "~/integrations/tanstack-query/generated/domains/usdaFood.gen";
import { USDA_KINDS } from "~/lib/conversion-coverage";
import { trimAmount } from "~/lib/nutrition-format";
import { servingBasisUnit } from "~/lib/unit-mapping-utils";
import { UsdaDataTypeDot } from "~/lib/usda-data-type";
import { nutrientCount } from "~/lib/usda-food-stats";
import {
  createCubbyColumnCollection,
  createCubbyColumnHelper,
} from "~/ui/data-ink/table/table-features";
import { Description } from "~/ui/primitives/description";
import { NoneValue } from "~/ui/primitives/none-value";
import { Skeleton } from "~/ui/primitives/skeleton";
import { LazyTooltip } from "~/ui/primitives/tooltip";
import { FloatingInspectorLayout } from "~/ui/surfaces/floating-inspector";
import { Stack } from "~/ui/surfaces/stack";

const UnitMappingDisplay = lazy(() =>
  import("~/domains/units/ui/unit-mapping-display").then((m) => ({
    default: m.UnitMappingDisplay,
  })),
);

type USDAListRow = UsdaFoodListRow & {
  id: string;
  name: string;
  description: string;
};

type USDAListFilters = {
  nameFilter?: string;
  dataTypeFilter?: DataType[];
  linkedProductsOnly?: boolean;
  foodsOnly: boolean;
};

const USDA_TABLE_STATE = { initialSort: "fdc_id" } as const;

interface USDAFoodListOperations {
  list: typeof usdaFood.list;
}

const productionOperations: USDAFoodListOperations = { list: usdaFood.list };

const buildUSDAFilters = (
  queryClient: QueryClient,
  tableState: TableStateReturn,
): USDAListFilters => {
  const declared = usdaListInput.shape.filters.parse(
    buildFiltersFromManifest(
      getEntityFilters(queryClient, "usda-food"),
      filterGetterFromColumnFilters(tableState.columnFilters),
    ),
  );
  return {
    ...declared,
    dataTypeFilter:
      declared.dataTypeFilter === undefined
        ? undefined
        : [declared.dataTypeFilter].flat(),
    foodsOnly: declared.foodsOnly ?? true,
  };
};

const USDA_SORT_FIELDS = new Map<string, USDAFoodSortField>([
  ["fdc_id", "fdc_id"],
  ["description", "description"],
  ["foodInfo-data_type", "data_type"],
  ["linkedProducts", "linkedProducts"],
]);

const withUSDAListIdentity = <
  TFood extends { fdc_id: number; foodInfo: { description: string } },
>(
  food: TFood,
): TFood & { id: string; name: string; description: string } => ({
  ...food,
  id: String(food.fdc_id),
  name: food.foodInfo.description,
  description: food.foodInfo.description,
});

export function USDAFoodList({
  operations = productionOperations,
}: {
  operations?: USDAFoodListOperations;
}) {
  const { search } = useListSearch();
  const { view } = resolveListView(useQueryClient(), "usda-food", search);
  const { density } = useEntityListCardDensity();
  const tableView = view === "table" && density !== "contact-sheet";
  const queryClient = useQueryClient();
  useEntityMetadata("usda-food");
  const buildFilters = useCallback(
    (state: TableStateReturn) => buildUSDAFilters(queryClient, state),
    [queryClient],
  );
  const queryOptions = useCallback<
    ListQueryOptionsFn<USDAListFilters, USDAListRow>
  >(
    (params) => {
      const searching = Boolean(params.filters.nameFilter);
      const requestedSorts = params.sort ?? [];
      const listParams = {
        filters: params.filters,
        pagination: params.pagination,
        sort: requestedSorts,
      };
      const input = operations.list.definition.input.parse({
        ...listParams,
        sort: searching
          ? [{ orderBy: "relevance", direction: "asc" }]
          : requestedSorts.map((sort) => ({
              ...sort,
              orderBy: USDA_SORT_FIELDS.get(sort.orderBy) ?? "fdc_id",
            })),
      });
      const policy = operations.list.policy(input);
      return {
        queryKey: operations.list.queryKey(input),
        meta: policy.meta,
        execute: async (signal, skipEarlyRead) => {
          const page = await operations.list.call(input, {
            signal,
            ...(skipEarlyRead ? { skipEarlyRead: true } : {}),
          });
          return {
            ...page,
            items: page.items.map(withUSDAListIdentity),
          };
        },
      };
    },
    [operations.list],
  );
  const columnHelper = useMemo(
    () => createCubbyColumnHelper<USDAListRow>(),
    [],
  );

  const columns = useMemo(
    () =>
      createCubbyColumnCollection<USDAListRow>((add) => {
        add(
          columnHelper.accessor("fdc_id", {
            header: "FDC ID",
            meta: {
              className: "w-32 max-w-32",
            },
            cell: (info) => (
              <EntityRouteLink
                tone="mono"
                to="/usda/$id"
                params={{ id: String(info.getValue()) }}
              >
                {info.getValue()}
              </EntityRouteLink>
            ),
          }),
        );
        add(
          columnHelper.accessor((row) => row.foodInfo.data_type, {
            meta: {
              className: "w-32 max-w-32",
            },
            id: "foodInfo-data_type",
            enableSorting: true,
            header: "Type",
            cell: (info) => {
              const type = info.getValue();
              return (
                <span className="inline-flex items-center gap-2">
                  <UsdaDataTypeDot dataType={type} />
                  {dataTypeLabel(type)}
                </span>
              );
            },
          }),
        );
        add(
          columnHelper.accessor((row) => row.brandedFoodInfo?.brand_owner, {
            id: "brandOwner",
            header: "Brand",
            meta: {
              className: "w-48 max-w-48",
            },
            cell: (info) => {
              const owner = info.getValue();
              if (!owner) return <NoneValue />;
              return (
                <LazyTooltip content={owner}>
                  <span
                    // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- Tooltip reveals full truncated brand name to keyboard users.
                    tabIndex={0}
                    title={owner}
                    className="block truncate rounded-chip outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    {owner}
                  </span>
                </LazyTooltip>
              );
            },
          }),
        );
        add(
          columnHelper.accessor(
            (row) => row.brandedFoodInfo?.branded_food_category,
            {
              id: "brandCategory",
              header: "Category",
              meta: { className: "w-48 max-w-48" },
              cell: (info) => {
                const category = info.getValue();
                if (!category) return <NoneValue />;
                return (
                  <LazyTooltip content={category}>
                    <Description
                      as="span"
                      size="xs"
                      tabIndex={0}
                      title={category}
                      className="block truncate rounded-chip outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      {category}
                    </Description>
                  </LazyTooltip>
                );
              },
            },
          ),
        );
        add(
          columnHelper.accessor((row) => row.brandedFoodInfo?.gtin_upc, {
            id: "gtinUpc",
            header: "UPC",
            meta: {
              className: "w-36 max-w-36",
            },
            cell: (info) => {
              const upc = info.getValue();
              if (!upc) return <NoneValue />;
              return (
                <EntityRouteLink
                  to="/usda/upc/$code"
                  params={{ code: upc }}
                  tone="mono"
                >
                  {upc}
                </EntityRouteLink>
              );
            },
          }),
        );
        add(
          columnHelper.accessor("nutritionInfo", {
            header: "Nutrition",
            meta: {
              className: "w-80 min-w-0",
            },
            cell: (info) => {
              const nutrients = info.getValue().nutrientsPer100;
              const total = nutrientCount(nutrients);
              if (total === 0) return <NoneValue />;
              const basis =
                servingBasisUnit(info.row.original) === "ml"
                  ? "100 mL"
                  : "100 g";
              const values = KEY_NUTRIENTS.flatMap(({ code, label, unit }) => {
                const value = nutrients[code];
                if (value == null) return [];
                const amount = `${trimAmount(value)} ${unit}`;
                return [unit === "kcal" ? amount : `${label} ${amount}`];
              });
              const extraCount = Math.max(0, values.length - 3);
              const tooltipText = `Per ${basis}: ${values.join(", ")} (${total} nutrients total)`;
              return (
                <LazyTooltip content={tooltipText}>
                  <Description
                    as="span"
                    size="xs"
                    tabIndex={0}
                    className="block truncate rounded-chip tabular-nums outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    {values.length
                      ? `${basis} · ${values.slice(0, 3).join(" · ")}${extraCount > 0 ? ` · +${extraCount} more` : ""}`
                      : `${total} nutrients`}
                  </Description>
                </LazyTooltip>
              );
            },
          }),
        );
        add(
          columnHelper.accessor("inferredUnitMappings", {
            header: "Unit Mappings",
            meta: { className: "min-w-0 w-32" },
            cell: (info) => {
              const inferredUnitMappings = info.getValue();
              if (inferredUnitMappings.length === 0) return <NoneValue />;

              return (
                <div className="w-full">
                  <Suspense fallback={<Skeleton className="h-5 w-20" />}>
                    <UnitMappingDisplay
                      mappings={inferredUnitMappings}
                      title=""
                      compact
                      showTier
                      kinds={USDA_KINDS}
                    />
                  </Suspense>
                </div>
              );
            },
          }),
        );
        add(
          createEntityInlineLinkColumn(
            columnHelper,
            "linkedProducts",
            "product",
            {
              header: "Linked Products",
              className: "w-48 max-w-48",
              enableSorting: true,
            },
          ),
        );
      }),
    [columnHelper],
  );

  const { workbench, inspection } = useEntityList<USDAListRow, USDAListFilters>(
    {
      entity: "usda-food",
      preview: { idField: "fdc_id", responsiveInspector: true },
      queryOptions,
      buildFilters,
      columns,
      columnPriority: adaptiveColumnPriority("usda-food"),
      tableStateOptions: USDA_TABLE_STATE,
    },
  );
  const {
    inspectRow,
    onRowClick,
    onRowHover,
    onRowHoverEnd,
    PreviewSheet,
    floatingInspector,
    closePreview,
    preview,
    inspectorToggle,
  } = inspection;
  const inspector = {
    content: floatingInspector,
    title: preview?.name ?? "USDA food inspector",
    onClose: closePreview,
  };

  useEffect(() => {
    if (
      !tableView &&
      Object.keys(workbench.table.atoms.rowSelection?.get() ?? {}).length > 0
    )
      workbench.table.resetRowSelection();
  }, [tableView, workbench.table]);

  return (
    <ListDisplaySectionsContext
      value={<ListDisplaySections entity="usda-food" />}
    >
      {tableView ? (
        <ListWorkbench
          model={workbench}
          ariaLabel="USDA Foods Table"
          onRowClick={onRowClick}
          onRowHover={onRowHover}
          onRowHoverEnd={onRowHoverEnd}
          currentRowId={preview?.rowKey ?? preview?.id}
          inspector={inspector}
          inspectorToggle={inspectorToggle}
        />
      ) : (
        <Stack gap="sm">
          <DataTableToolbar
            table={workbench.table}
            entity="usda-food"
            portalWorkbenchUtilities
          />
          {inspectorToggle}
          <FloatingInspectorLayout
            panel={inspector.content}
            title={inspector.title}
            onClose={inspector.onClose}
            className="pe-(--floating-inspector-inset)"
          >
            <div className="min-w-0">
              <EntityShelf
                emptyState={
                  <TableEmptyState entity="usda-food" table={workbench.table} />
                }
                entity="usda-food"
                items={workbench.table
                  .getRowModel()
                  .rows.map((row) => row.original)}
                compact={density === "compact"}
                contactSheet={density === "contact-sheet"}
                isLoading={workbench.isLoading}
                error={workbench.error}
                infiniteScroll={workbench.infiniteScroll}
                onRetry={() => void workbench.refreshControls.onRefresh()}
                onInspect={(record) => inspectRow({ original: record })}
                onRowHover={(record) => onRowHover({ original: record })}
                onRowHoverEnd={(record) => onRowHoverEnd({ original: record })}
                currentRowId={preview?.id}
              />
            </div>
          </FloatingInspectorLayout>
        </Stack>
      )}
      <PreviewSheet />
    </ListDisplaySectionsContext>
  );
}
