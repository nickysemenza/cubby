import { flexRender } from "@tanstack/react-table";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

import { createEditorBrowserTestHarness as createBrowserTestHarness } from "#web/tests/editor-metadata.fixtures.ts";
import { installFeatures } from "~/domains/registry";
import { preloadEntityActions } from "~/entity/actions/entity-actions";
import { createTextColumn } from "~/entity/table/column-helpers";
import { FilterBar } from "~/ui/data-ink/table/filter-bar";
import {
  barFieldFromConfig,
  type Filter,
} from "~/ui/data-ink/table/filter-bar-core";
import {
  createCubbyColumnCollection,
  createCubbyColumnHelper,
} from "~/ui/data-ink/table/table-features";
import type { RuntimeFilterOptions } from "~/ui/forms/filter-option-types";

import { useEntityList } from "./use-entity-list";

it("uses the Price list layout from page metadata while keeping the member's visibility choices", async () => {
  const harness = createBrowserTestHarness();
  const helper = createCubbyColumnHelper<{
    id: string;
    price: number;
    note: string;
  }>();
  const columns = createCubbyColumnCollection<{
    id: string;
    price: number;
    note: string;
  }>((add) => {
    add(helper.accessor("note", { header: "Note" }));
    add(helper.accessor("price", { header: "Price" }));
  });
  const execute = vi.fn(async () => ({
    items: [{ id: "PRC-4K7M", price: 0, note: "Shelf label" }],
    meta: {
      hasNextPage: false,
      pageIndex: 0,
      pageSize: 25,
      presentation: {
        version: 1 as const,
        surface: "page" as const,
        columns: ["price", "note"],
        hiddenColumns: ["note"],
        actions: ["create", "future-verb"],
        mobile: { title: [], subtitle: [], meta: [], trailing: ["price"] },
      },
    },
  }));
  const plan = () => ({ queryKey: ["negotiated-price-list"], execute });
  function PriceTable() {
    const {
      workbench: { table },
    } = useEntityList({
      entity: "price",
      columns,
      queryOptions: plan,
    });
    const shown = table.getVisibleLeafColumns().map(({ id }) => id);
    return (
      <>
        <output aria-label="Visible price columns">{shown.join(",")}</output>
        <button
          type="button"
          onClick={() =>
            table.setColumnVisibility((current) => ({ ...current, note: true }))
          }
        >
          Show note
        </button>
      </>
    );
  }
  try {
    render(<PriceTable />, { wrapper: harness.wrapper });
    const shown = await screen.findByRole("status", {
      name: "Visible price columns",
    });
    await waitFor(() => expect(shown).not.toHaveTextContent("note"));
    expect(shown).toHaveTextContent("price");
    fireEvent.click(screen.getByRole("button", { name: "Show note" }));
    await waitFor(() => expect(shown).toHaveTextContent("price,note"));
    expect(execute).toHaveBeenCalledTimes(1);
  } finally {
    harness.dispose();
  }
});

// This isolated renderer bypasses the authenticated route that installs features.
installFeatures();
beforeAll(async () => {
  await Promise.all([
    preloadEntityActions("product"),
    preloadEntityActions("price"),
  ]);
});

interface MetadataRow {
  id: string;
  name: string;
  notes: string | null;
  brandId: string;
}

const helper = createCubbyColumnHelper<MetadataRow>();
const save = async () => undefined;
const noFilters: Filter[] = [];
const ignoreFilterChange = () => undefined;
const nameEditable = { onSave: save };
const columns = createCubbyColumnCollection<MetadataRow>((add) => {
  add(createTextColumn(helper, "notes", { editable: { onSave: save } }));
  add(helper.accessor("brandId", { header: "Brand" }));
});
const buildFilters = () => ({});
const queryOptions = () => ({
  queryKey: ["test", "metadata-editor"],
  execute: async () => ({
    items: [
      {
        id: "PRD-TEST",
        name: "Example product",
        notes: "Example note",
        brandId: "VEN-22222",
      },
    ],
    meta: { hasNextPage: false, pageIndex: 0, pageSize: 25, totalCount: 1 },
  }),
});

