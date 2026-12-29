import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { act, render, screen } from "@testing-library/react";
import { expect, it } from "vite-plus/test";

import { useTableState } from "./use-table-state";

it("composes queued column-filter updates and resets pagination", async () => {
  const root = createRootRoute({
    component: function FilteredList() {
      const state = useTableState({
        initialSort: "name",
        initialSortDesc: false,
        initialPagination: { pageIndex: 2, pageSize: 25 },
      });
      return (
        <>
          <output>
            {state.columnFilters.map(({ id }) => id).join(",") || "No filters"}
          </output>
          <output>Page {state.pagination.pageIndex + 1}</output>
          <button
            type="button"
            onClick={() => {
              state.setColumnFilters((current) => [
                ...current,
                { id: "name", value: "one" },
              ]);
              state.setColumnFilters((current) => [
                ...current,
                { id: "status", value: "two" },
              ]);
            }}
          >
            Apply filters
          </button>
        </>
      );
    },
  });
  const router = createRouter({
    routeTree: root,
    history: createMemoryHistory(),
  });
  render(<RouterProvider router={router} />);
  const apply = await screen.findByRole("button", { name: "Apply filters" });
  expect(screen.getByText("Page 3")).toBeInTheDocument();

  await act(async () => apply.click());

  expect(screen.getByText("name,status")).toBeInTheDocument();
  expect(screen.getByText("Page 1")).toBeInTheDocument();
});
