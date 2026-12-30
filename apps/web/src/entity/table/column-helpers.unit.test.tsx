import type { ReadableFieldEnvelope } from "@cubby/schemas/field-envelope";
import { computedFieldEnvelope } from "@cubby/schemas/field-envelope";
import { productCost } from "@cubby/schemas/product-fields";
import { testShortcode } from "@cubby/schemas/testing";
import { QueryClientProvider } from "@tanstack/react-query";
import { flexRender, type RowData } from "@tanstack/react-table";
import {
  cleanup,
  fireEvent,
  render as testingRender,
  screen,
} from "@testing-library/react";
import { type ReactNode, useMemo } from "react";
import {
  beforeEach,
  afterEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

import { metadataQueryClient } from "#web/tests/entity-metadata.ts";
import { createEntityDisplayColumns } from "~/entity/display/entity-display";
import { ProductCostValue } from "~/entity/display/product-cost-value";
import { formatCurrency } from "~/lib/number-format";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";
import { tableMoneyTotals } from "~/ui/data-ink/table/bulk/table-money";
import {
  type CubbyColumnDef as ColumnDef,
  createCubbyColumnCollection,
  createCubbyColumnHelper,
  materializeCubbyColumns,
  useCubbyTable,
} from "~/ui/data-ink/table/table-features";
import { booleanCellOptions } from "~/ui/forms/select-options";

import { EntityActionsProvider } from "../actions/entity-actions";
import {
  createActionsColumn,
  createBooleanColumn,
  createCurrencyColumn,
  createImageColumn,
  createNameColumn,
  createSingleEntityInlineLinkColumn,
  rowImages,
} from "./column-helpers";

let queryClient: Awaited<ReturnType<typeof metadataQueryClient>>;
beforeEach(async () => {
  queryClient = await metadataQueryClient();
});
afterEach(() => {
  cleanup();
  queryClient.clear();
});

function MetadataProvider({ children }: { children: ReactNode }) {
  return (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
}

function render(ui: ReactNode, options?: Parameters<typeof testingRender>[1]) {
  const BrowserWrapper = options?.wrapper;
  return testingRender(ui, {
    ...options,
    wrapper: ({ children }) =>
      BrowserWrapper ? (
        <BrowserWrapper>
          <MetadataProvider>{children}</MetadataProvider>
        </BrowserWrapper>
      ) : (
        <MetadataProvider>{children}</MetadataProvider>
      ),
  });
}

const activeBrowserHarnesses: Array<
  ReturnType<typeof createBrowserTestHarness>
> = [];

afterEach(() => {
  for (const harness of activeBrowserHarnesses) harness.dispose();
  activeBrowserHarnesses.length = 0;
});

function columnForTable<TRow extends RowData, TValue>(
  column: ColumnDef<TRow, TValue>,
): ColumnDef<TRow, unknown>[] {
  return materializeCubbyColumns(
    createCubbyColumnCollection<TRow>((add) => add(column)),
  );
}

/**
 * Renders the column through a real table so the accessor and the cell are
 * exercised the way `<RTable>` runs them — a hand-built `info.getValue()` would
 * test the cell body while silently accepting a wrong `idField`/`nameField`.
 */
function renderColumn<TRow extends RowData, TValue>(
  column: ColumnDef<TRow, TValue>,
  row: TRow,
  wrap?: (children: ReactNode) => ReactNode,
) {
  function Harness() {
    const table = useCubbyTable({
      data: [row],
      columns: columnForTable(column),
    });
    const cell = table.getRowModel().rows[0]?.getVisibleCells()[0];
    if (!cell) throw new Error("expected one row with one cell");
    const markup = (
      <table>
        <tbody>
          <tr>
            <td>{flexRender(cell.column.columnDef.cell, cell.getContext())}</td>
          </tr>
        </tbody>
      </table>
    );
    return wrap?.(markup) ?? markup;
  }

  const browserHarness = createBrowserTestHarness();
  activeBrowserHarnesses.push(browserHarness);
  return render(<Harness />, { wrapper: browserHarness.wrapper });
}

describe("createSingleEntityInlineLinkColumn", () => {
  type ProductRelationRow = {
    product: { id: string; name: string; brandName: string } | null;
  };

  const productRow: ProductRelationRow = {
    product: {
      id: "PRD-2ABC",
      name: "Workbench light",
      brandName: "Makita",
    },
  };

  it("renders the visible link for an editable singular relation", async () => {
    const onSave = vi.fn(async (_id: string | null) => {});
    const column = createSingleEntityInlineLinkColumn(
      queryClient,
      createCubbyColumnHelper<ProductRelationRow>(),
      "product",
      "product",
      { editable: { onSave } },
    );

    renderColumn(column, productRow);
    expect(
      await screen.findByRole("link", { name: /Workbench light/ }),
    ).toHaveAttribute("href", "/products/PRD-2ABC");
  });
});

describe("createNameColumn", () => {
  it("edits the stored name, never the computed title", async () => {
    type MealRow = { id: string; name: string | null; displayName: string };
    const column = createNameColumn(
      createCubbyColumnHelper<MealRow>(),
      "meal",
      "displayName",
      {
        editable: { onSave: async () => {}, getValue: (row) => row.name },
      },
    );

    renderColumn(column, {
      id: testShortcode("meal", "unnamed"),
      name: null,
      displayName: "Synthetic soup",
    });
    expect(await screen.findByText("Synthetic soup")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: /edit/i }));
    expect(await screen.findByRole("textbox")).toHaveValue("");
  });
});

