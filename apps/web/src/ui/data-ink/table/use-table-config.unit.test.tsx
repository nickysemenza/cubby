import { act, renderHook } from "@testing-library/react";
import { fromPartial } from "@total-typescript/shoehorn";
import { describe, expect, it, vi } from "vite-plus/test";

import type { TableStateReturn } from "~/entity/table/use-table-state";

import {
  createCubbyColumnCollection,
  createCubbyColumnHelper,
} from "./table-features";
import { useTableConfig } from "./use-table-config";

interface SyntheticRow {
  id: string;
  name: string;
  category: string;
  status: string;
}

const helper = createCubbyColumnHelper<SyntheticRow>();
const columns = createCubbyColumnCollection<SyntheticRow>((add) => {
  add(helper.accessor("name", { header: "Name" }));
  add(helper.accessor("category", { header: "Category" }));
  add(helper.accessor("status", { header: "Status" }));
});

const data: SyntheticRow[] = [
  { id: "1", name: "Synthetic A", category: "Hardware", status: "open" },
];

function makeTableState(): TableStateReturn {
  return fromPartial<TableStateReturn>({
    sorting: [],
    setSorting: vi.fn(),
    columnFilters: [],
    setColumnFilters: vi.fn(),
    pagination: { pageIndex: 0, pageSize: 25 },
    setPagination: vi.fn(),
  });
}

describe("useTableConfig columnVisibility", () => {
  it("does not pollute revealed with non-grouped columns so they still auto-hide when later grouped", () => {
    const tableState = makeTableState();
    const { result, rerender } = renderHook(
      ({ autoHiddenColumns }: { autoHiddenColumns?: readonly string[] }) =>
        useTableConfig({
          data,
          columns,
          tableState,
          autoHiddenColumns,
        }),
      {
        initialProps: {
          autoHiddenColumns: undefined as readonly string[] | undefined,
        },
      },
    );

    // Hide then re-show a normal (non-grouped) column.
    act(() => {
      result.current.setColumnVisibility((prev) => ({
        ...prev,
        status: false,
      }));
    });
    expect(result.current.state.columnVisibility.status).toBe(false);

    act(() => {
      result.current.setColumnVisibility((prev) => ({
        ...prev,
        status: true,
      }));
    });
    expect(result.current.state.columnVisibility.status).toBe(true);

    // Later grouping by `status` must still auto-hide it.
    rerender({ autoHiddenColumns: ["status"] });
    expect(result.current.state.columnVisibility.status).toBe(false);

    // Explicitly revealing a currently auto-hidden column keeps it visible.
    act(() => {
      result.current.setColumnVisibility((prev) => ({
        ...prev,
        status: true,
      }));
    });
    expect(result.current.state.columnVisibility.status).toBe(true);
  });

  it("applies rapid back-to-back functional visibility updates in the same tick without reading stale closure state", () => {
    const tableState = makeTableState();
    const { result } = renderHook(() =>
      useTableConfig({
        data,
        columns,
        tableState,
      }),
    );

    act(() => {
      result.current.setColumnVisibility((prev) => ({
        ...prev,
        category: false,
      }));
      // Read `prev.category` in the same tick before React re-renders.
      result.current.setColumnVisibility((prev) => ({
        ...prev,
        category: !(prev.category !== false),
        status: false,
      }));
    });

    expect(result.current.state.columnVisibility.category).toBe(true);
    expect(result.current.state.columnVisibility.status).toBe(false);
  });
});
