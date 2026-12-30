import { flexRender } from "@tanstack/react-table";
import { render, waitFor, fireEvent } from "@testing-library/react";
import { useRef } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { createPlainDateColumn } from "~/entity/table/column-helpers";
import { HeaderLabel } from "~/entity/table/table-header-layout";
import { householdDaysFromNow } from "~/lib/household-date";
import { ChipCluster } from "~/ui/domain/chip-cluster";
import { Badge } from "~/ui/primitives/badge";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  TableFooter,
} from "~/ui/primitives/table";

import { CellFrame, CELL_RAIL_BUTTON_CLASS } from "./cell-frame";
import { useTableColumnLayout } from "./column-layout";
import {
  columnWidthVariables,
  columnWidthValue,
  columnOffsetValue,
  pinnedColumnWidthVariables,
  resolvedTableColumnWidths,
} from "./column-layout";
import { rowLineClasses, TABLE_GEOMETRY } from "./density";
import {
  createCubbyColumnCollection,
  createCubbyColumnHelper,
  useCubbyTable,
} from "./table-features";
import { useRenderedColumnWidths } from "./use-rendered-column-widths";

const helper = createCubbyColumnHelper<{ id: string }>();
const columns = [
  helper.display({
    id: "quality",
    header: "Quality",
    size: 160,
    minSize: 48,
    maxSize: 180,
  }),
  helper.display({
    id: "location",
    header: "Location",
    size: 184,
    minSize: 48,
    maxSize: 200,
  }),
];

