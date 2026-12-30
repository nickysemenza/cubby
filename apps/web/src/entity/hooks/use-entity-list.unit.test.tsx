import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vite-plus/test";

import { createEditorBrowserTestHarness as createBrowserTestHarness } from "#web/tests/editor-metadata.fixtures.ts";
import { installFeatures } from "~/domains/registry";
import { preloadEntityActions } from "~/entity/actions/entity-actions";
import { reportAdaptiveLayout } from "~/ui/data-ink/table/adaptive-layout";
import type { BulkActionsConfig } from "~/ui/data-ink/table/bulk-actions.types";
import {
  applyColumnLayout,
  isLiveTableLayoutCustomized,
} from "~/ui/data-ink/table/column-layout";
import { createCubbyColumnCollection } from "~/ui/data-ink/table/table-features";

import { useEntityList } from "./use-entity-list";

installFeatures();
beforeAll(async () => {
  await preloadEntityActions("product");
});

interface TestRow {
  id: string;
}

const TEST_ROWS: TestRow[] = [{ id: "PRD-ONE" }, { id: "PRD-TWO" }];
const NO_COLUMNS = createCubbyColumnCollection<TestRow>(() => undefined);
const SELECTABLE_ROWS: BulkActionsConfig<TestRow> = {
  actions: [
    {
      id: "inspect",
      label: "Inspect",
      onExecute: async () => ({ success: true }),
    },
  ],
};

const listQueryOptions = () => ({
  queryKey: ["test", "entity-list"],
  execute: async () => ({
    items: TEST_ROWS,
    // The returned page intentionally has more rows than its page size. The
    // server list hook owns accumulation, while the table must render every
    // accumulated row rather than applying client pagination a second time.
    meta: { hasNextPage: false, pageIndex: 0, pageSize: 1, totalCount: 500 },
  }),
});

let harness: ReturnType<typeof createBrowserTestHarness>;

beforeEach(async () => {
  harness = createBrowserTestHarness();
  await act(async () => {
    await harness.loadRouter();
  });
});

afterEach(() => {
  harness.dispose();
});

