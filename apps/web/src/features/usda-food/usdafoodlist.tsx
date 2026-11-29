import type { UsdaFoodListRow, USDAFoodSortField } from "@cubby/schemas/usda";
import { usdaListInput } from "@cubby/schemas/usda";
import { type DataType, dataTypeLabel } from "@cubby/usda";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo } from "react";

import { EntityRouteLink } from "~/entity/components/entity-ref-link";
import { EntityShelf } from "~/entity/entity-list/entity-shelf";
import {
  useEntityListCardDensity,
  useListSearch,
} from "~/entity/entity-list/generic-entity-list";
import { ListDisplaySections } from "~/entity/entity-list/list-display-sections";
import { resolveListView } from "~/entity/entity-list/resolve-list-view";
import { getEntityFilters } from "~/entity/filter-manifest";
import {
  buildFiltersFromManifest,
  filterGetterFromColumnFilters,
} from "~/entity/filters";
import { useEntityList } from "~/entity/hooks/use-entity-list";
import { useEntityMetadata } from "~/entity/metadata";
import { DataTableToolbar } from "~/entity/table/data-table-toolbar";
import { ListDisplaySectionsContext } from "~/entity/table/display-menu";
import { TableEmptyState } from "~/entity/table/entity-empty-states";
import { ListWorkbench } from "~/entity/table/list-workbench";
import { usdaFood } from "~/integrations/tanstack-query/generated/domains/usdaFood.gen";
import { USDA_KINDS } from "~/lib/conversion-coverage";
import { UsdaDataTypeDot } from "~/lib/usda-data-type";
import { nutrientCount } from "~/lib/usda-food-stats";
import {
  createCubbyColumnCollection,
  createCubbyColumnHelper,
} from "~/ui/data-table/table-features";
import { Row } from "~/ui/layout/row";
import { Stack } from "~/ui/layout/stack";
import { Description } from "~/ui/text/description";
import { NoneValue } from "~/ui/text/none-value";

import { CoreNutrientCoverage } from "../../entity/presentation/core-nutrient-coverage";
import { createEntityInlineLinkColumn } from "../../entity/table/column-helpers";
import type { ListQueryOptionsFn } from "../../entity/table/use-paginated-table-core";
import type { TableStateReturn } from "../../entity/table/use-table-state";
import { UnitMappingDisplay } from "../units/unit-mapping-display";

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

export interface USDAFoodListOperations {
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

export const withUSDAListIdentity = <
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
        execute: async (signal, consistency) => {
          const page = await operations.list.call(input, {
            signal,
            consistency,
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
              mobile: { slot: "trailing", priority: 20 },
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
          columnHelper.accessor("foodInfo.data_type", {
            meta: {
              className: "w-32 max-w-32",
              mobile: { slot: "subtitle", priority: 10 },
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
              mobile: { slot: "meta", priority: 20 },
            },
            cell: (info) => {
              const owner = info.getValue();
              if (!owner) return <NoneValue />;
              return <span className="block truncate">{owner}</span>;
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
                  <Description as="span" size="xs" className="block truncate">
                    {category}
                  </Description>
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
              mobile: { slot: "meta", priority: 25 },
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
              className: "w-56",
              mobile: { slot: "meta", priority: 30 },
            },
            cell: (info) => {
              const nutritionInfo = info.getValue();
              const total = nutrientCount(nutritionInfo.nutrientsPer100);
              if (total === 0) return <NoneValue />;
              return (
                <Row align="center" gap="sm">
                  <CoreNutrientCoverage
                    nutrients={nutritionInfo.nutrientsPer100}
                  />
                  <Description
                    as="span"
                    size="2xs"
                    className="whitespace-nowrap"
                    title={`${total} nutrients total`}
                  >
                    {total} total
                  </Description>
                </Row>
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
                  <UnitMappingDisplay
                    mappings={inferredUnitMappings}
                    title=""
                    compact
                    showTier
                    kinds={USDA_KINDS}
                  />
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
              mobile: { slot: "meta", priority: 40, interactive: true },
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
      tableStateOptions: USDA_TABLE_STATE,
    },
  );
  const {
    inspectRow,
    onRowClick,
    onRowHover,
    onRowHoverEnd,
    PreviewSheet,
    dockedInspector,
    preview,
    inspectorToggle,
  } = inspection;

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
          desktopInspector={dockedInspector}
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
          <div
            className={
              dockedInspector
                ? "grid min-w-0 grid-cols-[minmax(0,1fr)_var(--side-panel-width)]"
                : "min-w-0"
            }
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
            {dockedInspector && (
              <aside className="max-h-[calc(100vh-10rem)] overflow-y-auto border-l border-[var(--border)]">
                {dockedInspector}
              </aside>
            )}
          </div>
        </Stack>
      )}
      <PreviewSheet />
    </ListDisplaySectionsContext>
  );
}