function FitFixture({
  location = "Studio",
  scope = "first",
  pinned = false,
  icon = false,
  total = "Total",
  qualityHeader = "Quality",
  chips,
  editing = false,
  extraLocation,
}: {
  location?: string;
  scope?: string;
  pinned?: boolean;
  icon?: boolean;
  total?: string;
  qualityHeader?: string;
  chips?: string[];
  editing?: boolean;
  extraLocation?: string;
}) {
  const table = useCubbyTable({
    data: [{ id: "synthetic" }],
    columns,
    getRowId: (row) => row.id,
    initialState: {
      columnPinning: { start: pinned ? ["quality", "location"] : [], end: [] },
    },
  });
  const ref = useRef<HTMLDivElement>(null);
  const measured = useRenderedColumnWidths(table, ref, scope, true);
  const manual = new Set(Object.keys(table.state.columnSizing ?? {}));
  const fitted = resolvedTableColumnWidths(
    table.getVisibleLeafColumns(),
    0,
    manual,
    measured,
  );
  const totalWidth = Object.values(fitted.widths).reduce(
    (sum, value) => sum + value,
    0,
  );
  const cellStyle = (id: string) => {
    const style: React.CSSProperties = {};
    if (pinned) {
      style.position = "sticky";
      style.insetInlineStart = columnOffsetValue(
        table.getStartVisibleLeafColumns(),
        id,
        "start",
      );
    }
    return style;
  };
  const variables = columnWidthVariables(
    table.getVisibleLeafColumns(),
    0,
    manual,
    measured,
  );
  return (
    <>
      <button
        type="button"
        onClick={() => table.setColumnSizing({ location: 151 })}
      >
        Resize location
      </button>
      <div ref={ref}>
        <Table
          className="table-fixed border-separate border-spacing-0 text-sm"
          style={{
            ...pinnedColumnWidthVariables(
              table.getStartVisibleLeafColumns(),
              table.getEndVisibleLeafColumns(),
              variables,
            ),
            width: totalWidth + 400,
          }}
        >
          <colgroup style={variables}>
            {table.getVisibleLeafColumns().map((column) => (
              <col
                key={column.id}
                style={{ width: columnWidthValue(column.id) }}
              />
            ))}
            <col style={{ width: 400 }} />
          </colgroup>
          <TableHeader>
            <TableRow>
              {["quality", "location"].map((id) => (
                <TableHead
                  key={id}
                  data-column-id={id}
                  className="h-8 px-1 text-xs"
                  style={cellStyle(id)}
                >
                  {id === "quality" ? (
                    <HeaderLabel label={qualityHeader}>
                      {qualityHeader}
                    </HeaderLabel>
                  ) : (
                    "Location"
                  )}
                </TableHead>
              ))}
              <TableHead style={{ width: 400 }} />
            </TableRow>
          </TableHeader>
          <TableBody>
            <TableRow data-cell-row="0">
              <TableCell
                data-column-id="quality"
                data-testid="quality"
                className={rowLineClasses("single").cellClass}
                style={cellStyle("quality")}
              >
                <CellFrame
                  trailing={
                    <button
                      type="button"
                      className={CELL_RAIL_BUTTON_CLASS}
                      aria-label="Explain quality"
                    >
                      i
                    </button>
                  }
                >
                  <Badge>Good</Badge>
                </CellFrame>
              </TableCell>
              <TableCell
                data-column-id="location"
                data-testid="location"
                className={rowLineClasses("single").cellClass}
                style={cellStyle("location")}
              >
                {editing ? (
                  <input aria-label="Location draft" defaultValue={location} />
                ) : chips ? (
                  <ChipCluster
                    items={chips.map((chip) => ({
                      key: chip,
                      label: chip,
                      node: <Badge>{chip}</Badge>,
                    }))}
                  />
                ) : (
                  <button
                    type="button"
                    data-cell-edit-trigger
                    className="inline-flex items-center gap-1"
                  >
                    {icon && (
                      <span aria-hidden style={{ width: 32, flexShrink: 0 }}>
                        ◆
                      </span>
                    )}
                    <span>{location}</span>
                  </button>
                )}
              </TableCell>
              <TableCell style={{ width: 400 }} />
            </TableRow>
            {extraLocation && (
              <TableRow data-cell-row="1">
                <TableCell
                  data-column-id="quality"
                  style={cellStyle("quality")}
                >
                  Good
                </TableCell>
                <TableCell
                  data-column-id="location"
                  style={cellStyle("location")}
                >
                  {extraLocation}
                </TableCell>
                <TableCell style={{ width: 400 }} />
              </TableRow>
            )}
          </TableBody>
          <TableFooter>
            <TableRow>
              {["quality", "location"].map((id) => (
                <TableCell key={id} data-column-id={id} style={cellStyle(id)}>
                  {id === "location" ? total : "Total"}
                </TableCell>
              ))}
              <TableCell style={{ width: 400 }} />
            </TableRow>
          </TableFooter>
        </Table>
      </div>
      <output data-testid="manual-state">
        {JSON.stringify(table.state.columnSizing)}
      </output>
    </>
  );
}

const dateHelper = createCubbyColumnHelper<{ id: string; date: string }>();
const dateColumns = createCubbyColumnCollection<{ id: string; date: string }>(
  (add) => {
    add(
      createPlainDateColumn(dateHelper, "date", {
        header: "Date",
        editable: { onSave: async () => {} },
      }),
    );
  },
);

function DateFitFixture() {
  const normalized = useTableColumnLayout({ columns: dateColumns });
  const table = useCubbyTable({
    data: [{ id: "synthetic", date: householdDaysFromNow(26) }],
    columns: normalized.columns,
    getRowId: (row) => row.id,
  });
  const ref = useRef<HTMLDivElement>(null);
  const measured = useRenderedColumnWidths(table, ref, "date", true);
  const column = table.getVisibleLeafColumns()[0];
  const cell = table.getRowModel().rows[0]?.getVisibleCells()[0];
  if (!column || !cell) throw new Error("Missing synthetic date cell");
  const fitted = measured.date ?? column.getSize();
  return (
    <div
      ref={ref}
      style={{
        fontFamily: "monospace",
        fontWeight: 600,
        letterSpacing: "0.5px",
      }}
    >
      <Table
        className="table-fixed border-separate border-spacing-0 text-sm tabular-nums"
        style={{
          width: fitted + 400,
        }}
      >
        <colgroup
          style={columnWidthVariables(
            table.getVisibleLeafColumns(),
            0,
            new Set(),
            measured,
          )}
        >
          <col style={{ width: columnWidthValue("date") }} />
          <col style={{ width: 400 }} />
        </colgroup>
        <TableHeader>
          <TableRow>
            <TableHead data-column-id="date" className="px-1 text-xs">
              Date
            </TableHead>
            <TableHead style={{ width: 400 }} />
          </TableRow>
        </TableHeader>
        <TableBody>
          <TableRow data-cell-row="0">
            <TableCell
              data-column-id="date"
              data-testid="date"
              className={`${rowLineClasses("single").cellClass} overflow-hidden text-ellipsis`}
            >
              <div className={rowLineClasses("single").cellContentClass}>
                <div className="min-w-0">
                  {flexRender(column.columnDef.cell, cell.getContext())}
                </div>
              </div>
            </TableCell>
            <TableCell style={{ width: 400 }} />
          </TableRow>
        </TableBody>
      </Table>
      <output data-testid="date-fit">{measured.date ?? "pending"}</output>
    </div>
  );
}