type ImageRowFixture = { id: string };

type ImagesByRowId = Record<
  string,
  Array<{ id: string; url: string; filename?: string }>
>;

/** Same reference on every render — the table must not rebuild its row model. */
const IMAGE_ROWS: ImageRowFixture[] = [{ id: "PRJ-1" }];

/**
 * One long-lived table whose `data` never changes while `getImages` does —
 * exactly the shape of a list that hydrates its thumbnails from a SECOND query
 * (projects fetch theirs via `image.imagesByProjectIds`).
 */
function ImageHarness({ images }: { images: ImagesByRowId }) {
  const column = useMemo(
    () =>
      createImageColumn(createCubbyColumnHelper<ImageRowFixture>(), {
        entity: "project",
        getImages: (row) => images[row.id] ?? [],
      }),
    [images],
  );
  const table = useCubbyTable({
    data: IMAGE_ROWS,
    columns: useMemo(() => columnForTable(column), [column]),
  });
  const cell = table.getRowModel().rows[0]?.getVisibleCells()[0];
  if (!cell) throw new Error("expected one row with one cell");
  return (
    <table>
      <tbody>
        <tr>
          <td>{flexRender(cell.column.columnDef.cell, cell.getContext())}</td>
        </tr>
      </tbody>
    </table>
  );
}

describe("createImageColumn", () => {
  it("shows images that arrive after the first render", () => {
    const { rerender, container } = render(<ImageHarness images={{}} />);
    expect(container.querySelector("img")).toBeNull();

    // The query resolves: a NEW column def carries a fresh `getImages`, but
    // `data` is unchanged. TanStack rebuilds its core row model only on `data`,
    // so `row._valuesCache.image` still holds the empty array from above — the
    // cell must therefore read `row.original`, not `info.getValue()`, or every
    // thumbnail stays frozen at the placeholder forever.
    rerender(
      <ImageHarness
        images={{
          "PRJ-1": [{ id: "img-1", url: "https://example.com/a.png" }],
        }}
      />,
    );
    expect(container.querySelectorAll("img")).toHaveLength(1);
    expect(container.querySelector("img")).toHaveAttribute(
      "src",
      expect.stringContaining("a.png"),
    );
  });

  it("keeps PDFs out of `rowImages` thumbnails", () => {
    // `images` is typed, not `unknown[]`: `rowImages` requires a row that
    // really carries images, which is the whole point of it being named at the
    // call site rather than reached through a cast.
    type PdfRow = {
      id: string;
      images: Array<{
        id: string;
        url: string;
        filename: string;
        contentType?: string;
      }>;
    };
    const column = createImageColumn(createCubbyColumnHelper<PdfRow>(), {
      entity: "product",
      getImages: rowImages,
    });

    const { container } = renderColumn(column, {
      id: "PRD-1",
      images: [
        {
          id: "doc",
          url: "https://example.com/manual.pdf",
          filename: "manual.pdf",
          contentType: "application/pdf",
        },
        {
          id: "photo",
          url: "https://example.com/photo.png",
          filename: "photo.png",
          contentType: "image/png",
        },
      ],
    });
    expect(container.querySelectorAll("img")).toHaveLength(1);
    expect(container.querySelector("img")).toHaveAttribute(
      "src",
      expect.stringContaining("photo.png"),
    );
  });

  it("defaults to the canonical displayImages envelope when getImages is omitted", () => {
    // The server-resolved list contract every `displayImages` manifest
    // entity's list row carries — `getImages` is only for a table of a
    // non-list shape.
    type DisplayImagesRow = {
      id: string;
      fields: { displayImages: ReadableFieldEnvelope };
    };
    const column = createImageColumn(
      createCubbyColumnHelper<DisplayImagesRow>(),
      { entity: "product" },
    );

    const { container } = renderColumn(column, {
      id: "PRD-1",
      fields: {
        displayImages: {
          current: {
            assignment: null,
            controls: { kind: "readonly", reason: "computed" },
          },
          result: {
            kind: "live",
            decision: {
              outcome: {
                kind: "value",
                value: [
                  {
                    id: testShortcode("image", "IMG-1"),
                    url: "https://example.com/cover.png",
                  },
                ],
              },
              provenance: { kind: "computed" },
            },
          },
        },
      },
    });
    expect(container.querySelector("img")).toHaveAttribute(
      "src",
      expect.stringContaining("cover.png"),
    );
  });
});

