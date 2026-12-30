import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { fromPartial } from "@total-typescript/shoehorn";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type { ListQueryResponse } from "../table/use-paginated-table-core";
import type { TableStateReturn } from "../table/use-table-state";
import { useInfiniteTableList } from "./use-infinite-table-list";

interface TestRow {
  id: string;
}

interface TestFilters {
  scope: string;
}

const tableState = fromPartial<TableStateReturn>({
  pagination: { pageIndex: 0, pageSize: 1 },
  getSorts: () => [{ orderBy: "name", direction: "asc" as const }],
});

const page = (
  id: string,
  pageIndex: number,
  totalCount: number,
): ListQueryResponse<TestRow> => ({
  items: [{ id }],
  meta: {
    pageIndex,
    pageSize: 1,
    totalCount,
    hasNextPage: pageIndex + 1 < totalCount,
  },
});

const clients: QueryClient[] = [];
const createWrapper = () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  clients.push(client);
  return function Wrapper({ children }: { children: ReactNode }) {
    return (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
  };
};

afterEach(() => {
  for (const client of clients.splice(0)) client.clear();
});

describe("useInfiniteTableList", () => {
  it("loads complete rows and totals with one page request", async () => {
    const gate = Promise.withResolvers<ListQueryResponse<TestRow>>();
    const execute = vi.fn(() => gate.promise);
    const { result } = renderHook(
      () =>
        useInfiniteTableList({
          queryOptions: () => ({ queryKey: ["complete-page"], execute }),
          buildFilters: () => ({}),
          tableState,
        }),
      { wrapper: createWrapper() },
    );
    expect(result.current.isLoading).toBe(true);
    expect(result.current.data).toEqual([]);
    await act(async () =>
      gate.resolve({
        ...page("first", 0, 1),
        meta: {
          pageIndex: 0,
          pageSize: 1,
          totalCount: 1,
          hasNextPage: false,
          sums: { count: 3 },
          totalLabels: { count: "3 records" },
        },
      }),
    );
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(result.current.data).toEqual([{ id: "first" }]);
    expect(result.current.sums).toEqual({ count: 3 });
    expect(result.current.totalLabels).toEqual({ count: "3 records" });
    expect(execute).toHaveBeenCalledOnce();
  });

  it("coalesces overlapping next-page requests without a population count", async () => {
    const calls = new Map<number, number>();
    const queryOptions = vi.fn(
      ({ pagination }: { pagination: { pageIndex: number } }) => ({
        queryKey: ["table-list", "same", pagination.pageIndex],
        execute: async () => {
          calls.set(
            pagination.pageIndex,
            (calls.get(pagination.pageIndex) ?? 0) + 1,
          );
          return {
            items: [{ id: `row-${pagination.pageIndex}` }],
            meta: {
              pageIndex: pagination.pageIndex,
              pageSize: 1,
              hasNextPage: pagination.pageIndex < 2,
            },
          };
        },
      }),
    );

    const { result } = renderHook(
      () =>
        useInfiniteTableList<TestFilters, TestRow>({
          queryOptions,
          buildFilters: () => ({ scope: "same" }),
          tableState,
        }),
      { wrapper: createWrapper() },
    );

    await waitFor(() => expect(result.current.data).toEqual([{ id: "row-0" }]));
    expect(result.current.totalCount).toBeUndefined();
    act(() => {
      result.current.infiniteScroll.fetchNextPage();
      result.current.infiniteScroll.fetchNextPage();
    });

    await waitFor(() =>
      expect(result.current.data).toEqual([{ id: "row-0" }, { id: "row-1" }]),
    );
    expect(calls.get(1)).toBe(1);
    act(() => {
      result.current.infiniteScroll.fetchNextPage();
    });
    await waitFor(() => expect(result.current.data).toHaveLength(3));
    expect(result.current.infiniteScroll.hasNextPage).toBe(false);
    expect(result.current.totalCount).toBeUndefined();
  });

  it("withholds previous-scope rows and totals until the new first page arrives", async () => {
    const nextFirstPage = Promise.withResolvers<ListQueryResponse<TestRow>>();
    const widerPage = Promise.withResolvers<ListQueryResponse<TestRow>>();
    const requested: string[] = [];
    const queryOptions = ({
      filters,
      pagination,
    }: {
      filters: TestFilters;
      pagination: { pageIndex: number };
    }) => ({
      queryKey: ["table-transition", filters.scope, pagination.pageIndex],
      execute: async () => {
        requested.push(`${filters.scope}:${pagination.pageIndex}`);
        if (filters.scope === "new" && pagination.pageIndex === 0) {
          return nextFirstPage.promise;
        }
        if (filters.scope === "wide") return widerPage.promise;
        const result = page(
          `${filters.scope}-${pagination.pageIndex}`,
          pagination.pageIndex,
          2,
        );
        result.meta.sums = { cost: 999 };
        result.selectedFields = ["id"];
        return result;
      },
    });

    const { result, rerender } = renderHook(
      ({ scope }) =>
        useInfiniteTableList<TestFilters, TestRow>({
          queryOptions,
          buildFilters: () => ({ scope }),
          tableState,
        }),
      { initialProps: { scope: "old" }, wrapper: createWrapper() },
    );

    await waitFor(() => expect(result.current.data).toEqual([{ id: "old-0" }]));
    rerender({ scope: "new" });

    await waitFor(() => expect(result.current.isLoading).toBe(true));
    expect(result.current.infiniteScroll.isTransitioning).toBe(true);
    expect(result.current.data).toEqual([]);
    expect(result.current.sums).toBeUndefined();
    expect(result.current.infiniteScroll.hasNextPage).toBe(false);
    act(() => result.current.infiniteScroll.fetchNextPage());
    expect(requested).not.toContain("new:1");

    act(() =>
      nextFirstPage.resolve({
        ...page("new-0", 0, 2),
        selectedFields: ["id"],
        meta: {
          pageIndex: 0,
          pageSize: 1,
          totalCount: 2,
          hasNextPage: true,
          sums: { cost: -10 },
        },
      }),
    );
    await waitFor(() => {
      expect(result.current.infiniteScroll.isTransitioning).toBe(false);
      expect(result.current.data).toEqual([{ id: "new-0" }]);
      expect(result.current.sums).toEqual({ cost: -10 });
    });
    rerender({ scope: "wide" });
    await waitFor(() => expect(result.current.isLoading).toBe(true));
    expect(result.current.infiniteScroll.isTransitioning).toBe(true);
    expect(result.current.data).toEqual([]);
    act(() =>
      widerPage.resolve({
        ...page("wide-0", 0, 1),
        selectedFields: ["id", "food"],
      }),
    );
    await waitFor(() =>
      expect(result.current.data).toEqual([{ id: "wide-0" }]),
    );
  });

  it("shows a new query's old rows, then its lead rows, then its page", async () => {
    const gates = new Map<
      string,
      PromiseWithResolvers<ListQueryResponse<TestRow>>
    >();
    const plan =
      (read: "whole" | "lead") =>
      ({ filters, groupBy }: { filters: TestFilters; groupBy?: unknown }) => {
        const gate = Promise.withResolvers<ListQueryResponse<TestRow>>();
        const name = `${read}:${filters.scope}`;
        return {
          queryKey: [
            "operation",
            "entity.list",
            { entity: "product", input: { filters, groupBy, fields: [read] } },
          ],
          execute: () => {
            gates.set(name, gate);
            return gate.promise;
          },
        };
      };
    const queryOptions = plan("whole");
    const leadQueryOptions = plan("lead");
    const answer = async (name: string, id: string) => {
      await waitFor(() => expect(gates.has(name)).toBe(true));
      await act(async () => {
        const answered = page(id, 0, 2);
        answered.meta.sums = { cost: 5 };
        gates.get(name)!.resolve(answered);
      });
    };
    const { result, rerender } = renderHook(
      ({ scope, groupBy }: { scope: string; groupBy?: { key: string }[] }) =>
        useInfiniteTableList<TestFilters, TestRow>({
          queryOptions,
          leadQueryOptions,
          buildFilters: () => ({ scope }),
          tableState,
          groupBy,
        }),
      {
        initialProps: { scope: "old" } as {
          scope: string;
          groupBy?: { key: string }[];
        },
        wrapper: createWrapper(),
      },
    );
    await answer("whole:old", "old");
    await waitFor(() =>
      expect(result.current).toMatchObject({
        rowsPhase: "current",
        data: [{ id: "old" }],
        isLoading: false,
      }),
    );

    rerender({ scope: "new" });
    // Old rows are only a picture: nothing counts, pages or acts on them.
    expect(result.current).toMatchObject({
      rowsPhase: "previous",
      data: [{ id: "old" }],
      isLoading: true,
      pages: undefined,
      totalCount: undefined,
      sums: undefined,
      infiniteScroll: { isTransitioning: true, hasNextPage: false },
    });

    await answer("lead:new", "new");
    await waitFor(() =>
      expect(result.current).toMatchObject({
        rowsPhase: "lead",
        data: [{ id: "new" }],
        isLoading: true,
        sums: undefined,
        infiniteScroll: { isTransitioning: true, hasNextPage: false },
      }),
    );

    await answer("whole:new", "new");
    await waitFor(() =>
      expect(result.current).toMatchObject({
        rowsPhase: "current",
        isLoading: false,
        sums: { cost: 5 },
        infiniteScroll: { isTransitioning: false, hasNextPage: true },
      }),
    );

    // A grouped page reads its rows differently, so it starts empty.
    rerender({ scope: "new", groupBy: [{ key: "phase" }] });
    expect(result.current).toMatchObject({ rowsPhase: "current", data: [] });
  });

  it("requests totals only on page 0, keeps them across later pages, and refreshes them on reload", async () => {
    let generation = 0;
    const requests: Array<{
      pageIndex: number;
      includeTotals: boolean | undefined;
    }> = [];
    const queryOptions = vi.fn(
      ({
        pagination,
        includeTotals,
      }: {
        filters: TestFilters;
        pagination: { pageIndex: number };
        includeTotals?: boolean;
      }) => ({
        queryKey: ["table-totals", pagination.pageIndex, includeTotals],
        execute: async () => {
          requests.push({ pageIndex: pagination.pageIndex, includeTotals });
          if (pagination.pageIndex === 0) {
            generation += 1;
            return {
              ...page(`row-0-v${generation}`, 0, 2),
              meta: {
                pageIndex: 0,
                pageSize: 1,
                totalCount: 2,
                hasNextPage: true,
                sums: { spend: generation * 100 },
                totalLabels: { spend: `$${generation * 100}` },
              },
            };
          }
          // Page 1 omits totals because includeTotals is false.
          return page(`row-1-v${generation}`, 1, 2);
        },
      }),
    );

    const { result } = renderHook(
      () =>
        useInfiniteTableList<TestFilters, TestRow>({
          queryOptions,
          buildFilters: () => ({ scope: "same" }),
          tableState,
        }),
      { wrapper: createWrapper() },
    );

    await waitFor(() =>
      expect(result.current.data).toEqual([{ id: "row-0-v1" }]),
    );
    expect(result.current.sums).toEqual({ spend: 100 });
    expect(result.current.totalLabels).toEqual({ spend: "$100" });
    expect(requests).toEqual([{ pageIndex: 0, includeTotals: true }]);

    act(() => result.current.infiniteScroll.fetchNextPage());
    await waitFor(() =>
      expect(result.current.data).toEqual([
        { id: "row-0-v1" },
        { id: "row-1-v1" },
      ]),
    );
    expect(requests).toEqual([
      { pageIndex: 0, includeTotals: true },
      { pageIndex: 1, includeTotals: false },
    ]);
    // Scrolling to page 2 preserves page 0 totals instead of blanking the footer.
    expect(result.current.sums).toEqual({ spend: 100 });
    expect(result.current.totalLabels).toEqual({ spend: "$100" });

    await act(async () => {
      await result.current.refreshControls.onRefresh();
    });
    await waitFor(() => expect(result.current.sums).toEqual({ spend: 200 }));
    expect(result.current.totalLabels).toEqual({ spend: "$200" });
    expect(requests.slice(-2)).toEqual([
      { pageIndex: 0, includeTotals: true },
      { pageIndex: 1, includeTotals: false },
    ]);
  });
});