function MetadataTable({
  filterOptions,
  field,
}: {
  filterOptions: RuntimeFilterOptions;
  field: "name" | "notes";
}) {
  const list = useEntityList<MetadataRow, Record<string, never>>({
    entity: "product",
    queryOptions,
    buildFilters,
    columns,
    nameEditable,
    filterOptions,
  });
  const table = list.workbench.table;
  const filterConfig = table
    .getAllLeafColumns()
    .find((column) => column.id === "brandId")?.columnDef.meta?.filterConfig;
  const cell = table
    .getRowModel()
    .rows[0]?.getVisibleCells()
    .find((cell) => cell.column.id === field);
  return (
    <>
      {filterConfig && (
        <FilterBar
          fields={[barFieldFromConfig("brandId", "Brand", filterConfig)]}
          filters={noFilters}
          onChange={ignoreFilterChange}
        />
      )}
      <fieldset aria-label="Record field">
        {cell && flexRender(cell.column.columnDef.cell, cell.getContext())}
      </fieldset>
    </>
  );
}

let harness: ReturnType<typeof createBrowserTestHarness>;
beforeEach(async () => {
  harness = createBrowserTestHarness();
  await act(async () => {
    await harness.loadRouter();
  });
});
afterEach(() => harness.dispose());

describe("list editor metadata refresh", () => {
  // A focused UI test schedules the metadata arrival exactly while a draft is
  // open: ordinary browser journeys do not control background roster timing.
  // Failure modes: roster/loading changes remount editors and lose drafts;
  // removing dependencies preserves drafts but freezes the filter's options.
  it.each(["name", "notes"] as const)(
    "retains the %s draft and focus while filter options refresh",
    async (field) => {
      const initial: RuntimeFilterOptions = {
        "reference:vendor:brandId": [
          { value: "VEN-22222", label: "Earlier maker" },
        ],
      };
      const updated: RuntimeFilterOptions = {
        "reference:vendor:brandId": [
          { value: "VEN-33333", label: "Updated maker" },
        ],
      };
      const loading: RuntimeFilterOptions = {
        "reference:vendor:brandId": {
          options: [{ value: "VEN-22222", label: "Earlier maker" }],
          isLoading: true,
          onActivate: () => undefined,
          onSearchChange: () => undefined,
        },
      };
      const { rerender } = render(
        <MetadataTable field={field} filterOptions={initial} />,
        { wrapper: harness.wrapper },
      );
      const recordField = within(
        screen.getByRole("group", { name: "Record field" }),
      );
      await waitFor(() =>
        expect(recordField.getByRole("button")).toBeEnabled(),
      );
      fireEvent.click(recordField.getByRole("button"));
      const input = await screen.findByRole("textbox");
      fireEvent.change(input, { target: { value: "Unfinished draft" } });
      input.focus();
      rerender(<MetadataTable field={field} filterOptions={loading} />);
      expect(input).toHaveFocus();
      expect(screen.getByRole("textbox")).toHaveValue("Unfinished draft");
      rerender(<MetadataTable field={field} filterOptions={updated} />);
      expect(input).toHaveFocus();
      expect(screen.getByRole("textbox")).toHaveValue("Unfinished draft");
      fireEvent.keyDown(input, { key: "Escape" });
      fireEvent.click(screen.getByRole("button", { name: "Filters" }));
      fireEvent.click(await screen.findByRole("button", { name: "Brand" }));
      expect(
        await screen.findByRole("option", { name: "Updated maker" }),
      ).toBeVisible();
      expect(
        screen.queryByRole("option", { name: "Earlier maker" }),
      ).not.toBeInTheDocument();
    },
  );
});