describe("createActionsColumn", () => {
  interface ActionRow {
    id: string;
  }

  const actionsColumn = (entity: "product" | "image") =>
    createActionsColumn(createCubbyColumnHelper<ActionRow>(), entity);

  const withCopyActions = (
    entity: "product" | "image",
    copiedCodes: string[],
  ) =>
    function CopyActionsProvider({ children }: { children: ReactNode }) {
      return (
        <EntityActionsProvider
          value={{
            entity,
            rowMenuItems: (row) => (
              <button type="button" onClick={() => copiedCodes.push(row.id)}>
                Copy {row.id}
              </button>
            ),
          }}
        >
          {children}
        </EntityActionsProvider>
      );
    };

  it("publishes the row's own code to its registered action presenter", async () => {
    const copiedCodes: string[] = [];
    renderColumn<ActionRow, unknown>(
      actionsColumn("product"),
      { id: "PRD-4K7M" },
      (children) => {
        const CopyActionsProvider = withCopyActions("product", copiedCodes);
        return <CopyActionsProvider>{children}</CopyActionsProvider>;
      },
    );

    fireEvent.click(await screen.findByRole("button", { name: "Row actions" }));
    fireEvent.click(
      await screen.findByRole("button", { name: /Copy PRD-4K7M/ }),
    );

    expect(copiedCodes).toEqual(["PRD-4K7M"]);
  });

  it("uses the image action presenter for a shortcode-routed image", async () => {
    const copiedCodes: string[] = [];
    renderColumn<ActionRow, unknown>(
      actionsColumn("image"),
      { id: "IMG-4K7M" },
      (children) => {
        const CopyActionsProvider = withCopyActions("image", copiedCodes);
        return <CopyActionsProvider>{children}</CopyActionsProvider>;
      },
    );

    fireEvent.click(await screen.findByRole("button", { name: "Row actions" }));
    expect(
      await screen.findByRole("menuitem", { name: /View details/ }),
    ).toBeVisible();

    fireEvent.click(
      await screen.findByRole("button", { name: /Copy IMG-4K7M/ }),
    );

    expect(copiedCodes).toEqual(["IMG-4K7M"]);
  });
});

type MoneyRow = { amount: number | null };

const moneyColumn = (): ColumnDef<MoneyRow, number | null> =>
  createCurrencyColumn(createCubbyColumnHelper<MoneyRow>(), "amount");

// The unknown-marker is a single glyph with no accessible name, so these assert
// on text content: "—" present means the cell claimed "we do not know".
const DASH = "—";

type TrackedRow = { stockTracked: boolean | null };

const TRACKED_OPTIONS = booleanCellOptions({
  true: "Tracked",
  false: "Not tracked",
});

type TrackedBooleanOptions = {
  trueFalseOptions: typeof TRACKED_OPTIONS;
  undecided?: { label: string };
  editable?: {
    onSave: (newValue: boolean | null, row: TrackedRow) => Promise<void>;
  };
};

const trackedColumn = (
  onSave?: (v: boolean | null, row: TrackedRow) => Promise<void>,
) => {
  const options: TrackedBooleanOptions = {
    trueFalseOptions: TRACKED_OPTIONS,
    undecided: { label: "Undecided" },
  };
  if (onSave) options.editable = { onSave };
  return createBooleanColumn(
    createCubbyColumnHelper<TrackedRow>(),
    "stockTracked",
    options,
  );
};

describe("createBooleanColumn", () => {
  it("renders all three states distinctly, and false is not the dash", () => {
    const { unmount } = renderColumn<TrackedRow, string | null>(
      trackedColumn(),
      { stockTracked: false },
    );
    expect(screen.getByText("Not tracked")).toBeVisible();
    expect(screen.queryByText(DASH)).toBeNull();
    unmount();

    const second = renderColumn<TrackedRow, string | null>(trackedColumn(), {
      stockTracked: true,
    });
    expect(screen.getByText("Tracked")).toBeVisible();
    expect(screen.queryByText(DASH)).toBeNull();
    second.unmount();

    renderColumn<TrackedRow, string | null>(trackedColumn(), {
      stockTracked: null,
    });
    expect(screen.getByText(DASH)).toBeVisible();
    expect(screen.queryByText(/tracked/i)).toBeNull();
  });
});

