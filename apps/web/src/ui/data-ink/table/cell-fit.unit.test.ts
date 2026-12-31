import { describe, expect, it } from "vite-plus/test";

import { nextCellFit, type CellFit } from "./cell-fit";
import { fullTableWidth, resolvedTableColumnWidths } from "./column-layout";

type WidthColumns = Parameters<typeof resolvedTableColumnWidths>[0];

const columns: WidthColumns = [
  {
    id: "name",
    getSize: () => 200,
    getIsPinned: () => "start",
    columnDef: { maxSize: 560, meta: { entityColumnRole: "identity" } },
  },
  {
    id: "sender",
    getSize: () => 160,
    getIsPinned: () => false,
    columnDef: { maxSize: 280 },
  },
  {
    id: "note",
    getSize: () => 160,
    getIsPinned: () => false,
    columnDef: { maxSize: 200 },
  },
  {
    id: "empty",
    getSize: () => 160,
    getIsPinned: () => false,
    columnDef: { maxSize: 280 },
  },
];
// "note" is wider than its ceiling, and "empty" holds only a dash.
const measured = { name: 240, sender: 250, note: 400, empty: 40 };
const NONE = new Set<string>();
const fullWidth = fullTableWidth(columns, NONE, measured, NONE);

/** Every fit the table passes through as its pane takes these widths. */
function sweep(start: CellFit, panes: readonly number[]) {
  const fits: CellFit[] = [];
  let fit = start;
  for (const pane of panes) {
    const next = nextCellFit(fit, fullWidth, pane);
    // The choice reads only full-size widths, so asking again changes nothing.
    expect(nextCellFit(next, fullWidth, pane)).toBe(next);
    fits.push((fit = next));
  }
  return fits;
}

const changes = (fits: readonly CellFit[]) =>
  fits.filter((fit, index) => index > 0 && fit !== fits[index - 1]).length;

describe("cell fit", () => {
  it("changes once while a pane is dragged across the edge, in either direction", () => {
    const narrowing = Array.from(
      { length: 200 },
      (_, i) => fullWidth + 100 - i,
    );
    expect(changes(sweep("full", narrowing))).toBe(1);
    expect(changes(sweep("tight", narrowing.toReversed()))).toBe(1);
  });

  it("does not oscillate while the pane jitters around the edge", () => {
    const jitter = Array.from(
      { length: 60 },
      (_, i) => fullWidth + (i % 2 ? 8 : -8),
    );
    expect(new Set(sweep("full", jitter))).toEqual(new Set(["tight"]));
    // A scrollbar's width of spare room is not enough to come back either.
    expect(nextCellFit("tight", fullWidth, fullWidth + 15)).toBe("tight");
    expect(nextCellFit("full", fullWidth, fullWidth)).toBe("full");
  });
});

describe("resolved column widths", () => {
  it.each(["full", "tight"] as const)(
    "paints every visible column at every pane width (%s cells)",
    (cellFit) => {
      for (let pane = 0; pane <= 2000; pane += 20) {
        const { widths } = resolvedTableColumnWidths(
          columns,
          pane,
          NONE,
          measured,
          NONE,
          cellFit,
        );
        expect(Object.keys(widths)).toEqual(columns.map(({ id }) => id));
        expect(Math.min(...Object.values(widths))).toBeGreaterThan(0);
      }
    },
  );

  it("gives spare room to clipped columns, up to their value or ceiling", () => {
    const at = (pane: number) =>
      resolvedTableColumnWidths(columns, pane, NONE, measured);
    const snug = at(fullWidth);
    expect(snug.widths.sender).toBeLessThan(measured.sender);

    const some = at(fullWidth + 40);
    expect(some.widths.sender).toBeGreaterThan(snug.widths.sender!);
    expect(some.spacer).toBe(0);

    const plenty = at(fullWidth + 600);
    expect(plenty.widths).toEqual({
      ...snug.widths,
      sender: measured.sender,
      note: 200,
    });
    expect(plenty.spacer).toBeGreaterThan(0);
  });

  it("leaves a column the member resized alone", () => {
    const resized = new Set(["sender"]);
    const { widths } = resolvedTableColumnWidths(
      columns,
      fullWidth + 600,
      resized,
      measured,
    );
    expect(widths.sender).toBe(160);
  });
});