const width = (element: Element) => element.getBoundingClientRect().width;

describe("rendered column fit", () => {
  it("measures newly mounted cells without cloning unchanged rows", async () => {
    await page.viewport(1440, 900);
    await document.fonts.ready;
    const view = render(<FitFixture />);
    // The first commit must already fit the columns before the next paint.
    expect(width(view.getByTestId("location"))).toBeLessThan(100);
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
    );
    const clone = vi.spyOn(view.getByTestId("location"), "cloneNode");
    try {
      view.rerender(
        <FitFixture extraLocation="A much longer workshop location with several words" />,
      );
      await waitFor(() =>
        expect(width(view.getByTestId("location"))).toBe(160),
      );
      expect(clone).not.toHaveBeenCalled();
    } finally {
      clone.mockRestore();
    }
  });

  it("remeasures unchanged cells when the pending fonts become ready", async () => {
    await page.viewport(1440, 900);
    await document.fonts.ready;
    const ready = Promise.withResolvers<FontFaceSet>();
    const fontStatus = vi
      .spyOn(document.fonts, "status", "get")
      .mockReturnValue("loading");
    const fontReady = vi
      .spyOn(document.fonts, "ready", "get")
      .mockReturnValue(ready.promise);
    const view = render(<FitFixture />);
    try {
      await waitFor(() =>
        expect(width(view.getByTestId("location"))).toBeLessThan(100),
      );
      const clone = vi.spyOn(view.getByTestId("location"), "cloneNode");
      try {
        ready.resolve(document.fonts);
        await waitFor(() => expect(clone).toHaveBeenCalled());
      } finally {
        clone.mockRestore();
      }
    } finally {
      fontReady.mockRestore();
      fontStatus.mockRestore();
    }
  });

  it("retains fit during editing and measures the returning display", async () => {
    await page.viewport(1440, 900);
    await document.fonts.ready;
    const view = render(<FitFixture />);
    await waitFor(() =>
      expect(width(view.getByTestId("location"))).toBeLessThan(100),
    );
    const before = width(view.getByTestId("location"));
    view.rerender(
      <FitFixture
        editing
        location="A much longer workshop location with several words"
      />,
    );
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => resolve()),
    );
    expect(width(view.getByTestId("location"))).toBe(before);
    view.rerender(
      <FitFixture location="A much longer workshop location with several words" />,
    );
    await waitFor(() => expect(width(view.getByTestId("location"))).toBe(160));
  });

  it("remeasures only changed cells and starts fresh for a new query scope", async () => {
    await page.viewport(1440, 900);
    await document.fonts.ready;
    const view = render(<FitFixture />);
    await waitFor(() =>
      expect(width(view.getByTestId("location"))).toBeLessThan(100),
    );
    // Let the font-ready callback finish before observing content updates.
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
    );
    const quality = view.getByTestId("quality");
    const location = view.getByTestId("location");
    const qualityClone = vi.spyOn(quality, "cloneNode");
    const locationClone = vi.spyOn(location, "cloneNode");
    try {
      view.rerender(
        <FitFixture location="A much longer workshop location with several words" />,
      );
      await waitFor(() => expect(width(location)).toBe(160));
      expect(locationClone).toHaveBeenCalled();
      expect(qualityClone).not.toHaveBeenCalled();
      view.rerender(<FitFixture scope="second" />);
      await waitFor(() => expect(width(location)).toBeLessThan(100));
      expect(qualityClone).toHaveBeenCalled();
    } finally {
      qualityClone.mockRestore();
      locationClone.mockRestore();
    }
  });

  it("keeps a future editable calendar label unclipped with inherited typography", async () => {
    await page.viewport(1440, 900);
    const view = render(<DateFitFixture />);
    await waitFor(() =>
      expect(view.getByTestId("date-fit").textContent).not.toBe("pending"),
    );
    await document.fonts.ready;
    await waitFor(() => {
      const cell = view.getByTestId("date");
      const label = cell.querySelector("[title]");
      if (!label) throw new Error("missing future calendar label");
      const range = document.createRange();
      range.selectNodeContents(label);
      const text = range.getBoundingClientRect();
      const clippingBounds: Array<{ left: number; right: number }> = [];
      for (let node: Element | null = label; node; node = node.parentElement) {
        const overflow = getComputedStyle(node).overflowX;
        if (overflow === "hidden" || overflow === "clip") {
          const clip = node.getBoundingClientRect();
          const left = clip.left + node.clientLeft;
          clippingBounds.push({ left, right: left + node.clientWidth });
        }
        if (node.hasAttribute("data-column-id")) break;
      }
      expect(clippingBounds.length).toBeGreaterThan(0);
      const cellBounds = cell.getBoundingClientRect();
      const style = getComputedStyle(cell);
      expect(text.left).toBeGreaterThanOrEqual(
        cellBounds.left + cell.clientLeft + parseFloat(style.paddingLeft) - 1,
      );
      expect(text.right).toBeLessThanOrEqual(
        cellBounds.left +
          cell.clientLeft +
          cell.clientWidth -
          parseFloat(style.paddingRight) +
          1,
      );
      expect(
        clippingBounds.every(
          (clip) => text.left >= clip.left - 1 && text.right <= clip.right + 1,
        ),
      ).toBe(true);
    });
  });

  it("fits short pills, links and rails without changing row density or manual state", async () => {
    await page.viewport(1440, 900);
    const view = render(<FitFixture />);
    await waitFor(() =>
      expect(width(view.getByTestId("quality"))).toBeLessThan(120),
    );
    expect(width(view.getByTestId("location"))).toBeLessThan(100);
    const pill = view.getByText("Good");
    const info = view.getByRole("button", { name: "Explain quality" });
    // The column hugs pill + 2px gap + rail; fitting rounds up to whole px.
    const gap =
      info.getBoundingClientRect().left - pill.getBoundingClientRect().right;
    expect(gap).toBeGreaterThanOrEqual(2);
    expect(gap).toBeLessThan(3);
    expect(view.getByTestId("quality").getBoundingClientRect().height).toBe(
      TABLE_GEOMETRY.comfortable.row,
    );
    expect(view.getByTestId("manual-state").textContent).toBe("{}");
  });

  it("grows for enriched content up to the cap and honors manual sizing", async () => {
    await page.viewport(1440, 900);
    const view = render(<FitFixture />);
    await waitFor(() =>
      expect(width(view.getByTestId("location"))).toBeLessThan(100),
    );
    view.rerender(
      <FitFixture location="A much longer workshop location with several words" />,
    );
    // A text column stops at its 160px fit cap, below its 200px maxSize.
    await waitFor(() => expect(width(view.getByTestId("location"))).toBe(160));
    view.rerender(<FitFixture />);
    expect(width(view.getByTestId("location"))).toBe(160);
    fireEvent.click(view.getByRole("button", { name: "Resize location" }));
    await waitFor(() => expect(width(view.getByTestId("location"))).toBe(151));
    view.rerender(
      <FitFixture location="Longer still content should not replace the manual choice" />,
    );
    expect(width(view.getByTestId("location"))).toBe(151);
  });
});