// An inherited value is what the row lives by, so the cell shows it; the
// editor still edits the stored decision, or choosing the value already
// inherited is a silent no-op and the row never gets its own decision.
describe("createBooleanColumn with a field resolution", () => {
  type ResolvedRow = TrackedRow & {
    fields: Record<string, ReadableFieldEnvelope>;
  };
  const inheriting = (value: boolean): ResolvedRow => ({
    stockTracked: null,
    fields: {
      stockTracked: {
        current: {
          assignment: { kind: "inherit" },
          controls: {
            kind: "editable",
            canSetNone: true,
            canConfirm: true,
            reset: { kind: "unavailable" },
          },
        },
        result: {
          kind: "live",
          decision: {
            outcome: { kind: "value", value: value },
            provenance: { kind: "default", source: null },
          },
        },
      },
    },
  });

  it.each([
    [false, "Not tracked"],
    [true, "Tracked"],
  ] as const)(
    "shows the inherited %s and saves it as an explicit decision",
    async (value, label) => {
      const saved: (boolean | null)[] = [];
      renderColumn<ResolvedRow, string | null>(
        createBooleanColumn(
          createCubbyColumnHelper<ResolvedRow>(),
          "stockTracked",
          {
            trueFalseOptions: TRACKED_OPTIONS,
            undecided: { label: "Undecided" },
            editable: {
              onSave: async (next) => {
                saved.push(next);
              },
            },
          },
        ),
        inheriting(value),
      );
      fireEvent.click(screen.getByText(label));
      fireEvent.click(await screen.findByRole("option", { name: label }));
      await vi.waitFor(() => expect(saved).toEqual([value]));
    },
  );
});

describe("createCurrencyColumn zero handling", () => {
  // The reported bug: a $0 warranty replacement rendered as the unknown-marker
  // while the column footer summed the same row as 0. `Expense.cost` books a
  // gifted or broken item as 0 and reserves NULL for "unclassified", so the two
  // must not share a rendering.
  it("renders a real zero as $0.00 and reserves the dash for null", () => {
    const { unmount } = renderColumn<MoneyRow, number | null>(moneyColumn(), {
      amount: 0,
    });
    expect(screen.getByText(formatCurrency(0))).toBeVisible();
    expect(screen.queryByText(DASH)).toBeNull();
    unmount();

    renderColumn<MoneyRow, number | null>(moneyColumn(), { amount: null });
    expect(screen.getByText(DASH)).toBeVisible();
  });
});