describe("useEntityList", () => {
  it("keeps responsive visibility out of list reads and respects saved and reset layouts", async () => {
    const adaptiveColumns = { priority: ["name"], forceVisible: [] };
    const { result } = renderHook(
      () =>
        useEntityList<TestRow, Record<string, never>>({
          entity: "product",
          queryOptions: listQueryOptions,
          buildFilters: () => ({}),
          columns: NO_COLUMNS,
          adaptiveColumns,
        }),
      { wrapper: harness.wrapper },
    );
    await waitFor(() => expect(result.current.data).toHaveLength(2));
    const table = () => result.current.workbench.table;
    const before = JSON.stringify(
      harness.queryClient
        .getQueryCache()
        .getAll()
        .map((query) => query.queryKey),
    );
    const measurement = (width: number) => ({
      width,
      columns: [
        { id: "name", width: 200, required: true },
        { id: "dataQuality", width: 120, required: false },
      ],
    });
    act(() => reportAdaptiveLayout(table(), measurement(250)));
    await waitFor(() =>
      expect(table().state.columnVisibility.dataQuality).toBe(false),
    );
    expect(isLiveTableLayoutCustomized(table())).toBe(false);
    expect(
      JSON.stringify(
        harness.queryClient
          .getQueryCache()
          .getAll()
          .map((query) => query.queryKey),
      ),
    ).toBe(before);
    act(() =>
      table().setColumnVisibility((previous) => ({
        ...previous,
        dataQuality: true,
      })),
    );
    await waitFor(() =>
      expect(table().state.columnVisibility.dataQuality).toBe(true),
    );
    expect(isLiveTableLayoutCustomized(table())).toBe(true);
    act(() => reportAdaptiveLayout(table(), measurement(250)));
    expect(table().state.columnVisibility.dataQuality).toBe(true);
    const defaults = table().options.meta!.defaultLayout!;
    act(() =>
      applyColumnLayout(table(), {
        ...defaults,
        columnVisibility: { ...defaults.columnVisibility, dataQuality: false },
      }),
    );
    await waitFor(() =>
      expect(table().state.columnVisibility.dataQuality).toBe(false),
    );
    expect(isLiveTableLayoutCustomized(table())).toBe(true);
    act(() => reportAdaptiveLayout(table(), measurement(1000)));
    expect(table().state.columnVisibility.dataQuality).toBe(false);
    act(() => applyColumnLayout(table(), defaults));
    await waitFor(() =>
      expect(table().state.columnVisibility.dataQuality).toBe(true),
    );
    expect(isLiveTableLayoutCustomized(table())).toBe(false);
  });
  it("accepts typed dialog and pagination search alongside list filters", async () => {
    harness.dispose();
    harness = createBrowserTestHarness({
      initialPath: "/?create=true&pageIndex=2&search=Pantry",
    });
    await act(async () => {
      await harness.loadRouter();
    });
    const { result } = renderHook(
      () =>
        useEntityList<TestRow, Record<string, never>>({
          entity: "product",
          queryOptions: listQueryOptions,
          buildFilters: () => ({}),
          columns: NO_COLUMNS,
        }),
      { wrapper: harness.wrapper },
    );

    await waitFor(() => expect(result.current.data).toHaveLength(2));
    expect(harness.router.state.location.search).toMatchObject({
      create: true,
      pageIndex: 2,
      search: "Pantry",
    });
  });

  it("renders every accumulated server row while retaining the server total", async () => {
    const { result } = renderHook(
      () =>
        useEntityList<TestRow, Record<string, never>>({
          entity: "product",
          queryOptions: listQueryOptions,
          buildFilters: () => ({}),
          columns: NO_COLUMNS,
        }),
      { wrapper: harness.wrapper },
    );

    await waitFor(() => expect(result.current.data).toHaveLength(2));

    expect(result.current.totalCount).toBe(500);
    expect(
      result.current.workbench.table.getRowModel().rows.map((row) => row.id),
    ).toEqual(["PRD-ONE", "PRD-TWO"]);
  });

  it("keeps entity ids as table row ids when selection is unavailable", async () => {
    const { result } = renderHook(
      () =>
        useEntityList<TestRow, Record<string, never>>({
          entity: "product",
          queryOptions: listQueryOptions,
          buildFilters: () => ({}),
          columns: NO_COLUMNS,
        }),
      { wrapper: harness.wrapper },
    );

    await waitFor(() => expect(result.current.data).toHaveLength(2));

    expect(result.current.workbench.table.getRow("PRD-TWO").original).toEqual({
      id: "PRD-TWO",
    });
  });

  it("wires the canonical preview into the single-row Inspect action", async () => {
    const { result } = renderHook(
      () =>
        useEntityList<TestRow, Record<string, never>>({
          entity: "product",
          queryOptions: listQueryOptions,
          buildFilters: () => ({}),
          columns: NO_COLUMNS,
          preview: {},
        }),
      { wrapper: harness.wrapper },
    );

    await waitFor(() => expect(result.current.data).toHaveLength(2));
    act(() => {
      result.current.workbench.table.getRow("PRD-TWO").toggleSelected(true);
    });
    await waitFor(() =>
      expect(
        result.current.workbench.table.getSelectedRowModel().rows,
      ).toHaveLength(1),
    );

    render(result.current.workbench.bulkActionBar);
    fireEvent.click(screen.getByRole("button", { name: "Inspect" }));

    await waitFor(() =>
      expect(result.current.inspection.preview).toEqual({
        entityKind: "product",
        id: "PRD-TWO",
        rowKey: "PRD-TWO",
      }),
    );
  });

  it("clears a bulk selection when its query scope changes", async () => {
    const { result, rerender } = renderHook(
      ({ scope }: { scope: string }) =>
        useEntityList<TestRow, { scope: string }>({
          entity: "product",
          queryOptions: listQueryOptions,
          buildFilters: () => ({ scope }),
          bulkActions: SELECTABLE_ROWS,
          columns: NO_COLUMNS,
        }),
      { initialProps: { scope: "first" }, wrapper: harness.wrapper },
    );

    await waitFor(() => expect(result.current.data).toHaveLength(2));
    act(() => {
      result.current.workbench.table.getRow("PRD-ONE").toggleSelected(true);
    });
    await waitFor(() =>
      expect(result.current.workbench.table.atoms.rowSelection?.get()).toEqual({
        "PRD-ONE": true,
      }),
    );

    rerender({ scope: "second" });

    await waitFor(() =>
      expect(result.current.workbench.table.atoms.rowSelection?.get()).toEqual(
        {},
      ),
    );
  });

  it("marks the rows a new query replaces until its own arrive", async () => {
    const answers = new Map<string, () => void>();
    const { result, rerender } = renderHook(
      ({ scope }: { scope: string }) =>
        useEntityList<TestRow, { scope: string }>({
          entity: "product",
          queryOptions: ({ filters }) => ({
            queryKey: [
              "operation",
              "entity.list",
              { entity: "product", input: { filters } },
            ],
            execute: async () => {
              await new Promise<void>((resolve) =>
                answers.set(filters.scope, resolve),
              );
              return listQueryOptions().execute();
            },
          }),
          buildFilters: () => ({ scope }),
          columns: NO_COLUMNS,
        }),
      { initialProps: { scope: "first" }, wrapper: harness.wrapper },
    );
    const previousRows = () =>
      result.current.workbench.table.options.meta?.previousRows ?? false;
    const answer = async (scope: string) => {
      await waitFor(() => expect(answers.has(scope)).toBe(true));
      act(() => answers.get(scope)!());
    };
    await answer("first");
    await waitFor(() => expect(result.current.data).toHaveLength(2));
    expect(previousRows()).toBe(false);

    rerender({ scope: "second" });
    expect(result.current.data).toHaveLength(2);
    expect(previousRows()).toBe(true);

    await answer("second");
    await waitFor(() => expect(previousRows()).toBe(false));
  });
});
