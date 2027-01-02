import type { NutrientSummary, NutritionInfo } from "@cubby/schemas/usda-food";
import { useMemo } from "react";

import RTable from "~/entity/table/table";
import { useTableColumnLayout } from "~/ui/data-ink/table/column-layout";
import {
  createCubbyColumnCollection,
  createCubbyColumnHelper,
  useCubbyTable,
} from "~/ui/data-ink/table/table-features";
import { LazyTooltip } from "~/ui/primitives/tooltip";

const columnHelper = createCubbyColumnHelper<NutrientSummary>();

export const NutritionInfoTable: React.FC<{
  n: NutritionInfo;
}> = ({ n }) => {
  const { nutrientSummary } = n;

  const columns = useMemo(
    () =>
      createCubbyColumnCollection<NutrientSummary>((add) => {
        add(
          columnHelper.accessor("name", {
            header: "Nutrient",
            enableSorting: false,
            size: 200,
            minSize: 100,
            maxSize: 300,
            meta: { className: "min-w-24 max-w-52 truncate" },
            cell: (info) => {
              const name = info.getValue();
              return (
                <LazyTooltip content={name}>
                  <span
                    // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- Tooltip reveals full truncated nutrient name to keyboard users.
                    tabIndex={0}
                    title={name}
                    className="block truncate rounded-chip outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    {name}
                  </span>
                </LazyTooltip>
              );
            },
          }),
        );
        add(
          columnHelper.accessor("amount", {
            header: "Amount",
            enableSorting: false,
            size: 96,
            minSize: 60,
            meta: { numeric: true, className: "min-w-16" },
            cell: (info) => (
              <span className="font-mono tabular-nums">{info.getValue()}</span>
            ),
          }),
        );
        add(
          columnHelper.accessor("unit", {
            header: "Unit",
            enableSorting: false,
            size: 64,
            minSize: 40,
            meta: { className: "min-w-10" },
          }),
        );
      }),
    [],
  );

  const { columns: tableColumns, defaultLayout } = useTableColumnLayout({
    columns,
  });
  const table = useCubbyTable({
    data: nutrientSummary,
    columns: tableColumns,
    meta: { defaultLayout },
    enableSorting: false,
    enableFilters: false,
    getRowId: (row) => `${row.name}-${row.unit}`,
    initialState: {
      columnOrder: defaultLayout.columnOrder,
      columnPinning: defaultLayout.columnPinning,
      columnVisibility: defaultLayout.columnVisibility,
      pagination: {
        pageSize: 10,
        pageIndex: 0,
      },
    },
  });

  if (nutrientSummary.length === 0) {
    return null;
  }

  return (
    <div className="text-xs">
      <RTable table={table} embedded withoutImages="Rows are nutrients." />
    </div>
  );
};