describe("canonical Product Cost", () => {
  const envelope = computedFieldEnvelope(productCost);
  const current = {
    assignment: null,
    controls: { kind: "readonly", reason: "computed" },
  };
  it("labels the published service average and matching evidence", () => {
    const field = envelope.parse({
      current,
      result: {
        kind: "cached",
        computedAt: "2026-10-01T00:00:00Z",
        freshness: "stale",
        decision: {
          outcome: {
            kind: "value",
            value: {
              kind: "service_charge",
              amount: 65,
              chargeCount: 2,
              latestCharge: 90,
            },
          },
          provenance: { kind: "computed" },
        },
      },
    });
    render(
      <>
        <ProductCostValue envelope={field} />
      </>,
    );
    expect(
      screen.getByRole("button", { name: /\$65 per charge/ }),
    ).toHaveTextContent("$65 / charge");
    expect(screen.getByRole("button")).toHaveAccessibleName(
      /2 charges.*\$90.*not a monthly rate/,
    );
  });
  it("labels paid and saved measured prices with provenance", () => {
    const paidField = envelope.parse({
      current,
      result: {
        kind: "cached",
        computedAt: "2026-10-01T00:00:00Z",
        freshness: "fresh",
        decision: {
          outcome: {
            kind: "value",
            value: {
              kind: "measured",
              rate: 6.99,
              unit: "lb",
              basis: "paid",
              id: null,
              seller: null,
              seenOn: null,
              estimated: false,
              receiptCount: 9,
              label: "$6.99 / lb",
            },
          },
          provenance: { kind: "computed" },
        },
      },
    });
    const view = render(<ProductCostValue envelope={paidField} />);
    expect(
      screen.getByRole("button", { name: "$6.99 / lb. Paid, 9 receipts" }),
    ).toHaveTextContent("$6.99 / lb");

    const savedSubCent = envelope.parse({
      current,
      result: {
        kind: "cached",
        computedAt: "2026-10-01T00:00:00Z",
        freshness: "fresh",
        decision: {
          outcome: {
            kind: "value",
            value: {
              kind: "measured",
              rate: 0.003,
              unit: "g",
              basis: "saved",
              id: "PRC-2345",
              seller: "Synthetic Store",
              seenOn: "2026-12-30",
              estimated: true,
              receiptCount: null,
              label: "$0.003 / g",
            },
          },
          provenance: {
            kind: "inherited",
            source: {
              entityKind: "price",
              entityId: "PRC-2345",
              name: "Synthetic Store",
            },
          },
        },
      },
    });
    view.rerender(<ProductCostValue envelope={savedSubCent} />);
    expect(
      screen.getByRole("button", {
        name: "$0.003 / g. Synthetic Store, Dec 30, estimate",
      }),
    ).toHaveTextContent("$0.003 / g");
  });
  it("distinguishes a missing computation from a completed empty result", () => {
    const view = render(
      <>
        <ProductCostValue
          envelope={envelope.parse({
            current,
            result: { kind: "missing" },
          })}
        />
      </>,
    );
    expect(screen.getByText("Waiting for Cubby")).toBeVisible();
    view.rerender(
      <>
        <ProductCostValue
          envelope={envelope.parse({
            current,
            result: {
              kind: "live",
              decision: {
                outcome: { kind: "empty", reason: "unset" },
                provenance: { kind: "computed" },
              },
            },
          })}
        />
      </>,
    );
    expect(screen.queryByText("Waiting for Cubby")).not.toBeInTheDocument();
  });

  it("averages only per-item costs in a table containing an item cost and a measured rate", () => {
    type ProductCostRow = {
      id: string;
      name: string;
      fields: {
        cost: ReturnType<typeof envelope.parse>;
      };
    };
    const itemRow: ProductCostRow = {
      id: testShortcode("product", "PRD-ITEM1"),
      name: "Synthetic item",
      fields: {
        cost: envelope.parse({
          current,
          result: {
            kind: "live",
            decision: {
              outcome: {
                kind: "value",
                value: { kind: "item", amount: 10, label: "$10" },
              },
              provenance: { kind: "computed" },
            },
          },
        }),
      },
    };
    const measuredRow: ProductCostRow = {
      id: testShortcode("product", "PRD-WEIGH1"),
      name: "Synthetic weighed produce",
      fields: {
        cost: envelope.parse({
          current,
          result: {
            kind: "live",
            decision: {
              outcome: {
                kind: "value",
                value: {
                  kind: "measured",
                  rate: 6.99,
                  unit: "lb",
                  basis: "paid",
                  id: null,
                  seller: null,
                  seenOn: null,
                  estimated: false,
                  receiptCount: 2,
                  label: "$6.99 / lb",
                },
              },
              provenance: { kind: "computed" },
            },
          },
        }),
      },
    };

    const rows = [itemRow, measuredRow];

    function CostAverageHarness() {
      const columns = useMemo(
        () =>
          materializeCubbyColumns(
            createEntityDisplayColumns<ProductCostRow>(
              queryClient,
              "product",
              createCubbyColumnHelper<ProductCostRow>(),
              undefined,
              { only: ["cost"] },
            ),
          ),
        [],
      );
      const table = useCubbyTable({ data: rows, columns });
      const leafColumns = table.getVisibleLeafColumns();
      const loadedRows = table.getFilteredRowModel().rows;
      const totals = tableMoneyTotals(leafColumns, loadedRows);
      const avg = totals.find((entry) => entry.columnId === "cost");

      return (
        <table>
          <tbody>
            {loadedRows.map((row) => (
              <tr key={row.id}>
                {row.getVisibleCells().map((cell) => (
                  <td key={cell.id}>
                    {flexRender(cell.column.columnDef.cell, cell.getContext())}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr>
              <td
                data-testid="cost-footer"
                data-kind={avg?.kind ?? ""}
                data-value={avg ? String(avg.value) : ""}
              >
                {avg ? `avg ${formatCurrency(avg.value)}` : ""}
              </td>
            </tr>
          </tfoot>
        </table>
      );
    }

    render(<CostAverageHarness />);
    expect(screen.getByText("$10")).toBeVisible();
    expect(screen.getByText("$6.99 / lb")).toBeVisible();
    const footer = screen.getByTestId("cost-footer");
    expect(footer).toHaveAttribute("data-kind", "avg");
    expect(footer).toHaveAttribute("data-value", "10");
    expect(footer).toHaveTextContent("avg $10");
  });
});
